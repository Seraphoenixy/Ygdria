// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { YgdriaClient } from "@ygdria/api-client";
import type { NoteResponse } from "@ygdria/shared";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { useNotes } from "./useNotes";

vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

let root: Root | undefined;

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
});

function codeNote(id: string, version: number, content = ""): NoteResponse {
  return { id, version, content, title: id, type: "code", createdAt: "", updatedAt: "" };
}

function workspace(...notes: NoteResponse[]) {
  const cache = new QueryClient();
  const stored = new Map(notes.map((note) => [note.id, note]));
  for (const note of notes) cache.setQueryData(["note", note.id, false], note);
  const updateNote = vi.fn<YgdriaClient["updateNote"]>(async (id, update) => {
    const note = stored.get(id)!;
    if (update.expectedVersion !== note.version)
      throw Object.assign(new Error("Version conflict"), { statusCode: 409 });
    const updated = {
      ...note,
      title: update.title ?? note.title,
      content: update.code ?? note.content,
      version: note.version + 1,
    };
    stored.set(id, updated);
    return updated;
  });
  const client = {
    getServerUrl: () => "",
    getNote: async (id: string) => stored.get(id)!,
    updateNote,
  } as unknown as YgdriaClient;
  let current: ReturnType<typeof useNotes>;

  function Probe({ selected, editing }: { selected: string; editing: boolean }) {
    current = useNotes({
      client,
      selected,
      selectedTrashed: false,
      settingsOpen: false,
      editing,
      locale: "zh-CN",
      dataAccessReady: false,
      onNoteCreated: vi.fn(),
      onNoteRestored: vi.fn(),
    });
    return null;
  }

  root = createRoot(document.createElement("div"));
  return {
    cache,
    stored,
    updateNote,
    get notes() {
      return current;
    },
    render: async (selected: string, editing = false) =>
      act(async () => {
        root!.render(
          <QueryClientProvider client={cache}>
            <Probe selected={selected} editing={editing} />
          </QueryClientProvider>,
        );
      }),
  };
}

it("keeps a late save response scoped to the note that was saved", async () => {
  const app = workspace(codeNote("first", 9), codeNote("second", 1));
  let completeSave!: (note: NoteResponse) => void;
  app.updateNote.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        completeSave = resolve;
      }),
  );
  await app.render("first");
  await act(async () => app.notes.autoSave("first edit"));
  await app.render("second");
  await act(async () => completeSave(codeNote("first", 10, "first edit")));
  await act(async () => app.notes.autoSave("second edit"));

  expect(app.updateNote).toHaveBeenLastCalledWith(
    "second",
    expect.objectContaining({ expectedVersion: 1, code: "second edit" }),
  );
  expect(app.stored.get("second")?.content).toBe("second edit");
});

it("uses a newly loaded lower version for the same note after sync", async () => {
  const app = workspace(codeNote("note", 9));
  await app.render("note");
  await act(async () => app.notes.autoSave("local edit"));

  const synced = codeNote("note", 1, "synced content");
  app.stored.set(synced.id, synced);
  await act(async () => {
    app.cache.setQueryData(["note", synced.id, false], synced);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  await act(async () => app.notes.autoSave("edit after sync"));

  expect(app.updateNote).toHaveBeenLastCalledWith(
    "note",
    expect.objectContaining({ expectedVersion: 1, code: "edit after sync" }),
  );
  expect(app.stored.get("note")?.content).toBe("edit after sync");
});

it("uses the title response version when flushing a draft from the same snapshot", async () => {
  const app = workspace(codeNote("note", 1));
  await app.render("note", true);
  await act(async () => {
    app.notes.autoSave("body edit");
    app.notes.saveTitle.mutate("New title");
  });
  await app.render("note");

  expect(app.updateNote).toHaveBeenNthCalledWith(1, "note", {
    title: "New title",
    expectedVersion: 1,
  });
  expect(app.updateNote).toHaveBeenNthCalledWith(
    2,
    "note",
    expect.objectContaining({ code: "body edit", expectedVersion: 2 }),
  );
  expect(app.stored.get("note")).toMatchObject({ title: "New title", content: "body edit" });
});

it("retries a user-approved overwrite with the version shown in the conflict dialog", async () => {
  const app = workspace(codeNote("note", 9));
  await app.render("note");
  app.stored.set("note", codeNote("note", 1, "synced content"));
  await act(async () => app.notes.autoSave("local edit"));
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });

  expect(app.notes.conflict?.localContent).toBe("local edit");
  await act(async () => app.notes.resolveConflict("keepMine", 1));
  expect(app.updateNote).toHaveBeenLastCalledWith(
    "note",
    expect.objectContaining({ expectedVersion: 1, code: "local edit" }),
  );
  expect(app.stored.get("note")?.content).toBe("local edit");
});
