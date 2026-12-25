import type { ReconciliationRecords, ContentCodec } from "@ygdria/application/ports";
import type { SqliteDatabase } from "../connection.js";

export function reconciliationRecords(sqlite: SqliteDatabase): ReconciliationRecords {
  return {
    peerObjects: (peer) =>
      sqlite
        .prepare(
          "SELECT entity_id id,pending_generation pendingGeneration FROM sync_peer_objects WHERE peer_id=?",
        )
        .all(peer) as Array<{ id: string; pendingGeneration: number | null }>,
    allIds: () => sqlite.prepare("SELECT id FROM notes").all() as Array<{ id: string }>,
    outCursor: (peer) =>
      sqlite.prepare("SELECT last_advance_id seq FROM sync_cursors WHERE peer_id=?").get(peer) as
        { seq: number } | undefined,
    absentNote: (id) =>
      sqlite
        .prepare(
          "SELECT title,is_protected isProtected,deleted_at deletedAt,type FROM notes WHERE id=?",
        )
        .get(id) as
        { title: string; isProtected: number; deletedAt: number | null; type: string } | undefined,
    forgetObject: (peer, id) =>
      sqlite.prepare("DELETE FROM sync_peer_objects WHERE peer_id=? AND entity_id=?").run(peer, id),
    changedLocally: (id, sequence) =>
      Boolean(
        sqlite
          .prepare(
            "SELECT 1 FROM sync_change_log WHERE entity_type='note' AND entity_id=? AND id>? LIMIT 1",
          )
          .get(id, sequence),
      ),
    copyNote: ({ replacement, title, deletedAt, createdAt, updatedAt, id }) =>
      sqlite
        .prepare(
          `INSERT INTO notes(id,title,type,content_data,content_codec,content_size,content_hash,plain_text,is_protected,properties_json,version,deleted_at,created_at,updated_at)
            SELECT ?,?,type,content_data,content_codec,content_size,content_hash,plain_text,is_protected,properties_json,1,?,?,? FROM notes WHERE id=?`,
        )
        .run(replacement, title, deletedAt, createdAt, updatedAt, id),
    copyPlacement: ({ id, noteId, parentId, createdAt, updatedAt }) =>
      sqlite
        .prepare(
          "INSERT INTO placements(id,note_id,parent_placement_id,position,created_at,updated_at) VALUES(?,?,?,2147483647,?,?)",
        )
        .run(id, noteId, parentId, createdAt, updatedAt),
    copyBody: (replacement) =>
      sqlite
        .prepare("SELECT content_data data,content_codec codec FROM notes WHERE id=?")
        .get(replacement) as { data: Buffer; codec: ContentCodec },
    sourceRevisions: (id) =>
      sqlite.prepare("SELECT id FROM revisions WHERE note_id=?").all(id) as Array<{ id: string }>,
    copyRevision: (revisionId, replacement, id) =>
      sqlite
        .prepare(
          "INSERT INTO revisions(id,note_id,content_data,content_codec,content_hash,created_at,note_type,code_language) SELECT ?,?,content_data,content_codec,content_hash,created_at,note_type,code_language FROM revisions WHERE id=?",
        )
        .run(revisionId, replacement, id),
    copyPosition: (replacement) =>
      sqlite.prepare("SELECT id FROM placements WHERE note_id=?").get(replacement) as {
        id: string;
      },
    rememberCopy: (peer, replacement, generation) =>
      sqlite
        .prepare(
          "INSERT INTO sync_peer_objects(peer_id,entity_id,pending_generation) VALUES(?,?,?)",
        )
        .run(peer, replacement, generation),
    childPositions: (id) =>
      sqlite
        .prepare(
          "SELECT id FROM placements WHERE parent_placement_id IN (SELECT id FROM placements WHERE note_id=?)",
        )
        .all(id) as Array<{ id: string }>,
    rerootChild: (SYSTEM_ROOT_PLACEMENT_ID, now, id) =>
      sqlite
        .prepare("UPDATE placements SET parent_placement_id=?,updated_at=? WHERE id=?")
        .run(SYSTEM_ROOT_PLACEMENT_ID, now, id),
  };
}
