import type { Devices, Protection } from "@ygdria/application";
import type { FastifyInstance } from "fastify";
import { securityLog } from "../../security/rate-limit.js";
import { pruneExpiredReauthTokens } from "../../security/srp-sessions.js";
import { httpError } from "../errors.js";
export interface ProtectedSessionRouteDeps {
  store: Protection;
  devices: Devices;
  enableDeviceAuth: boolean;
  passwordManagedBySite?: () => boolean;
  protectedSessionReauth: Map<string, number>;
}

export function registerProtectedSessionRoutes(
  app: FastifyInstance,
  deps: ProtectedSessionRouteDeps,
) {
  const { store, devices, enableDeviceAuth, protectedSessionReauth } = deps;

  app.get("/api/v1/protected-session", async () => {
    const salt = store.read("protected_session_salt");
    const verifier = store.read("protected_session_verifier");
    const timeoutMs = Number(store.read("protected_session_timeout_ms") ?? 600000);
    return {
      configured: salt !== null,
      salt,
      verifier,
      timeoutMs: Number.isSafeInteger(timeoutMs) && timeoutMs >= 60000 ? timeoutMs : 600000,
    };
  });

  app.post("/api/v1/protected-session/setup", async (req) => {
    const body = req.body as {
      salt: string;
      verifier: string;
      timeoutMs?: number;
      auth?: { accessSalt: string; srpSalt: string; verifier: string };
    };
    if (!body.salt || !body.verifier) throw httpError(400, "salt and verifier are required");
    const existingSalt = store.read("protected_session_salt");
    const existingVerifier = store.read("protected_session_verifier");
    // A paired device may seed an empty server with the library's existing
    // protected-session record. Once either record exists, changing it still
    // requires the full password-migration flow with a replacement SRP record.
    if (enableDeviceAuth && !body.auth && (existingSalt || existingVerifier))
      throw httpError(
        400,
        "auth (new SRP record) is required when device authentication is enabled — use /devices/initialize or include auth to keep the unified master password",
      );
    if (body.auth && (!body.auth.accessSalt || !body.auth.srpSalt || !body.auth.verifier))
      throw httpError(
        400,
        "auth.accessSalt, auth.srpSalt and auth.verifier are required when auth is provided",
      );
    const t = Date.now();
    const authReplaced = Boolean(body.auth);
    if (
      body.timeoutMs !== undefined &&
      (!Number.isSafeInteger(body.timeoutMs) || body.timeoutMs < 60000)
    )
      throw httpError(400, "Protected session timeout must be at least one minute");
    store.setup(body, t);
    if (authReplaced) devices.revokeAll();
    securityLog(app, "protected_session_setup", { authReplaced });
    return { configured: true, authReplaced };
  });

  app.post("/api/v1/protected-session/change-password", async (req) => {
    if (deps.passwordManagedBySite?.())
      throw httpError(409, "Change the master password on the connected site");
    const body = req.body as {
      salt?: string;
      verifier?: string;
      timeoutMs?: number;
      notes?: Array<{ id?: string; contentCiphertext?: string; expectedVersion?: number }>;
      auth?: { accessSalt: string; srpSalt: string; verifier: string };
      reauthToken?: string;
    };
    if (!body?.salt || !body.verifier || !Array.isArray(body.notes))
      throw httpError(400, "salt, verifier, and notes are required");
    if (
      body.timeoutMs !== undefined &&
      (!Number.isSafeInteger(body.timeoutMs) || body.timeoutMs < 60000)
    )
      throw httpError(400, "Protected session timeout must be at least one minute");
    if (enableDeviceAuth && !body.auth)
      throw httpError(
        400,
        "auth (new SRP record) is required when device authentication is enabled — the file key and service-access credential must migrate together",
      );
    if (body.auth && (!body.auth.accessSalt || !body.auth.srpSalt || !body.auth.verifier))
      throw httpError(
        400,
        "auth.accessSalt, auth.srpSalt and auth.verifier are required when auth is provided",
      );
    if (enableDeviceAuth) {
      pruneExpiredReauthTokens(protectedSessionReauth);
      const expiresAt = body.reauthToken ? protectedSessionReauth.get(body.reauthToken) : undefined;
      if (!expiresAt || expiresAt <= Date.now())
        throw httpError(401, "Current master-password verification is required");
      protectedSessionReauth.delete(body.reauthToken!);
    }
    const noteIds = new Set<string>();
    const notes: Array<{ id: string; contentCiphertext: string; expectedVersion: number }> = [];
    for (const note of body.notes) {
      const { id, contentCiphertext, expectedVersion } = note;
      const version = Number(expectedVersion);
      if (
        !id ||
        !contentCiphertext ||
        !Number.isSafeInteger(version) ||
        version < 1 ||
        noteIds.has(id)
      )
        throw httpError(400, "Invalid protected note update");
      noteIds.add(id);
      notes.push({ id, contentCiphertext, expectedVersion: version });
    }
    const timestamp = Date.now();
    store.changePassword(
      { salt: body.salt, verifier: body.verifier, timeoutMs: body.timeoutMs, auth: body.auth },
      notes,
      timestamp,
    );
    if (body.auth) devices.revokeAll();
    securityLog(app, "master_password_changed", {
      changedNotes: notes.length,
      authReplaced: Boolean(body.auth),
    });
    return { configured: true, changedNotes: notes.length, authReplaced: Boolean(body.auth) };
  });

  app.post("/api/v1/protected-session/clear", async (req) => {
    const reauthToken = (req.body as { reauthToken?: string } | undefined)?.reauthToken;
    if (enableDeviceAuth) {
      pruneExpiredReauthTokens(protectedSessionReauth);
      const expiresAt = reauthToken ? protectedSessionReauth.get(reauthToken) : undefined;
      if (!expiresAt || expiresAt <= Date.now())
        throw httpError(401, "Current master-password verification is required");
      protectedSessionReauth.delete(reauthToken!);
    }
    store.clear();
    return { configured: false };
  });

  app.patch("/api/v1/protected-session", async (req) => {
    const body = req.body as { timeoutMs: number };
    if (!Number.isSafeInteger(body.timeoutMs) || body.timeoutMs < 60000)
      throw httpError(400, "Protected session timeout must be at least one minute");
    store.setTimeout(body.timeoutMs, Date.now());
    return { timeoutMs: body.timeoutMs };
  });
}
