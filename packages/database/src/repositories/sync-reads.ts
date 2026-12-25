import {
  CALENDAR_NOTE_ID,
  CALENDAR_PLACEMENT_ID,
  orderPlacements,
  SYSTEM_ROOT_NOTE_ID,
  SYSTEM_ROOT_PLACEMENT_ID,
  SYSTEM_TRASH_NOTE_ID,
  SYSTEM_TRASH_PLACEMENT_ID,
} from "@ygdria/contracts";
import { isSensitiveSettingKey } from "@ygdria/domain";
import type { SqliteDatabase } from "../connection.js";
import type { ContentCodec } from "../content-codec.js";
import { readAttachmentIds } from "../projections/note-links.js";
import { recordChange } from "../sync-change-log.js";

const SYSTEM_NOTE_IDS = new Set([SYSTEM_ROOT_NOTE_ID, SYSTEM_TRASH_NOTE_ID, CALENDAR_NOTE_ID]);
const SYSTEM_PLACEMENT_IDS = new Set([
  SYSTEM_ROOT_PLACEMENT_ID,
  SYSTEM_TRASH_PLACEMENT_ID,
  CALENDAR_PLACEMENT_ID,
]);

export type SyncSqlite = SqliteDatabase;

export type SyncEntityChange = {
  changeId: number;
  entityType: string;
  entityId: string;
  changeKind: string;
  data: Record<string, unknown> | null;
  createdAt?: number;
};

const NOTE_METADATA =
  "id,title,type,content_codec,content_size,content_hash,is_protected,properties_json,version,deleted_at,archived_at,created_at,updated_at";
const ATTACHMENT_COLS = "id,filename,content_hash contentHash";
const PLACEMENT_COLS =
  "id,note_id noteId,parent_placement_id parentPlacementId,position,created_at createdAt,updated_at updatedAt";
const ATTACHMENT_FULL_COLS =
  "id,filename,mime_type mimeType,size,storage_key storageKey,content_hash contentHash,created_at createdAt";
const REVISION_COLS =
  "id,note_id noteId,note_type noteType,code_language codeLanguage,content_data contentData,content_codec contentCodec,content_hash contentHash,created_at createdAt";
function sqlInParams(ids: string[]): string {
  return ids.map(() => "?").join(",");
}

const SQLITE_IN_CHUNK_SIZE = 500;

function selectInChunks<T>(
  sqlite: SyncSqlite,
  ids: readonly string[],
  table: string,
  columns: string,
  key = "id",
): T[] {
  const rows: T[] = [];
  for (let start = 0; start < ids.length; start += SQLITE_IN_CHUNK_SIZE) {
    const chunk = ids.slice(start, start + SQLITE_IN_CHUNK_SIZE);
    rows.push(
      ...(sqlite
        .prepare(`SELECT ${columns} FROM ${table} WHERE ${key} IN (${sqlInParams(chunk)})`)
        .all(...chunk) as T[]),
    );
  }
  return rows;
}

type NoteRow = {
  id: string;
  title: string;
  type: string;
  content_data: Buffer;
  content_codec: string;
  content_size: number;
  content_hash: string;
  plain_text: string;
  is_protected: number;
  properties_json: string;
  version: number;
  deleted_at: number | null;
  archived_at: number | null;
  created_at: number;
  updated_at: number;
};

type AttachmentRow = { id: string; filename: string; contentHash: string };

/**
 * Resolve a list of SyncChange entries into full entity snapshots for the
 * incremental sync response. Returns the current state of each entity.
 * Permanently deleted entities are returned as deletion events.
 *
 * Uses batch queries grouped by entity type instead of per-row queries,
 * and batch-fetches attachment references for all notes in a single query.
 */
export function resolveChangeEntities(
  sqlite: SyncSqlite,
  _attachmentRoot: string,
  changes: Array<{
    id: number;
    entityType: string;
    entityId: string;
    changeKind: string;
    createdAt: number;
  }>,
  includeNoteContent = true,
): Array<{
  changeId: number;
  entityType: string;
  entityId: string;
  changeKind: string;
  createdAt: number;
  data: Record<string, unknown> | null;
}> {
  const filtered = changes.filter(
    (c) =>
      c.entityType !== "relation" &&
      !(c.entityType === "setting" && isSensitiveSettingKey(c.entityId)),
  );
  if (filtered.length === 0) return [];

  const result: Array<{
    changeId: number;
    entityType: string;
    entityId: string;
    changeKind: string;
    createdAt: number;
    data: Record<string, unknown> | null;
  }> = new Array(filtered.length);

  // Group changes by entity type, preserving index for result ordering
  const byType = new Map<string, Array<{ index: number; entityId: string; changeKind: string }>>();
  for (let i = 0; i < filtered.length; i++) {
    const c = filtered[i];
    let bucket = byType.get(c.entityType);
    if (!bucket) {
      bucket = [];
      byType.set(c.entityType, bucket);
    }
    bucket.push({ index: i, entityId: c.entityId, changeKind: c.changeKind });
  }

  // Batch query notes: gather all non-deleted note IDs, fetch rows, then batch-fetch attachments
  const noteBucket = byType.get("note");
  if (noteBucket) {
    const liveIds = [...new Set(noteBucket.map((e) => e.entityId))];
    const hasAttachments = !!sqlite.prepare("SELECT 1 FROM attachments LIMIT 1").get();
    const noteMap = new Map<string, NoteRow>();
    if (liveIds.length > 0) {
      const payload = includeNoteContent
        ? ",content_data,plain_text"
        : hasAttachments
          ? ",CASE WHEN is_protected=0 AND type='text' THEN content_data END content_data"
          : "";
      const rows = selectInChunks<NoteRow>(sqlite, liveIds, "notes", NOTE_METADATA + payload);
      for (const row of rows) noteMap.set(row.id, row);
    }

    const trashed = [...noteMap.values()]
      .filter((row) => row.deleted_at !== null)
      .map((row) => row.id);
    const origins = new Map(
      selectInChunks<{ note_id: string; placements_json: string }>(
        sqlite,
        trashed,
        "trash_origins",
        "note_id, placements_json",
        "note_id",
      ).map((row) => [row.note_id, JSON.parse(row.placements_json)]),
    );

    // Batch fetch all attachment references in one query
    const allAttachmentIds = new Set<string>();
    const attachmentIdsByNote = new Map<string, string[]>();
    for (const row of noteMap.values()) {
      if (!hasAttachments || row.is_protected || row.type === "code") continue;
      const ids = [...readAttachmentIds(row.content_data, row.content_codec as ContentCodec)];
      attachmentIdsByNote.set(row.id, ids);
      for (const id of ids) allAttachmentIds.add(id);
    }
    const attachmentMap = new Map<string, AttachmentRow>();
    if (allAttachmentIds.size > 0) {
      const ids = [...allAttachmentIds];
      const attRows = selectInChunks<AttachmentRow>(sqlite, ids, "attachments", ATTACHMENT_COLS);
      for (const row of attRows) attachmentMap.set(row.id, row);
    }

    for (const entry of noteBucket) {
      const change = filtered[entry.index];
      const row = noteMap.get(entry.entityId);
      let data: Record<string, unknown> | null = null;
      if (row) {
        const attachmentRefs = (attachmentIdsByNote.get(row.id) ?? [])
          .map((id) => attachmentMap.get(id))
          .filter((v): v is AttachmentRow => Boolean(v));
        data = {
          id: row.id,
          title: row.title,
          type: row.type,
          ...(includeNoteContent ? { contentData: row.content_data.toString("base64") } : {}),
          contentCodec: row.content_codec,
          contentSize: row.content_size,
          contentHash: row.content_hash,
          ...(includeNoteContent ? { plainText: row.plain_text } : {}),
          propertiesJson: row.properties_json,
          isProtected: Boolean(row.is_protected),
          version: row.version,
          deletedAt: row.deleted_at,
          ...(origins.has(row.id) ? { trashOrigins: origins.get(row.id) } : {}),
          archivedAt: row.archived_at,
          createdAt: row.created_at,
          updatedAt: row.updated_at,
          attachmentRefs,
        };
      }
      result[entry.index] = {
        changeId: change.id,
        entityType: "note",
        entityId: entry.entityId,
        changeKind: data
          ? change.changeKind === "deleted"
            ? "updated"
            : change.changeKind
          : "deleted",
        createdAt: change.createdAt,
        data,
      };
    }
  }

  // Batch query placements
  const placementBucket = byType.get("placement");
  if (placementBucket) {
    const liveIds = placementBucket
      .filter((e) => e.changeKind !== "deleted")
      .map((e) => e.entityId);
    const placementMap = new Map<string, Record<string, unknown>>();
    if (liveIds.length > 0) {
      const rows = selectInChunks<Record<string, unknown>>(
        sqlite,
        liveIds,
        "placements",
        PLACEMENT_COLS,
      );
      for (const row of rows) placementMap.set(row.id as string, row);
    }
    for (const entry of placementBucket) {
      const change = filtered[entry.index];
      if (entry.changeKind === "deleted") {
        result[entry.index] = {
          changeId: change.id,
          entityType: "placement",
          entityId: entry.entityId,
          changeKind: "deleted",
          createdAt: change.createdAt,
          data: null,
        };
        continue;
      }
      const data = placementMap.get(entry.entityId) ?? null;
      result[entry.index] = {
        changeId: change.id,
        entityType: "placement",
        entityId: entry.entityId,
        changeKind: data ? change.changeKind : "deleted",
        createdAt: change.createdAt,
        data,
      };
    }
  }

  // Batch query placement-order
  const orderBucket = byType.get("placement-order");
  if (orderBucket) {
    for (const entry of orderBucket) {
      const change = filtered[entry.index];
      if (entry.changeKind === "deleted") {
        result[entry.index] = {
          changeId: change.id,
          entityType: "placement-order",
          entityId: entry.entityId,
          changeKind: "deleted",
          createdAt: change.createdAt,
          data: null,
        };
        continue;
      }
      const version = sqlite
        .prepare(
          "SELECT updated_at updatedAt FROM placement_order_versions WHERE parent_placement_id=?",
        )
        .get(entry.entityId) as { updatedAt: number } | undefined;
      let data: Record<string, unknown> | null = null;
      if (version) {
        const placementIds = (
          sqlite
            .prepare(
              "SELECT id FROM placements WHERE parent_placement_id=? AND note_id NOT IN (?,?,?) ORDER BY position,id",
            )
            .all(
              entry.entityId,
              SYSTEM_ROOT_NOTE_ID,
              SYSTEM_TRASH_NOTE_ID,
              CALENDAR_NOTE_ID,
            ) as Array<{ id: string }>
        ).map((row) => row.id);
        data = { parentPlacementId: entry.entityId, placementIds, updatedAt: version.updatedAt };
      }
      result[entry.index] = {
        changeId: change.id,
        entityType: "placement-order",
        entityId: entry.entityId,
        changeKind: data ? change.changeKind : "deleted",
        createdAt: change.createdAt,
        data,
      };
    }
  }

  // Batch query attachments
  const attBucket = byType.get("attachment");
  if (attBucket) {
    const liveIds = attBucket.filter((e) => e.changeKind !== "deleted").map((e) => e.entityId);
    const attMap = new Map<string, Record<string, unknown>>();
    if (liveIds.length > 0) {
      const rows = selectInChunks<Record<string, unknown>>(
        sqlite,
        liveIds,
        "attachments",
        ATTACHMENT_FULL_COLS,
      );
      for (const row of rows) attMap.set(row.id as string, row);
    }
    for (const entry of attBucket) {
      const change = filtered[entry.index];
      if (entry.changeKind === "deleted") {
        result[entry.index] = {
          changeId: change.id,
          entityType: "attachment",
          entityId: entry.entityId,
          changeKind: "deleted",
          createdAt: change.createdAt,
          data: null,
        };
        continue;
      }
      const row = attMap.get(entry.entityId);
      result[entry.index] = {
        changeId: change.id,
        entityType: "attachment",
        entityId: entry.entityId,
        changeKind: row ? change.changeKind : "deleted",
        createdAt: change.createdAt,
        data: row ? { ...row, dataBase64: "" } : null,
      };
    }
  }

  // Batch query revisions
  const revBucket = byType.get("revision");
  if (revBucket) {
    const liveIds = revBucket.filter((e) => e.changeKind !== "deleted").map((e) => e.entityId);
    const revMap = new Map<string, Record<string, unknown>>();
    if (liveIds.length > 0) {
      const rows = selectInChunks<Record<string, unknown>>(
        sqlite,
        liveIds,
        "revisions",
        REVISION_COLS,
      );
      for (const row of rows) {
        revMap.set(row.id as string, {
          ...row,
          contentData: Buffer.from(row.contentData as Buffer).toString("base64"),
        });
      }
    }
    for (const entry of revBucket) {
      const change = filtered[entry.index];
      if (entry.changeKind === "deleted") {
        result[entry.index] = {
          changeId: change.id,
          entityType: "revision",
          entityId: entry.entityId,
          changeKind: "deleted",
          createdAt: change.createdAt,
          data: null,
        };
        continue;
      }
      const data = revMap.get(entry.entityId) ?? null;
      result[entry.index] = {
        changeId: change.id,
        entityType: "revision",
        entityId: entry.entityId,
        changeKind: data ? change.changeKind : "deleted",
        createdAt: change.createdAt,
        data,
      };
    }
  }

  // Batch query settings
  const settingBucket = byType.get("setting");
  if (settingBucket) {
    const liveIds = settingBucket.filter((e) => e.changeKind !== "deleted").map((e) => e.entityId);
    const settingMap = new Map<string, Record<string, unknown>>();
    if (liveIds.length > 0) {
      const rows = selectInChunks<Record<string, unknown>>(
        sqlite,
        liveIds,
        "settings",
        "key,value,updated_at updatedAt",
        "key",
      );
      for (const row of rows) settingMap.set(row.key as string, row);
    }
    for (const entry of settingBucket) {
      const change = filtered[entry.index];
      if (entry.changeKind === "deleted") {
        result[entry.index] = {
          changeId: change.id,
          entityType: "setting",
          entityId: entry.entityId,
          changeKind: "deleted",
          createdAt: change.createdAt,
          data: null,
        };
        continue;
      }
      const data = settingMap.get(entry.entityId) ?? null;
      result[entry.index] = {
        changeId: change.id,
        entityType: "setting",
        entityId: entry.entityId,
        changeKind: data ? change.changeKind : "deleted",
        createdAt: change.createdAt,
        data,
      };
    }
  }

  return result;
}

export function fullSnapshotChanges(sqlite: SyncSqlite) {
  const changes: Array<{
    id: number;
    entityType: string;
    entityId: string;
    changeKind: string;
    createdAt: number;
  }> = [];
  let id = 0;
  for (const row of sqlite
    .prepare("SELECT id,updated_at updatedAt FROM notes ORDER BY created_at,id")
    .all() as Array<{ id: string; updatedAt: number }>)
    changes.push({
      id: ++id,
      entityType: "note",
      entityId: row.id,
      changeKind: "updated",
      createdAt: row.updatedAt,
    });
  const placementRows = sqlite
    .prepare(
      "SELECT id,parent_placement_id parentPlacementId,updated_at updatedAt FROM placements WHERE parent_placement_id IS NULL OR parent_placement_id != ?",
    )
    .all(SYSTEM_TRASH_PLACEMENT_ID) as Array<{
    id: string;
    parentPlacementId: string | null;
    updatedAt: number;
  }>;
  for (const row of orderPlacements(placementRows, (row) => row)) {
    changes.push({
      id: ++id,
      entityType: "placement",
      entityId: row.id,
      changeKind: "updated",
      createdAt: row.updatedAt,
    });
  }
  for (const row of sqlite
    .prepare("SELECT id,created_at createdAt FROM revisions ORDER BY created_at,id")
    .all() as Array<{ id: string; createdAt: number }>)
    changes.push({
      id: ++id,
      entityType: "revision",
      entityId: row.id,
      changeKind: "created",
      createdAt: row.createdAt,
    });
  for (const row of sqlite
    .prepare("SELECT key,updated_at updatedAt FROM settings ORDER BY key")
    .all() as Array<{ key: string; updatedAt: number }>)
    if (!isSensitiveSettingKey(row.key))
      changes.push({
        id: ++id,
        entityType: "setting",
        entityId: row.key,
        changeKind: "updated",
        createdAt: row.updatedAt,
      });
  return changes;
}

/** Build a complete, dependency-ordered baseline without exposing note bodies
 * outside the existing sync protocol. Placements must follow their parent so
 * a fresh receiver never violates its parent_placement_id foreign key. */
export function rebuildSyncBaseline(sqlite: SyncSqlite) {
  const noteIds = (sqlite.prepare("SELECT id FROM notes").all() as Array<{ id: string }>).map(
    (row) => row.id,
  );
  const placementRows = sqlite
    .prepare("SELECT id,parent_placement_id parentPlacementId FROM placements")
    .all() as Array<{ id: string; parentPlacementId: string | null }>;
  const placementIds = orderPlacements(placementRows, (row) => row, true).map((row) => row.id);
  const revisionIds = (
    sqlite.prepare("SELECT id FROM revisions").all() as Array<{ id: string }>
  ).map((row) => row.id);
  const settingIds = (sqlite.prepare("SELECT key FROM settings").all() as Array<{ key: string }>)
    .map((row) => row.key)
    .filter((key) => !isSensitiveSettingKey(key));
  sqlite.transaction(() => {
    for (const id of noteIds) recordChange(sqlite, "note", id, "updated");
    for (const id of placementIds) recordChange(sqlite, "placement", id, "updated");
    for (const id of revisionIds) recordChange(sqlite, "revision", id, "created");
    for (const id of settingIds) recordChange(sqlite, "setting", id, "updated");
  })();
  return {
    notes: noteIds.length,
    placements: placementIds.length,
    revisions: revisionIds.length,
    settings: settingIds.length,
  };
}
