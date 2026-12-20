import type Database from "better-sqlite3";
import { rebuildHanIndex } from "./han-index.js";
import { CALENDAR_NOTE_ID, SYSTEM_ROOT_NOTE_ID, SYSTEM_TRASH_NOTE_ID } from "@ygdria/shared";

/** Run in the same transaction as the corresponding note write. */
export function removeNoteFromSearchIndex(sqlite: Database.Database, noteId: string) {
  sqlite
    .prepare(
      `INSERT INTO notes_fts(notes_fts,rowid,title,plain_text,properties_json)
       SELECT 'delete',n.rowid,n.title,n.plain_text,n.properties_json FROM notes n
       JOIN notes_fts_docsize fts ON fts.id=n.rowid
       WHERE n.id=? AND n.is_protected=0 AND n.deleted_at IS NULL`,
    )
    .run(noteId);
}

export function addNoteToSearchIndex(sqlite: Database.Database, noteId: string) {
  sqlite
    .prepare(
      "INSERT INTO notes_fts(rowid,title,plain_text,properties_json) SELECT rowid,title,plain_text,properties_json FROM notes WHERE id=? AND is_protected=0 AND deleted_at IS NULL",
    )
    .run(noteId);
}

export type SearchIndexDiagnostics = {
  activeNoteCount: number;
  uniqueIndexedNoteCount: number;
  missingIndexCount: number;
  deletedNoteIndexCount: number;
  protectedNoteIndexCount: number;
  hanIndexMismatchCount: number;
  danglingIndexCount: number;
  duplicateNoteIds: Array<{ noteId: string; count: number }>;
};

/** Returns consistency information for the non-authoritative FTS projection. */
export function inspectSearchIndex(sqlite: Database.Database): SearchIndexDiagnostics {
  const scalar = (sql: string) => (sqlite.prepare(sql).get() as { count: number }).count;
  return {
    activeNoteCount: scalar("SELECT COUNT(*) count FROM notes WHERE deleted_at IS NULL"),
    uniqueIndexedNoteCount: scalar("SELECT COUNT(*) count FROM notes_fts_docsize"),
    hanIndexMismatchCount: scalar(`
      SELECT COUNT(*) count FROM (
        SELECT n.rowid FROM notes n LEFT JOIN notes_han_docsize h ON h.id=n.rowid
          WHERE n.deleted_at IS NULL AND n.is_protected=0 AND h.id IS NULL
        UNION ALL
        SELECT h.id FROM notes_han_docsize h LEFT JOIN notes n ON n.rowid=h.id
          WHERE n.rowid IS NULL OR n.deleted_at IS NOT NULL OR n.is_protected=1
      )
    `),
    // Migrations seed the three empty system notes without FTS rows.
    missingIndexCount: (
      sqlite
        .prepare(
          `
      SELECT COUNT(*) count FROM notes n
      WHERE n.deleted_at IS NULL AND n.is_protected=0
        AND NOT (n.id IN (?,?,?) AND n.version=1 AND n.plain_text='')
        AND NOT EXISTS (SELECT 1 FROM notes_fts_docsize f WHERE f.id=n.rowid)
    `,
        )
        .get(SYSTEM_ROOT_NOTE_ID, SYSTEM_TRASH_NOTE_ID, CALENDAR_NOTE_ID) as { count: number }
    ).count,
    protectedNoteIndexCount: scalar(`
      SELECT COUNT(*) count FROM notes_fts_docsize f
      JOIN notes n ON n.rowid=f.id WHERE n.is_protected=1
    `),
    deletedNoteIndexCount: scalar(`
      SELECT COUNT(*) count FROM notes_fts_docsize f
      JOIN notes n ON n.rowid=f.id
      WHERE n.deleted_at IS NOT NULL
    `),
    danglingIndexCount: scalar(`
      SELECT COUNT(*) count FROM notes_fts_docsize f
      LEFT JOIN notes n ON n.rowid=f.id
      WHERE n.rowid IS NULL
    `),
    duplicateNoteIds: sqlite
      .prepare(
        "SELECT n.id noteId,COUNT(*) count FROM notes_fts_docsize f JOIN notes n ON n.rowid=f.id GROUP BY f.id HAVING COUNT(*) > 1",
      )
      .all() as Array<{ noteId: string; count: number }>,
  };
}

/** Recreates the whole FTS projection from the authoritative notes table. */
export function rebuildSearchIndex(sqlite: Database.Database) {
  sqlite.exec("BEGIN IMMEDIATE");
  try {
    // External-content FTS rows cannot safely be deleted after the source
    // table has already changed (as happens during a sync merge). Recreate
    // the derived index instead of asking FTS to reconstruct old source rows.
    sqlite.exec("DROP TABLE notes_fts");
    sqlite.exec(
      "CREATE VIRTUAL TABLE notes_fts USING fts5(title,plain_text,properties_json, content='notes', content_rowid='rowid')",
    );
    sqlite.exec(`
      INSERT INTO notes_fts(rowid,title,plain_text,properties_json)
      SELECT rowid,title,plain_text,properties_json
      FROM notes
      WHERE deleted_at IS NULL AND is_protected=0
    `);
    rebuildHanIndex(sqlite);
    sqlite.exec("COMMIT");
  } catch (error) {
    sqlite.exec("ROLLBACK");
    throw error;
  }
  return inspectSearchIndex(sqlite);
}
