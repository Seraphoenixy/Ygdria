// @vitest-environment jsdom
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { NoteTree } from "./NoteTree";
import type { TreePlacement } from "../../types/workspace";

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
    placementId: "folder",
    noteId: "folder-note",
    parentPlacementId: "root",
    position: 0,
    title: "Folder",
    type: "text",
    // The tree endpoint returns SQLite's numeric flag for unprotected notes.
    isProtected: 0 as unknown as boolean,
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
  {
    placementId: "calendar",
    noteId: "calendar-note",
    parentPlacementId: "root",
    position: -2,
    title: "Calendar",
    isCalendar: true,
  },
  {
    placementId: "second",
    noteId: "second-note",
    parentPlacementId: "root",
    position: 1,
    title: "Second",
  },
  {
    placementId: "third",
    noteId: "third-note",
    parentPlacementId: "root",
    position: 2,
    title: "Third",
  },
];

describe("NoteTree", () => {
  const cleanups: Array<() => void> = [];

  afterEach(() => {
    while (cleanups.length) cleanups.pop()?.();
  });

  function setup(selectedPlacementIds = new Set<string>()) {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const root = createRoot(host);
    cleanups.push(() => {
      act(() => root.unmount());
      host.remove();
    });

    const onMove = vi.fn();
    const renderTree = (expanded: Set<string>, selectedPlacementId?: string) =>
      act(() => {
        root.render(
          <NoteTree
            placements={placements}
            expanded={expanded}
            search=""
            selectedNoteId={selectedPlacementId === "child" ? "child-note" : undefined}
            selectedPlacementId={selectedPlacementId}
            selectedPlacementIds={selectedPlacementIds}
            locale="zh-CN"
            matchesSearch={() => true}
            decryptedTitles={new Map()}
            onSelect={vi.fn()}
            onToggle={vi.fn()}
            onCreateChild={vi.fn()}
            onContextMenu={vi.fn()}
            onMove={onMove}
            creatingNote={false}
          />,
        );
      });

    const row = (title: string) =>
      host.querySelector<HTMLElement>(`[aria-label="${title}"]`)!.closest<HTMLElement>(".tree-item")!;
    const drag = async (from: string, to: string, clientY: number) => {
      const target = row(to);
      vi.spyOn(target, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 200, 32));
      const dataTransfer = { setData: vi.fn() };
      const dispatch = (item: HTMLElement, type: string) => {
        const event = new MouseEvent(type, { bubbles: true, cancelable: true, clientY });
        Object.assign(event, { dataTransfer });
        act(() => {
          item.dispatchEvent(event);
        });
        return event.defaultPrevented;
      };
      dispatch(row(from), "dragstart");
      const accepted = dispatch(target, "dragover");
      dispatch(target, "drop");
      return accepted;
    };
    return { renderTree, row, drag, onMove };
  }

  // REQ-116
  it("renders only the title when the protection flag is zero", async () => {
    const { renderTree, row } = setup();
    await renderTree(new Set(["root"]));
    expect(row("Folder").textContent).toBe("Folder");
  });

  // REQ-006、REQ-117
  it.each([
    ["Second", "Folder", 2, "root", 0],
    ["Third", "Calendar", 30, "root", 0],
    ["Folder", "Second", 30, "root", 1],
    ["Child", "Second", 2, "root", 1],
    ["Second", "Folder", 16, "folder", 1],
    ["Second", "Calendar", 16, "calendar", 0],
  ] as const)("moves %s relative to %s at y=%i", async (from, to, y, parent, position) => {
    const { renderTree, drag, onMove } = setup();
    await renderTree(new Set(["root", "folder"]));
    expect(await drag(from, to, y)).toBe(true);
    expect(onMove).toHaveBeenCalledExactlyOnceWith([from.toLowerCase()], parent, position);
  });

  // REQ-006
  it("excludes the fixed calendar from a multi-selection and the insertion index", async () => {
    const { renderTree, row, drag, onMove } = setup(new Set(["calendar", "folder", "second"]));
    await renderTree(new Set(["root"]));
    expect(row("Calendar").draggable).toBe(false);
    expect(await drag("Second", "Third", 30)).toBe(true);
    expect(onMove).toHaveBeenCalledExactlyOnceWith(["folder", "second"], "root", 1);
  });

  // REQ-006
  it.each([
    ["Second", "Calendar", 2],
    ["Second", "Second", 30],
    ["Folder", "Child", 16],
  ] as const)("rejects a drop from %s onto %s at y=%i", async (from, to, y) => {
    const { renderTree, drag, onMove } = setup();
    await renderTree(new Set(["root", "folder"]));
    expect(await drag(from, to, y)).toBe(false);
    expect(onMove).not.toHaveBeenCalled();
  });

  // REQ-116
  it("scrolls the active note item into view once its ancestor path expands", async () => {
    const { renderTree } = setup();
    const scrollIntoView = vi.fn();
    const original = Element.prototype.scrollIntoView;
    Element.prototype.scrollIntoView = scrollIntoView;
    cleanups.push(() => {
      Element.prototype.scrollIntoView = original;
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

// REQ-116、REQ-117
it("5000 个目录项只挂载视口行，远端选中项可定位，收起暂停渲染", () => {
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const rows = Array.from({ length: 5000 }, (_, i) => ({
    ...placements[1],
    parentPlacementId: null,
    placementId: String(i),
    noteId: String(i),
    position: i,
  }));
  const render = (paused = false) =>
    act(() =>
      root.render(
        <NoteTree
          paused={paused}
          placements={rows}
          expanded={new Set()}
          search=""
          selectedPlacementId="4999"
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
      ),
    );
  const top = vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (
    this: HTMLElement,
  ) {
    return new DOMRect(0, this === host ? 0 : -host.scrollTop, 240, 600);
  });
  try {
    render();
    expect(host.querySelectorAll(".tree-item").length).toBeLessThan(100);
    expect(host.querySelector(".tree-item.active")).not.toBeNull();
    render(true);
    expect(host.querySelectorAll(".tree-item")).toHaveLength(0);
    render();
    expect(host.querySelector(".tree-item.active")).not.toBeNull();
  } finally {
    top.mockRestore();
    act(() => root.unmount());
    host.remove();
  }
});
