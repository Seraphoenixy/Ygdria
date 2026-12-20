import {
  decodeStoredContent,
  addNoteToSearchIndex,
  readAttachmentIds,
  referencedAttachmentIds,
  recordChange,
  recordChanges,
  type ChangeKind,
  type ContentCodec,
} from "@ygdria/database";
import {
  CALENDAR_NOTE_ID,
  PLACEMENT_DELETION_MAX_RECORDS,
  PLACEMENT_DELETION_RETENTION_MS,
  SYSTEM_ROOT_NOTE_ID,
  SYSTEM_ROOT_PLACEMENT_ID,
  SYSTEM_TRASH_NOTE_ID,
  SYSTEM_TRASH_PLACEMENT_ID,
} from "@ygdria/shared";
import {
  ConflictError,
  id,
  NotFoundError,
  type PlacementSnapshot,
  type IdRow,
  type PositionRow,
  type TreeRow,
  now,
  NoteServiceBase,
} from "./note-service-base.js";

export class PlacementService extends NoteServiceBase {
  /** External deletion is recoverable and never cascades through child placements. */
  removeExternal(noteId: string, expectedVersion: number) {
    return this.store.sqlite.transaction(() => {
      this.assertNotSystemNote(noteId);
      const note = this.get(noteId);
      if (!note) throw new NotFoundError();
      if (note.isProtected) throw new ConflictError("Cannot delete protected notes via ETAPI");
      if (note.version !== expectedVersion)
        throw new ConflictError("The note changed; read its current version before deleting", note.version);
      const child = this.store.sqlite.prepare(
        `SELECT 1 FROM placements child JOIN placements parent
         ON child.parent_placement_id=parent.id WHERE parent.note_id=? LIMIT 1`,
      ).get(noteId);
      if (child) throw new ConflictError("Cannot delete a note with child placements via ETAPI");
      const { undoId } = this.remove(noteId);
      return { id: noteId, deleted: true, undoId };
    })();
  }

  remove(noteId: string) {
    this.assertNotSystemNote(noteId);
    if (!this.get(noteId)) throw new NotFoundError();
    const undoId = id();
    this.store.sqlite.transaction(() => {
      // A note can have several placements (clones). Deleting the entity removes
      // every such placement and their placement subtrees, so retain the complete
      // structural snapshot before SQLite cascades those rows.
      const placements = this.placementSubtreesForNote(noteId);
      // Capture the note's own placement ids before they are deleted so the
      // deletion can be mirrored on sync peers. Without this, a peer that only
      // receives `note deleted` keeps the trashed note's former tree positions,
      // leaving its database inconsistent with this one.
      const originalPlacementIds = (
        this.store.sqlite.prepare("SELECT id FROM placements WHERE note_id=?").all(noteId) as IdRow[]
      ).map((row) => row.id as string);
      const affected = this.placementSubtreeNoteIdsForNote(noteId);
      this.store.sqlite.prepare("DELETE FROM placements WHERE note_id=?").run(noteId);
      const autoTrashedNoteIds = this.moveOrphanNotesToTrash(affected, noteId);
      const snapshot: PlacementSnapshot = { placements, autoTrashedNoteIds };
      this.recordPlacementDeletion(undoId, snapshot);
      recordChange(this.store.sqlite, "note", noteId, "deleted", now());
      if (originalPlacementIds.length > 0) {
        recordChanges(
          this.store.sqlite,
          originalPlacementIds.map((placementId) => ({
            entityType: "placement",
            entityId: placementId,
            changeKind: "deleted" as const,
          })),
        );
      }
    })();
    return { undoId };
  }
  /** Restores the latest still-available deletion action that trashed this note. */
  restore(noteId: string) {
    const records = this.store.sqlite
      .prepare(
        "SELECT id,snapshot_json FROM placement_deletions WHERE undone_at IS NULL ORDER BY created_at DESC",
      )
      .all() as Array<{ id: string; snapshot_json: string }>;
    for (const record of records) {
      try {
        const snapshot = JSON.parse(record.snapshot_json) as PlacementSnapshot;
        if (snapshot.autoTrashedNoteIds?.includes(noteId)) {
          this.undoPlacementDeletion(record.id);
          return { undoId: record.id };
        }
      } catch {
        // Ignore a legacy/corrupt undo record; normal doctor checks can report it.
      }
    }
    // Fallback: no deletion snapshot found (e.g. note was deleted via sync).
    // If the note is in the trash, remove the trash placement and clear
    // deleted_at. If it has no other placements, place it at the root.
    const trashPlacements = this.store.sqlite
      .prepare("SELECT id FROM placements WHERE note_id=? AND parent_placement_id=?")
      .all(noteId, SYSTEM_TRASH_PLACEMENT_ID) as Array<{ id: string }>;
    if (trashPlacements.length > 0) {
      const t = now();
      this.store.sqlite.transaction(() => {
        // Delete trash placements.
        for (const p of trashPlacements) {
          this.store.sqlite
            .prepare("DELETE FROM placements WHERE id=?")
            .run(p.id);
        }
        this.store.sqlite
          .prepare("UPDATE notes SET deleted_at=NULL,updated_at=? WHERE id=?")
          .run(t, noteId);
        // If the note has no remaining placements, place it at the root.
        let newRootPlacementId: string | null = null;
        const remaining = this.store.sqlite
          .prepare("SELECT 1 FROM placements WHERE note_id=?")
          .get(noteId);
        if (!remaining) {
          const position = (
            this.store.sqlite
              .prepare("SELECT COALESCE(MAX(position),-1)+1 p FROM placements WHERE parent_placement_id=?")
              .get(SYSTEM_ROOT_PLACEMENT_ID) as { p: number }
          ).p;
          newRootPlacementId = id();
          this.store.sqlite
            .prepare("INSERT INTO placements (id,note_id,parent_placement_id,position,created_at,updated_at) VALUES (?,?,?,?,?,?)")
            .run(newRootPlacementId, noteId, SYSTEM_ROOT_PLACEMENT_ID, position, t, t);
        }
        // Record all changes for sync so other devices learn about the
        // placement deletions and optional creation.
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
        if (newRootPlacementId) {
          changes.push({
            entityType: "placement",
            entityId: newRootPlacementId,
            changeKind: "created",
          });
        }
        recordChanges(this.store.sqlite, changes);
      })();
      addNoteToSearchIndex(this.store.sqlite, noteId);
      return { undoId: null };
    }
    throw new NotFoundError("No restorable deletion record found for this note");
  }
  /** Permanently removes a note and lets SQLite cascade metadata rows. */
  purge(noteId: string) {
    this.assertNotSystemNote(noteId);
    this.store.sqlite.transaction(() => {
      if (!this.purgeNoteRow(noteId)) throw new NotFoundError();
      this.queueUnreferencedAttachmentCleanup();
    })();
    // The storage adapter owns physical files. The durable job records cleanup intent;
    // keys are retained for compatibility with existing API callers.
    return { attachmentStorageKeys: [] };
  }
  /** Permanently deletes every note currently in the trash. */
  purgeTrash(before?: number) {
    const noteIds = (
      this.store.sqlite
        .prepare(
          `SELECT DISTINCT n.id FROM notes n
         WHERE n.deleted_at IS NOT NULL
           AND n.id NOT IN (?,?)
           AND (? IS NULL OR n.deleted_at <= ?)`,
        )
        .all(SYSTEM_ROOT_NOTE_ID, SYSTEM_TRASH_NOTE_ID, before ?? null, before ?? null) as IdRow[]
    ).map((row) => row.id as string);
    this.store.sqlite.transaction(() => {
      for (const noteId of noteIds) this.purgeNoteRow(noteId);
      this.queueUnreferencedAttachmentCleanup();
    })();
    return { count: noteIds.length, attachmentStorageKeys: [] };
  }
  private purgeNoteRow(noteId: string): boolean {
    const deleted = this.store.sqlite
      .prepare("DELETE FROM notes WHERE id=? RETURNING updated_at updatedAt")
      .get(noteId) as { updatedAt: number } | undefined;
    if (!deleted) return false;
    // A purge must sort after the trashed state even if both happen in one tick.
    recordChange(this.store.sqlite, "note", noteId, "deleted", Math.max(now(), deleted.updatedAt + 1));
    return true;
  }

  tree() {
    const rows = this.store.sqlite
      .prepare(
        `SELECT p.id placementId,p.note_id noteId,p.parent_placement_id parentPlacementId,p.position,n.title,
                CASE WHEN n.is_protected=1 THEN n.content_data END contentData,
                n.content_codec contentCodec,n.is_protected isProtected,n.type,
                n.deleted_at IS NOT NULL isTrashed, n.archived_at IS NOT NULL isArchived, n.id IN (?,?) isSystem, n.id=? isCalendar, p.id=? isTrash
         FROM placements p JOIN notes n ON p.note_id=n.id
         WHERE (n.deleted_at IS NULL OR p.parent_placement_id=?)
         ORDER BY p.parent_placement_id,p.position`,
      )
      .all(
        SYSTEM_ROOT_NOTE_ID,
        SYSTEM_TRASH_NOTE_ID,
        CALENDAR_NOTE_ID,
        SYSTEM_TRASH_PLACEMENT_ID,
        SYSTEM_TRASH_PLACEMENT_ID,
      ) as TreeRow[];
    return rows.map(({ contentData, contentCodec, ...row }) =>
      contentData === null
        ? row
        : { ...row, contentJson: decodeStoredContent(contentData, contentCodec as ContentCodec) },
    );
  }
  children(parent: string) {
    return this.store.sqlite
      .prepare(
        "SELECT p.id placementId,p.note_id noteId,p.parent_placement_id parentPlacementId,p.position,n.title,n.type,n.deleted_at IS NOT NULL isTrashed,n.archived_at IS NOT NULL isArchived,n.id IN (?,?) isSystem,p.id=? isTrash FROM placements p JOIN notes n ON p.note_id=n.id WHERE p.parent_placement_id IS ? AND (n.deleted_at IS NULL OR p.parent_placement_id=?) ORDER BY p.position",
      )
      .all(
        SYSTEM_ROOT_NOTE_ID,
        SYSTEM_TRASH_NOTE_ID,
        SYSTEM_TRASH_PLACEMENT_ID,
        parent,
        SYSTEM_TRASH_PLACEMENT_ID,
      );
  }
  /**
   * Returns both the logical document size and the stored content payload size
   * for a placement and its subtree. Attachments are counted once per note set,
   * even when shared or cloned. Stored payload sizes intentionally exclude
   * SQLite pages, indexes, WAL, and other database-level overhead.
   */
  sizeForPlacement(placementId: string) {
    const { sqlite } = this.store;
    const root = sqlite.prepare("SELECT note_id id FROM placements WHERE id=?")
      .get(placementId) as IdRow | undefined;
    if (!root) throw new NotFoundError("Placement not found");
    const hasAttachments = !!sqlite.prepare("SELECT 1 FROM attachments LIMIT 1").get();
    // Read each distinct note once. SQLite can measure a BLOB without reading its payload.
    const rows = sqlite.prepare(
      `WITH RECURSIVE subtree(id,note_id) AS (
         SELECT id,note_id FROM placements WHERE id=?
         UNION SELECT p.id,p.note_id FROM placements p JOIN subtree s ON p.parent_placement_id=s.id
       )
       SELECT n.id, n.content_size logical, length(n.content_data) stored,
         length(CAST(n.title AS BLOB)) + length(CAST(n.properties_json AS BLOB)) metadata,
         CASE WHEN ? AND n.is_protected=0 AND n.type='text' THEN n.content_data END contentData,
         n.content_codec codec
       FROM notes n WHERE n.id IN (SELECT note_id FROM subtree)`,
    ).iterate(placementId, Number(hasAttachments)) as Iterable<{
      id: string; logical: number; stored: number; metadata: number;
      contentData: Buffer | null; codec: ContentCodec;
    }>;
    const own = { contentBytes: 0, storedContentBytes: 0, attachmentBytes: 0 };
    const subtree = { ...own, noteCount: 0 };
    const sizes = new Map<string, number>();
    const readSize = sqlite.prepare("SELECT size FROM attachments WHERE id=?");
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
      for (const id of readAttachmentIds(row.contentData, row.codec)) {
        let size = sizes.get(id);
        if (size === undefined) {
          size = (readSize.get(id) as { size: number } | undefined)?.size ?? 0;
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

  private queueUnreferencedAttachmentCleanup() {
    const attachments = this.store.sqlite
      .prepare("SELECT id,storage_key storageKey FROM attachments")
      .all() as Array<{ id: string; storageKey: string }>;
    if (!attachments.length) return;
    const referenced = referencedAttachmentIds(this.store.sqlite);
    const t = now();
    for (const attachment of attachments) {
      if (referenced.has(attachment.id)) continue;
      this.store.sqlite.prepare("DELETE FROM attachments WHERE id=?").run(attachment.id);
      this.store.sqlite
        .prepare("INSERT OR IGNORE INTO storage_cleanup_jobs(id,storage_key,reason,attempts,created_at) VALUES (?,?,?,?,?)")
        .run(id(), attachment.storageKey, "note-purged", 0, t);
      recordChange(this.store.sqlite, "attachment", attachment.id, "deleted");
    }
  }
  addPlacement(noteId: string, parentPlacementId: string, position?: number) {
    if (!this.get(noteId)) throw new NotFoundError("Note not found");
    if (
      noteId === SYSTEM_ROOT_NOTE_ID ||
      noteId === SYSTEM_TRASH_NOTE_ID ||
      noteId === CALENDAR_NOTE_ID
    )
      throw new ConflictError("System notes cannot be cloned");
    this.assertParent(parentPlacementId);
    this.assertCanUseAsNormalParent(parentPlacementId);
    const t = now(),
      placementId = id();
    const next =
      position ??
      (
        this.store.sqlite
          .prepare(
            "SELECT COALESCE(MAX(position),-1)+1 p FROM placements WHERE parent_placement_id IS ?",
          )
          .get(parentPlacementId) as PositionRow | undefined
      )?.p ??
      0;
    this.store.sqlite
      .prepare("INSERT INTO placements VALUES (?,?,?,?,?,?)")
      .run(placementId, noteId, parentPlacementId, next, t, t);
    recordChange(this.store.sqlite, "placement", placementId, "created");
    return { id: placementId, noteId, parentPlacementId, position: next };
  }
  movePlacement(placementId: string, parentPlacementId: string, position: number) {
    this.movePlacements([placementId], parentPlacementId, position);
  }
  movePlacements(placementIds: string[], parentPlacementId: string, position: number) {
    const uniquePlacementIds = [...new Set(placementIds)];
    if (!uniquePlacementIds.length) throw new ConflictError("At least one placement is required");
    uniquePlacementIds.forEach((placementId) => this.assertNotSystemPlacement(placementId));
    this.store.sqlite.transaction(() => {
      const existing = this.store.sqlite
        .prepare(`SELECT id FROM placements WHERE id IN (${uniquePlacementIds.map(() => "?").join(",")})`)
        .all(...uniquePlacementIds) as Array<{ id: string }>;
      if (existing.length !== uniquePlacementIds.length)
        throw new NotFoundError("Placement not found");
      this.assertParent(parentPlacementId);
      this.assertCanUseAsNormalParent(parentPlacementId);
      if (uniquePlacementIds.some((placementId) => placementId === parentPlacementId || this.isDescendant(parentPlacementId, placementId)))
        throw new ConflictError(
          "A placement cannot be moved into itself or one of its descendants",
        );
      // `position` is an insertion index among the destination siblings.  Re-numbering
      // normal siblings keeps ordering deterministic after moves and inserts. System
      // placements use reserved negative positions and are protected from updates.
      const siblings = this.store.sqlite
        .prepare(
          `SELECT id FROM placements WHERE parent_placement_id=? AND id NOT IN (${uniquePlacementIds.map(() => "?").join(",")}) AND note_id NOT IN (?,?,?) ORDER BY position,id`,
        )
        .all(
          parentPlacementId,
          ...uniquePlacementIds,
          SYSTEM_ROOT_NOTE_ID,
          SYSTEM_TRASH_NOTE_ID,
          CALENDAR_NOTE_ID,
        ) as Array<{ id: string }>;
      const insertionIndex = Math.min(position, siblings.length);
      const orderedIds = [
        ...siblings.slice(0, insertionIndex).map((sibling) => sibling.id),
        ...uniquePlacementIds,
        ...siblings.slice(insertionIndex).map((sibling) => sibling.id),
      ];
      const update = this.store.sqlite.prepare(
        "UPDATE placements SET parent_placement_id=?,position=?,updated_at=? WHERE id=?",
      );
      const updatedAt = now();
      orderedIds.forEach((id, index) => update.run(parentPlacementId, index, updatedAt, id));
      // A move re-numbers the entire sibling list. Sync that list as one
      // atomic entity instead of emitting only the dragged placement.
      this.store.sqlite
        .prepare("INSERT INTO placement_order_versions(parent_placement_id,updated_at) VALUES (?,?) ON CONFLICT(parent_placement_id) DO UPDATE SET updated_at=excluded.updated_at")
        .run(parentPlacementId, updatedAt);
      // The order snapshot only describes siblings already under the destination.
      // Record every moved placement so peers receive their new parent ids.
      for (const placementId of uniquePlacementIds)
        recordChange(this.store.sqlite, "placement", placementId, "updated");
      recordChange(this.store.sqlite, "placement-order", parentPlacementId, "updated");
    })();
  }
  deletePlacement(placementId: string) {
    this.assertNotSystemPlacement(placementId);
    const undoId = id();
    this.store.sqlite.transaction(() => {
      const placements = this.placementSubtree(placementId);
      if (!placements.length) throw new NotFoundError("Placement not found");
      const affected = [...new Set(placements.map((placement) => placement.noteId))];
      this.store.sqlite.prepare("DELETE FROM placements WHERE id=?").run(placementId);
      const autoTrashedNoteIds = this.moveOrphanNotesToTrash(affected);
      const snapshot: PlacementSnapshot = { placements, autoTrashedNoteIds };
      this.recordPlacementDeletion(undoId, snapshot);
      for (const placement of placements)
        recordChange(this.store.sqlite, "placement", placement.id, "deleted");
      for (const noteId of autoTrashedNoteIds)
        recordChange(this.store.sqlite, "note", noteId, "deleted", now());
    })();
    return { undoId };
  }
  /** Removes expired undo snapshots and caps the remaining recent records. */
  prunePlacementDeletions(
    maxRecords = PLACEMENT_DELETION_MAX_RECORDS,
    retentionMs = PLACEMENT_DELETION_RETENTION_MS,
  ) {
    const keep = Math.max(0, Math.floor(maxRecords));
    const cutoff = now() - Math.max(0, retentionMs);
    return this.store.sqlite
      .prepare(
        `DELETE FROM placement_deletions
         WHERE created_at < ?
            OR id IN (
              SELECT id FROM placement_deletions
              ORDER BY created_at DESC
              LIMIT -1 OFFSET ?
            )`,
      )
      .run(cutoff, keep).changes;
  }
  private recordPlacementDeletion(undoId: string, snapshot: PlacementSnapshot) {
    this.store.sqlite
      .prepare(
        "INSERT INTO placement_deletions (id,snapshot_json,created_at,undone_at) VALUES (?,?,?,NULL)",
      )
      .run(undoId, JSON.stringify(snapshot), now());
    this.prunePlacementDeletions();
  }
  undoPlacementDeletion(undoId: string) {
    const record = this.store.sqlite
      .prepare("SELECT snapshot_json FROM placement_deletions WHERE id=? AND undone_at IS NULL")
      .get(undoId) as { snapshot_json: string } | undefined;
    if (!record) throw new NotFoundError("Undo record not found or already used");
    const snapshot = JSON.parse(record.snapshot_json) as PlacementSnapshot;
    if (!Array.isArray(snapshot.placements) || !Array.isArray(snapshot.autoTrashedNoteIds))
      throw new ConflictError("Invalid placement undo snapshot");
    this.store.sqlite.transaction(() => {
      // A restored placement is a new sync mutation. Retaining its original
      // timestamp can make a peer's later deletion tombstone win.
      const restoredAt = now();
      const snapshotIds = new Set(snapshot.placements.map((placement) => placement.id));
      for (const placement of snapshot.placements) {
        if (this.store.sqlite.prepare("SELECT 1 FROM placements WHERE id=?").get(placement.id))
          throw new ConflictError("A placement from this deletion has already been recreated");
      }
      const noteIds = new Set(
        snapshot.placements.map((p: { noteId: string }) => p.noteId),
      );
      for (const noteId of noteIds) {
        if (!this.store.sqlite.prepare("SELECT 1 FROM notes WHERE id=?").get(noteId))
          throw new ConflictError("Cannot undo deletion: a note has been permanently purged");
      }
      for (const noteId of snapshot.autoTrashedNoteIds) {
        this.store.sqlite
          .prepare("DELETE FROM placements WHERE note_id=? AND parent_placement_id=?")
          .run(noteId, SYSTEM_TRASH_PLACEMENT_ID);
        this.store.sqlite
          .prepare("UPDATE notes SET deleted_at=NULL,updated_at=? WHERE id=?")
          .run(now(), noteId);
      }
      const insert = this.store.sqlite.prepare(
        "INSERT INTO placements (id,note_id,parent_placement_id,position,created_at,updated_at) VALUES (?,?,?,?,?,?)",
      );
      for (const placement of snapshot.placements) {
        const parentPlacementId =
          placement.parentPlacementId && !snapshotIds.has(placement.parentPlacementId)
            ? this.normalParentExists(placement.parentPlacementId)
              ? placement.parentPlacementId
              : SYSTEM_ROOT_PLACEMENT_ID
            : placement.parentPlacementId;
        insert.run(
          placement.id,
          placement.noteId,
          parentPlacementId,
          placement.position,
          placement.createdAt,
          restoredAt,
        );
      }
      this.store.sqlite
        .prepare("UPDATE placement_deletions SET undone_at=? WHERE id=? AND undone_at IS NULL")
        .run(now(), undoId);
      for (const noteId of snapshot.autoTrashedNoteIds) addNoteToSearchIndex(this.store.sqlite, noteId);
      recordChanges(this.store.sqlite, [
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
    })();
    return { undoId };
  }
}
