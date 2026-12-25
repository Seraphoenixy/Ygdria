import type { AttachmentRecords } from "../ports/records.js";
import { NotFoundError } from "@ygdria/domain";
import { randomUUID } from "node:crypto";
import type { Notebook } from "../ports/index.js";
const now = () => Date.now();
const id = () => randomUUID();

import type { AttachmentStorageAdapter } from "../ports/index.js";
type AttachmentStore = AttachmentRecords &
  Pick<
    Notebook,
    | "attachmentByHash"
    | "clearUnreferencedAttachments"
    | "enqueueStorageCleanup"
    | "recordChange"
    | "referencedAttachmentIds"
    | "run"
    | "setAttachmentMime"
  >;

export type { AttachmentStorageAdapter } from "../ports/index.js";

export interface AddAttachmentInput {
  noteId: string;
  attachmentId?: string;
  filename: string;
  tempFilePath: string;
  maxSizeBytes?: number;
  expectedContentHash?: string;
  allowedMimeTypes?: readonly string[];
  /** False when materializing an attachment that was pulled from a sync peer. */
  recordSyncChange?: boolean;
  /** Allow attaching to a soft-deleted note during sync materialization. */
  allowTrashed?: boolean;
}

export class AttachmentService {
  private syncedWrites = new Map<string, Promise<unknown>>();
  private pendingStorageKeys = new Set<string>();
  private cleanupInFlight = new Map<string, Promise<void>>();
  private cleanupRun: Promise<{ deletedKeys: string[] }> | undefined;
  constructor(
    private repo: AttachmentStore,
    private adapter: AttachmentStorageAdapter,
  ) {}
  byHash(hash: string, id?: string) {
    return (
      (id ? this.repo.attachmentByHash(hash, id) : undefined) ?? this.repo.attachmentByHash(hash)
    );
  }
  matchesHash(hash: string, id: string) {
    return !!this.repo.attachmentByHash(hash, id);
  }
  openStored(key: string) {
    const file = this.adapter.openStored(key);
    if (!file) throw new NotFoundError("Attachment file not found");
    return file;
  }

  async reuseAttachment(
    input: AddAttachmentInput & { expectedContentHash: string },
    copy: boolean,
  ) {
    this.assertUploadAllowed(input.noteId, { allowTrashed: input.allowTrashed });
    const existing = this.byHash(input.expectedContentHash, input.attachmentId);
    if (existing && (!input.attachmentId || existing.id === input.attachmentId)) {
      const mime = await this.adapter.storedMime(existing.storageKey);
      if (!mime) throw new NotFoundError("Attachment file not found");
      if (mime !== existing.mimeType) this.repo.setAttachmentMime(existing.id, mime);
      return { ...existing, mimeType: mime, createdAt: new Date(existing.createdAt).toISOString() };
    }
    if (!copy) return;
    if (!existing) throw new NotFoundError("Attachment not found by hash");
    try {
      if (!(await this.adapter.copyToTemporary(existing.storageKey, input.tempFilePath)))
        throw new NotFoundError("Attachment file not found by hash");
      return await this.addAttachment(input);
    } finally {
      await this.adapter.deleteTemporaryFile(input.tempFilePath);
    }
  }
  attachment(id: string) {
    const attachment = this.repo.attachment(id);
    if (!attachment) throw new NotFoundError("Attachment not found");
    return attachment;
  }

  /** Protected documents are opaque to the server, so they cannot participate
   * in content-derived attachment lifetime management. */
  assertUploadAllowed(noteId: string, options?: { allowTrashed?: boolean }) {
    const note = this.repo.uploadTarget(noteId, Number(!!options?.allowTrashed));
    if (!note) throw new NotFoundError("Note not found");
    if (note.isProtected) throw new Error("Protected notes cannot contain attachments");
  }

  /**
   * 遵循协议原子的插入附件：
   * 1. 从临时文件读取并校验大小、MIME、哈希；
   * 2. 重命名/移动到正式 storage key；
   * 3. 在 SQLite 事务中插入附件记录；
   * 4. 若数据库事务失败，删除正式文件。
   */
  async addAttachment(input: AddAttachmentInput) {
    const attachmentId = input.attachmentId;
    if (!attachmentId) return this.storeAttachment(input);
    const previous = this.syncedWrites.get(attachmentId);
    const write = Promise.resolve(previous)
      .catch(() => {})
      .then(() => this.storeAttachment(input));
    this.syncedWrites.set(attachmentId, write);
    try {
      return await write;
    } finally {
      if (this.syncedWrites.get(attachmentId) === write) this.syncedWrites.delete(attachmentId);
    }
  }

  private async storeAttachment(input: AddAttachmentInput) {
    if (!input.filename || !input.tempFilePath) throw new Error("Invalid attachment input");

    const file = await this.adapter.inspectTemporaryFile(input.tempFilePath);
    if (!Number.isSafeInteger(file.size) || file.size < 0 || !file.contentHash || !file.mimeType) {
      throw new Error("Invalid attachment file metadata");
    }
    if (input.expectedContentHash !== undefined && file.contentHash !== input.expectedContentHash) {
      throw new Error("Attachment content hash mismatch");
    }
    if (input.maxSizeBytes !== undefined && file.size > input.maxSizeBytes) {
      throw new Error(`Attachment size ${file.size} exceeds maximum ${input.maxSizeBytes}`);
    }
    if (input.allowedMimeTypes && !input.allowedMimeTypes.includes(file.mimeType)) {
      throw new Error(`Attachment MIME type ${file.mimeType} is not allowed`);
    }

    this.assertUploadAllowed(input.noteId, { allowTrashed: input.allowTrashed });

    if (input.attachmentId) {
      const idCollision = this.repo.digestById(input.attachmentId);
      if (
        idCollision &&
        (idCollision.contentHash !== file.contentHash || idCollision.size !== file.size)
      )
        throw new Error("Attachment id already belongs to different content");
    }

    // Identical content is stored once and linked to every referencing note.
    // The hash is calculated from the upload before the temporary file moves.
    const existing = this.repo.findDuplicate(
      file.contentHash,
      file.size,
      input.attachmentId ?? null,
      input.attachmentId ?? null,
    );
    if (existing) {
      await this.adapter.deleteTemporaryFile(input.tempFilePath);
      return { ...existing, createdAt: new Date(existing.createdAt).toISOString() };
    }

    const attachmentId = input.attachmentId ?? id();
    const storageKey = `attachments/${attachmentId}`;

    // Step 1 & 2: 移动临时文件到正式 storage key
    this.pendingStorageKeys.add(storageKey);
    try {
      await this.cleanupInFlight.get(storageKey)?.catch(() => {});
      await this.adapter.moveToStorage(input.tempFilePath, storageKey);
    } catch (error) {
      this.pendingStorageKeys.delete(storageKey);
      throw error;
    }

    const t = now();
    try {
      // Step 3: 在 SQLite 事务中插入附件和关联记录
      this.repo.run(() => {
        this.repo.insertAttachment({
          attachmentId,
          filename: input.filename,
          mimeType: file.mimeType,
          size: file.size,
          storageKey,
          contentHash: file.contentHash,
          t,
        });

        if (input.recordSyncChange !== false) {
          this.repo.recordChange("attachment", attachmentId, "created");
        }
      });
    } catch (err) {
      // Step 4: 若数据库事务失败，删除正式文件
      try {
        await this.adapter.deleteStorageFile(storageKey);
      } catch {
        this.repo.enqueueStorageCleanup(storageKey, "upload-rollback");
      }
      throw err;
    } finally {
      this.pendingStorageKeys.delete(storageKey);
    }

    return {
      id: attachmentId,
      filename: input.filename,
      mimeType: file.mimeType,
      size: file.size,
      storageKey,
      contentHash: file.contentHash,
      createdAt: new Date(t).toISOString(),
    };
  }

  /**
   * Returns the number of attachments that are not referenced by any note.
   */
  countUnusedAttachments(): number {
    const attachments = this.repo.allAttachmentIds();
    if (!attachments.length) return 0;
    const referenced = this.repo.referencedAttachmentIds();
    return attachments.filter((attachment) => !referenced.has(attachment.id)).length;
  }

  attachmentOverview() {
    const rows = this.repo.overview();
    if (!rows.length) return { attachments: [], unusedCount: 0 };
    const owners = new Map<string, Array<{ id: string; title: string }>>();
    const referenced = this.repo.referencedAttachmentIds((id, noteId, title) => {
      const list = owners.get(id) ?? [];
      list.push({ id: noteId, title });
      owners.set(id, list);
    });
    let unusedCount = 0;
    const attachments = rows.map((row) => {
      if (!referenced.has(row.id)) unusedCount++;
      return {
        ...row,
        createdAt: new Date(row.createdAt).toISOString(),
        referencingNotes: owners.get(row.id) ?? [],
      };
    });
    return { attachments, unusedCount };
  }

  /**
   * Deletes all attachments that are not referenced by any note and queues
   * their storage keys for cleanup. Returns the number of removed attachments.
   */
  clearUnusedAttachments(): { count: number; attachmentStorageKeys: string[] } {
    const attachmentStorageKeys = this.repo.clearUnreferencedAttachments("unused-attachment");
    return { count: attachmentStorageKeys.length, attachmentStorageKeys };
  }

  /**
   * Registers scanned orphan files, then attempts all durable cleanup jobs.
   */
  async cleanOrphanFiles(minAgeMs = 0): Promise<{ deletedKeys: string[] }> {
    const physicalKeys = await this.adapter.listStorageKeys();
    const rows = this.repo.storageKeys();
    const dbKeys = new Set(rows.map((r) => r.storageKey));

    for (const key of physicalKeys) {
      if (!key.startsWith("attachments/") || dbKeys.has(key) || this.pendingStorageKeys.has(key))
        continue;
      if (minAgeMs > 0) {
        const modifiedAt = await this.adapter.storageModifiedAt?.(key);
        if (modifiedAt === undefined || Date.now() - modifiedAt < minAgeMs) continue;
      }
      this.repo.enqueueStorageCleanup(key, "orphan-scan");
    }
    return this.runStorageCleanup();
  }

  runStorageCleanup(): Promise<{ deletedKeys: string[] }> {
    if (!this.cleanupRun)
      this.cleanupRun = this.drainStorageCleanup().finally(() => {
        this.cleanupRun = undefined;
      });
    return this.cleanupRun;
  }

  private async drainStorageCleanup(): Promise<{ deletedKeys: string[] }> {
    const jobs = this.repo.pendingJobs();
    const deletedKeys: string[] = [];
    for (const job of jobs) {
      if (this.pendingStorageKeys.has(job.storageKey)) continue;
      const exists = this.repo.keyInUse(job.storageKey);
      if (exists) {
        this.repo.finishReused(now(), job.id);
        continue;
      }
      try {
        const cleanup = Promise.resolve(this.adapter.deleteStorageFile(job.storageKey));
        this.cleanupInFlight.set(job.storageKey, cleanup);
        await cleanup;
        this.repo.finishCleanup(now(), job.id);
        deletedKeys.push(job.storageKey);
      } catch (error) {
        this.repo.failCleanup(error instanceof Error ? error.message : String(error), job.id);
      } finally {
        this.cleanupInFlight.delete(job.storageKey);
      }
    }
    return { deletedKeys };
  }
}
