// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { TreePanel } from "./TreePanel";
import * as treeView from "./NoteTree";
import type { TreePlacement, WorkspaceTab } from "../../types/workspace";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

const placements: TreePlacement[] = [
  {
    placementId: "root",
    noteId: "root-note",
    parentPlacementId: null,
    position: 0,
    title: "Root",
    type: "text",
    isProtected: false,
    isSystem: true,
    isTrash: false,
    isTrashed: false,
    isArchived: false,
    isCalendar: false,
  },
  {
    placementId: "folder-a",
    noteId: "folder-a-note",
    parentPlacementId: "root",
    position: 0,
    title: "Folder A",
    type: "text",
    isProtected: false,
    isSystem: false,
    isTrash: false,
    isTrashed: false,
    isArchived: false,
    isCalendar: false,
  },
  {
    placementId: "sub-a",
    noteId: "sub-a-note",
    parentPlacementId: "folder-a",
    position: 0,
    title: "Sub A",
    type: "text",
    isProtected: false,
    isSystem: false,
    isTrash: false,
    isTrashed: false,
    isArchived: false,
    isCalendar: false,
  },
  {
    placementId: "leaf-a",
    noteId: "leaf-a-note",
    parentPlacementId: "sub-a",
    position: 0,
    title: "Leaf A",
    type: "text",
    isProtected: false,
    isSystem: false,
    isTrash: false,
    isTrashed: false,
    isArchived: false,
    isCalendar: false,
  },
  {
    placementId: "folder-b",
    noteId: "folder-b-note",
    parentPlacementId: "root",
    position: 1,
    title: "Folder B",
    type: "text",
    isProtected: false,
    isSystem: false,
    isTrash: false,
    isTrashed: false,
    isArchived: false,
    isCalendar: false,
  },
];

describe("TreePanel auto-collapse", () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length) cleanups.pop()?.();
    vi.restoreAllMocks();
  });

  function setup() {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    cleanups.push(() => {
      act(() => root.unmount());
      host.remove();
    });

    const renderPanel = (tabs: WorkspaceTab[], selectedPlacementId?: string, tree = placements) =>
      act(() => {
        root.render(
          <TreePanel
            tree={tree}
            tabs={tabs}
            selected={selectedPlacementId ? `${selectedPlacementId}-note` : undefined}
            selectedPlacementId={selectedPlacementId}
            selectedPlacementIds={new Set()}
            locale="zh-CN"
            phone={false}
            collapsed={false}
            syncState="synced"
            syncing={false}
            creatingNote={false}
            protectedSession={{ configured: false, unlocked: false }}
            onProtectedSessionToggle={vi.fn()}
            decryptedTitles={new Map()}
            onSelectPlacement={vi.fn()}
            onCreateNote={vi.fn()}
            onMovePlacement={vi.fn().mockResolvedValue(undefined)}
            onContextMenu={vi.fn()}
            onOpenSearch={vi.fn()}
            onCloseSearch={vi.fn()}
            onOpenSettings={vi.fn()}
            onCloseSettings={vi.fn()}
            onOpenHistory={vi.fn()}
            onCloseHistory={vi.fn()}
            onOpenArchive={vi.fn()}
            onOpenAttachments={vi.fn()}
            onCloseAttachments={vi.fn()}
            onOpenGraph={vi.fn()}
            onCloseGraph={vi.fn()}
            onOpenTodayNote={vi.fn()}
            onSync={vi.fn()}
            onNavigateHome={vi.fn()}
            settingsOpen={false}
            onToggleCollapse={vi.fn()}
            onFocusPlacement={vi.fn()}
          />,
        );
      });

    return { host, renderPanel };
  }

  // REQ-054、REQ-116
  it("renders the tree once when a tab or tree refresh leaves the expanded paths unchanged", async () => {
    const tree = vi.spyOn(treeView, "NoteTree");
    const { host, renderPanel } = setup();
    const tab: WorkspaceTab = {
      id: "tab-a",
      kind: "note",
      noteId: "leaf-a-note",
      placementId: "leaf-a",
      isTrashed: false,
    };
    await renderPanel([tab], "leaf-a");
    expect(host.textContent).toContain("Leaf A");
    const expanded = tree.mock.calls.at(-1)![0].expanded;
    tree.mockClear();
    await renderPanel([tab], "leaf-a");
    expect(tree).toHaveBeenCalledTimes(1);
    expect(tree.mock.calls[0][0].expanded).toBe(expanded);
    tree.mockClear();
    await renderPanel([tab], "leaf-a", [...placements]);
    expect(tree).toHaveBeenCalledTimes(1);
    expect(tree.mock.calls[0][0].expanded).toBe(expanded);
    await renderPanel([], "folder-b", placements.filter((item) => item.placementId !== "sub-a"));
    expect(tree.mock.calls.at(-1)![0].expanded.has("sub-a")).toBe(false);
  });

  // REQ-116
  it("cancels pending auto-collapse when toggling a descendant inside the branch", async () => {
    const { host, renderPanel } = setup();
    const tabA: WorkspaceTab = { id: "tab-a", kind: "note", noteId: "leaf-a-note", placementId: "leaf-a", isTrashed: false };
    const tabB: WorkspaceTab = { id: "tab-b", kind: "note", noteId: "folder-b-note", placementId: "folder-b", isTrashed: false };

    await renderPanel([tabA, tabB], "folder-b");
    expect(host.textContent).toContain("Leaf A");

    // Closing tabA marks folder-a and sub-a as collapse candidates.
    await renderPanel([tabB], "folder-b");

    // Toggling sub-a inside folder-a counts as visiting that branch and cancels
    // pending collapse for both sub-a and folder-a, even after many clicks elsewhere.
    const subAItem = Array.from(host.querySelectorAll<HTMLElement>(".tree-item")).find((item) =>
      item.textContent?.includes("Sub A"),
    )!;
    const subAToggle = subAItem.querySelector<HTMLButtonElement>("button.tree-toggle")!;
    await act(async () => {
      subAToggle.click();
      subAToggle.click();
    });

    const folderBRow = host.querySelector<HTMLButtonElement>('button.tree-select-hit[aria-label="Folder B"]')!;
    for (let i = 0; i < 15; i++) {
      await act(async () => {
        folderBRow.click();
      });
    }

    expect(host.textContent).toContain("Leaf A");
  });

  // REQ-116
  it("reclaims stale auto-expanded branches after threshold operations elsewhere", async () => {
    const { host, renderPanel } = setup();
    const tabA: WorkspaceTab = { id: "tab-a", kind: "note", noteId: "leaf-a-note", placementId: "leaf-a", isTrashed: false };
    const tabB: WorkspaceTab = { id: "tab-b", kind: "note", noteId: "folder-b-note", placementId: "folder-b", isTrashed: false };

    await renderPanel([tabA, tabB], "folder-b");
    expect(host.textContent).toContain("Leaf A");

    await renderPanel([tabB], "folder-b");

    const folderBRow = host.querySelector<HTMLButtonElement>('button.tree-select-hit[aria-label="Folder B"]')!;
    for (let i = 0; i < 12; i++) {
      await act(async () => {
        folderBRow.click();
      });
    }

    expect(host.textContent).not.toContain("Leaf A");
  });
});
