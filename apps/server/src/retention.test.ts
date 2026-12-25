import { notebook } from "@ygdria/database";
import { createNoteService } from "@ygdria/application";
import {
advanceCursor,
applyMigrations,
createDatabase,
expireInactivePeers,
getMaxChangeId,
recordChange,
runSyncDataMaintenance,
writeRetentionPolicy,
} from "@ygdria/database";
import { randomUUID } from "node:crypto";
import { mkdtemp,rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach,describe,expect,it } from "vitest";
import { buildApp } from "./host/index.js";

const roots: string[] = [];
afterEach(async () => {
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

describe("server retention scheduling", () => {
  // REQ-028、REQ-128、REQ-198
  it.each([0, 7 * 86_400_000])(
    "无到期笔记时每天清理未引用附件，重启不重复清理（保留期限 %i 毫秒）",
    async (trashRetentionMs) => {
      const root = await mkdtemp(join(tmpdir(), "ygdria-daily-"));
      roots.push(root);
      const path = join(root, "notes.db");
      const { sqlite } = createDatabase(path);
      const start = async () => {
        const app = buildApp({ databaseUrl: path });
        try {
          await app.ready();
          const policy = await app.inject("/api/v1/maintenance/retention");
          expect(policy.json()).toEqual({ revisionLimit: 3, trashRetentionMs });
          const obsolete = await app.inject({
            method: "PUT",
            url: "/api/v1/maintenance/retention",
            payload: { revisionLimit: 3, trashRetentionMs, attachmentRetentionMs: 5 },
          });
          expect(obsolete.statusCode).toBe(400);
        } finally {
          await app.close();
        }
      };
      try {
        applyMigrations(sqlite);
        writeRetentionPolicy(sqlite, { revisionLimit: 3, trashRetentionMs });
        const notes = createNoteService(notebook(sqlite));
        const trashed = notes.create({ title: "回收站" });
        notes.remove(trashed.id);
        const insert = sqlite.prepare(
          "INSERT INTO attachments(id,filename,mime_type,size,storage_key,content_hash,created_at) VALUES(?,?,'text/plain',1,?,?,?)",
        );
        const addUnused = () => {
          const id = randomUUID();
          insert.run(id, id, "attachments/" + id, "sha256:" + "a".repeat(64), Date.now());
        };
        const count = () => sqlite.prepare("SELECT COUNT(*) FROM attachments").pluck().get();
        addUnused();
        await start();
        expect(count()).toBe(0);
        addUnused();
        await start();
        expect(count()).toBe(1);
        sqlite.exec("UPDATE maintenance_policy SET last_daily_cleanup_at=0");
        await start();
        expect(count()).toBe(0);
        expect(sqlite.prepare("SELECT 1 FROM notes WHERE id=?").get(trashed.id)).toBeDefined();
      } finally {
        sqlite.close();
      }
    },
  );

  // REQ-206
  it("recognizes the exact installation position saved before the receipt migration", async () => {
    const root = await mkdtemp(join(tmpdir(), "ygdria-upgrade-"));
    roots.push(root);
    const path = join(root, "notes.db");
    const { sqlite } = createDatabase(path);
    applyMigrations(sqlite);
    const peerId = randomUUID();
    const cursor = getMaxChangeId(sqlite);
    advanceCursor(sqlite, `device:${randomUUID()}:peer:${peerId}`, cursor);
    sqlite.exec("UPDATE sync_cursors SET advanced_at=0");
    recordChange(sqlite, "note", "later", "deleted");
    sqlite.close();
    const app = buildApp({ databaseUrl: path, maintenanceIntervalMs: 0 });
    const id = randomUUID();
    app.addHook("onRequest", async (req) => {
      req.device = { id, label: "test", createdAt: 0, lastActiveAt: 0 };
    });
    const confirm = (position: number, peer = peerId) =>
      app.inject({
        method: "POST",
        url: "/api/v1/sync/advance",
        headers: { "x-ygdria-sync-protocol": "2" },
        payload: { peerId: peer, cursor: position },
      });
    try {
      expect((await confirm(cursor, randomUUID())).statusCode).toBe(409);
      expect((await confirm(cursor + 1)).statusCode).toBe(409);
      expect((await confirm(cursor)).json().receipt).toMatch(/^[a-f0-9]{64}$/);
    } finally {
      await app.close();
    }
  });

  // REQ-037
  it("resumes a confirmed cursor after restart, login and expiry only while history remains", async () => {
    const root = await mkdtemp(join(tmpdir(), "ygdria-resume-"));
    roots.push(root);
    const path = join(root, "notes.db");
    const open = (id: string) => {
      const server = buildApp({ databaseUrl: path, maintenanceIntervalMs: 0 });
      server.addHook("onRequest", async (req) => {
        req.device = { id, label: "test", createdAt: 0, lastActiveAt: 0 };
      });
      return server;
    };
    let server = open("first");
    const headers = { "x-ygdria-sync-protocol": "2" };
    const advance = (cursor: number, receipt?: string, peerId = "peer") =>
      server.inject({
        method: "POST",
        url: "/api/v1/sync/advance",
        headers,
        payload: { peerId, cursor, receipt },
      });
    const { sqlite } = createDatabase(path);
    try {
      recordChange(sqlite, "note", "prior", "deleted");
      const snapshot = await server.inject({ url: "/api/v1/sync/snapshot?peerId=peer", headers });
      const cursor = snapshot.json().maxChangeId;
      const { receipt } = (await advance(cursor)).json();
      expect(receipt).toMatch(/^[a-f0-9]{64}$/);
      await server.close();
      recordChange(sqlite, "note", "later", "deleted");
      server = open("second");
      expect((await advance(cursor, receipt, "other")).statusCode).toBe(409);
      expect((await advance(cursor + 1, receipt)).statusCode).toBe(409);
      expect((await advance(cursor, "0".repeat(64))).statusCode).toBe(409);
      expect((await advance(cursor, receipt)).statusCode).toBe(200);
      sqlite.exec("UPDATE sync_cursors SET last_active_at=0");
      expect(expireInactivePeers(sqlite)).toHaveLength(2);
      expect((await advance(cursor, receipt)).statusCode).toBe(200);
      const pull = await server.inject({
        url: `/api/v1/sync/changes?peerId=peer&cursor=${cursor}`,
        headers,
      });
      expect(pull.json().changes).toContainEqual(
        expect.objectContaining({ entityId: "later", changeKind: "deleted" }),
      );
      const next = await advance(cursor + 1);
      expect(next.statusCode).toBe(200);
      expect((await advance(cursor, receipt)).statusCode).toBe(409);
      sqlite.exec("UPDATE sync_cursors SET last_active_at=0");
      expireInactivePeers(sqlite);
      for (const id of ["a", "b", "c"]) recordChange(sqlite, "note", id, "deleted");
      sqlite.prepare("DELETE FROM sync_change_log WHERE id=?").run(cursor + 3);
      expect((await advance(cursor + 1, next.json().receipt)).statusCode).toBe(409);
    } finally {
      sqlite.close();
      await server.close();
    }
  });

  // REQ-036、REQ-037
  it("blocks legacy and unknown peers after tombstone retirement until a full snapshot is confirmed", async () => {
    const root = await mkdtemp(join(tmpdir(), "ygdria-protocol-"));
    roots.push(root);
    const path = join(root, "notes.db");
    const { sqlite } = createDatabase(path);
    applyMigrations(sqlite);
    sqlite
      .prepare(
        "INSERT INTO sync_tombstones(entity_type,entity_id,deleted_at,change_log_id) VALUES('note','deleted',0,1)",
      )
      .run();
    runSyncDataMaintenance(sqlite);
    sqlite.close();
    const app = buildApp({ databaseUrl: path, maintenanceIntervalMs: 0 });
    // Isolate the replication gate from the SRP flow tested in devices.test.ts.
    app.addHook("onRequest", async (req) => {
      req.device = { id: "test-device", label: "test", createdAt: 0, lastActiveAt: 0 };
    });
    try {
      const legacy = await app.inject({
        method: "POST",
        url: "/api/v1/sync/push",
        payload: { peerId: "peer", changes: [] },
      });
      expect(legacy.statusCode).toBe(426);
      const headers = { "x-ygdria-sync-protocol": "2" };
      const forged = await app.inject({
        method: "POST",
        url: "/api/v1/sync/advance",
        headers,
        payload: { peerId: "peer", cursor: 1 },
      });
      expect(forged.statusCode).toBe(409);
      const early = await app.inject({
        method: "POST",
        url: "/api/v1/sync/push",
        headers,
        payload: { peerId: "peer", changes: [] },
      });
      expect(early.statusCode).toBe(409);
      const snapshot = await app.inject({
        method: "GET",
        url: "/api/v1/sync/snapshot?peerId=peer",
        headers,
      });
      expect(snapshot.json().authoritative).toBe(true);
      const confirmed = await app.inject({
        method: "POST",
        url: "/api/v1/sync/advance",
        headers,
        payload: { peerId: "peer", cursor: snapshot.json().maxChangeId },
      });
      expect(confirmed.statusCode).toBe(200);
      const accepted = await app.inject({
        method: "POST",
        url: "/api/v1/sync/push",
        headers,
        payload: { peerId: "peer", changes: [] },
      });
      expect(accepted.statusCode).toBe(200);
    } finally {
      await app.close();
    }
  });

  // REQ-014、REQ-127、REQ-196、REQ-197
  it("runs without a browser, preserves reusable SQLite pages, and stops before database shutdown", async () => {
    const root = await mkdtemp(join(tmpdir(), "ygdria-retention-"));
    roots.push(root);
    const path = join(root, "notes.db");
    const { sqlite } = createDatabase(path);
    applyMigrations(sqlite);
    const notes = createNoteService(notebook(sqlite));
    const note = notes.create({ title: "expired" });
    notes.remove(note.id);
    writeRetentionPolicy(sqlite, {
      revisionLimit: 1,
      trashRetentionMs: 1,
    });
    sqlite.prepare("UPDATE notes SET deleted_at=? WHERE id=?").run(Date.now() - 1000, note.id);
    recordChange(sqlite, "note", "old-history", "deleted", 0);
    const head = getMaxChangeId(sqlite);
    sqlite.close();
    const app = buildApp({ databaseUrl: path, maintenanceIntervalMs: 10 });
    try {
      await app.ready();
      const check = createDatabase(path).sqlite;
      try {
        expect(check.prepare("SELECT 1 FROM notes WHERE id=?").get(note.id)).toBeUndefined();
        expect(
          check.prepare("SELECT 1 FROM sync_change_log WHERE entity_id='old-history'").get(),
        ).toBeUndefined();
        expect(getMaxChangeId(check)).toBeGreaterThanOrEqual(head);
      } finally {
        check.close();
      }
      const invalid = await app.inject({
        method: "PUT",
        url: "/api/v1/maintenance/retention",
        payload: { revisionLimit: -2 },
      });
      expect(invalid.statusCode).toBe(400);
      const policy = await app.inject({ method: "GET", url: "/api/v1/maintenance/retention" });
      expect(policy.json().revisionLimit).toBe(1);
    } finally {
      await app.close();
    }
  });
});
