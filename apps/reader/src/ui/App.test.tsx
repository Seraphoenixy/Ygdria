// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { App } from "./App";
import { tr } from "./i18n";

const preloadDiagram = vi.hoisted(() => vi.fn());
const warmFlowchart = vi.hoisted(() => vi.fn(async (_signal: AbortSignal) => {}));
vi.mock(import("@ygdria/editor/diagram"), async (original) => ({
  ...(await original()),
  preloadDiagram,
  warmFlowchart,
}));

let host: HTMLDivElement;
let root: Root;
const first = { root: "project", file: "first.md" };
const next = { root: "project", file: "next.md" };
const api = {
  pick: vi.fn(async () => first),
  list: vi.fn(async () => [first, next].map(({ file }) => ({ directory: false, name: file }))),
  listen: vi.fn((_open: (location: typeof first, multiple: boolean) => void) => () => {}),
  drop: vi.fn(async (file: File) => ({ ...first, file: file.name })),
  read: vi.fn(async ({ file }: typeof first) => "# " + file),
  follow: vi.fn(async () => next),
  watch: vi.fn(),
  windowControl: vi.fn(async (action: string) => action === "toggle-maximize"),
  exportPdf: vi.fn(async () => {}),
  edit: vi.fn(async () => {}),
};

beforeEach(() => {
  vi.stubGlobal("reader", api);
  vi.stubGlobal("innerWidth", 1240);
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal("matchMedia", () => ({ matches: false }));
  vi.stubGlobal(
    "ResizeObserver",
    class {
      observe() {}
      disconnect() {}
    },
  );
  Object.defineProperty(HTMLElement.prototype, "scrollIntoView", {
    value: vi.fn(),
    configurable: true,
  });
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  window.history.replaceState(null, "");
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  window.history.replaceState(null, "");
  localStorage.clear();
  Reflect.deleteProperty(HTMLElement.prototype, "scrollIntoView");
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

const query = (selector: string) => host.querySelector<HTMLElement>(selector)!;
const click = (selector: string) => act(async () => query(selector).click());
const modifiedClick = (selector: string, options: MouseEventInit) =>
  act(async () => {
    const type = options.button === 1 ? "auxclick" : "click";
    query(selector).dispatchEvent(
      new MouseEvent(type, { bubbles: true, cancelable: true, ...options }),
    );
  });
const tabs = () => Array.from(host.querySelectorAll(".note-tab"), (tab) => tab.textContent);
const key = (key: string) =>
  act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key }));
  });

// 工程检查 Reader预加载
it("starts layout warmup only while the picker stays open", async () => {
  await act(async () => root.render(<App />));
  vi.useFakeTimers();
  try {
    const selection = Promise.withResolvers<typeof first>();
    api.pick.mockReturnValueOnce(selection.promise);
    await click(".note-tab-new");
    vi.advanceTimersByTime(199);
    expect(warmFlowchart).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    const signal = warmFlowchart.mock.calls[0][0];
    expect(signal.aborted).toBe(false);
    await act(async () => selection.resolve(first));
    expect(signal.aborted).toBe(true);
    await click(".note-tab-new");
    vi.advanceTimersByTime(300);
    expect(warmFlowchart).toHaveBeenCalledOnce();
  } finally {
    vi.useRealTimers();
  }
});

// REQ-118、REQ-140
it("opens a document with the shared desktop layout, independent panels and read-only commands", async () => {
  await act(async () => root.render(<App />));
  expect(query(".reader-welcome")).toBeTruthy();
  expect(preloadDiagram).not.toHaveBeenCalled();
  await click(".note-tab-new");
  expect(preloadDiagram).toHaveBeenCalledOnce();
  const main = query("main.desktop-window-content");
  expect(main.querySelector(":scope > .quickbar")).toBeTruthy();
  expect(main.querySelector(":scope > .note-tree-panel .tree-item.active")?.textContent).toBe(
    "first.md",
  );
  expect(query(".content > .note-tabs .note-tab.active").textContent).toBe("first.md");
  expect(query(".content > .note-toolbar .crumb-current").textContent).toBe("first.md");
  const article = query(".document-scroll > article.note-content");
  expect(article.textContent?.trim()).toBe("first.md");
  expect(query(".note-inspector .outline-jump").textContent).toBe("first.md");
  expect(
    query(".editor-toolbar, [contenteditable=true], .tree-add, .file-import-input"),
  ).toBeNull();
  await click(".quickbar-collapse");
  expect(main.classList.contains("tree-panel-collapsed")).toBe(true);
  expect(main.classList.contains("inspector-panel-collapsed")).toBe(false);
  await click(".inspector-toolbar-toggle");
  expect(main.classList.contains("inspector-panel-collapsed")).toBe(true);
  await click(".quickbar-bottom button:first-child");
  expect(query(".reader-settings")).toBeTruthy();
  await click(".inspector-tabs button:first-child");
  expect(query(".outline-jump")).toBeTruthy();
  expect(query("article")).toBe(article);
  await key("F11");
  expect(document.body.classList.contains("reading-mode")).toBe(true);
  await key("Escape");
  expect(document.body.classList.contains("reading-mode")).toBe(false);
  await click('[title="' + tr("readerPdf") + '"]');
  await click('[title="' + tr("readerVSCode") + '"]');
  expect(api.exportPdf).toHaveBeenCalledWith(first.file);
  expect(api.edit).toHaveBeenCalledWith(first);
  await click('.window-controls [title="' + tr("windowMaximize") + '"]');
  expect(api.windowControl).toHaveBeenCalledWith("toggle-maximize");
  expect(query('.window-controls [title="' + tr("windowRestore") + '"]')).toBeTruthy();
});

// REQ-047
it("reuses the active tab across tree, picker and history and keeps explicit tabs", async () => {
  await act(async () => root.render(<App />));
  await click(".note-tab-new");
  await click('[aria-label="next.md"]');
  expect(tabs()).toEqual(["next.md"]);
  await click('[title="' + tr("readerBack") + '"]');
  expect(tabs()).toEqual(["first.md"]);
  await click('[title="' + tr("readerForward") + '"]');
  expect(tabs()).toEqual(["next.md"]);
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { key: "o", ctrlKey: true }));
  });
  expect(tabs()).toEqual(["first.md"]);
  api.pick.mockResolvedValueOnce(next);
  await click(".note-tab-new");
  expect(tabs()).toEqual(["first.md", "next.md"]);
  await modifiedClick('[aria-label="first.md"]', { ctrlKey: true });
  expect(tabs()).toEqual(["first.md", "next.md"]);
  expect(query(".note-tab.active").textContent).toBe("first.md");
  await click(".note-tab.active .note-tab-close");
  expect(tabs()).toEqual(["next.md"]);
  await modifiedClick('[aria-label="first.md"]', { metaKey: true });
  expect(tabs()).toEqual(["next.md", "first.md"]);
});

// REQ-047
it.each([
  [{}, ["next.md"]],
  [{ ctrlKey: true }, ["first.md", "next.md"]],
  [{ button: 1 }, ["first.md", "next.md"]],
] as const)("opens a local link with the requested tab behavior %j", async (options, expected) => {
  api.read.mockResolvedValueOnce("[Next](next.md)");
  await act(async () => root.render(<App />));
  await click(".note-tab-new");
  await modifiedClick("article a", options);
  expect(api.follow).toHaveBeenCalledExactlyOnceWith(first, "next.md");
  expect(tabs()).toEqual(expected);
  expect(query(".note-tab.active").textContent).toBe("next.md");
});

// REQ-047
it("reuses the tab for one external file and retains each file in a batch", async () => {
  await act(async () => root.render(<App />));
  const receive = api.listen.mock.calls[0][0];
  await act(async () => receive(first, false));
  await act(async () => receive(next, false));
  expect(tabs()).toEqual(["next.md"]);
  await act(async () => receive(first, true));
  expect(tabs()).toEqual(["next.md", "first.md"]);
  const drop = (...names: string[]) =>
    act(async () => {
      const event = new Event("drop", { bubbles: true, cancelable: true });
      Object.defineProperty(event, "dataTransfer", {
        value: { files: names.map((name) => new File([], name)) },
      });
      query("main").dispatchEvent(event);
    });
  await drop("one.ts");
  expect(tabs()).toEqual(["next.md", "one.ts"]);
  await drop("two.ts", "other.md");
  expect(tabs()).toEqual(["next.md", "one.ts", "two.ts", "other.md"]);
});

// REQ-140
it("keeps the tree accessible while the compact outline opens and closes as a drawer", async () => {
  vi.stubGlobal("innerWidth", 800);
  await act(async () => root.render(<App />));
  await click(".note-tab-new");
  await modifiedClick('[aria-label="next.md"]', { button: 1 });
  expect(query(".note-tab.active").textContent).toBe("next.md");
  const main = query("main");
  expect(main.classList.contains("inspector-panel-collapsed")).toBe(true);
  await click(".inspector-toolbar-toggle");
  expect(main.classList.contains("inspector-panel-collapsed")).toBe(false);
  await click(".outline-jump");
  expect(main.classList.contains("inspector-panel-collapsed")).toBe(true);
  await click(".note-tab.active .note-tab-close");
  expect(query(".note-tab.active").textContent).toBe("first.md");
  await click(".note-tab-close");
  expect(query(".reader-welcome")).toBeTruthy();
});

// REQ-136、REQ-144
it("uses the full-width note container in normal and focus modes even with an old width preference", async () => {
  localStorage.setItem(
    "preferences",
    JSON.stringify({ width: 560, size: 21, spacing: 2, serif: false }),
  );
  await act(async () => root.render(<App />));
  await click(".note-tab-new");
  const main = query("main");
  const content = query(
    ".document-scroll > article.note-content > .ygdria-rich-content > .ygdria-editor",
  );
  expect(content).toBeTruthy();
  expect(main.style.getPropertyValue("--measure")).toBe("");
  expect(main.style.getPropertyValue("--doc-font-size")).toBe("21px");
  await click(".quickbar-bottom button:first-child");
  expect(host.querySelectorAll(".reader-settings input[type=range]")).toHaveLength(2);
  await click(".reader-reset");
  expect(main.style.getPropertyValue("--doc-font-size")).toBe("");
  expect(main.style.getPropertyValue("--doc-font-family")).toBe("");
  expect(main.style.getPropertyValue("--doc-line-height")).toBe("");
  expect(JSON.parse(localStorage.getItem("preferences")!)).not.toHaveProperty("width");
  await click(".quickbar-collapse");
  await key("F11");
  expect(query(".ygdria-editor")).toBe(content);
  expect(main.style.getPropertyValue("--measure")).toBe("");
});

// REQ-081、REQ-118
it.each(["first.md", "index.ts"])("keeps a single read-only file search for %s", async (file) => {
  api.pick.mockResolvedValueOnce({ ...first, file });
  const highlights = new Map();
  vi.stubGlobal("CSS", { highlights });
  vi.stubGlobal("Highlight", class {});
  await act(async () => root.render(<App />));
  await click(".note-tab-new");
  await act(async () => {
    window.dispatchEvent(new KeyboardEvent("keydown", { ctrlKey: true, key: "f" }));
  });
  expect(query(".find input")).toBeTruthy();
  expect(query(".ygdria-search-bar")).toBeNull();
  await key("Escape");
  expect(query(".find")).toBeNull();
  expect(highlights.size).toBe(0);
});

// REQ-212
it("opens code from the tree and restores its language, readiness and contents on reload", async () => {
  const code = { root: first.root, file: "main.ts" };
  api.list.mockResolvedValueOnce(
    [first, code].map(({ file }) => ({ directory: false, name: file })),
  );
  await act(async () => root.render(<App />));
  await click(".note-tab-new");
  api.read.mockResolvedValueOnce("const x = 1;");
  await click('[aria-label="main.ts"]');
  expect(api.watch).toHaveBeenLastCalledWith(code);
  expect(query(".note-content-code .hljs-keyword").textContent).toBe("const");
  expect(query(".reader-status").textContent).toContain("TypeScript");
  expect(query(".outline-jump")).toBeNull();
  expect(query("[contenteditable=true]")).toBeNull();
  api.read.mockResolvedValueOnce("const x = 2;");
  await click('[title="' + tr("readerReload") + '"]');
  expect(query(".code-note-document pre").textContent).toBe("const x = 2;");
  await click('[title="' + tr("readerPdf") + '"]');
  expect(api.exportPdf).toHaveBeenCalledWith("main.ts");
  await click('[title="' + tr("readerBack") + '"]');
  expect(query(".reader-status").textContent).toContain("Markdown");
  expect(query("article h1").textContent).toBe(first.file);
});

// REQ-079、REQ-118
it("removes stale source on a binary reload and recovers when the file becomes text", async () => {
  api.pick.mockResolvedValueOnce({ ...first, file: "notes.txt" });
  await act(async () => root.render(<App />));
  await click(".note-tab-new");
  api.read.mockRejectedValueOnce(new Error("Expected UTF-8 text"));
  await click('[title="' + tr("readerReload") + '"]');
  expect(query('[role="alert"]').textContent).toBe(tr("readerUnsupported"));
  expect(query("article")).toBeNull();
  expect(query('[title="' + tr("readerPdf") + '"]').hasAttribute("disabled")).toBe(true);
  api.read.mockResolvedValueOnce("plain");
  await click('[title="' + tr("readerReload") + '"]');
  expect(query("article pre").textContent).toBe("plain");
  expect(query('[role="alert"]')).toBeNull();
});
