import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { YgdriaClient } from "@ygdria/api-client";
import {
  asConflict,
  createDraftQueue,
  preview,
  writeDraft,
  type Patch,
  type SaveConflict,
} from "@ygdria/client-core/drafts";
import type { NoteResponse } from "@ygdria/contracts";
import { useEffect, useRef, useState } from "react";
import { readSettings } from "../settings/settingsStore";
export type { SaveConflict, SaveState } from "@ygdria/client-core/drafts";

export function useNoteDrafts(
  client: YgdriaClient,
  current: NoteResponse | undefined,
  editing: boolean,
  published?: Map<number, number>,
) {
  const cache = useQueryClient();
  const intervals = useRef(published);
  intervals.current = published;
  const [, render] = useState(0);
  const [conflict, setConflict] = useState<SaveConflict | null>(null);
  const context = useRef({ id: current?.id, editing, note: current });
  context.current = { id: current?.id, editing, note: current };
  const { mutateAsync: write } = useMutation({
    mutationFn: (input: { base: NoteResponse; patch: Patch }) =>
      writeDraft(client, input, readSettings()),
    networkMode: "always",
    retry: false,
  });
  const [queue] = useState(() =>
    createDraftQueue({
      context,
      write,
      setConflict,
      refresh: () => render((n) => n + 1),
      discarded: (id) => void cache.invalidateQueries({ queryKey: ["note", id] }),
      published: async (id, updated, patch) => {
        const query = { queryKey: ["note", id] };
        await cache.cancelQueries(query);
        // The PATCH response contains the committed note. External writes
        // are observed by useWorkspaceChanges after the draft is released.
        cache.setQueriesData(query, (value: NoteResponse | undefined) =>
          value?.id === id ? updated : value,
        );
        const range = updated.workspaceChange;
        const published = intervals.current;
        if (published && range && range.after > range.before) {
          if (published.size >= 128) published.clear();
          published.set(range.before, range.after);
        }
        const affected = ["history", "archived", "search"];
        if (patch.title !== undefined || patch.content !== undefined)
          affected.push("graph", "relations");
        if (patch.content !== undefined || patch.title !== undefined) affected.push("attachments");
        if (patch.tags !== undefined) affected.push("tags", "tag-stats");
        for (const key of affected) void cache.invalidateQueries({ queryKey: [key] });
        if (patch.content !== undefined || patch.code !== undefined)
          void cache.invalidateQueries({ queryKey: ["revisions", id] });
        if (patch.title !== undefined || patch.contentCiphertext !== undefined)
          void cache.invalidateQueries({ queryKey: ["tree"] });
      },
    }),
  );
  const { entries, flush, stage, hasDrafts, isBlocked, flushAll, draftBase } = queue;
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

  const active = selected && entries.get(selected);
  const state = active ? active.state : undefined;
  return {
    conflict,
    resolveConflict: (resolution: "keepMine" | "takeTheirs" | "dismiss", version?: number) =>
      queue.resolveConflict(conflict, resolution, version),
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
