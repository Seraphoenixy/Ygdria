// @vitest-environment happy-dom
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { YgdriaClient } from "@ygdria/api-client";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { App } from "./App";

it("switches editors only after explicit conversion and confirms loss of formatting", async () => {
  const tab = { id: "note:script:active", kind: "note", noteId: "script", isTrashed: false };
  window.history.replaceState({}, "", "/?ygdria-tab=" + encodeURIComponent(JSON.stringify(tab)));
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const cache = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const client = new YgdriaClient();
  const code = "const a = 1;";
  const note = {
    id: "script",
    title: "Source",
    type: "code" as const,
    content: code,
    codeLanguage: "javascript",
    version: 1,
    createdAt: "",
    updatedAt: "",
  };
  vi.spyOn(client, "getNote").mockResolvedValue(note);
  const update = vi
    .spyOn(client, "updateNote")
    .mockResolvedValueOnce({
      ...note,
      type: "text",
      content: {
        type: "doc",
        content: [
          {
            type: "codeBlock",
            attrs: { language: "javascript" },
            content: [{ type: "text", text: code }],
          },
        ],
      },
      version: 2,
    })
    .mockResolvedValueOnce({ ...note, version: 3 });
  vi.stubGlobal("fetch", async (url: string) => {
    switch (new URL(url).pathname) {
      case "/api/v1/health":
        return Response.json({ status: "ok", requiresDeviceAuth: false });
      case "/api/v1/tree":
        return Response.json([]);
      case "/api/v1/tree/version":
        return Response.json({ version: 1 });
      default:
        return new Response(null, { status: 404 });
    }
  });
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const click = async (selector: string) => {
    const target = await vi.waitFor(async () => {
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
      const element = host.querySelector<HTMLElement>(selector);
      expect(element, selector).not.toBeNull();
      return element!;
    });
    await act(async () => {
      target.dispatchEvent(new MouseEvent("click", { bubbles: true }));
    });
  };
  try {
    await act(async () =>
      root.render(
        <QueryClientProvider client={cache}>
          <App client={client} hasCachedStartupAuth />
        </QueryClientProvider>,
      ),
    );
    await click(".note-mode-action");
    expect(host.querySelector(".code-note-document")?.getAttribute("contenteditable")).toBe("true");
    expect(host.querySelector(".editor-toolbar,.toolbar-markdown-toggle")).toBeNull();
    await click(".toolbar-more-trigger");
    expect(host.querySelector(".note-width-options")).toBeNull();
    await click(".toolbar-more-menu .lucide-search");
    expect(host.querySelector(".ygdria-search-bar")).not.toBeNull();
    await act(async () => {
      window.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape" }));
    });
    await click(".toolbar-more-trigger");
    await click(".toolbar-more-menu .lucide-file-text");
    expect(update).toHaveBeenCalledExactlyOnceWith("script", { type: "text", expectedVersion: 1 });
    await vi.waitFor(() => expect(host.querySelector(".toolbar-markdown-toggle")).not.toBeNull());
    expect(host.querySelector(".code-note-document")).toBeNull();
    const editor = host.querySelector(".ygdria-rich-content .ygdria-editor");
    expect(editor).toBeTruthy();
    await click(".toolbar-more-trigger");
    await click('.note-width-options button[value="full"][aria-checked="false"]');
    expect(host.querySelector(".toolbar-more-menu")).toBeNull();
    expect(host.querySelector('[data-note-width="full"] .ygdria-editor')).toBe(editor);
    expect(update).toHaveBeenCalledOnce();
    await click(".toolbar-more-trigger");
    await click('.note-width-options button[value="auto"]');
    expect(host.querySelector('[data-note-width="auto"] .ygdria-editor')).toBe(editor);
    await click(".toolbar-more-trigger");
    await click(".toolbar-more-menu .lucide-file-code-2");
    await click(".confirm-dialog-actions button:first-child");
    expect(update).toHaveBeenCalledOnce();
    await click(".toolbar-more-trigger");
    await click(".toolbar-more-menu .lucide-file-code-2");
    await click(".confirm-dialog-actions .danger");
    expect(update).toHaveBeenLastCalledWith("script", { type: "code", expectedVersion: 2 });
    await vi.waitFor(() =>
      expect(host.querySelector(".code-note-document .hljs-keyword")?.textContent).toBe("const"),
    );
    expect(host.querySelector(".editor-toolbar,.toolbar-markdown-toggle")).toBeNull();
  } finally {
    await act(async () => root.unmount());
    cache.clear();
    localStorage.removeItem("ygdria.width.script");
    host.remove();
    window.history.replaceState({}, "", "/");
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  }
});
