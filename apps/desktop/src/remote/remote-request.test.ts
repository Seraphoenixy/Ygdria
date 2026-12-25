import { describe, expect, it, vi } from "vitest";
import { createServer } from "node:http";
import { readRemoteResponse, readRemoteResponseForIpc } from "./remote-request.js";

// REQ-211
it("preserves the preload request contract for transport failures and HTTP responses", async () => {
  const exposeInMainWorld = vi.fn();
  const invoke = vi.fn();
  vi.doMock("electron", () => ({
    contextBridge: { exposeInMainWorld },
    ipcRenderer: { invoke },
  }));
  try {
    await import("../preload/preload.js");
    const { remote } = exposeInMainWorld.mock.calls[0][1];
    const init = {
      serverUrl: "https://sync.example.test",
      method: "GET",
      path: "/api/v1/sync/changes",
    };
    const message = "Remote request failed (UND_ERR_CONNECT_TIMEOUT)";
    invoke.mockResolvedValueOnce({ transportError: message });
    await expect(remote.request(init)).rejects.toThrow(message);
    expect(invoke).toHaveBeenCalledWith("ygdria:remote:request", init, undefined);
    const response = { status: 401, body: {}, headers: {}, isBinary: false };
    invoke.mockResolvedValueOnce(response);
    await expect(remote.request(init)).resolves.toEqual(response);
    const login = { ...init, method: "POST", path: "/api/v1/auth/login/verify" };
    invoke.mockResolvedValueOnce({
      status: 200,
      body: { deviceId: "device" },
      headers: {},
      isBinary: false,
    });
    await remote.request(login, "one-time-session-key");
    expect(invoke).toHaveBeenLastCalledWith("ygdria:remote:request", login, "one-time-session-key");
  } finally {
    vi.doUnmock("electron");
  }
});

// REQ-211
it("returns only the transport code over IPC without logging or rejecting the invocation", async () => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const log = vi.spyOn(console, "error").mockImplementation(() => {});
  vi.spyOn(globalThis, "fetch").mockRejectedValue(
    new Error("private endpoint", { cause: { code: "UND_ERR_CONNECT_TIMEOUT" } }),
  );
  try {
    await expect(readRemoteResponseForIpc("https://sync.example.test", {}, 100)).resolves.toEqual({
      transportError: "Remote request failed (UND_ERR_CONNECT_TIMEOUT)",
    });
    expect(warn).not.toHaveBeenCalled();
    expect(log).not.toHaveBeenCalled();
  } finally {
    vi.restoreAllMocks();
  }
});

describe("remote response deadline", () => {
  for (const contentType of ["application/json", "application/octet-stream"]) {
    // REQ-211
    it(`times out a stalled ${contentType} body after headers arrive`, async () => {
      const server = createServer((_, res) => {
        res.writeHead(200, { "Content-Type": contentType });
        res.flushHeaders();
        const timer = setTimeout(() => res.end("{}"), 300);
        res.on("close", () => clearTimeout(timer));
      });
      await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
      const address = server.address() as { port: number };
      try {
        await expect(
          readRemoteResponse(`http://127.0.0.1:${address.port}`, {}, 100),
        ).rejects.toThrow();
      } finally {
        server.closeAllConnections();
        await new Promise<void>((resolve) => server.close(() => resolve()));
      }
    });
  }
});
