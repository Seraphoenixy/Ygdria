import { beforeEach, describe, expect, it } from "vitest";
import { applyMigrations, createDatabase } from "@ygdria/database";
import { NoteService, RelationService } from "./index.js";

describe("note_links projection", () => {
  let db: ReturnType<typeof createDatabase>;
  let notes: NoteService;
  let relations: RelationService;

  beforeEach(() => {
    db = createDatabase(":memory:");
    applyMigrations(db.sqlite);
    notes = new NoteService(db);
    relations = new RelationService(db);
  });

  const linksOf = (noteId: string) =>
    (
      db.sqlite.prepare("SELECT target_note_id targetNoteId FROM note_links WHERE note_id=? ORDER BY target_note_id").all(noteId) as Array<{ targetNoteId: string }>
    ).map((row) => row.targetNoteId);

  it("deduplicates targets but preserves individual masked backlink contexts in document order", () => {
    const target = notes.create({ title: "Target" });
    const ref = { type: "noteReference", attrs: { noteId: target.id, title: "Alias" } };
    const source = notes.create({
      title: "Source",
      content: {
        type: "doc",
        content: [
          { type: "paragraph", content: [
            { type: "text", text: "First " }, ref,
            { type: "text", text: "Secret", marks: [{ type: "redacted" }] },
          ] },
          { type: "blockquote", content: [{ type: "paragraph", content: [
            { type: "text", text: "Second " }, ref, { type: "text", text: " end" },
          ] }] },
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
    notes.setProtected(source.id, { protected: true, contentCiphertext: "enc" });
    expect(relations.listRelations(target.id).backlinks).toEqual([]);
  });

  it("projects body note references on create and keeps them current on update", () => {
    const target = notes.create({ title: "Target" }).id;
    const source = notes.create({
      title: "Source",
      content: {
        type: "doc",
        content: [{ type: "paragraph", content: [{ type: "noteReference", attrs: { noteId: target, title: "Target" } }] }],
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

  it("cascades with the source note and filters dangling targets in the graph", () => {
    const target = notes.create({ title: "Target" }).id;
    const source = notes.create({
      title: "Source",
      content: {
        type: "doc",
        content: [
          { type: "paragraph", content: [
            { type: "noteReference", attrs: { noteId: target, title: "Target" } },
            { type: "noteReference", attrs: { noteId: "00000000-0000-4000-8000-0000000000ff", title: "Ghost" } },
          ] },
        ],
      },
    }).id;

    const graph = relations.graph();
    expect(relations.listRelations(source).outgoingLinks.map((link) => link.noteId)).toEqual([target]);
    expect(graph.edges).toContainEqual({ source, target, kind: "link" });
    // Dangling targets never become edges.
    expect(graph.edges.filter((edge) => edge.target === "00000000-0000-4000-8000-0000000000ff")).toHaveLength(0);

    notes.purge(source);
    expect(linksOf(source)).toEqual([]);
  });

  it("skips protected and code notes entirely", () => {
    const note = notes.create({ title: "Protected" });
    notes.setProtected(note.id, { protected: true, contentCiphertext: "enc" });
    const code = notes.create({ title: "Code", type: "code", code: "const a = 1;" });
    expect(linksOf(note.id)).toEqual([]);
    expect(linksOf(code.id)).toEqual([]);
  });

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
