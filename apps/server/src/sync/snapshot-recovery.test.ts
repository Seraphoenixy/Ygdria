import { applyMigrations, createDatabase } from "@ygdria/database";
import { syncReader } from "@ygdria/database/sync";
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../host/index.js";
import { SnapshotCache } from "../sessions/snapshots.js";
afterEach(() => vi.restoreAllMocks());
describe("snapshot recovery", () => {
  // REQ-147
  it("不同服务实例的同名快照独立分页和释放", async () => {
    const a = buildApp({ databaseUrl: ":memory:" });
    const b = buildApp({ databaseUrl: ":memory:" });
    const session = randomUUID();
    const url = `/api/v1/sync/snapshot?session=${session}&limit=1`;
    try {
      const first = await a.inject({ method: "GET", url });
      expect(first.statusCode).toBe(200);
      const continuation = url + "&cursor=" + first.json().cursor;
      expect((await b.inject({ method: "GET", url: continuation })).statusCode).toBe(409);
      expect((await b.inject({ method: "GET", url })).statusCode).toBe(200);
      await a.close();
      expect(a.snapshotCache.get(session)).toBeUndefined();
      expect((await b.inject({ method: "GET", url: continuation })).statusCode).toBe(200);
    } finally {
      await Promise.all([a.close(), b.close()]);
    }
  });

  // REQ-147
  it("rejects a missing continuation instead of silently creating another snapshot", async () => {
    const app = buildApp({ databaseUrl: ":memory:" });
    const session = randomUUID();
    try {
      const first = (
        await app.inject({ method: "GET", url: `/api/v1/sync/snapshot?session=${session}&limit=1` })
      ).json();
      app.snapshotCache.release(session);
      const next = await app.inject({
        method: "GET",
        url: `/api/v1/sync/snapshot?session=${session}&cursor=${first.cursor}&limit=1`,
      });
      expect(next.statusCode).toBe(409);
      expect(next.json().error.code).toBe("SYNC_SNAPSHOT_EXPIRED");
    } finally {
      app.snapshotCache.release(session);
      await app.close();
    }
  });
  // REQ-147
  it("never serves a live body when a requested snapshot session has disappeared", async () => {
    const app = buildApp({ databaseUrl: ":memory:" });
    const session = randomUUID();
    try {
      const note = (
        await app.inject({ method: "POST", url: "/api/v1/notes", payload: { title: "Pinned" } })
      ).json();
      const snap = (
        await app.inject({ method: "GET", url: `/api/v1/sync/snapshot?session=${session}` })
      ).json();
      const data = snap.changes.find((c: any) => c.entityId === note.id).data;
      app.snapshotCache.release(session);
      const response = await app.inject({
        method: "POST",
        url: "/api/v1/sync/notes/content/batch",
        payload: { session, ids: [note.id], hashes: [data.contentHash] },
      });
      expect(response.statusCode).toBe(409);
    } finally {
      app.snapshotCache.release(session);
      await app.close();
    }
  });
  // REQ-147
  it("expires idle sessions even if no new session is created", async () => {
    const app = buildApp({ databaseUrl: ":memory:" });
    const session = randomUUID();
    try {
      await app.inject({ method: "GET", url: `/api/v1/sync/snapshot?session=${session}` });
      vi.spyOn(Date, "now").mockReturnValue(Date.now() + 6 * 60 * 1000);
      expect(() => app.snapshotCache.getNoteContents(session, [], [])).toThrow();
    } finally {
      app.snapshotCache.release(session);
      await app.close();
    }
  });
});

describe("snapshot permanent note deletions", () => {
  // REQ-059
  it("replays a purge after log pruning without deleting unrelated or newer local notes", async () => {
    const clock = vi.spyOn(Date, "now");
    const start = Date.now();
    const headers = { "x-ygdria-local-token": "snapshot-test", "x-ygdria-sync-origin": "remote" };
    const client = buildApp({ databaseUrl: ":memory:", localToken: "snapshot-test" });
    await client.ready();
    clock.mockReturnValue(start + 1_000);
    const server = buildApp({ databaseUrl: ":memory:" });
    type SnapshotChange = {
      entityType: string;
      entityId: string;
      changeKind: string;
      data: unknown;
    };
    async function downloadSnapshot(peerId: string, source = server) {
      const session = randomUUID();
      const changes: SnapshotChange[] = [];
      const presentIds = new Set<string>();
      let generation = 0;
      let cursor = 0;
      for (;;) {
        const response = await source.inject({
          url: `/api/v1/sync/snapshot?session=${session}&peerId=${peerId}&cursor=${cursor}&limit=3`,
        });
        expect(response.statusCode, response.body).toBe(200);
        const page = response.json();
        changes.push(...page.changes);
        generation = page.generation ?? generation;
        for (const change of page.changes as SnapshotChange[])
          if (change.entityType === "note" && change.changeKind !== "deleted")
            presentIds.add(change.entityId);
        const applied = await client.inject({
          method: "POST",
          url: "/api/v1/sync/push",
          headers,
          payload: { changes: page.changes, sourcePeer: peerId },
        });
        expect(applied.statusCode, applied.body).toBe(200);
        if (!page.hasMore) {
          const reconciled = await client.inject({
            method: "POST",
            url: "/api/v1/sync/reconcile",
            headers,
            payload: {
              peerId,
              presentIds: [...presentIds],
              recoverySuffix: "recovered",
              generation,
            },
          });
          expect(reconciled.statusCode, reconciled.body).toBe(200);
          return {
            changes,
            maxChangeId: page.maxChangeId,
            recovered: reconciled.json().recovered as string[],
          };
        }
        cursor = page.cursor;
      }
    }
    const trash = (app: typeof client, id: string) =>
      app.inject({
        url: `/api/v1/trash/${id}`,
        headers,
      });
    try {
      const create = async (title: string) =>
        (
          await server.inject({
            method: "POST",
            url: "/api/v1/notes",
            payload: { title },
          })
        ).json();
      const purged = await create("Replicated in trash");
      const active = await create("Still active on client");
      const edited = await create("Edited offline");
      const firstServerOnly = await create("From the first server");
      const local = (
        await client.inject({
          method: "POST",
          url: "/api/v1/notes",
          headers,
          payload: { title: "Local only" },
        })
      ).json();
      const original = await downloadSnapshot("first");
      const stale = original.changes.find(
        (change) => change.entityId === purged.id && change.entityType === "note",
      );
      expect(stale).toBeDefined();

      clock.mockReturnValue(start + 2_000);
      expect(
        (await server.inject({ method: "DELETE", url: `/api/v1/notes/${purged.id}` })).statusCode,
      ).toBe(200);
      await downloadSnapshot("first");
      expect((await trash(client, purged.id)).statusCode).toBe(200);
      for (const id of [purged.id, active.id, edited.id]) {
        if (id !== purged.id)
          expect(
            (await server.inject({ method: "DELETE", url: `/api/v1/notes/${id}` })).statusCode,
          ).toBe(200);
        expect(
          (await server.inject({ method: "DELETE", url: `/api/v1/notes/${id}/permanent` }))
            .statusCode,
        ).toBe(200);
      }
      const head = (await server.inject({ url: "/api/v1/sync/changes" })).json().maxChangeId;
      expect(
        (
          await server.inject({
            method: "POST",
            url: "/api/v1/sync/advance",
            payload: { peerId: "caught-up", cursor: head },
          })
        ).statusCode,
      ).toBe(200);
      expect((await server.inject({ url: "/api/v1/sync/changes" })).json().changes).toEqual([]);

      clock.mockReturnValue(start + 3_000);
      const edit = await client.inject({
        method: "PATCH",
        url: `/api/v1/notes/${edited.id}`,
        headers,
        payload: { title: "New local edit", expectedVersion: edited.version },
      });
      expect(edit.statusCode, edit.body).toBe(200);

      const recovered = await downloadSnapshot("first");
      expect(recovered.maxChangeId).toBe(head);
      expect(recovered.changes).not.toContainEqual(
        expect.objectContaining({
          entityType: "note",
          entityId: purged.id,
          changeKind: "deleted",
        }),
      );
      expect((await trash(client, purged.id)).statusCode).toBe(404);
      expect((await trash(client, active.id)).statusCode).toBe(404);
      expect((await client.inject({ url: `/api/v1/notes/${edited.id}`, headers })).statusCode).toBe(
        404,
      );
      expect(recovered.recovered).toHaveLength(2);
      const recoveredTitles = await Promise.all(
        recovered.recovered.map(
          async (id) => (await client.inject({ url: `/api/v1/notes/${id}`, headers })).json().title,
        ),
      );
      expect(recoveredTitles).toEqual(
        expect.arrayContaining(["New local edit recovered", "Local only recovered"]),
      );
      expect(
        (
          await client.inject({
            method: "POST",
            url: "/api/v1/sync/advance",
            headers,
            payload: { peerId: "in:remote", cursor: recovered.maxChangeId },
          })
        ).statusCode,
      ).toBe(200);
      const pending = (await client.inject({ url: "/api/v1/sync/changes", headers })).json()
        .changes;
      expect(pending).toContainEqual(
        expect.objectContaining({ entityId: local.id, changeKind: "deleted" }),
      );
      for (const id of recovered.recovered)
        expect(pending).toContainEqual(
          expect.objectContaining({ entityId: id, entityType: "note" }),
        );
      await downloadSnapshot("first");
      expect((await trash(client, active.id)).statusCode).toBe(404);
      const replay = await client.inject({
        method: "POST",
        url: "/api/v1/sync/push",
        headers,
        payload: { changes: [stale] },
      });
      expect(replay.statusCode, replay.body).toBe(200);
      expect(replay.json().applied).toBe(0);
      expect((await client.inject({ url: `/api/v1/notes/${purged.id}`, headers })).statusCode).toBe(
        404,
      );
      const secondServer = buildApp({ databaseUrl: ":memory:" });
      try {
        await downloadSnapshot("switch", secondServer);
        expect(
          (await client.inject({ url: `/api/v1/notes/${firstServerOnly.id}`, headers })).json()
            .title,
        ).toBe("From the first server");
      } finally {
        await secondServer.close();
      }
    } finally {
      await Promise.all([client.close(), server.close()]);
    }
  });
});

describe("snapshot resource lifecycle", () => {
  // REQ-147
  it("releases bodies only after the client confirms the snapshot cursor", async () => {
    const app = buildApp({ databaseUrl: ":memory:" });
    const session = randomUUID();
    try {
      const snapshot = (
        await app.inject({
          method: "GET",
          url: `/api/v1/sync/snapshot?session=${session}&peerId=resource-reader`,
        })
      ).json();
      expect(() => app.snapshotCache.getNoteContents(session, [], [])).not.toThrow();
      const response = await app.inject({
        method: "POST",
        url: "/api/v1/sync/advance",
        payload: {
          peerId: "resource-reader",
          cursor: snapshot.maxChangeId,
          snapshotSession: session,
        },
      });
      expect(response.statusCode).toBe(200);
      expect(() => app.snapshotCache.getNoteContents(session, [], [])).toThrow();
    } finally {
      app.snapshotCache.release(session);
      await app.close();
    }
  });
  // 工程检查 快照缓存容量
  it("enforces a byte budget rather than just a session count", () => {
    const db = createDatabase(":memory:");
    applyMigrations(db.sqlite);
    try {
      const cache = new (SnapshotCache as any)({ maxBytes: 1 });
      expect(() => cache.getOrCreate(randomUUID(), syncReader(db.sqlite), true, "local")).toThrow();
    } finally {
      db.sqlite.close();
    }
  });
  // 工程检查 快照检索开销
  it("indexes notes once instead of scanning the entire snapshot for every body request", () => {
    const db = createDatabase(":memory:");
    applyMigrations(db.sqlite);
    try {
      const cache = new SnapshotCache();
      const id = randomUUID();
      const session = cache.getOrCreate(id, syncReader(db.sqlite), true, "local");
      expect(session.serializedBytes).toBe(Buffer.byteLength(JSON.stringify(session.changes)));
      const scan = vi.spyOn(session.changes, "filter");
      cache.getNoteContents(id, [], []);
      cache.getNoteContents(id, [], []);
      expect(scan).not.toHaveBeenCalled();
    } finally {
      db.sqlite.close();
    }
  });
});

// REQ-037、REQ-111、REQ-147
it("跳页、未完成和过期的快照不能确认，已确认回执可以重试", async () => {
  const app = buildApp({ databaseUrl: ":memory:" });
  try {
    const session = randomUUID();
    const url = "/api/v1/sync/snapshot?session=" + session + "&peerId=peer&limit=1";
    const first = (await app.inject({ url })).json();
    const confirm = (snapshotSession: string) =>
      app.inject({
        method: "POST",
        url: "/api/v1/sync/advance",
        payload: { snapshotSession, peerId: "peer", cursor: first.maxChangeId },
      });
    expect(first.hasMore).toBe(true);
    expect((await app.inject({ url: url + "&cursor=2" })).statusCode).toBe(400);
    expect((await confirm(session)).statusCode).toBe(400);
    expect((await confirm(randomUUID())).statusCode).toBe(409);
    const last = await app.inject({ url: url.replace("limit=1", "limit=500") + "&cursor=1" });
    expect(last.json().hasMore).toBe(false);
    expect((await confirm(session)).statusCode).toBe(200);
    expect((await confirm(session)).statusCode).toBe(200);
  } finally {
    await app.close();
  }
});

// REQ-058
it("桌面已绑定站点时拒绝本地改密", async () => {
  const app = buildApp({ databaseUrl: ":memory:", passwordManagedBySite: () => true });
  try {
    const response = await app.inject({
      method: "POST",
      url: "/api/v1/protected-session/change-password",
      payload: { salt: "a", verifier: "b", notes: [] },
    });
    expect(response.statusCode).toBe(409);
  } finally {
    await app.close();
  }
});

// REQ-147
it("分页会话固定创建时的压缩代次", () => {
  const { sqlite } = createDatabase(":memory:");
  try {
    applyMigrations(sqlite);
    const cache = new SnapshotCache();
    const reader = syncReader(sqlite);
    const id = randomUUID();
    const start = cache.getOrCreate(id, reader, true, "peer");
    sqlite.exec("UPDATE sync_metadata_state SET generation=generation+1");
    expect(cache.getOrCreate(id, reader, false, "peer").generation).toBe(start.generation);
    expect(reader.generation()).toBe(start.generation + 1);
    expect(() => cache.getOrCreate(id, reader, false, "other")).toThrow();
  } finally {
    sqlite.close();
  }
});
