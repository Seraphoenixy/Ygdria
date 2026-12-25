import { notebook } from "@ygdria/database";
import { createNoteService, type NoteService, NotFoundError } from "@ygdria/application";
import {
  applyMigrations,
  createDatabase,
  rebuildSearchIndex,
  type SqliteDatabase,
} from "@ygdria/database";
import { afterEach, beforeEach, expect, it } from "vitest";

let sqlite: SqliteDatabase;
let notes: NoteService;

beforeEach(() => {
  sqlite = createDatabase(":memory:").sqlite;
  applyMigrations(sqlite);
  notes = createNoteService(notebook(sqlite));
});
afterEach(() => sqlite.close());

// REQ-023、REQ-104
it("filters a subtree by keyword, exact tag, type and local date bounds before paging", () => {
  const root = notes.create({ title: "Audit" });
  const parent = notes.tree().find((p) => p.noteId === root.id)!.placementId;
  const branch = notes.create({ title: "Branch", parentPlacementId: parent });
  const child = notes.tree().find((p) => p.noteId === branch.id)!.placementId;
  const create = (title: string, tag = "NASA") =>
    notes.create({
      title,
      type: "code",
      code: "软件危险分析 SWE-134",
      tags: [tag],
    }).id;
  const a = create("A");
  const b = create("B");
  const p1 = notes.addPlacement(a, parent);
  const p2 = notes.addPlacement(a, child);
  notes.addPlacement(b, child);
  notes.addPlacement(create("C", "NASA2"), parent);
  create("Outside");
  notes.create({ title: "危险分析 SWE-134", tags: ["NASA"], parentPlacementId: child });
  expect(notes.tagStats(parent)).toEqual([
    { tag: "NASA", count: 3 },
    { tag: "NASA2", count: 1 },
  ]);
  expect(notes.tagStats(child)).toEqual([{ tag: "NASA", count: 3 }]);
  expect(() => notes.tagStats("missing")).toThrow(NotFoundError);
  sqlite.prepare("UPDATE notes SET updated_at=1000 WHERE type='code'").run();
  const query = {
    q: "危险分析 SWE-134",
    type: "code" as const,
    tag: "NASA",
    placementId: parent,
    updatedFrom: 1000,
    updatedBefore: 1001,
    limit: 1,
    sort: "title" as const,
  };
  const first = notes.searchPage(query);
  expect(first).toMatchObject({ total: 2, hasMore: true, items: [{ noteId: a }] });
  expect(first.items[0].matchedPlacementIds?.sort()).toEqual([p1.id, p2.id].sort());
  expect(first.items[0].snippet).toContain("<mark>危险分析</mark>");
  expect(notes.searchPage({ ...query, offset: 1 })).toMatchObject({
    total: 2,
    hasMore: false,
    items: [{ noteId: b }],
  });
  expect(notes.searchPage({ ...query, offset: 2 })).toEqual({
    total: 2,
    hasMore: false,
    items: [],
  });
  expect(notes.searchPage({ ...query, updatedFrom: 999, updatedBefore: 1000 }).total).toBe(0);
  expect(notes.searchPage({ ...query, placementId: child }).items[0].matchedPlacementIds).toEqual([
    p2.id,
  ]);
  expect(notes.searchPage({ placementId: parent }).items.map((i) => i.noteId)).toContain(root.id);
  expect(() => notes.searchPage({ placementId: "missing" })).toThrow(NotFoundError);
});

// REQ-023
it("verifies adjacency, supports supplementary Han, and ranks title matches first", () => {
  notes.create({ title: "软件  件安  安全" });
  const title = notes.create({ title: "软件安全标准 𠀀𠀁" });
  notes.create({ title: "A", type: "code", code: "软件安全开发" });
  const result = notes.searchPage({ q: "软件安全" });
  expect(result.total).toBe(2);
  expect(result.items[0]).toMatchObject({ noteId: title.id, matchedField: "title" });
  expect(notes.search("𠀀𠀁")).toHaveLength(1);
  expect(notes.search("软件 安全")).toHaveLength(3);
  expect(notes.search("软件安 全")).toHaveLength(0);
  expect(notes.search("OR")).toEqual([]);
});

// REQ-023
it("keeps the Han index in sync with edits, archive, deletion, restoration and protection", () => {
  const n = notes.create({ title: "测试标题" });
  notes.update(n.id, { title: "修改标题", expectedVersion: n.version });
  expect(notes.search("测试")).toHaveLength(0);
  expect(notes.search("修改")).toHaveLength(1);
  notes.archiveSubtree(n.id, true);
  expect(notes.search("修改")).toHaveLength(0);
  expect(notes.search("修改", true)[0].isArchived).toBe(true);
  notes.archiveSubtree(n.id, false);
  notes.remove(n.id);
  expect(notes.search("修改", true)).toEqual([]);
  notes.restore(n.id);
  expect(notes.search("修改")).toHaveLength(1);
  notes.setProtected(n.id, { expectedVersion: notes.get(n.id)!.version, protected: true, contentCiphertext: "v1.test" });
  const matches = () =>
    sqlite.prepare("SELECT rowid FROM notes_han WHERE notes_han MATCH '修改'").all();
  expect(matches()).toEqual([]);
  expect(rebuildSearchIndex(sqlite).hanIndexMismatchCount).toBe(0);
  expect(matches()).toEqual([]);
  notes.setProtected(n.id, { expectedVersion: notes.get(n.id)!.version,
    protected: false,
    title: "修改标题",
    content: { type: "doc", content: [] },
  });
  expect(matches()).toHaveLength(1);
  notes.remove(n.id);
  notes.purge(n.id);
  expect(matches()).toHaveLength(0);
});

// REQ-023
it("uses a stable tie break across pages with the same modification time", () => {
  for (let i = 0; i < 65; i++) notes.create({ title: "Audit test " + i, tags: ["audit"] });
  sqlite.exec("UPDATE notes SET updated_at=1000");
  const ids = [0, 30, 60].flatMap((offset) =>
    notes.searchPage({ tag: "audit", offset }).items.map((row) => row.noteId),
  );
  expect(ids).toHaveLength(65);
  expect(ids).toEqual([...new Set(ids)].sort());
  expect(notes.searchByTag("audit")).toHaveLength(30);
});
