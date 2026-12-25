import type { MaintenanceRunner } from "@ygdria/application";
import { SYNC_PEER_MAX_INACTIVE_MS } from "@ygdria/contracts";
import type { maintenanceStore, RetentionPolicy } from "@ygdria/database";
import type { FastifyInstance } from "fastify";
import { securityLog } from "../../security/rate-limit.js";
import { httpError } from "../errors.js";

export interface MaintenanceRouteDeps {
  maintenance: MaintenanceRunner<unknown>;
  store: ReturnType<typeof maintenanceStore>;
  attachmentRoot: string;
}

export function registerMaintenanceRoutes(app: FastifyInstance, deps: MaintenanceRouteDeps) {
  const { maintenance, store } = deps;

  app.get("/api/v1/maintenance/retention", async () => store.policy());
  app.put("/api/v1/maintenance/retention", async (req) => {
    try {
      const policy = req.body as RetentionPolicy;
      if (Object.keys(policy).some((key) => key !== "revisionLimit" && key !== "trashRetentionMs"))
        throw httpError(400, "Invalid retention policy");
      store.setPolicy(policy);
    } catch (error) {
      if (error instanceof RangeError || error instanceof TypeError)
        throw httpError(400, "Invalid retention policy");
      throw error;
    }
    return store.policy();
  });

  app.post("/api/v1/maintenance/database", async (req) => {
    const rebuildFts = String((req.query as { rebuildFts?: string }).rebuildFts ?? "") === "true";
    const result = maintenance.start(rebuildFts);
    securityLog(app, "maintenance_task_started", {
      taskId: result.id,
      rebuildFts,
      deviceId: req.device?.id,
    });
    return result;
  });

  app.post("/api/v1/maintenance/search-index", async (req) => {
    const result = maintenance.startSearchIndexRebuild();
    securityLog(app, "search_index_rebuild_started", {
      taskId: result.id,
      deviceId: req.device?.id,
    });
    return result;
  });

  app.post("/api/v1/maintenance/health-check", async () =>
    maintenance.startHealthCheck(deps.attachmentRoot),
  );

  app.get("/api/v1/maintenance/status", async (_req, reply) => {
    reply.header("Cache-Control", "no-store");
    const status = maintenance.getStatus();
    if (!status) return { task: null };
    return { task: status };
  });

  /**
   * Read-only capacity report for the replication metadata and the durable
   * attachment cleanup queue. Answers "why is the database this size, and what
   * is holding retention open" without mutating anything.
   */
  app.get("/api/v1/maintenance/sync-status", async () => {
    const stats = store.stats();
    const inactiveCutoff = stats.capturedAt - SYNC_PEER_MAX_INACTIVE_MS;
    const activePeers = store.peers().map((peer) => ({
      ...peer,
      expired: peer.lastActiveAt < inactiveCutoff,
      rebaselineRequired: false,
    }));
    // Gated peers have no cursor row (it was dropped on expiry) but their gate
    // state is real and must be visible so operators know they exist.
    const gatedPeers = store.gated().map((peer) => ({
      peerId: peer.peerId,
      lastAdvanceId: 0,
      advancedAt: null,
      lastActiveAt: peer.since,
      expired: true,
      rebaselineRequired: true,
    }));
    return {
      stats,
      lastRun: maintenance.getLastSyncStats(),
      peers: [...activePeers, ...gatedPeers],
    };
  });
}
