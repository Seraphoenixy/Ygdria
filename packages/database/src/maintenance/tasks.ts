import {
  PLACEMENT_DELETION_MAX_RECORDS,
  PLACEMENT_DELETION_RETENTION_MS,
  SYSTEM_ROOT_NOTE_ID,
  SYSTEM_TRASH_NOTE_ID,
  SYSTEM_TRASH_PLACEMENT_ID,
} from "@ygdria/contracts";
import { randomUUID } from "node:crypto";
import type { SqliteDatabase } from "../connection.js";
import { createDatabase } from "../connection.js";
import { inspectDataHealth } from "../doctor.js";
import { rebuildSearchIndex } from "../projections/search-index.js";
import {
  type SyncMaintenanceStats,
  collectSyncMaintenanceStats,
  runSyncDataMaintenance,
} from "../sync-maintenance.js";

export function databaseTasks(path: string, main: SqliteDatabase) {
  return {
    health: (root: string) => inspectDataHealth(path === ":memory:" ? main : path, root),
    execute(kind: "maintenance" | "fts-rebuild", rebuild: boolean) {
      const sqlite = path === ":memory:" ? main : createDatabase(path).sqlite;
      try {
        if (kind === "fts-rebuild") {
          rebuildSearchIndex(sqlite);
          return { result: { ftsRebuilt: true } };
        }
        return compact(sqlite, rebuild);
      } finally {
        if (sqlite !== main) sqlite.close();
      }
    },
  };
}

function compact(sqlite: SqliteDatabase, rebuildFts: boolean) {
  // Step 1: Prune expired placement deletion records on this connection.
  // Do not call NoteService here: it owns the server's main connection.
  const removedUndoSnapshots = prunePlacementDeletions(sqlite);

  // Step 1b: Bound the replication metadata. This expires silent peers,
  // prunes acknowledged history, clears compatibility tombstones
  // immediately, and retires completed attachment cleanup jobs past their
  // audit window. Deletion events remain until history compaction or the
  // peer re-baselines through protocol 2.
  const syncMaintenance = runSyncDataMaintenance(sqlite);
  const syncStats = collectSyncMaintenanceStats(sqlite);
  if (syncMaintenance.expiredPeers.length > 0) {
    console.warn(
      "[maintenance] expired inactive sync peers; they will re-baseline from the snapshot endpoint:",
      syncMaintenance.expiredPeers.join(", "),
    );
  }
  reportSyncCapacity(syncStats);

  // Step 2: Repair ghost records — notes with deleted_at set but no
  // placement in the trash. Add a trash placement so they become visible
  // and can be restored or purged.
  const ghostNoteIds = (
    sqlite
      .prepare(
        `SELECT n.id FROM notes n
           WHERE n.deleted_at IS NOT NULL
             AND n.id NOT IN (?,?)
             AND NOT EXISTS (SELECT 1 FROM placements p WHERE p.note_id=n.id AND p.parent_placement_id=?)`,
      )
      .all(SYSTEM_ROOT_NOTE_ID, SYSTEM_TRASH_NOTE_ID, SYSTEM_TRASH_PLACEMENT_ID) as Array<{
      id: string;
    }>
  ).map((row) => row.id);
  for (const noteId of ghostNoteIds) {
    const position = (
      sqlite
        .prepare(
          "SELECT COALESCE(MAX(position),-1)+1 p FROM placements WHERE parent_placement_id=?",
        )
        .get(SYSTEM_TRASH_PLACEMENT_ID) as { p: number }
    ).p;
    sqlite
      .prepare(
        "INSERT OR IGNORE INTO placements (id,note_id,parent_placement_id,position,created_at,updated_at) VALUES (?,?,?,?,?,?)",
      )
      .run(randomUUID(), noteId, SYSTEM_TRASH_PLACEMENT_ID, position, Date.now(), Date.now());
  }
  const repairedGhostCount = ghostNoteIds.length;

  // Step 3: Checkpoint the WAL.
  try {
    sqlite.pragma("wal_checkpoint(TRUNCATE)");
  } catch {
    /* not all modes support WAL */
  }

  // Step 4: Record page counts before VACUUM.
  const beforeBytes =
    Number(sqlite.pragma("page_count", { simple: true })) *
    Number(sqlite.pragma("page_size", { simple: true }));

  // Step 5: VACUUM.
  sqlite.exec("VACUUM");

  // Step 6: Checkpoint after VACUUM.
  try {
    sqlite.pragma("wal_checkpoint(TRUNCATE)");
  } catch {
    /* not all modes support WAL */
  }

  const afterBytes =
    Number(sqlite.pragma("page_count", { simple: true })) *
    Number(sqlite.pragma("page_size", { simple: true }));

  const result: Record<string, unknown> = {
    removedUndoSnapshots,
    repairedGhostCount,
    beforeBytes,
    afterBytes,
    savedBytes: beforeBytes - afterBytes,
    expiredSyncPeers: syncMaintenance.expiredPeers.length,
    removedChangeLogRows: syncMaintenance.removedChangeLogRows,
    removedTombstones: syncMaintenance.removedTombstones,
    removedStorageCleanupJobs: syncMaintenance.removedStorageCleanupJobs,
    syncWarnings: syncStats.warnings,
  };

  // Step 7: Optional FTS rebuild.
  if (rebuildFts) {
    rebuildSearchIndex(sqlite);
    result.ftsRebuilt = true;
  }

  return { result, syncStats };
}

/**
 * Surface capacity pressure instead of resolving it destructively. A large
 * change log usually means a peer is far behind, and those rows are exactly the
 * ones that must survive for it to catch up, so the only correct action is to
 * make the situation visible.
 */
function reportSyncCapacity(stats: SyncMaintenanceStats) {
  if (stats.warnings.length === 0) return;
  console.warn("[maintenance] sync data capacity warnings", {
    warnings: stats.warnings,
    changeLogRows: stats.changeLog.rows,
    unacknowledgedChangeLogRows: stats.changeLog.rows - stats.changeLog.prunableRows,
    tombstoneRows: stats.tombstones.rows,
    peers: stats.peers,
    storageCleanupJobs: stats.storageCleanupJobs,
    databaseBytes: stats.database.bytes,
  });
}

function prunePlacementDeletions(sqlite: SqliteDatabase) {
  const cutoff = Date.now() - PLACEMENT_DELETION_RETENTION_MS;
  return sqlite
    .prepare(
      `DELETE FROM placement_deletions
       WHERE created_at < ?
          OR id IN (
            SELECT id FROM placement_deletions
            ORDER BY created_at DESC
            LIMIT -1 OFFSET ?
          )`,
    )
    .run(cutoff, PLACEMENT_DELETION_MAX_RECORDS).changes;
}
