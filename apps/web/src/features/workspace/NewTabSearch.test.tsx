// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { NewTabSearch } from "./NewTabSearch";

// REQ-122
it("filters nested branches and opens the selected clone at its own placement", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const cache = new QueryClient();
  const openNote = vi.fn();
  const node = (
    placementId: string,
    parentPlacementId: string | null,
    position: number,
    title: string,
    noteId = placementId,
  ) => ({ placementId, parentPlacementId, position, title, noteId });
  const tree = [
    node("b", "root", 2, "Beta"),
    node("a", "root", 1, "Alpha"),
    node("root", null, 0, "Library"),
    node("b1", "b", 0, "Target", "shared"),
    node("a1", "a", 0, "Target", "shared"),
    node("skip", "a", 1, "Other"),
  ];
  try {
    await act(async () =>
      root.render(
        <QueryClientProvider client={cache}>
          <NewTabSearch
            locale="en"
            treeData={tree}
            decryptedTitles={new Map()}
            openNote={openNote}
            creatingNote={false}
            createNewNote={async () => {}}
          />
        </QueryClientProvider>,
      ),
    );
    const input = host.querySelector("input")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        input,
        "target",
      );
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    const rows = [...host.querySelectorAll<HTMLElement>('[role="option"]')];
    expect(rows.map((row) => row.querySelector(".nts-title")?.textContent)).toEqual([
      "Library",
      "Alpha",
      "Target",
      "Beta",
      "Target",
    ]);
    expect(rows[4].title).toBe("Library / Beta");
    await act(async () => rows[4].click());
    expect(openNote).toHaveBeenCalledWith("shared", false, false, false, "b1");
    await act(async () =>
      root.render(
        <QueryClientProvider client={cache}>
          <NewTabSearch
            locale="en"
            treeData={tree}
            focusedPlacementId="a"
            decryptedTitles={new Map()}
            openNote={openNote}
            creatingNote={false}
            createNewNote={async () => {}}
          />
        </QueryClientProvider>,
      ),
    );
    const focused = [...host.querySelectorAll<HTMLElement>('[role="option"]')];
    expect(focused.map((row) => row.querySelector(".nts-title")?.textContent)).toEqual([
      "Alpha",
      "Target",
    ]);
    await act(async () => focused[1].click());
    expect(openNote).toHaveBeenLastCalledWith("shared", false, false, false, "a1");
  } finally {
    await act(async () => root.unmount());
    host.remove();
    cache.clear();
    vi.unstubAllGlobals();
  }
});

// REQ-122
it("5000 个候选位置仅挂载窗口行，筛选后仍按真实位置打开", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const rootHost = document.body.appendChild(document.createElement("div"));
  const root = createRoot(rootHost);
  const cache = new QueryClient();
  const open = vi.fn();
  const rows = Array.from({ length: 5000 }, (_, i) => ({
    placementId: "p" + i,
    parentPlacementId: null,
    noteId: "n" + i,
    position: i,
    title: "candidate " + i,
  }));
  try {
    await act(async () =>
      root.render(
        <QueryClientProvider client={cache}>
          <NewTabSearch
            locale="en"
            treeData={rows}
            decryptedTitles={new Map()}
            openNote={open}
            creatingNote={false}
            createNewNote={async () => {}}
          />
        </QueryClientProvider>,
      ),
    );
    expect(rootHost.querySelectorAll(".nts-row").length).toBeLessThan(100);
    const input = rootHost.querySelector("input")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        input,
        "candidate 4999",
      );
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
    });
    expect(open).toHaveBeenCalledWith("n4999", false, false, false, "p4999");
  } finally {
    await act(async () => root.unmount());
    rootHost.remove();
    cache.clear();
    vi.unstubAllGlobals();
  }
});
