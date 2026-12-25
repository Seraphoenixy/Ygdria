import { protection } from "@ygdria/application";
import { accessStore, maintenanceStore, notebook, RelationService } from "@ygdria/database";
import Fastify from "fastify";

// Module augmentation: declare the `device` property on FastifyRequest so
// all route handlers get type-safe access without `as any` casts. This must
// be in the same file that's imported by consumers (including the desktop app).
declare module "fastify" {
  interface FastifyRequest {
    device?: {
      id: string;
      label: string;
      createdAt: number;
      lastActiveAt: number | null;
    };
  }
}

import cors from "@fastify/cors";
import {
  AttachmentService,
  createNoteService,
  Devices,
  MaintenanceRunner,
  retentionTask,
} from "@ygdria/application";
import { applyMigrations, createDatabase, databaseTasks } from "@ygdria/database";
import { createAttachmentStorage } from "@ygdria/storage";
import { existsSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { registerDeviceAuthHook } from "../http/auth-hook.js";
import { registerErrorHandler } from "../http/error-handler.js";
import { isPulledRemoteWrite } from "../http/errors.js";
import { registerAttachmentRoutes } from "../http/routes/attachments.js";
import { registerAuthRoutes } from "../http/routes/auth.js";
import { registerDeviceRoutes } from "../http/routes/devices.js";
import { registerEtapiAccessRoutes } from "../http/routes/etapi-access.js";
import { registerEtapiImageRoutes } from "../http/routes/etapi-images.js";
import { registerEtapiRoutes } from "../http/routes/etapi.js";
import { registerMaintenanceRoutes } from "../http/routes/maintenance.js";
import { registerNoteRoutes } from "../http/routes/notes.js";
import { registerProtectedSessionRoutes } from "../http/routes/protected-session.js";
import { registerRelationRoutes } from "../http/routes/relations.js";
import { registerStaticRoutes } from "../http/routes/static.js";
import { registerSyncRoutes } from "../http/routes/sync.js";
import {
  registerEtapiAccessHook,
  registerLocalTokenHook,
  registerSecurityHeaders,
} from "../http/security-middleware.js";
import { registerSyncCodec } from "../http/sync-middleware.js";
import { registerRetentionScheduler } from "../jobs/retention.js";
import { EtapiAccess } from "../security/etapi-access.js";

import { applySyncChanges } from "@ygdria/application";
import { syncReader, syncWriter } from "@ygdria/database/sync";
import { SnapshotCache } from "../sessions/snapshots.js";

export function buildApp(
  options: {
    databaseUrl?: string;
    /** Desktop-local external access preference; never synced. */
    etapiAccessStorePath?: string;
    origin?: string;
    localToken?: string;
    passwordManagedBySite?: () => boolean;
    webDist?: string;
    trustedProxy?: string | string[];
    /** Enable device-credential authentication for standalone server deployments. */
    enableDeviceAuth?: boolean;
    /** Register the optional ETAPI surface; user access remains off until enabled in settings. */
    enableEtapi?: boolean;
    maintenanceIntervalMs?: number;
  } = {},
) {
  // `buildApp()` is also used by local/test hosts that historically expose
  // ETAPI. The production standalone entrypoint opts out explicitly below.
  const enableEtapi = options.enableEtapi ?? true;
  const store = createDatabase(options.databaseUrl);
  try {
    applyMigrations(store.sqlite);
  } catch (error) {
    // 迁移失败时尚未注册 onClose，重试前释放本次打开的连接。
    store.sqlite.close();
    throw error;
  }
  const app = Fastify({
    logger: true,
    bodyLimit: 128 * 1024 * 1024,
    requestTimeout: 120_000,
    keepAliveTimeout: 10_000,
    connectionTimeout: 30_000,
    trustProxy: options.trustedProxy ?? false,
  });

  // --- Services & state ---
  const loginRequestCounts = new Map<string, { count: number; resetAt: number }>();
  const snapshotCache = new SnapshotCache();
  const access = protection(accessStore(store.sqlite));
  const records = notebook(store.sqlite);
  const notes = createNoteService(records);
  const devices = new Devices();
  const etapiAccess = new EtapiAccess(options.etapiAccessStorePath);
  const srpLoginSessions = new Map<string, { serverSecretEphemeral: string; expiresAt: number }>();
  const protectedSessionReauth = new Map<string, number>();
  const accessLoginFailures = new Map<
    string,
    { failures: number; blockedUntil: number; expiresAt: number }
  >();
  const inMemoryDatabase = options.databaseUrl === ":memory:";
  const { adapter: attachmentStorage, root: attachmentRoot } = createAttachmentStorage(
    inMemoryDatabase,
    options.databaseUrl,
  );
  const attachments = new AttachmentService(records, attachmentStorage);
  const maintenance = new MaintenanceRunner(
    databaseTasks(options.databaseUrl ?? "ygdria.db", store.sqlite),
  );
  const maintenanceData = maintenanceStore(store.sqlite);
  app.addHook("preClose", async () => {
    await maintenance.waitForIdle();
  });
  if (options.maintenanceIntervalMs !== 0)
    registerRetentionScheduler(
      app,
      retentionTask(maintenanceData, notes, attachments),
      options.maintenanceIntervalMs,
    );
  const origin = options.origin ?? "http://localhost:5173";
  const webDist = options.webDist ?? resolve(import.meta.dirname, "../../../web/dist");
  const allowedOrigins = new Set([origin]);
  if (options.enableDeviceAuth) {
    // Capacitor uses fixed WebView origins. Device authentication still
    // protects every private endpoint with a bearer credential.
    allowedOrigins.add("https://localhost");
    allowedOrigins.add("capacitor://localhost");
  } else {
    allowedOrigins.add("http://localhost:5173");
    allowedOrigins.add("http://127.0.0.1:5173");
  }

  // --- Middleware ---
  registerSyncCodec(app);
  registerSecurityHeaders(app, loginRequestCounts);
  if (enableEtapi) registerEtapiAccessHook(app, etapiAccess);
  registerLocalTokenHook(app, options.localToken);

  // --- Content type parsers ---
  app.addContentTypeParser(
    ["text/markdown", "text/plain"],
    { parseAs: "string" },
    (_request, body, done) => done(null, body),
  );
  app.addContentTypeParser("application/octet-stream", (_request, _payload, done) =>
    done(null, undefined),
  );

  // --- CORS ---
  app.register(cors, {
    origin: (value: string | undefined, cb: (error: Error | null, origin: boolean) => void) =>
      cb(null, !value || allowedOrigins.has(value)),
    credentials: true,
    methods: ["GET", "POST", "PATCH", "PUT", "DELETE", "OPTIONS"],
    allowedHeaders: [
      "Content-Type",
      "Content-Encoding",
      "If-Match",
      "Authorization",
      "X-Ygdria-Device",
      "X-Ygdria-Import",
      "X-Ygdria-Local-Token",
      "X-Ygdria-Sync-Origin",
      "X-Ygdria-Sync-Protocol",
    ],
  });

  // --- Device auth ---
  if (options.enableDeviceAuth) {
    registerDeviceAuthHook(app, devices);
  }

  const pulledRemoteWrite = (req: { headers: Record<string, string | string[] | undefined> }) =>
    isPulledRemoteWrite(req, options.localToken);

  // --- Routes ---
  registerAuthRoutes(app, {
    store: access,
    devices,
    enableDeviceAuth: Boolean(options.enableDeviceAuth),
    attachmentRoot,
    srpLoginSessions,
    protectedSessionReauth,
    accessLoginFailures,
  });
  registerDeviceRoutes(app, {
    devices,
    enableDeviceAuth: Boolean(options.enableDeviceAuth),
  });
  if (enableEtapi) registerEtapiAccessRoutes(app, etapiAccess);
  registerNoteRoutes(app, { notes });
  registerProtectedSessionRoutes(app, {
    store: access,
    devices,
    enableDeviceAuth: Boolean(options.enableDeviceAuth),
    passwordManagedBySite: options.passwordManagedBySite,
    protectedSessionReauth,
  });
  const writer = syncWriter(store.sqlite);
  registerSyncRoutes(app, {
    snapshotCache,
    notes,
    reader: syncReader(store.sqlite),
    apply: (changes, outbound, source, peer) =>
      applySyncChanges(writer, changes, outbound, source, peer),
    recordOutbound: (req) => !pulledRemoteWrite(req),
  });
  registerAttachmentRoutes(app, {
    attachments,
    recordOutbound: (req) => pulledRemoteWrite(req),
  });
  registerMaintenanceRoutes(app, { maintenance, store: maintenanceData, attachmentRoot });
  if (enableEtapi) {
    registerEtapiRoutes(app, { notes });
    registerEtapiImageRoutes(app, { notes, attachments });
  }
  registerRelationRoutes(app, { relations: new RelationService(store) });
  registerStaticRoutes(app, { webDist });

  // --- Error handling & shutdown ---
  registerErrorHandler(app);
  app.addHook("onClose", async () => {
    snapshotCache.clear();
    try {
      store.sqlite.pragma("wal_checkpoint(TRUNCATE)");
    } catch (error) {
      app.log.warn({ err: error }, "could not truncate SQLite WAL during shutdown");
    } finally {
      store.sqlite.close();
      if (inMemoryDatabase && existsSync(attachmentRoot))
        rmSync(attachmentRoot, { recursive: true, force: true });
    }
  });
  return Object.assign(app, { snapshotCache });
}
