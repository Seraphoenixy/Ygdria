import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it } from "vitest";
import { dataHealthReportSchema } from "@ygdria/contracts";
import {
  applyMigrations,
  createDatabase,
  inspectDataHealth,
  type SqliteDatabase,
} from "./index.js";

let root: string;
let database: string;
let attachments: string;
let sqlite: SqliteDatabase;
const hash = (text: string) => createHash("sha256").update(text).digest("hex");

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "ygdria-health-"));
  database = join(root, "test.db");
  attachments = join(root, "files");
  sqlite = createDatabase(database).sqlite;
  applyMigrations(sqlite);
});

afterEach(() => {
  sqlite.close();
  rmSync(root, { recursive: true, force: true });
});

// REQ-025
it("checks an empty library and prefixed attachment hashes without writing", async () => {
  const fresh = await inspectDataHealth(database, attachments);
  expect(fresh).toMatchObject({ notes: 3, indexedNotes: 0, issues: [] });
  mkdirSync(attachments);
  const insert = sqlite.prepare(
    "INSERT INTO attachments VALUES (?, 'sample', 'text/plain', 4, ?, ?, 0)",
  );
  insert.run("a", "attachments/a", "sha256:" + hash("data"));
  writeFileSync(join(attachments, "a"), "data");
  expect(await inspectDataHealth(database, attachments)).toMatchObject({
    attachments: 1,
    issues: [],
  });
  insert.run("b", "attachments/b", hash("data"));
  writeFileSync(join(attachments, "a"), "changed");
  const before = sqlite.pragma("data_version", { simple: true });
  const result = await inspectDataHealth(database, attachments);
  expect(dataHealthReportSchema.parse(result)).toEqual(result);
  expect(result.issues).toEqual([
    { kind: "attachment-file-missing", count: 1 },
    { kind: "attachment-size-mismatch", count: 1 },
    { kind: "attachment-hash-mismatch", count: 1 },
  ]);
  expect(sqlite.pragma("data_version", { simple: true })).toBe(before);
});

// REQ-025
it("skips ciphertext and reports damaged records, missing projections and foreign keys", async () => {
  sqlite.pragma("foreign_keys = OFF");
  sqlite.exec(`
    INSERT INTO notes(id,title,content_data,content_codec,content_size,content_hash,plain_text,is_protected,created_at,updated_at)
      VALUES ('private-id','',x'12','ciphertext-v1',1,'hash','',1,0,0),
             ('broken-id','',x'34','zstd-v1',1,'hash','',0,0,0);
    INSERT INTO revisions(id,note_id,content_data,content_codec,content_hash,created_at) VALUES ('bad-revision','missing-note',x'12','identity','hash',0);
  `);
  const result = await inspectDataHealth(database, attachments);
  expect(result.protectedNotes).toBe(1);
  expect(result.issues).toEqual(
    expect.arrayContaining([
      { kind: "invalid-content-json", count: 1 },
      { kind: "invalid-revision", count: 1 },
      { kind: "foreign-key", count: 1 },
      { kind: "fts-missing", count: 1 },
      { kind: "unplaced-note", count: 2 },
    ]),
  );
  expect(JSON.stringify(result)).not.toContain("private-id");
  expect(JSON.stringify(result)).not.toContain("broken-id");
});

// REQ-025
it("does not create a database at a missing path", async () => {
  await expect(inspectDataHealth(join(root, "absent.db"), attachments)).rejects.toThrow();
});

// REQ-025
it("keeps one read snapshot while writers commit between batches", async () => {
  const insert =
    sqlite.prepare(`INSERT INTO notes(id,title,type,content_data,content_codec,content_size,content_hash,plain_text,created_at,updated_at)
    VALUES (?, '', 'code', x'61', 'identity', 1, ?, 'a', 0, 0)`);
  for (let index = 0; index < 40; index++) insert.run("note-" + index, hash("a"));
  const pending = inspectDataHealth(database, attachments);
  insert.run("concurrent", hash("a"));
  const snapshot = await pending;
  expect(snapshot.notes).toBe(43);
  expect(snapshot.issues).toContainEqual({ kind: "fts-missing", count: 40 });
  expect((await inspectDataHealth(database, attachments)).notes).toBe(44);
});
