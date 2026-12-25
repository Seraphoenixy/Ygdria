import type { NoteRecords } from "../ports/records.js";
import {
  attachmentIdsFromDocument,
  CALENDAR_NOTE_ID,
  CALENDAR_PLACEMENT_ID,
  codeProperties,
  emptyDocument,
  mergeNoteProperties,
  normalizeTags,
  parseProperties,
  plainText,
  readCodeLanguage,
  sameCustomProperties,
  SYSTEM_ROOT_NOTE_ID,
  SYSTEM_ROOT_PLACEMENT_ID,
  SYSTEM_TRASH_NOTE_ID,
  SYSTEM_TRASH_PLACEMENT_ID,
  type CustomProperties,
  type ImportedDates,
  type NoteContent,
} from "@ygdria/contracts";
import {
  ConflictError,
  decideSave,
  mayCreateRevision,
  NotFoundError,
  removedAttachments,
  singleBlockLanguage,
  sourceText,
  treeRules,
} from "@ygdria/domain";
import { randomUUID } from "node:crypto";
import type { ContentCodec, Notebook, NoteRow, PlacementSnapshot } from "../ports/index.js";
import { applyNoteChange, clearPlaintextHistory } from "./apply.js";

const { assertNotSystemNote, assertNotSystemPlacement, assertCanUseAsNormalParent } = treeRules(
  [SYSTEM_ROOT_NOTE_ID, SYSTEM_TRASH_NOTE_ID, CALENDAR_NOTE_ID],
  [SYSTEM_ROOT_PLACEMENT_ID, SYSTEM_TRASH_PLACEMENT_ID, CALENDAR_PLACEMENT_ID],
  SYSTEM_TRASH_PLACEMENT_ID,
);
type NoteStore = NoteRecords &
  Pick<
    Notebook,
    | "addNoteToSearchIndex"
    | "decodeStoredContent"
    | "enableSecureDeletion"
    | "encodeCiphertextContent"
    | "encodeDocumentContent"
    | "enqueueStorageCleanup"
    | "pruneNoteRevisions"
    | "purgePlaintextResidue"
    | "rawContentHash"
    | "recordChange"
    | "removeNoteFromSearchIndex"
    | "replaceNoteLinks"
    | "run"
    | "stableContentHash"
    | "trashNote"
  >;

export function noteCommands(repo: NoteStore) {
  // `updated_at` is used as a last-writer-wins version by sync. Date.now() alone
  // can return the same value for consecutive mutations, causing a causally later
  // delete/restore to be discarded by a peer's strict version comparison.
  let lastTimestamp = 0;

  const now = () => {
    const current = Date.now();
    if (lastTimestamp > current + 86_400_000) lastTimestamp = current;
    lastTimestamp = Math.max(current, lastTimestamp + 1);
    return lastTimestamp;
  };
  const id = () => randomUUID();

  function create(input: {
    importedDates?: ImportedDates;
    title: string;
    parentPlacementId?: string | null;
    type?: "text" | "code";
    content?: NoteContent;
    code?: string;
    codeLanguage?: string;
    tags?: string[];
    customProperties?: CustomProperties;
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
    assertParent(parentPlacementId);
    assertCanUseAsNormalParent(parentPlacementId);
    const rawContent = noteType === "code" ? code : JSON.stringify(document);
    // 富文本先创建空笔记以分配引用目标。首次写入正文时，修改时间必须严格递增。
    const dates = input.importedDates;
    const created = dates ? Date.parse(dates.createdAt) : t;
    const updated = dates ? Date.parse(dates.updatedAt) : t;
    const validDates = created >= 0 && created <= updated && updated <= t;
    const placeholder = dates !== undefined && noteType === "text" && input.content === undefined;
    // 源时间相同时仅把空占位的修改时间提前 1 ms。同步端保留首次收到的创建时间。
    const initialUpdated = placeholder ? Math.min(created, updated - 1) : updated;
    const stored = repo.encodeDocumentContent(rawContent);
    const propsJson =
      noteType === "code"
        ? codeProperties(input.codeLanguage ?? "plaintext", mergeNoteProperties(input))
        : mergeNoteProperties(input);
    const p = repo.nextPosition(parentPlacementId);
    repo.run(() => {
      repo.insertNote({
        id: noteId,
        title: input.title,
        type: noteType,
        data: stored.data,
        codec: stored.codec,
        size: stored.size,
        hash: repo.rawContentHash(rawContent),
        text: noteType === "code" ? code : plainText(document),
        properties: propsJson,
        version: 1,
        deletedAt: null,
        createdAt: validDates ? created : t,
        updatedAt: validDates ? initialUpdated : t,
      });
      repo.insertPlacement({
        id: placementId,
        noteId,
        parentId: parentPlacementId,
        position: p.p,
        createdAt: t,
        updatedAt: t,
      });
      applyNoteChange(repo, {
        id: noteId,
        type: noteType,
        protected: false,
        body: stored,
        kind: "created",
      });
      repo.recordChange("placement", placementId, "created");
    });
    return get(noteId)!;
  }
  function createToday(input: { title: string; content?: NoteContent }) {
    return create({ ...input, parentPlacementId: ensureCalendarDay() });
  }
  /** Return today's calendar-day note, creating only the calendar hierarchy. */
  function ensureTodayNote() {
    const dayPlacementId = ensureCalendarDay();
    const row = repo.calendarNote(dayPlacementId);
    if (!row?.noteId) throw new NotFoundError("Today's calendar day was not created");
    return get(row.noteId)!;
  }
  function get(noteId: string) {
    const row = repo.readNote(noteId);
    return row ? detail(row) : null;
  }
  function trashDetail(noteId: string) {
    const row = repo.trashNote(noteId, SYSTEM_TRASH_PLACEMENT_ID);
    if (!row) throw new NotFoundError();
    const note = detail(row);
    const { id, title, type, content, version, createdAt, updatedAt, customProperties } = note;
    return {
      id,
      title,
      type,
      content,
      version,
      createdAt,
      updatedAt,
      customProperties,
      contentCiphertext: note.isProtected ? note.contentCiphertext : undefined,
      deletedAt: new Date(row.deleted_at).toISOString(),
    };
  }
  function detail(row: NoteRow) {
    if (row.is_protected) {
      return {
        id: row.id,
        title: "",
        type: row.type,
        content: null,
        contentCiphertext: repo.decodeStoredContent(
          row.content_data,
          row.content_codec as ContentCodec,
        ),
        version: row.version,
        createdAt: new Date(row.created_at).toISOString(),
        updatedAt: new Date(row.updated_at).toISOString(),
        archivedAt: row.archived_at ?? null,
        isProtected: true as const,
      };
    }
    const properties = parseProperties(row.properties_json);
    return {
      id: row.id,
      title: row.title,
      type: row.type,
      codeLanguage: row.type === "code" ? readCodeLanguage(row.properties_json) : undefined,
      tags: properties.tags ?? [],
      customProperties: properties.customProperties,
      content:
        row.type === "code"
          ? repo.decodeStoredContent(row.content_data, row.content_codec as ContentCodec)
          : (JSON.parse(
              repo.decodeStoredContent(row.content_data, row.content_codec as ContentCodec),
            ) as NoteContent),
      version: row.version,
      createdAt: new Date(row.created_at).toISOString(),
      updatedAt: new Date(row.updated_at).toISOString(),
      archivedAt: row.archived_at ?? null,
      isProtected: false as const,
    };
  }
  function isArchived(noteId: string) {
    const row = repo.archiveTime(noteId);
    if (!row) throw new NotFoundError();
    return row.archivedAt !== null;
  }
  function archiveNote(noteId: string, archived: boolean) {
    repo.run(() => changeArchiveState(noteId, archived, true));
    return get(noteId)!;
  }

  function changeArchiveState(noteId: string, archived: boolean, root: boolean): boolean {
    if (root) assertNotSystemNote(noteId);
    else if ([SYSTEM_ROOT_NOTE_ID, SYSTEM_TRASH_NOTE_ID, CALENDAR_NOTE_ID].includes(noteId))
      return false;
    const row = repo.archiveState(noteId);
    if (!row || row.deleted_at !== null || row.is_protected) {
      if (!root) return false;
      if (!row) throw new NotFoundError();
      if (row.deleted_at !== null)
        throw new ConflictError("Deleted notes must be restored before changing archive status");
      throw new ConflictError("Protected notes cannot be archived");
    }
    if ((row.archived_at !== null) === archived) return false;
    const timestamp = now();
    repo.setArchive(archived ? timestamp : null, timestamp, noteId);
    repo.recordChange("note", noteId, "updated");
    return true;
  }

  function archiveSubtree(noteId: string, archived: boolean) {
    return repo.run(() => {
      let changed = Number(changeArchiveState(noteId, archived, true));
      for (const id of placementSubtreeNoteIdsForNote(noteId)) {
        if (id !== noteId && changeArchiveState(id, archived, false)) changed++;
      }
      return changed;
    });
  }
  function setProtected(
    noteId: string,
    input:
      | { expectedVersion: number; protected: true; contentCiphertext: string }
      | {
          expectedVersion: number;
          protected: false;
          title: string;
          content: NoteContent | string;
          propertiesJson?: string;
        },
  ) {
    assertNotSystemNote(noteId);
    const row = repo.protectionState(noteId);
    if (!row) throw new NotFoundError();
    if (row.version !== input.expectedVersion) throw new ConflictError(undefined, row.version);
    if (!input.protected && (row.type === "code") !== (typeof input.content === "string"))
      throw new ConflictError("Protected content type mismatch");
    if (Boolean(row.is_protected) === input.protected) return get(noteId)!;
    if (input.protected && row.type !== "code") {
      const document = JSON.parse(
        repo.decodeStoredContent(row.content_data, row.content_codec as ContentCodec),
      ) as NoteContent;
      if (attachmentIdsFromDocument(document).size > 0)
        throw new ConflictError("Remove attachments before protecting this note");
    }
    // Enable secure deletion before removing the old FTS and revision rows.
    repo.enableSecureDeletion();
    repo.run(() => {
      if (input.protected) {
        const { contentCiphertext } = input as { protected: true; contentCiphertext: string };
        const stored = repo.encodeCiphertextContent(contentCiphertext);
        repo.removeNoteFromSearchIndex(noteId);
        const saved = repo.protectNote({
          expectedVersion: input.expectedVersion,
          data: stored.data,
          codec: stored.codec,
          size: stored.size,
          hash: repo.rawContentHash(contentCiphertext),
          updatedAt: now(),
          id: noteId,
        });
        if (!saved.changes) throw new ConflictError();
        applyNoteChange(repo, {
          id: noteId,
          type: row.type,
          protected: true,
          body: stored,
          kind: "updated",
        });
        clearPlaintextHistory(repo, noteId, repo.recordChange);
      } else {
        const { title, content, propertiesJson } = input as {
          protected: false;
          title: string;
          content: NoteContent | string;
          propertiesJson?: string;
        };
        const rawContent = row.type === "code" ? String(content) : JSON.stringify(content);
        const stored = repo.encodeDocumentContent(rawContent);
        const indexedText = row.type === "code" ? rawContent : plainText(content as NoteContent);
        const saved = repo.unprotectNote({
          expectedVersion: input.expectedVersion,
          title,
          data: stored.data,
          codec: stored.codec,
          size: stored.size,
          hash: repo.rawContentHash(rawContent),
          text: indexedText,
          properties: propertiesJson ?? "{}",
          updatedAt: now(),
          id: noteId,
        });
        if (!saved.changes) throw new ConflictError();
        applyNoteChange(repo, {
          id: noteId,
          type: row.type,
          protected: false,
          body: stored,
          kind: "updated",
        });
      }
    });
    if (input.protected) purgePlaintextResidue();
    return get(noteId)!;
  }
  /** Rewrites the database after a note becomes protected to reclaim deleted plaintext pages. */
  function purgePlaintextResidue() {
    repo.purgePlaintextResidue();
  }
  function listArchivedNotes() {
    return repo
      .archivedNotes()
      .map((note) => ({ ...note, updatedAt: new Date(note.updatedAt).toISOString() }));
  }
  function update(
    noteId: string,
    input: {
      importedUpdatedAt?: string;
      title?: string;
      type?: "text" | "code";
      content?: NoteContent;
      code?: string;
      codeLanguage?: string;
      tags?: string[];
      customProperties?: CustomProperties;
      contentCiphertext?: string;
      revisionIntervalMs?: number;
      createRevision?: boolean;
      expectedVersion: number;
    },
    restoring = false,
  ) {
    assertNotSystemNote(noteId);
    const old = get(noteId);
    if (!old) {
      if (repo.isDeleted(noteId))
        throw new ConflictError("Deleted notes must be restored before saving");
      throw new NotFoundError();
    }
    const decision = decideSave(old, input);
    if (decision.action === "conflict") throw new ConflictError(undefined, decision.version);
    if (decision.action === "unchanged") return old;
    const t = now();
    if (old.isProtected) {
      // Protected notes: only accept contentCiphertext updates
      const { contentCiphertext } = input;
      if (!contentCiphertext) return old;
      repo.run(() => {
        const stored = repo.encodeCiphertextContent(contentCiphertext);
        const updated = repo.saveCiphertext({
          data: stored.data,
          codec: stored.codec,
          size: stored.size,
          hash: repo.rawContentHash(contentCiphertext),
          updatedAt: t,
          id: noteId,
          expectedVersion: input.expectedVersion,
        });
        if (!updated.changes) throw new ConflictError();
        applyNoteChange(repo, {
          id: noteId,
          type: old.type,
          protected: true,
          body: stored,
          kind: "updated",
        });
      });
      return get(noteId)!;
    }
    if (decision.action === "convert" && input.type) {
      const nextType = input.type;
      const title = input.title ?? old.title;
      const code =
        restoring && input.code !== undefined
          ? input.code
          : old.type === "code"
            ? typeof old.content === "string"
              ? old.content
              : ""
            : sourceText(old.content);
      const document: NoteContent =
        restoring && input.content
          ? input.content
          : old.type === "code"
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
      repo.run(() => {
        repo.removeNoteFromSearchIndex(noteId);
        const previous =
          typeof old.content === "string" ? old.content : JSON.stringify(old.content);
        const previousStored = repo.encodeDocumentContent(previous);
        const revisionId = id();
        repo.insertRevision({
          id: revisionId,
          noteId,
          data: previousStored.data,
          codec: previousStored.codec,
          hash:
            old.type === "code"
              ? repo.rawContentHash(previous)
              : repo.stableContentHash(old.content),
          createdAt: t,
        });
        repo.recordChange("revision", revisionId, "created");
        repo.pruneNoteRevisions(noteId);
        const rawContent = nextType === "code" ? code : JSON.stringify(document);
        const stored = repo.encodeDocumentContent(rawContent);
        const oldPropsJson = repo.properties(noteId)?.properties_json ?? "{}";
        const nextPropsJson =
          nextType === "code"
            ? codeProperties(
                input.codeLanguage ??
                  singleBlockLanguage(document) ??
                  readCodeLanguage(oldPropsJson),
                mergeNoteProperties(input, oldPropsJson),
              )
            : mergeNoteProperties(input, oldPropsJson);
        const updated = repo.changeType({
          title,
          type: nextType,
          data: stored.data,
          codec: stored.codec,
          size: stored.size,
          hash:
            nextType === "code"
              ? repo.rawContentHash(rawContent)
              : repo.stableContentHash(document),
          text: nextType === "code" ? code : plainText(document),
          properties: nextPropsJson,
          updatedAt: t,
          id: noteId,
          expectedVersion: input.expectedVersion,
        });
        if (!updated.changes) throw new ConflictError();
        applyNoteChange(repo, {
          id: noteId,
          type: nextType,
          protected: false,
          body: stored,
          kind: "updated",
        });
        if (nextType === "code" && typeof old.content !== "string") {
          releaseRemovedAttachments(old.content, { type: "doc", content: [] }, t);
        }
      });
      return get(noteId)!;
    }
    // Code and rich text use different projections but share one revision and index transaction.
    const code = old.type === "code";
    const title = input.title ?? old.title;
    const language = input.codeLanguage ?? old.codeLanguage ?? "plaintext";
    const languageChanged = code && language !== (old.codeLanguage ?? "plaintext");
    const next = code ? input.code : input.content;
    const previous = old.content;
    const hash = (body: string | NoteContent) =>
      typeof body === "string" ? repo.rawContentHash(body) : repo.stableContentHash(body);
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
      importedTime !== undefined && importedTime > Date.parse(old.updatedAt) && importedTime <= t;
    const updatedAt = restoreTime ? importedTime : t;
    const tags = input.tags === undefined ? old.tags : (normalizeTags(input.tags) ?? []);
    const sameTags = tags.length === old.tags.length && tags.every((tag) => old.tags.includes(tag));
    if (
      !restoreTime &&
      !contentChanged &&
      title === old.title &&
      !languageChanged &&
      sameTags &&
      (input.customProperties === undefined ||
        sameCustomProperties(input.customProperties, old.customProperties))
    )
      return old;

    repo.run(() => {
      const row = repo.properties(noteId);
      const tagged = mergeNoteProperties(input, row?.properties_json ?? "{}");
      const properties = code ? codeProperties(language, tagged) : tagged;
      repo.removeNoteFromSearchIndex(noteId);
      let body: ReturnType<Notebook["encodeDocumentContent"]> | undefined;
      if (contentChanged && next !== undefined) {
        if (
          input.createRevision !== false &&
          shouldCreateRevision(noteId, t, input.revisionIntervalMs)
        ) {
          const revisionId = id();
          const stored = repo.encodeDocumentContent(
            typeof previous === "string" ? previous : JSON.stringify(previous),
          );
          repo.insertRevision({
            id: revisionId,
            noteId,
            data: stored.data,
            codec: stored.codec,
            hash: previousHash,
            createdAt: t,
          });
          repo.recordChange("revision", revisionId, "created");
          repo.pruneNoteRevisions(noteId);
        }
        const stored = repo.encodeDocumentContent(
          typeof next === "string" ? next : JSON.stringify(next),
        );
        const updated = repo.saveDocument({
          title,
          data: stored.data,
          codec: stored.codec,
          size: stored.size,
          hash: nextHash,
          text: typeof next === "string" ? next : plainText(next),
          properties,
          updatedAt,
          id: noteId,
          expectedVersion: input.expectedVersion,
        });
        if (!updated.changes) throw new ConflictError();
        body = stored;
        if (typeof next !== "string" && typeof previous !== "string") {
          releaseRemovedAttachments(previous, next, t);
        }
      } else {
        const updated = repo.saveAttributes({
          title,
          properties,
          updatedAt,
          noteId,
          expectedVersion: input.expectedVersion,
        });
        if (!updated.changes) throw new ConflictError();
      }
      applyNoteChange(repo, {
        id: noteId,
        type: old.type,
        protected: false,
        body,
        kind: "updated",
      });
    });
    return get(noteId)!;
  }
  function releaseRemovedAttachments(previous: NoteContent, next: NoteContent, timestamp: number) {
    const removed = removedAttachments(previous, next);
    if (removed.length === 0) return;
    const referenced = new Set<string>();
    const rows = repo.readableDocuments();
    for (const row of rows) {
      try {
        for (const id of attachmentIdsFromDocument(
          JSON.parse(repo.decodeStoredContent(row.contentData, row.contentCodec)) as NoteContent,
        ))
          referenced.add(id);
      } catch {
        return; /* invalid documents are handled by doctor; never infer deletion from them */
      }
    }
    for (const attachmentId of removed) {
      if (referenced.has(attachmentId)) continue;
      const attachment = repo.attachmentKey(attachmentId);
      if (!attachment) continue;
      repo.removeAttachment(attachmentId);
      repo.enqueueStorageCleanup(attachment.storageKey, "content-reference-removed", timestamp);
      repo.recordChange("attachment", attachmentId, "deleted");
    }
  }
  function assertParent(placementId: string) {
    const parent = repo.activeParent(placementId);
    if (!parent) throw new NotFoundError("Parent placement not found");
  }
  function isDescendant(placementId: string, ancestorId: string) {
    return Boolean(repo.descendant(ancestorId, placementId));
  }
  function placementSubtree(placementId: string): PlacementSnapshot["placements"] {
    return repo
      .placementSubtree(placementId)
      .map((row) => row as PlacementSnapshot["placements"][number]);
  }
  function placementSubtreeNoteIdsForNote(noteId: string) {
    return repo.subtreeNoteIds(noteId).map((row) => row.note_id as string);
  }
  function placementSubtreesForNote(noteId: string) {
    const roots = repo.placementsForNote(noteId);
    const seen = new Set<string>();
    const placements: PlacementSnapshot["placements"] = [];
    for (const root of roots) {
      for (const placement of placementSubtree(root.id)) {
        if (seen.has(placement.id)) continue;
        seen.add(placement.id);
        placements.push(placement);
      }
    }
    return placements;
  }
  function moveOrphanNotesToTrash(affectedNoteIds: string[], forceNoteId?: string) {
    const t = now();
    const autoTrashedNoteIds: string[] = [];
    for (const noteId of affectedNoteIds) {
      if (noteId === SYSTEM_ROOT_NOTE_ID || noteId === SYSTEM_TRASH_NOTE_ID) continue;
      const hasPlacement = Boolean(repo.hasAnyPlacement(noteId));
      if (noteId !== forceNoteId && hasPlacement) continue;
      repo.removeNoteFromSearchIndex(noteId);
      const updated = repo.moveToTrash(t, t, noteId);
      if (!updated.changes) continue;
      autoTrashedNoteIds.push(noteId);
      const position = repo.trashPosition(SYSTEM_TRASH_PLACEMENT_ID);
      repo.insertTrashPlacement({
        id: id(),
        noteId,
        parentId: SYSTEM_TRASH_PLACEMENT_ID,
        position: position.position,
        createdAt: t,
        updatedAt: t,
      });
    }
    return autoTrashedNoteIds;
  }
  function normalParentExists(placementId: string) {
    return Boolean(repo.activeParent(placementId));
  }
  function shouldCreateRevision(noteId: string, timestamp: number, intervalMs?: number) {
    if (!intervalMs) return true;
    const latest = repo.lastRevision(noteId);
    return mayCreateRevision(latest?.createdAt, timestamp, intervalMs);
  }
  function ensureCalendarDay() {
    const date = new Date();
    const weekdays = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];
    const months = [
      "一月",
      "二月",
      "三月",
      "四月",
      "五月",
      "六月",
      "七月",
      "八月",
      "九月",
      "十月",
      "十一月",
      "十二月",
    ];
    const year = ensureCalendarChild(
      CALENDAR_PLACEMENT_ID,
      String(date.getFullYear()),
      calendarNodeIds(date, "year"),
    );
    const month = ensureCalendarChild(
      year,
      `${String(date.getMonth() + 1).padStart(2, "0")} - ${months[date.getMonth()]}`,
      calendarNodeIds(date, "month"),
    );
    return ensureCalendarChild(
      month,
      `${String(date.getDate()).padStart(2, "0")} - ${weekdays[date.getDay()]}`,
      calendarNodeIds(date, "day"),
    );
  }
  /**
   * Calendar nodes need stable identities: two offline desktops can otherwise
   * both observe a missing day, create different UUIDs, and sync both nodes.
   */
  function calendarNodeIds(date: Date, level: "year" | "month" | "day") {
    const prefix = level === "year" ? "a" : level === "month" ? "b" : "c";
    const dateKey =
      level === "year"
        ? `${date.getFullYear().toString().padStart(4, "0")}000`
        : level === "month"
          ? `${date.getFullYear().toString().padStart(4, "0")}${(date.getMonth() + 1).toString(16)}00`
          : `${date.getFullYear().toString().padStart(4, "0")}${(date.getMonth() + 1).toString(16)}${date.getDate().toString(16).padStart(2, "0")}`;
    const base = `${prefix}${dateKey}-0000-4000`;
    return {
      noteId: `${base}-8001-000000000001`,
      placementId: `${base}-8002-000000000001`,
    };
  }
  function ensureCalendarChild(
    parentPlacementId: string,
    title: string,
    ids: { noteId: string; placementId: string },
  ) {
    const existing = repo.calendarPosition(parentPlacementId, title);
    if (existing) return existing.id;
    create({ title, parentPlacementId, ...ids });
    return ids.placementId;
  }

  return {
    create,
    createToday,
    ensureTodayNote,
    get,
    trashDetail,
    isArchived,
    archiveNote,
    archiveSubtree,
    setProtected,
    purgePlaintextResidue,
    listArchivedNotes,
    update,
    assertNotSystemNote,
    assertNotSystemPlacement,
    assertCanUseAsNormalParent,
    assertParent,
    isDescendant,
    placementSubtree,
    placementSubtreeNoteIdsForNote,
    placementSubtreesForNote,
    moveOrphanNotesToTrash,
    normalParentExists,
    id,
    now,
  };
}
