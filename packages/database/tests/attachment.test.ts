import { notebook } from "@ygdria/database";
import {
  AttachmentService,
  createNoteService,
  type AttachmentStorageAdapter,
  type NoteService,
} from "@ygdria/application";
import { applyMigrations, createDatabase } from "@ygdria/database";
import { beforeEach, describe, expect, it } from "vitest";

class MemoryStorageAdapter implements AttachmentStorageAdapter {
  public files = new Map<string, string>();

  openStored() { return undefined; }
  async storedMime(key: string) { return this.files.has(key) ? "text/plain" : undefined; }
  async copyToTemporary(key: string, destination: string) {
    const value = this.files.get(key);
    if (value === undefined) return false;
    this.files.set(destination,value);
    return true;
  }

  inspectTemporaryFile(tempFilePath: string) {
    const content = this.files.get(tempFilePath);
    if (content === undefined) throw new Error("Temporary file not found");
    return { size: content.length, contentHash: `sha256:${content}`, mimeType: "text/plain" };
  }

  moveToStorage(tempFilePath: string, storageKey: string) {
    const content = this.files.get(tempFilePath);
    if (content === undefined) throw new Error("Temporary file not found");
    this.files.delete(tempFilePath);
    this.files.set(storageKey, content);
  }

  deleteTemporaryFile(tempFilePath: string) {
    this.files.delete(tempFilePath);
  }

  deleteStorageFile(storageKey: string) {
    this.files.delete(storageKey);
  }

  listStorageKeys() {
    return [...this.files.keys()].filter((key) => key.startsWith("attachments/"));
  }
}

describe("AttachmentService", () => {
  let db: ReturnType<typeof createDatabase>;
  let adapter: MemoryStorageAdapter;
  let service: AttachmentService;
  let notes: NoteService;
  let firstNoteId: string;
  let secondNoteId: string;

  beforeEach(() => {
    db = createDatabase(":memory:");
    applyMigrations(db.sqlite);
    adapter = new MemoryStorageAdapter();
    service = new AttachmentService(notebook(db.sqlite), adapter);
    notes = createNoteService(notebook(db.sqlite));
    firstNoteId = notes.create({ title: "First" }).id;
    secondNoteId = notes.create({ title: "Second" }).id;
  });

  // REQ-026
  it("stores attachment metadata without creating a note join row", async () => {
    adapter.files.set("tmp/upload", "hello");
    const attachment = await service.addAttachment({
      noteId: firstNoteId,
      filename: "Example.TXT",
      tempFilePath: "tmp/upload",
      maxSizeBytes: 10,
    });

    expect(attachment.storageKey).toMatch(/^attachments\/[a-f0-9-]+$/);
    expect(attachment.size).toBe(5);
    expect(attachment.contentHash).toBe("sha256:hello");
    expect(adapter.files.has(attachment.storageKey)).toBe(true);
    expect(
      db.sqlite.prepare("SELECT 1 FROM attachments WHERE id=?").get(attachment.id),
    ).toBeDefined();
  });

  // REQ-027
  it("deduplicates identical uploads by content hash", async () => {
    adapter.files.set("tmp/first", "same file");
    const first = await service.addAttachment({
      noteId: firstNoteId,
      filename: "first.txt",
      tempFilePath: "tmp/first",
    });
    adapter.files.set("tmp/second", "same file");
    const second = await service.addAttachment({
      noteId: secondNoteId,
      filename: "second.txt",
      tempFilePath: "tmp/second",
    });

    expect(second.id).toBe(first.id);
    expect(adapter.files.has("tmp/second")).toBe(false);
    expect(db.sqlite.prepare("SELECT COUNT(*) count FROM attachments").get()).toEqual({ count: 1 });
  });

  // REQ-028、REQ-198、REQ-199
  it("counts and clears attachments not referenced by any note", async () => {
    adapter.files.set("tmp/used", "used");
    adapter.files.set("tmp/unused", "unused");
    const used = await service.addAttachment({
      noteId: firstNoteId,
      filename: "used.txt",
      tempFilePath: "tmp/used",
    });
    const unused = await service.addAttachment({
      noteId: secondNoteId,
      filename: "unused.txt",
      tempFilePath: "tmp/unused",
    });
    notes.update(firstNoteId, {
      content: {
        type: "doc",
        content: [{ type: "image", attrs: { src: `/api/v1/attachments/${used.id}` } }],
      },
      expectedVersion: 1,
    });

    expect(service.countUnusedAttachments()).toBe(1);
    const overview = service.attachmentOverview();
    expect(overview.unusedCount).toBe(1);
    expect(overview.attachments.find((a) => a.id === used.id)?.referencingNotes).toEqual([
      { id: firstNoteId, title: "First" },
    ]);
    const result = service.clearUnusedAttachments();
    expect(result.count).toBe(1);
    expect(result.attachmentStorageKeys).toContain(unused.storageKey);

    expect(
      db.sqlite.prepare("SELECT 1 FROM attachments WHERE id=?").get(unused.id),
    ).toBeUndefined();
    expect(service.countUnusedAttachments()).toBe(0);
    expect(adapter.files.has(unused.storageKey)).toBe(true);

    // The deletion must be recorded in the sync change log so peer devices
    // converge; otherwise other devices would keep a stale attachment row.
    const logged = db.sqlite
      .prepare(
        "SELECT 1 FROM sync_change_log WHERE entity_type='attachment' AND entity_id=? AND change_kind='deleted'",
      )
      .get(unused.id);
    expect(logged).toBeDefined();

    await service.runStorageCleanup();
    expect(adapter.files.has(unused.storageKey)).toBe(false);
    expect(adapter.files.has(used.storageKey)).toBe(true);
  });

  // REQ-027、REQ-190
  it("移除最后一处正文引用后立即停止提供附件，其他未引用附件留待全库清理", async () => {
    adapter.files.set("tmp/image", "image");
    adapter.files.set("tmp/pending", "pending");
    const image = await service.addAttachment({
      noteId: firstNoteId,
      filename: "image.txt",
      tempFilePath: "tmp/image",
    });
    const pending = await service.addAttachment({
      noteId: firstNoteId,
      filename: "pending.txt",
      tempFilePath: "tmp/pending",
    });
    const content = {
      type: "doc" as const,
      content: [{ type: "image", attrs: { src: `/api/v1/attachments/${image.id}` } }],
    };
    for (const noteId of [firstNoteId, secondNoteId]) {
      notes.update(noteId, { content, expectedVersion: 1 });
    }
    const remove = { content: { type: "doc" as const, content: [] }, expectedVersion: 2 };
    notes.update(firstNoteId, remove);
    expect(service.attachment(image.id).storageKey).toBe(image.storageKey);
    notes.update(secondNoteId, remove);
    expect(() => service.attachment(image.id)).toThrow();
    expect((await service.runStorageCleanup()).deletedKeys).toEqual([image.storageKey]);
    expect(adapter.files.has(pending.storageKey)).toBe(true);
  });

  // REQ-028、REQ-128、REQ-198
  it("永久删除和清空回收站清理全库未引用附件并返回实际存储键", async () => {
    const upload = async (name: string) => {
      adapter.files.set(name, name);
      return service.addAttachment({ noteId: firstNoteId, filename: name, tempFilePath: name });
    };
    const used = await upload("used.txt");
    const unused = await upload("unused.txt");
    notes.update(firstNoteId, {
      expectedVersion: 1,
      content: {
        type: "doc",
        content: [{ type: "image", attrs: { src: `/api/v1/attachments/${used.id}` } }],
      },
    });
    notes.remove(firstNoteId);
    notes.remove(secondNoteId);
    expect(notes.purge(secondNoteId).attachmentStorageKeys).toEqual([unused.storageKey]);
    expect(service.attachment(used.id).storageKey).toBe(used.storageKey);
    expect(notes.purgeTrash()).toEqual({ count: 1, attachmentStorageKeys: [used.storageKey] });
    expect(notes.purgeTrash()).toEqual({ count: 0, attachmentStorageKeys: [] });
    expect((await service.runStorageCleanup()).deletedKeys.sort()).toEqual(
      [used.storageKey, unused.storageKey].sort(),
    );
  });

  // REQ-027、REQ-190
  it("retains references in trash without listing deleted owners", async () => {
    adapter.files.set("tmp/trash", "trash");
    const image = await service.addAttachment({
      noteId: firstNoteId,
      filename: "trash.txt",
      tempFilePath: "tmp/trash",
    });
    notes.update(firstNoteId, {
      content: {
        type: "doc",
        content: [{ type: "image", attrs: { src: `/api/v1/attachments/${image.id}` } }],
      },
      expectedVersion: 1,
    });
    notes.remove(firstNoteId);
    expect(service.attachmentOverview()).toMatchObject({
      unusedCount: 0,
      attachments: [{ id: image.id, referencingNotes: [] }],
    });
    expect(service.clearUnusedAttachments().count).toBe(0);
  });

  // REQ-027
  it("does not treat attachment-like text or code as a reference", async () => {
    adapter.files.set("tmp/text", "text");
    adapter.files.set("tmp/code", "code");
    const text = await service.addAttachment({
      noteId: firstNoteId,
      filename: "text.txt",
      tempFilePath: "tmp/text",
    });
    const code = await service.addAttachment({
      noteId: firstNoteId,
      filename: "code.txt",
      tempFilePath: "tmp/code",
    });
    notes.update(firstNoteId, {
      content: {
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [{ type: "text", text: `Example: /api/v1/attachments/${text.id}` }],
          },
          {
            type: "codeBlock",
            content: [{ type: "text", text: `/api/v1/attachments/${code.id}` }],
          },
        ],
      },
      expectedVersion: 1,
    });

    expect(service.countUnusedAttachments()).toBe(2);
    expect(service.clearUnusedAttachments().count).toBe(2);
  });
  // REQ-026
  it("keeps an upload whose file has moved but whose metadata is not committed", async () => {
    adapter.files.set("tmp/in-flight", "pending");
    let moved!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => {
      moved = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const move = adapter.moveToStorage.bind(adapter);
    adapter.moveToStorage = async (source, key) => {
      move(source, key);
      moved();
      await gate;
    };
    const upload = service.addAttachment({
      noteId: firstNoteId,
      attachmentId: "pending",
      filename: "pending.txt",
      tempFilePath: "tmp/in-flight",
    });
    await started;
    try {
      expect((await service.cleanOrphanFiles()).deletedKeys).toEqual([]);
      expect(adapter.files.has("attachments/pending")).toBe(true);
    } finally {
      release();
    }
    expect((await upload).id).toBe("pending");
  });

  // REQ-028
  it("retries failed deletes and reactivates a completed job when a storage key is reused", async () => {
    adapter.files.set("tmp/retry", "retry");
    const attachment = await service.addAttachment({
      noteId: firstNoteId,
      attachmentId: "reused",
      filename: "retry.txt",
      tempFilePath: "tmp/retry",
    });
    service.clearUnusedAttachments();
    const remove = adapter.deleteStorageFile.bind(adapter);
    adapter.deleteStorageFile = () => {
      throw new Error("storage unavailable");
    };
    expect((await service.runStorageCleanup()).deletedKeys).toEqual([]);
    expect(
      db.sqlite
        .prepare("SELECT attempts,completed_at FROM storage_cleanup_jobs WHERE storage_key=?")
        .get(attachment.storageKey),
    ).toEqual({ attempts: 1, completed_at: null });
    adapter.deleteStorageFile = remove;
    expect((await service.runStorageCleanup()).deletedKeys).toEqual([attachment.storageKey]);
    adapter.files.set("tmp/reused", "retry");
    await service.addAttachment({
      noteId: firstNoteId,
      attachmentId: "reused",
      filename: "retry.txt",
      tempFilePath: "tmp/reused",
    });
    service.clearUnusedAttachments();
    expect((await service.runStorageCleanup()).deletedKeys).toEqual([attachment.storageKey]);
  });

  // REQ-131
  it("保留附件引用时拒绝保护，移除引用后可重新保护", async () => {
    adapter.files.set("tmp/image", "image");
    const image = await service.addAttachment({
      noteId: firstNoteId,
      filename: "image.txt",
      tempFilePath: "tmp/image",
    });
    const content = {
      type: "doc",
      content: [{ type: "image", attrs: { src: `/api/v1/attachments/${image.id}` } }],
    };
    notes.update(firstNoteId, { content, expectedVersion: 1 });
    const before = notes.get(firstNoteId)!;
    const protect = (expectedVersion: number) =>
      notes.setProtected(firstNoteId, {
        expectedVersion,
        protected: true,
        contentCiphertext: "v1.iv.tag.encryptedPayload",
      });
    expect(() => protect(before.version)).toThrow("Remove attachments");
    expect(notes.get(firstNoteId)).toEqual(before);
    expect(service.attachment(image.id).storageKey).toBe(image.storageKey);
    notes.update(firstNoteId, {
      content: { type: "doc", content: [] },
      expectedVersion: before.version,
    });
    protect(notes.get(firstNoteId)!.version);
    expect(notes.get(firstNoteId)?.isProtected).toBe(true);
  });
});
