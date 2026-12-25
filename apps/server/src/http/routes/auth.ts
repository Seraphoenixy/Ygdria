import type { Devices, Protection } from "@ygdria/application";
import {
  ACCESS_SECRET_CONTEXT,
  AUTH_PROTOCOL_VERSION,
  KDF_VERSION,
  MASTER_PASSWORD_PBKDF2_ITERATIONS,
  SRP_USERNAME,
} from "@ygdria/contracts";
import type { FastifyInstance } from "fastify";
import { randomBytes } from "node:crypto";
import { mkdir } from "node:fs/promises";
import * as srpServer from "secure-remote-password/server.js";
import {
  evictOldest,
  pruneExpiredLoginFailures,
  recordLoginFailure,
  securityLog,
} from "../../security/rate-limit.js";
import { pruneExpiredReauthTokens, pruneExpiredSrpSessions } from "../../security/srp-sessions.js";
import {
  DEFAULT_PROTECTED_SESSION_TIMEOUT_MS,
  httpError,
  MAX_SECURITY_STATE_RECORDS,
  SRP_LOGIN_TTL_MS,
} from "../errors.js";

export interface AuthRouteDeps {
  store: Protection;
  devices: Devices;
  enableDeviceAuth: boolean;
  attachmentRoot: string;
  srpLoginSessions: Map<string, { serverSecretEphemeral: string; expiresAt: number }>;
  protectedSessionReauth: Map<string, number>;
  accessLoginFailures: Map<string, { failures: number; blockedUntil: number; expiresAt: number }>;
}

export function registerAuthRoutes(app: FastifyInstance, deps: AuthRouteDeps) {
  const {
    store,
    devices,
    enableDeviceAuth,
    attachmentRoot,
    srpLoginSessions,
    protectedSessionReauth,
    accessLoginFailures,
  } = deps;

  app.get("/api/v1/health", async () => ({
    status: "ok",
    bootstrapped: devices.isBootstrapped(),
    requiresDeviceAuth: Boolean(enableDeviceAuth),
    authInitialized: store.initialized(),
  }));

  app.get("/api/v1/ready", async (_req, reply) => {
    let dbOk = false;
    let fsOk = false;
    try {
      store.probe();
      dbOk = true;
    } catch {
      /* Database unavailable */
    }
    try {
      await mkdir(attachmentRoot, { recursive: true });
      fsOk = true;
    } catch {
      /* Attachment directory inaccessible */
    }
    if (!dbOk || !fsOk) {
      reply.code(503);
      return { status: "unavailable" };
    }
    return { status: "ok" };
  });

  app.get("/api/v1/auth/config", async () => {
    if (!enableDeviceAuth) throw httpError(403, "Device auth is not enabled on this server");
    const initialized = store.initialized();
    if (!initialized) {
      return {
        initialized: false,
        protocolVersion: AUTH_PROTOCOL_VERSION,
        kdfVersion: KDF_VERSION,
        pbkdf2Iterations: MASTER_PASSWORD_PBKDF2_ITERATIONS,
      };
    }
    return {
      initialized: true,
      protocolVersion: store.read("auth_protocol_version") ?? AUTH_PROTOCOL_VERSION,
      kdfVersion: store.read("auth_kdf_version") ?? KDF_VERSION,
      pbkdf2Iterations: Number(
        store.read("auth_pbkdf2_iterations") ?? String(MASTER_PASSWORD_PBKDF2_ITERATIONS),
      ),
      accessSalt: store.read("auth_access_salt"),
      srpSalt: store.read("auth_srp_salt"),
      accessSecretContext: ACCESS_SECRET_CONTEXT,
      srpUsername: SRP_USERNAME,
    };
  });

  app.post("/api/v1/devices/initialize", async (req) => {
    if (!enableDeviceAuth) throw httpError(403, "Device auth is not enabled on this server");
    const body = (req.body ?? {}) as {
      accessSalt?: string;
      srpSalt?: string;
      verifier?: string;
      fileSalt?: string;
      fileVerifier?: string;
      label?: string;
    };
    if (!body.accessSalt || !body.srpSalt || !body.verifier || !body.label?.trim())
      throw httpError(400, "accessSalt, srpSalt, verifier and label are required");
    if (!body.fileSalt || !body.fileVerifier)
      throw httpError(400, "fileSalt and fileVerifier are required (unified master-password init)");
    const timestamp = Date.now();
    store.initialize(
      {
        auth: { accessSalt: body.accessSalt, srpSalt: body.srpSalt, verifier: body.verifier },
        salt: body.fileSalt,
        verifier: body.fileVerifier,
        timeoutMs: DEFAULT_PROTECTED_SESSION_TIMEOUT_MS,
      },
      timestamp,
    );
    securityLog(app, "device_initialized", { label: body.label.trim() });
    return devices.issueDevice(body.label);
  });

  app.post("/api/v1/auth/login/challenge", async (req) => {
    if (!enableDeviceAuth) throw httpError(403, "Device auth is not enabled on this server");
    const body = (req.body ?? {}) as { clientPublicEphemeral?: string };
    if (!body.clientPublicEphemeral) throw httpError(400, "clientPublicEphemeral is required");
    pruneExpiredLoginFailures(accessLoginFailures);
    const attempt = accessLoginFailures.get(req.ip ?? "unknown");
    if (attempt && attempt.blockedUntil > Date.now())
      throw httpError(429, "Too many failed login attempts; try again later");
    pruneExpiredSrpSessions(srpLoginSessions);
    if (!store.initialized()) throw httpError(401, "Authentication failed");
    const verifier = store.read("auth_srp_verifier")!;
    const srpSalt = store.read("auth_srp_salt")!;
    let serverEphemeral: { secret: string; public: string };
    try {
      serverEphemeral = srpServer.generateEphemeral(verifier);
    } catch {
      recordLoginFailure(accessLoginFailures, req.ip);
      throw httpError(401, "Authentication failed");
    }
    const challengeId = randomBytes(32).toString("base64url");
    evictOldest(srpLoginSessions, MAX_SECURITY_STATE_RECORDS);
    srpLoginSessions.set(challengeId, {
      serverSecretEphemeral: serverEphemeral.secret,
      expiresAt: Date.now() + SRP_LOGIN_TTL_MS,
    });
    return { challengeId, srpSalt, serverPublicEphemeral: serverEphemeral.public };
  });

  app.post("/api/v1/auth/login/verify", async (req) => {
    if (!enableDeviceAuth) throw httpError(403, "Device auth is not enabled on this server");
    const body = (req.body ?? {}) as {
      challengeId?: string;
      clientPublicEphemeral?: string;
      clientSessionProof?: string;
      label?: string;
    };
    if (
      !body.challengeId ||
      !body.clientPublicEphemeral ||
      !body.clientSessionProof ||
      !body.label?.trim()
    )
      throw httpError(
        400,
        "challengeId, clientPublicEphemeral, clientSessionProof and label are required",
      );
    pruneExpiredLoginFailures(accessLoginFailures);
    const attempt = accessLoginFailures.get(req.ip ?? "unknown");
    if (attempt && attempt.blockedUntil > Date.now())
      throw httpError(429, "Too many failed login attempts; try again later");
    const session = srpLoginSessions.get(body.challengeId);
    srpLoginSessions.delete(body.challengeId);
    if (!session || session.expiresAt <= Date.now()) {
      recordLoginFailure(accessLoginFailures, req.ip);
      throw httpError(401, "Authentication failed");
    }
    const verifier = store.read("auth_srp_verifier");
    const srpSalt = store.read("auth_srp_salt");
    if (!verifier || !srpSalt) {
      recordLoginFailure(accessLoginFailures, req.ip);
      throw httpError(401, "Authentication failed");
    }
    let serverSession: { key: string; proof: string };
    try {
      serverSession = srpServer.deriveSession(
        session.serverSecretEphemeral,
        body.clientPublicEphemeral,
        srpSalt,
        SRP_USERNAME,
        verifier,
        body.clientSessionProof,
      );
    } catch {
      recordLoginFailure(accessLoginFailures, req.ip);
      throw httpError(401, "Authentication failed");
    }
    accessLoginFailures.delete(req.ip ?? "unknown");
    const credential = devices.issueDevice(body.label);
    pruneExpiredReauthTokens(protectedSessionReauth);
    evictOldest(protectedSessionReauth, MAX_SECURITY_STATE_RECORDS);
    const reauthToken = randomBytes(32).toString("base64url");
    protectedSessionReauth.set(reauthToken, Date.now() + 5 * 60 * 1000);
    securityLog(app, "login_success", { deviceId: credential.deviceId, label: body.label.trim() });
    return {
      deviceId: credential.deviceId,
      deviceToken: credential.deviceToken,
      serverSessionProof: serverSession.proof,
      reauthToken,
    };
  });
}
