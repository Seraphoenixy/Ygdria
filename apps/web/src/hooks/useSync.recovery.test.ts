import { beforeEach, describe, expect, it, vi } from "vitest";
const state = vi.hoisted(() => ({
  remote: null as any,
  values: [] as any[],
  index: 0,
  client: null as any,
}));
vi.mock("react", () => ({
  useCallback: (fn: any) => fn,
  useEffect: () => {},
  useRef: (value: any) => ({ current: value }),
  useState: (initial: any) => {
    const index = state.index++;
    state.values[index] =
      index === 0 ? state.remote : typeof initial === "function" ? initial() : initial;
    return [
      state.values[index],
      (next: any) => {
        state.values[index] = typeof next === "function" ? next(state.values[index]) : next;
      },
    ];
  },
}));
vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({ invalidateQueries: async () => {} }),
}));
import { useSync } from "./useSync.js";

function createHook(
  blocked: () => string | undefined,
  isEditing = () => false,
  isDesktopApp = false,
  options: Partial<Parameters<typeof useSync>[0]> = {},
) {
  return useSync({
    client: state.client,
    locale: "zh-CN",
    refreshTree: vi.fn(),
    openSettings: vi.fn(),
    deviceAccess: "ready",
    session: {} as any,
    setProtectedSession: vi.fn(),
    showToast: vi.fn(),
    isDesktopApp,
    ...options,
    isEditing,
    isBlocked: (id) => id === blocked(),
    hasDrafts: () => !!blocked(),
    draftBase: (id) =>
      id === blocked() ? { version: 1, updatedAt: new Date(10).toISOString() } : undefined,
  });
}
function run(blocked?: string) {
  return createHook(() => blocked).syncNow();
}
function missingBaseline() {
  const missing = { advancedAt: null, lastAdvanceId: 0 };
  state.client.getSyncCursor.mockResolvedValueOnce(missing).mockResolvedValueOnce(missing);
}

beforeEach(() => {
  state.index = 0;
  state.values = [];
  const storage = new Map<string, string>();
  vi.stubGlobal("window", {
    localStorage: {
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => storage.set(key, value),
    },
  });
  state.remote = {
    peerId: () => "remote",
    advanceSyncCursor: vi.fn().mockResolvedValue({}),
    syncChanges: vi.fn().mockResolvedValue({ changes: [], cursor: 9, hasMore: false }),
    getNote: vi
      .fn()
      .mockResolvedValue({ title: "Theirs", content: { type: "doc" }, version: 2, updatedAt: 20 }),
    pushSyncChanges: vi.fn().mockResolvedValue({
      applied: 0,
      rejected: [{ entityType: "note", entityId: "n", localUpdatedAt: 20, localVersion: 2 }],
    }),
  };
  state.client = {
    getSyncCursor: vi
      .fn()
      .mockImplementation((peer: string) =>
        Promise.resolve({ advancedAt: 1, lastAdvanceId: peer.startsWith("in:") ? 9 : 0 }),
      ),
    syncChanges: vi.fn().mockResolvedValue({ changes: [], cursor: 0, hasMore: false }),
    advanceSyncCursor: vi.fn().mockResolvedValue({}),
    getNote: vi.fn().mockResolvedValue({ title: "Mine", content: {}, updatedAt: 10, version: 1 }),
  };
});

describe("sync failure recovery", () => {
  // REQ-051
  it("captures both versions before uploading an edit that overlapped a remote revision", async () => {
    let typing = true;
    const hook = createHook(() => (typing ? "n" : undefined));
    const page = {
      changes: [
        {
          entityId: "n",
          entityType: "note",
          changeId: 10,
          changeKind: "updated",
          data: { id: "n", version: 2, updatedAt: 20 },
        },
      ],
      cursor: 10,
      hasMore: false,
    };
    state.remote.syncChanges.mockResolvedValue(page);
    await hook.syncNow();
    typing = false;
    state.client.syncChanges.mockResolvedValue(page);
    await hook.syncNow();
    const stored = JSON.parse(window.localStorage.getItem("ygdria.sync.conflicts") ?? "{}");
    expect(stored.remote?.[0]).toMatchObject({
      noteId: "n",
      theirsVersion: 2,
      theirsTitle: "Theirs",
      title: "Mine",
    });
    expect(state.remote.pushSyncChanges).not.toHaveBeenCalled();
    expect(state.client.advanceSyncCursor).not.toHaveBeenCalled();
  });
  // REQ-051
  it.each(["tags", "codeLanguage"])("preserves overlapping edits to %s", async (field) => {
    let typing = true;
    const hook = createHook(() => (typing ? "n" : undefined));
    const note = { title: "same", content: "same", type: "code", version: 2, updatedAt: 20 };
    const mine = { tags: ["mine"], codeLanguage: "js" };
    const theirs = { ...mine, [field]: field === "tags" ? ["remote"] : "ts" };
    state.client.getNote.mockResolvedValue({ ...note, ...mine });
    state.remote.getNote.mockResolvedValue({ ...note, ...theirs });
    const page = {
      changes: [{ changeId: 10, entityId: "n", entityType: "note", data: note }],
      cursor: 10,
      hasMore: false,
    };
    state.remote.syncChanges.mockResolvedValue(page);
    await hook.syncNow();
    typing = false;
    state.client.syncChanges.mockResolvedValue(page);
    await hook.syncNow();
    const stored = JSON.parse(window.localStorage.getItem("ygdria.sync.conflicts") ?? "{}");
    expect(stored.remote?.[0]).toMatchObject({ mineProperties: mine, theirsProperties: theirs });
    expect(state.remote.pushSyncChanges).not.toHaveBeenCalled();
  });

  // REQ-209
  it("reads past held pages until the blocking draft clears", async () => {
    let typing = true;
    const hook = createHook(() => (typing ? "busy" : undefined));
    const changes = ["busy", "free", "later"].map((entityId, i) => ({
      changeId: 10 + i,
      entityType: "note",
      entityId,
      changeKind: "updated",
      data: { id: entityId },
    }));
    state.remote.syncChanges.mockImplementation(async (cursor: number) => ({
      changes: changes.filter((row) => row.changeId > cursor).slice(0, 2),
      cursor: cursor === 9 ? 11 : 12,
      hasMore: cursor === 9,
    }));
    state.client.pushSyncChanges = vi.fn().mockResolvedValue({ applied: 1, rejected: [] });
    await hook.syncNow();
    await hook.syncNow();
    expect(state.remote.syncChanges.mock.calls.map(([cursor]: [number]) => cursor)).toEqual([
      9, 11, 12,
    ]);
    expect(state.client.pushSyncChanges).toHaveBeenCalledTimes(2);
    expect(await hook.checkSyncState()).toBe("held");
    expect(state.client.advanceSyncCursor).not.toHaveBeenCalled();
    typing = false;
    await hook.syncNow();
    expect(state.client.pushSyncChanges.mock.calls[2][0]).toEqual(changes.slice(0, 2));
    expect(state.client.advanceSyncCursor).toHaveBeenCalledWith("in:remote", 12);
  });

  // REQ-060
  it("keeps a conflicted note and its placement pending while applying later pages", async () => {
    window.localStorage.setItem(
      "ygdria.sync.conflicts",
      JSON.stringify({
        remote: [{ noteId: "busy", peerId: "remote" }],
      }),
    );
    const independent = {
      changeId: 12,
      entityType: "note",
      entityId: "free",
      changeKind: "updated",
      data: { id: "free" },
    };
    state.remote.syncChanges
      .mockResolvedValueOnce({
        changes: [
          { changeId: 10, entityType: "note", entityId: "busy", changeKind: "deleted", data: null },
          { changeId: 11, entityType: "placement", entityId: "p", data: { noteId: "busy" } },
        ],
        cursor: 11,
        hasMore: true,
      })
      .mockResolvedValueOnce({ changes: [independent], cursor: 12, hasMore: false });
    state.client.pushSyncChanges = vi.fn().mockResolvedValue({ applied: 1, rejected: [] });
    await run();
    expect(state.client.pushSyncChanges).toHaveBeenCalledOnce();
    expect(state.client.pushSyncChanges.mock.calls[0][0]).toEqual([independent]);
    expect(state.client.advanceSyncCursor).not.toHaveBeenCalled();
    expect(state.remote.advanceSyncCursor).toHaveBeenCalledExactlyOnceWith(expect.any(String), 9);
  });

  // REQ-060、REQ-209
  it("transfers unrelated notes without advancing past a pending edit", async () => {
    const changes = ["dirty", "other"].map((entityId, index) => ({
      changeId: index + 10,
      entityType: "note",
      entityId,
      changeKind: "updated",
      data: { id: entityId },
      createdAt: 2,
    }));
    const page = { changes, cursor: 11, hasMore: false };
    state.remote.syncChanges.mockResolvedValueOnce(page);
    state.client.syncChanges.mockResolvedValueOnce(page);
    state.client.pushSyncChanges = vi.fn().mockResolvedValue({ applied: 1, rejected: [] });
    state.remote.pushSyncChanges.mockResolvedValue({ applied: 1, rejected: [] });
    await run("dirty");
    for (const target of [state.client, state.remote])
      expect(target.pushSyncChanges.mock.calls[0][0]).toEqual([changes[1]]);
    expect(state.client.advanceSyncCursor).not.toHaveBeenCalled();
    expect(state.remote.advanceSyncCursor).toHaveBeenCalledTimes(1);
    state.index = 0;
    state.remote.syncChanges.mockResolvedValueOnce(page);
    await run();
    expect(state.client.advanceSyncCursor).toHaveBeenCalledWith("in:remote", 11);
  });

  // REQ-060
  it("postpones an authoritative snapshot while local drafts exist", async () => {
    missingBaseline();
    state.remote.syncSnapshot = vi.fn();
    await run("dirty");
    expect(state.remote.syncSnapshot).not.toHaveBeenCalled();
    expect(state.client.advanceSyncCursor).not.toHaveBeenCalled();
  });

  // REQ-060
  it("defers the first baseline for a saved note still in edit mode", async () => {
    missingBaseline();
    state.remote.syncSnapshot = vi.fn();
    await createHook(
      () => undefined,
      () => true,
    ).syncNow();
    expect(state.remote.syncSnapshot).not.toHaveBeenCalled();
    expect(state.remote.advanceSyncCursor).not.toHaveBeenCalled();
  });

  // REQ-134
  it("waits for draft saves and stops migration on a failed write", async () => {
    const flushDrafts = vi.fn().mockResolvedValue(false);
    const hook = createHook(
      () => "n",
      () => false,
      true,
      { flushDrafts },
    );
    await expect(hook.migrateToEmptyServer("https://example.test", "", "desktop")).rejects.toThrow(
      "请完成编辑并保存所有笔记后再迁移。",
    );
    expect(flushDrafts).toHaveBeenCalledOnce();
    expect(state.client.advanceSyncCursor).not.toHaveBeenCalled();
  });

  // REQ-134
  it("refuses an empty-server migration before resetting cursors while editing", async () => {
    const hook = createHook(
      () => undefined,
      () => true,
      true,
    );
    await expect(hook.migrateToEmptyServer("https://example.test", "", "desktop")).rejects.toThrow(
      "请完成编辑并保存所有笔记后再迁移。",
    );
    expect(state.client.advanceSyncCursor).not.toHaveBeenCalled();
  });

  // REQ-060
  it("discards a downloaded snapshot batch when editing starts during hydration", async () => {
    let editing = false;
    missingBaseline();
    state.remote.syncSnapshot = vi.fn().mockResolvedValue({
      changes: [
        {
          entityType: "note",
          entityId: "n",
          changeKind: "created",
          data: { id: "n", contentHash: "h" },
        },
      ],
      authoritative: true,
      cursor: 1,
      maxChangeId: 1,
      hasMore: true,
    });
    state.remote.syncNoteContentBatch = vi.fn(async () => {
      editing = true;
      return { contents: {} };
    });
    state.remote.syncNoteContent = vi.fn();
    state.client.pushSyncChanges = vi.fn();
    await createHook(
      () => undefined,
      () => editing,
    ).syncNow();
    expect(state.remote.syncNoteContentBatch).toHaveBeenCalledOnce();
    expect(state.remote.syncNoteContent).not.toHaveBeenCalled();
    expect(state.client.pushSyncChanges).not.toHaveBeenCalled();
    expect(state.remote.syncSnapshot).toHaveBeenCalledOnce();
    expect(state.client.advanceSyncCursor).not.toHaveBeenCalled();
  });

  // REQ-060、REQ-087
  it("continues incremental uploads and downloads while editing", async () => {
    const page = {
      changes: [{ entityId: "other", entityType: "setting", changeKind: "updated", data: {} }],
      cursor: 11,
      hasMore: false,
    };
    state.client.syncChanges.mockResolvedValueOnce(page);
    state.remote.syncChanges.mockResolvedValueOnce(page);
    state.remote.pushSyncChanges.mockResolvedValue({ applied: 1, rejected: [] });
    state.client.pushSyncChanges = vi.fn().mockResolvedValue({ applied: 1, rejected: [] });
    await createHook(
      () => undefined,
      () => true,
    ).syncNow();
    expect(state.client.advanceSyncCursor.mock.calls).toEqual([
      ["out:remote", 11],
      ["in:remote", 11],
    ]);
    expect(state.remote.pushSyncChanges).toHaveBeenCalledOnce();
    expect(state.client.pushSyncChanges).toHaveBeenCalledOnce();
  });

  // REQ-060
  it("stops a snapshot before writing an attachment downloaded during editing", async () => {
    let editing = false;
    missingBaseline();
    state.remote.syncSnapshot = vi.fn().mockResolvedValue({
      changes: [
        {
          entityType: "note",
          entityId: "n",
          changeKind: "created",
          data: { id: "n", attachmentRefs: [{ id: "a", contentHash: "hash", filename: "a.txt" }] },
        },
      ],
      authoritative: true,
      cursor: 1,
      maxChangeId: 1,
      hasMore: false,
    });
    state.client.pushSyncChanges = vi.fn().mockResolvedValue({ applied: 1, rejected: [] });
    state.client.hasAttachmentByHash = vi.fn().mockResolvedValue({});
    state.remote.downloadAttachmentByHash = vi.fn(async () => {
      editing = true;
      return { blob: new Blob(["text"]) };
    });
    state.client.uploadAttachmentByHash = vi.fn();
    state.client.reconcileSnapshot = vi.fn();
    await createHook(
      () => undefined,
      () => editing,
    ).syncNow();
    expect(state.remote.downloadAttachmentByHash).toHaveBeenCalledOnce();
    expect(state.client.uploadAttachmentByHash).not.toHaveBeenCalled();
    expect(state.client.reconcileSnapshot).not.toHaveBeenCalled();
    expect(state.client.advanceSyncCursor).not.toHaveBeenCalled();
  });

  // REQ-135、REQ-209
  it.each(["download", "apply"])(
    "stops before reconciliation if editing starts during %s",
    async (phase) => {
      let editing = false;
      missingBaseline();
      state.remote.syncSnapshot = vi.fn(async () => {
        editing = phase === "download";
        return {
          changes: [{ entityType: "setting", changeKind: "updated", data: {} }],
          cursor: 1,
          maxChangeId: 1,
          authoritative: true,
          hasMore: false,
        };
      });
      const setApplyingSnapshot = vi.fn();
      state.client.pushSyncChanges = vi.fn(async () => {
        expect(setApplyingSnapshot).toHaveBeenLastCalledWith(true);
        editing = true;
        return { applied: 1, rejected: [] };
      });
      state.client.reconcileSnapshot = vi.fn();
      await createHook(
        () => undefined,
        () => editing,
        false,
        { setApplyingSnapshot },
      ).syncNow();
      expect(setApplyingSnapshot.mock.calls).toEqual(phase === "download" ? [] : [[true], [false]]);
      expect(state.remote.syncSnapshot).toHaveBeenCalledOnce();
      expect(state.client.pushSyncChanges).toHaveBeenCalledTimes(phase === "download" ? 0 : 1);
      expect(state.client.reconcileSnapshot).not.toHaveBeenCalled();
      expect(state.client.advanceSyncCursor).not.toHaveBeenCalled();
      expect(state.remote.advanceSyncCursor).not.toHaveBeenCalled();
    },
  );

  // REQ-135、REQ-209
  it("repairs a restart between local application and remote acknowledgement", async () => {
    state.remote.advanceSyncCursor.mockResolvedValue({ receipt: "saved" });
    state.remote.syncSnapshot = vi.fn();
    await run();
    state.index = 0;
    state.client.getSyncCursor.mockResolvedValueOnce({ advancedAt: 1, lastAdvanceId: 10 });
    state.remote.advanceSyncCursor.mockRejectedValueOnce(
      Object.assign(new Error("new login"), { statusCode: 409, code: "SYNC_REBASELINE_REQUIRED" }),
    );
    await run();
    expect(state.remote.advanceSyncCursor.mock.calls.map((args: unknown[]) => args[1])).toEqual([
      9, 10, 9, 10,
    ]);
    expect(state.remote.syncSnapshot).not.toHaveBeenCalled();
  });

  // REQ-209
  it("confirms a previously acknowledged position before attempting a snapshot", async () => {
    state.remote.advanceSyncCursor.mockResolvedValue({ receipt: "saved" });
    state.remote.syncSnapshot = vi.fn();
    await run();
    state.index = 0;
    await run();
    expect(state.remote.advanceSyncCursor).toHaveBeenLastCalledWith(
      expect.any(String),
      9,
      undefined,
      "saved",
    );
    expect(state.remote.syncSnapshot).not.toHaveBeenCalled();
  });

  // REQ-209
  it.each([
    new Error("edit failed: SYNC_REBASELINE_REQUIRED"),
    Object.assign(new Error("SYNC_REBASELINE_REQUIRED"), { statusCode: 409, code: "ConflictError" }),
    Object.assign(new Error("local edit failed"), { statusCode: 409, code: "SYNC_REBASELINE_REQUIRED" }),
  ])("keeps the incremental cursor after a failed local note write: %s", async (error) => {
    state.remote.syncSnapshot = vi.fn();
    const page = {
      changes: [{ entityId: "n", entityType: "note", changeKind: "updated", data: { id: "n" } }],
      cursor: 10,
      hasMore: false,
    };
    state.remote.syncChanges.mockResolvedValueOnce(page).mockResolvedValueOnce(page);
    state.client.pushSyncChanges = vi.fn().mockRejectedValueOnce(error);
    const hook = createHook(() => undefined);
    await hook.syncNow();
    expect(state.remote.syncSnapshot).not.toHaveBeenCalled();
    expect(state.client.advanceSyncCursor).not.toHaveBeenCalled();
    state.client.pushSyncChanges.mockResolvedValueOnce({ applied: 1, rejected: [] });
    await hook.syncNow();
    expect(state.remote.syncChanges.mock.calls[1][0]).toBe(9);
    expect(state.client.advanceSyncCursor).toHaveBeenCalledWith("in:remote", 10);
  });

  // REQ-211
  it.each([
    new Error("SYNC_REBASELINE_REQUIRED"),
    Object.assign(new Error("SYNC_REBASELINE_REQUIRED"), { statusCode: 409, code: "ConflictError" }),
    Object.assign(new Error("unavailable"), { statusCode: 503, code: "SYNC_REBASELINE_REQUIRED" }),
  ])("does not treat an unrelated cursor error as a snapshot request: %s", async (error) => {
    state.remote.syncSnapshot = vi.fn();
    state.remote.advanceSyncCursor.mockRejectedValue(error);
    await run();
    expect(state.remote.syncSnapshot).not.toHaveBeenCalled();
    expect(state.remote.advanceSyncCursor).toHaveBeenCalledOnce();
    expect(state.client.advanceSyncCursor).not.toHaveBeenCalled();
  });

  // REQ-209
  it("retries an unacknowledged note upload from its cursor without rebuilding", async () => {
    const page = {
      changes: [{ entityId: "n", entityType: "note", changeKind: "created", data: { id: "n" } }],
      cursor: 1,
      hasMore: false,
    };
    state.remote.syncSnapshot = vi.fn();
    state.client.syncChanges.mockResolvedValueOnce(page).mockResolvedValueOnce(page);
    state.remote.pushSyncChanges
      .mockRejectedValueOnce(
        Object.assign(new Error("push refused"), { statusCode: 409, code: "SYNC_REBASELINE_REQUIRED" }),
      )
      .mockResolvedValueOnce({ applied: 1, rejected: [] });
    const hook = createHook(() => undefined);
    await hook.syncNow();
    expect(state.client.advanceSyncCursor).not.toHaveBeenCalled();
    await hook.syncNow();
    expect(state.remote.syncSnapshot).not.toHaveBeenCalled();
    expect(state.remote.pushSyncChanges).toHaveBeenCalledTimes(2);
    expect(state.client.advanceSyncCursor).toHaveBeenCalledWith("out:remote", 1);
  });

  // REQ-211
  it("does not download a snapshot for a transient refusal of a stale cursor", async () => {
    state.remote.syncSnapshot = vi.fn();
    state.client.getSyncCursor.mockResolvedValueOnce({ advancedAt: 1, lastAdvanceId: 8 });
    state.remote.advanceSyncCursor.mockRejectedValueOnce(
      Object.assign(new Error("old cursor"), { statusCode: 409, code: "SYNC_REBASELINE_REQUIRED" }),
    );
    await run();
    expect(state.remote.syncSnapshot).not.toHaveBeenCalled();
    expect(state.remote.advanceSyncCursor.mock.calls.map((args: unknown[]) => args[1])).toEqual([8, 9]);
    expect(state.remote.syncChanges.mock.calls[0][0]).toBe(9);
  });

  // REQ-211
  it("does not start a snapshot if the position disappears during revalidation", async () => {
    state.remote.syncSnapshot = vi.fn();
    state.client.getSyncCursor
      .mockResolvedValueOnce({ advancedAt: 1, lastAdvanceId: 9 })
      .mockResolvedValueOnce({ advancedAt: null, lastAdvanceId: 0 });
    state.remote.advanceSyncCursor.mockRejectedValueOnce(
      Object.assign(new Error("refused"), { statusCode: 409, code: "SYNC_REBASELINE_REQUIRED" }),
    );
    await run();
    expect(state.remote.syncSnapshot).not.toHaveBeenCalled();
    expect(state.client.advanceSyncCursor).not.toHaveBeenCalled();
  });

  // REQ-211
  it("rechecks a missing cursor before starting a first baseline", async () => {
    state.client.getSyncCursor.mockResolvedValueOnce({ advancedAt: null, lastAdvanceId: 0 });
    state.remote.syncSnapshot = vi.fn();
    await run();
    expect(state.remote.syncSnapshot).not.toHaveBeenCalled();
    expect(state.remote.advanceSyncCursor).toHaveBeenCalledWith(expect.any(String), 9);
  });

  // REQ-135
  it("takes one snapshot only when the current position is still refused", async () => {
    const refusal = Object.assign(new Error("history unavailable"), {
      statusCode: 409,
      code: "SYNC_REBASELINE_REQUIRED",
    });
    state.remote.advanceSyncCursor.mockRejectedValueOnce(refusal).mockRejectedValueOnce(refusal);
    state.remote.syncSnapshot = vi.fn().mockResolvedValue({
      changes: [],
      cursor: 0,
      maxChangeId: 9,
      hasMore: false,
    });
    await run();
    expect(state.remote.syncSnapshot).toHaveBeenCalledOnce();
    expect(state.remote.advanceSyncCursor).toHaveBeenCalledTimes(3);
  });

  // REQ-051、REQ-209
  it("advances past a resolved incoming conflict instead of reporting it again", async () => {
    state.remote.syncSnapshot = vi.fn();
    const page = {
      changes: [
        {
          entityId: "n",
          entityType: "note",
          changeKind: "updated",
          data: { id: "n", version: 2, updatedAt: 20 },
        },
      ],
      cursor: 10,
      hasMore: false,
    };
    state.remote.syncChanges.mockResolvedValue(page);
    state.client.pushSyncChanges = vi.fn().mockImplementationOnce(
      async (_changes: unknown, _origin: unknown, _peer: unknown, persist: Function) => {
        const rejected = [
          { entityType: "note", entityId: "n", localUpdatedAt: 20, localVersion: 2 },
        ];
        await persist(rejected);
        return { applied: 0, rejected };
      },
    );
    const hook = createHook(() => undefined);
    await hook.syncNow();
    expect(state.client.advanceSyncCursor).not.toHaveBeenCalled();

    hook.removeSyncConflict("n", "keepMine");
    state.client.syncChanges.mockResolvedValueOnce({
      changes: [
        {
          entityId: "n",
          entityType: "note",
          changeKind: "updated",
          data: { id: "n", version: 3, updatedAt: 30 },
        },
      ],
      cursor: 1,
      hasMore: false,
    });
    state.remote.syncChanges.mockResolvedValue(page);
    state.remote.pushSyncChanges = vi.fn().mockResolvedValue({ applied: 1, rejected: [] });
    await hook.syncNow();

    expect(state.remote.pushSyncChanges).toHaveBeenCalledOnce();
    expect(state.client.advanceSyncCursor).toHaveBeenCalledWith("in:remote", 10);
    expect(state.client.advanceSyncCursor).toHaveBeenCalledWith("out:remote", 1);
    expect(state.remote.syncSnapshot).not.toHaveBeenCalled();
  });

  // REQ-209
  it("confirms a baseline after the user resolves its incoming conflict", async () => {
    missingBaseline();
    state.client.getSyncCursor.mockResolvedValue({
      advancedAt: null,
      lastAdvanceId: 0,
    });
    const page = {
      changes: [
        {
          entityId: "n",
          entityType: "note",
          changeKind: "updated",
          data: { id: "n", version: 2, updatedAt: 20 },
        },
      ],
      cursor: 1,
      maxChangeId: 10,
      hasMore: false,
      authoritative: true,
    };
    state.remote.syncSnapshot = vi.fn().mockResolvedValue(page);
    state.client.reconcileSnapshot = vi.fn().mockResolvedValue({ recovered: [] });
    state.client.pushSyncChanges = vi
      .fn()
      .mockImplementationOnce(
        async (_changes: unknown, _origin: unknown, _peer: unknown, persist: Function) => {
          const rejected = [
            { entityType: "note", entityId: "n", localUpdatedAt: 20, localVersion: 2 },
          ];
          await persist(rejected);
          return { applied: 0, rejected };
        },
      )
      .mockResolvedValue({ applied: 0, rejected: [] });
    const hook = createHook(() => undefined);
    await hook.syncNow();
    expect(state.client.advanceSyncCursor).not.toHaveBeenCalled();

    hook.removeSyncConflict("n", "keepMine");
    await hook.syncNow();

    expect(state.client.pushSyncChanges).toHaveBeenCalledTimes(2);
    expect(state.client.advanceSyncCursor).toHaveBeenCalledWith("in:remote", 10);
    expect(state.remote.advanceSyncCursor).toHaveBeenCalledWith(
      expect.any(String),
      10,
      expect.any(String),
    );
  });

  // REQ-051、REQ-209
  it("confirms a baseline when the local original was deleted", async () => {
    missingBaseline();
    state.client.getSyncCursor.mockResolvedValue({
      advancedAt: null,
      lastAdvanceId: 0,
    });
    state.remote.syncSnapshot = vi.fn().mockResolvedValue({
      changes: [
        {
          entityId: "n",
          entityType: "note",
          changeKind: "updated",
          data: { id: "n", version: 2, updatedAt: 20 },
        },
      ],
      cursor: 1,
      maxChangeId: 10,
      hasMore: false,
      authoritative: true,
    });
    state.client.reconcileSnapshot = vi.fn().mockResolvedValue({ recovered: [] });
    state.client.pushSyncChanges = vi.fn().mockImplementationOnce(
      async (_changes: unknown, _origin: unknown, _peer: unknown, persist: Function) => {
        const rejected = [
          { entityType: "note", entityId: "n", localUpdatedAt: 20, localVersion: 2 },
        ];
        await persist(rejected);
        return { applied: 0, rejected };
      },
    );
    state.client.getNote.mockRejectedValueOnce(
      Object.assign(new Error("Not found"), { statusCode: 404 }),
    );

    await run();

    expect(window.localStorage.getItem("ygdria.sync.conflicts")).toBeNull();
    expect(state.client.advanceSyncCursor).toHaveBeenCalledWith("in:remote", 10);
    expect(state.remote.advanceSyncCursor).toHaveBeenCalledWith(
      expect.any(String),
      10,
      expect.any(String),
    );
  });

  // REQ-051
  it("uploads a local deletion after resolving the remote update as a conflict", async () => {
    state.remote.syncSnapshot = vi.fn();
    const remoteUpdate = {
      changes: [
        {
          entityId: "n",
          entityType: "note",
          changeKind: "updated",
          data: { id: "n", version: 2, updatedAt: 20 },
        },
      ],
      cursor: 10,
      hasMore: false,
    };
    state.remote.syncChanges.mockResolvedValue(remoteUpdate);
    state.client.pushSyncChanges = vi.fn().mockImplementationOnce(
      async (_changes: unknown, _origin: unknown, _peer: unknown, persist: Function) => {
        const rejected = [
          { entityType: "note", entityId: "n", localUpdatedAt: 20, localVersion: 2 },
        ];
        await persist(rejected);
        return { applied: 0, rejected };
      },
    );
    const hook = createHook(() => undefined);
    await hook.syncNow();

    hook.removeSyncConflict("n", "deleteRemote");
    state.client.syncChanges.mockResolvedValueOnce({
      changes: [{ entityId: "n", entityType: "note", changeKind: "deleted", data: null }],
      cursor: 1,
      hasMore: false,
    });
    state.remote.syncChanges.mockResolvedValue(remoteUpdate);
    state.remote.pushSyncChanges = vi.fn().mockResolvedValue({ applied: 1, rejected: [] });
    await hook.syncNow();

    expect(state.remote.pushSyncChanges).toHaveBeenCalledWith(
      [expect.objectContaining({ entityId: "n", changeKind: "deleted" })],
      undefined,
      expect.any(String),
      expect.any(Function),
    );
    expect(state.client.advanceSyncCursor).toHaveBeenCalledWith("out:remote", 1);
    expect(state.client.advanceSyncCursor).toHaveBeenCalledWith("in:remote", 10);
  });

  // REQ-051
  it("treats a missing local original as deletion without opening a conflict", async () => {
    const remoteUpdate = {
      changes: [
        {
          entityId: "n",
          entityType: "note",
          changeKind: "updated",
          data: { id: "n", version: 2, updatedAt: 20 },
        },
      ],
      cursor: 10,
      hasMore: false,
    };
    state.remote.syncChanges.mockResolvedValue(remoteUpdate);
    state.client.pushSyncChanges = vi.fn().mockImplementationOnce(
      async (_changes: unknown, _origin: unknown, _peer: unknown, persist: Function) => {
        const rejected = [
          { entityType: "note", entityId: "n", localUpdatedAt: 20, localVersion: 2 },
        ];
        await persist(rejected);
        return { applied: 0, rejected };
      },
    );
    state.client.getNote.mockRejectedValueOnce(
      Object.assign(new Error("Not found"), { statusCode: 404 }),
    );

    await run();

    expect(window.localStorage.getItem("ygdria.sync.conflicts")).toBeNull();
    expect(state.client.advanceSyncCursor).toHaveBeenCalledWith("in:remote", 10);
  });

  // REQ-051
  it("persists a rejected edit before a later download failure", async () => {
    state.client.syncChanges.mockResolvedValueOnce({
      changes: [{ entityType: "note", changeKind: "updated", entityId: "n", data: { id: "n" } }],
      cursor: 1,
      hasMore: false,
    });
    const response = await state.remote.pushSyncChanges();
    state.remote.pushSyncChanges.mockImplementation(
      async (_changes: any, _origin: any, _peer: any, persist: any) => {
        await persist(response.rejected);
        return response;
      },
    );
    state.remote.syncChanges.mockRejectedValueOnce(new Error("offline"));
    await run();
    const stored = JSON.parse(window.localStorage.getItem("ygdria.sync.conflicts") ?? "{}");
    expect(stored.remote?.[0]?.noteId).toBe("n");
    expect(stored.remote?.[0]).toMatchObject({
      direction: "upload",
      theirsTitle: "Theirs",
      theirsContent: { type: "doc" },
    });
  });

  // REQ-051
  it("persists a download-direction rejection with both side snapshots", async () => {
    // A newer local note rejects the incoming remote change: the local push
    // reports it as rejected and the remote edit must not be lost silently.
    state.client.pushSyncChanges = vi
      .fn()
      .mockImplementation(async (_changes: any, _origin: any, _peer: any, persist: any) => {
        const rejected = [
          { entityType: "note", entityId: "n", localUpdatedAt: 30, localVersion: 3 },
        ];
        await persist(rejected);
        return { applied: 0, rejected };
      });
    state.remote.syncChanges.mockResolvedValueOnce({
      changes: [
        {
          changeId: 1,
          entityType: "note",
          entityId: "n",
          changeKind: "updated",
          createdAt: 2,
          data: { id: "n" },
        },
      ],
      cursor: 5,
      hasMore: false,
    });
    await run();
    const stored = JSON.parse(window.localStorage.getItem("ygdria.sync.conflicts") ?? "{}");
    expect(stored.remote?.[0]).toMatchObject({
      noteId: "n",
      direction: "download",
      theirsTitle: "Theirs",
      theirsContent: { type: "doc" },
      mineContent: {},
    });
  });

  // REQ-207
  it("reconfirms an already applied cursor even if the next pull is empty", async () => {
    await run();
    expect(state.remote.advanceSyncCursor).toHaveBeenCalledWith(expect.any(String), 9);
  });

  // REQ-206
  it("refreshes incremental metadata after a concurrent edit invalidates the body hash", async () => {
    const noteChange = (hash: string, changeId: number) => ({
      entityType: "note",
      changeKind: "updated",
      entityId: "n",
      changeId,
      data: { id: "n", contentHash: hash },
    });
    state.remote.syncChanges
      .mockResolvedValueOnce({ changes: [noteChange("old", 10)], cursor: 10, hasMore: false })
      .mockResolvedValueOnce({ changes: [noteChange("new", 11)], cursor: 11, hasMore: false });
    state.remote.syncNoteContentBatch = vi
      .fn()
      .mockResolvedValueOnce({ contents: { n: null }, truncated: true })
      .mockResolvedValueOnce({ contents: { n: { contentHash: "new", contentData: "body" } } });
    state.remote.syncNoteContent = vi
      .fn()
      .mockRejectedValue(
        Object.assign(new Error("Note content version not found"), { statusCode: 404 }),
      );
    state.client.pushSyncChanges = vi.fn().mockResolvedValue({ applied: 1, rejected: [] });

    await run();
    const incrementalReads = state.remote.syncChanges.mock.calls.filter(
      ([, limit]: number[]) => limit === 500,
    );
    expect(incrementalReads.map(([cursor]: number[]) => cursor)).toEqual([9, 9]);
    expect(state.client.pushSyncChanges).toHaveBeenCalledOnce();
    expect(state.client.pushSyncChanges.mock.calls[0][0][0].data).toMatchObject({
      contentHash: "new",
    });
    expect(state.client.advanceSyncCursor.mock.calls).toEqual([["in:remote", 11]]);
  });

  // REQ-027、REQ-210
  it("reuses a destination file for another referenced ID without downloading the bytes", async () => {
    const attachmentRefs = [
      { id: "existing", contentHash: "same-hash", filename: "one.png" },
      { id: "alias", contentHash: "same-hash", filename: "two.png" },
    ];
    state.remote.syncChanges.mockResolvedValueOnce({
      changes: [
        {
          entityType: "note",
          entityId: "n",
          changeKind: "updated",
          data: { id: "n", attachmentRefs },
        },
      ],
      cursor: 10,
      hasMore: false,
    });
    state.client.pushSyncChanges = vi.fn().mockResolvedValue({ applied: 1, rejected: [] });
    state.client.hasAttachmentByHash = vi
      .fn()
      .mockResolvedValueOnce({ exists: true, id: "existing", matchedIds: ["existing"] });
    state.client.uploadAttachmentByHash = vi.fn().mockResolvedValue({ id: "alias" });
    state.remote.downloadAttachmentByHash = vi.fn();

    await run();
    expect(state.client.hasAttachmentByHash.mock.calls).toEqual([
      ["same-hash", undefined, ["existing", "alias"]],
    ]);
    expect(state.client.uploadAttachmentByHash).toHaveBeenCalledWith(
      "same-hash",
      "n",
      "two.png",
      null,
      "remote",
      "alias",
    );
    expect(state.remote.downloadAttachmentByHash).not.toHaveBeenCalled();
    expect(state.client.advanceSyncCursor.mock.calls).toEqual([["in:remote", 10]]);
  });
  // REQ-210
  it.each([true, false])("transfers bytes once for missing aliases (batch: %s)", async (batch) => {
    const attachmentRefs = ["first", "second", "third"].map((id) => ({
      id,
      contentHash: "hash",
      filename: id + ".txt",
    }));
    state.remote.syncChanges.mockResolvedValueOnce({
      changes: [
        {
          entityType: "note",
          entityId: "n",
          changeKind: "updated",
          data: { id: "n", attachmentRefs },
        },
      ],
      cursor: 10,
      hasMore: false,
    });
    state.client.pushSyncChanges = vi.fn().mockResolvedValue({ applied: 1, rejected: [] });
    state.client.hasAttachmentByHash = vi.fn(async (_hash, id) => {
      if (!id) return { exists: false, id: null, ...(batch && { matchedIds: [] }) };
      return id === "first"
        ? { exists: false, id: null }
        : { exists: true, id: "first", canReuse: true };
    });
    const blob = new Blob(["body"]);
    state.remote.downloadAttachmentByHash = vi.fn().mockResolvedValue({ blob });
    state.client.uploadAttachmentByHash = vi.fn().mockResolvedValue({});
    await run();
    expect(state.client.hasAttachmentByHash).toHaveBeenCalledTimes(batch ? 1 : 4);
    expect(state.remote.downloadAttachmentByHash).toHaveBeenCalledOnce();
    expect(
      state.client.uploadAttachmentByHash.mock.calls.map((args: unknown[]) => args[3]),
    ).toEqual([blob, null, null]);
    expect(state.client.advanceSyncCursor).toHaveBeenCalledWith("in:remote", 10);
  });

  // REQ-135
  it("restarts an expired snapshot from page zero with a new session", async () => {
    missingBaseline();
    state.client.pushSyncChanges = vi.fn().mockResolvedValue({ applied: 1, rejected: [] });
    state.remote.syncSnapshot = vi
      .fn()
      .mockResolvedValueOnce({
        changes: [{ entityType: "setting", changeKind: "updated", data: {} }],
        cursor: 1,
        maxChangeId: 9,
        hasMore: true,
      })
      .mockRejectedValueOnce(Object.assign(new Error("expired"), { code: "SYNC_SNAPSHOT_EXPIRED" }))
      .mockResolvedValueOnce({ changes: [], cursor: 0, maxChangeId: 10, hasMore: false });
    await run();
    const calls = state.remote.syncSnapshot.mock.calls;
    expect(calls.map((args: any[]) => args[0])).toEqual([0, 1, 0]);
    expect(calls[0][4]).not.toBe(calls[2][4]);
    expect(state.remote.advanceSyncCursor).toHaveBeenCalledWith(
      expect.any(String),
      10,
      calls[2][4],
    );
  });

  // REQ-209
  it("reports pending when the incoming baseline cursor has never been established", async () => {
    state.client.getSyncCursor.mockImplementation((peer: string) =>
      Promise.resolve({
        advancedAt: peer.startsWith("in:") ? null : 1,
        lastAdvanceId: 0,
      }),
    );
    const hook = useSync({
      client: state.client,
      locale: "zh-CN",
      refreshTree: vi.fn(),
      openSettings: vi.fn(),
      deviceAccess: "ready",
      session: {} as any,
      setProtectedSession: vi.fn(),
      showToast: vi.fn(),
      isDesktopApp: true,
    });
    expect(await hook.checkSyncState()).toBe("pending");
  });

  // REQ-087、REQ-209
  it("defers incoming placements across pages until all notes in the pass are applied", async () => {
    const placement = {
      entityType: "placement",
      entityId: "p1",
      changeKind: "updated",
      changeId: 10,
      data: { id: "p1", noteId: "n1", parentPlacementId: "root", position: 0, updatedAt: 100 },
    };
    const note = {
      entityType: "note",
      entityId: "n1",
      changeKind: "updated",
      changeId: 11,
      data: { id: "n1", contentData: "body", contentHash: "h1", updatedAt: 200 },
    };
    state.remote.syncChanges
      .mockResolvedValueOnce({ changes: [placement], cursor: 10, hasMore: true })
      .mockResolvedValueOnce({ changes: [note], cursor: 11, hasMore: false });
    state.client.pushSyncChanges = vi.fn().mockResolvedValue({ applied: 1, rejected: [] });

    await run();
    expect(state.client.pushSyncChanges.mock.calls.map(([batch]: any) =>
      batch.map((c: any) => `${c.entityType}:${c.entityId}`),
    )).toEqual([["note:n1"], ["placement:p1"]]);
    expect(state.client.advanceSyncCursor.mock.calls).toEqual([["in:remote", 11]]);
    expect(state.remote.advanceSyncCursor).toHaveBeenCalledWith(expect.any(String), 11);
  });

  // REQ-087、REQ-209
  it("defers outgoing placements across pages until all notes in the pass are pushed", async () => {
    const placement = {
      entityType: "placement",
      entityId: "p1",
      changeKind: "updated",
      changeId: 20,
      data: { id: "p1", noteId: "n1", parentPlacementId: "root", position: 0, updatedAt: 100 },
    };
    const note = {
      entityType: "note",
      entityId: "n1",
      changeKind: "updated",
      changeId: 21,
      data: { id: "n1", contentData: "body", contentHash: "h1", updatedAt: 200 },
    };
    state.client.syncChanges
      .mockResolvedValueOnce({ changes: [placement], cursor: 20, hasMore: true })
      .mockResolvedValueOnce({ changes: [note], cursor: 21, hasMore: false });
    state.remote.pushSyncChanges = vi.fn().mockResolvedValue({ applied: 1, rejected: [] });

    await run();
    expect(state.remote.pushSyncChanges.mock.calls.map(([batch]: any) =>
      batch.map((c: any) => `${c.entityType}:${c.entityId}`),
    )).toEqual([["note:n1"], ["placement:p1"]]);
    expect(state.client.advanceSyncCursor.mock.calls).toEqual([["out:remote", 21]]);
  });
});

// REQ-087
it("空同步跳过目录下载，拉取写入只刷新一次", async () => {
  const refreshTree = vi.fn();
  const sync = createHook(
    () => undefined,
    () => false,
    false,
    { refreshTree },
  );
  await sync.syncNow();
  expect(refreshTree).not.toHaveBeenCalled();
  state.remote.syncChanges.mockResolvedValueOnce({
    changes: [
      {
        entityType: "note",
        entityId: "n",
        changeId: 10,
        changeKind: "deleted",
        data: null,
        createdAt: 20,
      },
    ],
    cursor: 10,
    hasMore: false,
  });
  state.client.pushSyncChanges = vi.fn().mockResolvedValue({ applied: 1, rejected: [] });
  await sync.syncNow();
  expect(state.client.pushSyncChanges).toHaveBeenCalledOnce();
  expect(refreshTree).toHaveBeenCalledTimes(1);
});
