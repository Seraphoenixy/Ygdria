import Database from "better-sqlite3";
import { registerHanTokenizer } from "./han-index.js";
export { hanPairs } from "./han-index.js";
export { addNoteToSearchIndex, removeNoteFromSearchIndex, rebuildSearchIndex } from "./search-index.js";
export * from "./schema.js";
export * from "./content-codec.js";
export { rawContentHash, stableContentHash } from "./content-hash.js";
export * from "./migrations.js";
export * from "./sync-change-log.js";
export * from "./sync-maintenance.js";
export * from "./retention-policy.js";
export * from "./note-links.js";
export { inspectDataHealth } from "./doctor.js";
/** The better-sqlite3 Database instance type, re-exported so consumers don't need a direct better-sqlite3 dependency. */
export type SqliteDatabase = Database.Database;
export type DatabaseStore = { sqlite: Database.Database };
export function createDatabase(filename = "ygdria.db"): DatabaseStore {
  const sqlite = new Database(filename);
  registerHanTokenizer(sqlite);
  sqlite.pragma("journal_mode = WAL");
  sqlite.pragma("foreign_keys = ON");
  return { sqlite };
}
