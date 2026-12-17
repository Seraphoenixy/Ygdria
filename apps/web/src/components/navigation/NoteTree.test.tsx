// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NoteTree } from "./NoteTree";
import type { TreePlacement } from "../../types/workspace";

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
    placementId: "folder",
    noteId: "folder-note",
    parentPlacementId: "root",
    position: 0,
    title: "Folder",
    type: "text",
    isProtected: false,
    isSystem: false,
    isTrash: false,
    isTrashed: false,
    isArchived: false,
    isCalendar: false,
  },
  {
    placementId: "child",
    noteId: "child-note",
    parentPlacementId: "folder",
    position: 0,
    title: "Child",
    type: "text",
    isProtected: false,
    isSystem: false,
    isTrash: false,
    isTrashed: false,
    isArchived: false,
    isCalendar: false,
  },
];

describe("NoteTree", () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length) cleanups.pop()?.();
  });

  it("scrolls the active note item into view once its ancestor path expands", async () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    cleanups.push(() => {
      act(() => root.unmount());
      host.remove();
    });

    const scrollIntoView = vi.fn();
    const original = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = scrollIntoView;
    cleanups.push(() => {
      Element.prototype.scrollIntoView = original;
    });

    const renderTree = (expanded: Set<string>, selectedPlacementId?: string) =>
      act(() => {
        root.render(
          <NoteTree
            placements={placements}
            expanded={expanded}
            search=""
            selectedNoteId={selectedPlacementId === "child" ? "child-note" : undefined}
            selectedPlacementId={selectedPlacementId}
            selectedPlacementIds={new Set()}
            locale="zh-CN"
            matchesSearch={() => true}
            decryptedTitles={new Map()}
            onSelect={vi.fn()}
            onToggle={vi.fn()}
            onCreateChild={vi.fn()}
            onContextMenu={vi.fn()}
            onMove={vi.fn()}
            creatingNote={false}
          />,
        );
      });

    await renderTree(new Set(["root"]), "child");
    expect(scrollIntoView).not.toHaveBeenCalled();

    await renderTree(new Set(["root", "folder"]), "child");
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
    expect(scrollIntoView).toHaveBeenCalledWith({ block: "nearest", inline: "nearest" });

    // Expanding/collapsing another folder without changing selection must not re-scroll.
    await renderTree(new Set(["root", "folder", "other"]), "child");
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
  });
});
