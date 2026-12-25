import { afterEach, expect, it, vi } from "vitest";
import { YgdriaClient } from "@ygdria/api-client";
import {
  ACCESS_SECRET_CONTEXT,
  AUTH_PROTOCOL_VERSION,
  KDF_VERSION,
  MASTER_PASSWORD_PBKDF2_ITERATIONS,
  SRP_USERNAME,
} from "@ygdria/contracts";
import * as server from "secure-remote-password/server.js";
import { deriveAccessSecret, generateSaltB64, srpRegister } from "@ygdria/client-core/protection/client-crypto";
import { loginToRemote, RemoteProxyClient } from "../platform/RemoteProxyClient";

const origin = "https://sync.example.test";
const password = "local test password";

async function loginFixture() {
  const accessSalt = generateSaltB64();
  const { srpSalt, verifier } = srpRegister(await deriveAccessSecret(password, accessSalt));
  const ephemeral = server.generateEphemeral(verifier);
  return {
    config: {
      initialized: true,
      protocolVersion: AUTH_PROTOCOL_VERSION,
      kdfVersion: KDF_VERSION,
      pbkdf2Iterations: MASTER_PASSWORD_PBKDF2_ITERATIONS,
      accessSecretContext: ACCESS_SECRET_CONTEXT,
      srpUsername: SRP_USERNAME,
      accessSalt,
      srpSalt,
    },
    challenge: { challengeId: "one", srpSalt, serverPublicEphemeral: ephemeral.public },
    accept: (publicKey: string, proof: string) =>
      server.deriveSession(ephemeral.secret, publicKey, srpSalt, SRP_USERNAME, verifier, proof),
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

// REQ-203
it("delivers the matching session key only as a local argument for desktop verification", async () => {
  const fixture = await loginFixture();
  const response = (body: unknown) => ({ status: 200, body, headers: {}, isBinary: false });
  const request = vi
    .fn()
    .mockResolvedValueOnce(response(fixture.config))
    .mockResolvedValueOnce(response(fixture.challenge))
    .mockResolvedValueOnce(response({ deviceId: "desktop" }));
  vi.stubGlobal("window", { ygdria: { remote: { request } } });
  const remote = new RemoteProxyClient(origin, "en");
  expect(await loginToRemote(remote, password, "desktop", "not initialized")).toBeUndefined();
  expect(request.mock.calls.map(([init]) => init.path)).toEqual([
    "/api/v1/auth/config",
    "/api/v1/auth/login/challenge",
    "/api/v1/auth/login/verify",
  ]);
  expect(request.mock.calls.every(([init]) => init.serverUrl === origin)).toBe(true);
  expect(request.mock.calls[0][1]).toBeUndefined();
  expect(request.mock.calls[1][1]).toBeUndefined();
  const [init, key] = request.mock.calls[2];
  const body = JSON.parse(init.body);
  expect(body.clientPublicEphemeral).toBe(
    JSON.parse(request.mock.calls[1][0].body).clientPublicEphemeral,
  );
  expect(body.challengeId).toBe("one");
  expect(fixture.accept(body.clientPublicEphemeral, body.clientSessionProof).key).toBe(key);
  expect(JSON.stringify(init)).not.toContain(key);
  expect(JSON.stringify(init)).not.toContain(password);
});

// REQ-113
it.each([true, false])(
  "verifies direct-client login before setting the token (valid proof: %s)",
  async (valid) => {
    const fixture = await loginFixture();
    const remote = new YgdriaClient(origin);
    vi.spyOn(remote, "authConfig").mockResolvedValue(fixture.config);
    vi.spyOn(remote, "srpLoginChallenge").mockResolvedValue(fixture.challenge);
    vi.spyOn(remote, "srpLoginVerify").mockImplementation(async (_, publicKey, proof) => ({
      deviceId: "client",
      deviceToken: "direct-token",
      reauthToken: "direct-reauth",
      serverSessionProof: valid ? fixture.accept(publicKey, proof).proof : "00".repeat(32),
    }));
    const set = vi.spyOn(remote, "setDeviceToken");
    const pending = loginToRemote(remote, password, "device", "not initialized");
    if (valid) {
      await expect(pending).resolves.toBe("direct-token");
      expect(set).toHaveBeenCalledExactlyOnceWith("direct-token");
    } else {
      await expect(pending).rejects.toThrow();
      expect(set).not.toHaveBeenCalled();
    }
  },
);
