import type { TreeRecords, ContentCodec, IdRow, TreeRow } from "@ygdria/application/ports";
import type { SqliteDatabase } from "../connection.js";

export function treeRecords(sqlite: SqliteDatabase): TreeRecords {
  return {
    childExists: (noteId) =>
      Boolean(
        sqlite
          .prepare(
            `SELECT 1 FROM placements child JOIN placements parent
         ON child.parent_placement_id=parent.id WHERE parent.note_id=? LIMIT 1`,
          )
          .get(noteId),
      ),
    placementIds: (noteId) =>
      sqlite.prepare("SELECT id FROM placements WHERE note_id=?").all(noteId) as IdRow[],
    detachNote: (noteId) => sqlite.prepare("DELETE FROM placements WHERE note_id=?").run(noteId),
    recentDeletions: () =>
      sqlite
        .prepare(
          "SELECT id,snapshot_json FROM placement_deletions WHERE undone_at IS NULL ORDER BY created_at DESC",
        )
        .all() as Array<{ id: string; snapshot_json: string }>,
    trashPlacements: (noteId, trashId) =>
      sqlite
        .prepare("SELECT id FROM placements WHERE note_id=? AND parent_placement_id=?")
        .all(noteId, trashId) as Array<{ id: string }>,
    deletePosition: (id) => sqlite.prepare("DELETE FROM placements WHERE id=?").run(id),
    rememberOrigins(noteId, placements) {
      sqlite
        .prepare("INSERT OR REPLACE INTO trash_origins(note_id,placements_json) VALUES (?,?)")
        .run(noteId, JSON.stringify(placements));
    },
    origins(noteId) {
      const json = sqlite
        .prepare("SELECT placements_json FROM trash_origins WHERE note_id=?")
        .pluck()
        .get(noteId) as string | undefined;
      return json ? JSON.parse(json) : [];
    },
    restoreNote: (t, noteId) =>
      sqlite.prepare("UPDATE notes SET deleted_at=NULL,updated_at=? WHERE id=?").run(t, noteId),
    placed: (noteId) =>
      Boolean(sqlite.prepare("SELECT 1 FROM placements WHERE note_id=?").get(noteId)),
    restorePosition: (id, noteId, parentId, position, createdAt, updatedAt) =>
      sqlite
        .prepare(
          "INSERT INTO placements (id,note_id,parent_placement_id,position,created_at,updated_at) VALUES (?,?,?,?,?,?)",
        )
        .run(id, noteId, parentId, position, createdAt, updatedAt),
    liveNote: (noteId) =>
      Boolean(sqlite.prepare("SELECT 1 FROM notes WHERE id=? AND deleted_at IS NULL").get(noteId)),
    purgeCandidates: (root, trash, before, cutoff) =>
      sqlite
        .prepare(
          `SELECT DISTINCT n.id FROM notes n
         WHERE n.deleted_at IS NOT NULL
           AND n.id NOT IN (?,?)
           AND (? IS NULL OR n.deleted_at <= ?)`,
        )
        .all(root, trash, before, cutoff) as IdRow[],
    deleteTrashed: (noteId) =>
      sqlite.prepare("DELETE FROM notes WHERE id=? RETURNING updated_at updatedAt").get(noteId) as
        { updatedAt: number } | undefined,
    tree: ({ root, trash, calendar, trashPlacement, trashParent, metadataOnly }) =>
      sqlite
        .prepare(
          `SELECT p.id placementId,p.note_id noteId,p.parent_placement_id parentPlacementId,p.position,n.title,
                ${metadataOnly ? "NULL contentData,CASE WHEN n.is_protected=1 THEN n.version END protectedVersion" : "CASE WHEN n.is_protected=1 THEN n.content_data END contentData"},
                n.content_codec contentCodec,n.is_protected isProtected,n.type,
                n.deleted_at IS NOT NULL isTrashed, n.archived_at IS NOT NULL isArchived, n.id IN (?,?) isSystem, n.id=? isCalendar, p.id=? isTrash
         FROM placements p JOIN notes n ON p.note_id=n.id
         WHERE (n.deleted_at IS NULL OR p.parent_placement_id=?)
         ORDER BY p.parent_placement_id,p.position`,
        )
        .all(root, trash, calendar, trashPlacement, trashParent) as TreeRow[],
    children: ({ root, trash, trashPlacement, parent, trashParent }) =>
      sqlite
        .prepare(
          "SELECT p.id placementId,p.note_id noteId,p.parent_placement_id parentPlacementId,p.position,n.title,n.type,n.deleted_at IS NOT NULL isTrashed,n.archived_at IS NOT NULL isArchived,n.id IN (?,?) isSystem,p.id=? isTrash FROM placements p JOIN notes n ON p.note_id=n.id WHERE p.parent_placement_id IS ? AND (n.deleted_at IS NULL OR p.parent_placement_id=?) ORDER BY p.position",
        )
        .all(root, trash, trashPlacement, parent, trashParent) as Omit<
        TreeRow,
        "contentData" | "contentCodec"
      >[],
    rootNote: (placementId) =>
      sqlite.prepare("SELECT note_id id FROM placements WHERE id=?").get(placementId) as
        IdRow | undefined,
    anyAttachment: () => Boolean(sqlite.prepare("SELECT 1 FROM attachments LIMIT 1").get()),
    subtreeSizes: (placementId, withAttachments) =>
      sqlite
        .prepare(
          `WITH RECURSIVE subtree(id,note_id) AS (
         SELECT id,note_id FROM placements WHERE id=?
         UNION SELECT p.id,p.note_id FROM placements p JOIN subtree s ON p.parent_placement_id=s.id
       )
       SELECT n.id, n.content_size logical, length(n.content_data) stored,
         length(CAST(n.title AS BLOB)) + length(CAST(n.properties_json AS BLOB)) metadata,
         CASE WHEN ? AND n.is_protected=0 AND n.type='text' THEN n.content_data END contentData,
         n.content_codec codec
       FROM notes n WHERE n.id IN (SELECT note_id FROM subtree)`,
        )
        .iterate(placementId, withAttachments) as Iterable<{
        id: string;
        logical: number;
        stored: number;
        metadata: number;
        contentData: Buffer | null;
        codec: ContentCodec;
      }>,
    attachmentSize: (id) =>
      sqlite.prepare("SELECT size FROM attachments WHERE id=?").get(id) as
        { size: number } | undefined,
    existingPositions: (ids) =>
      sqlite
        .prepare(`SELECT id FROM placements WHERE id IN (${ids.map(() => "?").join(",")})`)
        .all(...ids) as Array<{ id: string }>,
    siblings: ({ parentId, ids, root, trash, calendar }) =>
      sqlite
        .prepare(
          `SELECT id FROM placements WHERE parent_placement_id=? AND id NOT IN (${ids.map(() => "?").join(",")}) AND note_id NOT IN (?,?,?) ORDER BY position,id`,
        )
        .all(parentId, ...ids, root, trash, calendar) as Array<{ id: string }>,
    movePosition: (parentId, position, at, id) =>
      sqlite
        .prepare("UPDATE placements SET parent_placement_id=?,position=?,updated_at=? WHERE id=?")
        .run(parentId, position, at, id),
    markOrder: (parentPlacementId, updatedAt) =>
      sqlite
        .prepare(
          "INSERT INTO placement_order_versions(parent_placement_id,updated_at) VALUES (?,?) ON CONFLICT(parent_placement_id) DO UPDATE SET updated_at=excluded.updated_at",
        )
        .run(parentPlacementId, updatedAt),
    pruneDeletions: (cutoff, keep) =>
      sqlite
        .prepare(
          `DELETE FROM placement_deletions
         WHERE created_at < ?
            OR id IN (
              SELECT id FROM placement_deletions
              ORDER BY created_at DESC
              LIMIT -1 OFFSET ?
            )`,
        )
        .run(cutoff, keep),
    saveUndo: (undoId, snapshot, time) =>
      sqlite
        .prepare(
          "INSERT INTO placement_deletions (id,snapshot_json,created_at,undone_at) VALUES (?,?,?,NULL)",
        )
        .run(undoId, snapshot, time),
    undoSnapshot: (undoId) =>
      sqlite
        .prepare("SELECT snapshot_json FROM placement_deletions WHERE id=? AND undone_at IS NULL")
        .get(undoId) as { snapshot_json: string } | undefined,
    hasPosition: (id) => Boolean(sqlite.prepare("SELECT 1 FROM placements WHERE id=?").get(id)),
    hasNote: (noteId) => Boolean(sqlite.prepare("SELECT 1 FROM notes WHERE id=?").get(noteId)),
    deleteTrashPlacement: (noteId, trashId) =>
      sqlite
        .prepare("DELETE FROM placements WHERE note_id=? AND parent_placement_id=?")
        .run(noteId, trashId),
    markUndone: (now, undoId) =>
      sqlite
        .prepare("UPDATE placement_deletions SET undone_at=? WHERE id=? AND undone_at IS NULL")
        .run(now, undoId),
  };
}
