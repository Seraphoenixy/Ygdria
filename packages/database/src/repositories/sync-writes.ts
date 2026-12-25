import type { NoteAttachments, SyncWrites } from "@ygdria/application/ports";
import type { SqliteDatabase } from "../connection.js";
export function syncWrites(sqlite: SqliteDatabase): SyncWrites {
  return {
    remember: (peer, id) =>
      sqlite
        .prepare(
          "INSERT INTO sync_peer_objects(peer_id,entity_id) SELECT ?,? WHERE EXISTS(SELECT 1 FROM notes WHERE id=?) ON CONFLICT(peer_id,entity_id) DO UPDATE SET pending_generation=NULL",
        )
        .run(peer, id, id),
    lastDelete: (entityType, entityId) =>
      sqlite
        .prepare(
          "SELECT MAX(created_at) deletedAt FROM sync_change_log WHERE entity_type=? AND entity_id=? AND change_kind='deleted'",
        )
        .get(entityType, entityId) as { deletedAt: number | null },
    versionTime: (noteId) =>
      sqlite.prepare("SELECT updated_at updatedAt FROM notes WHERE id=?").get(noteId) as
        { updatedAt: number } | undefined,
    noteState: (noteId) =>
      sqlite
        .prepare(
          "SELECT title,type,content_hash contentHash,is_protected isProtected,properties_json propertiesJson,version,deleted_at deletedAt,archived_at archivedAt,updated_at updatedAt FROM notes WHERE id=?",
        )
        .get(noteId) as
        | {
            title: string;
            type: string;
            contentHash: string;
            isProtected: number;
            propertiesJson: string;
            version: number;
            deletedAt: number | null;
            archivedAt: number | null;
            updatedAt: number;
          }
        | undefined,
    attachmentRows: () =>
      sqlite.prepare("SELECT id,storage_key storageKey FROM attachments").all() as Array<{
        id: string;
        storageKey: string;
      }>,
    removeAttachment: (id) => sqlite.prepare("DELETE FROM attachments WHERE id=?").run(id),
    deletionState: (entityId) =>
      sqlite.prepare("SELECT deleted_at deletedAt FROM notes WHERE id=?").get(entityId) as
        { deletedAt: number | null } | undefined,
    purgeNote: (entityId) =>
      sqlite
        .prepare(
          "DELETE FROM notes WHERE id=? RETURNING content_data,content_codec,is_protected,type",
        )
        .get(entityId) as NoteAttachments,
    trashNote: (deletedAt, updatedAt, id, before) =>
      sqlite
        .prepare(
          "UPDATE notes SET deleted_at=?,updated_at=?,version=version+1 WHERE id=? AND updated_at < ?",
        )
        .run(deletedAt, updatedAt, id, before),
    hasTrash: (entityId, trashId) =>
      Boolean(
        sqlite
          .prepare("SELECT 1 FROM placements WHERE note_id=? AND parent_placement_id=?")
          .get(entityId, trashId),
      ),
    trashIndex: (trashId) =>
      sqlite
        .prepare(
          "SELECT COALESCE(MAX(position),-1)+1 p FROM placements WHERE parent_placement_id=?",
        )
        .get(trashId) as { p: number },
    addTrash: ({ id, noteId, parent, position, created, updated }) =>
      sqlite
        .prepare(
          "INSERT OR IGNORE INTO placements (id,note_id,parent_placement_id,position,created_at,updated_at) VALUES (?,?,?,?,?,?)",
        )
        .run(id, noteId, parent, position, created, updated),
    previousNote: (id) =>
      sqlite
        .prepare(
          "SELECT content_data,content_codec,content_hash,is_protected,type FROM notes WHERE id=?",
        )
        .get(id) as (NoteAttachments & { content_hash: string }) | undefined,
    upsertNote: ({
      id,
      title,
      type,
      data,
      codec,
      size,
      hash,
      plainText,
      protectedFlag,
      properties,
      version,
      deletedAt,
      archivedAt,
      createdAt,
      updatedAt,
    }) =>
      sqlite
        .prepare(
          "INSERT INTO notes (id,title,type,content_data,content_codec,content_size,content_hash,plain_text,is_protected,properties_json,version,deleted_at,archived_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(id) DO UPDATE SET title=excluded.title,type=excluded.type,content_data=excluded.content_data,content_codec=excluded.content_codec,content_size=excluded.content_size,content_hash=excluded.content_hash,plain_text=excluded.plain_text,is_protected=excluded.is_protected,properties_json=excluded.properties_json,version=MAX(notes.version+1,excluded.version),deleted_at=excluded.deleted_at,archived_at=excluded.archived_at,updated_at=excluded.updated_at WHERE excluded.updated_at > notes.updated_at",
        )
        .run(
          id,
          title,
          type,
          data,
          codec,
          size,
          hash,
          plainText,
          protectedFlag,
          properties,
          version,
          deletedAt,
          archivedAt,
          createdAt,
          updatedAt,
        ),
    trashRows: (id, trashId) =>
      sqlite
        .prepare("SELECT id FROM placements WHERE note_id=? AND parent_placement_id=?")
        .all(id, trashId) as Array<{ id: string }>,
    removePlacement: (id) => sqlite.prepare("DELETE FROM placements WHERE id=?").run(id),
    livePlacements: (id, trashId) =>
      sqlite
        .prepare(
          "SELECT id FROM placements WHERE note_id=? AND (parent_placement_id IS NULL OR parent_placement_id != ?)",
        )
        .all(id, trashId) as Array<{ id: string }>,
    replaceTrash: ({ id, noteId, parent, position, created, updated }) =>
      sqlite
        .prepare(
          "INSERT INTO placements (id,note_id,parent_placement_id,position,created_at,updated_at) VALUES (?,?,?,?,?,?)",
        )
        .run(id, noteId, parent, position, created, updated),
    orderVersion: (parentPlacementId, updatedAt) =>
      sqlite
        .prepare(
          "INSERT INTO placement_order_versions(parent_placement_id,updated_at) VALUES (?,?) ON CONFLICT(parent_placement_id) DO UPDATE SET updated_at=excluded.updated_at WHERE excluded.updated_at > placement_order_versions.updated_at",
        )
        .run(parentPlacementId, updatedAt),
    currentPositions: (parent, root, trash, calendar) =>
      sqlite
        .prepare(
          "SELECT id FROM placements WHERE parent_placement_id=? AND note_id NOT IN (?,?,?) ORDER BY position,id",
        )
        .all(parent, root, trash, calendar) as Array<{ id: string }>,
    setPosition: (position, updatedAt, id, parentId) =>
      sqlite
        .prepare(
          "UPDATE placements SET position=?,updated_at=? WHERE id=? AND parent_placement_id=?",
        )
        .run(position, updatedAt, id, parentId),
    removeOlderPlacement: (entityId, timestamp) =>
      sqlite
        .prepare("DELETE FROM placements WHERE id=? AND updated_at < ?")
        .run(entityId, timestamp),
    upsertPlacement: ({ id, noteId, parent, position, createdAt, updatedAt, keepLocation }) =>
      sqlite
        .prepare(
          `INSERT INTO placements (id,note_id,parent_placement_id,position,created_at,updated_at)
             SELECT ?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM notes WHERE id=? AND is_protected=0)
             ON CONFLICT(id) DO UPDATE SET ${keepLocation ? "" : "note_id=excluded.note_id,parent_placement_id=excluded.parent_placement_id,"}position=excluded.position,updated_at=excluded.updated_at
             WHERE excluded.updated_at > placements.updated_at`,
        )
        .run(id, noteId, parent, position, createdAt, updatedAt, noteId),
    removeRevision: (entityId) => sqlite.prepare("DELETE FROM revisions WHERE id=?").run(entityId),
    saveRevision: ({
      id,
      noteId,
      data,
      codec,
      hash,
      createdAt,
      parentId,
      noteType,
      codeLanguage,
    }) =>
      sqlite
        .prepare(
          "INSERT OR IGNORE INTO revisions (id,note_id,content_data,content_codec,content_hash,created_at,note_type,code_language) SELECT ?,?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM notes WHERE id=? AND is_protected=0)",
        )
        .run(id, noteId, data, codec, hash, createdAt, noteType, codeLanguage, parentId),
    removeSetting: (entityId, timestamp) =>
      sqlite
        .prepare("DELETE FROM settings WHERE key=? AND updated_at < ?")
        .run(entityId, timestamp),
    upsertSetting: (key, value, updatedAt) =>
      sqlite
        .prepare(
          "INSERT INTO settings (key,value,updated_at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at WHERE excluded.updated_at > settings.updated_at",
        )
        .run(key, value, updatedAt),
  };
}
