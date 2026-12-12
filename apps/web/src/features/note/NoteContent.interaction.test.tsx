// @vitest-environment happy-dom
import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, expect, it, vi } from "vitest";
import type { YgdriaClient } from "@ygdria/api-client";
import { markdownToTiptap } from "@ygdria/editor";
import { NoteContent } from "./NoteContent";

vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
let root: Root;
let query: QueryClient;
afterEach(async () => {
  await act(async () => root.unmount());
  query.clear();
  document.body.replaceChildren();
  localStorage.clear();
  vi.restoreAllMocks();
});

async function mount(overrides: Partial<ComponentProps<typeof NoteContent>> = {}) {
  const host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  query = new QueryClient();
  const onEnterEdit = vi.fn();
  const onSaveContent = vi.fn();
  const hit = vi.fn(() => ({ pos: 4, inside: 1 }));
  const props: ComponentProps<typeof NoteContent> = {
    client: {} as YgdriaClient,
    note: {
      id: "test",
      title: "Example",
      content: markdownToTiptap("Sample text [[note:other|reference]]").document,
    },
    locale: "en",
    childNotes: [],
    childrenByParent: new Map(),
    editing: false,
    isTrashed: false,
    onSaveContent,
    onSaveTitle: vi.fn(),
    onOpenChild: vi.fn(),
    onChildMore: vi.fn(),
    onEnterEdit,
    onUnarchive: vi.fn(),
    onEditorReady: (editor) => {
      if (editor) editor.view.posAtCoords = hit;
    },
    ...overrides,
  };
  const render = async (editing: boolean) => {
    await act(async () =>
      root.render(
        <QueryClientProvider client={query}>
          <NoteContent {...props} editing={editing} />
        </QueryClientProvider>,
      ),
    );
  };
  await render(false);
  const doubleClick = (selector: string) =>
    host
      .querySelector(selector)!
      .dispatchEvent(
        new MouseEvent("dblclick", { bubbles: true, cancelable: true, clientX: 70, clientY: 120 }),
      );
  return { host, hit, onEnterEdit, onSaveContent, doubleClick, render };
}

it("maps the exact double-click to a position and excludes links and non-editable widgets", async () => {
  const { host, onEnterEdit, hit, doubleClick } = await mount();
  host.querySelector("p")!.click();
  expect(onEnterEdit).not.toHaveBeenCalled();
  doubleClick("[data-note-id]");
  for (const name of ["button", "img", "input", "a", "label"]) {
    const item = document.createElement(name);
    host.querySelector(".ygdria-editor")!.append(item);
    doubleClick(".ygdria-editor > " + name);
    item.remove();
  }
  expect(onEnterEdit).not.toHaveBeenCalled();
  doubleClick(".ygdria-editor p");
  expect(hit).toHaveBeenCalledWith({ left: 70, top: 120 });
  expect(onEnterEdit).toHaveBeenCalledWith(4);
  doubleClick(".note-content > h1");
  expect(onEnterEdit).toHaveBeenLastCalledWith("title");
});

it("preserves word selection with double-click editing disabled", async () => {
  const { doubleClick, onEnterEdit } = await mount();
  localStorage.setItem("ygdria.settings", JSON.stringify({ doubleClickEdit: false }));
  expect(doubleClick(".ygdria-editor p")).toBe(true);
  expect(onEnterEdit).not.toHaveBeenCalled();
});

it("does not write content when toggling modes", async () => {
  const { render, host, onSaveContent } = await mount();
  const editor = host.querySelector(".ygdria-editor");
  await render(true);
  await render(false);
  expect(host.querySelector(".ygdria-editor")).toBe(editor);
  expect(onSaveContent).not.toHaveBeenCalled();
});

it("keeps trash read-only even with an edit request", async () => {
  const { doubleClick, onEnterEdit, host, render } = await mount({ isTrashed: true });
  doubleClick(".ygdria-editor p");
  await render(true);
  expect(host.querySelector(".note-title-input")).toBeNull();
  expect(host.querySelector(".ygdria-editor")?.getAttribute("contenteditable")).toBe("false");
  expect(onEnterEdit).not.toHaveBeenCalled();
});

it("only offers unlocking for a locked protected note", async () => {
  const { host } = await mount({
    note: { id: "protected", title: "", content: null, isProtected: true },
    onUnlock: vi.fn(),
  });
  expect(host.querySelector(".protected-note-unlock")).not.toBeNull();
  expect(host.querySelector(".note-title-input,.ygdria-editor")).toBeNull();
});
