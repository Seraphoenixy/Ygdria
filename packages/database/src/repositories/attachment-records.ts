import type { AttachmentRecords } from "@ygdria/application/ports";
import type { SqliteDatabase } from "../connection.js";

export function attachmentRecords(sqlite: SqliteDatabase): AttachmentRecords {
  return {
    attachment: (id) =>
      sqlite
        .prepare(
          "SELECT id,filename,mime_type mimeType,size,storage_key storageKey FROM attachments WHERE id=?",
        )
        .get(id) as
        | { id: string; filename: string; mimeType: string; size: number; storageKey: string }
        | undefined,
    uploadTarget: (noteId, includeTrashed) =>
      sqlite
        .prepare(
          "SELECT is_protected isProtected FROM notes WHERE id=? AND (? OR deleted_at IS NULL)",
        )
        .get(noteId, includeTrashed) as { isProtected: number } | undefined,
    digestById: (attachmentId) =>
      sqlite
        .prepare("SELECT content_hash contentHash,size FROM attachments WHERE id=?")
        .get(attachmentId) as { contentHash: string; size: number } | undefined,
    findDuplicate: (hash, size, attachmentId, matchId) =>
      sqlite
        .prepare(
          `SELECT id,filename,mime_type mimeType,size,storage_key storageKey,content_hash contentHash,created_at createdAt
         FROM attachments WHERE content_hash=? AND size=? AND (? IS NULL OR id=?) LIMIT 1`,
        )
        .get(hash, size, attachmentId, matchId) as
        | {
            id: string;
            filename: string;
            mimeType: string;
            size: number;
            storageKey: string;
            contentHash: string;
            createdAt: number;
          }
        | undefined,
    insertAttachment: ({ attachmentId, filename, mimeType, size, storageKey, contentHash, t }) =>
      sqlite
        .prepare(
          "INSERT INTO attachments (id,filename,mime_type,size,storage_key,content_hash,created_at) VALUES (?,?,?,?,?,?,?)",
        )
        .run(attachmentId, filename, mimeType, size, storageKey, contentHash, t),
    allAttachmentIds: () => sqlite.prepare("SELECT id FROM attachments").all() as { id: string }[],
    overview: () =>
      sqlite
        .prepare(
          "SELECT id,filename,mime_type mimeType,size,content_hash contentHash,created_at createdAt FROM attachments ORDER BY created_at DESC",
        )
        .all() as Array<{
        id: string;
        filename: string;
        mimeType: string;
        size: number;
        contentHash: string;
        createdAt: number;
      }>,
    storageKeys: () =>
      sqlite.prepare("SELECT storage_key storageKey FROM attachments").all() as {
        storageKey: string;
      }[],
    pendingJobs: () =>
      sqlite
        .prepare(
          "SELECT id,storage_key storageKey FROM storage_cleanup_jobs WHERE completed_at IS NULL ORDER BY attempts,created_at LIMIT 200",
        )
        .all() as { id: string; storageKey: string }[],
    keyInUse: (storageKey) =>
      Boolean(sqlite.prepare("SELECT 1 FROM attachments WHERE storage_key=?").get(storageKey)),
    finishReused: (now, id) =>
      sqlite
        .prepare("UPDATE storage_cleanup_jobs SET completed_at=?,last_error=NULL WHERE id=?")
        .run(now, id),
    finishCleanup: (now, id) =>
      sqlite
        .prepare("UPDATE storage_cleanup_jobs SET completed_at=?,last_error=NULL WHERE id=?")
        .run(now, id),
    failCleanup: (error, id) =>
      sqlite
        .prepare("UPDATE storage_cleanup_jobs SET attempts=attempts+1,last_error=? WHERE id=?")
        .run(error, id),
  };
}
