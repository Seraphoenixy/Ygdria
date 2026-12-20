import { randomUUID } from "node:crypto";
import {
  addNoteToSearchIndex,
  removeNoteFromSearchIndex,
  decodeStoredContent,
  rawContentHash,
  stableContentHash,
  encodeCiphertextContent,
  encodeDocumentContent,
  recordChange,
  recordChanges,
  pruneNoteRevisions,
  replaceNoteLinks,
  type ContentCodec,
  type createDatabase,
} from "@ygdria/database";
import {
  plainText,
  emptyDocument,
  SYSTEM_ROOT_NOTE_ID,
  SYSTEM_ROOT_PLACEMENT_ID,
  SYSTEM_TRASH_NOTE_ID,
  SYSTEM_TRASH_PLACEMENT_ID,
  CALENDAR_NOTE_ID,
  CALENDAR_PLACEMENT_ID,
  attachmentIdsFromDocument,
  type ImportedDates,
  type NoteContent,
} from "@ygdria/shared";
import { readCodeLanguage, readTags, codeProperties, tagsProperties } from "./properties-utils.js";
type Store = ReturnType<typeof createDatabase>;

// Preserve source line breaks and adjacent text split by inline marks.
function sourceText(value: unknown): string {
  if (!value || typeof value !== "object") return "";
  const node = value as { type?: string; text?: string; attrs?: { title?: string }; content?: unknown[] };
  if (node.type === "text") return node.text ?? "";
  if (node.type === "hardBreak") return "\n";
  if (node.type === "noteReference") return node.attrs?.title ?? "";
  const inline = ["paragraph", "heading", "codeBlock"].includes(node.type ?? "");
  return node.content?.map(sourceText).join(inline ? "" : "\n") ?? "";
}

function singleBlockLanguage(document: NoteContent): string | undefined {
  if (document.content?.length !== 1) return;
  const block = document.content[0] as { type?: string; attrs?: { language?: unknown } } | null;
  const language = block?.attrs?.language;
  if (block?.type === "codeBlock" && typeof language === "string" && language && language.length <= 64)
    return language;
}

// `updated_at` is used as a last-writer-wins version by sync. Date.now() alone
// can return the same value for consecutive mutations, causing a causally later
// delete/restore to be discarded by a peer's strict version comparison.
let lastTimestamp = 0;

export const now = () => {
  const current = Date.now();
  if (lastTimestamp > current + 86_400_000) lastTimestamp = current;
  lastTimestamp = Math.max(current, lastTimestamp + 1);
  return lastTimestamp;
};
export const id = () => randomUUID();
export type PlacementSnapshot = {
  placements: Array<{
    id: string;
    noteId: string;
    parentPlacementId: string | null;
    position: number;
    createdAt: number;
    updatedAt: number;
  }>;
  autoTrashedNoteIds: string[];
};
// Row shapes returned by better-sqlite3 queries. These mirror the column
// aliases used in the SQL strings and replace `any` escapes at query sites.
type NoteRow = {
  id: string;
  title: string;
  type: string;
  content_data: Buffer;
  content_codec: string;
  properties_json: string;
  version: number;
  archived_at: number | null;
  created_at: number;
  updated_at: number;
  is_protected: 0 | 1;
};
export type TreeRow = {
  placementId: string;
  noteId: string;
  parentPlacementId: string | null;
  position: number;
  title: string;
  contentData: Buffer | null;
  contentCodec: string;
  isProtected: 0 | 1;
  type: string;
  isTrashed: 0 | 1;
  isArchived: 0 | 1;
  isSystem: 0 | 1;
  isCalendar: 0 | 1;
  isTrash: 0 | 1;
};
export type PositionRow = { p: number };
type ArchivedNoteRow = {
  id: string;
  title: string;
  archivedAt: number;
  updatedAt: number;
};
export type RevisionRow = {
  id: string;
  contentHash: string;
  createdAt: number;
};
export type SearchRow = {
  noteId: string;
  title: string;
  snippet: string;
  updatedAt: number;
  isArchived: 0 | 1;
};
export type IdRow = { id: string };
type NoteIdRow = { note_id: string };
export class NotFoundError extends Error {
  constructor(message = "Not found") {
    super(message);
  }
}
export class ConflictError extends Error {
  constructor(message = "Note changed elsewhere; refresh before saving.", public readonly currentVersion?: number) {
    super(message);
  }
}
export class NoteServiceBase {
  constructor(protected store: Store) {}
  create(input: {
    importedDates?: ImportedDates;
    title: string;
    parentPlacementId?: string | null;
    type?: "text" | "code";
    content?: NoteContent;
    code?: string;
    codeLanguage?: string;
    tags?: string[];
    noteId?: string;
    placementId?: string;
  }) {
    const t = now(),
      noteId = input.noteId ?? id(),
      placementId = input.placementId ?? id(),
      noteType = input.type ?? "text",
      document = input.content ?? emptyDocument,
      code = input.code ?? "",
      parentPlacementId = input.parentPlacementId ?? SYSTEM_ROOT_PLACEMENT_ID;
    this.assertParent(parentPlacementId);
    this.assertCanUseAsNormalParent(parentPlacementId);
    const rawContent = noteType === "code" ? code : JSON.stringify(document);
    // 富文本先创建空笔记以分配引用目标。首次写入正文时，修改时间必须严格递增。
    const dates = input.importedDates;
    const created = dates ? Date.parse(dates.createdAt) : t;
    const updated = dates ? Date.parse(dates.updatedAt) : t;
    const validDates = created >= 0 && created <= updated && updated <= t;
    const placeholder = dates !== undefined && noteType === "text" && input.content === undefined;
    // 源时间相同时仅把空占位的修改时间提前 1 ms。同步端保留首次收到的创建时间。
    const initialUpdated = placeholder ? Math.min(created, updated - 1) : updated;
    const stored = encodeDocumentContent(rawContent);
    const propsJson =
      noteType === "code"
        ? codeProperties(input.codeLanguage ?? "plaintext", tagsProperties(input.tags))
        : tagsProperties(input.tags);
    const p = this.store.sqlite
      .prepare(
        "SELECT COALESCE(MAX(position),-1)+1 p FROM placements WHERE parent_placement_id IS ?",
      )
      .get(parentPlacementId) as { p: number };
    this.store.sqlite.transaction(() => {
      this.store.sqlite
        .prepare(
          "INSERT INTO notes (id,title,type,content_data,content_codec,content_size,content_hash,plain_text,properties_json,version,deleted_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
        )
        .run(
          noteId,
          input.title,
          noteType,
          stored.data,
          stored.codec,
          stored.size,
          rawContentHash(rawContent),
          noteType === "code" ? code : plainText(document),
          propsJson,
          1,
          null,
          validDates ? created : t,
          validDates ? initialUpdated : t,
        );
      this.store.sqlite
        .prepare("INSERT INTO placements VALUES (?,?,?,?,?,?)")
        .run(placementId, noteId, parentPlacementId, p.p, t, t);
      replaceNoteLinks(this.store.sqlite, noteId, stored.data, stored.codec);
      addNoteToSearchIndex(this.store.sqlite, noteId);
      recordChange(this.store.sqlite, "note", noteId, "created");
      recordChange(this.store.sqlite, "placement", placementId, "created");
    })();
    return this.get(noteId)!;
  }
  createToday(input: { title: string; content?: NoteContent }) {
    return this.create({ ...input, parentPlacementId: this.ensureCalendarDay() });
  }
  protected ensureCalendarDay(): string {
    throw new Error("Calendar support is not available on the base service");
  }
  /** Return today's calendar-day note, creating only the calendar hierarchy. */
  ensureTodayNote() {
    const dayPlacementId = this.ensureCalendarDay();
    const row = this.store.sqlite
      .prepare("SELECT note_id noteId FROM placements WHERE id=?")
      .get(dayPlacementId) as { noteId?: string } | undefined;
    if (!row?.noteId) throw new NotFoundError("Today's calendar day was not created");
    return this.get(row.noteId)!;
  }
  get(noteId: string) {
    const row = this.store.sqlite
      .prepare(
        `SELECT id,title,type,content_data,content_codec,properties_json,version,
          archived_at,created_at,updated_at,is_protected
         FROM notes WHERE id=? AND deleted_at IS NULL`,
      )
      .get(noteId) as NoteRow | undefined;
    if (!row) return null;
    if (row.is_protected) {
      return {
        id: row.id,
        title: "",
        type: row.type,
        content: null,
        contentCiphertext: decodeStoredContent(row.content_data, row.content_codec as ContentCodec),
        version: row.version,
        createdAt: new Date(row.created_at).toISOString(),
        updatedAt: new Date(row.updated_at).toISOString(),
        archivedAt: row.archived_at ?? null,
        isProtected: true as const,
      };
    }
    return {
      id: row.id,
      title: row.title,
      type: row.type,
      codeLanguage: row.type === "code" ? readCodeLanguage(row.properties_json) : undefined,
      tags: row.is_protected ? [] : readTags(row.properties_json),
      content:
        row.type === "code"
          ? decodeStoredContent(row.content_data, row.content_codec as ContentCodec)
          : (JSON.parse(
              decodeStoredContent(row.content_data, row.content_codec as ContentCodec),
            ) as NoteContent),
      version: row.version,
      createdAt: new Date(row.created_at).toISOString(),
      updatedAt: new Date(row.updated_at).toISOString(),
      archivedAt: row.archived_at ?? null,
      isProtected: false as const,
    };
  }
  isArchived(noteId: string) {
    const row = this.store.sqlite
      .prepare("SELECT archived_at archivedAt FROM notes WHERE id=?")
      .get(noteId) as { archivedAt: number | null } | undefined;
    if (!row) throw new NotFoundError();
    return row.archivedAt !== null;
  }
  archiveNote(noteId: string, archived: boolean) {
    this.assertNotSystemNote(noteId);
    const row = this.store.sqlite
      .prepare(
        "SELECT deleted_at deletedAt,archived_at archivedAt,is_protected isProtected FROM notes WHERE id=?",
      )
      .get(noteId) as
      { deletedAt: number | null; archivedAt: number | null; isProtected: number } | undefined;
    if (!row) throw new NotFoundError();
    if (row.deletedAt !== null)
      throw new ConflictError("Deleted notes must be restored before changing archive status");
    if (Boolean(row.isProtected)) throw new ConflictError("Protected notes cannot be archived");
    if ((row.archivedAt !== null) === archived) return this.get(noteId)!;
    const timestamp = now();
    this.store.sqlite
      .prepare("UPDATE notes SET archived_at=?,updated_at=?,version=version+1 WHERE id=?")
      .run(archived ? timestamp : null, timestamp, noteId);
    recordChange(this.store.sqlite, "note", noteId, "updated");
    return this.get(noteId)!;
  }
  /**
   * Archives (or restores) a note together with every note in its subtree. The
   * root is validated and archived by `archiveNote` first, so a system, deleted,
   * or protected root still throws. Descendants that are protected (cannot be
   * archived) or already in the target state are skipped. Returns the number of
   * notes whose archive state actually changed.
   */
  archiveSubtree(noteId: string, archived: boolean) {
    this.archiveNote(noteId, archived);
    const ids = this.placementSubtreeNoteIdsForNote(noteId);
    let changed = 1;
    this.store.sqlite.transaction(() => {
      for (const id of ids) {
        if (id === noteId) continue;
        if (id === SYSTEM_ROOT_NOTE_ID || id === SYSTEM_TRASH_NOTE_ID || id === CALENDAR_NOTE_ID)
          continue;
        const row = this.store.sqlite
          .prepare(
            "SELECT deleted_at deletedAt,archived_at archivedAt,is_protected isProtected FROM notes WHERE id=?",
          )
          .get(id) as
          { deletedAt: number | null; archivedAt: number | null; isProtected: number } | undefined;
        if (!row || row.deletedAt !== null) continue;
        if (Boolean(row.isProtected)) continue;
        if ((row.archivedAt !== null) === archived) continue;
        const timestamp = now();
        this.store.sqlite
          .prepare("UPDATE notes SET archived_at=?,updated_at=?,version=version+1 WHERE id=?")
          .run(archived ? timestamp : null, timestamp, id);
        recordChange(this.store.sqlite, "note", id, "updated");
        changed++;
      }
    })();
    return changed;
  }
  setProtected(
    noteId: string,
    input:
      | { protected: true; contentCiphertext: string }
      | { protected: false; title: string; content: NoteContent | string; propertiesJson?: string },
  ) {
    this.assertNotSystemNote(noteId);
    const row = this.store.sqlite
      .prepare("SELECT type,is_protected,content_data,content_codec FROM notes WHERE id=? AND deleted_at IS NULL")
      .get(noteId) as Pick<NoteRow, "type" | "is_protected" | "content_data" | "content_codec"> | undefined;
    if (!row) throw new NotFoundError();
    if (Boolean(row.is_protected) === input.protected) return this.get(noteId)!;
    if (input.protected && row.type !== "code") {
      const document = JSON.parse(
        decodeStoredContent(row.content_data, row.content_codec as ContentCodec),
      ) as NoteContent;
      if (attachmentIdsFromDocument(document).size > 0)
        throw new ConflictError("Remove attachments before protecting this note");
    }
    // Enable secure deletion before removing the old FTS and revision rows.
    this.store.sqlite.pragma("secure_delete=ON");
    this.store.sqlite.transaction(() => {
      if (input.protected) {
        const { contentCiphertext } = input as { protected: true; contentCiphertext: string };
        const stored = encodeCiphertextContent(contentCiphertext);
        removeNoteFromSearchIndex(this.store.sqlite, noteId);
        this.store.sqlite
          .prepare(
            "UPDATE notes SET title='',content_data=?,content_codec=?,content_size=?,content_hash=?,plain_text='',properties_json='{}',is_protected=1,version=version+1,updated_at=? WHERE id=?",
          )
          .run(
            stored.data,
            stored.codec,
            stored.size,
            rawContentHash(contentCiphertext),
            now(),
            noteId,
          );
        const revisionIds = this.store.sqlite
          .prepare("SELECT id FROM revisions WHERE note_id=?")
          .all(noteId) as Array<{ id: string }>;
        this.store.sqlite.prepare("DELETE FROM revisions WHERE note_id=?").run(noteId);
        recordChange(this.store.sqlite, "note", noteId, "updated");
        recordChanges(
          this.store.sqlite,
          revisionIds.map(({ id }) => ({
            entityType: "revision",
            entityId: id,
            changeKind: "deleted" as const,
          })),
        );
      } else {
        const { title, content, propertiesJson } = input as {
          protected: false;
          title: string;
          content: NoteContent | string;
          propertiesJson?: string;
        };
        const rawContent = row.type === "code" ? String(content) : JSON.stringify(content);
        const stored = encodeDocumentContent(rawContent);
        const indexedText = row.type === "code" ? rawContent : plainText(content as NoteContent);
        this.store.sqlite
          .prepare(
            "UPDATE notes SET title=?,content_data=?,content_codec=?,content_size=?,content_hash=?,plain_text=?,properties_json=?,is_protected=0,version=version+1,updated_at=? WHERE id=?",
          )
          .run(
            title,
            stored.data,
            stored.codec,
            stored.size,
            rawContentHash(rawContent),
            indexedText,
            propertiesJson ?? "{}",
            now(),
            noteId,
          );
        addNoteToSearchIndex(this.store.sqlite, noteId);
        recordChange(this.store.sqlite, "note", noteId, "updated");
      }
    })();
    if (input.protected) this.purgePlaintextResidue();
    return this.get(noteId)!;
  }
  /** Rewrites the database after a note becomes protected to reclaim deleted plaintext pages. */
  purgePlaintextResidue() {
    this.store.sqlite.pragma("wal_checkpoint(TRUNCATE)");
    this.store.sqlite.exec("VACUUM");
    this.store.sqlite.pragma("wal_checkpoint(TRUNCATE)");
  }
  listArchivedNotes() {
    return (
      this.store.sqlite
        .prepare(
          "SELECT id,title,archived_at archivedAt,updated_at updatedAt FROM notes WHERE deleted_at IS NULL AND archived_at IS NOT NULL AND is_protected=0 ORDER BY archived_at DESC",
        )
        .all() as ArchivedNoteRow[]
    ).map((note) => ({ ...note, updatedAt: new Date(note.updatedAt).toISOString() }));
  }
  update(
    noteId: string,
    input: {
      importedUpdatedAt?: string;
      title?: string;
      type?: "text" | "code";
      content?: NoteContent;
      code?: string;
      codeLanguage?: string;
      tags?: string[];
      contentCiphertext?: string;
      revisionIntervalMs?: number;
      createRevision?: boolean;
      expectedVersion: number;
    },
  ) {
    this.assertNotSystemNote(noteId);
    const old = this.get(noteId);
    if (!old) throw new NotFoundError();
    if (input.expectedVersion !== old.version) throw new ConflictError(undefined, old.version);
    const t = now();
    if (old.isProtected) {
      // Protected notes: only accept contentCiphertext updates
      if (!input.contentCiphertext) return old;
      const updated = this.store.sqlite
        .prepare(
          "UPDATE notes SET content_data=?, content_codec=?, content_size=?, content_hash=?, version=version+1, updated_at=? WHERE id=? AND version=? AND deleted_at IS NULL",
        )
        .run(
          encodeCiphertextContent(input.contentCiphertext).data,
          "ciphertext-v1",
          Buffer.byteLength(input.contentCiphertext),
          rawContentHash(input.contentCiphertext),
          t,
          noteId,
          input.expectedVersion,
        );
      if (!updated.changes) throw new ConflictError();
      recordChange(this.store.sqlite, "note", noteId, "updated");
      return this.get(noteId)!;
    }
    if (input.type && input.type !== old.type) {
      const nextType = input.type;
      const title = input.title ?? old.title;
      const code =
        old.type === "code"
          ? typeof old.content === "string"
            ? old.content
            : ""
          : sourceText(old.content);
      const document: NoteContent =
        old.type === "code"
          ? {
              type: "doc",
              content: [
                {
                  type: "codeBlock",
                  attrs: { language: old.codeLanguage ?? "plaintext" },
                  content: code ? [{ type: "text", text: code }] : [],
                },
              ],
            }
          : (old.content as NoteContent);
      this.store.sqlite.transaction(() => {
        removeNoteFromSearchIndex(this.store.sqlite, noteId);
        const previous = old.type === "code" ? code : JSON.stringify(old.content);
        const previousStored = encodeDocumentContent(previous);
        const revisionId = id();
        this.store.sqlite
          .prepare(
            "INSERT INTO revisions (id,note_id,content_data,content_codec,content_hash,created_at) VALUES (?,?,?,?,?,?)",
          )
          .run(
            revisionId,
            noteId,
            previousStored.data,
            previousStored.codec,
            old.type === "code"
              ? rawContentHash(previous)
              : stableContentHash(old.content),
            t,
          );
        recordChange(this.store.sqlite, "revision", revisionId, "created");
        pruneNoteRevisions(this.store.sqlite, noteId);
        const rawContent = nextType === "code" ? code : JSON.stringify(document);
        const stored = encodeDocumentContent(rawContent);
        const oldPropsJson =
          (
            this.store.sqlite
              .prepare("SELECT properties_json FROM notes WHERE id=?")
              .get(noteId) as { properties_json: string } | undefined
          )?.properties_json ?? "{}";
        const nextPropsJson =
          nextType === "code"
            ? codeProperties(
                input.codeLanguage ?? singleBlockLanguage(document) ?? readCodeLanguage(oldPropsJson),
                tagsProperties(input.tags, oldPropsJson),
              )
            : tagsProperties(input.tags, oldPropsJson);
        const updated = this.store.sqlite
          .prepare(
            "UPDATE notes SET title=?,type=?,content_data=?,content_codec=?,content_size=?,content_hash=?,plain_text=?,properties_json=?,version=version+1,updated_at=? WHERE id=? AND version=? AND deleted_at IS NULL",
          )
          .run(
            title,
            nextType,
            stored.data,
            stored.codec,
            stored.size,
            nextType === "code" ? rawContentHash(rawContent) : stableContentHash(document),
            nextType === "code" ? code : plainText(document),
            nextPropsJson,
            t,
            noteId,
            input.expectedVersion,
          );
        if (!updated.changes) throw new ConflictError();
        addNoteToSearchIndex(this.store.sqlite, noteId);
        recordChange(this.store.sqlite, "note", noteId, "updated");
      })();
      return this.get(noteId)!;
    }
    // Code and rich text use different projections but share one revision and index transaction.
    const code = old.type === "code";
    const title = input.title ?? old.title;
    const language = input.codeLanguage ?? old.codeLanguage ?? "plaintext";
    const languageChanged = code && language !== (old.codeLanguage ?? "plaintext");
    const next = code ? input.code : input.content;
    const previous = old.content;
    const hash = (body: string | NoteContent) =>
      typeof body === "string" ? rawContentHash(body) : stableContentHash(body);
    const previousHash = next === undefined ? undefined : hash(previous);
    const nextHash = next === undefined ? undefined : hash(next);
    const contentChanged = nextHash !== previousHash;
    const importedTime =
      input.importedUpdatedAt &&
      old.version === 1 &&
      !code &&
      input.content &&
      (old.createdAt === old.updatedAt ||
        Date.parse(old.createdAt) === Date.parse(old.updatedAt) + 1) &&
      JSON.stringify(previous) === JSON.stringify(emptyDocument)
        ? Date.parse(input.importedUpdatedAt)
        : undefined;
    const restoreTime =
      importedTime !== undefined &&
      importedTime > Date.parse(old.updatedAt) &&
      importedTime <= t;
    const updatedAt = restoreTime ? importedTime : t;
    if (
      !restoreTime && !contentChanged && title === old.title &&
      !languageChanged && input.tags === undefined
    )
      return old;

    const { sqlite } = this.store;
    sqlite.transaction(() => {
      const row = sqlite.prepare("SELECT properties_json FROM notes WHERE id=?")
        .get(noteId) as { properties_json: string } | undefined;
      const tagged = tagsProperties(input.tags, row?.properties_json ?? "{}");
      const properties = code ? codeProperties(language, tagged) : tagged;
      removeNoteFromSearchIndex(sqlite, noteId);
      if (contentChanged && next !== undefined) {
        if (input.createRevision !== false &&
            this.shouldCreateRevision(noteId, t, input.revisionIntervalMs)) {
          const revisionId = id();
          const stored = encodeDocumentContent(
            typeof previous === "string" ? previous : JSON.stringify(previous),
          );
          sqlite.prepare(
            "INSERT INTO revisions (id,note_id,content_data,content_codec,content_hash,created_at) VALUES (?,?,?,?,?,?)",
          ).run(revisionId, noteId, stored.data, stored.codec, previousHash, t);
          recordChange(sqlite, "revision", revisionId, "created");
          pruneNoteRevisions(sqlite, noteId);
        }
        const stored = encodeDocumentContent(typeof next === "string" ? next : JSON.stringify(next));
        const updated = sqlite.prepare(
          "UPDATE notes SET title=?,content_data=?,content_codec=?,content_size=?,content_hash=?,plain_text=?,properties_json=?,version=version+1,updated_at=? WHERE id=? AND version=? AND deleted_at IS NULL",
        ).run(
          title, stored.data, stored.codec, stored.size, nextHash,
          typeof next === "string" ? next : plainText(next),
          properties, updatedAt, noteId, input.expectedVersion,
        );
        if (!updated.changes) throw new ConflictError();
        if (typeof next !== "string" && typeof previous !== "string") {
          replaceNoteLinks(sqlite, noteId, stored.data, stored.codec);
          this.releaseRemovedAttachments(previous, next, t);
        }
      } else {
        const updated = sqlite.prepare(
          "UPDATE notes SET title=?,properties_json=?,version=version+1,updated_at=? WHERE id=? AND version=? AND deleted_at IS NULL",
        ).run(title, properties, updatedAt, noteId, input.expectedVersion);
        if (!updated.changes) throw new ConflictError();
      }
      addNoteToSearchIndex(sqlite, noteId);
      recordChange(sqlite, "note", noteId, "updated");
    })();
    return this.get(noteId)!;
  }
  private releaseRemovedAttachments(previous: NoteContent, next: NoteContent, timestamp: number) {
    const prior = attachmentIdsFromDocument(previous);
    if (prior.size === 0) return;
    const retained = attachmentIdsFromDocument(next);
    const removed = [...prior].filter((attachmentId) => !retained.has(attachmentId));
    if (removed.length === 0) return;
    const referenced = new Set<string>();
    const rows = this.store.sqlite
      .prepare(
        "SELECT content_data contentData,content_codec contentCodec FROM notes WHERE is_protected=0 AND type<>'code'",
      )
      .iterate() as Iterable<{ contentData: Buffer; contentCodec: ContentCodec }>;
    for (const row of rows) {
      try {
        for (const id of attachmentIdsFromDocument(
          JSON.parse(decodeStoredContent(row.contentData, row.contentCodec)) as NoteContent,
        ))
          referenced.add(id);
      } catch {
        return; /* invalid documents are handled by doctor; never infer deletion from them */
      }
    }
    for (const attachmentId of removed) {
      if (referenced.has(attachmentId)) continue;
      const attachment = this.store.sqlite
        .prepare("SELECT storage_key storageKey FROM attachments WHERE id=?")
        .get(attachmentId) as { storageKey: string } | undefined;
      if (!attachment) continue;
      this.store.sqlite.prepare("DELETE FROM attachments WHERE id=?").run(attachmentId);
      this.store.sqlite
        .prepare(
          "INSERT OR IGNORE INTO storage_cleanup_jobs(id,storage_key,reason,attempts,created_at) VALUES (?,?,?,?,?)",
        )
        .run(id(), attachment.storageKey, "content-reference-removed", 0, timestamp);
      recordChange(this.store.sqlite, "attachment", attachmentId, "deleted");
    }
  }
  protected assertNotSystemNote(noteId: string) {
    if (noteId === SYSTEM_ROOT_NOTE_ID || noteId === SYSTEM_TRASH_NOTE_ID || noteId === CALENDAR_NOTE_ID)
      throw new ConflictError("System notes are protected");
  }
  protected assertNotSystemPlacement(placementId: string) {
    if (
      placementId === SYSTEM_ROOT_PLACEMENT_ID ||
      placementId === SYSTEM_TRASH_PLACEMENT_ID ||
      placementId === CALENDAR_PLACEMENT_ID
    )
      throw new ConflictError("System placements are protected");
  }
  protected assertCanUseAsNormalParent(placementId: string) {
    if (placementId === SYSTEM_TRASH_PLACEMENT_ID)
      throw new ConflictError("Move a note to the trash through the delete command");
  }
  protected assertParent(placementId: string) {
    const parent = this.store.sqlite
      .prepare(
        "SELECT 1 FROM placements p JOIN notes n ON n.id=p.note_id WHERE p.id=? AND n.deleted_at IS NULL",
      )
      .get(placementId);
    if (!parent) throw new NotFoundError("Parent placement not found");
  }
  protected isDescendant(placementId: string, ancestorId: string) {
    return Boolean(
      this.store.sqlite
        .prepare(
          `WITH RECURSIVE descendants(id) AS (
             SELECT id FROM placements WHERE parent_placement_id=?
             UNION
             SELECT p.id FROM placements p JOIN descendants d ON p.parent_placement_id=d.id
           ) SELECT 1 FROM descendants WHERE id=? LIMIT 1`,
        )
        .get(ancestorId, placementId),
    );
  }
  protected placementSubtree(placementId: string): PlacementSnapshot["placements"] {
    return this.store.sqlite
      .prepare(
        `WITH RECURSIVE subtree(id,note_id,parent_placement_id,position,created_at,updated_at,depth) AS (
           SELECT id,note_id,parent_placement_id,position,created_at,updated_at,0 FROM placements WHERE id=?
           UNION ALL
           SELECT p.id,p.note_id,p.parent_placement_id,p.position,p.created_at,p.updated_at,s.depth+1 FROM placements p JOIN subtree s ON p.parent_placement_id=s.id
         ) SELECT id,note_id noteId,parent_placement_id parentPlacementId,position,created_at createdAt,updated_at updatedAt FROM subtree ORDER BY depth`,
      )
      .all(placementId)
      .map((row) => row as PlacementSnapshot["placements"][number]);
  }
  protected placementSubtreeNoteIdsForNote(noteId: string) {
    return (
      this.store.sqlite
        .prepare(
          `WITH RECURSIVE subtree(id,note_id) AS (
           SELECT id,note_id FROM placements WHERE note_id=?
           UNION ALL
           SELECT p.id,p.note_id FROM placements p JOIN subtree s ON p.parent_placement_id=s.id
         ) SELECT DISTINCT note_id FROM subtree`,
        )
        .all(noteId) as NoteIdRow[]
    ).map((row) => row.note_id as string);
  }
  protected placementSubtreesForNote(noteId: string) {
    const roots = this.store.sqlite
      .prepare("SELECT id FROM placements WHERE note_id=? ORDER BY created_at,id")
      .all(noteId) as Array<{ id: string }>;
    const seen = new Set<string>();
    const placements: PlacementSnapshot["placements"] = [];
    for (const root of roots) {
      for (const placement of this.placementSubtree(root.id)) {
        if (seen.has(placement.id)) continue;
        seen.add(placement.id);
        placements.push(placement);
      }
    }
    return placements;
  }
  protected moveOrphanNotesToTrash(affectedNoteIds: string[], forceNoteId?: string) {
    const t = now();
    const autoTrashedNoteIds: string[] = [];
    for (const noteId of affectedNoteIds) {
      if (noteId === SYSTEM_ROOT_NOTE_ID || noteId === SYSTEM_TRASH_NOTE_ID) continue;
      const hasPlacement = Boolean(
        this.store.sqlite.prepare("SELECT 1 FROM placements WHERE note_id=?").get(noteId),
      );
      if (noteId !== forceNoteId && hasPlacement) continue;
      removeNoteFromSearchIndex(this.store.sqlite, noteId);
      const updated = this.store.sqlite
        .prepare("UPDATE notes SET deleted_at=?,updated_at=? WHERE id=? AND deleted_at IS NULL")
        .run(t, t, noteId);
      if (!updated.changes) continue;
      autoTrashedNoteIds.push(noteId);
      const position = this.store.sqlite
        .prepare(
          "SELECT COALESCE(MAX(position),-1)+1 position FROM placements WHERE parent_placement_id=?",
        )
        .get(SYSTEM_TRASH_PLACEMENT_ID) as { position: number };
      this.store.sqlite
        .prepare(
          "INSERT OR IGNORE INTO placements (id,note_id,parent_placement_id,position,created_at,updated_at) VALUES (?,?,?,?,?,?)",
        )
        .run(id(), noteId, SYSTEM_TRASH_PLACEMENT_ID, position.position, t, t);
    }
    return autoTrashedNoteIds;
  }
  protected normalParentExists(placementId: string) {
    return Boolean(
      this.store.sqlite
        .prepare(
          "SELECT 1 FROM placements p JOIN notes n ON n.id=p.note_id WHERE p.id=? AND n.deleted_at IS NULL",
        )
        .get(placementId),
    );
  }
  private shouldCreateRevision(noteId: string, timestamp: number, intervalMs?: number) {
    if (!intervalMs) return true;
    const latest = this.store.sqlite
      .prepare(
        "SELECT created_at createdAt FROM revisions WHERE note_id=? ORDER BY created_at DESC LIMIT 1",
      )
      .get(noteId) as { createdAt: number } | undefined;
    return !latest || timestamp - latest.createdAt >= intervalMs;
  }
}
export function escapeHtml(s: string) {
  return s.replace(
    /[&<>\"]/g,
    (x) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[x]!,
  );
}
