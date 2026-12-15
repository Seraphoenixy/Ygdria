// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { YgdriaClient } from "@ygdria/api-client";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { RemoteProxyClient } from "../app/RemoteProxyClient";
import { useSync } from "./useSync";

const timeout = new Error(
  "Error invoking remote method 'ygdria:remote:request': Error: Remote request failed (UND_ERR_CONNECT_TIMEOUT)",
);
const page = { changes: [], cursor: 9418, hasMore: false };
const response = { status: 200, headers: {}, isBinary: false, body: page };
const request = vi.fn();
const serverUrl = "https://sync.example.test";
beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  window.ygdria = {
    remote: { status: async () => ({ configured: true, authenticated: true, serverUrl }), request },
  } as unknown as Window["ygdria"];
});
afterEach(() => {
  delete window.ygdria;
  request.mockReset();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

it("retries the same changes GET after an Electron connection timeout", async () => {
  request.mockRejectedValueOnce(timeout).mockResolvedValueOnce(response);
  const client = new RemoteProxyClient(serverUrl, "en");
  const result = client.syncChanges(9418, 1, undefined, true, "desktop");
  await vi.advanceTimersByTimeAsync(250);
  await expect(result).resolves.toEqual(page);
  expect(request).toHaveBeenCalledTimes(2);
  expect(request.mock.calls[1]).toEqual(request.mock.calls[0]);
});

it("does not replay a cursor write on connection timeout", async () => {
  request.mockRejectedValue(timeout);
  const client = new RemoteProxyClient(serverUrl, "en");
  await expect(client.advanceSyncCursor("desktop", 9418)).rejects.toThrow(
    "UND_ERR_CONNECT_TIMEOUT",
  );
  expect(request).toHaveBeenCalledOnce();
});

it("reports exhausted retries, suppresses overlapping polls and recovers on reconnection", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const query = new QueryClient();
  const root = createRoot(document.createElement("div"));
  const client = {
    getSyncCursor: async () => ({ advancedAt: 1, lastAdvanceId: 9418 }),
    syncChanges: vi.fn(async () => page),
    advanceSyncCursor: vi.fn(),
  };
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
    });
    return null;
  }
  request.mockImplementation(
    () => new Promise((_, reject) => setTimeout(() => reject(timeout), 10000)),
  );
  try {
    await act(async () =>
      root.render(
        <QueryClientProvider client={query}>
          <Probe />
        </QueryClientProvider>,
      ),
    );
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      await vi.advanceTimersByTimeAsync(31000);
    });
    expect(request).toHaveBeenCalledTimes(3);
    expect(client.syncChanges).toHaveBeenCalledOnce();
    expect(sync.lastSyncError).toContain("timed out");
    expect(sync.remoteReauthRequired).toBe(false);
    request.mockResolvedValue(response);
    await act(async () => {
      window.dispatchEvent(new Event("online"));
    });
    expect(request).toHaveBeenCalledTimes(4);
    expect(sync.syncState).toBe("synced");
    expect(sync.lastSyncError).toBeUndefined();
    expect(client.advanceSyncCursor).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    query.clear();
  }
});
