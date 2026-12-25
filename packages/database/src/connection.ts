import { registerAttachmentExtractor } from "./projections/note-links.js";
import Database from "better-sqlite3";
import { registerHanTokenizer } from "./projections/han-index.js";
/** The better-sqlite3 Database instance type, re-exported so consumers don't need a direct better-sqlite3 dependency. */
export type SqliteDatabase = Database.Database;
export type DatabaseStore = { sqlite: Database.Database };
export function createDatabase(filename = "ygdria.db"): DatabaseStore {
  const sqlite = new Database(filename);
  registerHanTokenizer(sqlite);
  registerAttachmentExtractor(sqlite);
  sqlite.pragma("journal_mode = WAL");
  sqlite.pragma("foreign_keys = ON");
  return { sqlite };
}

export function openReadOnly(filename: string): SqliteDatabase {
  const sqlite = new Database(filename, { readonly: true, fileMustExist: true });
  registerHanTokenizer(sqlite);
  registerAttachmentExtractor(sqlite);
  return sqlite;
}
