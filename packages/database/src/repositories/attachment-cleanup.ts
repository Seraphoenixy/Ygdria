import { randomUUID } from "node:crypto";
import { type SqliteDatabase } from "../connection.js";
import { referencedAttachmentIds } from "../projections/note-links.js";
import { recordChange } from "../sync-change-log.js";

/** 同一存储键再次使用后，重新启用已经完成的清理任务。 */
export function enqueueStorageCleanup(
  sqlite: SqliteDatabase,
  storageKey: string,
  reason: string,
  timestamp = Date.now(),
) {
  sqlite
    .prepare(
      `INSERT INTO storage_cleanup_jobs (id,storage_key,reason,attempts,created_at) VALUES (?,?,?,0,?)
       ON CONFLICT(storage_key) DO UPDATE SET completed_at=NULL,attempts=0,last_error=NULL,
         created_at=excluded.created_at,reason=excluded.reason
       WHERE storage_cleanup_jobs.completed_at IS NOT NULL`,
    )
    .run(randomUUID(), storageKey, reason, timestamp);
}

/** 在清理事务内复核全库引用，保留回收站笔记仍在使用的附件。 */
export function clearUnreferencedAttachments(sqlite: SqliteDatabase, reason: string): string[] {
  return sqlite.transaction(() => {
    const rows = sqlite
      .prepare("SELECT id,storage_key storageKey FROM attachments")
      .all() as Array<{ id: string; storageKey: string }>;
    const keys: string[] = [];
    if (!rows.length) return keys;
    const referenced = referencedAttachmentIds(sqlite);
    const remove = sqlite.prepare("DELETE FROM attachments WHERE id=?");
    for (const row of rows) {
      if (referenced.has(row.id)) continue;
      remove.run(row.id);
      enqueueStorageCleanup(sqlite, row.storageKey, reason);
      recordChange(sqlite, "attachment", row.id, "deleted");
      keys.push(row.storageKey);
    }
    return keys;
  })();
}
