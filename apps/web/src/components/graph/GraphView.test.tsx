// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { YgdriaClient } from "@ygdria/api-client";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { GraphView } from "./GraphView";

// REQ-016、REQ-116
it("lists unlinked notes in batches and conceals protected titles", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  const root = createRoot(host);
  const cache = new QueryClient();
  const open = vi.fn();
  cache.setQueryData(["graph"], {
    nodes: Array.from({ length: 61 }, (_, i) => ({
      id: String(i),
      title: i ? "Note " + i : "Secret",
      isProtected: i === 0,
    })),
    edges: [],
  });
  try {
    await act(async () =>
      root.render(
        <QueryClientProvider client={cache}>
          <GraphView
            client={{ graph: vi.fn() } as unknown as YgdriaClient}
            locale="en"
            onOpenNote={open}
          />
        </QueryClientProvider>,
      ),
    );
    expect(host.querySelectorAll(".graph-note-list button")).toHaveLength(60);
    expect(host.innerHTML).not.toContain("Secret");
    expect(host.textContent).toContain("Protected");
    await act(async () =>
      host.querySelector<HTMLButtonElement>(".graph-unlinked > button")!.click(),
    );
    expect(host.querySelectorAll(".graph-note-list button")).toHaveLength(61);
    await act(async () =>
      host.querySelector<HTMLButtonElement>(".graph-note-list button:last-child")!.click(),
    );
    expect(open).toHaveBeenCalledWith("60");
  } finally {
    await act(async () => root.unmount());
    cache.clear();
    vi.unstubAllGlobals();
  }
});

// REQ-164
it("switches from an empty link graph to the placement tree and opens the selected clone", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.createElement("div");
  const root = createRoot(host);
  const cache = new QueryClient();
  const open = vi.fn();
  const client = { graph: vi.fn(), tree: vi.fn() } as unknown as YgdriaClient;
  cache.setQueryData(["graph"], { nodes: [], edges: [] });
  cache.setQueryData(
    ["tree"],
    [
      { placementId: "root", parentPlacementId: null, isSystem: true },
      { placementId: "a", parentPlacementId: "root", noteId: "n", title: "Note" },
      { placementId: "b", parentPlacementId: "root", noteId: "n", title: "Note" },
      { placementId: "private", parentPlacementId: "b", isProtected: true, title: "Secret" },
      { placementId: "trash", parentPlacementId: "root", isTrash: true, title: "Trash" },
      { placementId: "deleted", parentPlacementId: "root", isTrashed: true, title: "Deleted" },
    ],
  );
  const click = async (label: string, index = 0) => {
    const buttons = Array.from(host.querySelectorAll("button"));
    const button = buttons.filter((item) => item.textContent === label)[index];
    expect(button).toBeDefined();
    await act(async () => button.click());
  };
  try {
    await act(async () => {
      root.render(
        <QueryClientProvider client={cache}>
          <GraphView client={client} locale="en" onOpenNote={open} />
        </QueryClientProvider>,
      );
    });
    await click("Note tree");
    expect(host.textContent).not.toMatch(/Secret|Trash|Deleted/);
    expect(host.querySelectorAll(".graph-tree-node")).toHaveLength(4);
    expect(host.textContent).toContain("Protected");
    await click("Note", 1);
    expect(open).toHaveBeenCalledWith("n", "b");
    await click("Collapse all");
    expect(host.querySelectorAll(".graph-tree-node")).toHaveLength(1);
    await click("Expand all");
    await click("1");
    expect(host.textContent).not.toContain("Protected");
    await click("Note links");
    expect(host.querySelector(".graph-tree")).toBeNull();
    expect(host.querySelector(".graph-stats")).not.toBeNull();
    expect(client.tree).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    cache.clear();
    vi.unstubAllGlobals();
  }
});
