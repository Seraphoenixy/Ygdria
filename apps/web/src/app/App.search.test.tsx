// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { YgdriaClient } from "@ygdria/api-client";
import { markdownToTiptap } from "@ygdria/editor";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { App } from "./App";

// REQ-116
it("restores the search query, results, and scroll after opening a result", async () => {
  const searchTab = { id: "search", kind: "search" };
  window.history.replaceState(
    {},
    "",
    `/?ygdria-tab=${encodeURIComponent(JSON.stringify(searchTab))}`,
  );
  const host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const client = new YgdriaClient();
  const result = {
    noteId: "found-note",
    title: "Found note",
    snippet: "A <mark>needle</mark> in a note.",
    matchedField: "content",
    updatedAt: "2026-01-01T00:00:00.000Z",
  };
  const fetch = vi.fn(async (url: string) => {
    const { pathname, searchParams } = new URL(url);
    switch (pathname) {
      case "/api/v1/health":
        return Response.json({ status: "ok", requiresDeviceAuth: false });
      case "/api/v1/tree":
        return Response.json([
          {
            placementId: "root",
            noteId: "root",
            parentPlacementId: null,
            title: "Library",
            position: 0,
            isSystem: true,
          },
          {
            placementId: "branch",
            noteId: "topic",
            parentPlacementId: "root",
            title: "Topic",
            position: 0,
          },
          {
            placementId: "p",
            noteId: result.noteId,
            parentPlacementId: "branch",
            title: result.title,
            position: 0,
          },
        ]);
      case "/api/v1/tree/version":
        return Response.json({ version: 1 });
      case "/api/v1/search":
        if (searchParams.has("placementId")) {
          return Response.json({
            items: [{ ...result, matchedPlacementIds: ["p"] }],
            total: 1,
            hasMore: false,
          });
        }
        return Response.json({ items: [result], total: 1, hasMore: false });
      case "/api/v1/notes/found-note":
        return Response.json({
          id: result.noteId,
          title: result.title,
          type: "text",
          content: markdownToTiptap("A needle in a note.").document,
        });
      default:
        return new Response(null, { status: 404 });
    }
  });
  vi.stubGlobal("fetch", fetch);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);

  try {
    await act(async () =>
      root.render(
        <QueryClientProvider client={queryClient}>
          <App client={client} hasCachedStartupAuth />
        </QueryClientProvider>,
      ),
    );
    const settle = () =>
      act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
    const input = await vi.waitFor(async () => {
      await settle();
      const input = host.querySelector<HTMLInputElement>(".search-page-input input");
      expect(input).not.toBeNull();
      return input!;
    });
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        input,
        "needle",
      );
      input.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      input.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    const row = await vi.waitFor(async () => {
      await settle();
      const row = host.querySelector<HTMLButtonElement>(".search-result");
      expect(row).not.toBeNull();
      return row!;
    });
    const scroller = row.closest<HTMLDivElement>(".document-scroll")!;
    scroller.scrollTop = 120;
    await act(async () => row.click());
    expect(scroller.hidden).toBe(true);
    // A cold result first loads the editor chunk. Check the highlight after mounting.
    await vi.waitFor(
      async () => {
        await settle();
        expect(host.querySelector(".ygdria-editor")).not.toBeNull();
      },
      { timeout: 5000 },
    );
    await vi.waitFor(async () => {
      await settle();
      expect(host.querySelector(".ygdria-search-current")?.textContent).toBe("needle");
    });

    scroller.scrollTop = 0;
    const tabs = Array.from(host.querySelectorAll<HTMLElement>('.note-tabs [role="tab"]'));
    const search = tabs.find((tab) => tab.getAttribute("aria-selected") === "false");
    expect(tabs).toHaveLength(2);
    await act(async () => search!.click());

    expect(scroller.hidden).toBe(false);
    expect(scroller.scrollTop).toBe(120);
    expect(host.querySelector(".search-page-input input")).toBe(input);
    expect(input.value).toBe("needle");
    expect(host.querySelector(".search-result")).toBe(row);
    expect(
      fetch.mock.calls.filter(([url]) => new URL(url).pathname === "/api/v1/search"),
    ).toHaveLength(1);
    await act(async () => {
      host
        .querySelector('.tree-select-hit[aria-label="Topic"]')!
        .dispatchEvent(new MouseEvent("contextmenu", { bubbles: true, cancelable: true }));
    });
    await act(async () =>
      host
        .querySelector<HTMLElement>(".tree-context-menu .lucide-scan-search")!
        .closest("button")!
        .click(),
    );
    expect(host.querySelector(".search-focus")?.textContent).toContain("Topic");
    const lastSearch = () =>
      fetch.mock.calls
        .map(([url]) => new URL(url))
        .filter((url) => url.pathname === "/api/v1/search")
        .at(-1)!.searchParams;
    await vi.waitFor(() => expect(lastSearch().get("placementId")).toBe("branch"));
    expect(lastSearch().get("q")).toBe("needle");
    await settle();
    expect(host.querySelector(".search-result-path")?.textContent).toBe("Topic / Found note");
    const togglePalette = async () =>
      act(async () => {
        window.dispatchEvent(new KeyboardEvent("keydown", { key: "k", ctrlKey: true }));
      });
    await togglePalette();
    const quickInput = host.querySelector<HTMLInputElement>(".command-palette-input input")!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(
        quickInput,
        "quick",
      );
      quickInput.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 220));
    });
    expect(Object.fromEntries(lastSearch())).toMatchObject({
      q: "quick",
      placementId: "branch",
      limit: "8",
    });
    await togglePalette();
    await act(async () => host.querySelector<HTMLButtonElement>(".search-focus button")!.click());
    expect(host.querySelector(".tree-focus-bar")).toBeNull();
    expect(host.querySelector(".search-result-path")).toBeNull();
    expect(host.querySelector(".search-result")?.textContent).toContain("Found note");
    await act(async () => {
      input.form!.dispatchEvent(new Event("submit", { bubbles: true, cancelable: true }));
    });
    await vi.waitFor(() => expect(lastSearch().has("placementId")).toBe(false));
  } finally {
    await act(async () => root.unmount());
    queryClient.clear();
    host.remove();
    window.history.replaceState({}, "", "/");
    vi.unstubAllGlobals();
  }
});
