import { pushSyncBatches } from "./sync-batches.js";
export { pushSyncBatches } from "./sync-batches.js";
import type {
  CustomProperties,
  GraphData,
  ImportedDates,
  NoteContent,
  NoteResponse,
  NoteRelations,
  SearchResult,
  NoteSearchQuery,
  NoteSearchPage,
  SyncMaintenanceStats,
  TreePlacement,
} from "@ygdria/contracts";

/** A sync change the server rejected because last-write-wins kept a newer
 * local version. Surfaced so clients can flag a divergence to the user. */
export type RejectedSyncChange = {
  entityType: string;
  entityId: string;
  localUpdatedAt: number;
  localVersion: number;
};

/**
 * Build an AbortSignal that rejects after `timeoutMs`. Used so startup probes
 * (health / currentDevice) can never hang forever on a slow or unreachable
 * remote server — without a timeout a mobile WebView could sit on the loading
 * screen indefinitely. Returns `undefined` when timeouts are unsupported.
 */
function createTimeoutSignal(timeoutMs?: number): AbortSignal | undefined {
  if (!timeoutMs) return undefined;
  if (
    typeof AbortSignal === "undefined" ||
    typeof (AbortSignal as { timeout?: unknown }).timeout !== "function"
  ) {
    return undefined;
  }
  return AbortSignal.timeout(timeoutMs);
}

export type RequestObservation = { ok: boolean };
export type RequestObserver = (observation: RequestObservation) => void;

export class YgdriaClient {
  reconcileSnapshot(peerId: string, presentIds: string[], recoverySuffix: string, generation = 0) {
    return this.request<{ removed: number; recovered: string[] }>("/api/v1/sync/reconcile", {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ peerId, presentIds, recoverySuffix, generation }),
    });
  }
  retentionPolicy() {
    return this.request<{ revisionLimit: number; trashRetentionMs: number }>("/api/v1/maintenance/retention");
  }
  setRetentionPolicy(policy: { revisionLimit: number; trashRetentionMs: number }) {
    return this.request<typeof policy>("/api/v1/maintenance/retention", {
      method: "PUT", body: JSON.stringify(policy),
      headers: { "Content-Type": "application/json" },
    });
  }
  private requestObserver?: RequestObserver;
  private lastRequestFailed = false;
  constructor(
    private baseUrl = "http://127.0.0.1:4318",
    private token?: string,
    private deviceToken?: string,
  ) {}
  /**
   * Observe network-level connectivity transitions (not HTTP status codes):
   * `{ok:false}` on transport failure/timeout, `{ok:true}` on the first
   * successful request afterwards. Thin clients use this to surface an
   * honest connection banner instead of per-call error toasts.
   */
  setRequestObserver(observer: RequestObserver | undefined) {
    this.requestObserver = observer;
    this.lastRequestFailed = false;
  }
  private observe(ok: boolean) {
    // Only report transitions so a burst of failing requests stays one event.
    if (ok === !this.lastRequestFailed) return;
    this.lastRequestFailed = !ok;
    try {
      this.requestObserver?.({ ok });
    } catch {
      /* observer errors must never break requests */
    }
  }
  setDeviceToken(deviceToken?: string) {
    this.deviceToken = deviceToken;
  }
  getDeviceToken() {
    return this.deviceToken;
  }
  getServerUrl() {
    return this.baseUrl;
  }
  setServerUrl(url: string) {
    this.baseUrl = url;
  }
  peerId() {
    return this.baseUrl;
  }
  private async request<T>(path: string, init?: RequestInit, timeoutMs?: number): Promise<T> {
    const headers: Record<string, string> = {
      ...((init?.headers as Record<string, string>) ?? {}),
    };
    if (path.startsWith("/api/v1/sync/")) headers["X-Ygdria-Sync-Protocol"] = "2";
    if (path.startsWith("/etapi/")) {
      headers["X-Ygdria-External-Access"] = "1";
    } else {
      if (this.token) headers["X-Ygdria-Local-Token"] = this.token;
      if (this.deviceToken) headers["Authorization"] = `Bearer ${this.deviceToken}`;
    }
    // Honor a caller-supplied signal; otherwise apply a short timeout so a
    // startup probe can never hang forever on a slow or unreachable server.
    const signal = init?.signal ?? createTimeoutSignal(timeoutMs);
    let r: Response;
    try {
      r = await fetch(this.baseUrl + path, { ...init, redirect: "error", headers, ...(signal ? { signal } : {}) });
      // Any response — even 4xx/5xx — proves the server is reachable.
      this.observe(true);
    } catch (error) {
      this.observe(false);
      const reason = error instanceof Error ? error.message : String(error);
      const requestError = new Error(
        `HTTP 请求失败（${init?.method ?? "GET"} ${this.baseUrl}${path}）：${reason}`,
        { cause: error },
      );
      // Keep abort/timeout semantics available to callers while retaining the
      // request context in the human-readable message.
      if (error instanceof Error) requestError.name = error.name;
      throw requestError;
    }
    if (!r.ok) {
      const body = (await r.json().catch(() => null)) as { error?: { code?: string; message?: string } } | null;
      const error = new Error(body?.error?.message ?? r.statusText);
      // Surface the server's structured error so callers can detect conflicts
      // (code "ConflictError" / status 409) instead of matching message text.
      (error as Error & { statusCode?: number; code?: string }).statusCode = r.status;
      (error as Error & { statusCode?: number; code?: string }).code = body?.error?.code;
      throw error;
    }
    if (r.status === 204) return undefined as T;
    const contentType = r.headers.get("content-type") ?? "";
    if (!contentType.includes("application/json")) {
      throw new Error(
        `API 未返回 JSON（${r.status} ${r.statusText}，Content-Type: ${contentType || "unknown"}）。请检查服务地址是否指向 Ygdria 服务。`,
      );
    }
    return r.json();
  }
  private async requestBinary(path: string, signal?: AbortSignal): Promise<Response> {
    const headers: Record<string, string> = {};
    if (this.token) headers["X-Ygdria-Local-Token"] = this.token;
    if (this.deviceToken) headers["Authorization"] = `Bearer ${this.deviceToken}`;
    return fetch(this.baseUrl + path, { headers, redirect: "error", signal });
  }
  workspaceVersion() {
    return this.request<{version:number}>("/api/v1/tree/version");
  }
  async tree(onVersion?: (version: number | undefined) => void) {
    const result = await this.request<
      TreePlacement[] | { version: number; items: TreePlacement[] }
    >(onVersion ? "/api/v1/tree?withVersion=1&metadataOnly=1" : "/api/v1/tree");
    // Older servers ignore the optional query parameter and return the array directly.
    onVersion?.(Array.isArray(result) ? undefined : result.version);
    return Array.isArray(result) ? result : result.items;
  }
  getNote(id: string) {
    return this.request<NoteResponse>(`/api/v1/notes/${id}`);
  }
  placementSize(id: string) {
    return this.request<{
      note: {
        contentBytes: number;
        storedContentBytes: number;
        attachmentBytes: number;
        totalBytes: number;
        storedTotalBytes: number;
      };
      subtree: {
        noteCount: number;
        contentBytes: number;
        storedContentBytes: number;
        attachmentBytes: number;
        totalBytes: number;
        storedTotalBytes: number;
      };
    }>(`/api/v1/placements/${id}/size`);
  }
  placementChildren(id: string) {
    return this.request<
      Array<{ placementId: string; noteId: string; title: string; isTrashed: boolean; isArchived: boolean; isSystem: boolean; isTrash: boolean }>
    >(`/api/v1/placements/${encodeURIComponent(id)}/children`);
  }
  createNote(body: {
    importedDates?: ImportedDates;
    title: string;
    parentPlacementId?: string | null;
    type?: "text" | "code";
    content?: NoteContent;
    code?: string;
    codeLanguage?: string;
    tags?: string[];
    customProperties?: CustomProperties;
  }) {
    return this.request<NoteResponse>("/api/v1/notes", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  }
  createTodayNote(body: { title: string; content?: NoteContent }) {
    return this.request<NoteResponse>("/api/v1/notes/today", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  }
  /**
   * Incremental sync: return all changes since the given cursor.
   * Metadata-only mode is opt-in so existing consumers retain the complete
   * snapshot contract. New sync flows should request metadata-only batches.
   */
  syncChanges(cursor = 0, limit = 200, maxBytes = 4 * 1024 * 1024, metadataOnly = false, peerId?: string) {
    const peer = peerId ? `&peerId=${encodeURIComponent(peerId)}` : "";
    return this.request<{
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
    }>(`/api/v1/sync/changes?cursor=${cursor}&limit=${limit}&maxBytes=${maxBytes}${metadataOnly ? "&metadataOnly=1" : ""}${peer}`);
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
    syncOrigin?: "remote",
    peerId?: string,
    onRejected?: (rejected: RejectedSyncChange[]) => Promise<void>,
    sourcePeer?: string,
  ) {
    return pushSyncBatches(changes, async (batch) => {
      // JSON.stringify drops an undefined peerId, so the envelope matches the
      // peerless shape exactly when no peer id is given.
      const json = JSON.stringify({ changes: batch, peerId, sourcePeer });
      let body: BodyInit = json;
      const headers: Record<string, string> = {
        "Content-Type": "application/json",
        ...(syncOrigin ? { "X-Ygdria-Sync-Origin": syncOrigin } : {}),
      };
      if (typeof CompressionStream !== "undefined" && json.length >= 1024) {
        body = await new Response(new Blob([json]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer();
        headers["Content-Type"] = "application/vnd.ygdria.sync+json";
        headers["Content-Encoding"] = "gzip";
      }
      return this.request<{ applied: number; rejected: RejectedSyncChange[] }>("/api/v1/sync/push", {
        method: "POST",
        headers,
        body,
      });
    }, peerId, async (response) => { await onRejected?.(response.rejected); });
  }
  /**
   * Advance a peer's sync cursor. After the client has confirmed it has
   * downloaded all attachments referenced by changes up to cursorId, it
   * calls this to advance the cursor. On interruption, the client can
   * restart from the last advanced cursor.
   */
  advanceSyncCursor(peerId: string, cursor: number, snapshotSession?: string, receipt?: string) {
    return this.request<{ peerId: string; lastAdvanceId: number; advancedAt: number; receipt?: string }>(
      "/api/v1/sync/advance",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ peerId, cursor, snapshotSession, receipt }),
      },
    );
  }
  /** Get a peer's sync cursor state. */
  getSyncCursor(peerId: string) {
    return this.request<{ peerId: string; lastAdvanceId: number; advancedAt: number | null }>(
      `/api/v1/sync/cursor?peerId=${encodeURIComponent(peerId)}`,
    );
  }
  syncSnapshot(cursor = 0, limit = 200, metadataOnly = false, peerId?: string, session?: string) {
    const peer = peerId ? `&peerId=${encodeURIComponent(peerId)}` : "";
    const sessionParam = session ? `&session=${encodeURIComponent(session)}` : "";
    return this.request<{
      cursor: number; hasMore: boolean; maxChangeId: number; authoritative?: boolean; generation?: number;
      changes: Array<{ changeId: number; entityType: string; entityId: string; changeKind: string; createdAt: number; data: Record<string, unknown> | null }>;
    }>(`/api/v1/sync/snapshot?cursor=${cursor}&limit=${limit}${metadataOnly ? "&metadataOnly=1" : ""}${peer}${sessionParam}`);
  }
  /** Record every current entity as a fresh baseline for a newly initialized peer. */
  rebuildSyncBaseline() {
    return this.request<{ notes: number; placements: number; revisions: number; settings: number }>(
      "/api/v1/sync/rebuild",
      { method: "POST" },
    );
  }
  hasAttachmentByHash(hash: string, attachmentId?: string, ids?: string[]) {
    const id = ids?.length
      ? "?ids=" + encodeURIComponent(ids.join(","))
      : attachmentId ? "?attachmentId=" + encodeURIComponent(attachmentId) : "";
    return this.request<{ exists: boolean; id: string | null; canReuse?: boolean; matchedIds?: string[] }>(
      `/api/v1/attachments/by-hash/${encodeURIComponent(hash)}/exists${id}`,
    );
  }
  async downloadAttachmentByHash(
    hash: string,
  ): Promise<{ blob: Blob; mimeType: string; size: number }> {
    const response = await this.requestBinary(
      `/api/v1/attachments/by-hash/${encodeURIComponent(hash)}`,
    );
    if (!response.ok) throw new Error(`Failed to download attachment: ${response.statusText}`);
    const blob = await response.blob();
    return {
      blob,
      mimeType: response.headers.get("content-type") ?? "application/octet-stream",
      size: Number(response.headers.get("content-length") ?? blob.size),
    };
  }
  syncNoteContent(noteId: string, contentHash: string, session?: string) {
    return this.request<{ contentData: string; contentCodec: string; contentSize: number; contentHash: string; plainText: string }>(
      `/api/v1/sync/notes/${encodeURIComponent(noteId)}/content?hash=${encodeURIComponent(contentHash)}${session ? `&session=${encodeURIComponent(session)}` : ""}`,
    );
  }
  syncNoteContentBatch(ids: string[], hashes: string[], session?: string) {
    return this.request<{
      contents: Record<string, { contentData: string; contentCodec: string; contentSize: number; contentHash: string; plainText: string } | null>;
      truncated: boolean;
    }>("/api/v1/sync/notes/content/batch", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ids, hashes, session }),
    });
  }
  /** Download an attachment addressed by its stable document URL. */
  async downloadAttachment(id: string, signal?: AbortSignal): Promise<Blob> {
    const response = await this.requestBinary(
      `/api/v1/attachments/${encodeURIComponent(id)}`,
      signal,
    );
    if (!response.ok) throw new Error(`Failed to download attachment: ${response.statusText}`);
    return response.blob();
  }
  /** Upload binary content, or pass null to reuse a file already at the destination. */
  uploadAttachmentByHash(
    hash: string,
    noteId: string,
    filename: string,
    data: Blob | ArrayBuffer | null,
    syncOrigin?: "remote",
    attachmentId?: string,
  ) {
    return this.request<{
      id: string;
      url: string;
      filename: string;
      mimeType: string;
      size: number;
      storageKey: string;
      contentHash: string;
      createdAt: string;
      existed: boolean;
    }>(
      `/api/v1/attachments/by-hash/${encodeURIComponent(hash)}?noteId=${encodeURIComponent(noteId)}&filename=${encodeURIComponent(filename)}${attachmentId ? `&attachmentId=${encodeURIComponent(attachmentId)}` : ""}${data === null ? "&reuse=1" : ""}`,
      {
        method: "POST",
        headers: {
          "Content-Type": "application/octet-stream",
          ...(syncOrigin ? { "X-Ygdria-Sync-Origin": syncOrigin } : {}),
        },
        body: data,
      },
    );
  }
  ensureTodayNote() {
    return this.request<NoteResponse>("/api/v1/notes/today/ensure", { method: "POST" });
  }
  updateNote(
    id: string,
    body: {
      importedUpdatedAt?: string;
      title?: string;
      type?: "text" | "code";
      content?: NoteContent;
      code?: string;
      codeLanguage?: string;
      tags?: string[];
      customProperties?: CustomProperties;
      contentCiphertext?: string;
      revisionIntervalMs?: number;
      expectedVersion: number;
    },
  ) {
    return this.request<NoteResponse>(`/api/v1/notes/${id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body),
    });
  }
  archiveNote(id: string, archived: boolean): Promise<{ archivedCount: number }> {
    return this.request<{ archivedCount: number }>(`/api/v1/notes/${id}/archive`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ archived }),
    });
  }
  archived() {
    return this.request<
      Array<{ id: string; title: string; archivedAt: number; updatedAt: string }>
    >("/api/v1/archived");
  }
  revisions(id: string) {
    return this.request<Array<{ id: string; contentHash: string; createdAt: string }>>(
      `/api/v1/notes/${id}/revisions`,
    );
  }
  restoreRevision(id: string, revisionId: string, expectedVersion: number) {
    return this.request<NoteResponse>(`/api/v1/notes/${id}/revisions/${revisionId}/restore`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ expectedVersion }),
    });
  }
  deleteNote(id: string) {
    return this.request<{ undoId: string }>(`/api/v1/notes/${id}`, { method: "DELETE" });
  }
  getTrashedNote(id: string) {
    return this.request<NoteResponse>(`/api/v1/trash/${id}`);
  }
  restoreNote(id: string) {
    return this.request<{ undoId: string }>(`/api/v1/notes/${id}/restore`, { method: "POST" });
  }
  purgeNote(id: string) {
    return this.request<{ attachmentStorageKeys: string[] }>(`/api/v1/notes/${id}/permanent`, {
      method: "DELETE",
    });
  }
  purgeTrash(before?: number) {
    const query = before === undefined ? "" : `?before=${encodeURIComponent(String(before))}`;
    return this.request<{ count: number; attachmentStorageKeys: string[] }>(
      `/api/v1/trash${query}`,
      {
        method: "DELETE",
      },
    );
  }
  clonePlacement(noteId: string, parentPlacementId: string) {
    return this.request<any>("/api/v1/placements", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ noteId, parentPlacementId }),
    });
  }
  movePlacement(id: string, parentPlacementId: string, position: number) {
    return this.request<{ ok: true }>(`/api/v1/placements/${id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ parentPlacementId, position }),
    });
  }
  movePlacements(placementIds: string[], parentPlacementId: string, position: number) {
    return this.request<{ ok: true }>("/api/v1/placements", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ placementIds, parentPlacementId, position }),
    });
  }
  etapiTreeRoots(input: { includeArchived?: boolean; limit?: number; cursor?: string } = {}) {
    return this.request<{ items: any[]; nextCursor: string | null }>(`/etapi/tree/roots?${this.etapiTreeParams(input)}`);
  }
  etapiTreeNode(placementId: string, input: { includeArchived?: boolean } = {}) {
    return this.request<any>(`/etapi/tree/nodes/${encodeURIComponent(placementId)}?${this.etapiTreeParams(input)}`);
  }
  etapiTreeChildren(placementId: string, input: { includeArchived?: boolean; limit?: number; cursor?: string } = {}) {
    return this.request<{ items: any[]; nextCursor: string | null }>(`/etapi/tree/nodes/${encodeURIComponent(placementId)}/children?${this.etapiTreeParams(input)}`);
  }
  etapiTreeSubtree(placementId: string, input: { includeArchived?: boolean; maxDepth?: number; maxNodes?: number } = {}) {
    return this.request<{ items: any[] }>(`/etapi/tree/nodes/${encodeURIComponent(placementId)}/subtree?${this.etapiTreeParams(input)}`);
  }
  etapiTreeResolve(input: { query: string; parentPlacementId?: string; includeArchived?: boolean; limit?: number }) {
    return this.request<{ items: any[] }>(`/etapi/tree/resolve?${this.etapiTreeParams(input)}`);
  }
  private etapiTreeParams(input: Record<string, string | number | boolean | undefined>) {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(input)) if (value !== undefined) params.set(key, String(value));
    return params;
  }
  etapiNote(id: string, format: "markdown" | "json" = "markdown") {
    return this.request<any>(`/etapi/notes/${id}?format=${format}`);
  }
  etapiSearch(input: { q?: string; tag?: string; placementId?: string; includeArchived?: boolean }) {
    const params = new URLSearchParams();
    if (input.q) params.set("q", input.q);
    if (input.tag) params.set("tag", input.tag);
    if (input.placementId) params.set("placementId", input.placementId);
    params.set("includeArchived", input.includeArchived ? "true" : "false");
    return this.request<{ items: any[] }>(`/etapi/search?${params}`);
  }
  etapiTags() {
    return this.request<{ items: Array<{ tag: string; count: number }> }>("/etapi/tags");
  }
  createEtapiNote(input: {
    title: string;
    parentPlacementId?: string;
    type?: "text" | "code";
    content?: string;
    tags?: string[];
  }) {
    return this.request<any>("/etapi/notes", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
    });
  }
  updateEtapiNote(
    id: string,
    input: {
      expectedVersion: number;
      title?: string;
      content?: string;
      tags?: string[];
      codeLanguage?: string;
    },
  ) {
    return this.request<any>(`/etapi/notes/${id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
    });
  }
  moveEtapiPlacement(id: string, parentPlacementId: string, position = 0) {
    return this.request<{ ok: true }>(`/etapi/placements/${id}`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ parentPlacementId, position }),
    });
  }
  patchEtapiContent(
    id: string,
    input: {
      expectedVersion: number;
      edits: Array<{ oldText: string; newText: string; expectedMatches?: number }>;
      dryRun?: boolean;
    },
  ) {
    return this.request<any>(`/etapi/notes/${id}/content`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(input),
    });
  }
  unusedAttachmentsCount() {
    return this.request<{ count: number }>("/api/v1/attachments/unused/count");
  }
  listAttachments() {
    return this.request<{
      attachments: Array<{
        id: string;
        filename: string;
        mimeType: string;
        size: number;
        createdAt: string;
        contentHash: string;
        referencingNotes: Array<{ id: string; title: string }>;
      }>;
      unusedCount: number;
    }>("/api/v1/attachments");
  }
  clearUnusedAttachments(scanOrphans = true) {
    const query = scanOrphans ? "" : "?scanOrphans=0";
    return this.request<{ count: number; attachmentStorageKeys: string[] }>(
      `/api/v1/attachments/unused${query}`,
      {
        method: "DELETE",
      },
    );
  }
  setProtected(
    id: string,
    payload:
      | { expectedVersion: number; protected: true; contentCiphertext: string }
      | { expectedVersion: number; protected: false; title: string; content: any; propertiesJson?: string },
  ) {
    return this.request<any>(`/api/v1/notes/${id}/protected`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  }
  protectedSession() {
    return this.request<{
      configured: boolean;
      salt: string | null;
      verifier: string | null;
      timeoutMs: number;
    }>("/api/v1/protected-session");
  }
  setupProtectedSession(
    salt: string,
    verifier: string,
    timeoutMs?: number,
    auth?: { accessSalt: string; srpSalt: string; verifier: string },
  ) {
    return this.request<{ configured: boolean }>("/api/v1/protected-session/setup", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ salt, verifier, timeoutMs, auth }),
    });
  }
  changeProtectedPassword(
    salt: string,
    verifier: string,
    timeoutMs: number,
    notes: Array<{ id: string; contentCiphertext: string; expectedVersion: number }>,
    auth?: { accessSalt: string; srpSalt: string; verifier: string },
    reauthToken?: string,
  ) {
    return this.request<{ configured: boolean; changedNotes: number; authReplaced: boolean }>(
      "/api/v1/protected-session/change-password",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ salt, verifier, timeoutMs, notes, auth, reauthToken }),
      },
    );
  }
  clearProtectedSession(reauthToken?: string) {
    return this.request<{ configured: boolean }>("/api/v1/protected-session/clear", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ reauthToken }),
    });
  }
  setProtectedSessionTimeout(timeoutMs: number) {
    return this.request<{ timeoutMs: number }>("/api/v1/protected-session", {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ timeoutMs }),
    });
  }
  maintainDatabase() {
    return this.request<{ id: string }>("/api/v1/maintenance/database", { method: "POST" });
  }
  listRelations(noteId: string) {
    return this.request<NoteRelations>("/api/v1/relations?noteId=" + encodeURIComponent(noteId), { method: "GET" });
  }
  graph() {
    return this.request<GraphData>("/api/v1/graph");
  }
  /** Start a maintenance task with optional FTS rebuild. */
  maintainDatabaseWithFts(rebuildFts = false) {
    return this.request<{ id: string }>(`/api/v1/maintenance/database?rebuildFts=${rebuildFts}`, {
      method: "POST",
    });
  }
  clearExcessRevisions(limit: number) {
    return this.request<{ count: number }>("/api/v1/revisions/cleanup", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ limit }),
    });
  }
  revisionContent(id: string, revisionId: string) {
    return this.request<{ content: NoteContent | string; missingAttachments: number; codeLanguage: string }>(
      `/api/v1/notes/${id}/revisions/${revisionId}`,
    );
  }
  /** Rebuild only the derived full-text index without running VACUUM. */
  rebuildSearchIndex() {
    return this.request<{ id: string }>("/api/v1/maintenance/search-index", { method: "POST" });
  }
  startHealthCheck() {
    return this.request<{ id: string }>("/api/v1/maintenance/health-check", { method: "POST" });
  }
  /** Query the current or last maintenance task status. */
  maintenanceStatus() {
    return this.request<{
      task: {
        kind: "maintenance" | "fts-rebuild" | "health-check";
        id: string;
        status: "queued" | "running" | "succeeded" | "failed";
        startedAt: number | null;
        completedAt: number | null;
        errorSummary: string | null;
        result: Record<string, unknown> | null;
      } | null;
    }>("/api/v1/maintenance/status");
  }
  /**
   * Capacity report for the sync change log, cursors, tombstones and the
   * durable attachment cleanup queue. Read-only.
   */
  syncMaintenanceStatus() {
    return this.request<{
      stats: SyncMaintenanceStats;
      lastRun: SyncMaintenanceStats | null;
      peers: Array<{
        peerId: string;
        lastAdvanceId: number;
        advancedAt: number;
        lastActiveAt: number;
        expired: boolean;
      }>;
    }>("/api/v1/maintenance/sync-status");
  }
  deletePlacement(id: string) {
    return this.request<{ undoId: string }>(`/api/v1/placements/${id}`, { method: "DELETE" });
  }
  undoPlacementDeletion(undoId: string) {
    return this.request<{ undoId: string }>(`/api/v1/placement-deletions/${undoId}/undo`, {
      method: "POST",
    });
  }
  search(q: string, includeArchived = false) {
    return this.request<SearchResult[]>(
      `/api/v1/search?q=${encodeURIComponent(q)}&includeArchived=${includeArchived}`,
    );
  }
  searchPage(input: NoteSearchQuery) {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(input)) {
      if (value !== undefined) params.set(key, String(value));
    }
    params.set("limit", String(input.limit ?? 30));
    return this.request<NoteSearchPage>(`/api/v1/search?${params}`);
  }
  tagStats(placementId?: string) {
    const query = placementId === undefined ? "" : "?placementId=" + encodeURIComponent(placementId);
    return this.request<Array<{ tag: string; count: number }>>("/api/v1/tags" + query);
  }
  history(limit = 200, includeArchived = false) {
    return this.request<
      Array<{ id: string; title: string; path: string[]; updatedAt: string; isTrashed: boolean }>
    >(`/api/v1/history?limit=${limit}&includeArchived=${includeArchived}`);
  }
  // --- Unified master-password authentication (SRP-6a) ---
  health() {
    return this.request<{
      status: string;
      bootstrapped: boolean;
      requiresDeviceAuth: boolean;
      authInitialized: boolean;
    }>("/api/v1/health", undefined, 8000);
  }
  /** Readiness probe: returns 200 when the server is fully operational. */
  ready() {
    return this.request<{ status: string; errors?: string[] }>("/api/v1/ready");
  }
  /** Public auth configuration: protocol/KDF versions and (when initialized)
   *  the salts needed by the client to derive accessSecret. No verifier or
   *  sensitive material is ever returned. */
  authConfig() {
    return this.request<{
      initialized: boolean;
      protocolVersion: string;
      kdfVersion: string;
      pbkdf2Iterations: number;
      accessSalt?: string;
      srpSalt?: string;
      accessSecretContext: string;
      srpUsername: string;
    }>("/api/v1/auth/config");
  }
  /** First-time initialization: submit the SRP registration record (accessSalt,
   *  srpSalt, verifier) AND the file-key material (fileSalt, fileVerifier),
   *  both derived locally from the SAME master password. The server writes them
   *  in one atomic transaction so the file password and the service-access
   *  password can never diverge. Never sends the password, accessSecret,
   *  fileKey, or any static hash. Returns the first device token. Can only
   *  succeed once; a second attempt returns 409. */
  initializeMasterPassword(
    accessSalt: string,
    srpSalt: string,
    verifier: string,
    fileSalt: string,
    fileVerifier: string,
    label: string,
  ) {
    return this.request<{ deviceId: string; deviceToken: string }>("/api/v1/devices/initialize", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ accessSalt, srpSalt, verifier, fileSalt, fileVerifier, label }),
    });
  }
  /** SRP login step 1: send the client public ephemeral, receive a one-time
   *  challenge (challengeId + server public ephemeral) and the SRP salt. */
  srpLoginChallenge(clientPublicEphemeral: string) {
    return this.request<{ challengeId: string; srpSalt: string; serverPublicEphemeral: string }>(
      "/api/v1/auth/login/challenge",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ clientPublicEphemeral }),
      },
    );
  }
  /** SRP login step 2: submit the one-time client proof. On success the server
   *  returns its proof (which the client MUST verify for mutual auth) and a
   *  freshly issued device token. The challenge is consumed regardless. */
  srpLoginVerify(
    challengeId: string,
    clientPublicEphemeral: string,
    clientSessionProof: string,
    label: string,
  ) {
    return this.request<{
      deviceId: string;
      deviceToken: string;
      serverSessionProof: string;
      reauthToken: string;
    }>("/api/v1/auth/login/verify", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ challengeId, clientPublicEphemeral, clientSessionProof, label }),
    });
  }
  pair(pairingToken: string, label: string) {
    return this.request<{ deviceId: string; deviceToken: string }>("/api/v1/devices/pair", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ pairingToken, label }),
    });
  }
  listDevices() {
    return this.request<
      Array<{ id: string; label: string; createdAt: number; lastActiveAt: number | null }>
    >("/api/v1/devices");
  }
  currentDevice() {
    return this.request<{
      id: string;
      label: string;
      createdAt: number;
      lastActiveAt: number | null;
    }>("/api/v1/devices/me", undefined, 8000);
  }
  createPairingToken(ttlMs?: number) {
    return this.request<{ pairingToken: string; expiresAt: number }>(
      "/api/v1/devices/pairing-token",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ ttlMs }),
      },
    );
  }
  getEtapiAccess() {
    return this.request<{enabled:boolean}>("/api/v1/etapi/access");
  }
  setEtapiAccess(enabled: boolean) {
    return this.request<{enabled:boolean}>("/api/v1/etapi/access", {
      method:"PATCH",headers:{"Content-Type":"application/json"},body:JSON.stringify({enabled}),
    });
  }
  revokeDevice(id: string) {
    return this.request<{ revoked: string }>(`/api/v1/devices/${id}`, { method: "DELETE" });
  }
  revokeAllDevices() {
    return this.request<{ revoked: number }>("/api/v1/devices/revoke-all", { method: "POST" });
  }
}
