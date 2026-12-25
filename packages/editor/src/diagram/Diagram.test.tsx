// @vitest-environment jsdom
import type { Editor } from "@tiptap/core";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { CodeNoteEditor } from "../CodeNoteEditor.js";
import { YgdriaEditor } from "../YgdriaEditor.js";
import { CodeBlockProvider } from "../code-block-host.js";
import { StaticDocument } from "../renderer.js";
import { StaticCodeBlock } from "../code-highlighting.js";
import { markdownToTiptap, tiptapToMarkdown } from "@ygdria/document/markdown";
import { preloadDiagram, renderDiagram } from "./renderDiagram.js";

vi.mock("./renderDiagram.js", () => ({ preloadDiagram: vi.fn(), renderDiagram: vi.fn() }));

const code = "flowchart TD\n    A --> B\n    B -->|retry| A";
const markdown = ["```mermaid", code, "```"].join("\n");
const image = { width: 120, height: 80, svg: '<svg xmlns="http://www.w3.org/2000/svg"/>' };
const save = vi.fn();
const copy = vi.fn().mockResolvedValue(undefined);
let root: Root;
let host: HTMLElement;
let editor: Editor;
const ready = (value: Editor) => {
  editor = value;
};
const find = (selector: string) => host.querySelector<HTMLElement>(selector)!;
const click = (selector: string) => act(async () => find(selector).click());
const showPreview = () => click(".diagram-switch button:first-child");

beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.mocked(renderDiagram).mockResolvedValue(image);
  vi.stubGlobal(
    "URL",
    class extends URL {
      static createObjectURL = vi.fn(() => "blob:test");
      static revokeObjectURL = vi.fn();
    },
  );
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  delete document.documentElement.dataset.theme;
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

// REQ-061
it("renders static previews without mounting a second editor and uses the host image policy", async () => {
  await act(async () =>
    root.render(<StaticDocument document={markdownToTiptap(markdown).document} />),
  );
  expect(find(".ProseMirror")).toBeNull();
  expect(find(".diagram-preview img").getAttribute("src")).toBe("blob:test");
  await act(async () =>
    root.render(
      <CodeBlockProvider imageMode="data" writeText={copy}>
        <StaticCodeBlock code={code} language="MERMAID" />
      </CodeBlockProvider>,
    ),
  );
  expect(find(".diagram-preview img").getAttribute("src")).toMatch(/^data:image\/svg\+xml/);
  await click(".reader-copy");
  expect(copy).toHaveBeenCalledExactlyOnceWith(code);
  expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:test");
});

// REQ-212
it("uses the same source toolbar and size limit for static code blocks", async () => {
  const source = "const a = 1;\n\nconst b = 2;";
  await act(async () =>
    root.render(
      <CodeBlockProvider writeText={copy}>
        <StaticCodeBlock code={source} language="js" />
      </CodeBlockProvider>,
    ),
  );
  expect(find(".hljs-keyword").textContent).toBe("const");
  expect(host.querySelectorAll(".ygdria-code-block-gutter span")).toHaveLength(3);
  await click(".reader-copy");
  expect(copy).toHaveBeenCalledExactlyOnceWith(source);
  await act(async () =>
    root.render(<StaticCodeBlock code={"x".repeat(102401)} language="mermaid" />),
  );
  expect(find(".is-large-plain pre")).toBeTruthy();
  expect(renderDiagram).not.toHaveBeenCalled();
});

// REQ-061、REQ-091、REQ-093
it("previews Markdown diagrams, copies the exact source and preserves the editable document", async () => {
  const content = markdownToTiptap(markdown).document;
  const render = (readOnly: boolean) =>
    act(async () =>
      root.render(
        <YgdriaEditor
          content={content}
          readOnly={readOnly}
          onSave={save}
          onEditorReady={ready}
          writeClipboardText={copy}
        />,
      ),
    );
  await render(true);
  expect(renderDiagram).toHaveBeenCalledWith(
    code,
    "light",
    content,
    expect.any(AbortSignal),
    "note",
  );
  expect(find(".diagram-preview img").getAttribute("src")).toBe("blob:test");
  expect(find(".ygdria-code-block-gutter span")).toBeNull();
  const pre = find("pre");
  const original = editor.getJSON();
  await click(".diagram-switch button:last-child");
  expect(find(".diagram").dataset.source).toBe("true");
  expect(pre.textContent).toBe(code);
  expect(host.querySelectorAll(".ygdria-code-block-gutter span")).toHaveLength(3);
  await click(".reader-copy");
  expect(copy).toHaveBeenCalledExactlyOnceWith(code);
  await showPreview();
  await act(async () => {
    await new Promise<void>((resolve) => {
      const observer = new MutationObserver(() => {
        observer.disconnect();
        resolve();
      });
      observer.observe(document.documentElement, { attributeFilter: ["data-theme"] });
      document.documentElement.dataset.theme = "dark";
    });
  });
  expect(renderDiagram).toHaveBeenLastCalledWith(
    code,
    "dark",
    content,
    expect.any(AbortSignal),
    "note",
  );
  await render(false);
  expect(find(".diagram").dataset.source).toBe("true");
  expect(find("pre")).toBe(pre);
  expect(editor.getJSON()).toEqual(original);
  expect(tiptapToMarkdown(original).markdown.trim()).toBe(markdown);
  expect(save).not.toHaveBeenCalled();
  expect(URL.revokeObjectURL).toHaveBeenCalledWith("blob:test");
});

// REQ-093
it("loads note diagrams only when nearby and reserves offscreen preloading for Reader", async () => {
  type Notify = (entries: Partial<IntersectionObserverEntry>[]) => void;
  const observers: Notify[] = [];
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(notify: Notify) {
        observers.push(notify);
      }
      observe() {}
      unobserve() {}
    },
  );
  const content = markdownToTiptap(
    ["# Section", markdown, "```mermaid", "x".repeat(102401), "```"].join("\n\n"),
  ).document;
  await act(async () => root.render(<YgdriaEditor content={content} readOnly />));
  expect(preloadDiagram).not.toHaveBeenCalled();
  expect(renderDiagram).not.toHaveBeenCalled();
  expect(observers).toHaveLength(1);
  await act(async () => {
    observers[0]([{ target: find("pre"), isIntersecting: true }]);
  });
  expect(renderDiagram).toHaveBeenCalledTimes(1);
  vi.clearAllMocks();
  await act(async () =>
    root.render(
      <CodeBlockProvider diagramMode="reader" imageMode="data">
        <YgdriaEditor content={content} readOnly />
      </CodeBlockProvider>,
    ),
  );
  expect(observers).toHaveLength(2);
  expect(preloadDiagram).toHaveBeenCalledExactlyOnceWith(code);
  expect(renderDiagram).not.toHaveBeenCalled();
  await act(async () => {
    observers[1]([{ target: find("pre"), isIntersecting: true }]);
  });
  expect(renderDiagram).toHaveBeenCalledExactlyOnceWith(
    code,
    "light",
    content,
    expect.any(AbortSignal),
    "reader",
  );
});

// REQ-093
it("switches a code note to Mermaid, recovers from invalid input and keeps undo history", async () => {
  await act(async () =>
    root.render(
      <CodeNoteEditor code={code} language="plaintext" onEditorReady={ready} onChange={save} />,
    ),
  );
  const pre = find("pre");
  const select = host.querySelector("select")!;
  await act(async () => {
    select.value = "mermaid";
    select.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(save).toHaveBeenLastCalledWith(code, "mermaid");
  expect(renderDiagram).not.toHaveBeenCalled();
  vi.mocked(renderDiagram).mockRejectedValueOnce(new Error("parse"));
  await showPreview();
  expect(find(".diagram small")).toBeTruthy();
  expect(find(".diagram").dataset.source).toBe("true");
  await act(async () => {
    editor.commands.insertContentAt(1, " ");
  });
  expect(save).toHaveBeenLastCalledWith(" " + code, "mermaid");
  await showPreview();
  expect(find(".diagram-preview img")).toBeTruthy();
  expect(find("pre")).toBe(pre);
  await click(".diagram-switch button:last-child");
  await act(async () => {
    editor.view.dom.dispatchEvent(
      new KeyboardEvent("keydown", { key: "z", ctrlKey: true, bubbles: true }),
    );
  });
  expect(editor.state.doc.textContent).toBe(code);
});

// REQ-048
it("keeps large blocks and ordinary Less in the source editor", async () => {
  for (const [language, source] of [
    ["less", "@gap: 12px;"],
    ["mermaid", "x".repeat(102401)],
  ]) {
    await act(async () =>
      root.render(<CodeNoteEditor code={source} language={language} readOnly />),
    );
    expect(find(".diagram")).toBeNull();
    expect(find("pre").textContent).toBe(source);
  }
  expect(renderDiagram).not.toHaveBeenCalled();
});
