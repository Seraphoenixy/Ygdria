import { expect, it, vi } from "vitest";
import { dataHealthReportSchema } from "@ygdria/contracts";
import { buildApp } from "./host/index.js";

const url = "/api/v1/maintenance/health-check";
const statusUrl = "/api/v1/maintenance/status";

// REQ-025、REQ-039、REQ-107、REQ-112
it("uses the maintenance mutex and checks rich text and raw code without changing notes", async () => {
  const app = buildApp({ databaseUrl: ":memory:", maintenanceIntervalMs: 0 });
  try {
    const api = "/api/v1/notes";
    const rich = await app.inject({
      method: "POST",
      url: api,
      payload: {
        title: "Private title",
        content: {
          type: "doc",
          content: [{ type: "paragraph", content: [{ type: "text", text: "example" }] }],
        },
      },
    });
    expect(rich.statusCode).toBe(201);
    const code = await app.inject({
      method: "POST",
      url: api,
      payload: { title: "Code", type: "code", code: "echo sample" },
    });
    const edited = await app.inject({
      method: "PATCH",
      url: api + "/" + code.json().id,
      payload: { expectedVersion: 1, code: "echo updated", revisionIntervalMs: 0 },
    });
    expect(edited.statusCode).toBe(200);
    const version = () => app.inject({ method: "GET", url: "/api/v1/tree/version" });
    const before = (await version()).body;
    const started = await app.inject({ method: "POST", url });
    expect(started.statusCode).toBe(200);
    for (const path of [url, "/api/v1/maintenance/database", "/api/v1/maintenance/search-index"]) {
      expect((await app.inject({ method: "POST", url: path })).statusCode).toBe(409);
    }
    await vi.waitFor(async () => {
      const status = await app.inject({ method: "GET", url: statusUrl });
      expect(status.headers["cache-control"]).toBe("no-store");
      const { task } = status.json();
      expect(task).toMatchObject({
        kind: "health-check",
        status: "succeeded",
        id: started.json().id,
      });
      expect(dataHealthReportSchema.parse(task.result.health)).toMatchObject({
        notes: 5,
        revisions: 1,
        indexedNotes: 2,
        issues: [],
      });
      expect(status.body).not.toContain("Private title");
    });
    expect((await version()).body).toBe(before);
    expect((await app.inject({ method: "GET", url: api + "/" + rich.json().id })).json()).toEqual(
      rich.json(),
    );
  } finally {
    await app.close();
  }
});

// REQ-148
it("requires local API authorization for both the check and the report", async () => {
  const app = buildApp({ databaseUrl: ":memory:", localToken: "test" });
  try {
    expect((await app.inject({ method: "POST", url })).statusCode).toBe(401);
    expect((await app.inject({ method: "GET", url: statusUrl })).statusCode).toBe(401);
  } finally {
    await app.close();
  }
});
