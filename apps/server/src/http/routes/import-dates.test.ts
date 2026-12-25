import { afterAll,describe,expect,it } from "vitest";
import { buildApp } from "../../host/index.js";

const app = buildApp({ databaseUrl: ":memory:", maintenanceIntervalMs: 0 });
afterAll(() => app.close());

const createdAt = "2020-01-01T01:02:03.123Z";
const updatedAt = "2021-01-01T01:02:03.456Z";
const importedDates = { createdAt, updatedAt };
const content = {
  type: "doc",
  content: [{ type: "paragraph", content: [{ type: "text", text: "NASA" }] }],
};

async function create(extra = {}) {
  return app.inject({
    method: "POST",
    url: "/api/v1/notes",
    payload: { title: "NASA", importedDates, ...extra },
  });
}

async function save(id: string, expectedVersion: number, importedUpdatedAt: string) {
  return app.inject({
    method: "PATCH",
    url: `/api/v1/notes/${id}`,
    payload: { content, expectedVersion, importedUpdatedAt },
  });
}

describe("archive timestamps", () => {
  // REQ-017
  it("restores equal dates while advancing beyond the empty placeholder", async () => {
    const dates = { createdAt, updatedAt: createdAt };
    const note = (await create({ importedDates: dates })).json();
    const saved = (await save(note.id, note.version, createdAt)).json();
    expect(saved).toMatchObject({ ...dates, content, version: 2 });
    expect(Date.parse(saved.updatedAt)).toBeGreaterThan(Date.parse(note.updatedAt));
  });

  // REQ-017
  it("advances the initial timestamp and retains optimistic concurrency", async () => {
    const note = (await create()).json();
    expect(note).toMatchObject({ createdAt, updatedAt: createdAt });
    const saved = (await save(note.id, note.version, updatedAt)).json();
    expect(saved).toMatchObject({ ...importedDates, content, version: 2 });
    expect((await save(note.id, note.version, updatedAt)).statusCode).toBe(409);
    const edited = await app.inject({
      method: "PATCH",
      url: `/api/v1/notes/${note.id}`,
      payload: {
        content: { type: "doc", content: [] },
        expectedVersion: saved.version,
        importedUpdatedAt: "2022-01-01T00:00:00.000Z",
      },
    });
    expect(Date.parse(edited.json().updatedAt)).toBeGreaterThan(Date.UTC(2022, 0, 1));
  });

  // REQ-017
  it("restores dates when the complete body is supplied at creation", async () => {
    expect((await create({ type: "code", code: "x" })).json()).toMatchObject(importedDates);
    expect((await create({ content })).json()).toMatchObject(importedDates);
  });

  // REQ-017
  it("rejects malformed dates and prevents future or non-increasing write times", async () => {
    const invalid = await create({ importedDates: { createdAt, updatedAt: "invalid" } });
    expect(invalid.statusCode).toBe(400);
    const future = "9999-01-01T00:00:00.000Z";
    const note = (await create({ importedDates: { createdAt, updatedAt: future } })).json();
    expect(note.updatedAt).not.toBe(future);
    for (const time of [createdAt, future]) {
      const blank = (await create()).json();
      const saved = (await save(blank.id, blank.version, time)).json();
      expect(Date.parse(saved.updatedAt)).toBeGreaterThan(Date.parse(blank.updatedAt));
      expect(saved.updatedAt).not.toBe(future);
    }
  });
});
