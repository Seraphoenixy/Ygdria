import { createNoteService, type NoteService } from "@ygdria/application";
import { applyMigrations, createDatabase, notebook, RelationService } from "@ygdria/database";
import { beforeEach, describe, expect, it } from "vitest";

describe("RelationService", () => {
  let db: ReturnType<typeof createDatabase>;
  let notes: NoteService;
  let relations: RelationService;
  let a: string;
  let b: string;

  beforeEach(() => {
    db = createDatabase(":memory:");
    applyMigrations(db.sqlite);
    notes = createNoteService(notebook(db.sqlite));
    relations = new RelationService(db);
    a = notes.create({ title: "A" }).id;
    b = notes.create({ title: "B" }).id;
  });

  // REQ-016
  it("projects only live body links into the graph", () => {
    const c = notes.create({
      title: "C",
      content: {
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [{ type: "noteReference", attrs: { noteId: b, title: "B" } }],
          },
        ],
      },
    }).id;
    // A link pointing at a deleted note and a self-link must not become edges.
    const ghost = notes.create({ title: "Ghost" }).id;
    notes.create({
      title: "Dangling",
      content: {
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [
              { type: "noteReference", attrs: { noteId: ghost, title: "Ghost" } },
              { type: "noteReference", attrs: { noteId: a, title: "A" } },
            ],
          },
        ],
      },
    });
    notes.remove(ghost);

    const graph = relations.graph();
    const nodeIds = graph.nodes.map((node) => node.id).sort();
    expect(graph.edges).toHaveLength(2);
    expect(nodeIds).toContain(a);
    expect(nodeIds).toContain(b);
    expect(nodeIds).toContain(c);
    expect(nodeIds).not.toContain(ghost);
    expect(graph.edges).toContainEqual({ source: c, target: b, kind: "link" });
    expect(graph.edges).toContainEqual({ source: expect.any(String), target: a, kind: "link" });
  });
});
