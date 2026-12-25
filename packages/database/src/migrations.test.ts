import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { applyMigrations, verifySchema } from "./migrations/index.js";

function createDb() {
  return new Database(":memory:");
}

const trashCheckV26 = {
  description: "记录当前知识库上次完成回收站检查的时间",
  checksum: "be347f4fad731c1c",
};

function existingV26(trashCheck: boolean) {
  const sqlite = createDb();
  applyMigrations(sqlite);
  sqlite.exec(`
    DELETE FROM schema_migrations WHERE version>26;
    UPDATE maintenance_policy SET revision_limit=8, trash_retention_ms=0, last_daily_cleanup_at=123456;
  `);
  if (trashCheck) {
    sqlite.exec(`
      ALTER TABLE maintenance_policy RENAME COLUMN last_daily_cleanup_at TO last_trash_check_at;
      ALTER TABLE maintenance_policy ADD COLUMN attachment_retention_ms integer NOT NULL DEFAULT 0;
      UPDATE maintenance_policy SET attachment_retention_ms=2000;
    `);
    sqlite
      .prepare("UPDATE schema_migrations SET description=?, checksum=? WHERE version=26")
      .run(trashCheckV26.description, trashCheckV26.checksum);
  }
  return sqlite;
}

describe("migration integrity", () => {
  // REQ-196、REQ-197
  it.each([true, false])(
    "两种 v26 记录升级后保留策略、清理时间和原迁移记录，旧回收站结构为 %s",
    (trashCheck) => {
      const sqlite = existingV26(trashCheck);
      try {
        const history = () =>
          sqlite.prepare("SELECT * FROM schema_migrations WHERE version=26").get();
        const before = history();
        expect(() => verifySchema(sqlite)).toThrow(/v27/);
        applyMigrations(sqlite);
        applyMigrations(sqlite);
        verifySchema(sqlite);
        expect(history()).toEqual(before);
        expect(sqlite.prepare("SELECT * FROM maintenance_policy").get()).toEqual({
          id: 1,
          revision_limit: 8,
          trash_retention_ms: 0,
          last_daily_cleanup_at: 123456,
        });
      } finally {
        sqlite.close();
      }
    },
  );

  // 工程检查 数据库版本迁移
  it("拒绝未知的 v26 校验值，不能将其登记为 v27", () => {
    const sqlite = existingV26(true);
    try {
      sqlite.exec("UPDATE schema_migrations SET checksum='unknown' WHERE version=26");
      expect(() => applyMigrations(sqlite)).toThrow(/v26.*checksum mismatch/);
      expect(() => verifySchema(sqlite)).toThrow(/v26/);
      expect(
        sqlite.prepare("SELECT 1 FROM schema_migrations WHERE version=27").get(),
      ).toBeUndefined();
    } finally {
      sqlite.close();
    }
  });

  // 工程检查 数据库版本迁移
  it("不能用旧校验值冒充其他版本或未识别的 v26 记录", () => {
    const sqlite = existingV26(true);
    try {
      sqlite.exec("UPDATE schema_migrations SET description='unexpected' WHERE version=26");
      expect(() => applyMigrations(sqlite)).toThrow(/v26.*checksum mismatch/);
      sqlite
        .prepare("UPDATE schema_migrations SET checksum=? WHERE version=25")
        .run(trashCheckV26.checksum);
      expect(() => applyMigrations(sqlite)).toThrow(/v25.*checksum mismatch/);
    } finally {
      sqlite.close();
    }
  });

  // 工程检查 数据库版本迁移
  it.each([true, false])("拒绝与 v26 记录不符的策略表，旧回收站结构为 %s", (trashCheck) => {
    const sqlite = existingV26(trashCheck);
    try {
      sqlite.exec(
        trashCheck
          ? "ALTER TABLE maintenance_policy ADD COLUMN last_daily_cleanup_at integer"
          : "ALTER TABLE maintenance_policy ADD COLUMN last_trash_check_at integer",
      );
      const policy = () => sqlite.prepare("SELECT * FROM maintenance_policy").get();
      const before = policy();
      expect(() => applyMigrations(sqlite)).toThrow(/maintenance_policy/);
      expect(policy()).toEqual(before);
      expect(
        sqlite.prepare("SELECT 1 FROM schema_migrations WHERE version=27").get(),
      ).toBeUndefined();
    } finally {
      sqlite.close();
    }
  });

  // REQ-196、REQ-197
  it("升级后保留回收站和修订策略，移除附件期限", () => {
    const sqlite = createDb();
    try {
      applyMigrations(sqlite);
      sqlite.exec(`
        DELETE FROM schema_migrations WHERE version>=26;
        ALTER TABLE maintenance_policy DROP COLUMN last_daily_cleanup_at;
        ALTER TABLE maintenance_policy ADD COLUMN attachment_retention_ms integer NOT NULL DEFAULT 0;
        UPDATE maintenance_policy SET revision_limit=8, trash_retention_ms=0, attachment_retention_ms=2000;
      `);
      applyMigrations(sqlite);
      applyMigrations(sqlite);
      expect(sqlite.prepare("SELECT * FROM maintenance_policy").get()).toEqual({
        id: 1,
        revision_limit: 8,
        trash_retention_ms: 0,
        last_daily_cleanup_at: null,
      });
    } finally {
      sqlite.close();
    }
  });

  // REQ-023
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
    expect(
      sqlite
        .prepare(
          `SELECT n.id FROM notes_han JOIN notes n ON n.rowid=notes_han.rowid
      WHERE notes_han MATCH '软件 AND 审计'`,
        )
        .all(),
    ).toEqual([{ id: "active" }]);
    sqlite.close();
  });

  // 工程检查 数据库版本迁移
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
      count: 18,
    });
  });

  // 工程检查 数据库版本迁移
  it("retires manual edges without changing notes, body links or cursor numbering", () => {
    const sqlite = createDb();
    applyMigrations(sqlite);
    expect(
      sqlite
        .prepare(
          "SELECT name FROM sqlite_master WHERE name IN ('relations','legacy_relations_v22')",
        )
        .all(),
    ).toEqual([]);
    sqlite.exec(`
      DELETE FROM schema_migrations WHERE version=23;
      CREATE TABLE relations(id TEXT,source_note_id TEXT,relation_type TEXT,target_note_id TEXT,created_at INTEGER);
      INSERT INTO relations VALUES ('edge','a','uses','b',1);
      INSERT INTO note_links SELECT id,'b' FROM notes LIMIT 1;
      INSERT INTO sync_change_log(entity_type,entity_id,change_kind,created_at)
        VALUES ('note','a','updated',1),('relation','edge','created',2);
    `);
    const head = sqlite
      .prepare("SELECT seq FROM sqlite_sequence WHERE name='sync_change_log'")
      .pluck();
    const previous = head.get();
    const notes = sqlite.prepare("SELECT id,content_hash,version FROM notes ORDER BY id").all();
    applyMigrations(sqlite);
    applyMigrations(sqlite);
    expect(sqlite.prepare("SELECT id,content_hash,version FROM notes ORDER BY id").all()).toEqual(
      notes,
    );
    expect(sqlite.prepare("SELECT * FROM legacy_relations_v22").all()).toMatchObject([
      { id: "edge", relation_type: "uses" },
    ]);
    expect(sqlite.prepare("SELECT * FROM note_links WHERE target_note_id='b'").get()).toBeDefined();
    expect(
      sqlite.prepare("SELECT 1 FROM sync_change_log WHERE entity_type='relation'").get(),
    ).toBeUndefined();
    expect(sqlite.prepare("SELECT 1 FROM sync_change_log WHERE entity_id='a'").get()).toBeDefined();
    expect(head.get()).toBe(previous);
    sqlite.close();
  });

  // 工程检查 数据库版本迁移
  it("rejects the removed file note type", () => {
    const sqlite = createDb();
    applyMigrations(sqlite);

    expect(() =>
      sqlite
        .prepare("UPDATE notes SET type='file' WHERE id=?")
        .run("00000000-0000-4000-8000-000000000001"),
    ).toThrow(/Invalid note type/);
  });

  // 工程检查 数据库版本迁移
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
      count: 18,
    });
    expect(sqlite.prepare("PRAGMA table_info(sync_rebaseline_required)").all()).toContainEqual(
      expect.objectContaining({ name: "snapshot_max_change_id" }),
    );
  });

  // REQ-106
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

  // 工程检查 数据库版本迁移
  it("rejects a changed checksum after the stable-format upgrade", () => {
    const sqlite = createDb();
    applyMigrations(sqlite);
    sqlite
      .prepare("UPDATE schema_migrations SET checksum=? WHERE version=11")
      .run("abcdefabcdefabcd");

    expect(() => applyMigrations(sqlite)).toThrow(/checksum mismatch/);
  });
});

// REQ-027、REQ-028、REQ-190、REQ-198
it("v29 回填回收站引用，去重并在写入时清除，损坏正文阻止回收", () => {
  const db = createDb();
  try {
    applyMigrations(db);
    db.exec(
      "DELETE FROM schema_migrations WHERE version=29; DROP TRIGGER note_attachments_insert; DROP TRIGGER note_attachments_update; DROP TABLE note_attachments",
    );
    const id = "12345678-1111-4444-8111-123456789012";
    const image = { type: "image", attrs: { src: "/api/v1/attachments/" + id } };
    db.prepare(
      "INSERT INTO notes(id,title,content_data,content_codec,content_hash,content_size,plain_text,created_at,updated_at,deleted_at) VALUES ('fixture','',?,'identity','hash',1,'',0,0,1)",
    ).run(Buffer.from(JSON.stringify({ type: "doc", content: [image, image] })));
    applyMigrations(db);
    const ids = () =>
      db
        .prepare("SELECT attachment_id FROM note_attachments WHERE note_id='fixture'")
        .pluck()
        .all();
    expect(ids()).toEqual([id]);
    db.exec("UPDATE notes SET type='code' WHERE id='fixture'");
    expect(ids()).toEqual([]);
    db.exec("UPDATE notes SET type='text',content_data=x'7b' WHERE id='fixture'");
    expect(ids()).toEqual([""]);
  } finally {
    db.close();
  }
});
