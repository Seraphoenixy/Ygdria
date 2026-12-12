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

function createHook(blocked: () => string | undefined) {
  return useSync({
    client: state.client,
    locale: "zh-CN",
    refreshTree: vi.fn(),
    openSettings: vi.fn(),
    deviceAccess: "ready",
    session: {} as any,
    setProtectedSession: vi.fn(),
    showToast: vi.fn(),
    isDesktopApp: false,
    isBlocked: (id) => id === blocked(),
    hasDrafts: () => !!blocked(),
    draftBase: (id) =>
      id === blocked() ? { version: 1, updatedAt: new Date(10).toISOString() } : undefined,
  });
}
function run(blocked?: string) {
  return createHook(() => blocked).syncNow();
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
  it("keeps a conflicted note and its relation pending while applying later pages", async () => {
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
          { changeId: 11, entityType: "relation", entityId: "r", data: { targetNoteId: "busy" } },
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

  it("postpones an authoritative snapshot while local drafts exist", async () => {
    state.client.getSyncCursor.mockResolvedValueOnce({ advancedAt: null, lastAdvanceId: 0 });
    state.remote.syncSnapshot = vi.fn();
    await run("dirty");
    expect(state.remote.syncSnapshot).not.toHaveBeenCalled();
    expect(state.client.advanceSyncCursor).not.toHaveBeenCalled();
  });

  it("repairs a restart between local application and remote acknowledgement", async () => {
    state.remote.advanceSyncCursor.mockResolvedValue({ receipt: "saved" });
    state.remote.syncSnapshot = vi.fn();
    await run();
    state.index = 0;
    state.client.getSyncCursor.mockResolvedValueOnce({ advancedAt: 1, lastAdvanceId: 10 });
    state.remote.advanceSyncCursor.mockRejectedValueOnce(
      Object.assign(new Error("new login"), { code: "SYNC_REBASELINE_REQUIRED" }),
    );
    await run();
    expect(state.remote.advanceSyncCursor.mock.calls.map((args: unknown[]) => args[1])).toEqual([
      9, 10, 9, 10,
    ]);
    expect(state.remote.syncSnapshot).not.toHaveBeenCalled();
  });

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

  it("takes one snapshot when the server cannot resume the saved position", async () => {
    state.remote.advanceSyncCursor.mockRejectedValueOnce(
      Object.assign(new Error("history unavailable"), { code: "SYNC_REBASELINE_REQUIRED" }),
    );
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

  it("reconfirms an already applied cursor even if the next pull is empty", async () => {
    await run();
    expect(state.remote.advanceSyncCursor).toHaveBeenCalledWith(expect.any(String), 9);
  });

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
      .mockResolvedValueOnce({ exists: true, id: "existing" })
      .mockResolvedValueOnce({ exists: true, id: "existing", canReuse: true });
    state.client.uploadAttachmentByHash = vi.fn().mockResolvedValue({ id: "alias" });
    state.remote.downloadAttachmentByHash = vi.fn();

    await run();
    expect(state.client.hasAttachmentByHash.mock.calls).toEqual([
      ["same-hash", "existing"],
      ["same-hash", "alias"],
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
  it("restarts an expired snapshot from page zero with a new session", async () => {
    state.client.getSyncCursor.mockResolvedValueOnce({ advancedAt: null, lastAdvanceId: 0 });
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
});
