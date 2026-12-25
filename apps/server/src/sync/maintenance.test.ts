/**
 * HTTP-level guarantees for sync data maintenance.
 *
 * These cover the contract the clients actually depend on: a peer that has no
 * cursor is told to re-baseline, a peer that only reads is still counted as
 * alive, and the snapshot endpoint keeps returning full state after the
 * incremental log has been pruned away.
 */

import { SYNC_REBASELINE_REQUIRED } from "@ygdria/contracts";
import {
  createDatabase,
  expireInactivePeers,
  getCursor,
  isPeerRebaselineRequired,
  type SqliteDatabase,
} from "@ygdria/database";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { buildApp } from "../host/index.js";

describe("sync maintenance endpoints", () => {
  let app: any;
  beforeAll(async () => {
    app = buildApp({ databaseUrl: ":memory:" });
  });
  afterAll(() => app.close());

  // REQ-037
  it("tells an unknown peer to re-baseline instead of inventing a cursor", async () => {
    const res = await app.inject({ method: "GET", url: "/api/v1/sync/cursor?peerId=never-seen" });

    // advancedAt === null is the existing signal the web client uses to switch
    // from /sync/changes to /sync/snapshot.
    expect(res.json()).toMatchObject({
      peerId: "never-seen",
      lastAdvanceId: 0,
      advancedAt: null,
      lastActiveAt: null,
    });
    // Reading a cursor must not create one.
    const status = await app.inject({ method: "GET", url: "/api/v1/maintenance/sync-status" });
    expect(status.json().peers.some((p: any) => p.peerId === "never-seen")).toBe(false);
  });

  // REQ-100
  it("records liveness when a peer advances and when it merely reads", async () => {
    const head = (await app.inject({ method: "GET", url: "/api/v1/sync/changes?cursor=0" })).json()
      .maxChangeId;
    const advanced = await app.inject({
      method: "POST",
      url: "/api/v1/sync/advance",
      payload: { peerId: "desktop", cursor: head },
    });
    expect(advanced.json()).toMatchObject({ peerId: "desktop", lastAdvanceId: head });
    expect(advanced.json().lastActiveAt).toBeGreaterThan(0);

    const cursor = (
      await app.inject({ method: "GET", url: "/api/v1/sync/cursor?peerId=desktop" })
    ).json();
    expect(cursor).toMatchObject({ peerId: "desktop", lastAdvanceId: head });
    // A caught-up device never advances again; reading is what keeps it alive.
    expect(cursor.lastActiveAt).toBeGreaterThanOrEqual(cursor.advancedAt);
  });

  // REQ-106
  it("keeps the snapshot baseline complete after the change log is pruned", async () => {
    const note = (
      await app.inject({
        method: "POST",
        url: "/api/v1/notes",
        payload: { title: "Survives pruning" },
      })
    ).json();

    // A single peer that is fully caught up lets /advance prune the whole log.
    const head = (await app.inject({ method: "GET", url: "/api/v1/sync/changes?cursor=0" })).json()
      .maxChangeId;
    await app.inject({
      method: "POST",
      url: "/api/v1/sync/advance",
      payload: { peerId: "desktop", cursor: head },
    });

    const incremental = (
      await app.inject({ method: "GET", url: "/api/v1/sync/changes?cursor=0" })
    ).json();
    expect(incremental.changes).toHaveLength(0);

    // Offline recovery is untouched: the note is still reachable in full.
    const snapshot = (
      await app.inject({
        method: "GET",
        url: "/api/v1/sync/snapshot?cursor=0&limit=500&metadataOnly=1",
      })
    ).json();
    expect(
      snapshot.changes.some((c: any) => c.entityType === "note" && c.entityId === note.id),
    ).toBe(true);
  });

  // REQ-107
  it("reports capacity and peer state read-only", async () => {
    const before = (
      await app.inject({ method: "GET", url: "/api/v1/maintenance/sync-status" })
    ).json();

    expect(before.stats).toMatchObject({
      changeLog: expect.any(Object),
      tombstones: expect.any(Object),
      peers: expect.any(Object),
      storageCleanupJobs: expect.any(Object),
      database: expect.any(Object),
    });
    expect(before.stats.thresholds.peerMaxInactiveMs).toBeGreaterThan(0);
    expect(before.stats.warnings).toEqual([]);
    const desktop = before.peers.find((p: any) => p.peerId === "desktop");
    expect(desktop).toMatchObject({ expired: false });

    // Calling it again changes nothing.
    const after = (
      await app.inject({ method: "GET", url: "/api/v1/maintenance/sync-status" })
    ).json();
    expect(after.stats.changeLog.rows).toBe(before.stats.changeLog.rows);
    expect(after.peers).toHaveLength(before.peers.length);
  });

  // REQ-107
  it("exposes the last maintenance run once the runner has executed", async () => {
    const started = await app.inject({ method: "POST", url: "/api/v1/maintenance/database" });
    expect(started.statusCode).toBe(200);
    // The in-memory runner defers to the next event-loop turn.
    await new Promise((resolve) => setImmediate(resolve));
    await new Promise((resolve) => setImmediate(resolve));

    const task = (await app.inject({ method: "GET", url: "/api/v1/maintenance/status" })).json()
      .task;
    expect(task.status).toBe("succeeded");
    expect(task.result).toMatchObject({
      expiredSyncPeers: 0,
      removedTombstones: expect.any(Number),
      removedStorageCleanupJobs: expect.any(Number),
      syncWarnings: [],
    });

    const status = (
      await app.inject({ method: "GET", url: "/api/v1/maintenance/sync-status" })
    ).json();
    expect(status.lastRun).not.toBeNull();
    expect(status.lastRun.capturedAt).toBeGreaterThan(0);
    // The active peer kept its cursor through a full maintenance pass.
    expect(status.peers.some((p: any) => p.peerId === "desktop")).toBe(true);
  });
});

/**
 * Peer liveness and the re-baseline gate, end to end over HTTP.
 *
 * A file-backed database lets the test open a second connection and play the
 * part of time passing (backdating a peer's activity) and of the nightly
 * maintenance pass, without waiting ninety days.
 */
describe("peer liveness and the re-baseline gate", () => {
  const DAY = 24 * 60 * 60 * 1000;
  let dir: string;
  let app: any;
  let db: SqliteDatabase;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "ygdria-sync-gate-"));
    app = buildApp({ databaseUrl: join(dir, "gate.db") });
    db = createDatabase(join(dir, "gate.db")).sqlite;
  });
  afterAll(async () => {
    db.close();
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  });

  /** Pretend the peer has said nothing for `ms`. */
  const silence = (peerId: string, ms: number) => {
    const at = Date.now() - ms;
    db.prepare("UPDATE sync_cursors SET advanced_at=?,last_active_at=? WHERE peer_id=?").run(
      at,
      at,
      peerId,
    );
  };
  const register = async (peerId: string, cursor = 0) =>
    app.inject({ method: "POST", url: "/api/v1/sync/advance", payload: { peerId, cursor } });
  const head = async () =>
    (
      await app.inject({ method: "GET", url: "/api/v1/sync/changes?cursor=0&metadataOnly=1" })
    ).json().maxChangeId;

  // REQ-100
  it("keeps a pull-only peer alive", async () => {
    await register("puller", await head());
    silence("puller", 200 * DAY);

    const res = await app.inject({
      method: "GET",
      url: "/api/v1/sync/changes?cursor=0&metadataOnly=1&peerId=puller",
    });

    expect(res.statusCode).toBe(200);
    // A device that is permanently up to date never calls /advance. Pulling is
    // what proves it is alive, so it must not be expired for being quiet.
    expect(getCursor(db, "puller")!.lastActiveAt).toBeGreaterThan(Date.now() - 60_000);
    expect(expireInactivePeers(db, { maxInactiveMs: 90 * DAY })).toEqual([]);
    expect(getCursor(db, "puller")).not.toBeNull();
  });

  // REQ-100
  it("keeps a push-only peer alive", async () => {
    await register("pusher", await head());
    silence("pusher", 200 * DAY);

    const res = await app.inject({
      method: "POST",
      url: "/api/v1/sync/push",
      payload: { changes: [], peerId: "pusher" },
    });

    expect(res.statusCode).toBe(200);
    expect(getCursor(db, "pusher")!.lastActiveAt).toBeGreaterThan(Date.now() - 60_000);
    expect(expireInactivePeers(db, { maxInactiveMs: 90 * DAY })).toEqual([]);
  });

  // REQ-100
  it("keeps a peer alive that only reads its cursor or the snapshot", async () => {
    await register("reader", await head());

    silence("reader", 200 * DAY);
    expect(
      (await app.inject({ method: "GET", url: "/api/v1/sync/cursor?peerId=reader" })).statusCode,
    ).toBe(200);
    expect(getCursor(db, "reader")!.lastActiveAt).toBeGreaterThan(Date.now() - 60_000);

    silence("reader", 200 * DAY);
    const snapshot = await app.inject({
      method: "GET",
      url: "/api/v1/sync/snapshot?cursor=0&limit=1&metadataOnly=1&peerId=reader",
    });
    expect(snapshot.statusCode).toBe(200);
    expect(getCursor(db, "reader")!.lastActiveAt).toBeGreaterThan(Date.now() - 60_000);

    expect(expireInactivePeers(db, { maxInactiveMs: 90 * DAY })).toEqual([]);
  });

  // REQ-037
  it("still refuses to invent a cursor for an unknown or unnamed peer", async () => {
    const anonymous = await app.inject({
      method: "GET",
      url: "/api/v1/sync/changes?cursor=0&metadataOnly=1",
    });
    expect(anonymous.statusCode).toBe(200);
    const unknown = await app.inject({
      method: "GET",
      url: "/api/v1/sync/changes?cursor=0&metadataOnly=1&peerId=stranger",
    });
    expect(unknown.statusCode).toBe(200);

    expect(getCursor(db, "stranger")).toBeNull();
    // Missing peerId keeps its existing validation on the endpoints that
    // require it.
    expect((await app.inject({ method: "GET", url: "/api/v1/sync/cursor" })).statusCode).toBe(400);
  });

  // REQ-100
  it("gates a peer that has gone silent past the expiry window", async () => {
    await register("gated", await head());
    silence("gated", 400 * DAY);

    expect(expireInactivePeers(db, { maxInactiveMs: 90 * DAY })).toEqual(["gated"]);
    expect(isPeerRebaselineRequired(db, "gated")).toBe(true);

    // The gate is visible to operators even though the cursor row is gone.
    const status = (
      await app.inject({ method: "GET", url: "/api/v1/maintenance/sync-status" })
    ).json();
    expect(status.peers).toContainEqual(
      expect.objectContaining({ peerId: "gated", expired: true, rebaselineRequired: true }),
    );
    expect(status.stats.peers.rebaselineRequired).toBe(1);
  });

  // REQ-147
  it("refuses an incremental pull from a gated peer", async () => {
    const log = vi.spyOn(app.log, "warn");
    const res = await app.inject({
      method: "GET",
      url: "/api/v1/sync/changes?cursor=0&peerId=gated",
    });

    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe(SYNC_REBASELINE_REQUIRED);
    expect(log).toHaveBeenCalledWith(
      expect.objectContaining({
        route: "/api/v1/sync/changes",
        reason: "peer-gated",
        gate: "peer-inactive-or-stalled",
        cursor: 0,
        head: expect.any(Number),
      }),
      "Incremental sync refused",
    );
    log.mockRestore();
  });

  // REQ-037
  it("refuses a push from a gated peer, so it cannot seed stale state", async () => {
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/sync/push",
      payload: {
        peerId: "gated",
        changes: [
          {
            entityType: "setting",
            entityId: "gated-write",
            changeKind: "updated",
            data: { key: "gated-write", value: "stale", updatedAt: Date.now() },
          },
        ],
      },
    });

    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe(SYNC_REBASELINE_REQUIRED);
    expect(db.prepare("SELECT COUNT(*) c FROM settings WHERE key='gated-write'").get()).toEqual({
      c: 0,
    });
  });

  // REQ-147
  it("tells a gated peer to re-baseline as soon as it reads its cursor", async () => {
    const res = await app.inject({ method: "GET", url: "/api/v1/sync/cursor?peerId=gated" });

    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe(SYNC_REBASELINE_REQUIRED);
  });

  // REQ-037
  it("lets a gated peer rebuild from the snapshot and resume incremental sync", async () => {
    // The snapshot is the one path that stays open: it is the way out.
    const snapshot = await app.inject({
      method: "GET",
      url: "/api/v1/sync/snapshot?cursor=0&limit=500&metadataOnly=1&peerId=gated",
    });
    expect(snapshot.statusCode).toBe(200);
    // Downloading is not finishing: the gate holds until the cursor is confirmed.
    expect(isPeerRebaselineRequired(db, "gated")).toBe(true);

    const confirmed = await app.inject({
      method: "POST",
      url: "/api/v1/sync/advance",
      payload: { peerId: "gated", cursor: snapshot.json().maxChangeId },
    });
    expect(confirmed.statusCode).toBe(200);
    expect(isPeerRebaselineRequired(db, "gated")).toBe(false);

    // Normal incremental sync is back, on a fresh cursor at the snapshot head.
    expect(
      (
        await app.inject({
          method: "GET",
          url: "/api/v1/sync/changes?cursor=0&metadataOnly=1&peerId=gated",
        })
      ).statusCode,
    ).toBe(200);
    const cursor = await app.inject({ method: "GET", url: "/api/v1/sync/cursor?peerId=gated" });
    expect(cursor.statusCode).toBe(200);
    expect(cursor.json()).toMatchObject({
      peerId: "gated",
      lastAdvanceId: snapshot.json().maxChangeId,
    });
  });

  // REQ-037
  it("does not let a gated peer bypass the snapshot with /advance", async () => {
    await register("forged", await head());
    silence("forged", 400 * DAY);
    expect(expireInactivePeers(db, { maxInactiveMs: 90 * DAY })).toEqual(["forged"]);

    const res = await app.inject({
      method: "POST",
      url: "/api/v1/sync/advance",
      payload: { peerId: "forged", cursor: await head() },
    });

    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe(SYNC_REBASELINE_REQUIRED);
    expect(isPeerRebaselineRequired(db, "forged")).toBe(true);
  });

  // REQ-106、REQ-191
  it("never resurrects a permanently deleted note, even from an unidentified peer", async () => {
    const note = (
      await app.inject({ method: "POST", url: "/api/v1/notes", payload: { title: "Doomed" } })
    ).json();
    // Capture the note exactly as a peer would have replicated it, then age it
    // so the copy is unambiguously older than the deletion.
    const pulled = (
      await app.inject({ method: "GET", url: "/api/v1/sync/changes?cursor=0&limit=500" })
    ).json();
    const replica = pulled.changes.find(
      (c: any) => c.entityType === "note" && c.entityId === note.id,
    );
    expect(replica).toBeDefined();
    replica.createdAt = Date.now() - 60_000;
    replica.data.updatedAt = Date.now() - 60_000;

    // The user purges the note while that peer is away.
    await app.inject({ method: "DELETE", url: `/api/v1/notes/${note.id}` });
    await app.inject({ method: "DELETE", url: `/api/v1/notes/${note.id}/permanent` });
    expect(db.prepare("SELECT COUNT(*) c FROM notes WHERE id=?").get(note.id)).toEqual({ c: 0 });
    expect(
      db
        .prepare("SELECT COUNT(*) c FROM sync_tombstones WHERE entity_type='note' AND entity_id=?")
        .get(note.id),
    ).toEqual({ c: 0 });
    expect(
      db
        .prepare(
          "SELECT change_kind kind FROM sync_change_log WHERE entity_type='note' AND entity_id=? ORDER BY id DESC LIMIT 1",
        )
        .get(note.id),
    ).toEqual({ kind: "deleted" });

    // It comes back and pushes its stale copy with no peerId at all — the
    // oldest possible client, entirely outside the gate. The change-log
    // deletion boundary still rejects stale resurrection.
    const res = await app.inject({
      method: "POST",
      url: "/api/v1/sync/push",
      payload: { changes: [replica] },
    });

    expect(res.statusCode).toBe(200);
    expect(res.json().applied).toBe(0);
    expect(db.prepare("SELECT COUNT(*) c FROM notes WHERE id=?").get(note.id)).toEqual({ c: 0 });
  });
});

describe("snapshot content fallback", () => {
  // REQ-147
  it("reads the pinned body after the live note is changed or deleted", async () => {
    const app = buildApp({ databaseUrl: ":memory:" });
    const session = "11111111-1111-4111-8111-111111111111";
    try {
      const note = (
        await app.inject({
          method: "POST",
          url: "/api/v1/notes",
          payload: { title: "Pinned body" },
        })
      ).json();
      const snapshot = (
        await app.inject({
          method: "GET",
          url: `/api/v1/sync/snapshot?metadataOnly=1&session=${session}&limit=500`,
        })
      ).json();
      const change = snapshot.changes.find(
        (c: any) => c.entityId === note.id && c.entityType === "note",
      );
      const url = `/api/v1/sync/notes/${note.id}/content?hash=${change.data.contentHash}`;
      const before = (await app.inject({ method: "GET", url })).json();
      await app.inject({ method: "DELETE", url: `/api/v1/notes/${note.id}` });
      await app.inject({ method: "DELETE", url: `/api/v1/notes/${note.id}/permanent` });
      expect((await app.inject({ method: "GET", url })).statusCode).toBe(404);
      const pinned = await app.inject({ method: "GET", url: `${url}&session=${session}` });
      expect(pinned.statusCode).toBe(200);
      expect(pinned.json()).toEqual(before);
      expect((await app.inject({ method: "GET", url: `${url}&session=missing` })).statusCode).toBe(
        409,
      );
    } finally {
      await app.close();
    }
  });
});

describe("push origin filtering", () => {
  // REQ-087
  it("skips self-pushed changes on pull and fast-forwards cursor when no foreign changes follow", async () => {
    const app = buildApp({ databaseUrl: ":memory:" });
    try {
      const note = (
        await app.inject({
          method: "POST",
          url: "/api/v1/notes",
          payload: { title: "Template" },
        })
      ).json();
      const baseline = (
        await app.inject({ method: "GET", url: "/api/v1/sync/changes?cursor=0&limit=500" })
      ).json();
      const template = baseline.changes.find(
        (c: any) => c.entityType === "note" && c.entityId === note.id,
      );
      expect(template).toBeDefined();

      const peerA = "peer-aaaa-1111";
      const peerB = "peer-bbbb-2222";
      const noteA = {
        ...template,
        entityId: "11111111-1111-4111-8111-11111111111a",
        createdAt: Date.now() + 1000,
        data: {
          ...template.data,
          id: "11111111-1111-4111-8111-11111111111a",
          title: "From A",
          createdAt: Date.now() + 1000,
          updatedAt: Date.now() + 1000,
        },
      };

      const pushA = await app.inject({
        method: "POST",
        url: "/api/v1/sync/push",
        payload: { peerId: peerA, changes: [noteA] },
      });
      expect(pushA.statusCode).toBe(200);
      expect(pushA.json()).toEqual({ applied: 1, rejected: [] });

      // Peer A pulls from baseline.cursor: gets 0 changes and cursor fast-forwards to maxChangeId.
      const pullA = (
        await app.inject({
          method: "GET",
          url: `/api/v1/sync/changes?cursor=${baseline.maxChangeId}&peerId=${peerA}`,
        })
      ).json();
      expect(pullA.changes).toEqual([]);
      expect(pullA.hasMore).toBe(false);
      expect(pullA.cursor).toBe(pullA.maxChangeId);
      expect(pullA.maxChangeId).toBeGreaterThan(baseline.maxChangeId);

      // Peer B pulls from baseline.cursor: receives Peer A's note.
      const pullB = (
        await app.inject({
          method: "GET",
          url: `/api/v1/sync/changes?cursor=${baseline.maxChangeId}&peerId=${peerB}`,
        })
      ).json();
      expect(pullB.changes.map((c: any) => c.entityId)).toEqual([noteA.entityId]);

      // Peer B pushes a note, then Peer A pushes another note; Peer A must still receive B's note
      // and skip its own, advancing cursor to maxChangeId.
      const noteB = {
        ...template,
        entityId: "22222222-2222-4222-8222-22222222222b",
        createdAt: Date.now() + 2000,
        data: {
          ...template.data,
          id: "22222222-2222-4222-8222-22222222222b",
          title: "From B",
          createdAt: Date.now() + 2000,
          updatedAt: Date.now() + 2000,
        },
      };
      await app.inject({
        method: "POST",
        url: "/api/v1/sync/push",
        payload: { peerId: peerB, changes: [noteB] },
      });
      const noteA2 = {
        ...noteA,
        entityId: "33333333-3333-4333-8333-33333333333c",
        createdAt: Date.now() + 3000,
        data: {
          ...noteA.data,
          id: "33333333-3333-4333-8333-33333333333c",
          title: "From A2",
          createdAt: Date.now() + 3000,
          updatedAt: Date.now() + 3000,
        },
      };
      await app.inject({
        method: "POST",
        url: "/api/v1/sync/push",
        payload: { peerId: peerA, changes: [noteA2] },
      });

      const pullA2 = (
        await app.inject({
          method: "GET",
          url: `/api/v1/sync/changes?cursor=${pullA.cursor}&peerId=${peerA}`,
        })
      ).json();
      expect(pullA2.changes.map((c: any) => c.entityId)).toEqual([noteB.entityId]);
      expect(pullA2.hasMore).toBe(false);
      expect(pullA2.cursor).toBe(pullA2.maxChangeId);
    } finally {
      await app.close();
    }
  });
});
