import type { SqliteDatabase } from "./connection.js";
import { notebook } from "./repositories/notebook.js";
import {
  fullSnapshotChanges,
  rebuildSyncBaseline,
  resolveChangeEntities,
} from "./repositories/sync-reads.js";
import { syncWrites } from "./repositories/sync-writes.js";
import {
  advanceCursor,
  canCompletePeerRebaseline,
  canResumeChangeLog,
  clearPeerRebaseline,
  getCoalescedChangesSince,
  getCursor,
  getMaxChangeId,
  hasChangesAfter,
  hasCompleteSyncHistory,
  hasLegacySyncPosition,
  isLocalSyncCursor,
  isPeerRebaselineRequired,
  markPeerSnapshotCompleted,
  pruneChangeLog,
  touchPeerActivity,
} from "./sync-change-log.js";
export { fullSnapshotChanges, resolveChangeEntities };

export function syncWriter(sqlite: SqliteDatabase) {
  return { ...notebook(sqlite), ...syncWrites(sqlite) };
}

type Body = {
  contentData: Buffer;
  contentCodec: string;
  contentSize: number;
  contentHash: string;
  plainText: string;
};
export function syncReader(sqlite: SqliteDatabase) {
  const generation = () =>
    sqlite.prepare("SELECT generation FROM sync_metadata_state WHERE id=1").pluck().get() as number;
  const resolve = (changes: Parameters<typeof resolveChangeEntities>[2], includeBody: boolean) =>
    resolveChangeEntities(sqlite, "", changes, includeBody);
  return {
    resolve,
    capture: () =>
      sqlite.transaction(() => ({
        changes: resolve(fullSnapshotChanges(sqlite), true),
        maxChangeId: getMaxChangeId(sqlite),
        generation: generation(),
      }))(),
    fullSnapshotChanges: () => fullSnapshotChanges(sqlite),
    rebuildSyncBaseline: () => rebuildSyncBaseline(sqlite),
    gate: (peer: string) =>
      sqlite
        .prepare("SELECT reason FROM sync_rebaseline_required WHERE peer_id=?")
        .pluck()
        .get(peer),
    oldest: () => sqlite.prepare("SELECT MIN(id) FROM sync_change_log").pluck().get(),
    receiptKey: () =>
      sqlite
        .prepare("SELECT receipt_key FROM sync_metadata_state WHERE id=1")
        .pluck()
        .get() as Buffer,
    compacted: () =>
      Boolean(
        sqlite
          .prepare("SELECT tombstones_pruned FROM sync_metadata_state WHERE id=1")
          .pluck()
          .get(),
      ),
    count: (from: number, to: number) =>
      sqlite
        .prepare("SELECT COUNT(*) FROM sync_change_log WHERE id>? AND id<=?")
        .pluck()
        .get(from, to) as number,
    requireSnapshot: (peer: string) =>
      sqlite
        .prepare(
          "INSERT OR IGNORE INTO sync_rebaseline_required(peer_id,reason,created_at) VALUES(?,'unknown-peer',?)",
        )
        .run(peer, Date.now()),
    generation: () =>
      sqlite
        .prepare("SELECT generation FROM sync_metadata_state WHERE id=1")
        .pluck()
        .get() as number,
    body: (id: string) =>
      sqlite
        .prepare(
          "SELECT content_data contentData,content_codec contentCodec,content_size contentSize,content_hash contentHash,plain_text plainText FROM notes WHERE id=?",
        )
        .get(id) as Body | undefined,
    bodies: (ids: string[]) =>
      sqlite
        .prepare(
          `SELECT id,content_data contentData,content_codec contentCodec,content_size contentSize,content_hash contentHash,plain_text plainText FROM notes WHERE id IN (${ids.map(() => "?").join(",")})`,
        )
        .all(...ids) as Array<Body & { id: string }>,
    confirm: (key: string, cursor: number) =>
      sqlite.transaction(() => {
        const result = advanceCursor(sqlite, key, cursor);
        clearPeerRebaseline(sqlite, key);
        pruneChangeLog(sqlite);
        return result;
      })(),
    getCoalescedChangesSince: getCoalescedChangesSince.bind(null, sqlite),
    hasChangesAfter: hasChangesAfter.bind(null, sqlite),
    getMaxChangeId: getMaxChangeId.bind(null, sqlite),
    canResumeChangeLog: canResumeChangeLog.bind(null, sqlite),
    hasCompleteSyncHistory: hasCompleteSyncHistory.bind(null, sqlite),
    hasLegacySyncPosition: hasLegacySyncPosition.bind(null, sqlite),
    isLocalSyncCursor,
    getCursor: getCursor.bind(null, sqlite),
    touchPeerActivity: touchPeerActivity.bind(null, sqlite),
    isPeerRebaselineRequired: isPeerRebaselineRequired.bind(null, sqlite),
    markPeerSnapshotCompleted: markPeerSnapshotCompleted.bind(null, sqlite),
    canCompletePeerRebaseline: canCompletePeerRebaseline.bind(null, sqlite),
  };
}
export type SyncRead = ReturnType<typeof syncReader>;
