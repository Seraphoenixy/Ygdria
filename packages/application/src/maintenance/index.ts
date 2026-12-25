import { randomUUID } from "node:crypto";
import type { AttachmentService } from "../attachments/index.js";
import type { NoteService } from "../index.js";

type MaintenanceBackend<T> = {
  health(root: string): Promise<unknown>;
  execute(
    kind: "maintenance" | "fts-rebuild",
    rebuild: boolean,
  ): { result: Record<string, unknown>; syncStats?: T };
};

const MAINTENANCE_COOLDOWN_MS = 15 * 60 * 1000;

export type MaintenanceTaskStatus = "queued" | "running" | "succeeded" | "failed";

type MaintenanceTaskKind = "maintenance" | "fts-rebuild" | "health-check";
export type MaintenanceTask = {
  kind: MaintenanceTaskKind;
  id: string;
  status: MaintenanceTaskStatus;
  startedAt: number | null;
  completedAt: number | null;
  errorSummary: string | null;
  result: Record<string, unknown> | null;
};

export class MaintenanceRunner<T> {
  private currentTask: MaintenanceTask | null = null;
  private lastFullMaintenanceCompletedAt: number | null = null;

  private lastSyncStats: T | null = null;
  private pending?: Promise<void>;
  constructor(private readonly backend: MaintenanceBackend<T>) {}
  getStatus() {
    return this.currentTask;
  }
  getLastSyncStats() {
    return this.lastSyncStats;
  }
  waitForIdle() {
    return this.pending;
  }
  start(rebuildFts = false) {
    return this.startTask("maintenance", rebuildFts);
  }
  startSearchIndexRebuild() {
    return this.startTask("fts-rebuild", true);
  }
  startHealthCheck(root: string) {
    return this.startTask("health-check", false, root);
  }
  private queueTask(kind: MaintenanceTaskKind): MaintenanceTask {
    if (
      this.currentTask &&
      (this.currentTask.status === "queued" || this.currentTask.status === "running")
    ) {
      throw Object.assign(new Error("A maintenance task is already queued or running"), {
        statusCode: 409,
      });
    }
    if (
      kind === "maintenance" &&
      this.lastFullMaintenanceCompletedAt &&
      Date.now() - this.lastFullMaintenanceCompletedAt < MAINTENANCE_COOLDOWN_MS
    ) {
      throw Object.assign(new Error("Database maintenance was run recently; try again later"), {
        statusCode: 429,
      });
    }

    const id = randomUUID();
    const task: MaintenanceTask = {
      id,
      kind,
      status: "queued",
      startedAt: null,
      completedAt: null,
      errorSummary: null,
      result: null,
    };
    this.currentTask = task;
    return task;
  }

  private startTask(kind: MaintenanceTaskKind, rebuild: boolean, root = "") {
    const task = this.queueTask(kind);
    this.pending = new Promise<void>((resolve) => setImmediate(resolve)).then(async () => {
      task.status = "running";
      task.startedAt = Date.now();
      try {
        if (kind === "health-check") task.result = { health: await this.backend.health(root) };
        else {
          const { result, syncStats } = this.backend.execute(kind, rebuild);
          task.result = result;
          if (syncStats) this.lastSyncStats = syncStats;
        }
        task.status = "succeeded";
      } catch (error) {
        task.status = "failed";
        task.errorSummary =
          kind === "health-check"
            ? "Data health check failed"
            : error instanceof Error
              ? `${error.name}: ${error.message}`
              : String(error);
      } finally {
        task.completedAt = Date.now();
        if (kind === "maintenance" && task.status === "succeeded")
          this.lastFullMaintenanceCompletedAt = task.completedAt;
      }
    });
    return { id: task.id };
  }
}

export function retentionTask(
  store: {
    policy(): { trashRetentionMs: number; revisionLimit: number };
    daily(time: number, cleanup: () => void): void;
    finish(): void;
  },
  notes: Pick<NoteService, "purgeTrash" | "clearExcessRevisions">,
  attachments: Pick<
    AttachmentService,
    "clearUnusedAttachments" | "runStorageCleanup" | "cleanOrphanFiles"
  >,
) {
  let lastOrphanScan = 0;
  return async function maintain(now = Date.now()) {
    const policy = store.policy();
    store.daily(now, () => {
      if (policy.trashRetentionMs > 0) notes.purgeTrash(now - policy.trashRetentionMs);
      else attachments.clearUnusedAttachments();
    });
    notes.clearExcessRevisions(policy.revisionLimit);
    await attachments.runStorageCleanup();
    if (now - lastOrphanScan >= 86_400_000) {
      await attachments.cleanOrphanFiles(86_400_000);
      lastOrphanScan = now;
    }
    store.finish();
  };
}
