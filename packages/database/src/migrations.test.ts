import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { applyMigrations } from "./migrations.js";

function createDb() {
  return new Database(":memory:");
}

describe("migration integrity", () => {
  it("backfills the Han index from v24 without changing content or sync history", () => {
    const sqlite = createDb();
    applyMigrations(sqlite);
    sqlite.exec(`
      DROP TRIGGER notes_han_insert;
      DROP TRIGGER notes_han_update;
      DROP TRIGGER notes_han_delete;
      DROP TABLE notes_han;
      DELETE FROM schema_migrations WHERE version=25;
      INSERT INTO notes(id,title,content_data,content_codec,content_size,content_hash,plain_text,created_at,updated_at)
        VALUES ('active','软件开发',x'7b7d','identity',2,'hash','安全审计',1,1),
               ('removed','软件开发',x'7b7d','identity',2,'hash','安全审计',1,1);
      UPDATE notes SET deleted_at=2 WHERE id='removed';
    `);
    const state = () => [
      sqlite.prepare("SELECT * FROM notes ORDER BY id").all(),
      sqlite.prepare("SELECT * FROM sync_change_log ORDER BY id").all(),
    ];
    const before = state();
    applyMigrations(sqlite);
    applyMigrations(sqlite);
    expect(state()).toEqual(before);
    expect(sqlite.prepare(`SELECT n.id FROM notes_han JOIN notes n ON n.rowid=notes_han.rowid
      WHERE notes_han MATCH '软件 AND 审计'`).all()).toEqual([{ id: "active" }]);
    sqlite.close();
  });

  it("records stable checksums and remains idempotent", () => {
    const sqlite = createDb();

    applyMigrations(sqlite);
    const key = () =>
      sqlite.prepare("SELECT receipt_key FROM sync_metadata_state WHERE id=1").pluck().get();
    const original = key();
    expect(original).toHaveLength(32);
    applyMigrations(sqlite);
    expect(key()).toEqual(original);

    expect(
      sqlite
        .prepare("SELECT value FROM migration_integrity_metadata WHERE key='checksum_format'")
        .get(),
    ).toEqual({ value: "stable-v1" });
    expect(sqlite.prepare("SELECT COUNT(*) count FROM schema_migrations").get()).toEqual({
      count: 14,
    });
  });

  it("retires manual edges without changing notes, body links or cursor numbering", () => {
    const sqlite = createDb();
    applyMigrations(sqlite);
    expect(sqlite.prepare("SELECT name FROM sqlite_master WHERE name IN ('relations','legacy_relations_v22')").all()).toEqual([]);
    sqlite.exec(`
      DELETE FROM schema_migrations WHERE version=23;
      CREATE TABLE relations(id TEXT,source_note_id TEXT,relation_type TEXT,target_note_id TEXT,created_at INTEGER);
      INSERT INTO relations VALUES ('edge','a','uses','b',1);
      INSERT INTO note_links SELECT id,'b' FROM notes LIMIT 1;
      INSERT INTO sync_change_log(entity_type,entity_id,change_kind,created_at)
        VALUES ('note','a','updated',1),('relation','edge','created',2);
    `);
    const head = sqlite.prepare("SELECT seq FROM sqlite_sequence WHERE name='sync_change_log'").pluck();
    const previous = head.get();
    const notes = sqlite.prepare("SELECT id,content_hash,version FROM notes ORDER BY id").all();
    applyMigrations(sqlite);
    applyMigrations(sqlite);
    expect(sqlite.prepare("SELECT id,content_hash,version FROM notes ORDER BY id").all()).toEqual(notes);
    expect(sqlite.prepare("SELECT * FROM legacy_relations_v22").all()).toMatchObject([{ id: "edge", relation_type: "uses" }]);
    expect(sqlite.prepare("SELECT * FROM note_links WHERE target_note_id='b'").get()).toBeDefined();
    expect(sqlite.prepare("SELECT 1 FROM sync_change_log WHERE entity_type='relation'").get()).toBeUndefined();
    expect(sqlite.prepare("SELECT 1 FROM sync_change_log WHERE entity_id='a'").get()).toBeDefined();
    expect(head.get()).toBe(previous);
    sqlite.close();
  });

  it("rejects the removed file note type", () => {
    const sqlite = createDb();
    applyMigrations(sqlite);

    expect(() =>
      sqlite
        .prepare("UPDATE notes SET type='file' WHERE id=?")
        .run("00000000-0000-4000-8000-000000000001"),
    ).toThrow(/Invalid note type/);
  });

  it("upgrades an existing v11 database without requiring removed migrations", () => {
    const sqlite = createDb();
    applyMigrations(sqlite);
    // Replaying v12 requires the relations table that existed before v23.
    sqlite.exec(`
      CREATE TABLE relations (
        id TEXT PRIMARY KEY, source_note_id TEXT REFERENCES notes(id) ON DELETE CASCADE,
        relation_type TEXT, target_note_id TEXT REFERENCES notes(id) ON DELETE CASCADE,
        created_at INTEGER
      );
      DELETE FROM schema_migrations WHERE version IN (12,13,14,23);
    `);
    sqlite
      .prepare("UPDATE notes SET title=? WHERE id=?")
      .run("v11 data survives", "00000000-0000-4000-8000-000000000001");

    applyMigrations(sqlite);

    expect(
      sqlite
        .prepare("SELECT title FROM notes WHERE id=?")
        .get("00000000-0000-4000-8000-000000000001"),
    ).toEqual({ title: "v11 data survives" });
    expect(sqlite.prepare("SELECT COUNT(*) count FROM schema_migrations").get()).toEqual({
      count: 14,
    });
    expect(sqlite.prepare("PRAGMA table_info(sync_rebaseline_required)").all()).toContainEqual(
      expect.objectContaining({ name: "snapshot_max_change_id" }),
    );
  });

  it("recovers permanent deletions from v16 logs and accepts databases that tried the v17 draft", () => {
    const sqlite = createDb();
    try {
      applyMigrations(sqlite);
      sqlite.exec(`
        DELETE FROM schema_migrations WHERE version=18;
        INSERT INTO schema_migrations VALUES (17,'draft','7c4e9b2d1a0f8e3b',1);
        INSERT INTO sync_change_log (entity_type,entity_id,change_kind,created_at)
        VALUES ('note','purged','deleted',1234),
               ('note','missing-update-only','updated',1235),
               ('note','00000000-0000-4000-8000-000000000001','deleted',1236);
      `);
      applyMigrations(sqlite);
      expect(
        sqlite
          .prepare(
            "SELECT entity_id entityId,deleted_at deletedAt FROM sync_tombstones WHERE entity_type='note'",
          )
          .all(),
      ).toEqual([{ entityId: "purged", deletedAt: 1234 }]);
    } finally {
      sqlite.close();
    }
  });

  it("rejects a changed checksum after the stable-format upgrade", () => {
    const sqlite = createDb();
    applyMigrations(sqlite);
    sqlite
      .prepare("UPDATE schema_migrations SET checksum=? WHERE version=11")
      .run("abcdefabcdefabcd");

    expect(() => applyMigrations(sqlite)).toThrow(/checksum mismatch/);
  });
});
