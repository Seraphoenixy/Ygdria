import { expect, it, vi } from "vitest";
import {
  clearRemoteCredential,
  hasFreshStartupAuth,
  loadRemoteCredential,
  saveRemoteCredential,
} from "./credentialStorage";

vi.mock("@capacitor/core", () => ({ Capacitor: { isNativePlatform: () => true } }));
vi.mock("@capacitor/preferences", () => ({ Preferences: { get: async () => ({ value: null }) } }));
vi.mock("capacitor-secure-storage-plugin", () => {
  const store = new Map<string, string>();
  return {
    SecureStoragePlugin: {
      set: async ({ key, value }: { key: string; value: string }) => store.set(key, value),
      get: async ({ key }: { key: string }) => ({ value: store.get(key) }),
      remove: async ({ key }: { key: string }) => store.delete(key),
    },
  };
});

// REQ-064
it("移动凭据经安全存储读回，超时后重新校验，清除后不再恢复", async () => {
  const credential = {
    serverUrl: "https://site.invalid",
    deviceToken: "fixture",
    lastVerifiedAt: 1,
  };
  await saveRemoteCredential(credential);
  const restored = await loadRemoteCredential();
  expect(restored).toEqual(credential);
  expect(hasFreshStartupAuth(restored, 1 + 600_000)).toBe(true);
  expect(hasFreshStartupAuth(restored, 2 + 600_000)).toBe(false);
  await clearRemoteCredential();
  expect(await loadRemoteCredential()).toBeNull();
});
