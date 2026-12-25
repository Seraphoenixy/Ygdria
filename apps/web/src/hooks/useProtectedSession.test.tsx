// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { YgdriaClient } from "@ygdria/api-client";
import type { TreePlacement } from "../types/workspace";
import { useProtectedSession } from "./useProtectedSession";

// REQ-132
it("子树保护遍历各位置，按笔记去重并合并读取和写入失败计数", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(document.createElement("div"));
  const treeData = [
    ["base", "base", null],
    ["bad", "bad", "base"],
    ["clone", "bad", "base"],
    ["another", "write-failed", "clone"],
    ["next", "next", "base"],
    ["done", "done", "base"],
  ].map(([placementId, noteId, parentPlacementId]) => ({
    placementId,
    noteId,
    parentPlacementId,
  })) as TreePlacement[];
  const getNote = vi.fn(async (id: string) => {
    if (id === "bad") throw new Error("read failed");
    return { id, title: id, version: 6, isProtected: id === "done", customProperties: { owner: "test" } };
  });
  const setProtected = vi.fn(async (id: string) => {
    if (id === "write-failed") throw new Error("write failed");
    return { id };
  });
  const showToast = vi.fn();
  let hook!: ReturnType<typeof useProtectedSession>;
  function Test() {
    hook = useProtectedSession({
      client: { getNote, setProtected } as unknown as YgdriaClient,
      deviceAccess: "checking",
      requiresDeviceAuth: false,
      setDeviceAccess: vi.fn(),
      refreshTree: vi.fn(),
      publishExternalNoteUpdate: vi.fn(),
      locale: "en",
      treeData,
      showToast,
    });
    return null;
  }
  try {
    await act(async () => root.render(<Test />));
    const encrypt = vi.spyOn(hook.session, "encrypt").mockResolvedValue("cipher");
    await act(async () =>
      hook.setProtectedSession({ unlocked: true, configured: true, timeoutMs: 60000 }),
    );
    await act(async () => hook.protectSubtree("base", true));
    expect(getNote).toHaveBeenCalledTimes(5);
    expect(hook.session.timeoutMs).toBe(60000);
    expect(setProtected).toHaveBeenCalledTimes(3);
    expect(setProtected).toHaveBeenCalledWith("base", expect.objectContaining({expectedVersion:6}));
    expect(encrypt.mock.calls[0][0]).toMatchObject({
      propertiesJson: expect.stringContaining("owner"),
    });
    expect(showToast).toHaveBeenCalledExactlyOnceWith("Protected 2 notes. Failed to protect 2.");
  } finally {
    await act(async () => root.unmount());
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

// REQ-034、REQ-054、REQ-184、REQ-194
it("锁定不读取密文，解锁按笔记版本复用标题，克隆只解密一次", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(document.createElement("div"));
  let hook!: ReturnType<typeof useProtectedSession>;
  let version = 1;
  const getNote = vi.fn(async () => ({ version, contentCiphertext: "cipher" + version }));
  const client = {
    getNote,
    protectedSession: async () => ({ configured: true, timeoutMs: 60000 }),
  } as unknown as YgdriaClient;
  function Probe({ treeData }: { treeData: TreePlacement[] }) {
    hook = useProtectedSession({
      client,
      treeData,
      deviceAccess: "ready",
      requiresDeviceAuth: false,
      setDeviceAccess: vi.fn(),
      refreshTree: vi.fn(),
      publishExternalNoteUpdate: vi.fn(),
      locale: "en",
      showToast: vi.fn(),
    });
    return null;
  }
  const render = () =>
    act(async () =>
      root.render(
        <Probe
          treeData={
            ["p", "clone"].map((placementId) => ({
              placementId,
              noteId: "n",
              isProtected: true,
              protectedVersion: version,
            })) as TreePlacement[]
          }
        />,
      ),
    );
  try {
    await render();
    expect(getNote).not.toHaveBeenCalled();
    vi.spyOn(hook.session, "isUnlocked", "get").mockReturnValue(true);
    const decrypt = vi
      .spyOn(hook.session, "decrypt")
      .mockImplementation(async () => ({ title: "T" + version }));
    await act(async () =>
      hook.setProtectedSession({ unlocked: true, configured: true, timeoutMs: 60000 }),
    );
    await render();
    expect(getNote).toHaveBeenCalledTimes(1);
    expect(decrypt).toHaveBeenCalledTimes(1);
    expect(hook.decryptedTitles.get("n")).toBe("T1");
    version++;
    await render();
    expect(getNote).toHaveBeenCalledTimes(2);
    expect(hook.decryptedTitles.get("n")).toBe("T2");
    await act(async () => hook.session.lock());
    expect(hook.decryptedTitles.size).toBe(0);
  } finally {
    await act(async () => root.unmount());
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
