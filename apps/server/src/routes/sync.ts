import type { FastifyInstance, FastifyRequest } from "fastify";
import { Buffer } from "node:buffer";
import { createHmac, timingSafeEqual } from "node:crypto";
import {
  getCoalescedChangesSince,
  hasChangesAfter,
  getMaxChangeId,
  canResumeChangeLog,
  hasCompleteSyncHistory,
  hasLegacySyncPosition,
  isLocalSyncCursor,
  advanceCursor,
  getCursor,
  pruneChangeLog,
  touchPeerActivity,
  isPeerRebaselineRequired,
  markPeerSnapshotCompleted,
  canCompletePeerRebaseline,
  clearPeerRebaseline,
  type SqliteDatabase,
} from "@ygdria/database";
import { NotFoundError, type NoteService } from "@ygdria/domain";
import { validPeerId, cursorKey } from "../security/srp-sessions.js";
import { httpError, SyncRebaselineRequiredError } from "../http/errors.js";
import {
  resolveChangeEntities,
  fullSnapshotChanges,
  rebuildSyncBaseline,
  applySyncChanges,
  snapshotCache,
  type SyncEntityChange,
} from "../sync/helpers.js";

export interface SyncRouteDeps {
  notes: NoteService;
  sqlite: SqliteDatabase;
  attachmentRoot: string;
  /** Whether to record outbound sync changes for writes from this peer. */
  recordOutbound: (req: { headers: Record<string, string | string[] | undefined> }) => boolean;
}

export function registerSyncRoutes(app: FastifyInstance, deps: SyncRouteDeps) {
  const { sqlite, attachmentRoot, recordOutbound } = deps;
  function rejectIncremental(
    req: FastifyRequest,
    key: string,
    reason: "cursor-out-of-range" | "incomplete-history" | "peer-gated",
    cursor?: number,
    receipt?: "missing" | "invalid",
  ): never {
    const gate = sqlite.prepare("SELECT reason FROM sync_rebaseline_required WHERE peer_id=?")
      .pluck().get(key);
    const oldest = sqlite.prepare("SELECT MIN(id) FROM sync_change_log").pluck().get();
    app.log.warn({
      reqId: req.id,
      code: "SYNC_REBASELINE_REQUIRED",
      route: req.routeOptions.url,
      reason,
      gate,
      receipt,
      cursor,
      oldest,
      head: getMaxChangeId(sqlite),
    }, "Incremental sync refused");
    throw new SyncRebaselineRequiredError(key);
  }
  // A receipt proves a confirmed position across device logins. Authentication
  // and cursor ownership remain scoped to the current device.
  const receiptKey = sqlite
    .prepare("SELECT receipt_key FROM sync_metadata_state WHERE id=1")
    .pluck()
    .get() as Buffer;
  const cursorReceipt = (peer: string, cursor: number) =>
    createHmac("sha256", receiptKey).update(JSON.stringify([peer, cursor])).digest("hex");
  const compacted = () => Boolean((sqlite.prepare("SELECT tombstones_pruned value FROM sync_metadata_state WHERE id=1").get() as { value: number }).value);
  app.addHook("preHandler", async (req) => {
    if (req.device && req.url.startsWith("/api/v1/sync/") && compacted() && req.headers["x-ygdria-sync-protocol"] !== "2")
      throw httpError(426, "Sync client upgrade required: authoritative snapshot protocol 2");
  });
  app.post("/api/v1/sync/reconcile", async (req) => {
    if (req.device) throw httpError(403, "Snapshot reconciliation requires the local replica");
    const body = req.body as { peerId?: string; presentIds?: string[]; recoverySuffix?: string; generation?: number };
    if (!validPeerId(body?.peerId) || !Array.isArray(body.presentIds) || body.presentIds.length > 100_000 ||
        body.presentIds.some((id) => typeof id !== "string" || id.length > 2048) ||
        typeof body.recoverySuffix !== "string" || body.recoverySuffix.length > 80 ||
        !Number.isSafeInteger(body.generation ?? 0) || (body.generation ?? 0) < 0)
      throw httpError(400, "Invalid snapshot manifest");
    return deps.notes.reconcileRemoteNotes(body.peerId, body.presentIds, body.recoverySuffix, body.generation ?? 0);
  });

  /**
   * Incremental sync: return all changes since the given cursorId.
   * The response includes entity metadata only (no attachment binary data).
   * Use /api/v1/attachments/by-hash/:hash for binary content.
   */
  app.get("/api/v1/sync/changes", async (req) => {
    const query = req.query as { cursor?: string; limit?: string; maxBytes?: string; metadataOnly?: string; peerId?: string };
    const cursorId = Number(query.cursor ?? 0);
    if (!Number.isSafeInteger(cursorId) || cursorId < 0) throw httpError(400, "cursor must be a non-negative integer");
    // A gated peer must re-baseline from the snapshot; incremental pull is
    // refused until it confirms a fresh cursor. An unknown peer stays unknown.
    const peerId = query.peerId;
    const sourceKey = validPeerId(peerId) ? cursorKey(req.device?.id, peerId) : undefined;
    if (sourceKey) {
      if (isPeerRebaselineRequired(sqlite, sourceKey))
        rejectIncremental(req, sourceKey, "peer-gated", cursorId);
      if (req.device && !canResumeChangeLog(sqlite, cursorId))
        rejectIncremental(req, sourceKey, "cursor-out-of-range", cursorId);
      touchPeerActivity(sqlite, sourceKey);
    }
    const requestedLimit = Number(query.limit ?? 200);
    const requestedMaxBytes = Number(query.maxBytes ?? 4 * 1024 * 1024);
    const limit = Number.isSafeInteger(requestedLimit) ? Math.min(Math.max(requestedLimit, 1), 500) : 200;
    const maxBytes = Number.isSafeInteger(requestedMaxBytes)
      ? Math.min(Math.max(requestedMaxBytes, 64 * 1024), 16 * 1024 * 1024)
      : 4 * 1024 * 1024;
    const pending = getCoalescedChangesSince(sqlite, cursorId, limit, sourceKey);
    const resolved = await resolveChangeEntities(sqlite, attachmentRoot, pending, query.metadataOnly !== "1");
    const maxChangeId = getMaxChangeId(sqlite);
    const { count } = sqlite
      .prepare("SELECT COUNT(*) count FROM sync_change_log WHERE id>? AND id<=?")
      .get(cursorId, pending.at(-1)?.id ?? cursorId) as { count: number };
    const coalescedChanges = Math.max(0, count - pending.length);
    const serializedChanges = resolved.map((change) => Buffer.byteLength(JSON.stringify(change)));
    const serializedResponseBytes = (
      changesBytes: number,
      changeCount: number,
      cursor: number,
      hasMore: boolean,
    ) => {
      // This mirrors JSON.stringify(response)'s property order below. The
      // byte count includes its own numeric field, so converge on that value
      // without serializing every candidate response in the batching loop.
      const fixedBytes =
        Buffer.byteLength(`{"cursor":${cursor},"hasMore":${hasMore},"changes":[`) +
        changesBytes +
        Buffer.byteLength(
          `],"maxChangeId":${maxChangeId},"stats":{"serializedBytes":,"returnedEntities":${changeCount},"coalescedChanges":${coalescedChanges}}}`,
        );
      let serializedBytes = 0;
      for (let index = 0; index < 3; index += 1)
        serializedBytes = fixedBytes + Buffer.byteLength(String(serializedBytes));
      return serializedBytes;
    };
    const makeResponse = (cursor: number, changes: typeof resolved, serializedBytes: number, hasMore: boolean) => {
      const response = {
        cursor,
        hasMore,
        changes,
        maxChangeId,
        stats: { serializedBytes, returnedEntities: changes.length, coalescedChanges },
      };
      return response;
    };
    const entityChanges: typeof resolved = [];
    let changesBytes = 0;
    let hasMore = hasChangesAfter(sqlite, cursorId, sourceKey);
    for (let index = 0; index < resolved.length; index += 1) {
      const change = resolved[index];
      const candidateBytes = changesBytes + (entityChanges.length > 0 ? 1 : 0) + serializedChanges[index];
      const candidateHasMore = index < resolved.length - 1 || hasChangesAfter(sqlite, change.changeId, sourceKey);
      const candidateSize = serializedResponseBytes(candidateBytes, index + 1, change.changeId, candidateHasMore);
      if (entityChanges.length > 0 && candidateSize > maxBytes) break;
      entityChanges.push(change);
      changesBytes = candidateBytes;
      hasMore = candidateHasMore;
    }
    // When self-pushed entries sit at or after the last returned non-self row
    // with no remaining foreign changes behind them, advance the cursor to
    // maxChangeId so the peer skips its own echo in a single empty/tail response.
    const lastEntityId = entityChanges.at(-1)?.changeId ?? cursorId;
    const responseCursor =
      !hasMore && sourceKey && maxChangeId > lastEntityId ? maxChangeId : lastEntityId;
    const response = makeResponse(
      responseCursor,
      entityChanges,
      serializedResponseBytes(changesBytes, entityChanges.length, responseCursor, hasMore),
      hasMore,
    );
    req.log.info({ syncBatch: "pull", entities: entityChanges.length, serializedBytes: response.stats.serializedBytes, coalescedChanges, cursor: response.cursor }, "prepared sync batch");
    return response;
  });

  /** A full-state fallback for a new local database. Unlike the incremental
   * change log, this remains available after old log rows are pruned.
   * Uses a session-scoped cache so the full table scan is only performed once
   * per snapshot session rather than on every page. */
  app.get("/api/v1/sync/snapshot", async (req) => {
    const query = req.query as { cursor?: string; limit?: string; metadataOnly?: string; peerId?: string; session?: string };
    const cursor = Number(query.cursor ?? 0);
    const requestedLimit = Number(query.limit ?? 200);
    if (!Number.isSafeInteger(cursor) || cursor < 0) throw httpError(400, "cursor must be a non-negative integer");
    if (validPeerId(query.peerId)) touchPeerActivity(sqlite, cursorKey(req.device?.id, query.peerId));
    const limit = Number.isSafeInteger(requestedLimit) ? Math.min(Math.max(requestedLimit, 1), 500) : 200;
    // Use session-scoped cache: the client provides a session id that pins
    // the full snapshot to a single point-in-time. On the first page
    // (cursor=0, no session) a new session is created; subsequent pages
    // reuse the cached result. Release only after the client applies the last page.
    const sessionId = query.session;
    if (sessionId && !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(sessionId))
      throw httpError(400, "session must be a UUID");
    const session = sessionId ? snapshotCache.getOrCreate(sessionId, sqlite, attachmentRoot, cursor === 0) : undefined;
    const all = session ? session.changes : fullSnapshotChanges(sqlite);
    const page = all.slice(cursor, cursor + limit);
    // The session stores the fully resolved state at its start. Metadata-only
    // responses omit bodies without re-reading mutable database rows.
    const changes = session
      ? (page as ReturnType<typeof resolveChangeEntities>).map((change) => {
          if (query.metadataOnly !== "1" || change.entityType !== "note" || !change.data) return change;
          const { contentData: _contentData, plainText: _plainText, ...data } = change.data;
          return { ...change, data };
        })
      : await resolveChangeEntities(sqlite, attachmentRoot, page as ReturnType<typeof fullSnapshotChanges>, query.metadataOnly !== "1");
    const nextCursor = cursor + changes.length;
    const hasMore = nextCursor < all.length;
    const maxChangeId = session?.maxChangeId ?? getMaxChangeId(sqlite);
    if (req.device && compacted() && validPeerId(query.peerId)) {
      const key = cursorKey(req.device.id, query.peerId);
      if (!getCursor(sqlite, key))
        sqlite.prepare("INSERT OR IGNORE INTO sync_rebaseline_required(peer_id,reason,created_at) VALUES(?,'unknown-peer',?)").run(key, Date.now());
    }
    if (!hasMore) {
      if (session) session.delivered = true;
      if (validPeerId(query.peerId))
        markPeerSnapshotCompleted(sqlite, cursorKey(req.device?.id, query.peerId), maxChangeId);
    }
    const { generation } = sqlite.prepare("SELECT generation FROM sync_metadata_state WHERE id=1").get() as { generation: number };
    return { cursor: nextCursor, hasMore, changes, maxChangeId, authoritative: true, generation };
  });

  app.get("/api/v1/sync/notes/:id/content", async (req) => {
    const { id } = req.params as { id: string };
    const { hash, session } = req.query as { hash?: string; session?: string };
    if (session) {
      const content = snapshotCache.getNoteContents(session, [id], [hash ?? ""]);
      if (!content?.[id]) throw new NotFoundError("Snapshot note content version not found");
      return content[id];
    }
    const row = sqlite.prepare("SELECT content_data contentData,content_codec contentCodec,content_size contentSize,content_hash contentHash,plain_text plainText FROM notes WHERE id=?").get(id) as { contentData: Buffer; contentCodec: string; contentSize: number; contentHash: string; plainText: string } | undefined;
    if (!row || (hash && row.contentHash !== hash)) throw new NotFoundError("Note content version not found");
    return { ...row, contentData: Buffer.from(row.contentData).toString("base64") };
  });

  /** Batch fetch note contents. Accepts a list of {id, hash} pairs and returns
   * matching content records. Enforces per-request size limits: at most 100
   * notes and 16 MiB total response payload. */
  app.post("/api/v1/sync/notes/content/batch", { bodyLimit: 64 * 1024 }, async (req) => {
    const body = req.body as { ids?: string[]; hashes?: string[]; session?: string };
    if (!Array.isArray(body.ids) || body.ids.length === 0) throw httpError(400, "ids must be a non-empty array");
    if (body.ids.length > 100) throw httpError(400, "ids must contain at most 100 entries");
    if (!Array.isArray(body.hashes) || body.hashes.length !== body.ids.length)
      throw httpError(400, "hashes must match ids length");
    const cachedContents = body.session ? snapshotCache.getNoteContents(body.session, body.ids, body.hashes) : undefined;
    const params = body.ids.map(() => "?");
    const rows = cachedContents ? [] : sqlite
      .prepare(`SELECT id,content_data contentData,content_codec contentCodec,content_size contentSize,content_hash contentHash,plain_text plainText FROM notes WHERE id IN (${params.join(",")})`)
      .all(...body.ids) as Array<{ id: string; contentData: Buffer; contentCodec: string; contentSize: number; contentHash: string; plainText: string }>;
    const rowMap = new Map(rows.map((r) => [r.id, r]));
    const contents: Record<string, { contentData: string; contentCodec: string; contentSize: number; contentHash: string; plainText: string } | null> = {};
    const MAX_BYTES = 16 * 1024 * 1024;
    let totalBytes = 0;
    for (let i = 0; i < body.ids.length; i++) {
      const id = body.ids[i];
      const hash = body.hashes[i];
      const cached = cachedContents?.[id];
      const row = rowMap.get(id);
      if (cached) {
        const candidateBytes = totalBytes + Buffer.byteLength(JSON.stringify(cached));
        if (candidateBytes <= MAX_BYTES) {
          totalBytes = candidateBytes;
          contents[id] = cached;
        } else contents[id] = null;
        continue;
      }
      if (!row || (hash && row.contentHash !== hash)) {
        contents[id] = null;
        continue;
      }
      const candidate = {
        contentData: Buffer.from(row.contentData).toString("base64"),
        contentCodec: row.contentCodec,
        contentSize: row.contentSize,
        contentHash: row.contentHash,
        plainText: row.plainText,
      };
      const candidateBytes = totalBytes + Buffer.byteLength(JSON.stringify(candidate));
      if (candidateBytes > MAX_BYTES) {
        contents[id] = null;
        continue;
      }
      totalBytes = candidateBytes;
      contents[id] = candidate;
    }
    return { contents, truncated: body.ids.some((id) => !(id in contents) || contents[id] === null) };
  });

  app.get("/api/v1/sync/notes/:id/content/blob", async (req, reply) => {
    const { id } = req.params as { id: string };
    const hash = (req.query as { hash?: string }).hash;
    const row = sqlite
      .prepare("SELECT content_data contentData,content_codec contentCodec,content_size contentSize,content_hash contentHash FROM notes WHERE id=?")
      .get(id) as { contentData: Buffer; contentCodec: string; contentSize: number; contentHash: string } | undefined;
    if (!row || (hash && row.contentHash !== hash)) throw new NotFoundError("Note content version not found");
    const total = row.contentData.byteLength;
    let start = 0;
    let end = Math.max(0, total - 1);
    const range = req.headers.range?.match(/^bytes=(\d+)-(\d*)$/);
    if (range) {
      start = Number(range[1]);
      end = range[2] ? Math.min(Number(range[2]), total - 1) : total - 1;
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || start > end || start >= total) {
        reply.header("Content-Range", `bytes */${total}`);
        return reply.code(416).send();
      }
      reply.code(206).header("Content-Range", `bytes ${start}-${end}/${total}`);
    }
    reply
      .type("application/octet-stream")
      .header("Accept-Ranges", "bytes")
      .header("ETag", `"${row.contentHash}"`)
      .header("X-Content-Codec", row.contentCodec)
      .header("X-Content-Size", row.contentSize)
      .header("X-Content-Hash", row.contentHash)
      .header("Content-Length", total === 0 ? 0 : end - start + 1);
    return row.contentData.subarray(start, end + 1);
  });

  /**
   * Advance a peer's sync cursor. After the client has confirmed it has
   * downloaded all attachments referenced by changes up to cursorId, it
   * calls this to advance the cursor. On interruption, the client can
   * restart from the last advanced cursor.
   */
  app.post("/api/v1/sync/advance", async (req) => {
    const body = req.body as {
      peerId?: string;
      cursor?: number;
      snapshotSession?: string;
      receipt?: string;
    };
    const cursor = Number(body.cursor ?? NaN);
    if (!validPeerId(body.peerId) || !Number.isSafeInteger(cursor) || cursor < 0)
      throw httpError(400, "peerId and cursor (non-negative integer) are required");
    const key = cursorKey(req.device?.id, body.peerId);
    if (req.device && !canResumeChangeLog(sqlite, cursor))
      rejectIncremental(req, key, "cursor-out-of-range", cursor);
    const receipt = req.device ? cursorReceipt(body.peerId, cursor) : undefined;
    const validReceipt =
      receipt !== undefined &&
      typeof body.receipt === "string" &&
      /^[a-f0-9]{64}$/.test(body.receipt) &&
      timingSafeEqual(Buffer.from(receipt), Buffer.from(body.receipt));
    const unknown = req.device && !getCursor(sqlite, key);
    const confirmed =
      validReceipt ||
      (unknown && body.receipt === undefined && hasLegacySyncPosition(sqlite, body.peerId, cursor));
    if (confirmed && unknown && !hasCompleteSyncHistory(sqlite, cursor))
      rejectIncremental(req, key, "incomplete-history", cursor);
    if (!confirmed && unknown && compacted())
      sqlite.prepare("INSERT OR IGNORE INTO sync_rebaseline_required(peer_id,reason,created_at) VALUES(?,'unknown-peer',?)").run(key, Date.now());
    if (
      !confirmed &&
      !isLocalSyncCursor(key) &&
      isPeerRebaselineRequired(sqlite, key) &&
      !canCompletePeerRebaseline(sqlite, key, cursor)
    ) rejectIncremental(req, key, "peer-gated", cursor, body.receipt === undefined ? "missing" : "invalid");
    if (body.snapshotSession) snapshotCache.confirm(body.snapshotSession, cursor);
    const result = advanceCursor(sqlite, key, cursor);
    clearPeerRebaseline(sqlite, key);
    pruneChangeLog(sqlite);
    return { ...result, peerId: body.peerId, receipt };
  });

  /**
   * Get a peer's cursor state.
   *
   * Reading the cursor is itself proof that the peer is still participating, so
   * it refreshes the liveness timestamp. Without this, a device that is fully
   * caught up — and therefore never calls /advance — would eventually look
   * abandoned and be pushed back onto the snapshot baseline for no reason.
   * A missing cursor is left missing: an unknown peer must still re-baseline.
   */
  app.get("/api/v1/sync/cursor", async (req) => {
    const peerId = (req.query as { peerId?: string }).peerId;
    if (!validPeerId(peerId)) throw httpError(400, "peerId is required");
    const key = cursorKey(req.device?.id, peerId);
    // Older builds could gate local in:/out: positions. Those positions have
    // no peer snapshot to acknowledge at this endpoint.
    if (!isLocalSyncCursor(key) && isPeerRebaselineRequired(sqlite, key))
      rejectIncremental(req, key, "peer-gated");
    touchPeerActivity(sqlite, key);
    const cursor = getCursor(sqlite, key);
    return cursor
      ? { ...cursor, peerId }
      : { peerId, lastAdvanceId: 0, advancedAt: null, lastActiveAt: null };
  });

  /**
   * Re-record current state for a newly initialized peer. This is needed when
   * a user migrates to a blank server at an address that previously had sync
   * cursors: the old incremental log may already have been pruned.
   */
  app.post("/api/v1/sync/rebuild", async () => rebuildSyncBaseline(sqlite));

  /** Apply a peer's metadata changes using last-write-wins timestamps. Binary
   * attachments are deliberately transferred separately by hash. */
  app.post("/api/v1/sync/push", { bodyLimit: 16 * 1024 * 1024 }, async (req) => {
    const body = req.body as { changes?: SyncEntityChange[]; peerId?: string; sourcePeer?: string };
    if (!Array.isArray(body?.changes) || body.changes.length > 500)
      throw httpError(400, "changes must contain at most 500 entries");
    if (Buffer.byteLength(JSON.stringify(body)) > 16 * 1024 * 1024)
      throw httpError(413, "sync push payload exceeds 16 MiB");
    // A gated peer may not write incremental changes: its old cursor position is
    // gone, so accepting a push would let it seed stale state. It must snapshot
    // first. An unknown peer is simply ignored for liveness (no cursor created).
    const peerId = body.peerId;
    const sourceKey = validPeerId(peerId) ? cursorKey(req.device?.id, peerId) : undefined;
    if (sourceKey) {
      if (req.device && compacted() && !getCursor(sqlite, sourceKey))
        sqlite.prepare("INSERT OR IGNORE INTO sync_rebaseline_required(peer_id,reason,created_at) VALUES(?,'unknown-peer',?)").run(sourceKey, Date.now());
      if (isPeerRebaselineRequired(sqlite, sourceKey)) rejectIncremental(req, sourceKey, "peer-gated");
      touchPeerActivity(sqlite, sourceKey);
    }
    const serializedBytes = Buffer.byteLength(JSON.stringify(body));
    const { applied, rejected } = applySyncChanges(sqlite, body.changes, recordOutbound(req), sourceKey);
    if (!req.device && validPeerId(body.sourcePeer)) {
      const remember = sqlite.prepare("INSERT INTO sync_peer_objects(peer_id,entity_id) SELECT ?,? WHERE EXISTS(SELECT 1 FROM notes WHERE id=?) ON CONFLICT(peer_id,entity_id) DO UPDATE SET pending_generation=NULL");
      for (const change of body.changes)
        if (change.entityType === "note" && change.changeKind !== "deleted")
          remember.run(body.sourcePeer, change.entityId, change.entityId);
    }
    req.log.info({ syncBatch: "push", entities: body.changes.length, serializedBytes, applied, rejected: rejected.length }, "applied sync batch");
    return { applied, rejected };
  });
}
