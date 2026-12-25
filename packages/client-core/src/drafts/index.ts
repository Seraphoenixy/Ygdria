import { sameDocument } from "@ygdria/document";
import type { YgdriaClient } from "@ygdria/api-client";
import { sameCustomProperties, type NoteResponse } from "@ygdria/contracts";

type Patch = Omit<
  Parameters<YgdriaClient["updateNote"]>[1],
  "expectedVersion" | "type" | "revisionIntervalMs"
>;
export type SaveState = "pending" | "saving" | "saved" | "failed" | "conflict";
export type SaveConflict = {
  noteId: string;
  type: NoteResponse["type"];
  isProtected?: boolean;
  localContent?: NoteResponse["content"];
  localTitle?: string;
  localTags?: string[];
  localProperties?: NoteResponse["customProperties"];
  localLanguage?: string;
};
type Entry = {
  base: NoteResponse;
  pending: Patch;
  writing?: Patch;
  running?: Promise<void>;
  encrypting?: Promise<void>;
  retryEncryption?: () => Promise<string>;
  idle?: ReturnType<typeof setTimeout>;
  deadline?: ReturnType<typeof setTimeout>;
  state: SaveState;
  prepare?: Partial<Record<"title" | "markdown", () => void>>;
};
const stopTimers = (entry: Entry) => {
  clearTimeout(entry.idle);
  clearTimeout(entry.deadline);
  entry.idle = entry.deadline = undefined;
};

function changed(base: NoteResponse, patch: Patch) {
  const result = { ...patch };
  if (patch.title === base.title) delete result.title;
  if (patch.code === base.content) delete result.code;
  if (patch.codeLanguage === (base.codeLanguage ?? "plaintext")) delete result.codeLanguage;
  if (patch.content && sameDocument(patch.content, base.content)) delete result.content;
  if (
    patch.tags &&
    JSON.stringify([...patch.tags].sort()) === JSON.stringify([...(base.tags ?? [])].sort())
  )
    delete result.tags;
  if (patch.customProperties && sameCustomProperties(patch.customProperties, base.customProperties))
    delete result.customProperties;
  if (patch.contentCiphertext === base.contentCiphertext) delete result.contentCiphertext;
  return result;
}

function preview(entry: Entry): NoteResponse {
  const patch = { ...entry.writing, ...entry.pending };
  return { ...entry.base, ...patch, content: patch.code ?? patch.content ?? entry.base.content };
}

function asConflict(entry: Entry): SaveConflict {
  const note = preview(entry);
  return {
    noteId: note.id,
    type: note.type,
    isProtected: note.isProtected,
    localContent: note.isProtected ? null : (entry.pending.code ?? entry.pending.content),
    localTitle: entry.pending.title,
    localTags: entry.pending.tags,
    localProperties: entry.pending.customProperties,
    localLanguage: entry.pending.codeLanguage,
  };
}

function encryptDraft(entry: Entry, encrypt: () => Promise<string>, refresh: () => void) {
  entry.retryEncryption = undefined;
  const job = encrypt()
    .then((value) => {
      if (entry.encrypting === job) entry.pending.contentCiphertext = value;
    })
    .catch(() => {
      if (entry.encrypting !== job) return;
      entry.retryEncryption = encrypt;
      if (entry.state !== "conflict") entry.state = "failed";
      refresh();
    })
    .finally(() => {
      if (entry.encrypting === job) entry.encrypting = undefined;
    });
  entry.encrypting = job;
}

type Options = {
  context: { current: { id?: string; editing: boolean; note?: NoteResponse } };
  refresh: () => void;
  setConflict: (
    update: SaveConflict | null | ((prev: SaveConflict | null) => SaveConflict | null),
  ) => void;
  write: (args: { base: NoteResponse; patch: Patch }) => Promise<NoteResponse>;
  published: (id: string, updated: NoteResponse, patch: Patch) => Promise<void>;
  discarded: (id: string) => void;
};

export async function writeDraft(
  client: Pick<YgdriaClient, "updateNote" | "getNote">,
  { base, patch }: Parameters<Options["write"]>[0],
  settings: {
    revisionIntervalMinutes: number;
    revisionIntervalUnit: "seconds" | "minutes" | "hours" | "days";
  },
) {
  const interval =
    settings.revisionIntervalMinutes *
    {
      seconds: 1000,
      minutes: 60_000,
      hours: 3_600_000,
      days: 86_400_000,
    }[settings.revisionIntervalUnit];
  const body = patch.code !== undefined || patch.content !== undefined;
  const update = {
    ...patch,
    ...(body && {
      revisionIntervalMs: Number.isFinite(interval) ? Math.max(0, Math.floor(interval)) : 0,
    }),
    expectedVersion: base.version,
  };
  try {
    return await client.updateNote(base.id, update);
  } catch (error) {
    const e = error as { statusCode?: number; code?: string };
    if (e?.statusCode !== 409 && e?.code !== "ConflictError") throw error;
    // An earlier PATCH may have succeeded while its response was lost.
    const server = await client.getNote(base.id).catch(() => null);
    if (server && !Object.keys(changed(server, patch)).length) return server;
    throw error;
  }
}

export function createDraftQueue({
  context,
  refresh,
  setConflict,
  write,
  published,
  discarded,
}: Options) {
  const entries = new Map<string, Entry>();
  const lastWritten = new WeakMap<NoteResponse, NoteResponse>();
  async function flushNote(id: string, retry = false, titleOnly = false): Promise<void> {
    const entry = entries.get(id);
    if (!entry) return;
    if (entry.prepare) {
      const prepare = entry.prepare;
      entry.prepare = undefined;
      prepare.title?.();
      prepare.markdown?.();
    }
    if (retry && entry.retryEncryption) {
      entry.state = "pending";
      encryptDraft(entry, entry.retryEncryption, refresh);
      await entry.encrypting;
      return flushNote(id, false, titleOnly);
    }
    if (entry.encrypting) {
      await entry.encrypting;
      return flushNote(id, retry, titleOnly);
    }
    if (entry.running) {
      await entry.running;
      return flushNote(id, retry, titleOnly);
    }
    if (entry.retryEncryption || entry.state === "conflict" || (entry.state === "failed" && !retry))
      return;
    if (!titleOnly) stopTimers(entry);
    if (entry.state === "saved") return;
    const requested = titleOnly ? { title: entry.pending.title } : entry.pending;
    if (titleOnly) delete entry.pending.title;
    else entry.pending = {};
    const patch = changed(entry.base, requested);
    if (!Object.keys(patch).length) {
      if (!Object.keys(entry.pending).length) {
        stopTimers(entry);
        entries.delete(id);
        refresh();
      }
      return;
    }
    entry.writing = patch;
    entry.state = "saving";
    refresh();
    const base = entry.base;
    entry.running = write({ base, patch })
      .then(async (updated) => {
        lastWritten.set(base, updated);
        entry.base = updated;
        await published(id, updated, patch);
        entry.state = entry.retryEncryption
          ? "failed"
          : Object.keys(entry.pending).length || entry.encrypting || entry.prepare
            ? "pending"
            : "saved";
      })
      .catch((error) => {
        entry.pending = { ...patch, ...entry.pending };
        stopTimers(entry);
        entry.state =
          error?.statusCode === 409 || error?.code === "ConflictError" ? "conflict" : "failed";
        if (entry.state === "conflict" && (!context.current.editing || context.current.id !== id))
          setConflict((previous) => previous ?? asConflict(entry));
      })
      .finally(() => {
        entry.writing = undefined;
        entry.running = undefined;
        if (entry.state === "saved" && context.current.id !== id) entries.delete(id);
        refresh();
      });
    await entry.running;
  }
  const flush = flushNote;
  function stage(
    patch: Patch,
    options: {
      titleOnly?: boolean;
      encrypt?: () => Promise<string>;
      prepare?: Entry["prepare"];
    } = {},
  ) {
    const current = context.current.note;
    if (!current) return;
    const id = current.id;
    let entry = entries.get(id);
    if (!entry || entry.state === "saved") {
      let base = current;
      while (lastWritten.has(base)) base = lastWritten.get(base)!;
      entry = { base, pending: {}, state: "pending" };
      entries.set(id, entry);
      refresh();
    }
    const draft = entry;
    if (options.prepare) draft.prepare = { ...draft.prepare, ...options.prepare };
    for (const [field, value] of Object.entries(patch))
      if (value !== undefined) Object.assign(draft.pending, { [field]: value });
    if (options.encrypt) encryptDraft(draft, options.encrypt, refresh);
    if (draft.state === "conflict") {
      refresh();
      return;
    }
    if (draft.state !== "pending") {
      draft.state = "pending";
      refresh();
    }
    if (options.titleOnly || !context.current.editing || context.current.id !== id) {
      void flush(id, false, options.titleOnly);
      return;
    }
    clearTimeout(draft.idle);
    draft.idle = setTimeout(() => void flush(id), 10_000);
    draft.deadline ??= setTimeout(() => void flush(id), 15_000);
  }

  function isBlocked(id: string) {
    const entry = entries.get(id);
    return !!entry && entry.state !== "saved";
  }
  const hasDrafts = () => [...entries.keys()].some(isBlocked);
  const draftBase = (id: string) => (isBlocked(id) ? entries.get(id)?.base : undefined);
  async function flushAll(retry = false) {
    await Promise.all([...entries.keys()].map((id) => flush(id, retry)));
    return !hasDrafts();
  }
  function resolveConflict(
    conflict: SaveConflict | null,
    resolution: "keepMine" | "takeTheirs" | "dismiss",
    version?: number,
  ) {
    if (!conflict) return;
    const id = conflict.noteId;
    const draft = entries.get(id);
    if (draft && resolution === "keepMine" && version != null) {
      draft.base = { ...draft.base, version };
      draft.state = "pending";
      void flush(id);
    } else if (resolution === "takeTheirs") {
      entries.delete(id);
      discarded(id);
    }
    setConflict(null);
  }

  return { entries, flush, stage, isBlocked, hasDrafts, draftBase, flushAll, resolveConflict };
}

export { asConflict, preview };
export type { Patch };
