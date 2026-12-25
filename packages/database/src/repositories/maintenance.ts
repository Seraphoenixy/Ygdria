import { type SqliteDatabase } from "../connection.js";
import {
  readRetentionPolicy,
  runDailyCleanup,
  writeRetentionPolicy,
  type RetentionPolicy,
} from "../retention-policy.js";
import { listPeerCursors, listRebaselineRequiredPeers } from "../sync-change-log.js";
import { collectSyncMaintenanceStats, runSyncDataMaintenance } from "../sync-maintenance.js";

export function maintenanceStore(sqlite: SqliteDatabase) {
  return {
    daily: (now: number, cleanup: () => void) => runDailyCleanup(sqlite, now, cleanup),
    finish: () => {
      runSyncDataMaintenance(sqlite);
      sqlite.pragma("wal_checkpoint(PASSIVE)");
    },
    policy: () => readRetentionPolicy(sqlite),
    setPolicy: (policy: RetentionPolicy) => writeRetentionPolicy(sqlite, policy),
    stats: () => collectSyncMaintenanceStats(sqlite),
    peers: () => listPeerCursors(sqlite),
    gated: () => listRebaselineRequiredPeers(sqlite),
  };
}
