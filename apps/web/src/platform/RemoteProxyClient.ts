import { pushSyncBatches } from "@ygdria/api-client";
import { t, type Locale } from "@ygdria/workspace-ui/i18n";
import type { RejectedSyncChange, YgdriaClient } from "@ygdria/api-client";
import { assertAuthConfigSupported, deriveAccessSecret, srpBeginLogin, srpDeriveClientSession, srpVerifyServer, type SrpClientSession } from "@ygdria/client-core/protection/client-crypto";

type RemoteResponse = {
  status: number;
  body: unknown;
  headers: Record<string, string>;
  isBinary: boolean;
};

const REMOTE_GET_RETRY_DELAYS_MS = [250, 750];

export function isRemoteConnectTimeout(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return /\bUND_ERR_CONNECT_TIMEOUT\b|connect timeout/i.test(message);
}

function isRetryableTransportError(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return isRemoteConnectTimeout(error) ||
    /fetch failed|network error|econnreset|econnrefused|eai_again|enotfound|etimedout|socket hang up/i.test(message);
}

function delay(ms: number) {
  return new Promise<void>((resolve) => window.setTimeout(resolve, ms));
}

/**
 * Desktop Electron proxy client: routes all remote requests through the main
 * process IPC. The deviceToken is held by the main process and NEVER enters
 * the renderer. The main process enforces the HTTPS origin allowlist,
 * disables redirects, and intercepts tokens from auth responses.
 *
 * In browser mode (no `window.ygdria.remote`), the renderer falls back to a
 * direct `YgdriaClient` — the browser page is same-origin with the server, so
 * CSP `connect-src 'self'` permits the request and the token stays in
 * sessionStorage.
 */
export class RemoteProxyClient {
  private serverUrl: string;
  private locale: Locale;
  constructor(serverUrl: string, locale: Locale) {
    this.serverUrl = serverUrl;
    this.locale = locale;
  }
  peerId() {
    return this.serverUrl;
  }
  setDeviceToken(_: string | undefined) {
    /* no-op: main process holds the token */
  }

  private async requestRaw(
    path: string,
    init?: { method?: string; body?: string | ArrayBuffer; headers?: Record<string, string> },
    sessionKey?: string,
  ): Promise<RemoteResponse> {
    const method = init?.method ?? "GET";
    const headers = { ...init?.headers };
    if (path.startsWith("/api/v1/sync/")) headers["X-Ygdria-Sync-Protocol"] = "2";
    let response: RemoteResponse;
    try {
      response = await (async () => {
        for (let attempt = 0; ; attempt += 1) {
          try {
            return await window.ygdria!.remote!.request(
              { serverUrl: this.serverUrl, method, path, body: init?.body, headers },
              sessionKey,
            );
          } catch (error) {
            if (
              method !== "GET" ||
              attempt >= REMOTE_GET_RETRY_DELAYS_MS.length ||
              !isRetryableTransportError(error)
            )
              throw error;
            await delay(REMOTE_GET_RETRY_DELAYS_MS[attempt]);
          }
        }
      })();
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      throw new Error(t(this.locale, "remoteProxyRequestFailed", {
        method, path: path.split("?")[0], reason,
      }));
    }
    if (response.status >= 400) {
      const body = response.body as { error?: { code?: string; message?: string } } | string | null;
      const message =
        typeof body === "object" && body?.error?.message
          ? body.error.message
          : typeof body === "string" && body
            ? body
            : `HTTP ${response.status}`;
      const error = new Error(`${message}（${method} ${path}）`);
      const code = typeof body === "object" ? body?.error?.code : undefined;
      // Keep the transport status available to callers.  Matching on the
      // rendered message alone turns an unrelated proxy/WAF 403 into an
      // authentication failure.
      (error as Error & { statusCode?: number }).statusCode = response.status;
      if (code) (error as Error & { code?: string }).code = code;
      throw error;
    }
    return response;
  }

  private async request(
    path: string,
    init?: { method?: string; body?: string | ArrayBuffer; headers?: Record<string, string> },
    sessionKey?: string,
  ): Promise<unknown> {
    return (await this.requestRaw(path, init, sessionKey)).body;
  }

  health() {
    return this.request("/api/v1/health") as Promise<{
      status: string;
      bootstrapped: boolean;
      requiresDeviceAuth: boolean;
      authInitialized: boolean;
    }>;
  }
  authConfig() {
    return this.request("/api/v1/auth/config") as Promise<{
      initialized: boolean;
      protocolVersion: string;
      kdfVersion: string;
      pbkdf2Iterations: number;
      accessSalt?: string;
      srpSalt?: string;
      accessSecretContext: string;
      srpUsername: string;
    }>;
  }
  initializeMasterPassword(
    accessSalt: string,
    srpSalt: string,
    verifier: string,
    fileSalt: string,
    fileVerifier: string,
    label: string,
  ) {
    return this.request("/api/v1/devices/initialize", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ accessSalt, srpSalt, verifier, fileSalt, fileVerifier, label }),
    }) as Promise<{ deviceId: string; deviceToken?: string }>;
  }
  srpLoginChallenge(clientPublicEphemeral: string) {
    return this.request("/api/v1/auth/login/challenge", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ clientPublicEphemeral }),
    }) as Promise<{ challengeId: string; srpSalt: string; serverPublicEphemeral: string }>;
  }
  async verifyLogin(
    challengeId: string,
    clientPublicEphemeral: string,
    session: SrpClientSession,
    label: string,
  ) {
    await this.request("/api/v1/auth/login/verify", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ challengeId, clientPublicEphemeral, clientSessionProof: session.proof, label }),
    }, session.key);
  }
  syncChanges(cursor = 0, limit = 200, maxBytes = 4 * 1024 * 1024, metadataOnly = false, peerId?: string) {
    const peer = peerId ? `&peerId=${encodeURIComponent(peerId)}` : "";
    return this.request(`/api/v1/sync/changes?cursor=${cursor}&limit=${limit}&maxBytes=${maxBytes}${metadataOnly ? "&metadataOnly=1" : ""}${peer}`) as Promise<{
      cursor: number;
      hasMore: boolean;
      changes: Array<{
        changeId: number;
        entityType: string;
        entityId: string;
        changeKind: string;
        createdAt: number;
        data: Record<string, unknown> | null;
      }>;
      maxChangeId: number;
      stats?: { serializedBytes: number; returnedEntities: number; coalescedChanges: number };
    }>;
  }
  syncSnapshot(cursor = 0, limit = 200, metadataOnly = false, peerId?: string, session?: string) {
    const peer = peerId ? `&peerId=${encodeURIComponent(peerId)}` : "";
    const sessionParam = session ? `&session=${encodeURIComponent(session)}` : "";
    return this.request(`/api/v1/sync/snapshot?cursor=${cursor}&limit=${limit}${metadataOnly ? "&metadataOnly=1" : ""}${peer}${sessionParam}`) as Promise<{
      cursor: number; hasMore: boolean; maxChangeId: number; authoritative?: boolean; generation?: number;
      changes: Array<{ changeId: number; entityType: string; entityId: string; changeKind: string; createdAt: number; data: Record<string, unknown> | null }>;
    }>;
  }
  async pushSyncChanges(
    changes: Array<{
      changeId: number;
      entityType: string;
      entityId: string;
      changeKind: string;
      createdAt: number;
      data: Record<string, unknown> | null;
    }>,
    _syncOrigin?: "remote",
    peerId?: string,
    onRejected?: (rejected: RejectedSyncChange[]) => Promise<void>,
  ) {
    return pushSyncBatches(changes, async (batch) => {
      // JSON.stringify drops an undefined peerId, so the envelope matches the
      // peerless shape exactly when no peer id is given.
      const json = JSON.stringify({ changes: batch, peerId });
      let body: string | ArrayBuffer = json;
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (typeof CompressionStream !== "undefined" && json.length >= 1024) {
        body = await new Response(new Blob([json]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer();
        headers["Content-Type"] = "application/vnd.ygdria.sync+json";
        headers["Content-Encoding"] = "gzip";
      }
      return this.request("/api/v1/sync/push", {
        method: "POST",
        headers,
        body,
      }) as Promise<{ applied: number; rejected: RejectedSyncChange[] }>;
    }, peerId, async (response) => { await onRejected?.(response.rejected); });
  }
  getNote(id: string) {
    return this.request(`/api/v1/notes/${encodeURIComponent(id)}`) as Promise<any>;
  }
  protectedSession() {
    return this.request("/api/v1/protected-session") as Promise<{
      configured: boolean;
      salt: string | null;
      verifier: string | null;
      timeoutMs: number;
    }>;
  }
  setupProtectedSession(salt: string, verifier: string, timeoutMs?: number) {
    return this.request("/api/v1/protected-session/setup", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ salt, verifier, timeoutMs }),
    }) as Promise<{ configured: boolean }>;
  }
  syncNoteContent(noteId: string, contentHash: string, session?: string) {
    return this.request(`/api/v1/sync/notes/${encodeURIComponent(noteId)}/content?hash=${encodeURIComponent(contentHash)}${session ? `&session=${encodeURIComponent(session)}` : ""}`) as Promise<{ contentData: string; contentCodec: string; contentSize: number; contentHash: string; plainText: string }>;
  }
  syncNoteContentBatch(ids: string[], hashes: string[], session?: string) {
    return this.request("/api/v1/sync/notes/content/batch", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ids, hashes, session }),
    }) as Promise<{
      contents: Record<string, { contentData: string; contentCodec: string; contentSize: number; contentHash: string; plainText: string } | null>;
      truncated: boolean;
    }>;
  }
  advanceSyncCursor(peerId: string, cursor: number, snapshotSession?: string, receipt?: string) {
    return this.request("/api/v1/sync/advance", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ peerId, cursor, snapshotSession, receipt }),
    }) as Promise<{ peerId: string; lastAdvanceId: number; advancedAt: number; receipt?: string }>;
  }
  getSyncCursor(peerId: string) {
    return this.request(`/api/v1/sync/cursor?peerId=${encodeURIComponent(peerId)}`) as Promise<{
      peerId: string;
      lastAdvanceId: number;
      advancedAt: number | null;
    }>;
  }
  hasAttachmentByHash(hash: string, attachmentId?: string, ids?: string[]) {
    const id = ids?.length
      ? "?ids=" + encodeURIComponent(ids.join(","))
      : attachmentId ? "?attachmentId=" + encodeURIComponent(attachmentId) : "";
    return this.request(`/api/v1/attachments/by-hash/${encodeURIComponent(hash)}/exists${id}`) as Promise<{
      exists: boolean; id: string | null; canReuse?: boolean; matchedIds?: string[];
    }>;
  }
  async downloadAttachmentByHash(hash: string) {
    const response = await this.requestRaw(`/api/v1/attachments/by-hash/${encodeURIComponent(hash)}`);
    const blob = new Blob([response.body as ArrayBuffer]);
    return {
      blob,
      mimeType: response.headers["content-type"] ?? "application/octet-stream",
      size: Number(response.headers["content-length"] ?? (response.body as ArrayBuffer).byteLength),
    };
  }
  async uploadAttachmentByHash(
    hash: string,
    noteId: string,
    filename: string,
    data: Blob | ArrayBuffer | null,
    syncOrigin?: "remote",
    attachmentId?: string,
  ) {
    const body = data instanceof Blob ? await data.arrayBuffer() : data ?? undefined;
    return (await this.requestRaw(
      `/api/v1/attachments/by-hash/${encodeURIComponent(hash)}?noteId=${encodeURIComponent(noteId)}&filename=${encodeURIComponent(filename)}${attachmentId ? `&attachmentId=${encodeURIComponent(attachmentId)}` : ""}${data === null ? "&reuse=1" : ""}`,
      {
        method: "POST",
        body,
        headers: {
          "Content-Type": "application/octet-stream",
          ...(syncOrigin ? { "X-Ygdria-Sync-Origin": syncOrigin } : {}),
        },
      },
    )).body as {
      id: string;
      url: string;
      filename: string;
      mimeType: string;
      size: number;
      storageKey: string;
      contentHash: string;
      createdAt: string;
      existed: boolean;
    };
  }
}

// Only a direct browser/mobile client receives a token. Desktop verifies and commits in main.
export async function loginToRemote(
  remote: RemoteProxyClient | YgdriaClient,
  password: string,
  label: string,
  notInitialized: string,
): Promise<string | undefined> {
  const config = await remote.authConfig();
  assertAuthConfigSupported(config);
  if (!config.initialized || !config.accessSalt || !config.srpSalt)
    throw new Error(notInitialized);
  const accessSecret = await deriveAccessSecret(password, config.accessSalt);
  const ephemeral = srpBeginLogin();
  const challenge = await remote.srpLoginChallenge(ephemeral.public);
  const session = srpDeriveClientSession(
    ephemeral, challenge.serverPublicEphemeral, challenge.srpSalt, accessSecret,
  );
  if (remote instanceof RemoteProxyClient) {
    await remote.verifyLogin(challenge.challengeId, ephemeral.public, session, label);
    return;
  }
  const result = await remote.srpLoginVerify(challenge.challengeId, ephemeral.public, session.proof, label);
  srpVerifyServer(ephemeral, session, result.serverSessionProof);
  remote.setDeviceToken(result.deviceToken);
  return result.deviceToken;
}
