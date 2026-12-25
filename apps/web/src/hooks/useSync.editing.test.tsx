// @vitest-environment happy-dom
// REQ-038
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { YgdriaClient } from "@ygdria/api-client";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import { useSync } from "./useSync";

vi.mock("../platform/credentialStorage", () => ({ loadRemoteCredential: async () => null }));

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
});

it.each([true, false])(
  "rechecks the cursor after editing and saving (still rejected: %s)",
  async (rejected) => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    const log = vi.spyOn(console, "info").mockImplementation(() => {});
    const root = createRoot(document.createElement("div"));
    const query = new QueryClient();
    const page = { changes: [], cursor: 9, hasMore: false };
    const client = {
      protectedSession: async () => ({}),
      getSyncCursor: vi.fn(async () => ({ advancedAt: 1, lastAdvanceId: 9 })),
      syncChanges: vi.fn(async () => page),
      advanceSyncCursor: vi.fn(),
      reconcileSnapshot: vi.fn(async () => ({ recovered: [] })),
    };
    const refusal = Object.assign(new Error("history unavailable"), {
      statusCode: 409,
      code: "SYNC_REBASELINE_REQUIRED",
    });
    const remote = {
      protectedSession: async () => ({}),
      peerId: () => "remote",
      syncChanges: vi.fn(async () => page),
      advanceSyncCursor: vi.fn().mockResolvedValue({}).mockRejectedValueOnce(refusal),
      syncSnapshot: vi.fn(async () => ({ ...page, maxChangeId: 9, authoritative: true })),
    };
    let editing = true;
    let dirty = false;
    let sync!: ReturnType<typeof useSync>;
    function Probe() {
      sync = useSync({
        client: client as unknown as YgdriaClient,
        locale: "en",
        refreshTree: vi.fn(),
        openSettings: vi.fn(),
        deviceAccess: "ready",
        session: {} as Parameters<typeof useSync>[0]["session"],
        setProtectedSession: vi.fn(),
        showToast: vi.fn(),
        isDesktopApp: true,
        isEditing: () => editing,
        dirty,
        hasDrafts: () => dirty,
      });
      return null;
    }
    const render = () =>
      act(async () => {
        root.render(
          <QueryClientProvider client={query}>
            <Probe />
          </QueryClientProvider>,
        );
      });
    try {
      await render();
      await act(async () => sync.setRemoteClient(remote as unknown as YgdriaClient));
      await act(async () => {
        await sync.syncNow();
      });
      expect(sync.syncState).toBe("pending");
      expect(remote.syncSnapshot).not.toHaveBeenCalled();
      expect(log).toHaveBeenCalledWith("Sync baseline deferred", {
        reason: "SYNC_REBASELINE_REQUIRED",
        stage: "confirm-cursor",
        cursor: 9,
        blockedBy: "editing",
      });
      editing = false;
      dirty = true;
      await render();
      expect(remote.advanceSyncCursor).toHaveBeenCalledOnce();
      if (rejected) {
        remote.advanceSyncCursor.mockRejectedValueOnce(refusal).mockRejectedValueOnce(refusal);
      }
      dirty = false;
      await render();
      expect(remote.advanceSyncCursor.mock.calls.length).toBeGreaterThan(1);
      expect(remote.syncSnapshot).toHaveBeenCalledTimes(rejected ? 1 : 0);
      expect(client.reconcileSnapshot).toHaveBeenCalledTimes(rejected ? 1 : 0);
      expect(sync.syncState).toBe("synced");
    } finally {
      await act(async () => root.unmount());
      query.clear();
    }
  },
);
