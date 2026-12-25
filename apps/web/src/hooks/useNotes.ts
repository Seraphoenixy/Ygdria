import { useMemo, useRef } from "react";
import { useWorkspaceChanges } from "./useWorkspaceChanges";
import { useNoteDrafts } from "./useNoteDrafts";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { YgdriaClient } from "@ygdria/api-client";
import { t, type Locale } from "@ygdria/workspace-ui/i18n";
import { linesFromContent } from "../components/note/DiffView";
export type { SaveConflict } from "./useNoteDrafts";

type UseNotesOptions = {
  client: YgdriaClient;
  selected?: string;
  selectedTrashed?: boolean;
  settingsOpen: boolean;
  activeTabId?: string;
  editing: boolean;
  locale: Locale;
  dataAccessReady: boolean;
  onNoteCreated: (noteId: string, parentPlacementId?: string | null) => void;
  onNoteRestored: (noteId: string) => void;
};

/** The textual diff can omit formatting. Save conflicts compare the full document. */
export function isSameDiffContent(a: unknown, b: unknown): boolean {
  // Code notes are stored as raw strings while rich-text notes are documents.
  // Their flattened lines can look identical, but a shape mismatch must not
  // be treated as a version-only conflict.
  if ((typeof a === "string") !== (typeof b === "string")) return false;
  const linesA = linesFromContent(a);
  const linesB = linesFromContent(b);
  return linesA.length === linesB.length && linesA.every((line, index) => line === linesB[index]);
}

export function useNotes({
  client,
  selected,
  selectedTrashed,
  settingsOpen,
  activeTabId,
  editing,
  locale,
  dataAccessReady,
  onNoteCreated,
  onNoteRestored,
}: UseNotesOptions) {
  const qc = useQueryClient();
  const treeVersion = useRef<{ client: YgdriaClient; version: number } | undefined>(undefined);
  const tree = useQuery({
    queryKey: ["tree"],
    queryFn: ({ signal }) =>
      client.tree((version) => {
        if (!signal.aborted)
          treeVersion.current = version === undefined ? undefined : { client, version };
      }),
    retry: 1,
    enabled: dataAccessReady,
    // UI mutations and external change monitoring invalidate ["tree"]; staleTime
    // spares thin mobile clients a redundant refetch on refocus.
    staleTime: 30_000,
  });

  const note = useQuery({
    queryKey: ["note", selected, selectedTrashed],
    queryFn: () => (selectedTrashed ? client.getTrashedNote(selected!) : client.getNote(selected!)),
    enabled: dataAccessReady && !!selected && !settingsOpen,
    staleTime: 30_000,
  });

  const published = useMemo(() => new Map<number, number>(), [client]);
  const drafts = useNoteDrafts(client, selectedTrashed ? undefined : note.data, editing, published);
  useWorkspaceChanges(
    client,
    dataAccessReady,
    !!selected && drafts.isBlocked(selected),
    treeVersion,
    published,
  );
  const history = useQuery({
    queryKey: ["history"],
    queryFn: () => client.history(),
    enabled: dataAccessReady && activeTabId === "history",
  });

  const archivedNotes = useQuery({
    queryKey: ["archived"],
    queryFn: () => client.archived(),
    enabled: dataAccessReady && activeTabId === "archive",
  });

  const attachments = useQuery({
    queryKey: ["attachments"],
    queryFn: () => client.listAttachments(),
    enabled: dataAccessReady && activeTabId === "attachments",
  });

  const archiveNote = useMutation({
    mutationFn: async ({ noteId, archived }: { noteId: string; archived: boolean }) => {
      if (!(await drafts.flushAll())) return;
      return client.archiveNote(noteId, archived);
    },
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["tree"] });
      qc.invalidateQueries({ queryKey: ["archived"] });
      qc.invalidateQueries({ queryKey: ["history"] });
      qc.invalidateQueries({ queryKey: ["note", selected] });
    },
  });

  const createNote = useMutation({
    mutationFn: ({
      parentPlacementId,
      type = "text",
    }: {
      parentPlacementId?: string;
      type?: "text" | "code";
    }) => {
      const title = t(locale, type === "code" ? "untitledCodeNote" : "untitledNote");
      if (type === "code") return client.createNote({ title, parentPlacementId, type });
      return parentPlacementId
        ? client.createNote({ title, parentPlacementId, type })
        : client.createTodayNote({ title });
    },
    onSuccess: (n, variables) => {
      qc.invalidateQueries({ queryKey: ["tree"] });
      qc.invalidateQueries({ queryKey: ["history"] });
      onNoteCreated(n.id, variables.parentPlacementId);
    },
  });

  const convertNote = useMutation({
    mutationFn: async (type: "text" | "code") => {
      if (!selected || !note.data)
        throw new Error("Note not loaded; cannot convert without a version.");
      if (!(await drafts.flushAll())) return;
      const latest = qc.getQueryData<typeof note.data>(["note", selected, selectedTrashed]);
      return client.updateNote(selected, {
        type,
        expectedVersion: latest?.version ?? note.data.version,
      });
    },
    onSuccess: async (updated) => {
      if (!updated) return;
      const queryKey = ["note", updated.id, false];
      await qc.cancelQueries({ queryKey });
      qc.setQueryData(queryKey, updated);
      qc.invalidateQueries({ queryKey: ["tree"] });
      qc.invalidateQueries({ queryKey: ["history"] });
    },
  });

  const restoreNote = useMutation({
    mutationFn: (noteId: string) => client.restoreNote(noteId),
    onSuccess: (_restored, noteId) => {
      qc.invalidateQueries({ queryKey: ["tree"] });
      qc.invalidateQueries({ queryKey: ["history"] });
      onNoteRestored(noteId);
    },
  });

  const purgeTrash = useMutation({
    mutationFn: () => client.purgeTrash(),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["attachments"] });
      qc.invalidateQueries({ queryKey: ["tree"] });
      qc.invalidateQueries({ queryKey: ["history"] });
    },
  });

  const clearUnusedAttachments = useMutation({
    mutationFn: () => client.clearUnusedAttachments(),
    onSuccess: () => {
      qc.invalidateQueries({ queryKey: ["attachments"] });
    },
  });

  const renameNote = useMutation({
    mutationFn: async ({ noteId, nextTitle }: { noteId: string; nextTitle: string }) => {
      const current = await client.getNote(noteId);
      return client.updateNote(noteId, { title: nextTitle, expectedVersion: current.version });
    },
    onSuccess: (_updated, variables) => {
      qc.invalidateQueries({ queryKey: ["tree"] });
      qc.invalidateQueries({ queryKey: ["note", variables.noteId] });
      qc.invalidateQueries({ queryKey: ["history"] });
    },
  });

  const refreshTree = () =>
    Promise.all(
      ["tree", "history", "archived"].map((key) => qc.invalidateQueries({ queryKey: [key] })),
    );

  // Protection conversion writes outside the save queue. Publish that
  // response as the snapshot for subsequent editor updates.
  const publishExternalNoteUpdate = async (updated: any) => {
    if (!updated?.id || typeof updated.version !== "number") return;
    const noteId = updated.id as string;
    const noteQuery = { queryKey: ["note", noteId] };
    await qc.cancelQueries(noteQuery);
    qc.setQueriesData(noteQuery, (current: any) => (current?.id === noteId ? updated : current));
    qc.invalidateQueries(noteQuery);
  };

  return {
    tree,
    note: drafts.draftNote ? { ...note, data: drafts.draftNote } : note,
    history,
    archivedNotes,
    attachments,
    archiveNote,
    createNote,
    ...drafts,
    convertNote,
    restoreNote,
    purgeTrash,
    clearUnusedAttachments,
    renameNote,
    refreshTree,
    publishExternalNoteUpdate,
  };
}
