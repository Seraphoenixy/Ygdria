// @vitest-environment happy-dom
import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { YgdriaClient } from "@ygdria/api-client";
import { markdownToTiptap } from "@ygdria/editor";
import { NoteContent } from "./NoteContent";

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
});
let root: Root;
let query: QueryClient;
afterEach(async () => {
  await act(async () => root.unmount());
  query.clear();
  document.body.replaceChildren();
  localStorage.clear();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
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

async function changeText(input: HTMLInputElement, value: string) {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!.call(input, value);
    input.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

// REQ-116
it("同一附件共用鉴权请求，离开笔记时取消未完成的下载", async () => {
  vi.stubGlobal("IntersectionObserver", undefined);
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation((_url, init) =>
    new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(init.signal?.reason));
    }),
  );
  const src = "/api/v1/attachments/example";
  const content = { type: "doc", content: [1, 2].map(() => ({ type: "image", attrs: { src } })) };
  const { host, onSaveContent } = await mount({
    note: { id: "images", title: "Images", content },
    client: new YgdriaClient("https://notes.example", undefined, "test-device"),
  });
  expect(host.querySelectorAll("img[data-ygdria-source]")).toHaveLength(2);
  expect(host.querySelector("img[src]")).toBeNull();
  expect(fetch).toHaveBeenCalledOnce();
  const [url, init] = fetch.mock.calls[0];
  expect(url).toBe("https://notes.example" + src);
  expect(init?.headers).toEqual({ Authorization: "Bearer test-device" });
  expect(init?.signal?.aborted).toBe(false);
  await act(async () => root.render(null));
  expect(init?.signal?.aborted).toBe(true);
  expect(onSaveContent).not.toHaveBeenCalled();
});

// REQ-116、REQ-126、REQ-164
it("自定义属性在阅读时显示，编辑时可新增、修改和删除", async () => {
  const { host, render, onSaveContent } = await mount({
    note: { id: "props", title: "Note", content: { type: "doc" }, customProperties: { author: "Ada" } },
  });
  expect(host.querySelector(".note-properties")?.textContent).toContain("Ada");
  expect(host.querySelector(".note-properties input")).toBeNull();
  await render(true);
  const form = host.querySelector<HTMLFormElement>("form.note-property")!;
  await changeText(form.querySelectorAll("input")[0], "year");
  await changeText(form.querySelectorAll("input")[1], "2026");
  await act(async () => form.querySelector("button")!.click());
  expect(onSaveContent).toHaveBeenLastCalledWith({ customProperties: { author: "Ada", year: "2026" } });
  await changeText(host.querySelector<HTMLInputElement>('input[aria-label="year"]')!, "2027");
  await act(async () => host.querySelector<HTMLButtonElement>('button[aria-label="Remove property author"]')!.click());
  expect(onSaveContent).toHaveBeenLastCalledWith({ customProperties: { year: "2027" } });
});

// REQ-057、REQ-182、REQ-193
it("受保护笔记的属性只随密文提交", async () => {
  const encrypt = vi.fn().mockResolvedValue("cipher");
  const { host, render, onSaveContent } = await mount({
    note: { id: "hidden", title: "", type: "code", content: null, isProtected: true, contentCiphertext: "old" },
    session: {
      isUnlocked: true,
      decrypt: async () => ({
        title: "secret", content: "code",
        propertiesJson: JSON.stringify({ tags: ["keep"], customProperties: { owner: "Ada" } }),
      }),
      encrypt,
    } as unknown as ComponentProps<typeof NoteContent>["session"],
  });
  await render(true);
  await changeText(host.querySelector<HTMLInputElement>('input[aria-label="owner"]')!, "Mira");
  expect(onSaveContent).toHaveBeenCalledExactlyOnceWith(expect.any(Function));
  await expect(onSaveContent.mock.calls[0][0]()).resolves.toBe("cipher");
  expect(JSON.parse(encrypt.mock.calls[0][0].propertiesJson)).toEqual({
    tags: ["keep"], customProperties: { owner: "Mira" },
  });
});

// REQ-022、REQ-117、REQ-187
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

// REQ-022
it("preserves word selection with double-click editing disabled", async () => {
  const { doubleClick, onEnterEdit } = await mount();
  localStorage.setItem("ygdria.settings", JSON.stringify({ doubleClickEdit: false }));
  expect(doubleClick(".ygdria-editor p")).toBe(true);
  expect(onEnterEdit).not.toHaveBeenCalled();
});

// REQ-022、REQ-187
it("does not write content when toggling modes", async () => {
  const { render, host, onSaveContent } = await mount();
  const editor = host.querySelector(".ygdria-editor");
  await render(true);
  await render(false);
  expect(host.querySelector(".ygdria-editor")).toBe(editor);
  expect(onSaveContent).not.toHaveBeenCalled();
});

// REQ-022
it("keeps trash read-only even with an edit request", async () => {
  const { doubleClick, onEnterEdit, host, render } = await mount({ isTrashed: true });
  doubleClick(".ygdria-editor p");
  await render(true);
  expect(host.querySelector(".note-title-input")).toBeNull();
  expect(host.querySelector(".ygdria-editor")?.getAttribute("contenteditable")).toBe("false");
  expect(onEnterEdit).not.toHaveBeenCalled();
});

// REQ-019
it("mounts the source editor and saves the selected highlighting language with the code", async () => {
  const source = "const result = 1;";
  const { host, render, onSaveContent } = await mount({
    note: {
      id: "script",
      title: "Source",
      type: "code",
      content: source,
      codeLanguage: "javascript",
    },
    markdownView: true,
  });
  const body = host.querySelector(".code-note-document")!;
  expect(body.querySelector(".hljs-keyword")?.textContent).toBe("const");
  expect(body.querySelector("select")?.disabled).toBe(true);
  expect(host.querySelector("textarea,.ygdria-editor > p")).toBeNull();
  await render(true);
  const combo = body.querySelector("select")!;
  await vi.waitFor(() => expect(combo.disabled).toBe(false));
  await act(async () => {
    combo.value = "typescript";
    combo.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(onSaveContent).toHaveBeenCalledExactlyOnceWith({
    code: source,
    codeLanguage: "typescript",
  });
  await render(false);
  expect(host.querySelector(".code-note-document")).toBe(body);
  expect(onSaveContent).toHaveBeenCalledOnce();
});

// REQ-019
it("never opens malformed code content as an empty editable source", async () => {
  const { host, render, onSaveContent } = await mount({
    note: { id: "script", title: "Source", type: "code", content: { type: "doc" } },
  });
  await render(true);
  expect(host.querySelector('[role="alert"]')).not.toBeNull();
  expect(host.querySelector(".ygdria-editor")).toBeNull();
  expect(onSaveContent).not.toHaveBeenCalled();
});

// REQ-057、REQ-182、REQ-193
it.each([true, false])(
  "encrypts source and language together (legacy payload: %s)",
  async (legacy) => {
    const encrypt = vi.fn().mockResolvedValue("ciphertext");
    const payload = {
      title: "private",
      content: "const x = 1;",
      ...(legacy
        ? { codeLanguage: "javascript" }
        : { propertiesJson: JSON.stringify({ codeLanguage: "javascript", tags: ["dev"] }) }),
    };
    const { host, render, onSaveContent } = await mount({
      note: {
        id: "private",
        title: "",
        type: "code",
        content: null,
        isProtected: true,
        contentCiphertext: "cipher",
      },
      session: {
        isUnlocked: true,
        decrypt: async () => payload,
        encrypt,
      } as unknown as ComponentProps<typeof NoteContent>["session"],
    });
    await render(true);
    const combo = host.querySelector(".code-note-document select") as HTMLSelectElement;
    expect(combo.value).toBe("javascript");
    await act(async () => {
      combo.value = "typescript";
      combo.dispatchEvent(new Event("change", { bubbles: true }));
    });
    expect(onSaveContent).toHaveBeenCalledExactlyOnceWith(expect.any(Function));
    await expect(onSaveContent.mock.calls[0][0]()).resolves.toBe("ciphertext");
    const saved = encrypt.mock.calls[0][0];
    expect(saved.content).toBe(payload.content);
    expect(JSON.parse(saved.propertiesJson)).toEqual({
      codeLanguage: "typescript",
      ...(!legacy && { tags: ["dev"] }),
    });
  },
);

// REQ-034、REQ-184、REQ-194
it("only offers unlocking for a locked protected note", async () => {
  const { host } = await mount({
    note: { id: "protected", title: "", content: null, isProtected: true },
    onUnlock: vi.fn(),
  });
  expect(host.querySelector(".protected-note-unlock")).not.toBeNull();
  expect(host.querySelector(".note-title-input,.ygdria-editor")).toBeNull();
});

// REQ-123
it.each([false, true])(
  "marks protected and missing references without saving when editing=%s",
  async (editing) => {
    const navigate = vi.fn();
    const getNote = vi.fn();
    const { host, render, onSaveContent } = await mount({
      client: { getNote } as unknown as YgdriaClient,
      onNavigateNote: navigate,
      tree: [
        {
          noteId: "private",
          placementId: "p",
          parentPlacementId: null,
          title: "Hidden",
          position: 0,
          isProtected: true,
        },
      ],
      note: {
        id: "test",
        title: "Source",
        content: markdownToTiptap("[[note:private|locked]] [[note:gone|missing]]").document,
      },
    });
    await render(editing);
    const locked = host.querySelector<HTMLElement>("[data-note-id=private]")!;
    const missing = host.querySelector<HTMLElement>("[data-note-id=gone]")!;
    expect(locked.dataset.linkState).toBe("protected");
    expect(missing.dataset.linkState).toBe("missing");
    await act(async () => missing.click());
    expect(navigate).not.toHaveBeenCalled();
    expect(document.querySelector(".note-link-preview")?.textContent).toContain("deleted");
    await act(async () => locked.click());
    expect(navigate).toHaveBeenCalledWith("private");
    expect(getNote).not.toHaveBeenCalled();
    expect(onSaveContent).not.toHaveBeenCalled();
  },
);

// REQ-123
it("previews the path and summary on hover and excludes redacted text", async () => {
  const getNote = vi.fn().mockResolvedValue({
    title: "Destination",
    content: {
      type: "doc",
      content: [
        { type: "text", text: "Public text" },
        { type: "text", text: "Secret", marks: [{ type: "redacted" }] },
      ],
    },
  });
  const { host } = await mount({
    client: { getNote } as unknown as YgdriaClient,
    tree: [
      {
        placementId: "p",
        noteId: "parent",
        parentPlacementId: null,
        title: "Folder",
        position: 0,
      },
      {
        placementId: "c",
        noteId: "other",
        parentPlacementId: "p",
        title: "Destination",
        position: 0,
      },
    ],
  });
  const link = host.querySelector<HTMLElement>(".note-reference")!;
  await act(async () => {
    link.dispatchEvent(new PointerEvent("pointerover", { bubbles: true, pointerType: "mouse" }));
    await new Promise((resolve) => setTimeout(resolve, 400));
  });
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 10));
  });
  const card = document.querySelector(".note-link-preview")!;
  expect(card.textContent).toContain("Folder");
  expect(card.textContent).toContain("Public text");
  expect(card.textContent).not.toContain("Secret");
  expect(getNote).toHaveBeenCalledWith("other");
});

// REQ-159、REQ-168
it("previews web addresses on long press and suppresses the following click", async () => {
  const { host } = await mount({
    note: {
      id: "test",
      title: "Source",
      content: markdownToTiptap("[site](https://example.org/page?q=1)").document,
    },
  });
  const link = host.querySelector<HTMLAnchorElement>(".ygdria-document a")!;
  await act(async () => {
    link.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, pointerType: "touch" }));
    await new Promise((resolve) => setTimeout(resolve, 550));
    link.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, pointerType: "touch" }));
  });
  const click = new MouseEvent("click", { bubbles: true, cancelable: true });
  await act(async () => {
    link.dispatchEvent(click);
  });
  expect(click.defaultPrevented).toBe(true);
  const card = document.querySelector(".note-link-preview")!;
  expect(card.querySelector("strong")?.textContent).toBe("example.org");
  expect(card.querySelector("p")?.textContent).toBe("https://example.org/page?q=1");
});

// REQ-034、REQ-194
it("removes a decrypted link preview when the protected session locks", async () => {
  const session = {
    isUnlocked: true,
    decrypt: vi.fn().mockResolvedValue({ title: "Private title", content: "Private body" }),
  };
  const { host, render } = await mount({
    session: session as unknown as ComponentProps<typeof NoteContent>["session"],
    tree: [
      {
        placementId: "p",
        noteId: "other",
        parentPlacementId: null,
        title: "",
        position: 0,
        isProtected: true,
        contentJson: "ciphertext",
      },
    ],
  });
  const link = host.querySelector<HTMLElement>(".note-reference")!;
  await act(async () => {
    link.dispatchEvent(new FocusEvent("focusin", { bubbles: true }));
    await new Promise((resolve) => setTimeout(resolve, 400));
  });
  const card = document.querySelector(".note-link-preview")!;
  expect(card.textContent).toContain("Private body");
  session.isUnlocked = false;
  await render(true);
  expect(card.textContent).not.toContain("Private");
  expect(card.textContent).toContain("Protected");
});
