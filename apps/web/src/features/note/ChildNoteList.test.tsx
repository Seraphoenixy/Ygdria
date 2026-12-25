// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { YgdriaClient } from "@ygdria/api-client";
import { createRoot } from "react-dom/client";
import { act } from "react";
import { it, expect, vi } from "vitest";
import { ChildNoteList } from "./ChildNoteList";

// REQ-123、REQ-168
it("only requests newly expanded notes and shares cached content across placements", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const client = new YgdriaClient();
  const get = vi.spyOn(client, "getNote").mockImplementation(async (id) => ({
    id,
    title: id,
    type: "text",
    content: { type: "doc", content: [] },
    version: 1,
    createdAt: "",
    updatedAt: "",
  }));
  const children = ["a", "b", "a", "private"].map((noteId, position) => ({
    noteId,
    position,
    parentPlacementId: "parent",
    title: noteId,
    placementId: String(position),
    isProtected: noteId === "private",
  }));
  const cache = new QueryClient();
  const host = document.createElement("div");
  const root = createRoot(host);
  try {
    await act(async () =>
      root.render(
        <QueryClientProvider client={cache}>
          <ChildNoteList
            children={children}
            childrenByParent={new Map([["parent", children]])}
            client={client}
            locale="en"
            onOpen={vi.fn()}
            onMore={vi.fn()}
          />
        </QueryClientProvider>,
      ),
    );
    expect(get).not.toHaveBeenCalled();
    const buttons = host.querySelectorAll<HTMLButtonElement>(".child-note-toggle");
    for (const index of [0, 1, 2, 3, 0, 0]) await act(async () => buttons[index].click());
    expect(get.mock.calls).toEqual([["a"], ["b"]]);
  } finally {
    await act(async () => root.unmount());
    cache.clear();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  }
});
