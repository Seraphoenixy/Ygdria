import * as srpClient from "secure-remote-password/client.js";
import { readRemoteResponseForIpc } from "./remote-request.js";

const REMOTE_REQUEST_TIMEOUT_MS = 120_000;
const INITIALIZE = "/api/v1/devices/initialize";
const VERIFY = "/api/v1/auth/login/verify";

const publicRoutes = new Set([
  "GET /api/v1/health",
  "GET /api/v1/auth/config",
  "POST " + INITIALIZE,
  "POST /api/v1/auth/login/challenge",
  "POST " + VERIFY,
]);

const authenticatedRoutes = new Set([
  "GET /api/v1/sync/changes",
  "GET /api/v1/sync/snapshot",
  "POST /api/v1/sync/push",
  "POST /api/v1/sync/advance",
  "POST /api/v1/sync/notes/content/batch",
  "GET /api/v1/sync/cursor",
  "GET /api/v1/protected-session",
  "POST /api/v1/protected-session/setup",
]);

const notePath = /^\/api\/v1\/(?:notes\/[A-Za-z0-9_-]+|sync\/notes\/[A-Za-z0-9_-]+\/content)$/;
const attachmentPath =
  /^\/api\/v1\/attachments\/by-hash\/sha256(?::|%3[Aa])[A-Fa-f0-9]{64}(\/exists)?$/;

export function remoteOrigin(address: string) {
  const url = new URL(address);
  if (url.protocol !== "https:" || url.username || url.password)
    throw new Error("Remote server must use HTTPS without embedded credentials");
  return url.origin;
}

export function remoteRoute(origin: string, method: string, path: string) {
  const invalid = () => new Error("Request path is not allowed by the remote proxy");
  if (
    typeof method !== "string" ||
    typeof path !== "string" ||
    !path.startsWith("/") ||
    /[\\#\x00-\x20\x7f]/.test(path)
  )
    throw invalid();
  const url = new URL(origin + path);
  const pathname = path.split("?", 1)[0];
  // Check the same pathname that fetch will send, rejecting normalization changes.
  if (url.origin !== origin || url.pathname !== pathname) throw invalid();
  const route = method + " " + pathname;
  const publicAccess = publicRoutes.has(route);
  const attachment = attachmentPath.exec(pathname);
  if (
    !publicAccess &&
    !authenticatedRoutes.has(route) &&
    !(method === "GET" && notePath.test(pathname)) &&
    !(attachment && (method === "GET" || (method === "POST" && !attachment[1])))
  )
    throw invalid();
  return { url: url.href, pathname, publicAccess };
}

type RemoteCredential = { serverUrl: string; deviceToken: string };
export type RemoteRequest = {
  serverUrl: string;
  method: string;
  path: string;
  body?: string | ArrayBuffer;
  headers?: Record<string, string>;
};

// The session key is a separate IPC argument, never part of the HTTP request.
function loginSession(body: RemoteRequest["body"], sessionKey?: string) {
  if (typeof body !== "string" || typeof sessionKey !== "string" || !sessionKey)
    throw new Error("Missing login session");
  const fields = JSON.parse(body);
  if (
    typeof fields?.clientPublicEphemeral !== "string" ||
    !fields.clientPublicEphemeral ||
    typeof fields.clientSessionProof !== "string" ||
    !fields.clientSessionProof
  )
    throw new Error("Invalid login session");
  return {
    publicKey: fields.clientPublicEphemeral,
    session: { key: sessionKey, proof: fields.clientSessionProof },
  };
}

export class RemoteProxy {
  private candidate?: string;
  private generation = 0;

  constructor(
    private active: RemoteCredential | null,
    private readonly persist: (credential: RemoteCredential) => void,
  ) {}

  status() {
    return {
      configured: !!this.active,
      serverUrl: this.active?.serverUrl ?? null,
      authenticated: !!this.active?.deviceToken,
    };
  }

  configure(address: string) {
    this.candidate = remoteOrigin(address);
    this.generation++;
  }

  disconnect() {
    this.generation++;
    this.active = null;
    this.candidate = undefined;
  }

  async request(init: RemoteRequest, sessionKey?: string) {
    const origin = remoteOrigin(init.serverUrl);
    const { url, pathname, publicAccess } = remoteRoute(origin, init.method, init.path);
    const current = this.active?.serverUrl === origin;
    if (!current && (origin !== this.candidate || !publicAccess))
      throw new Error("Remote server is not configured for this request");

    const login = pathname === VERIFY ? loginSession(init.body, sessionKey) : undefined;
    const issuing = pathname === INITIALIZE || !!login;
    const generation = issuing ? ++this.generation : this.generation;
    const headers = new Headers();
    for (const [name, value] of Object.entries(init.headers ?? {})) {
      if (
        !["content-type", "content-encoding", "x-ygdria-sync-protocol"].includes(name.toLowerCase())
      )
        throw new Error("Unsupported remote request header");
      headers.set(name, value);
    }
    if (!publicAccess && current && this.active?.deviceToken)
      headers.set("Authorization", "Bearer " + this.active.deviceToken);

    const result = await readRemoteResponseForIpc(
      url,
      { method: init.method, headers, body: init.body, redirect: "error" },
      REMOTE_REQUEST_TIMEOUT_MS,
    );
    if ("transportError" in result) return result;
    const { response, body, isBinary } = result;
    const meta = {
      status: response.status,
      headers: Object.fromEntries(response.headers),
      isBinary,
    };
    if (!issuing && isBinary) return { ...meta, body };
    let parsed: unknown;
    try {
      if (typeof body !== "string") throw new Error("Expected JSON");
      parsed = JSON.parse(body);
    } catch {
      if (!issuing) return { ...meta, body: body || null };
      if (!response.ok) return { ...meta, body: null };
      throw new Error("Invalid authentication response");
    }
    if (!issuing) return { ...meta, body: parsed };
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
      throw new Error("Invalid authentication response");
    const { deviceToken, deviceId, serverSessionProof, reauthToken, error } = parsed as Record<
      string,
      unknown
    >;
    if (!response.ok) return { ...meta, body: { error } };
    if (
      response.status !== 200 ||
      typeof deviceToken !== "string" ||
      !deviceToken ||
      typeof deviceId !== "string" ||
      !deviceId
    )
      throw new Error("Invalid authentication response");

    if (login) {
      if (typeof serverSessionProof !== "string" || !serverSessionProof)
        throw new Error("Missing server session proof");
      srpClient.verifySession(login.publicKey, login.session, serverSessionProof);
    }
    if (generation !== this.generation) throw new Error("Remote authentication was superseded");
    const credential = { serverUrl: origin, deviceToken };
    this.active = credential;
    if (this.candidate === origin) this.candidate = undefined;
    try {
      this.persist(credential);
    } catch {
      // A verified credential can still be used in memory without plaintext storage.
    }
    return { ...meta, body: login ? { deviceId, serverSessionProof, reauthToken } : { deviceId } };
  }
}
