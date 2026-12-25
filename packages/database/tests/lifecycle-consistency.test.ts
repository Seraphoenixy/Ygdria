import { randomUUID } from "node:crypto";
import { afterEach, expect, it } from "vitest";
import { applySyncChanges, createNoteService, protection } from "@ygdria/application";
import {
  accessStore,
  applyMigrations,
  createDatabase,
  notebook,
  type SqliteDatabase,
} from "@ygdria/database";
import { syncReader, syncWriter } from "@ygdria/database/sync";

const opened: SqliteDatabase[] = [];
function library() {
  const { sqlite } = createDatabase(":memory:");
  opened.push(sqlite);
  applyMigrations(sqlite);
  const repo = notebook(sqlite);
  return {
    sqlite,
    repo,
    notes: createNoteService(repo),
    reader: syncReader(sqlite),
    writer: syncWriter(sqlite),
  };
}
afterEach(() => {
  for (const sqlite of opened.splice(0)) sqlite.close();
});
const doc = (text: string) => ({
  type: "doc",
  content: [{ type: "paragraph", content: [{ type: "text", text }] }],
});

// REQ-002、REQ-057、REQ-186
it("同步接纳同号版本后，拒绝旧草稿和旧保护请求", () => {
  const a = library(),
    b = library();
  const { id } = a.notes.create({ title: "base" });
  applySyncChanges(b.writer, a.reader.capture().changes, false);
  const original = b.notes.update(id, { expectedVersion: 1, title: "local" });
  a.notes.update(id, { expectedVersion: 1, title: "remote" });
  a.sqlite.prepare("UPDATE notes SET updated_at=updated_at+1000 WHERE id=?").run(id);
  applySyncChanges(b.writer, a.reader.capture().changes, false);
  expect(b.notes.get(id)).toMatchObject({ title: "remote", version: 3 });
  expect(() => b.notes.update(id, { expectedVersion: original.version, title: "stale" })).toThrow();
  expect(() =>
    b.notes.setProtected(id, {
      expectedVersion: original.version,
      protected: true,
      contentCiphertext: "stale",
    }),
  ).toThrow();
  expect(b.notes.get(id)?.title).toBe("remote");
});

// REQ-033、REQ-087、REQ-106、REQ-183
it("同步保护清除旧修订并拒绝迟到的明文修订", () => {
  const a = library(),
    b = library();
  const { id } = a.notes.create({ title: "source", content: doc("before") });
  applySyncChanges(b.writer, a.reader.capture().changes, false);
  b.notes.update(id, { content: doc("after"), expectedVersion: 1 });
  const revisions = b.reader.capture().changes.filter((c) => c.entityType === "revision");
  expect(revisions).toHaveLength(1);
  a.notes.setProtected(id, { protected: true, expectedVersion: 1, contentCiphertext: "v1.cipher" });
  a.sqlite.prepare("UPDATE notes SET updated_at=updated_at+1000 WHERE id=?").run(id);
  applySyncChanges(b.writer, a.reader.capture().changes, false);
  applySyncChanges(b.writer, revisions, false);
  expect(b.notes.get(id)?.isProtected).toBe(true);
  expect(b.notes.revisions(id)).toEqual([]);
  expect(b.reader.capture().changes.some((c) => c.entityType === "revision")).toBe(false);
});

// REQ-035、REQ-058
it("改密包含回收站，密文和日志在版本冲突时一起回滚", () => {
  const { sqlite, notes, reader } = library();
  const auth = protection(accessStore(sqlite));
  const entries = ["live", "trash"].map((title) => {
    const { id } = notes.create({ title });
    notes.setProtected(id, { protected: true, expectedVersion: 1, contentCiphertext: "v1.old" });
    return { id, expectedVersion: 2, contentCiphertext: "v1.new" };
  });
  notes.remove(entries[1].id);
  const head = reader.getMaxChangeId();
  const config = { salt: "salt", verifier: "verifier" };
  expect(() =>
    auth.changePassword(config, [entries[0], { ...entries[1], expectedVersion: 1 }], Date.now()),
  ).toThrow();
  expect(reader.getMaxChangeId()).toBe(head);
  expect(notes.get(entries[0].id)?.version).toBe(2);
  auth.changePassword(config, entries, Date.now());
  expect(reader.getMaxChangeId()).toBe(head + 2);
  expect(notes.trashDetail(entries[1].id)).toMatchObject({
    version: 3,
    contentCiphertext: "v1.new",
  });
  expect(notes.get(entries[1].id)).toBeNull();
});

// REQ-004、REQ-055、REQ-129
it("转换前的代码和富文本修订保留原始类型、语言与嵌套结构，并随快照传递", () => {
  const a = library(),
    b = library();
  const original = doc("format");
  const rich = a.notes.create({ title: "rich", content: original });
  const code = a.notes.create({
    title: "code",
    type: "code",
    code: "let x = 2;",
    codeLanguage: "typescript",
  });
  a.notes.update(rich.id, { type: "code", expectedVersion: 1 });
  a.notes.update(code.id, { type: "text", expectedVersion: 1 });
  applySyncChanges(b.writer, a.reader.capture().changes, false);
  for (const item of [code, rich]) {
    const revision = b.notes.revisions(item.id)[0];
    expect(b.notes.revisionContent(item.id, revision.id).content).toEqual(item.content);
    const restored = b.notes.restoreRevision(item.id, revision.id, 2);
    expect(restored.type).toBe(item.type);
    expect(restored.content).toEqual(item.content);
    if (item.type === "code") expect(restored.codeLanguage).toBe("typescript");
  }
});

// REQ-055
it("历史附件不参与保留，修订预览报告缺失的文件", () => {
  const { sqlite, notes } = library();
  const id = randomUUID();
  sqlite
    .prepare("INSERT INTO attachments VALUES (?,?,?,?,?,?,?)")
    .run(id, "a.png", "image/png", 8, "attachments/" + id, "sample", Date.now());
  const content = {
    type: "doc",
    content: [{ type: "image", attrs: { src: "/api/v1/attachments/" + id } }],
  };
  const item = notes.create({ title: "image", content });
  notes.update(item.id, { expectedVersion: 1, content: doc("replace") });
  const revision = notes.revisions(item.id)[0];
  expect(notes.revisionContent(item.id, revision.id).missingAttachments).toBe(1);
  expect(notes.restoreRevision(item.id, revision.id, 2).content).toEqual(content);
  expect(sqlite.prepare("SELECT id FROM attachments").all()).toEqual([]);
});

// REQ-009、REQ-011、REQ-023
it("短期撤销记录裁剪后仍能恢复原位置，最近记录保留回收站，搜索排除日历", () => {
  const { notes, sqlite } = library();
  const parent = notes.create({ title: "parent" });
  const parentPlacementId = notes.tree().find((p) => p.noteId === parent.id)!.placementId;
  const child = notes.create({ title: "child", parentPlacementId });
  notes.remove(child.id);
  for (let i = 0; i < 51; i++) notes.remove(notes.create({ title: "other" }).id);
  expect(sqlite.prepare("SELECT count(*) FROM placement_deletions").pluck().get()).toBe(50);
  expect(notes.recentHistory().find((x) => x.id === child.id)?.isTrashed).toBe(true);
  expect(notes.search("日历")).toEqual([]);
  notes.restore(child.id);
  expect(notes.tree().find((p) => p.noteId === child.id)?.parentPlacementId).toBe(
    parentPlacementId,
  );
  expect(
    sqlite.prepare("SELECT 1 FROM trash_origins WHERE note_id=?").get(child.id),
  ).toBeUndefined();
});

// REQ-014、REQ-196
it("同一毫秒内写入和手动裁剪均保留后写的修订", () => {
  const { notes, sqlite, repo } = library();
  const { id } = notes.create({ title: "ties" });
  sqlite.prepare("UPDATE maintenance_policy SET revision_limit=1").run();
  for (const prune of [() => repo.pruneNoteRevisions(id), () => notes.clearExcessRevisions(1)]) {
    sqlite.exec("DELETE FROM revisions");
    const add = sqlite.prepare(
      "INSERT INTO revisions(id,note_id,content_data,content_codec,content_hash,created_at) VALUES(?,?,x'01','identity','hash',100)",
    );
    add.run("z", id);
    add.run("a", id);
    prune();
    expect(notes.revisions(id).map((r) => r.id)).toEqual(["a"]);
  }
});

// REQ-033、REQ-196
it("v27 升级保留旧修订和回收站位置，清除受保护笔记的残留修订", () => {
  const { sqlite, notes } = library();
  const code = notes.create({ title: "program", type: "code", code: "const x = 1" });
  notes.update(code.id, { type: "text", expectedVersion: 1 });
  const old = notes.revisions(code.id)[0];
  const protectedNote = notes.create({ title: "locked" });
  notes.setProtected(protectedNote.id, {
    expectedVersion: 1,
    protected: true,
    contentCiphertext: "opaque",
  });
  const trash = notes.create({ title: "trash" });
  const placement = notes.tree().find((p) => p.noteId === trash.id)!.placementId;
  notes.remove(trash.id);
  sqlite.exec(`
    DELETE FROM schema_migrations WHERE version=28;
    DROP TRIGGER clear_restored_origins;
    DROP TABLE trash_origins;
    ALTER TABLE revisions DROP COLUMN code_language;
    ALTER TABLE revisions DROP COLUMN note_type;
  `);
  sqlite
    .prepare(
      "INSERT INTO revisions SELECT 'plain',?,content_data,content_codec,content_hash,created_at FROM revisions WHERE id=?",
    )
    .run(protectedNote.id, old.id);
  applyMigrations(sqlite);
  applyMigrations(sqlite);
  expect(notes.revisions(protectedNote.id)).toEqual([]);
  expect(notes.revisionContent(code.id, old.id).content).toBe("const x = 1");
  sqlite.exec("DELETE FROM placement_deletions");
  notes.restore(trash.id);
  expect(notes.tree().find((p) => p.noteId === trash.id)?.placementId).toBe(placement);
  expect(sqlite.pragma("foreign_key_check")).toEqual([]);
  expect(sqlite.pragma("quick_check", { simple: true })).toBe("ok");
});

// REQ-011、REQ-106
it("新副本从快照恢复回收站笔记的原目录", () => {
  const a = library(),
    b = library();
  const parent = a.notes.create({ title: "parent" });
  const parentPlacementId = a.notes.tree().find((p) => p.noteId === parent.id)!.placementId;
  const child = a.notes.create({ title: "child", parentPlacementId });
  a.notes.remove(child.id);
  applySyncChanges(b.writer, a.reader.capture().changes, false);
  b.notes.restore(child.id);
  expect(b.notes.tree().find((p) => p.noteId === child.id)?.parentPlacementId).toBe(
    parentPlacementId,
  );
});

// REQ-027、REQ-028
it("移除最后引用只查反向索引，不读取其他笔记的正文", () => {
  const { sqlite, notes, repo } = library();
  const id = randomUUID();
  sqlite
    .prepare("INSERT INTO attachments VALUES (?,?,?,?,?,?,?)")
    .run(id, "a.png", "image/png", 8, "attachments/" + id, "hash", 0);
  const item = notes.create({
    title: "owner",
    content: {
      type: "doc",
      content: [{ type: "image", attrs: { src: "/api/v1/attachments/" + id } }],
    },
  });
  const plan = sqlite
    .prepare(
      "EXPLAIN QUERY PLAN SELECT 1 FROM note_attachments WHERE attachment_id IN (?, '') LIMIT 1",
    )
    .all(id);
  expect(JSON.stringify(plan)).toContain("note_attachments_reverse");
  expect(repo.attachmentReferenced(id)).toBe(true);
  expect(repo.referencedAttachmentIds()).toEqual(new Set([id]));
  notes.update(item.id, { expectedVersion: item.version, content: { type: "doc", content: [] } });
  expect(repo.attachmentReferenced(id)).toBe(false);
  expect(sqlite.prepare("SELECT id FROM attachments").all()).toEqual([]);
});

// REQ-027、REQ-028
it("事务回滚保留原附件引用，存在损坏正文时停止清理", () => {
  const { sqlite, notes, repo } = library();
  const id = randomUUID();
  sqlite
    .prepare("INSERT INTO attachments VALUES (?,?,?,?,?,?,?)")
    .run(id, "a.png", "image/png", 8, "attachments/" + id, "hash", 0);
  const item = notes.create({
    title: "owner",
    content: {
      type: "doc",
      content: [{ type: "image", attrs: { src: "/api/v1/attachments/" + id } }],
    },
  });
  const remove = () =>
    notes.update(item.id, { expectedVersion: item.version, content: { type: "doc", content: [] } });
  expect(() =>
    repo.run(() => {
      remove();
      expect(repo.attachmentReferenced(id)).toBe(false);
      throw new Error("rollback");
    }),
  ).toThrow("rollback");
  expect(repo.attachmentReferenced(id)).toBe(true);
  const broken = notes.create({ title: "broken" });
  sqlite.prepare("UPDATE notes SET content_data=x'7b' WHERE id=?").run(broken.id);
  remove();
  expect(repo.referencedAttachmentIds().has(id)).toBe(true);
  expect(sqlite.prepare("SELECT id FROM attachments").pluck().all()).toEqual([id]);
});
