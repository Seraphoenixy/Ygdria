import { createHash } from "node:crypto";
import { createReadStream, existsSync, lstatSync, readdirSync, rmSync } from "node:fs";
import { realpath, stat } from "node:fs/promises";
import { isAbsolute, relative, resolve, sep } from "node:path";
import { setImmediate } from "node:timers/promises";
import Database from "better-sqlite3";
import {
  noteContentSchema,
  noteTypes,
  SYSTEM_ROOT_NOTE_ID,
  SYSTEM_TRASH_NOTE_ID,
  plainText,
  type DataHealthReport,
  type HealthIssueKind,
} from "@ygdria/contracts";
import {
  inspectSearchIndex,
  rebuildSearchIndex,
  type SearchIndexDiagnostics,
} from "./projections/search-index.js";
import { decodeStoredContent, type ContentCodec } from "./content-codec.js";
import { rawContentHash, stableContentHash } from "./content-hash.js";

type DoctorIssue = { kind: HealthIssueKind; ids?: string[]; count: number };
export type DoctorReport = {
  sqliteIntegrity: string[];
  foreignKeyViolations: unknown[];
  searchIndex: SearchIndexDiagnostics;
  issues: DoctorIssue[];
  counts: Omit<DataHealthReport, "issues">;
};
export type DoctorFixReport = {
  rebuiltSearchIndex: boolean;
  rebuiltPlainTextCount: number;
  removedTemporaryFiles: number;
  renumberedPlacementCount: number;
  markdownCache: "not-applicable";
};

type NoteRow = {
  id: string;
  type: string;
  content_data: Buffer;
  content_codec: ContentCodec;
  content_hash: string;
  plain_text: string;
  is_protected: number;
};

/** Checks SQLite invariants plus Ygdria's denormalized and filesystem projections. */
export async function inspectDatabase(
  sqlite: Database.Database,
  storageRoot = process.cwd(),
): Promise<DoctorReport> {
  return inspectWithAttachments(sqlite, resolve(storageRoot, "attachments"));
}

async function inspectWithAttachments(sqlite: Database.Database, attachmentRoot: string) {
  // Keep the database snapshot stable across batches, then release it before
  // reading files so attachment hashing does not delay WAL checkpoints.
  const snapshot = sqlite.readonly && !sqlite.inTransaction;
  if (snapshot) sqlite.exec("BEGIN");
  let inspection;
  try {
    inspection = await inspectRows(sqlite);
  } finally {
    if (snapshot) sqlite.exec("ROLLBACK");
  }
  const { attachments, report } = inspection;
  report.issues.push(...(await inspectAttachments(attachments, attachmentRoot)));
  return report;
}

async function inspectRows(sqlite: Database.Database) {
  const issues: DoctorIssue[] = [];
  const integrity = sqlite.prepare("PRAGMA integrity_check").all() as Array<{
    integrity_check: string;
  }>;
  const foreignKeyViolations = sqlite.prepare("PRAGMA foreign_key_check").all();
  const notes = sqlite
    .prepare(
      "SELECT id,type,content_data,content_codec,content_hash,plain_text,is_protected FROM notes",
    )
    .iterate() as Iterable<NoteRow>;
  let noteCount = 0;
  let protectedNotes = 0;
  let revisionCount = 0;
  const invalidJson: string[] = [];
  const invalidContent: string[] = [];
  const hashMismatch: string[] = [];
  const plainTextMismatch: string[] = [];
  const unknownTypes: string[] = [];

  for (const note of notes) {
    noteCount++;
    if (sqlite.readonly && noteCount % 32 === 0) await setImmediate();
    if (!noteTypes.includes(note.type as (typeof noteTypes)[number])) unknownTypes.push(note.id);
    if (note.is_protected) {
      protectedNotes++;
      continue;
    }
    const raw = decodeRow(note);
    if (raw === null) {
      invalidJson.push(note.id);
      continue;
    }
    if (note.type === "code") {
      if (rawContentHash(raw) !== note.content_hash) hashMismatch.push(note.id);
      if (raw !== note.plain_text) plainTextMismatch.push(note.id);
      continue;
    }
    const content = parseContent(raw);
    if (content === null) {
      invalidJson.push(note.id);
      continue;
    }
    if (!noteContentSchema.safeParse(content).success) invalidContent.push(note.id);
    // Creation hashes the serialized document, later saves hash sorted JSON.
    if (rawContentHash(raw) !== note.content_hash && stableContentHash(content) !== note.content_hash)
      hashMismatch.push(note.id);
    if (plainText(content) !== note.plain_text) plainTextMismatch.push(note.id);
  }

  const invalidRevisions: string[] = [];
  const revisions = sqlite
    .prepare("SELECT id,content_data,content_codec,content_hash FROM revisions")
    .iterate() as Iterable<Pick<NoteRow, "id" | "content_data" | "content_codec" | "content_hash">>;
  for (const revision of revisions) {
    revisionCount++;
    if (sqlite.readonly && revisionCount % 32 === 0) await setImmediate();
    const raw = decodeRow(revision);
    // A revision can predate a note type conversion and contain raw code.
    if (raw !== null && rawContentHash(raw) === revision.content_hash) continue;
    const content = raw === null ? null : parseContent(raw);
    if (
      !noteContentSchema.safeParse(content).success ||
      stableContentHash(content) !== revision.content_hash
    ) {
      invalidRevisions.push(revision.id);
    }
  }

  const unplacedNotes = (
    sqlite
      .prepare(
        `SELECT n.id FROM notes n WHERE n.id NOT IN (?,?) AND NOT EXISTS (SELECT 1 FROM placements p WHERE p.note_id=n.id)`,
      )
      .all(SYSTEM_ROOT_NOTE_ID, SYSTEM_TRASH_NOTE_ID) as Array<{ id: string }>
  ).map((row) => row.id);
  const placements = sqlite
    .prepare("SELECT id,parent_placement_id parentId FROM placements")
    .all() as Array<{ id: string; parentId: string | null }>;
  const placementCycles = findPlacementCycles(placements);
  const searchIndex = inspectSearchIndex(sqlite);
  const attachments = sqlite
    .prepare("SELECT id,storage_key storageKey,size,content_hash contentHash FROM attachments")
    .all() as AttachmentRow[];

  addIssue(issues, "invalid-content-json", invalidJson);
  addIssue(issues, "content-schema-invalid", invalidContent);
  addIssue(issues, "content-hash-mismatch", hashMismatch);
  addIssue(issues, "plain-text-mismatch", plainTextMismatch);
  addIssue(issues, "unknown-note-type", unknownTypes);
  addIssue(issues, "invalid-revision", invalidRevisions);
  addIssue(issues, "unplaced-note", unplacedNotes);
  addIssue(issues, "placement-cycle", placementCycles);

  if (searchIndex.hanIndexMismatchCount)
    issues.push({ kind: "han-index-mismatch", count: searchIndex.hanIndexMismatchCount });
  if (searchIndex.protectedNoteIndexCount)
    issues.push({ kind: "fts-protected-note-residue", count: searchIndex.protectedNoteIndexCount });
  if (searchIndex.missingIndexCount)
    issues.push({ kind: "fts-missing", count: searchIndex.missingIndexCount });
  if (searchIndex.deletedNoteIndexCount)
    issues.push({ kind: "fts-deleted-note-residue", count: searchIndex.deletedNoteIndexCount });
  if (searchIndex.danglingIndexCount)
    issues.push({ kind: "fts-dangling", count: searchIndex.danglingIndexCount });
  addIssue(
    issues,
    "fts-duplicate",
    searchIndex.duplicateNoteIds.map((row) => row.noteId),
  );

  const report: DoctorReport = {
    sqliteIntegrity: integrity.map((row) => row.integrity_check),
    foreignKeyViolations,
    searchIndex,
    issues,
    counts: {
      notes: noteCount - protectedNotes,
      protectedNotes,
      revisions: revisionCount,
      placements: placements.length,
      indexedNotes: searchIndex.uniqueIndexedNoteCount,
      attachments: attachments.length,
    },
  };
  return { report, attachments };
}

/** Only aggregate counts cross the HTTP boundary. */
export async function inspectDataHealth(
  source: string | Database.Database,
  attachmentRoot: string,
): Promise<DataHealthReport> {
  const sqlite =
    typeof source === "string"
      ? new Database(source, { readonly: true, fileMustExist: true })
      : source;
  try {
    const report = await inspectWithAttachments(sqlite, attachmentRoot);
    const issues = report.issues.map(({ kind, count }) => ({ kind, count }));
    const integrityErrors = report.sqliteIntegrity.filter((message) => message !== "ok").length;
    if (integrityErrors) issues.unshift({ kind: "sqlite-integrity", count: integrityErrors });
    if (report.foreignKeyViolations.length) {
      issues.unshift({ kind: "foreign-key", count: report.foreignKeyViolations.length });
    }
    return { ...report.counts, issues };
  } finally {
    if (typeof source === "string") sqlite.close();
  }
}

/** Applies only deterministic, non-authoritative projection repairs. */
export function fixDatabase(
  sqlite: Database.Database,
  storageRoot = process.cwd(),
): DoctorFixReport {
  const rebuiltPlainTextCount = rebuildPlainText(sqlite);
  const renumberedPlacementCount = renumberPlacements(sqlite);
  const removedTemporaryFiles = cleanTemporaryFiles(resolve(storageRoot, "attachments-tmp"));
  rebuildSearchIndex(sqlite);
  return {
    rebuiltSearchIndex: true,
    rebuiltPlainTextCount,
    removedTemporaryFiles,
    renumberedPlacementCount,
    markdownCache: "not-applicable",
  };
}

function addIssue(issues: DoctorIssue[], kind: HealthIssueKind, ids: string[]) {
  if (ids.length) issues.push({ kind, ids, count: ids.length });
}

function decodeRow(row: Pick<NoteRow, "content_data" | "content_codec">) {
  try {
    return decodeStoredContent(row.content_data, row.content_codec);
  } catch {
    return null;
  }
}

function parseContent(value: string): unknown | null {
  try {
    return JSON.parse(value);
  } catch {
    return null;
  }
}

function findPlacementCycles(rows: Array<{ id: string; parentId: string | null }>) {
  const parents = new Map(rows.map((row) => [row.id, row.parentId]));
  const cyclic = new Set<string>();
  const visited = new Set<string>();
  for (const start of parents.keys()) {
    const seen = new Set<string>();
    let current: string | null | undefined = start;
    while (current && !visited.has(current)) {
      if (seen.has(current)) {
        while (current && !cyclic.has(current)) {
          cyclic.add(current);
          current = parents.get(current);
        }
        break;
      }
      seen.add(current);
      current = parents.get(current);
    }
    for (const id of seen) visited.add(id);
  }
  return [...cyclic];
}

type AttachmentRow = { id: string; storageKey: string; size: number; contentHash: string };

async function inspectAttachments(
  rows: AttachmentRow[],
  attachmentRoot: string,
): Promise<DoctorIssue[]> {
  const issues: DoctorIssue[] = [];
  const missing: string[] = [];
  const sizeMismatch: string[] = [];
  const hashMismatch: string[] = [];
  const unsafeKey: string[] = [];
  const unreadable: string[] = [];
  let root: string | undefined;
  for (const attachment of rows) {
    if (!/^attachments\/(?:[a-z0-9_-]+\/)*[a-z0-9_-]+$/.test(attachment.storageKey)) {
      unsafeKey.push(attachment.id);
      continue;
    }
    try {
      root ??= await realpath(attachmentRoot);
      const file = await realpath(
        resolve(root, attachment.storageKey.slice("attachments/".length)),
      );
      if (!isWithin(root, file)) {
        unsafeKey.push(attachment.id);
        continue;
      }
      const info = await stat(file);
      if (!info.isFile()) {
        unreadable.push(attachment.id);
        continue;
      }
      if (info.size !== attachment.size) sizeMismatch.push(attachment.id);
      const hash = createHash("sha256");
      for await (const chunk of createReadStream(file)) hash.update(chunk);
      if (hash.digest("hex") !== attachment.contentHash.replace(/^sha256:/, "")) {
        hashMismatch.push(attachment.id);
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") missing.push(attachment.id);
      else unreadable.push(attachment.id);
    }
  }
  addIssue(issues, "attachment-file-missing", missing);
  addIssue(issues, "attachment-size-mismatch", sizeMismatch);
  addIssue(issues, "attachment-hash-mismatch", hashMismatch);
  addIssue(issues, "attachment-storage-key-unsafe", unsafeKey);
  addIssue(issues, "attachment-unreadable", unreadable);
  return issues;
}

function isWithin(root: string, target: string) {
  const path = relative(root, target);
  return path !== "" && !isAbsolute(path) && !path.startsWith(`..${sep}`) && path !== "..";
}

function rebuildPlainText(sqlite: Database.Database) {
  const rows = sqlite
    .prepare("SELECT id,content_data,content_codec,plain_text,is_protected FROM notes")
    .all() as Array<{
    id: string;
    content_data: Buffer;
    content_codec: ContentCodec;
    plain_text: string;
    is_protected: number;
  }>;
  const updates = rows.flatMap((row) => {
    if (row.is_protected) return [];
    const content = parseContent(decodeStoredContent(row.content_data, row.content_codec));
    if (content === null || !noteContentSchema.safeParse(content).success) return [];
    const value = plainText(content);
    return value === row.plain_text ? [] : [{ id: row.id, value }];
  });
  sqlite.exec("BEGIN IMMEDIATE");
  try {
    const update = sqlite.prepare("UPDATE notes SET plain_text=? WHERE id=?");
    for (const row of updates) update.run(row.value, row.id);
    sqlite.exec("COMMIT");
  } catch (error) {
    sqlite.exec("ROLLBACK");
    throw error;
  }
  return updates.length;
}

function renumberPlacements(sqlite: Database.Database) {
  const rows = sqlite
    .prepare(
      "SELECT id,parent_placement_id parentId,position FROM placements ORDER BY parent_placement_id,position,id",
    )
    .all() as Array<{ id: string; parentId: string | null; position: number }>;
  const next = new Map<string, number>();
  const updates: Array<{ id: string; position: number }> = [];
  for (const row of rows) {
    const key = row.parentId ?? "__root__";
    const position = next.get(key) ?? 0;
    next.set(key, position + 1);
    if (row.position !== position) updates.push({ id: row.id, position });
  }
  sqlite.exec("BEGIN IMMEDIATE");
  try {
    const update = sqlite.prepare("UPDATE placements SET position=?,updated_at=? WHERE id=?");
    const timestamp = Date.now();
    for (const row of updates) update.run(row.position, timestamp, row.id);
    sqlite.exec("COMMIT");
  } catch (error) {
    sqlite.exec("ROLLBACK");
    throw error;
  }
  return updates.length;
}

function cleanTemporaryFiles(tempRoot: string) {
  if (!existsSync(tempRoot)) return 0;
  if (lstatSync(tempRoot).isSymbolicLink()) {
    throw new Error("Temporary attachment root must not be a symbolic link");
  }
  let removed = 0;
  const visit = (directory: string) => {
    for (const name of readdirSync(directory)) {
      const entry = resolve(directory, name);
      const stat = lstatSync(entry);
      if (stat.isDirectory()) {
        visit(entry);
        rmSync(entry);
      } else {
        rmSync(entry);
        removed += 1;
      }
    }
  };
  visit(resolve(tempRoot));
  return removed;
}
