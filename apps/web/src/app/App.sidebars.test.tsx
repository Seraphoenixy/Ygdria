// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { YgdriaClient } from "@ygdria/api-client";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { App } from "./App";

// REQ-159
it.each([1200, 800, 390])("keeps only phone drawers mutually exclusive at %ipx", async (width) => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const { happyDOM } = window as typeof window & {
    happyDOM: { setViewport: (size: { width: number }) => void };
  };
  const originalWidth = window.innerWidth;
  happyDOM.setViewport({ width });
  const tab = { id: "note:test:active", kind: "note", noteId: "test", isTrashed: false };
  window.history.replaceState({}, "", "/?ygdria-tab=" + encodeURIComponent(JSON.stringify(tab)));
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const client = new YgdriaClient();
  vi.stubGlobal("fetch", async (url: string) => {
    switch (new URL(url).pathname) {
      case "/api/v1/health":
        return Response.json({ status: "ok", requiresDeviceAuth: false });
      case "/api/v1/tree":
        return Response.json([]);
      case "/api/v1/tree/version":
        return Response.json({ version: 1 });
      case "/api/v1/notes/test":
        return Response.json({
          id: "test",
          type: "text",
          title: "Test",
          content: { type: "doc", content: [{ type: "paragraph" }] },
        });
      default:
        return new Response(null, { status: 404 });
    }
  });
  try {
    await act(async () =>
      root.render(
        <QueryClientProvider client={cache}>
          <App client={client} hasCachedStartupAuth />
        </QueryClientProvider>,
      ),
    );
    const inspector = ".inspector-toolbar-toggle";
    await vi.waitFor(async () => {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
      expect(host.querySelector(inspector)).toBeTruthy();
    });
    const panels = host.querySelector("main")!.classList;
    const click = (selector: string) =>
      act(async () => host.querySelector<HTMLButtonElement>(selector)!.click());
    const phone = width <= 680;
    expect(document.documentElement.classList.contains("phone")).toBe(phone);
    expect(!!host.querySelector(".mobile-tab-bar")).toBe(phone);
    expect(!!host.querySelector(".mobile-tree-actions")).toBe(phone);
    const tree = phone ? ".mobile-tree-toggle" : ".quickbar button:has(.lucide-chevrons-left)";
    expect(panels.contains("tree-panel-collapsed")).toBe(phone);
    expect(panels.contains("inspector-panel-collapsed")).toBe(width <= 900);
    if (width > 900) await click(inspector);
    if (phone) await click(tree);
    await click(inspector);
    expect(panels.contains("inspector-panel-collapsed")).toBe(false);
    expect(panels.contains("tree-panel-collapsed")).toBe(phone);
    if (!phone) {
      await click(tree);
      await click(inspector);
      await click(inspector);
      expect(panels.contains("tree-panel-collapsed")).toBe(true);
    }
    await click(tree);
    expect(panels.contains("tree-panel-collapsed")).toBe(false);
    expect(panels.contains("inspector-panel-collapsed")).toBe(phone);
    if (phone) {
      expect(host.querySelector(".note-tree-panel")?.getAttribute("aria-modal")).toBe("true");
      await act(async () => happyDOM.setViewport({ width: 1200 }));
      expect(
        host.querySelector(".mobile-tab-bar, .mobile-tree-actions, .mobile-tree-toggle"),
      ).toBeNull();
      expect(host.querySelector(".note-tree-panel")?.hasAttribute("aria-modal")).toBe(false);
      expect(host.querySelector(".quickbar")).toBeTruthy();
    }
  } finally {
    await act(async () => root.unmount());
    cache.clear();
    host.remove();
    document.documentElement.classList.remove("phone");
    happyDOM.setViewport({ width: originalWidth });
    window.history.replaceState({}, "", "/");
    vi.unstubAllGlobals();
  }
});
