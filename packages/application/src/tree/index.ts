import type { TreeRecords } from "../ports/records.js";
import {
  CALENDAR_NOTE_ID,
  PLACEMENT_DELETION_MAX_RECORDS,
  PLACEMENT_DELETION_RETENTION_MS,
  SYSTEM_ROOT_NOTE_ID,
  SYSTEM_ROOT_PLACEMENT_ID,
  SYSTEM_TRASH_NOTE_ID,
  SYSTEM_TRASH_PLACEMENT_ID,
} from "@ygdria/contracts";
import { ConflictError, NotFoundError } from "@ygdria/domain";
import type { noteCommands } from "../notes/index.js";
import type { ChangeKind, ContentCodec, Notebook, PlacementSnapshot } from "../ports/index.js";

type TreeStore = TreeRecords &
  Pick<
    Notebook,
    | "addNoteToSearchIndex"
    | "clearUnreferencedAttachments"
    | "decodeStoredContent"
    | "insertPlacement"
    | "nextPosition"
    | "readAttachmentIds"
    | "recordChange"
    | "recordChanges"
    | "run"
  >;

export function treeCommands(repo: TreeStore, notes: ReturnType<typeof noteCommands>) {
  const {
    get,
    assertNotSystemNote,
    assertNotSystemPlacement,
    assertCanUseAsNormalParent,
    assertParent,
    isDescendant,
    placementSubtree,
    placementSubtreeNoteIdsForNote,
    placementSubtreesForNote,
    moveOrphanNotesToTrash,
    normalParentExists,
    id,
    now,
  } = notes;

  /** External deletion is recoverable and never cascades through child placements. */
  function removeExternal(noteId: string, expectedVersion: number) {
    return repo.run(() => {
      assertNotSystemNote(noteId);
      const note = get(noteId);
      if (!note) throw new NotFoundError();
      if (note.isProtected) throw new ConflictError("Cannot delete protected notes via ETAPI");
      if (note.version !== expectedVersion)
        throw new ConflictError(
          "The note changed; read its current version before deleting",
          note.version,
        );
      const child = repo.childExists(noteId);
      if (child) throw new ConflictError("Cannot delete a note with child placements via ETAPI");
      const { undoId } = remove(noteId);
      return { id: noteId, deleted: true, undoId };
    });
  }

  function remove(noteId: string) {
    assertNotSystemNote(noteId);
    if (!get(noteId)) throw new NotFoundError();
    const undoId = id();
    repo.run(() => {
      // A note can have several placements (clones). Deleting the entity removes
      // every such placement and their placement subtrees, so retain the complete
      // structural snapshot before SQLite cascades those rows.
      const placements = placementSubtreesForNote(noteId);
      // Capture the note's own placement ids before they are deleted so the
      // deletion can be mirrored on sync peers. Without this, a peer that only
      // receives `note deleted` keeps the trashed note's former tree positions,
      // leaving its database inconsistent with this one.
      const originalPlacementIds = repo.placementIds(noteId).map((row) => row.id as string);
      const affected = placementSubtreeNoteIdsForNote(noteId);
      repo.detachNote(noteId);
      const autoTrashedNoteIds = moveOrphanNotesToTrash(affected, noteId);
      const snapshot: PlacementSnapshot = { placements, autoTrashedNoteIds };
      recordPlacementDeletion(undoId, snapshot);
      repo.recordChange("note", noteId, "deleted", now());
      if (originalPlacementIds.length > 0) {
        repo.recordChanges(
          originalPlacementIds.map((placementId) => ({
            entityType: "placement",
            entityId: placementId,
            changeKind: "deleted" as const,
          })),
        );
      }
    });
    return { undoId };
  }
  /** Restores the latest still-available deletion action that trashed this note. */
  function restore(noteId: string) {
    const records = repo.recentDeletions();
    for (const record of records) {
      try {
        const snapshot = JSON.parse(record.snapshot_json) as PlacementSnapshot;
        if (snapshot.autoTrashedNoteIds?.includes(noteId)) {
          undoPlacementDeletion(record.id);
          return { undoId: record.id };
        }
      } catch {
        // Ignore a legacy/corrupt undo record; normal doctor checks can report it.
      }
    }
    // Fallback: no deletion snapshot found (e.g. note was deleted via sync).
    // If the note is in the trash, remove the trash placement and clear
    // deleted_at. If it has no other placements, place it at the root.
    const trashPlacements = repo.trashPlacements(noteId, SYSTEM_TRASH_PLACEMENT_ID);
    if (trashPlacements.length > 0) {
      const t = now();
      repo.run(() => {
        const origins = repo.origins(noteId);
        for (const p of trashPlacements) repo.deletePosition(p.id);
        repo.restoreNote(t, noteId);
        const restored: string[] = [];
        if (!repo.placed(noteId)) {
          if (!origins.length)
            origins.push({
              id: id(),
              noteId,
              parentPlacementId: SYSTEM_ROOT_PLACEMENT_ID,
              position: repo.nextPosition(SYSTEM_ROOT_PLACEMENT_ID).p,
              createdAt: t,
              updatedAt: t,
            });
          for (const origin of origins) {
            const parent =
              origin.parentPlacementId && normalParentExists(origin.parentPlacementId)
                ? origin.parentPlacementId
                : SYSTEM_ROOT_PLACEMENT_ID;
            const positionId = repo.hasPosition(origin.id) ? id() : origin.id;
            repo.restorePosition(positionId, noteId, parent, origin.position, origin.createdAt, t);
            restored.push(positionId);
          }
        }
        const changes: Array<{
          entityType: string;
          entityId: string;
          changeKind: ChangeKind;
        }> = [
          ...trashPlacements.map((p) => ({
            entityType: "placement" as const,
            entityId: p.id,
            changeKind: "deleted" as const,
          })),
          { entityType: "note", entityId: noteId, changeKind: "updated" },
        ];
        for (const positionId of restored)
          changes.push({ entityType: "placement", entityId: positionId, changeKind: "created" });
        repo.recordChanges(changes);
        repo.addNoteToSearchIndex(noteId);
      });
      return { undoId: null };
    }
    throw new NotFoundError("No restorable deletion record found for this note");
  }
  /** Permanently removes a note and lets SQLite cascade metadata rows. */
  function purge(noteId: string) {
    assertNotSystemNote(noteId);
    return repo.run(() => {
      if (repo.liveNote(noteId))
        throw new ConflictError("Only trashed notes can be permanently deleted");
      if (!purgeNoteRow(noteId)) throw new NotFoundError();
      return { attachmentStorageKeys: repo.clearUnreferencedAttachments("note-purged") };
    });
  }
  /** Permanently deletes every note currently in the trash. */
  function purgeTrash(before?: number) {
    const noteIds = repo
      .purgeCandidates(SYSTEM_ROOT_NOTE_ID, SYSTEM_TRASH_NOTE_ID, before ?? null, before ?? null)
      .map((row) => row.id as string);
    return repo.run(() => {
      for (const noteId of noteIds) purgeNoteRow(noteId);
      return {
        count: noteIds.length,
        attachmentStorageKeys: repo.clearUnreferencedAttachments("note-purged"),
      };
    });
  }
  function purgeNoteRow(noteId: string): boolean {
    const deleted = repo.deleteTrashed(noteId);
    if (!deleted) return false;
    // A purge must sort after the trashed state even if both happen in one tick.
    repo.recordChange("note", noteId, "deleted", Math.max(now(), deleted.updatedAt + 1));
    return true;
  }

  function tree(metadataOnly = false) {
    const rows = repo.tree({
      metadataOnly,
      root: SYSTEM_ROOT_NOTE_ID,
      trash: SYSTEM_TRASH_NOTE_ID,
      calendar: CALENDAR_NOTE_ID,
      trashPlacement: SYSTEM_TRASH_PLACEMENT_ID,
      trashParent: SYSTEM_TRASH_PLACEMENT_ID,
    });
    return rows.map(({ contentData, contentCodec, protectedVersion, ...row }) =>
      contentData === null
        ? protectedVersion != null
          ? { ...row, protectedVersion }
          : row
        : {
            ...row,
            contentJson: repo.decodeStoredContent(contentData, contentCodec as ContentCodec),
          },
    );
  }
  function children(parent: string) {
    return repo.children({
      root: SYSTEM_ROOT_NOTE_ID,
      trash: SYSTEM_TRASH_NOTE_ID,
      trashPlacement: SYSTEM_TRASH_PLACEMENT_ID,
      parent,
      trashParent: SYSTEM_TRASH_PLACEMENT_ID,
    });
  }
  /**
   * Returns both the logical document size and the stored content payload size
   * for a placement and its subtree. Attachments are counted once per note set,
   * even when shared or cloned. Stored payload sizes intentionally exclude
   * SQLite pages, indexes, WAL, and other database-level overhead.
   */
  function sizeForPlacement(placementId: string) {
    const root = repo.rootNote(placementId);
    if (!root) throw new NotFoundError("Placement not found");
    const hasAttachments = !!repo.anyAttachment();
    // Read each distinct note once. SQLite can measure a BLOB without reading its payload.
    const rows = repo.subtreeSizes(placementId, Number(hasAttachments));
    const own = { contentBytes: 0, storedContentBytes: 0, attachmentBytes: 0 };
    const subtree = { ...own, noteCount: 0 };
    const sizes = new Map<string, number>();
    const readSize = repo.attachmentSize;
    for (const row of rows) {
      const current = row.id === root.id;
      const logical = row.logical + row.metadata;
      const stored = row.stored + row.metadata;
      subtree.noteCount++;
      subtree.contentBytes += logical;
      subtree.storedContentBytes += stored;
      if (current) {
        own.contentBytes = logical;
        own.storedContentBytes = stored;
      }
      if (row.contentData === null) continue;
      for (const id of repo.readAttachmentIds(row.contentData, row.codec)) {
        let size = sizes.get(id);
        if (size === undefined) {
          size = (readSize(id) as { size: number } | undefined)?.size ?? 0;
          sizes.set(id, size);
          subtree.attachmentBytes += size;
        }
        if (current) own.attachmentBytes += size;
      }
    }
    const totals = <T extends typeof own>(value: T) => ({
      ...value,
      totalBytes: value.contentBytes + value.attachmentBytes,
      storedTotalBytes: value.storedContentBytes + value.attachmentBytes,
    });
    return { note: totals(own), subtree: totals(subtree) };
  }

  function addPlacement(noteId: string, parentPlacementId: string, position?: number) {
    if (!get(noteId)) throw new NotFoundError("Note not found");
    if (
      noteId === SYSTEM_ROOT_NOTE_ID ||
      noteId === SYSTEM_TRASH_NOTE_ID ||
      noteId === CALENDAR_NOTE_ID
    )
      throw new ConflictError("System notes cannot be cloned");
    assertParent(parentPlacementId);
    assertCanUseAsNormalParent(parentPlacementId);
    const t = now(),
      placementId = id();
    const next = position ?? repo.nextPosition(parentPlacementId)?.p ?? 0;
    repo.insertPlacement({
      id: placementId,
      noteId,
      parentId: parentPlacementId,
      position: next,
      createdAt: t,
      updatedAt: t,
    });
    repo.recordChange("placement", placementId, "created");
    return { id: placementId, noteId, parentPlacementId, position: next };
  }
  function movePlacement(placementId: string, parentPlacementId: string, position: number) {
    movePlacements([placementId], parentPlacementId, position);
  }
  function movePlacements(placementIds: string[], parentPlacementId: string, position: number) {
    const uniquePlacementIds = [...new Set(placementIds)];
    if (!uniquePlacementIds.length) throw new ConflictError("At least one placement is required");
    uniquePlacementIds.forEach((placementId) => assertNotSystemPlacement(placementId));
    repo.run(() => {
      const existing = repo.existingPositions(uniquePlacementIds);
      if (existing.length !== uniquePlacementIds.length)
        throw new NotFoundError("Placement not found");
      assertParent(parentPlacementId);
      assertCanUseAsNormalParent(parentPlacementId);
      if (
        uniquePlacementIds.some(
          (placementId) =>
            placementId === parentPlacementId || isDescendant(parentPlacementId, placementId),
        )
      )
        throw new ConflictError(
          "A placement cannot be moved into itself or one of its descendants",
        );
      // `position` is an insertion index among the destination siblings.  Re-numbering
      // normal siblings keeps ordering deterministic after moves and inserts. System
      // placements use reserved negative positions and are protected from updates.
      const siblings = repo.siblings({
        parentId: parentPlacementId,
        ids: uniquePlacementIds,
        root: SYSTEM_ROOT_NOTE_ID,
        trash: SYSTEM_TRASH_NOTE_ID,
        calendar: CALENDAR_NOTE_ID,
      });
      const insertionIndex = Math.min(position, siblings.length);
      const orderedIds = [
        ...siblings.slice(0, insertionIndex).map((sibling) => sibling.id),
        ...uniquePlacementIds,
        ...siblings.slice(insertionIndex).map((sibling) => sibling.id),
      ];
      const update = repo.movePosition;
      const updatedAt = now();
      orderedIds.forEach((id, index) => update(parentPlacementId, index, updatedAt, id));
      // A move re-numbers the entire sibling list. Sync that list as one
      // atomic entity instead of emitting only the dragged placement.
      repo.markOrder(parentPlacementId, updatedAt);
      // The order snapshot only describes siblings already under the destination.
      // Record every moved placement so peers receive their new parent ids.
      for (const placementId of uniquePlacementIds)
        repo.recordChange("placement", placementId, "updated");
      repo.recordChange("placement-order", parentPlacementId, "updated");
    });
  }
  function deletePlacement(placementId: string) {
    assertNotSystemPlacement(placementId);
    const undoId = id();
    repo.run(() => {
      const placements = placementSubtree(placementId);
      if (!placements.length) throw new NotFoundError("Placement not found");
      const affected = [...new Set(placements.map((placement) => placement.noteId))];
      repo.deletePosition(placementId);
      const autoTrashedNoteIds = moveOrphanNotesToTrash(affected);
      const snapshot: PlacementSnapshot = { placements, autoTrashedNoteIds };
      recordPlacementDeletion(undoId, snapshot);
      for (const placement of placements) repo.recordChange("placement", placement.id, "deleted");
      for (const noteId of autoTrashedNoteIds) repo.recordChange("note", noteId, "deleted", now());
    });
    return { undoId };
  }
  /** Removes expired undo snapshots and caps the remaining recent records. */
  function prunePlacementDeletions(
    maxRecords = PLACEMENT_DELETION_MAX_RECORDS,
    retentionMs = PLACEMENT_DELETION_RETENTION_MS,
  ) {
    const keep = Math.max(0, Math.floor(maxRecords));
    const cutoff = now() - Math.max(0, retentionMs);
    return repo.pruneDeletions(cutoff, keep).changes;
  }
  function recordPlacementDeletion(undoId: string, snapshot: PlacementSnapshot) {
    const byNote = new Map<string, PlacementSnapshot["placements"]>();
    for (const placement of snapshot.placements) {
      const group = byNote.get(placement.noteId) ?? [];
      group.push(placement);
      byNote.set(placement.noteId, group);
    }
    for (const noteId of snapshot.autoTrashedNoteIds)
      repo.rememberOrigins(noteId, byNote.get(noteId) ?? []);
    repo.saveUndo(undoId, JSON.stringify(snapshot), now());
    prunePlacementDeletions();
  }
  function undoPlacementDeletion(undoId: string) {
    const record = repo.undoSnapshot(undoId);
    if (!record) throw new NotFoundError("Undo record not found or already used");
    const snapshot = JSON.parse(record.snapshot_json) as PlacementSnapshot;
    if (!Array.isArray(snapshot.placements) || !Array.isArray(snapshot.autoTrashedNoteIds))
      throw new ConflictError("Invalid placement undo snapshot");
    repo.run(() => {
      // A restored placement is a new sync mutation. Retaining its original
      // timestamp can make a peer's later deletion tombstone win.
      const restoredAt = now();
      const snapshotIds = new Set(snapshot.placements.map((placement) => placement.id));
      for (const placement of snapshot.placements) {
        if (repo.hasPosition(placement.id))
          throw new ConflictError("A placement from this deletion has already been recreated");
      }
      const noteIds = new Set(snapshot.placements.map((p: { noteId: string }) => p.noteId));
      for (const noteId of noteIds) {
        if (!repo.hasNote(noteId))
          throw new ConflictError("Cannot undo deletion: a note has been permanently purged");
      }
      for (const noteId of snapshot.autoTrashedNoteIds) {
        repo.deleteTrashPlacement(noteId, SYSTEM_TRASH_PLACEMENT_ID);
        repo.restoreNote(now(), noteId);
      }
      const insert = repo.restorePosition;
      for (const placement of snapshot.placements) {
        const parentPlacementId =
          placement.parentPlacementId && !snapshotIds.has(placement.parentPlacementId)
            ? normalParentExists(placement.parentPlacementId)
              ? placement.parentPlacementId
              : SYSTEM_ROOT_PLACEMENT_ID
            : placement.parentPlacementId;
        insert(
          placement.id,
          placement.noteId,
          parentPlacementId,
          placement.position,
          placement.createdAt,
          restoredAt,
        );
      }
      repo.markUndone(now(), undoId);
      for (const noteId of snapshot.autoTrashedNoteIds) repo.addNoteToSearchIndex(noteId);
      repo.recordChanges([
        ...snapshot.autoTrashedNoteIds.map((id: string) => ({
          entityType: "note",
          entityId: id,
          changeKind: "updated" as const,
        })),
        ...snapshot.placements.map((p) => ({
          entityType: "placement",
          entityId: p.id,
          changeKind: "created" as const,
        })),
      ]);
    });
    return { undoId };
  }

  return {
    removeExternal,
    remove,
    restore,
    purge,
    purgeTrash,
    tree,
    children,
    sizeForPlacement,
    addPlacement,
    movePlacement,
    movePlacements,
    deletePlacement,
    prunePlacementDeletions,
    undoPlacementDeletion,
  };
}
