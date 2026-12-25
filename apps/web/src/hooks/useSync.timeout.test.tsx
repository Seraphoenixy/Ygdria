// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { YgdriaClient } from "@ygdria/api-client";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { RemoteProxyClient } from "../platform/RemoteProxyClient";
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

// REQ-211
it("retries the same changes GET after an Electron connection timeout", async () => {
  request.mockRejectedValueOnce(timeout).mockResolvedValueOnce(response);
  const client = new RemoteProxyClient(serverUrl, "en");
  const result = client.syncChanges(9418, 1, undefined, true, "desktop");
  await vi.advanceTimersByTimeAsync(250);
  await expect(result).resolves.toEqual(page);
  expect(request).toHaveBeenCalledTimes(2);
  expect(request.mock.calls[1]).toEqual(request.mock.calls[0]);
});

// REQ-211
it("does not replay a cursor write on connection timeout", async () => {
  request.mockRejectedValue(timeout);
  const client = new RemoteProxyClient(serverUrl, "en");
  await expect(client.advanceSyncCursor("desktop", 9418)).rejects.toThrow(
    "UND_ERR_CONNECT_TIMEOUT",
  );
  expect(request).toHaveBeenCalledOnce();
});

async function mountSync() {
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  const query = new QueryClient();
  const root = createRoot(document.createElement("div"));
  const client = {
    getSyncCursor: async () => ({ advancedAt: 1, lastAdvanceId: 9418 }),
    syncChanges: vi.fn(async () => page),
    advanceSyncCursor: vi.fn(),
  };
  let sync!: ReturnType<typeof useSync>;
  function Probe({ dirty }: { dirty: boolean }) {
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
      dirty,
    });
    return null;
  }
  const render = (dirty = false) =>
    act(async () =>
      root.render(
        <QueryClientProvider client={query}>
          <Probe dirty={dirty} />
        </QueryClientProvider>,
      ),
    );
  await render();
  return {
    client,
    log,
    render,
    get sync() {
      return sync;
    },
    async dispose() {
      await act(async () => root.unmount());
      query.clear();
    },
  };
}

async function advance(ms: number) {
  await act(async () => {
    await vi.advanceTimersByTimeAsync(ms);
  });
}

// REQ-211
it("reports exhausted retries, suppresses overlapping polls and recovers on reconnection", async () => {
  request.mockImplementation(
    () => new Promise((_, reject) => setTimeout(() => reject(timeout), 10000)),
  );
  const app = await mountSync();
  try {
    await act(async () => {
      window.dispatchEvent(new Event("focus"));
      await vi.advanceTimersByTimeAsync(31000);
    });
    expect(request).toHaveBeenCalledTimes(3);
    expect(app.client.syncChanges).toHaveBeenCalledOnce();
    expect(app.log).toHaveBeenCalledOnce();
    expect(app.sync.lastSyncError).toContain("timed out");
    expect(app.sync.remoteReauthRequired).toBe(false);
    request.mockResolvedValue(response);
    await act(async () => {
      window.dispatchEvent(new Event("online"));
    });
    expect(request).toHaveBeenCalledTimes(4);
    expect(app.sync.syncState).toBe("synced");
    expect(app.sync.lastSyncError).toBeUndefined();
    expect(app.client.advanceSyncCursor).not.toHaveBeenCalled();
    await advance(15_000);
    expect(request).toHaveBeenCalledTimes(5);
  } finally {
    await app.dispose();
  }
});

// REQ-211
it("backs off after each failed round, caps at five minutes and resets on success", async () => {
  request.mockRejectedValue(new Error("Remote request failed (UND_ERR_CONNECT_TIMEOUT)"));
  const app = await mountSync();
  try {
    for (const [index, seconds] of [30, 60, 120, 300, 300].entries()) {
      await advance(1_000);
      expect(app.log).toHaveBeenCalledTimes(index + 1);
      expect(app.log.mock.calls[index][1].message).not.toContain("peerId=");
      await app.render(true);
      await app.render(false);
      window.dispatchEvent(new Event("focus"));
      await advance(seconds * 1000 - 1);
      expect(request).toHaveBeenCalledTimes((index + 1) * 3);
      if (index === 4) request.mockResolvedValue(response);
      await advance(1);
      expect(request).toHaveBeenCalledTimes((index + 1) * 3 + 1);
    }
    expect(app.sync.lastSyncError).toBeUndefined();
    request.mockRejectedValue(new Error("Remote request failed (ECONNREFUSED)"));
    await advance(14_999);
    expect(request).toHaveBeenCalledTimes(16);
    await advance(1 + 1_000 + 29_999);
    expect(request).toHaveBeenCalledTimes(19);
    await advance(1);
    expect(request).toHaveBeenCalledTimes(20);
  } finally {
    await app.dispose();
  }
});

// REQ-211
it("counts a failed transfer after a pending check and allows manual sync during backoff", async () => {
  const pending = { ...response, body: { ...page, changes: [{ changeId: 9419 }] } };
  request.mockImplementation(async ({ path }) => {
    if (path.startsWith("/api/v1/sync/changes")) return pending;
    throw timeout;
  });
  const app = await mountSync();
  try {
    await advance(1_000);
    expect(app.log).toHaveBeenCalledTimes(1);
    await advance(30_000 + 1_000);
    expect(app.log).toHaveBeenCalledTimes(2);
    await advance(59_999);
    expect(app.client.syncChanges).toHaveBeenCalledTimes(2);
    await advance(1 + 1_000);
    expect(app.client.syncChanges).toHaveBeenCalledTimes(3);
    await act(async () => {
      void app.sync.syncNow();
    });
    expect(request.mock.lastCall?.[0].path).toBe("/api/v1/protected-session");
    await advance(1_000);
    expect(app.log).toHaveBeenCalledTimes(4);
  } finally {
    await app.dispose();
  }
});

// REQ-211
it("keeps HTTP errors on the normal schedule and stops checks for invalid credentials", async () => {
  request
    .mockResolvedValueOnce({ ...response, status: 503, body: "upstream timed out" })
    .mockResolvedValue({ ...response, status: 401, body: "unauthorized" });
  const app = await mountSync();
  try {
    await advance(15_000);
    expect(request).toHaveBeenCalledTimes(2);
    expect(app.sync.remoteReauthRequired).toBe(true);
    await advance(60_000);
    expect(request).toHaveBeenCalledTimes(2);
  } finally {
    await app.dispose();
  }
});

// REQ-211
it("checks a new server immediately and cancels the old retry timer", async () => {
  request.mockRejectedValue(timeout);
  const app = await mountSync();
  try {
    await advance(1_000);
    expect(app.log).toHaveBeenCalledOnce();
    await advance(5_000);
    request.mockResolvedValue(response);
    await act(async () => {
      app.sync.setRemoteClient(new RemoteProxyClient("https://other.example.test", "en"));
    });
    expect(request).toHaveBeenCalledTimes(4);
    expect(app.sync.lastSyncError).toBeUndefined();
    await advance(25_000);
    expect(request).toHaveBeenCalledTimes(5);
  } finally {
    await app.dispose();
  }
});
