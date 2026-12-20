import { useCallback, useEffect, useRef, useState } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { YgdriaClient } from "@ygdria/api-client";
import type { NoteResponse } from "@ygdria/shared";
import { readSettings } from "../features/settings/settingsStore";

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
  if (patch.content && JSON.stringify(patch.content) === JSON.stringify(base.content))
    delete result.content;
  if (
    patch.tags &&
    JSON.stringify([...patch.tags].sort()) === JSON.stringify([...(base.tags ?? [])].sort())
  )
    delete result.tags;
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

export function useNoteDrafts(
  client: YgdriaClient,
  current: NoteResponse | undefined,
  editing: boolean,
) {
  const cache = useQueryClient();
  const entries = useRef(new Map<string, Entry>()).current;
  const [, render] = useState(0);
  const refresh = useCallback(() => render((n) => n + 1), []);
  const [conflict, setConflict] = useState<SaveConflict | null>(null);
  const context = useRef({ id: current?.id, editing });
  context.current = { id: current?.id, editing };
  const lastWritten = useRef(new WeakMap<NoteResponse, NoteResponse>()).current;

  const { mutateAsync: write } = useMutation({
    mutationFn: async ({ base, patch }: { base: NoteResponse; patch: Patch }) => {
      const settings = readSettings();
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
    },
    networkMode: "always",
    retry: false,
  });

  const flush = useCallback(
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
      if (
        entry.retryEncryption ||
        entry.state === "conflict" ||
        (entry.state === "failed" && !retry)
      )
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
          const query = { queryKey: ["note", id] };
          await cache.cancelQueries(query);
          // The PATCH response contains the committed note. External writes
          // are observed by useWorkspaceChanges after the draft is released.
          cache.setQueriesData(query, (value: NoteResponse | undefined) =>
            value?.id === id ? updated : value,
          );
          void cache.invalidateQueries({ queryKey: ["history"] });
          void cache.invalidateQueries({ queryKey: ["relations"] });
          if (patch.title !== undefined || patch.contentCiphertext !== undefined)
            void cache.invalidateQueries({ queryKey: ["tree"] });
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
    },
    [cache, entries, lastWritten, refresh, write],
  );

  function stage(
    patch: Patch,
    options: {
      titleOnly?: boolean;
      encrypt?: () => Promise<string>;
      prepare?: Entry["prepare"];
    } = {},
  ) {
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

  const isBlocked = useCallback(
    (id: string) => {
      const entry = entries.get(id);
      return !!entry && entry.state !== "saved";
    },
    [entries],
  );
  const hasDrafts = useCallback(() => [...entries.keys()].some(isBlocked), [entries, isBlocked]);
  const draftBase = useCallback(
    (id: string) => (isBlocked(id) ? entries.get(id)?.base : undefined),
    [entries, isBlocked],
  );
  const flushAll = useCallback(
    async (retry = false) => {
      await Promise.all([...entries.keys()].map((id) => flush(id, retry)));
      return !hasDrafts();
    },
    [entries, flush, hasDrafts],
  );

  const selected = current?.id;
  useEffect(() => {
    for (const [id, entry] of entries)
      if (id !== selected && entry.state === "saved") entries.delete(id);
  }, [entries, selected]);
  useEffect(() => {
    if (!selected || !editing) return;
    return () => {
      const draft = entries.get(selected);
      if (draft?.state === "conflict") setConflict((previous) => previous ?? asConflict(draft));
      void flush(selected);
    };
  }, [selected, editing, entries, flush]);
  useEffect(() => {
    const hide = () => {
      void flushAll();
    };
    const visibility = () => {
      if (document.visibilityState === "hidden") hide();
    };
    const beforeUnload = (event: BeforeUnloadEvent) => {
      if (hasDrafts()) {
        hide();
        event.preventDefault();
        event.returnValue = true;
      }
    };
    document.addEventListener("visibilitychange", visibility);
    window.addEventListener("ygdria:pause", hide);
    window.addEventListener("pagehide", hide);
    window.addEventListener("beforeunload", beforeUnload);
    const unsubscribe = window.ygdria?.onBeforeClose?.(async () => {
      const saved = await flushAll(true);
      if (!saved) {
        const pending = [...entries.values()].find((draft) => draft.state === "conflict");
        if (pending) setConflict(asConflict(pending));
      }
      return saved;
    });
    return () => {
      document.removeEventListener("visibilitychange", visibility);
      window.removeEventListener("ygdria:pause", hide);
      window.removeEventListener("pagehide", hide);
      window.removeEventListener("beforeunload", beforeUnload);
      unsubscribe?.();
    };
  }, [entries, flushAll, hasDrafts]);

  function resolveConflict(resolution: "keepMine" | "takeTheirs" | "dismiss", version?: number) {
    if (!conflict) return;
    const id = conflict.noteId;
    const draft = entries.get(id);
    if (draft && resolution === "keepMine" && version != null) {
      draft.base = { ...draft.base, version };
      draft.state = "pending";
      void flush(id);
    } else if (resolution === "takeTheirs") {
      entries.delete(id);
      void cache.invalidateQueries({ queryKey: ["note", id] });
    }
    setConflict(null);
  }
  const active = selected && entries.get(selected);
  const state = active ? active.state : undefined;
  return {
    conflict,
    resolveConflict,
    flushAll,
    isBlocked,
    hasDrafts,
    draftBase,
    dirty: hasDrafts(),
    saveState: state,
    otherIssue: [...entries].find(
      ([id, entry]) => id !== selected && (entry.state === "failed" || entry.state === "conflict"),
    )?.[0],
    prepareInput: (commit: () => void, field: "title" | "markdown" = "markdown") =>
      stage({}, { prepare: { [field]: commit } }),
    draftNote: active && state !== "saved" ? preview(active) : undefined,
    retrySave: () => {
      if (!active) return;
      if (state === "conflict") setConflict(asConflict(active));
      else void flush(active.base.id, true);
    },
    autoSave: (content: Patch | string | (() => Promise<string>)) => {
      if (typeof content === "function") stage({}, { encrypt: content });
      else if (typeof content === "string")
        stage(current?.isProtected ? { contentCiphertext: content } : { code: content });
      else stage(content);
    },
    saveTitle: {
      mutate: (title: string) =>
        stage({ title: title.trim() || current?.title }, { titleOnly: true }),
    },
  };
}
