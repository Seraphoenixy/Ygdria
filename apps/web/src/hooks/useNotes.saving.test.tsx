// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { YgdriaClient } from "@ygdria/api-client";
import type { NoteResponse } from "@ygdria/contracts";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { useNotes } from "./useNotes";

vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

let root: Root | undefined;
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

afterEach(async () => {
  await act(async () => root?.unmount());
  vi.useRealTimers();
  delete window.ygdria;
  root = undefined;
});

// REQ-086
it("saves 10 seconds after the last input and does not save unchanged code", async () => {
  const app = workspace(codeNote("a", 1, "base"));
  await app.render("a", true);
  vi.useFakeTimers();
  await act(async () => app.notes.autoSave("base"));
  await act(async () => vi.advanceTimersByTimeAsync(10_000).then(() => {}));
  expect(app.updateNote).not.toHaveBeenCalled();
  await act(async () => app.notes.autoSave("first edit"));
  await act(async () => vi.advanceTimersByTimeAsync(2_000).then(() => {}));
  await act(async () => app.notes.autoSave("edit"));
  expect(app.notes.isBlocked("a")).toBe(true);
  await act(async () => vi.advanceTimersByTimeAsync(9_999).then(() => {}));
  expect(app.updateNote).not.toHaveBeenCalled();
  await act(async () => vi.advanceTimersByTimeAsync(1).then(() => {}));
  expect(app.stored.get("a")?.content).toBe("edit");
  expect(app.notes.saveState).toBe("saved");
  expect(app.notes.hasDrafts()).toBe(false);
});

// REQ-003
it("persists a language-only change and reloads it without rewriting the source", async () => {
  const app = workspace(codeNote("a", 1, "x"));
  await app.render("a", true);
  await act(async () => app.notes.autoSave({ code: "x", codeLanguage: "typescript" }));
  await act(async () => {
    await app.notes.flushAll();
  });
  expect(app.updateNote).toHaveBeenCalledExactlyOnceWith("a", {
    expectedVersion: 1,
    codeLanguage: "typescript",
  });
  await app.render("a", false);
  expect(app.notes.note.data).toMatchObject({ content: "x", codeLanguage: "typescript" });
});

// REQ-004
it("flushes source and language before converting with the saved version", async () => {
  const app = workspace(codeNote("a", 1, "old"));
  await app.render("a", true);
  await act(async () => app.notes.autoSave({ code: "new", codeLanguage: "typescript" }));
  await act(async () => {
    await app.notes.convertNote.mutateAsync("text");
  });
  expect(app.updateNote).toHaveBeenNthCalledWith(
    1,
    "a",
    expect.objectContaining({
      expectedVersion: 1,
      code: "new",
      codeLanguage: "typescript",
    }),
  );
  expect(app.updateNote).toHaveBeenNthCalledWith(2, "a", { expectedVersion: 2, type: "text" });
});

// REQ-086
it("limits continuous typing to a 15 second draft window and merges tag updates", async () => {
  const app = workspace(codeNote("a", 1));
  await app.render("a", true);
  vi.useFakeTimers();
  await act(async () => {
    for (let i = 0; i < 15; i++) {
      app.notes.autoSave({ code: String(i), codeLanguage: "js" });
      app.notes.autoSave({ tags: ["tag"] });
      await vi.advanceTimersByTimeAsync(1000);
    }
  });
  expect(app.updateNote).toHaveBeenCalledTimes(1);
  expect(app.updateNote).toHaveBeenCalledWith(
    "a",
    expect.objectContaining({
      code: "14",
      codeLanguage: "js",
      tags: ["tag"],
      expectedVersion: 1,
    }),
  );
});

// REQ-092
it("keeps a failed draft across navigation and retries with the original version", async () => {
  const app = workspace(codeNote("a", 3), codeNote("b", 1));
  await app.render("a", true);
  app.updateNote.mockRejectedValueOnce(new Error("offline"));
  await act(async () => app.notes.autoSave("draft"));
  await app.render("b");
  expect(app.notes.isBlocked("a")).toBe(true);
  expect(app.notes.isBlocked("b")).toBe(false);
  await app.render("a");
  expect(app.notes.note.data?.content).toBe("draft");
  expect(app.notes.saveState).toBe("failed");
  await act(async () => app.notes.retrySave());
  expect(app.stored.get("a")?.content).toBe("draft");
  expect(app.notes.hasDrafts()).toBe(false);
});

// REQ-057
it("waits for encryption and writes only the latest ciphertext before close", async () => {
  let close!: () => Promise<boolean>;
  window.ygdria = {
    connection: vi.fn(),
    onBeforeClose: (handler) => {
      close = handler;
      return vi.fn();
    },
  };
  const app = workspace({ ...codeNote("a", 1), isProtected: true, content: null });
  await app.render("a", true);
  const older = deferred<string>();
  const newer = deferred<string>();
  await act(async () => {
    app.notes.autoSave(() => older.promise);
    app.notes.autoSave(() => newer.promise);
    const approved = close();
    expect(app.updateNote).not.toHaveBeenCalled();
    newer.resolve("latest");
    expect(await approved).toBe(true);
    older.resolve("old");
  });
  expect(app.updateNote).toHaveBeenCalledExactlyOnceWith("a", {
    expectedVersion: 1,
    contentCiphertext: "latest",
  });
});

// REQ-002
it("does not overwrite newer typing with an earlier save response", async () => {
  const app = workspace(codeNote("a", 1));
  const first = deferred<NoteResponse>();
  app.updateNote.mockImplementationOnce(() => first.promise);
  await app.render("a", true);
  await act(async () => {
    app.notes.autoSave("one");
    void app.notes.flushAll();
  });
  await act(async () => app.notes.autoSave("two"));
  const saved = codeNote("a", 2, "one");
  app.stored.set("a", saved);
  await act(async () => first.resolve(saved));
  expect(app.notes.note.data?.content).toBe("two");
  await act(async () => {
    await app.notes.flushAll();
  });
  expect(app.stored.get("a")?.content).toBe("two");
});

// REQ-092、REQ-172、REQ-188
it("keeps newer typing through a conflict, dismissal and an explicit overwrite", async () => {
  const app = workspace(codeNote("a", 1));
  await app.render("a", true);
  app.stored.set("a", codeNote("a", 2, "other device"));
  await act(async () => {
    app.notes.autoSave("first edit");
    expect(await app.notes.flushAll()).toBe(false);
  });
  expect(app.notes.saveState).toBe("conflict");
  expect(app.notes.conflict).toBeNull();
  await act(async () => app.notes.autoSave("latest edit"));
  await app.render("a", false);
  expect(app.notes.conflict?.localContent).toBe("latest edit");
  await act(async () => app.notes.resolveConflict("dismiss"));
  expect(app.notes.note.data?.content).toBe("latest edit");
  await act(async () => app.notes.retrySave());
  await act(async () => app.notes.resolveConflict("keepMine", 2));
  expect(app.stored.get("a")).toMatchObject({ content: "latest edit", version: 3 });
});

// REQ-117
it.each(["pagehide", "ygdria:pause"])(
  "commits pending input on %s without leaving edit mode",
  async (event) => {
    const app = workspace(codeNote("a", 1));
    await app.render("a", true);
    await act(async () => {
      app.notes.prepareInput(() => app.notes.autoSave("source view"));
      window.dispatchEvent(new Event(event));
    });
    expect(app.stored.get("a")?.content).toBe("source view");
    expect(app.notes.saveState).toBe("saved");
  },
);

// REQ-057
it("keeps a protected draft blocked on encryption failure until retry succeeds", async () => {
  const app = workspace({ ...codeNote("a", 1), isProtected: true, content: null });
  await app.render("a", true);
  const encrypt = vi.fn().mockRejectedValueOnce(new Error("locked")).mockResolvedValue("encrypted");
  await act(async () => {
    app.notes.autoSave(encrypt);
    expect(await app.notes.flushAll()).toBe(false);
  });
  expect(app.notes.saveState).toBe("failed");
  expect(app.updateNote).not.toHaveBeenCalled();
  await act(async () => {
    expect(await app.notes.flushAll(true)).toBe(true);
  });
  expect(app.updateNote).toHaveBeenCalledWith("a", {
    contentCiphertext: "encrypted",
    expectedVersion: 1,
  });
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
      codeLanguage: update.codeLanguage ?? note.codeLanguage,
      version: note.version + 1,
    };
    stored.set(id, updated);
    return updated;
  });
  const archiveNote = vi.fn();
  const client = {
    archiveNote,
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
    archiveNote,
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

// REQ-008
it.each([true, false])("saves before changing archived to %s", async (archived) => {
  const app = workspace(codeNote("a", 1));
  await app.render("a", true);
  await act(async () => app.notes.autoSave("draft"));
  await act(async () => {
    await app.notes.archiveNote.mutateAsync({ noteId: "a", archived });
  });
  expect(app.updateNote).toHaveBeenCalledBefore(app.archiveNote);
  expect(app.stored.get("a")?.content).toBe("draft");
});

// REQ-008
it("blocks archive after a failed save", async () => {
  const app = workspace(codeNote("a", 1));
  await app.render("a", true);
  app.updateNote.mockRejectedValueOnce(new Error("offline"));
  await act(async () => app.notes.autoSave("draft"));
  await act(async () => {
    await app.notes.archiveNote.mutateAsync({ noteId: "a", archived: true });
  });
  expect(app.archiveNote).not.toHaveBeenCalled();
  expect(app.notes.hasDrafts()).toBe(true);
});

// REQ-092
it("keeps the server body when resolving a title-only conflict", async () => {
  const app = workspace(codeNote("a", 1, "original"));
  await app.render("a");
  app.stored.set("a", codeNote("a", 2, "remote"));
  await act(async () => app.notes.saveTitle.mutate("mine"));
  expect(app.notes.conflict?.localTitle).toBe("mine");
  expect(app.notes.conflict?.localContent).toBeUndefined();
  await act(async () => app.notes.resolveConflict("keepMine", 2));
  expect(app.stored.get("a")).toMatchObject({ title: "mine", content: "remote" });
});

// REQ-002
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

// REQ-002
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

// REQ-002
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

// REQ-092、REQ-172、REQ-188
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

// REQ-002、REQ-054
it("初次打开、连续保存和切回不重复读取，区间缺口仍重新加载外部写入", async () => {
  const cache = new QueryClient();
  let version = 1;
  const data = new Map([
    ["a", codeNote("a", 1, "base")],
    ["b", codeNote("b", 1, "base")],
  ]);
  const getNote = vi.fn(async (id: string) => ({ ...data.get(id)!, workspaceVersion: version }));
  const tree = vi.fn(async (report: (v: number) => void) => {
    report(version);
    return [];
  });
  const client = {
    getServerUrl: () => "fixture",
    tree,
    getNote,
    workspaceVersion: async () => ({ version }),
    updateNote: async (id: string, patch: { code: string }) => {
      const next = codeNote(id, data.get(id)!.version + 1, patch.code);
      data.set(id, next);
      const before = version;
      version += 2;
      return { ...next, workspaceChange: { before, after: version } };
    },
  } as unknown as YgdriaClient;
  let api!: ReturnType<typeof useNotes>;
  function Probe({ id }: { id: string }) {
    api = useNotes({
      client,
      selected: id,
      selectedTrashed: false,
      settingsOpen: false,
      editing: true,
      locale: "en",
      dataAccessReady: true,
      onNoteCreated: vi.fn(),
      onNoteRestored: vi.fn(),
    });
    return null;
  }
  root = createRoot(document.createElement("div"));
  const render = async (id: string) => {
    await act(async () =>
      root!.render(
        <QueryClientProvider client={cache}>
          <Probe id={id} />
        </QueryClientProvider>,
      ),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  };
  const poll = () =>
    act(async () => {
      await cache.invalidateQueries({ queryKey: ["workspace-version"] });
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
  await render("a");
  for (const text of ["first", "second"]) {
    await act(async () => {
      api.autoSave(text);
      await api.flushAll();
    });
  }
  await poll();
  expect(getNote).toHaveBeenCalledTimes(1);
  expect(tree).toHaveBeenCalledTimes(1);
  expect(api.note.data?.content).toBe("second");
  await render("b");
  await render("a");
  expect(getNote).toHaveBeenCalledTimes(2);
  version++;
  data.set("b", codeNote("b", 2, "external"));
  await act(async () => {
    api.autoSave("third");
    await api.flushAll();
  });
  await poll();
  expect(tree).toHaveBeenCalledTimes(2);
  await render("b");
  expect(api.note.data?.content).toBe("external");
});
