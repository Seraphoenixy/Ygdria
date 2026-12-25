// @vitest-environment happy-dom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vitest";
import { resolveTabEditing, updateNoteTabPlacement, useWorkspaceTabs } from "./useWorkspaceTabs";
import type { WorkspaceTab } from "../types/workspace";

// REQ-117、REQ-122
it("replaces unpinned notes, preserves pinned tabs and activates an existing clone", () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const root = createRoot(document.createElement("div"));
  let workspace!: ReturnType<typeof useWorkspaceTabs>;
  const onActivate = vi.fn();
  function Workspace() {
    workspace = useWorkspaceTabs({ onActivate });
    return null;
  }
  const ids = () => workspace.tabs.map((item) => item.id);
  try {
    act(() => root.render(createElement(Workspace)));
    act(() => workspace.openNote("a"));
    act(() => workspace.openNote("b"));
    expect(ids()).toEqual(["note:b:active"]);
    act(() => workspace.togglePin("note:b:active"));
    act(() => workspace.openNote("c"));
    expect(ids()).toEqual(["note:b:active", "note:c:active"]);
    act(() => workspace.openNote("d", false, false, true));
    act(() => workspace.openNote("c", false, false, true, "clone"));
    expect(ids()).toEqual(["note:b:active", "note:c:active", "note:d:active"]);
    expect(workspace.activeTab).toMatchObject({ noteId: "c", placementId: "clone" });
  } finally {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  }
});

// REQ-022、REQ-187
it("honors quick edit on a read-only tab and restores ordinary tab switches", () => {
  expect(resolveTabEditing(true, false, true)).toBe(true);
  expect(resolveTabEditing(true, true, false)).toBe(true);
  expect(resolveTabEditing(true, false)).toBe(false);
  expect(resolveTabEditing(false, true, true)).toBe(false);
});

describe("updateNoteTabPlacement", () => {
  const tab: WorkspaceTab = {
    id: "note:shared:active",
    kind: "note",
    noteId: "shared",
    isTrashed: false,
    placementId: "clone-a",
  };

  // REQ-005、REQ-122
  it("updates an existing note tab when another clone is opened", () => {
    expect(updateNoteTabPlacement(tab, "clone-b")).toEqual({ ...tab, placementId: "clone-b" });
  });

  // REQ-122
  it("preserves the known placement when the caller has no placement context", () => {
    expect(updateNoteTabPlacement(tab)).toBe(tab);
  });

  // REQ-122
  it("does not change non-note tabs", () => {
    const settings: WorkspaceTab = { id: "settings", kind: "settings" };
    expect(updateNoteTabPlacement(settings, "ignored")).toBe(settings);
  });
});
