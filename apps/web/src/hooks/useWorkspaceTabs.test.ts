import { describe, expect, it } from "vitest";
import { resolveTabEditing, updateNoteTabPlacement } from "./useWorkspaceTabs";
import type { WorkspaceTab } from "../types/workspace";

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

  it("updates an existing note tab when another clone is opened", () => {
    expect(updateNoteTabPlacement(tab, "clone-b")).toEqual({ ...tab, placementId: "clone-b" });
  });

  it("preserves the known placement when the caller has no placement context", () => {
    expect(updateNoteTabPlacement(tab)).toBe(tab);
  });

  it("does not change non-note tabs", () => {
    const settings: WorkspaceTab = { id: "settings", kind: "settings" };
    expect(updateNoteTabPlacement(settings, "ignored")).toBe(settings);
  });
});
