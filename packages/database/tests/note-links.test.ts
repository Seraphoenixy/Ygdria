import { createNoteService, type NoteService } from "@ygdria/application";
import { applyMigrations, createDatabase, notebook, RelationService } from "@ygdria/database";
import { afterEach, beforeEach, describe, expect, it } from "vitest";

describe("note_links projection", () => {
  let db: ReturnType<typeof createDatabase>;
  let notes: NoteService;
  let relations: RelationService;

  beforeEach(() => {
    db = createDatabase(":memory:");
    applyMigrations(db.sqlite);
    notes = createNoteService(notebook(db.sqlite));
    relations = new RelationService(db);
  });

  afterEach(() => db.sqlite.close());

  const linksOf = (noteId: string) =>
    (
      db.sqlite
        .prepare(
          "SELECT target_note_id targetNoteId FROM note_links WHERE note_id=? ORDER BY target_note_id",
        )
        .all(noteId) as Array<{ targetNoteId: string }>
    ).map((row) => row.targetNoteId);

  // REQ-033
  it("保护后不保留出链，解除后重建出链，转换为代码后清空出链", () => {
    const a = notes.create({ title: "A" });
    const b = notes.create({ title: "B" });
    const doc = (noteId: string) => ({
      type: "doc" as const,
      content: [
        {
          type: "paragraph",
          content: [{ type: "noteReference", attrs: { noteId, title: "ref" } }],
        },
      ],
    });
    const { id } = notes.create({ title: "source", content: doc(a.id) });
    expect(linksOf(id)).toEqual([a.id]);
    const locked = notes.setProtected(id, { expectedVersion: notes.get(id)!.version, protected: true, contentCiphertext: "opaque-a" });
    expect(linksOf(id)).toEqual([]);
    notes.update(id, { expectedVersion: locked.version, contentCiphertext: "opaque-b" });
    const open = notes.setProtected(id, { expectedVersion: notes.get(id)!.version, protected: false, title: "source", content: doc(b.id) });
    expect(linksOf(id)).toEqual([b.id]);
    expect(relations.listRelations(b.id).backlinks).toMatchObject([{ noteId: id }]);
    notes.update(id, { type: "code", expectedVersion: open.version });
    expect(linksOf(id)).toEqual([]);
  });

  // REQ-002
  it("出链写入失败时保留原正文、版本、修订和变更日志", () => {
    const source = notes.create({ title: "source" });
    const target = notes.create({ title: "target" });
    const version = notes.version();
    db.sqlite.exec(
      "CREATE TRIGGER reject_projection BEFORE INSERT ON note_links BEGIN SELECT RAISE(ABORT,'projection failure'); END",
    );
    expect(() =>
      notes.update(source.id, {
        content: {
          type: "doc",
          content: [
            {
              type: "paragraph",
              content: [{ type: "noteReference", attrs: { noteId: target.id } }],
            },
          ],
        },
        expectedVersion: source.version,
      }),
    ).toThrow("projection failure");
    expect(notes.get(source.id)).toEqual(source);
    expect(notes.revisions(source.id)).toEqual([]);
    expect(linksOf(source.id)).toEqual([]);
    expect(notes.version()).toBe(version);
  });

  // REQ-057
  it("日志登记失败时回滚密文和版本", () => {
    const { id } = notes.create({ title: "source" });
    const locked = notes.setProtected(id, { expectedVersion: notes.get(id)!.version, protected: true, contentCiphertext: "initial" });
    db.sqlite.exec(
      "CREATE TRIGGER fail_log BEFORE INSERT ON sync_change_log BEGIN SELECT RAISE(ABORT,'log failure'); END",
    );
    expect(() =>
      notes.update(id, { expectedVersion: locked.version, contentCiphertext: "next" }),
    ).toThrow("log failure");
    expect(notes.get(id)).toMatchObject({ version: locked.version, contentCiphertext: "initial" });
  });

  // REQ-015
  it("deduplicates targets but preserves individual masked backlink contexts in document order", () => {
    const target = notes.create({ title: "Target" });
    const ref = { type: "noteReference", attrs: { noteId: target.id, title: "Alias" } };
    const source = notes.create({
      title: "Source",
      content: {
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [
              { type: "text", text: "First " },
              ref,
              { type: "text", text: "Secret", marks: [{ type: "redacted" }] },
            ],
          },
          {
            type: "blockquote",
            content: [
              {
                type: "paragraph",
                content: [{ type: "text", text: "Second " }, ref, { type: "text", text: " end" }],
              },
            ],
          },
        ],
      },
    });
    expect(relations.listRelations(source.id).outgoingLinks).toEqual([
      { noteId: target.id, title: "Target", isProtected: false },
    ]);
    const { backlinks } = relations.listRelations(target.id);
    expect(backlinks).toMatchObject([
      { noteId: source.id, title: "Source", occurrence: 0, before: "First ", label: "Alias" },
      { noteId: source.id, occurrence: 1, after: " end", label: "Alias" },
    ]);
    expect(JSON.stringify(backlinks)).not.toContain("Secret");
    notes.setProtected(source.id, { expectedVersion: notes.get(source.id)!.version, protected: true, contentCiphertext: "enc" });
    expect(relations.listRelations(target.id).backlinks).toEqual([]);
  });

  // REQ-015
  it("projects body note references on create and keeps them current on update", () => {
    const target = notes.create({ title: "Target" }).id;
    const source = notes.create({
      title: "Source",
      content: {
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [{ type: "noteReference", attrs: { noteId: target, title: "Target" } }],
          },
        ],
      },
    }).id;
    expect(linksOf(source)).toEqual([target]);

    // Rewriting the body without the link drops the row.
    notes.update(source, {
      content: { type: "doc", content: [{ type: "paragraph" }] },
      expectedVersion: 1,
    });
    expect(linksOf(source)).toEqual([]);
    expect(relations.listRelations(target).backlinks).toEqual([]);
  });

  // REQ-012、REQ-015、REQ-191
  it("cascades with the source note and filters dangling targets in the graph", () => {
    const target = notes.create({ title: "Target" }).id;
    const source = notes.create({
      title: "Source",
      content: {
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [
              { type: "noteReference", attrs: { noteId: target, title: "Target" } },
              {
                type: "noteReference",
                attrs: { noteId: "00000000-0000-4000-8000-0000000000ff", title: "Ghost" },
              },
            ],
          },
        ],
      },
    }).id;

    const graph = relations.graph();
    expect(relations.listRelations(source).outgoingLinks.map((link) => link.noteId)).toEqual([
      target,
    ]);
    expect(graph.edges).toContainEqual({ source, target, kind: "link" });
    // Dangling targets never become edges.
    expect(
      graph.edges.filter((edge) => edge.target === "00000000-0000-4000-8000-0000000000ff"),
    ).toHaveLength(0);

    notes.remove(source);
    notes.purge(source);
    expect(linksOf(source)).toEqual([]);
  });

  // REQ-015
  it("skips protected and code notes entirely", () => {
    const note = notes.create({ title: "Protected" });
    notes.setProtected(note.id, { expectedVersion: notes.get(note.id)!.version, protected: true, contentCiphertext: "enc" });
    const code = notes.create({ title: "Code", type: "code", code: "const a = 1;" });
    expect(linksOf(note.id)).toEqual([]);
    expect(linksOf(code.id)).toEqual([]);
  });

  // REQ-023
  it("indexes linked text contiguously and indexes link URLs for search", () => {
    const created = notes.create({
      title: "Link Search",
      content: {
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [
              { type: "text", text: "请看" },
              {
                type: "text",
                text: "链接",
                marks: [{ type: "link", attrs: { href: "https://example.com/guide" } }],
              },
              { type: "text", text: "说明" },
            ],
          },
        ],
      },
    });
    expect(notes.search("请看链接").map((item) => item.noteId)).toContain(created.id);
    expect(notes.search("链接说明").map((item) => item.noteId)).toContain(created.id);
    expect(notes.search("example.com").map((item) => item.noteId)).toContain(created.id);
  });
});
