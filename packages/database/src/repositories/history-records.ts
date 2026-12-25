import type { HistoryRecords, IdRow, RevisionRow } from "@ygdria/application/ports";
import type { SqliteDatabase } from "../connection.js";

export function historyRecords(sqlite: SqliteDatabase): HistoryRecords {
  return {
    revisions: (noteId) =>
      sqlite
        .prepare(
          "SELECT id,content_hash contentHash,created_at createdAt FROM revisions WHERE note_id=? ORDER BY created_at DESC, rowid DESC",
        )
        .all(noteId) as RevisionRow[],
    revisedNotes: () =>
      sqlite.prepare("SELECT DISTINCT note_id noteId FROM revisions").all() as Array<{
        noteId: string;
      }>,
    staleRevisions: (noteId, limit) =>
      sqlite
        .prepare(
          "SELECT id FROM revisions WHERE note_id=? ORDER BY created_at DESC, rowid DESC LIMIT -1 OFFSET ?",
        )
        .all(noteId, limit) as IdRow[],
    removeRevision: (id) => sqlite.prepare("DELETE FROM revisions WHERE id=?").run(id),
    revision: (revisionId, noteId) =>
      sqlite
        .prepare(
          "SELECT content_data contentData,content_codec contentCodec,note_type noteType,code_language codeLanguage FROM revisions WHERE id=? AND note_id=?",
        )
        .get(revisionId, noteId) as ReturnType<HistoryRecords["revision"]>,
  };
}
