import type {
  NoteRecords,
  ArchivedNoteRow,
  ContentCodec,
  NoteIdRow,
  NoteRow,
  PlacementSnapshot,
} from "@ygdria/application/ports";
import type { SqliteDatabase } from "../connection.js";

export function noteRecords(sqlite: SqliteDatabase): NoteRecords {
  return {
    nextPosition: (parentPlacementId) =>
      sqlite
        .prepare(
          "SELECT COALESCE(MAX(position),-1)+1 p FROM placements WHERE parent_placement_id IS ?",
        )
        .get(parentPlacementId) as { p: number },
    insertNote: ({
      id,
      title,
      type,
      data,
      codec,
      size,
      hash,
      text,
      properties,
      version,
      deletedAt,
      createdAt,
      updatedAt,
    }) =>
      sqlite
        .prepare(
          "INSERT INTO notes (id,title,type,content_data,content_codec,content_size,content_hash,plain_text,properties_json,version,deleted_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
        )
        .run(
          id,
          title,
          type,
          data,
          codec,
          size,
          hash,
          text,
          properties,
          version,
          deletedAt,
          createdAt,
          updatedAt,
        ),
    insertPlacement: ({ id, noteId, parentId, position, createdAt, updatedAt }) =>
      sqlite
        .prepare("INSERT INTO placements VALUES (?,?,?,?,?,?)")
        .run(id, noteId, parentId, position, createdAt, updatedAt),
    calendarNote: (dayPlacementId) =>
      sqlite.prepare("SELECT note_id noteId FROM placements WHERE id=?").get(dayPlacementId) as
        { noteId?: string } | undefined,
    readNote: (noteId) =>
      sqlite
        .prepare(
          `SELECT id,title,type,content_data,content_codec,properties_json,version,
          archived_at,created_at,updated_at,is_protected
         FROM notes WHERE id=? AND deleted_at IS NULL`,
        )
        .get(noteId) as NoteRow | undefined,
    archiveTime: (noteId) =>
      sqlite.prepare("SELECT archived_at archivedAt FROM notes WHERE id=?").get(noteId) as
        { archivedAt: number | null } | undefined,
    archiveState: (noteId) =>
      sqlite
        .prepare("SELECT deleted_at,archived_at,is_protected FROM notes WHERE id=?")
        .get(noteId) as
        { deleted_at: number | null; archived_at: number | null; is_protected: number } | undefined,
    setArchive: (archivedAt, updatedAt, id) =>
      sqlite
        .prepare("UPDATE notes SET archived_at=?,updated_at=?,version=version+1 WHERE id=?")
        .run(archivedAt, updatedAt, id),
    protectionState: (noteId) =>
      sqlite
        .prepare(
          "SELECT version,type,is_protected,content_data,content_codec FROM notes WHERE id=? AND deleted_at IS NULL",
        )
        .get(noteId) as
        | Pick<NoteRow, "version" | "type" | "is_protected" | "content_data" | "content_codec">
        | undefined,
    protectNote: ({ data, codec, size, hash, updatedAt, id, expectedVersion }) =>
      sqlite
        .prepare(
          "UPDATE notes SET title='',content_data=?,content_codec=?,content_size=?,content_hash=?,plain_text='',properties_json='{}',is_protected=1,version=version+1,updated_at=? WHERE id=? AND version=? AND deleted_at IS NULL",
        )
        .run(data, codec, size, hash, updatedAt, id, expectedVersion),
    revisionIds: (noteId) =>
      sqlite.prepare("SELECT id FROM revisions WHERE note_id=?").all(noteId) as Array<{
        id: string;
      }>,
    removeRevisions: (noteId) =>
      sqlite.prepare("DELETE FROM revisions WHERE note_id=?").run(noteId),
    unprotectNote: ({
      title,
      data,
      codec,
      size,
      hash,
      text,
      properties,
      updatedAt,
      id,
      expectedVersion,
    }) =>
      sqlite
        .prepare(
          "UPDATE notes SET title=?,content_data=?,content_codec=?,content_size=?,content_hash=?,plain_text=?,properties_json=?,is_protected=0,version=version+1,updated_at=? WHERE id=? AND version=? AND deleted_at IS NULL",
        )
        .run(title, data, codec, size, hash, text, properties, updatedAt, id, expectedVersion),
    archivedNotes: () =>
      sqlite
        .prepare(
          "SELECT id,title,archived_at archivedAt,updated_at updatedAt FROM notes WHERE deleted_at IS NULL AND archived_at IS NOT NULL AND is_protected=0 ORDER BY archived_at DESC",
        )
        .all() as ArchivedNoteRow[],
    isDeleted: (noteId) =>
      Boolean(
        sqlite.prepare("SELECT 1 FROM notes WHERE id=? AND deleted_at IS NOT NULL").get(noteId),
      ),
    saveCiphertext: ({ data, codec, size, hash, updatedAt, id, expectedVersion }) =>
      sqlite
        .prepare(
          "UPDATE notes SET content_data=?, content_codec=?, content_size=?, content_hash=?, version=version+1, updated_at=? WHERE id=? AND version=? AND deleted_at IS NULL",
        )
        .run(data, codec, size, hash, updatedAt, id, expectedVersion),
    insertRevision: ({ id, noteId, data, codec, hash, createdAt }) =>
      sqlite
        .prepare(
          "INSERT INTO revisions (id,note_id,content_data,content_codec,content_hash,created_at,note_type,code_language) SELECT ?,?,?,?,?,?,type,CASE WHEN type='code' AND json_valid(properties_json) THEN json_extract(properties_json,'$.codeLanguage') END FROM notes WHERE id=?",
        )
        .run(id, noteId, data, codec, hash, createdAt, noteId),
    properties: (noteId) =>
      sqlite.prepare("SELECT properties_json FROM notes WHERE id=?").get(noteId) as
        { properties_json: string } | undefined,
    changeType: ({
      title,
      type,
      data,
      codec,
      size,
      hash,
      text,
      properties,
      updatedAt,
      id,
      expectedVersion,
    }) =>
      sqlite
        .prepare(
          "UPDATE notes SET title=?,type=?,content_data=?,content_codec=?,content_size=?,content_hash=?,plain_text=?,properties_json=?,version=version+1,updated_at=? WHERE id=? AND version=? AND deleted_at IS NULL",
        )
        .run(
          title,
          type,
          data,
          codec,
          size,
          hash,
          text,
          properties,
          updatedAt,
          id,
          expectedVersion,
        ),
    saveDocument: ({
      title,
      data,
      codec,
      size,
      hash,
      text,
      properties,
      updatedAt,
      id,
      expectedVersion,
    }) =>
      sqlite
        .prepare(
          "UPDATE notes SET title=?,content_data=?,content_codec=?,content_size=?,content_hash=?,plain_text=?,properties_json=?,version=version+1,updated_at=? WHERE id=? AND version=? AND deleted_at IS NULL",
        )
        .run(title, data, codec, size, hash, text, properties, updatedAt, id, expectedVersion),
    saveAttributes: ({ title, properties, updatedAt, noteId, expectedVersion }) =>
      sqlite
        .prepare(
          "UPDATE notes SET title=?,properties_json=?,version=version+1,updated_at=? WHERE id=? AND version=? AND deleted_at IS NULL",
        )
        .run(title, properties, updatedAt, noteId, expectedVersion),
    readableDocuments: () =>
      sqlite
        .prepare(
          "SELECT content_data contentData,content_codec contentCodec FROM notes WHERE is_protected=0 AND type<>'code'",
        )
        .iterate() as Iterable<{ contentData: Buffer; contentCodec: ContentCodec }>,
    attachmentKey: (attachmentId) =>
      sqlite
        .prepare("SELECT storage_key storageKey FROM attachments WHERE id=?")
        .get(attachmentId) as { storageKey: string } | undefined,
    removeAttachment: (attachmentId) =>
      sqlite.prepare("DELETE FROM attachments WHERE id=?").run(attachmentId),
    activeParent: (placementId) =>
      Boolean(
        sqlite
          .prepare(
            "SELECT 1 FROM placements p JOIN notes n ON n.id=p.note_id WHERE p.id=? AND n.deleted_at IS NULL",
          )
          .get(placementId),
      ),
    descendant: (ancestorId, placementId) =>
      Boolean(
        sqlite
          .prepare(
            `WITH RECURSIVE descendants(id) AS (
             SELECT id FROM placements WHERE parent_placement_id=?
             UNION
             SELECT p.id FROM placements p JOIN descendants d ON p.parent_placement_id=d.id
           ) SELECT 1 FROM descendants WHERE id=? LIMIT 1`,
          )
          .get(ancestorId, placementId),
      ),
    placementSubtree: (placementId) =>
      sqlite
        .prepare(
          `WITH RECURSIVE subtree(id,note_id,parent_placement_id,position,created_at,updated_at,depth) AS (
           SELECT id,note_id,parent_placement_id,position,created_at,updated_at,0 FROM placements WHERE id=?
           UNION ALL
           SELECT p.id,p.note_id,p.parent_placement_id,p.position,p.created_at,p.updated_at,s.depth+1 FROM placements p JOIN subtree s ON p.parent_placement_id=s.id
         ) SELECT id,note_id noteId,parent_placement_id parentPlacementId,position,created_at createdAt,updated_at updatedAt FROM subtree ORDER BY depth`,
        )
        .all(placementId) as PlacementSnapshot["placements"],
    subtreeNoteIds: (noteId) =>
      sqlite
        .prepare(
          `WITH RECURSIVE subtree(id,note_id) AS (
           SELECT id,note_id FROM placements WHERE note_id=?
           UNION ALL
           SELECT p.id,p.note_id FROM placements p JOIN subtree s ON p.parent_placement_id=s.id
         ) SELECT DISTINCT note_id FROM subtree`,
        )
        .all(noteId) as NoteIdRow[],
    placementsForNote: (noteId) =>
      sqlite
        .prepare("SELECT id FROM placements WHERE note_id=? ORDER BY created_at,id")
        .all(noteId) as Array<{ id: string }>,
    hasAnyPlacement: (noteId) =>
      Boolean(sqlite.prepare("SELECT 1 FROM placements WHERE note_id=?").get(noteId)),
    moveToTrash: (deletedAt, updatedAt, id) =>
      sqlite
        .prepare("UPDATE notes SET deleted_at=?,updated_at=? WHERE id=? AND deleted_at IS NULL")
        .run(deletedAt, updatedAt, id),
    trashPosition: (trashId) =>
      sqlite
        .prepare(
          "SELECT COALESCE(MAX(position),-1)+1 position FROM placements WHERE parent_placement_id=?",
        )
        .get(trashId) as { position: number },
    insertTrashPlacement: ({ id, noteId, parentId, position, createdAt, updatedAt }) =>
      sqlite
        .prepare(
          "INSERT OR IGNORE INTO placements (id,note_id,parent_placement_id,position,created_at,updated_at) VALUES (?,?,?,?,?,?)",
        )
        .run(id, noteId, parentId, position, createdAt, updatedAt),
    lastRevision: (noteId) =>
      sqlite
        .prepare(
          "SELECT created_at createdAt FROM revisions WHERE note_id=? ORDER BY created_at DESC LIMIT 1",
        )
        .get(noteId) as { createdAt: number } | undefined,
    calendarPosition: (parentPlacementId, title) =>
      sqlite
        .prepare(
          "SELECT p.id id FROM placements p JOIN notes n ON n.id=p.note_id WHERE p.parent_placement_id=? AND n.title=? AND n.deleted_at IS NULL LIMIT 1",
        )
        .get(parentPlacementId, title) as { id: string } | undefined,
  };
}
