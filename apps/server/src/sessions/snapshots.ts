import { SYNC_SNAPSHOT_EXPIRED } from "@ygdria/contracts";
import type { SyncRead } from "@ygdria/database/sync";
type SnapshotEntity = ReturnType<SyncRead["resolve"]>[number];
type SnapshotSession = {
  changes: SnapshotEntity[];
  notesById: Map<string, Record<string, unknown>>;
  maxChangeId: number;
  accessedAt: number;
  serializedBytes: number;
  deliveredUntil: number;
  generation: number;
  peer: string;
};
function expiredSnapshot() {
  return Object.assign(new Error("Sync snapshot expired; restart from the first page"), {
    statusCode: 409,
    code: SYNC_SNAPSHOT_EXPIRED,
  });
}

/**
 * Session-scoped snapshot cache. A snapshot session is anchored to a single
 * fullSnapshotChanges() result. The session outlives the cursor traversal
 * (cursor=0 → hasMore=false) so note bodies can still be served from the same
 * point-in-time; it is released when the client confirms the final cursor via
 * /sync/advance's snapshotSession, and otherwise expires after the idle TTL or
 * when the session-count or byte budget forces an eviction. Requesting
 * cursor=0 with the same session id therefore reuses the pinned snapshot
 * instead of observing a newer database state.
 */
export class SnapshotCache {
  private sessions = new Map<string, SnapshotSession>();
  private confirmed = new Map<string, { cursor: number; peer: string; time: number }>();
  private static SESSION_TTL_MS = 5 * 60 * 1000;
  private static MAX_SESSIONS = 2;
  constructor(private readonly options: { maxBytes?: number } = {}) {}

  get(sessionId: string) {
    this.evictStale();
    const session = this.sessions.get(sessionId);
    if (session) session.accessedAt = Date.now();
    return session;
  }

  confirm(sessionId: string, cursor: number, peer: string) {
    this.validate(sessionId, cursor, peer);
    this.release(sessionId);
    if (this.confirmed.size >= 128) this.confirmed.delete(this.confirmed.keys().next().value!);
    this.confirmed.set(sessionId, { cursor, peer, time: Date.now() });
  }

  validate(sessionId: string, cursor: number, peer: string) {
    const session = this.get(sessionId);
    if (!session) {
      const prior = this.confirmed.get(sessionId);
      if (prior && prior.peer === peer && prior.cursor === cursor) return;
      throw expiredSnapshot();
    }
    if (
      session.peer !== peer ||
      session.deliveredUntil !== session.changes.length ||
      session.maxChangeId !== cursor
    )
      throw Object.assign(new Error("Snapshot cursor has not been fully delivered"), {
        statusCode: 400,
      });
  }

  /** Capture the resolved entities, including note bodies, at session start.
   * Keeping only entity IDs is not sufficient: a later page could otherwise
   * observe a newer edit or a deletion made after the first page. */
  getOrCreate(
    sessionId: string,
    reader: SyncRead,
    allowCreate: boolean,
    peer: string,
  ): SnapshotSession {
    const existing = this.get(sessionId);
    if (existing) {
      if (existing.peer !== peer) throw expiredSnapshot();
      existing.accessedAt = Date.now();
      return existing;
    }
    if (!allowCreate) throw expiredSnapshot();
    this.evictStale();
    if (this.sessions.size >= SnapshotCache.MAX_SESSIONS) {
      const oldest = [...this.sessions.entries()].sort(
        (a, b) => a[1].accessedAt - b[1].accessedAt,
      )[0]?.[0];
      if (oldest) this.sessions.delete(oldest);
    }
    const { changes, maxChangeId, generation } = reader.capture();
    this.confirmed.delete(sessionId);
    const maxBytes = this.options.maxBytes ?? 256 * 1024 * 1024;
    // Include the two brackets and separators without building a second copy of the snapshot.
    let serializedBytes = 2 + Math.max(0, changes.length - 1);
    for (const change of changes) {
      serializedBytes += Buffer.byteLength(JSON.stringify(change));
      if (serializedBytes > maxBytes) break;
    }
    if (serializedBytes > maxBytes)
      throw Object.assign(new Error("Sync snapshot exceeds cache byte budget"), {
        statusCode: 413,
      });
    while (
      [...this.sessions.values()].reduce((total, item) => total + item.serializedBytes, 0) +
        serializedBytes >
      maxBytes
    ) {
      const oldest = [...this.sessions.entries()].sort(
        (a, b) => a[1].accessedAt - b[1].accessedAt,
      )[0];
      if (!oldest) break;
      this.sessions.delete(oldest[0]);
    }
    const notesById = new Map(
      changes
        .filter((change) => change.entityType === "note" && change.data)
        .map((change) => [change.entityId, change.data!]),
    );
    const session = {
      changes,
      notesById,
      maxChangeId,
      accessedAt: Date.now(),
      serializedBytes,
      deliveredUntil: 0,
      peer,
      generation,
    };
    this.sessions.set(sessionId, session);
    return session;
  }

  getNoteContents(sessionId: string, ids: readonly string[], hashes: readonly string[]) {
    const session = this.get(sessionId);
    if (!session) throw expiredSnapshot();
    const byId = session.notesById;
    const contents: Record<
      string,
      {
        contentData: string;
        contentCodec: string;
        contentSize: number;
        contentHash: string;
        plainText: string;
      } | null
    > = {};
    for (let index = 0; index < ids.length; index += 1) {
      const data = byId.get(ids[index]);
      if (!data || data.contentHash !== hashes[index] || typeof data.contentData !== "string") {
        contents[ids[index]] = null;
        continue;
      }
      contents[ids[index]] = {
        contentData: data.contentData as string,
        contentCodec: data.contentCodec as string,
        contentSize: data.contentSize as number,
        contentHash: data.contentHash as string,
        plainText: data.plainText as string,
      };
    }
    return contents;
  }

  /** Release a session so its memory can be reclaimed. Called when the
   * snapshot traversal is complete (hasMore=false). */
  release(sessionId: string) {
    this.sessions.delete(sessionId);
  }

  clear() {
    this.sessions.clear();
    this.confirmed.clear();
  }

  private evictStale() {
    const now = Date.now();
    for (const [id, receipt] of this.confirmed)
      if (now - receipt.time > SnapshotCache.SESSION_TTL_MS) this.confirmed.delete(id);
    for (const [id, session] of this.sessions) {
      if (now - session.accessedAt > SnapshotCache.SESSION_TTL_MS) this.sessions.delete(id);
    }
  }
}
