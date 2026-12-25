// @vitest-environment happy-dom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import type { YgdriaClient } from "@ygdria/api-client";
import type { TreePlacement } from "../types/workspace";
import { useProtectedSession } from "./useProtectedSession";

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
