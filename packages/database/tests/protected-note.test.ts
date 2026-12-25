import { notebook } from "@ygdria/database";
import { createNoteService } from "@ygdria/application";
import { applyMigrations, createDatabase, decodeStoredContent } from "@ygdria/database";
import { describe, expect, it } from "vitest";

describe("protected notes", () => {
  // REQ-033
  it("stores ciphertext, clears plaintext projections, and excludes search and history", () => {
    const db = createDatabase(":memory:");
    applyMigrations(db.sqlite);
    const notes = createNoteService(notebook(db.sqlite));
    const note = notes.create({
      title: "Private title",
      content: {
        type: "doc",
        content: [{ type: "paragraph", content: [{ type: "text", text: "private body" }] }],
      },
    });
    // Client would encrypt this, but the server just stores the ciphertext as-is
    const ciphertext = "v1.iv.tag.encryptedPayload";
    notes.setProtected(note.id, { expectedVersion: notes.get(note.id)!.version, protected: true, contentCiphertext: ciphertext });

    const row = db.sqlite
      .prepare(
        "SELECT title,content_data,content_codec,plain_text,properties_json,is_protected FROM notes WHERE id=?",
      )
      .get(note.id) as any;
    expect(row).toMatchObject({
      title: "",
      content_codec: "ciphertext-v1",
      plain_text: "",
      properties_json: "{}",
      is_protected: 1,
    });
    expect(decodeStoredContent(row.content_data, row.content_codec)).toBe(ciphertext);
    expect(
      db.sqlite
        .prepare(
          "SELECT COUNT(*) count FROM notes_fts_docsize WHERE id=(SELECT rowid FROM notes WHERE id=?)",
        )
        .get(note.id),
    ).toEqual({ count: 0 });
    expect(notes.search("private")).toEqual([]);
    expect(notes.recentHistory().some((item: any) => item.id === note.id)).toBe(false);
    expect(notes.revisions(note.id)).toEqual([]);

    // Server returns ciphertext without decrypting
    const protectedNote = notes.get(note.id);
    expect(protectedNote).toMatchObject({
      id: note.id,
      title: "",
      content: null,
      contentCiphertext: ciphertext,
      isProtected: true,
    });
    // Tree includes protected notes (with empty title, frontend decrypts)
    const tree = notes.tree();
    expect(tree.find((item) => item.noteId === note.id)).toMatchObject({
      contentJson: ciphertext,
      title: "",
    });
    expect(tree.filter((item) => !item.isProtected).every((item) => !("contentJson" in item))).toBe(
      true,
    );
  });

  // REQ-033、REQ-057
  it("disabling protection stores plaintext and rebuilds FTS", () => {
    const db = createDatabase(":memory:");
    applyMigrations(db.sqlite);
    const notes = createNoteService(notebook(db.sqlite));
    const note = notes.create({
      title: "Secret",
      content: {
        type: "doc",
        content: [{ type: "paragraph", content: [{ type: "text", text: "hidden" }] }],
      },
    });
    notes.setProtected(note.id, { expectedVersion: notes.get(note.id)!.version, protected: true, contentCiphertext: "v1.encrypted" });

    // Disable protection with plaintext content
    const content = {
      type: "doc",
      content: [{ type: "paragraph", content: [{ type: "text", text: "now visible" }] }],
    };
    notes.setProtected(note.id, { expectedVersion: notes.get(note.id)!.version, protected: false, title: "Revealed", content });

    const unprotected = notes.get(note.id);
    expect(unprotected).toMatchObject({
      id: note.id,
      title: "Revealed",
      isProtected: false,
    });
    expect((unprotected as any).contentCiphertext).toBeUndefined();
    expect(unprotected).toHaveProperty("content");
    // FTS is rebuilt
    expect(notes.search("now visible")).toHaveLength(1);
    expect(notes.search("now visible")[0].title).toBe("Revealed");
  });

  // REQ-023
  it("finds Chinese text occurring within a continuous Han string", () => {
    const db = createDatabase(":memory:");
    applyMigrations(db.sqlite);
    const notes = createNoteService(notebook(db.sqlite));
    const note = notes.create({
      title: "日常记录",
      content: {
        type: "doc",
        content: [{ type: "paragraph", content: [{ type: "text", text: "我正在学习新的知识" }] }],
      },
    });

    expect(notes.search("学习")).toEqual(
      expect.arrayContaining([expect.objectContaining({ noteId: note.id })]),
    );
  });

  // REQ-019
  it("stores code notes as raw source rather than a rich-text document", () => {
    const db = createDatabase(":memory:");
    applyMigrations(db.sqlite);
    const notes = createNoteService(notebook(db.sqlite));
    const note = notes.create({ title: "Script", type: "code" });

    expect(note.type).toBe("code");
    expect(note.content).toBe("");
    expect(db.sqlite.prepare("SELECT type FROM notes WHERE id=?").get(note.id)).toEqual({
      type: "code",
    });
    notes.update(note.id, { code: "console.log('hello')", expectedVersion: note.version });
    expect(notes.get(note.id)?.content).toBe("console.log('hello')");
    expect(db.sqlite.prepare("SELECT plain_text FROM notes WHERE id=?").get(note.id)).toEqual({
      plain_text: "console.log('hello')",
    });
  });

  // REQ-004
  it("preserves source, language and tags on conversion and saves both original revisions", () => {
    const db = createDatabase(":memory:");
    applyMigrations(db.sqlite);
    const notes = createNoteService(notebook(db.sqlite));
    const code = "const n = 42;\n\n  // end\n";
    const note = notes.create({
      title: "Code",
      type: "code",
      code,
      codeLanguage: "typescript",
      tags: ["dev"],
    });
    const text = notes.update(note.id, { type: "text", expectedVersion: note.version });
    expect(text.content).toEqual({
      type: "doc",
      content: [
        {
          type: "codeBlock",
          attrs: { language: "typescript" },
          content: [{ type: "text", text: code }],
        },
      ],
    });
    const restored = notes.update(note.id, { type: "code", expectedVersion: text.version });
    expect(restored).toMatchObject({ content: code, codeLanguage: "typescript", tags: ["dev"] });
    const rows = db.sqlite
      .prepare(
        "SELECT content_data,content_codec FROM revisions WHERE note_id=? ORDER BY created_at",
      )
      .all(note.id) as { content_data: Buffer; content_codec: "identity" | "zstd-v1" }[];
    expect(rows.map((row) => decodeStoredContent(row.content_data, row.content_codec))).toEqual([
      code,
      JSON.stringify(text.content),
    ]);
  });

  // REQ-004、REQ-019
  it("converts adjacent formatted text and hard breaks to source lines", () => {
    const db = createDatabase(":memory:");
    applyMigrations(db.sqlite);
    const notes = createNoteService(notebook(db.sqlite));
    const note = notes.create({
      title: "Text",
      content: {
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [
              { type: "text", text: "a", marks: [{ type: "bold" }] },
              { type: "text", text: "b" },
              { type: "hardBreak" },
              { type: "text", text: "c" },
            ],
          },
          { type: "paragraph", content: [{ type: "text", text: "d" }] },
        ],
      },
    });
    const code = notes.update(note.id, { type: "code", expectedVersion: note.version });
    expect(code.content).toBe("ab\nc\nd");
  });

  // REQ-023
  it("combines Han substring matching with ranked FTS terms", () => {
    const db = createDatabase(":memory:");
    applyMigrations(db.sqlite);
    const notes = createNoteService(notebook(db.sqlite));
    const matching = notes.create({
      title: "学习 React",
      content: {
        type: "doc",
        content: [{ type: "paragraph", content: [{ type: "text", text: "学习 React hooks" }] }],
      },
    });
    notes.create({
      title: "学习 Vue",
      content: {
        type: "doc",
        content: [{ type: "paragraph", content: [{ type: "text", text: "学习 Vue" }] }],
      },
    });
    notes.create({
      title: "React docs",
      content: {
        type: "doc",
        content: [{ type: "paragraph", content: [{ type: "text", text: "React hooks" }] }],
      },
    });

    expect(notes.search("学习 React")).toEqual([expect.objectContaining({ noteId: matching.id })]);
    expect(notes.search("学")).toEqual([]);
  });

  // REQ-033
  it("rebuildSearchIndex skips protected notes (undo path safety)", () => {
    const db = createDatabase(":memory:");
    applyMigrations(db.sqlite);
    const notes = createNoteService(notebook(db.sqlite));
    const note = notes.create({
      title: "Will be protected",
      content: {
        type: "doc",
        content: [{ type: "paragraph", content: [{ type: "text", text: "searchable" }] }],
      },
    });

    // Initially searchable
    expect(notes.search("searchable")).toHaveLength(1);

    // Protect the note
    notes.setProtected(note.id, { expectedVersion: notes.get(note.id)!.version, protected: true, contentCiphertext: "v1.encrypted" });
    expect(notes.search("searchable")).toEqual([]);

    // Simulate an undo path that calls rebuildSearchIndex — should not crash
    // and should not create FTS entries for protected notes
    notes.setProtected(note.id, { expectedVersion: notes.get(note.id)!.version, protected: true, contentCiphertext: "v1.encrypted" });

    // Verify no FTS entry was created
    const ftsCount = (
      db.sqlite
        .prepare(
          "SELECT COUNT(*) count FROM notes_fts_docsize WHERE id=(SELECT rowid FROM notes WHERE id=?)",
        )
        .get(note.id) as any
    ).count;
    expect(ftsCount).toBe(0);
  });

  // REQ-088
  it("ETAPI content and putContent reject protected notes", () => {
    const db = createDatabase(":memory:");
    applyMigrations(db.sqlite);
    const notes = createNoteService(notebook(db.sqlite));
    const note = notes.create({ title: "Test", content: { type: "doc", content: [] } });
    notes.setProtected(note.id, { expectedVersion: notes.get(note.id)!.version, protected: true, contentCiphertext: "v1.encrypted" });

    expect(() => notes.content(note.id, "markdown")).toThrow(/protected/);
    expect(() => notes.content(note.id, "json")).toThrow(/protected/);
    expect(() => notes.putContent(note.id, "# test", "markdown", 2)).toThrow(/protected/);
  });

  // REQ-008
  it("protected notes cannot be archived", () => {
    const db = createDatabase(":memory:");
    applyMigrations(db.sqlite);
    const notes = createNoteService(notebook(db.sqlite));
    const note = notes.create({ title: "Test", content: { type: "doc", content: [] } });
    notes.setProtected(note.id, { expectedVersion: notes.get(note.id)!.version, protected: true, contentCiphertext: "v1.encrypted" });

    expect(() => notes.archiveNote(note.id, true)).toThrow(/Protected notes cannot be archived/);
  });

  // REQ-009
  it("protected notes are excluded from archived list", () => {
    const db = createDatabase(":memory:");
    applyMigrations(db.sqlite);
    const notes = createNoteService(notebook(db.sqlite));

    // Create and archive a normal note
    const normalNote = notes.create({ title: "Normal", content: { type: "doc", content: [] } });
    notes.archiveNote(normalNote.id, true);

    // Create a protected note
    const protectedNote = notes.create({
      title: "Protected",
      content: { type: "doc", content: [] },
    });
    notes.setProtected(protectedNote.id, { expectedVersion: notes.get(protectedNote.id)!.version, protected: true, contentCiphertext: "v1.encrypted" });

    const archived = notes.listArchivedNotes();
    expect(archived.some((n: any) => n.id === normalNote.id)).toBe(true);
    expect(archived.some((n: any) => n.id === protectedNote.id)).toBe(false);
  });
});

// REQ-034、REQ-054
it("目录元数据与密文大小无关，旧版目录仍提供密文", () => {
  const { sqlite } = createDatabase(":memory:");
  try {
    applyMigrations(sqlite);
    const notes = createNoteService(notebook(sqlite));
    const note = notes.create({ title: "private" });
    const contentCiphertext = "x".repeat(256 * 1024);
    notes.setProtected(note.id, {
      expectedVersion: note.version,
      protected: true,
      contentCiphertext,
    });
    const compact = notes.versionedTree(true);
    expect(JSON.stringify(compact).length).toBeLessThan(4096);
    expect(compact.items.find((item) => item.noteId === note.id)).toMatchObject({
      protectedVersion: notes.get(note.id)!.version,
      title: "",
    });
    expect(notes.versionedTree().items.find((item) => item.noteId === note.id)).toMatchObject({
      contentJson: contentCiphertext,
    });
  } finally {
    sqlite.close();
  }
});
