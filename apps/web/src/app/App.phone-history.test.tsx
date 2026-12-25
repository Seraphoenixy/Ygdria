// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { YgdriaClient } from "@ygdria/api-client";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { App } from "./App";

// REQ-095
it("手机从笔记和最近打开同一篇笔记时显示相同的已保存正文", async () => {
  const { happyDOM } = window as typeof window & {
    happyDOM: { setViewport: (size: { width: number }) => void };
  };
  const width = window.innerWidth;
  happyDOM.setViewport({ width: 390 });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const client = new YgdriaClient();
  const saved = "Saved at version 2";
  const note = {
    id: "n1",
    type: "text",
    title: "One",
    version: 2,
    content: {
      type: "doc",
      content: [{ type: "paragraph", content: [{ type: "text", text: saved }] }],
    },
    updatedAt: "2026-06-12T09:30:00Z",
  };
  vi.stubGlobal("fetch", async (url: string) => {
    switch (new URL(url).pathname) {
      case "/api/v1/health":
        return Response.json({ status: "ok", requiresDeviceAuth: false });
      case "/api/v1/tree":
        return Response.json([
          {
            noteId: note.id,
            placementId: "p1",
            title: note.title,
            parentPlacementId: null,
            position: 0,
            type: note.type,
          },
        ]);
      case "/api/v1/tree/version":
        return Response.json({ version: 1 });
      case "/api/v1/history":
        return Response.json([
          { id: note.id, title: note.title, updatedAt: note.updatedAt, path: [] },
        ]);
      case "/api/v1/notes/n1":
        return Response.json(note);
      default:
        return new Response(null, { status: 404 });
    }
  });
  const find = async (selector: string) =>
    vi.waitFor(
      async () => {
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 10));
        });
        const el = host.querySelector<HTMLElement>(selector);
        expect(el, selector).toBeTruthy();
        return el!;
      },
      { timeout: 4000 },
    );
  const click = async (selector: string) => {
    const el = await find(selector);
    await act(async () => el.click());
  };
  try {
    await act(async () =>
      root.render(
        <QueryClientProvider client={cache}>
          <App client={client} hasCachedStartupAuth />
        </QueryClientProvider>,
      ),
    );
    await click(".nts-row");
    expect((await find(".ygdria-editor p")).textContent).toBe(saved);
    await click(".mobile-tab:has(.lucide-history)");
    await click(".history-entry-open");
    expect((await find(".ygdria-editor p")).textContent).toBe(saved);
    expect(host.querySelector(".history-entry-open")).toBeNull();
  } finally {
    await act(async () => root.unmount());
    cache.clear();
    host.remove();
    happyDOM.setViewport({ width });
    document.documentElement.classList.remove("phone");
    vi.unstubAllGlobals();
  }
});
