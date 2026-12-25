import { afterEach, beforeEach, expect, it } from "vitest";
import { buildApp } from "./host/index.js";

let app: ReturnType<typeof buildApp>;
beforeEach(() => {
  app = buildApp({ databaseUrl: ":memory:" });
});
afterEach(async () => {
  await app.close();
});

// REQ-009、REQ-105
it("supports paged and legacy search, including archived tags and invalid scope checks", async () => {
  const create = async (title: string) =>
    (
      await app.inject({
        method: "POST",
        url: "/api/v1/notes",
        payload: { title, tags: ["audit"], type: "code", code: "软件安全 SWE-134" },
      })
    ).json();
  const a = await create("A");
  const b = await create("B");
  const tree = (await app.inject("/api/v1/tree?withVersion=1")).json();
  expect(tree.items).toEqual((await app.inject("/api/v1/tree")).json());
  expect(tree.version).toEqual((await app.inject("/api/v1/tree/version")).json().version);
  const url = "/api/v1/search?tag=audit&type=code&sort=title";
  const first = await app.inject(url + "&limit=1");
  expect(first.statusCode).toBe(200);
  expect(first.json()).toMatchObject({ total: 2, hasMore: true, items: [{ noteId: a.id }] });
  expect((await app.inject(url + "&offset=1")).json()).toMatchObject({
    total: 2,
    hasMore: false,
    items: [{ noteId: b.id }],
  });
  const placement = first.json().items[0].matchedPlacementIds[0];
  expect((await app.inject("/api/v1/tags")).json()).toEqual([{ tag: "audit", count: 2 }]);
  expect((await app.inject("/api/v1/tags?placementId=" + placement)).json()).toEqual([
    { tag: "audit", count: 1 },
  ]);
  expect((await app.inject("/api/v1/tags?placementId=missing")).statusCode).toBe(404);
  expect((await app.inject("/api/v1/tags?placementId=")).statusCode).toBe(400);
  const scoped = await app.inject(
    url + "&limit=30&q=" + encodeURIComponent("软件安全 SWE") + "&placementId=" + placement,
  );
  expect(scoped.json()).toMatchObject({ total: 1, items: [{ noteId: a.id }] });
  await app.inject({
    method: "PATCH",
    url: "/api/v1/notes/" + a.id + "/archive",
    payload: { archived: true },
  });
  expect((await app.inject("/api/v1/search?q=tag:audit")).json()).toHaveLength(1);
  expect((await app.inject("/api/v1/tree/version")).json().version).toBeGreaterThan(tree.version);
  expect((await app.inject("/api/v1/search?q=tag:audit&includeArchived=true")).json()).toHaveLength(
    2,
  );
  expect((await app.inject(url + "&placementId=missing")).statusCode).toBe(404);
  for (const invalid of [
    "limit=0",
    "limit=101",
    "offset=-1",
    "type=unknown",
    "sort=invalid",
    "updatedFrom=2&updatedBefore=1",
  ]) {
    expect((await app.inject("/api/v1/search?q=test&" + invalid)).statusCode).toBe(400);
  }
});

// REQ-023
it("indexes incoming sync inserts and replacements in the same transaction", async () => {
  const target = buildApp({ databaseUrl: ":memory:" });
  try {
    const note = (
      await app.inject({ method: "POST", url: "/api/v1/notes", payload: { title: "软件开发" } })
    ).json();
    const pull = async () => {
      const { changes } = (await app.inject("/api/v1/sync/changes?cursor=0")).json();
      const result = await target.inject({
        method: "POST",
        url: "/api/v1/sync/push",
        payload: { changes },
      });
      expect(result.statusCode).toBe(200);
    };
    const find = async (q: string) =>
      (await target.inject("/api/v1/search?q=" + encodeURIComponent(q))).json();
    await pull();
    expect(await find("开发")).toHaveLength(1);
    const update = await app.inject({
      method: "PATCH",
      url: "/api/v1/notes/" + note.id,
      payload: { expectedVersion: 1, title: "安全审计" },
    });
    expect(update.statusCode).toBe(200);
    await pull();
    expect(await find("开发")).toHaveLength(0);
    expect(await find("审计")).toHaveLength(1);
  } finally {
    await target.close();
  }
});
