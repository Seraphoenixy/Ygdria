import { afterEach, describe, expect, it, vi } from "vitest";
import * as client from "secure-remote-password/client.js";
import * as server from "secure-remote-password/server.js";
import { RemoteProxy, type RemoteRequest } from "./remote-proxy.js";

const existing = { serverUrl: "https://original.example.test", deviceToken: "old-token" };
const site = "https://new.example.test:8443";
const hash = "sha256%3A" + "a".repeat(64);
const loginPath = "/api/v1/auth/login/verify";
const initialize = "/api/v1/devices/initialize";
const issued = { deviceId: "desktop", deviceToken: "new-token" };
const fetchMock = vi.fn<typeof fetch>();
const persist = vi.fn();

function proxy() {
  vi.stubGlobal("fetch", fetchMock);
  return new RemoteProxy({ ...existing }, persist);
}

function request(path: string, method = "GET", serverUrl = existing.serverUrl): RemoteRequest {
  return { path: "/api/v1/" + path, method, serverUrl };
}

function handshake() {
  const salt = client.generateSalt();
  const privateKey = client.derivePrivateKey(salt, "ygdria", "local-test-secret");
  const verifier = client.deriveVerifier(privateKey);
  const ephemeral = client.generateEphemeral();
  const remote = server.generateEphemeral(verifier);
  const session = client.deriveSession(ephemeral.secret, remote.public, salt, "ygdria", privateKey);
  const result = server.deriveSession(
    remote.secret,
    ephemeral.public,
    salt,
    "ygdria",
    verifier,
    session.proof,
  );
  return {
    init: {
      path: loginPath,
      method: "POST",
      serverUrl: site,
      body: JSON.stringify({
        challengeId: "once",
        clientPublicEphemeral: ephemeral.public,
        clientSessionProof: session.proof,
        label: "desktop",
      }),
      headers: { "Content-Type": "application/json" },
    },
    sessionKey: session.key,
    response: { ...issued, serverSessionProof: result.proof, reauthToken: "reauth" },
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  fetchMock.mockReset();
  persist.mockReset();
});

describe("desktop remote endpoints", () => {
  // REQ-063
  it.each([
    ["GET", "health"],
    ["GET", "auth/config"],
    ["POST", "auth/login/challenge"],
    ["GET", "protected-session"],
    ["POST", "protected-session/setup"],
    ["GET", "notes/note-1"],
    ["GET", "sync/changes?cursor=0&limit=500"],
    ["GET", "sync/snapshot?session=abc"],
    ["POST", "sync/push"],
    ["POST", "sync/advance"],
    ["GET", "sync/cursor?peerId=abc"],
    ["GET", "sync/notes/note-1/content?hash=abc"],
    ["POST", "sync/notes/content/batch"],
    ["GET", "attachments/by-hash/" + hash + "/exists?ids=a%2Cb"],
    ["GET", "attachments/by-hash/" + hash],
    ["POST", "attachments/by-hash/" + hash + "?noteId=a&filename=b%20c"],
  ])("accepts %s %s", async (method, path) => {
    const remote = proxy();
    fetchMock.mockResolvedValueOnce(Response.json({ ok: true }));
    await remote.request(request(path, method));
    const [url, init] = fetchMock.mock.calls[0];
    expect(url).toBe(existing.serverUrl + "/api/v1/" + path);
    expect(init?.redirect).toBe("error");
    const token = new Headers(init?.headers).get("authorization");
    expect(token).toBe(path === "health" || path.startsWith("auth/") ? null : "Bearer old-token");
  });

  // REQ-063、REQ-200
  it.each([
    ["POST", "health"],
    ["GET", "healthcheck"],
    ["GET", "auth/config/extra"],
    ["POST", "auth/login/verify/"],
    ["POST", "devices/initializeMore"],
    ["GET", "protected-session/setup"],
    ["GET", "notes/"],
    ["GET", "notes/n/revisions"],
    ["GET", "notes/n%2Fother"],
    ["GET", "notes/.."],
    ["GET", "notes/%2e%2e/health"],
    ["GET", "sync/changes#fragment"],
    ["GET", "sync/notes/id/content/blob"],
    ["GET", "sync/notes/id"],
    ["GET", "sync/notes/content/batch"],
    ["POST", "sync/push/extra"],
    ["POST", "sync/reconcile"],
    ["POST", "sync/rebuild"],
    ["POST", "attachments/by-hash/" + hash + "/exists"],
    ["GET", "attachments/by-hash/not-a-hash"],
    ["GET", "attachments/by-hash/" + hash + "/extra"],
  ])("rejects %s %s before sending a request", async (method, path) => {
    await expect(proxy().request(request(path, method))).rejects.toThrow("not allowed");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  // REQ-063、REQ-201、REQ-202
  it("isolates candidate and active origins and owns the authorization header", async () => {
    const remote = proxy();
    expect(() => remote.configure("http://site.test")).toThrow();
    expect(() => remote.configure("https://user:secret@site.test")).toThrow();
    await expect(remote.request(request("health", "GET", site))).rejects.toThrow();
    remote.configure(site);
    await expect(remote.request(request("sync/changes", "GET", site))).rejects.toThrow();
    await expect(
      remote.request({ ...request("sync/changes"), headers: { authorization: "wrong" } }),
    ).rejects.toThrow();
    expect(fetchMock).not.toHaveBeenCalled();
    fetchMock.mockResolvedValueOnce(Response.json({})).mockResolvedValueOnce(Response.json({}));
    await remote.request(request("auth/config", "GET", site));
    await remote.request(request("sync/changes"));
    expect(new Headers(fetchMock.mock.calls[0][1]?.headers).has("authorization")).toBe(false);
    expect(new Headers(fetchMock.mock.calls[1][1]?.headers).get("authorization")).toBe(
      "Bearer old-token",
    );
  });
});

describe("remote credential activation", () => {
  // REQ-201
  it("persists only a mutually authenticated login and never sends the session key", async () => {
    const remote = proxy();
    remote.configure(site);
    const { init, sessionKey, response } = handshake();
    fetchMock.mockResolvedValueOnce(Response.json(response));
    const result = await remote.request(init, sessionKey);
    expect(fetchMock.mock.calls[0][1]?.body).toBe(init.body);
    expect(JSON.stringify(fetchMock.mock.calls)).not.toContain(sessionKey);
    expect(JSON.stringify(result)).not.toContain(issued.deviceToken);
    expect(persist).toHaveBeenCalledExactlyOnceWith({
      serverUrl: site,
      deviceToken: issued.deviceToken,
    });
    expect(remote.status()).toEqual({ configured: true, authenticated: true, serverUrl: site });
    fetchMock.mockResolvedValueOnce(Response.json({}));
    await remote.request(request("sync/changes", "GET", site));
    expect(new Headers(fetchMock.mock.calls[1][1]?.headers).get("authorization")).toBe(
      "Bearer new-token",
    );
  });

  // REQ-201、REQ-204
  it("retains the old credential on invalid or missing proof, including same-site reauthentication", async () => {
    const remote = proxy();
    const { init, sessionKey } = handshake();
    remote.configure(site);
    await expect(remote.request(init)).rejects.toThrow("Missing login session");
    expect(fetchMock).not.toHaveBeenCalled();
    for (const serverUrl of [site, existing.serverUrl]) {
      for (const proof of [undefined, "00".repeat(32)]) {
        fetchMock.mockResolvedValueOnce(Response.json({ ...issued, serverSessionProof: proof }));
        await expect(remote.request({ ...init, serverUrl }, sessionKey)).rejects.toThrow();
      }
    }
    expect(persist).not.toHaveBeenCalled();
    expect(remote.status().serverUrl).toBe(existing.serverUrl);
    fetchMock.mockResolvedValueOnce(Response.json({}));
    await remote.request(request("sync/changes"));
    expect(new Headers(fetchMock.mock.calls.at(-1)?.[1]?.headers).get("authorization")).toBe(
      "Bearer old-token",
    );
  });

  // REQ-201
  it("refuses malformed successes and removes credentials from errors", async () => {
    const remote = proxy();
    remote.configure(site);
    const { init, sessionKey, response } = handshake();
    for (const invalid of [
      Response.json({ ...response, deviceToken: "" }),
      new Response("unexpected"),
      new Response("invalid", { headers: { "Content-Type": "application/json" } }),
    ]) {
      fetchMock.mockResolvedValueOnce(invalid);
      await expect(remote.request(init, sessionKey)).rejects.toThrow();
    }
    fetchMock.mockResolvedValueOnce(
      Response.json({ ...response, error: { message: "denied" } }, { status: 401 }),
    );
    const error = await remote.request(init, sessionKey);
    expect(error).toMatchObject({ status: 401, body: { error: { message: "denied" } } });
    expect(JSON.stringify(error)).not.toContain(issued.deviceToken);
    expect(persist).not.toHaveBeenCalled();
  });

  // REQ-203
  it("keeps initialization separate from SRP login and allows memory-only storage", async () => {
    const remote = proxy();
    remote.configure(site);
    persist.mockImplementationOnce(() => {
      throw new Error("storage unavailable");
    });
    fetchMock.mockResolvedValueOnce(Response.json(issued));
    const result = await remote.request({ method: "POST", path: initialize, serverUrl: site });
    expect(result).toMatchObject({ status: 200, body: { deviceId: issued.deviceId } });
    expect(JSON.stringify(result)).not.toContain(issued.deviceToken);
    expect(remote.status().authenticated).toBe(true);
    expect(remote.status().serverUrl).toBe(site);
  });

  // REQ-201
  it.each(["disconnect", "configure", "new login"])(
    "ignores late verified credentials after %s",
    async (action) => {
      const remote = proxy();
      remote.configure(site);
      const { init, sessionKey, response } = handshake();
      let finish!: (r: Response) => void;
      fetchMock.mockReturnValueOnce(
        new Promise((resolve) => {
          finish = resolve;
        }),
      );
      const pending = remote.request(init, sessionKey);
      if (action === "disconnect") remote.disconnect();
      else if (action === "configure") remote.configure("https://another.example.test");
      else {
        fetchMock.mockResolvedValueOnce(Response.json({ ...response, deviceToken: "latest" }));
        await remote.request(init, sessionKey);
      }
      finish(Response.json(response));
      await expect(pending).rejects.toThrow("superseded");
      expect(persist).toHaveBeenCalledTimes(action === "new login" ? 1 : 0);
      expect(remote.status().serverUrl).toBe(
        action === "disconnect" ? null : action === "configure" ? existing.serverUrl : site,
      );
    },
  );
});
