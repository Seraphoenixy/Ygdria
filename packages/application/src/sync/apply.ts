import {
  CALENDAR_NOTE_ID,
  CALENDAR_PLACEMENT_ID,
  orderSyncChanges,
  trashOriginsSchema,
  SYNC_MAX_CLOCK_SKEW_MS,
  SYSTEM_ROOT_NOTE_ID,
  SYSTEM_ROOT_PLACEMENT_ID,
  SYSTEM_TRASH_NOTE_ID,
  SYSTEM_TRASH_PLACEMENT_ID,
} from "@ygdria/contracts";
import { acceptNote, isSensitiveSettingKey, placementOrder, receiveClock } from "@ygdria/domain";
import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { applyNoteChange, clearPlaintextHistory } from "../notes/apply.js";
import type {
  ChangeKind,
  ContentCodec,
  NoteAttachments,
  Notebook,
  SyncWrites,
} from "../ports/index.js";
const SYSTEM_NOTE_IDS = new Set([SYSTEM_ROOT_NOTE_ID, SYSTEM_TRASH_NOTE_ID, CALENDAR_NOTE_ID]);
const SYSTEM_PLACEMENT_IDS = new Set([
  SYSTEM_ROOT_PLACEMENT_ID,
  SYSTEM_TRASH_PLACEMENT_ID,
  CALENDAR_PLACEMENT_ID,
]);

export type SyncEntityChange = {
  changeId: number;
  entityType: string;
  entityId: string;
  changeKind: string;
  data: Record<string, unknown> | null;
  createdAt?: number;
};

type SyncRepository = SyncWrites &
  Pick<
    Notebook,
    | "rememberOrigins"
    | "revisionIds"
    | "removeRevisions"
    | "readAttachmentIds"
    | "referencedAttachmentIds"
    | "recordChange"
    | "addNoteToSearchIndex"
    | "removeNoteFromSearchIndex"
    | "replaceNoteLinks"
    | "pruneNoteRevisions"
    | "enqueueStorageCleanup"
    | "run"
  >;
function entityDeletedAtOrAfter(
  repo: SyncRepository,
  entityType: string,
  entityId: string,
  timestamp: number,
): boolean {
  const row = repo.lastDelete(entityType, entityId);
  return row.deletedAt !== null && row.deletedAt >= timestamp;
}

export function noteWouldAcceptSyncUpdate(repo: SyncRepository, noteId: string, timestamp: number) {
  const current = repo.versionTime(noteId);
  return acceptNote(
    timestamp,
    current?.updatedAt,
    entityDeletedAtOrAfter(repo, "note", noteId, timestamp),
  );
}

/** Compare note state separately from local versions, timestamps and storage encoding. */
function syncNoteState(repo: SyncRepository, noteId: string) {
  return repo.noteState(noteId);
}

function noteMatchesSyncState(
  local: NonNullable<ReturnType<typeof syncNoteState>>,
  data: Record<string, unknown>,
): boolean {
  if (
    local.title !== data.title ||
    local.type !== data.type ||
    local.contentHash !== data.contentHash ||
    Boolean(local.isProtected) !== data.isProtected ||
    (local.deletedAt === null) !== (data.deletedAt === null) ||
    (local.archivedAt === null) !== (data.archivedAt === null)
  )
    return false;
  if (local.propertiesJson === data.propertiesJson) return true;
  if (typeof data.propertiesJson !== "string") return false;
  try {
    return isDeepStrictEqual(JSON.parse(local.propertiesJson), JSON.parse(data.propertiesJson));
  } catch {
    return false;
  }
}

export function cleanupUnreferencedSyncAttachments(
  repo: SyncRepository,
  candidates: Set<string>,
  recordOutbound: boolean,
) {
  if (candidates.size === 0) return;
  let referenced: Set<string>;
  try {
    referenced = repo.referencedAttachmentIds();
  } catch {
    return;
  }
  const attachments = repo.attachmentRows();
  const timestamp = Date.now();
  for (const attachment of attachments) {
    if (!candidates.has(attachment.id) || referenced.has(attachment.id)) continue;
    repo.removeAttachment(attachment.id);
    repo.enqueueStorageCleanup(attachment.storageKey, "sync-reference-removed", timestamp);
    if (recordOutbound) repo.recordChange("attachment", attachment.id, "deleted");
  }
}

/** A change that was NOT applied because last-write-wins rejected it: the local
 * entity was newer than the incoming record. Surfaced so clients can flag a
 * sync divergence instead of silently losing the losing side's edit. */
export type RejectedSyncChange = {
  entityType: string;
  entityId: string;
  localUpdatedAt: number;
  localVersion: number;
};

/** Apply peer records with strict timestamp comparison so echoed records do
 * not create an endless sync loop. Attachments themselves are copied through
 * the by-hash endpoint after their owning note has been accepted. */
export function applySyncChanges(
  repo: SyncRepository,
  changes: SyncEntityChange[],
  recordOutbound = true,
  sourceKey?: string,
  sourcePeer?: string,
): { applied: number; rejected: RejectedSyncChange[] } {
  let applied = 0;
  const rejected: RejectedSyncChange[] = [];
  const attachmentCleanupCandidates = new Set<string>();
  const collectAttachments = (note: NoteAttachments | undefined, replacement?: NoteAttachments) => {
    if (!note || note.is_protected || note.type === "code") return;
    try {
      const ids = repo.readAttachmentIds(note.content_data, note.content_codec);
      if (!ids.size) return;
      const retained =
        replacement && !replacement.is_protected && replacement.type !== "code"
          ? repo.readAttachmentIds(replacement.content_data, replacement.content_codec)
          : undefined;
      for (const id of ids) {
        if (!retained?.has(id)) attachmentCleanupCandidates.add(id);
      }
    } catch {
      // Keep attachments when their source content cannot be decoded.
    }
  };
  const logChange = (
    entityType: string,
    entityId: string,
    changeKind: ChangeKind,
    createdAt?: number,
  ) => {
    if (recordOutbound) repo.recordChange(entityType, entityId, changeKind, createdAt, sourceKey);
  };
  const ordered = orderSyncChanges(changes);
  const { capped, capRecord } = receiveClock(Date.now(), SYNC_MAX_CLOCK_SKEW_MS);
  repo.run(() => {
    for (const change of ordered) {
      if (change.entityType === "setting" && isSensitiveSettingKey(change.entityId)) continue;
      const timestamp = capped(
        Number(change.createdAt ?? (change.data as { updatedAt?: number } | null)?.updatedAt ?? 0),
      );
      if (!Number.isSafeInteger(timestamp) || timestamp < 0) continue;
      if (change.entityType === "attachment" && change.changeKind === "deleted") {
        // Explicit attachment deletions are reconciled through the same
        // reference-aware cleanup used for content-driven removals, so a peer
        // only drops the metadata row when nothing local still references it.
        attachmentCleanupCandidates.add(change.entityId);
        continue;
      }
      if (change.entityType === "note") {
        // System notes are provisioned locally by each database (root, trash,
        // calendar) and cannot be edited or deleted through the note API, so a
        // snapshot copy of them must never become a mergeable record.
        if (SYSTEM_NOTE_IDS.has(change.entityId)) continue;
        if (change.changeKind === "deleted") {
          if (!noteWouldAcceptSyncUpdate(repo, change.entityId, timestamp)) continue;
          const existing = repo.deletionState(change.entityId);
          if (!existing || existing.deletedAt !== null) {
            if (existing) {
              const deleted = repo.purgeNote(change.entityId);
              collectAttachments(deleted);
            }
            // The change log is the only deletion boundary. The product
            // requires the tombstone table to be empty after permanent deletion.
            if (existing) {
              logChange("note", change.entityId, "deleted", timestamp);
              applied += 1;
            }
            continue;
          }
          repo.removeNoteFromSearchIndex(change.entityId);
          // Active locally: the peer deleted it but we still have it live (a
          // conflict, e.g. we restored after the peer trashed). Soft-delete to
          // trash so it stays recoverable rather than silently destroying
          // possibly-restored content.
          const result = repo.trashNote(timestamp, timestamp, change.entityId, timestamp);
          if (result.changes) {
            const hasTrashPlacement = repo.hasTrash(change.entityId, SYSTEM_TRASH_PLACEMENT_ID);
            if (!hasTrashPlacement) {
              const position = repo.trashIndex(SYSTEM_TRASH_PLACEMENT_ID).p;
              repo.addTrash({
                id: randomUUID(),
                noteId: change.entityId,
                parent: SYSTEM_TRASH_PLACEMENT_ID,
                position,
                created: timestamp,
                updated: timestamp,
              });
            }
            logChange("note", change.entityId, "deleted");
            applied += 1;
          }
          continue;
        }
        const d = capRecord(change.data as Record<string, unknown> | null);
        if (!d || typeof d.contentData !== "string" || typeof d.updatedAt !== "number") continue;
        const acceptsUpdate = noteWouldAcceptSyncUpdate(repo, String(d.id), d.updatedAt);
        if (!acceptsUpdate) {
          const local = syncNoteState(repo, String(d.id));
          if (local && !noteMatchesSyncState(local, d))
            rejected.push({
              entityType: "note",
              entityId: String(d.id),
              localUpdatedAt: local.updatedAt,
              localVersion: local.version,
            });
          continue;
        }
        const previous = repo.previousNote(String(d.id));
        const contentData = Buffer.from(d.contentData, "base64");
        const contentCodec = d.contentCodec as ContentCodec;
        const bodyChanged =
          !previous ||
          previous.content_hash !== d.contentHash ||
          Boolean(previous.is_protected) !== Boolean(d.isProtected) ||
          previous.type !== d.type;
        if (bodyChanged) {
          collectAttachments(previous, {
            content_data: contentData,
            content_codec: contentCodec,
            is_protected: d.isProtected ? 1 : 0,
            type: String(d.type),
          });
        }
        repo.removeNoteFromSearchIndex(String(d.id));
        // The latest delete change-log row is the anti-resurrection boundary.
        // A genuinely newer edit still wins under last-write-wins.
        const result = repo.upsertNote({
          id: d.id,
          title: d.title,
          type: d.type,
          data: contentData,
          codec: d.contentCodec,
          size: d.contentSize,
          hash: d.contentHash,
          plainText: d.plainText,
          protectedFlag: d.isProtected ? 1 : 0,
          properties: d.propertiesJson,
          version: d.version,
          deletedAt: d.deletedAt,
          archivedAt: d.archivedAt,
          createdAt: d.createdAt,
          updatedAt: d.updatedAt,
        });
        if (result.changes) {
          if (d.isProtected) clearPlaintextHistory(repo, String(d.id), logChange);
          if (d.deletedAt === null) {
            const trashPlacements = repo.trashRows(String(d.id), SYSTEM_TRASH_PLACEMENT_ID);
            const removePlacement = repo.removePlacement;
            for (const placement of trashPlacements) {
              removePlacement(placement.id);
              logChange("placement", placement.id, "deleted");
            }
          }
          if (typeof d.deletedAt === "number") {
            if (d.trashOrigins !== undefined) {
              const origins = trashOriginsSchema.parse(d.trashOrigins);
              repo.rememberOrigins(String(d.id), origins.filter(origin =>
                origin.noteId === d.id && !SYSTEM_PLACEMENT_IDS.has(origin.id) &&
                origin.parentPlacementId !== SYSTEM_TRASH_PLACEMENT_ID));
            }
            // Trash placements are local views. Reconcile stale active clones
            // even when a snapshot arrives after their deletion logs were pruned.
            const placements = repo.livePlacements(String(d.id), SYSTEM_TRASH_PLACEMENT_ID);
            for (const placement of placements) {
              repo.removePlacement(placement.id);
              logChange("placement", placement.id, "deleted");
            }
            const hasTrashPlacement = repo.hasTrash(String(d.id), SYSTEM_TRASH_PLACEMENT_ID);
            if (!hasTrashPlacement) {
              const position = repo.trashIndex(SYSTEM_TRASH_PLACEMENT_ID).p;
              repo.replaceTrash({
                id: randomUUID(),
                noteId: String(d.id),
                parent: SYSTEM_TRASH_PLACEMENT_ID,
                position,
                created: d.deletedAt,
                updated: d.updatedAt,
              });
            }
          }
          applyNoteChange(repo, {
            id: String(d.id),
            type: String(d.type),
            protected: !!d.isProtected,
            kind: "updated",
            body: bodyChanged ? { data: contentData, codec: contentCodec } : undefined,
            log: recordOutbound ? { sourceKey } : false,
          });
          applied += 1;
        }
      } else if (change.entityType === "placement-order") {
        const d = capRecord(change.data as Record<string, unknown> | null);
        if (
          !d ||
          typeof d.parentPlacementId !== "string" ||
          !Array.isArray(d.placementIds) ||
          !d.placementIds.every((id) => typeof id === "string") ||
          typeof d.updatedAt !== "number"
        )
          continue;
        const accepted = repo.orderVersion(d.parentPlacementId, d.updatedAt);
        if (!accepted.changes) continue;
        const current = repo.currentPositions(
          d.parentPlacementId,
          SYSTEM_ROOT_NOTE_ID,
          SYSTEM_TRASH_NOTE_ID,
          CALENDAR_NOTE_ID,
        );
        const order = placementOrder(
          current.map((row) => row.id),
          d.placementIds,
        );
        const update = repo.setPosition;
        order.forEach((id, position) => update(position, d.updatedAt, id, d.parentPlacementId));
        logChange("placement-order", d.parentPlacementId, "updated");
        applied += 1;
      } else if (change.entityType === "placement") {
        if (change.changeKind === "deleted") {
          const result = repo.removeOlderPlacement(change.entityId, timestamp);
          if (result.changes) {
            logChange("placement", change.entityId, "deleted");
            applied += 1;
          }
          continue;
        }
        const d = capRecord(change.data as Record<string, unknown> | null);
        if (!d || typeof d.noteId !== "string" || typeof d.updatedAt !== "number") continue;
        if (entityDeletedAtOrAfter(repo, "placement", String(d.id), d.updatedAt)) continue;
        // System placements have immutable note_id and parent_placement_id enforced by
        // `placements_system_cannot_be_moved` (BEFORE UPDATE OF note_id, parent_placement_id).
        // Even an identical value in SET triggers that abort, so only update position/updated_at.
        const keepLocation = SYSTEM_PLACEMENT_IDS.has(String(d.id));
        const result = repo.upsertPlacement({
          id: d.id,
          noteId: d.noteId,
          parent: d.parentPlacementId ?? null,
          position: d.position,
          createdAt: d.createdAt,
          updatedAt: d.updatedAt,
          keepLocation,
        });
        if (result.changes) {
          logChange("placement", String(d.id), "updated");
          applied += 1;
        }
      } else if (change.entityType === "revision") {
        if (change.changeKind === "deleted") {
          const result = repo.removeRevision(change.entityId);
          if (result.changes) {
            logChange("revision", change.entityId, "deleted");
            applied += 1;
          }
          continue;
        }
        const d = capRecord(change.data as Record<string, unknown> | null);
        if (
          !d ||
          typeof d.id !== "string" ||
          typeof d.noteId !== "string" ||
          typeof d.contentData !== "string" ||
          typeof d.contentCodec !== "string" ||
          typeof d.contentHash !== "string" ||
          typeof d.createdAt !== "number"
        )
          continue;
        const result = repo.saveRevision({
          noteType: d.noteType === "code" || d.noteType === "text" ? d.noteType : null,
          codeLanguage: typeof d.codeLanguage === "string" ? d.codeLanguage : null,
          id: d.id,
          noteId: d.noteId,
          data: Buffer.from(d.contentData, "base64"),
          codec: d.contentCodec,
          hash: d.contentHash,
          createdAt: d.createdAt,
          parentId: d.noteId,
        });
        if (result.changes) {
          logChange("revision", String(d.id), "created");
          repo.pruneNoteRevisions(d.noteId);
          applied += 1;
        }
      } else if (change.entityType === "setting") {
        if (change.changeKind === "deleted") {
          const result = repo.removeSetting(change.entityId, timestamp);
          if (result.changes) {
            logChange("setting", change.entityId, "deleted");
            applied += 1;
          }
          continue;
        }
        const d = capRecord(change.data as Record<string, unknown> | null);
        if (
          !d ||
          typeof d.key !== "string" ||
          typeof d.value !== "string" ||
          typeof d.updatedAt !== "number" ||
          d.key !== change.entityId ||
          isSensitiveSettingKey(d.key)
        )
          continue;
        if (entityDeletedAtOrAfter(repo, "setting", d.key, d.updatedAt)) continue;
        const result = repo.upsertSetting(d.key, d.value, d.updatedAt);
        if (result.changes) {
          logChange("setting", d.key, "updated");
          applied += 1;
        }
      }
    }
    cleanupUnreferencedSyncAttachments(repo, attachmentCleanupCandidates, recordOutbound);
    if (sourcePeer) {
      for (const change of changes) {
        if (change.entityType === "note" && change.changeKind !== "deleted")
          repo.remember(sourcePeer, change.entityId);
      }
    }
  });
  return { applied, rejected };
}
