import { spawnSync } from "node:child_process";
import { mkdtempSync, existsSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { applyMigrations, createDatabase, openReadOnly } from "./index.js";

// REQ-039
it("索引检查只读，重建失败时回滚", () => {
  const cwd = mkdtempSync(join(tmpdir(), "ygdria-cli-"));
  const file = join(cwd, "ygdria.db");
  const cli = fileURLToPath(new URL("../../../apps/server/src/cli/index.ts", import.meta.url));
  const run = (command: string) =>
    spawnSync(process.execPath, ["--import", import.meta.resolve("tsx"), cli, command], {
      cwd,
      encoding: "utf8",
    });
  try {
    expect(run("check-search-index").status).not.toBe(0);
    expect(existsSync(file)).toBe(false);
    const { sqlite } = createDatabase(file);
    try {
      applyMigrations(sqlite);
      sqlite.exec("INSERT INTO note_links SELECT id,'old' FROM notes LIMIT 1");
    } finally {
      sqlite.close();
    }
    const prior = readFileSync(file);
    const check = run("check-search-index");
    expect(JSON.parse(check.stdout).links).toEqual({ missing: 0, stale: 1 });
    expect(check.status).toBe(1);
    expect(readFileSync(file).equals(prior)).toBe(true);
    const repair = run("rebuild-search-index");
    expect(repair.status, repair.stderr).toBe(0);
    const checked = run("check-search-index");
    expect(checked.status, checked.stderr || checked.stdout).toBe(0);
    const db = createDatabase(file).sqlite;
    try {
      db.exec("INSERT INTO note_links SELECT id,'old' FROM notes LIMIT 1");
      db.prepare(
        "UPDATE notes SET content_data=? WHERE id IN (SELECT note_id FROM note_links)",
      ).run(Buffer.from("{"));
    } finally {
      db.close();
    }
    expect(run("rebuild-search-index").status).not.toBe(0);
    const readonly = openReadOnly(file);
    try {
      expect(readonly.prepare("SELECT target_note_id FROM note_links").pluck().get()).toBe("old");
    } finally {
      readonly.close();
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}, 30000);
