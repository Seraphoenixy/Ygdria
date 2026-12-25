import { notebook } from "@ygdria/database";
import { ConflictError, createNoteService } from "@ygdria/application";
import { applyMigrations, createDatabase } from "@ygdria/database";
import { describe, expect, it } from "vitest";

describe("NoteService archive", () => {
  // REQ-008
  it("archives idempotently without changing content or creating a revision", () => {
    const db = createDatabase(":memory:");
    applyMigrations(db.sqlite);
    const service = createNoteService(notebook(db.sqlite));
    const note = service.create({ title: "Archive me" });
    const before = db.sqlite
      .prepare("SELECT content_hash contentHash,version FROM notes WHERE id=?")
      .get(note.id) as { contentHash: string; version: number };

    const archived = service.archiveNote(note.id, true);
    expect(archived.archivedAt).toEqual(expect.any(Number));
    expect(service.archiveNote(note.id, true).archivedAt).toBe(archived.archivedAt);
    expect(
      db.sqlite.prepare("SELECT COUNT(*) count FROM revisions WHERE note_id=?").get(note.id),
    ).toEqual({ count: 0 });
    expect(
      db.sqlite.prepare("SELECT content_hash contentHash FROM notes WHERE id=?").get(note.id),
    ).toEqual({ contentHash: before.contentHash });
    expect(service.search("Archive")).toEqual([]);
    expect(service.search("Archive", true)).toHaveLength(1);

    expect(service.archiveNote(note.id, false).archivedAt).toBeNull();
    expect(service.archiveNote(note.id, false).archivedAt).toBeNull();
  });

  // REQ-008
  it("does not archive a deleted note and keeps archive state through deletion", () => {
    const db = createDatabase(":memory:");
    applyMigrations(db.sqlite);
    const service = createNoteService(notebook(db.sqlite));
    const note = service.create({ title: "Archived then deleted" });
    service.archiveNote(note.id, true);
    service.remove(note.id);
    expect(() => service.archiveNote(note.id, false)).toThrow(ConflictError);
    service.restore(note.id);
    expect(service.get(note.id)?.archivedAt).toEqual(expect.any(Number));
  });

  // REQ-008
  it("archives a note together with its entire subtree", () => {
    const db = createDatabase(":memory:");
    applyMigrations(db.sqlite);
    const service = createNoteService(notebook(db.sqlite));
    const parent = service.create({ title: "Parent" });
    const parentPlacement = db.sqlite
      .prepare("SELECT id FROM placements WHERE note_id=?")
      .get(parent.id) as { id: string };
    const child = service.create({ title: "Child", parentPlacementId: parentPlacement.id });
    const childPlacement = db.sqlite
      .prepare("SELECT id FROM placements WHERE note_id=?")
      .get(child.id) as { id: string };
    const grandchild = service.create({
      title: "Grandchild",
      parentPlacementId: childPlacement.id,
    });

    const count = service.archiveSubtree(parent.id, true);

    expect(count).toBe(3);
    expect(service.isArchived(parent.id)).toBe(true);
    expect(service.isArchived(child.id)).toBe(true);
    expect(service.isArchived(grandchild.id)).toBe(true);
    expect(service.archiveSubtree(parent.id, true)).toBe(0);
    service.archiveNote(grandchild.id, false);
    expect(service.archiveSubtree(parent.id, true)).toBe(1);
    expect(service.archiveSubtree(parent.id, false)).toBe(3);
    expect(service.isArchived(grandchild.id)).toBe(false);
  });

  // REQ-008
  it("后代更新失败时一并回滚根节点和变更日志", () => {
    const db = createDatabase(":memory:");
    try {
      applyMigrations(db.sqlite);
      const service = createNoteService(notebook(db.sqlite));
      const parent = service.create({ title: "parent" });
      const placement = service.tree().find((row) => row.noteId === parent.id)!;
      service.create({ title: "child", parentPlacementId: placement.placementId });
      const logs = () => db.sqlite.prepare("SELECT COUNT(*) FROM sync_change_log").pluck().get();
      const before = logs();
      db.sqlite.exec(`CREATE TRIGGER fail_child BEFORE UPDATE OF archived_at ON notes
        WHEN OLD.title='child' BEGIN SELECT RAISE(ABORT,'archive interrupted'); END;`);
      expect(() => service.archiveSubtree(parent.id, true)).toThrow("archive interrupted");
      expect(service.get(parent.id)).toMatchObject({ archivedAt: null, version: 1 });
      expect(logs()).toBe(before);
    } finally {
      db.sqlite.close();
    }
  });

  // REQ-008
  it("skips protected descendants when archiving a subtree", () => {
    const db = createDatabase(":memory:");
    applyMigrations(db.sqlite);
    const service = createNoteService(notebook(db.sqlite));
    const parent = service.create({ title: "Parent" });
    const parentPlacement = db.sqlite
      .prepare("SELECT id FROM placements WHERE note_id=?")
      .get(parent.id) as { id: string };
    const child = service.create({
      title: "Protected child",
      parentPlacementId: parentPlacement.id,
    });
    service.setProtected(child.id, { expectedVersion: service.get(child.id)!.version, protected: true, contentCiphertext: "ciphertext" });

    const count = service.archiveSubtree(parent.id, true);

    expect(count).toBe(1);
    expect(service.isArchived(parent.id)).toBe(true);
    expect(service.isArchived(child.id)).toBe(false);
  });
});
