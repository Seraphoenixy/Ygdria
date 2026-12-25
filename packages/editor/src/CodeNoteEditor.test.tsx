// @vitest-environment happy-dom
import { afterEach, expect, it, vi } from "vitest";
import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { Editor } from "@tiptap/core";
import { CodeNoteEditor } from "./CodeNoteEditor.js";
import { EDITOR_OPEN_SEARCH_EVENT } from "./search-events.js";

let root: Root | undefined;
let editor: Editor;
const save = vi.fn();
const error = vi.fn();
const host = document.createElement("div");

async function render(code = "", props: Partial<ComponentProps<typeof CodeNoteEditor>> = {}) {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  if (!root) root = createRoot(document.body.appendChild(host));
  await act(async () =>
    root!.render(
      <CodeNoteEditor
        code={code}
        language="javascript"
        locale="en"
        onChange={save}
        onEditorReady={(value) => {
          editor = value;
        }}
        onError={error}
        {...props}
      />,
    ),
  );
}

afterEach(async () => {
  await act(async () => root?.unmount());
  root = undefined;
  host.remove();
  host.classList.remove("document-scroll");
  vi.restoreAllMocks();
  vi.clearAllMocks();
  vi.unstubAllGlobals();
});

async function key(key: string, ctrlKey = false, shiftKey = false) {
  await act(async () => {
    editor.view.dom.dispatchEvent(
      new KeyboardEvent("keydown", {
        key,
        ctrlKey,
        shiftKey,
        cancelable: true,
        bubbles: true,
      }),
    );
  });
}

async function paste(plain: string, html: string, file = false) {
  const data = new DataTransfer();
  if (plain) data.setData("text/plain", plain);
  if (html) data.setData("text/html", html);
  if (file) data.items.add(new File(["png"], "image.png", { type: "image/png" }));
  await act(async () => {
    editor.view.dom.dispatchEvent(
      new ClipboardEvent("paste", {
        clipboardData: data,
        bubbles: true,
        cancelable: true,
      }),
    );
  });
}

function check(code: string, language = "javascript") {
  const doc = editor.state.doc;
  doc.check();
  expect(doc.childCount).toBe(1);
  expect(doc.firstChild?.type.name).toBe("codeBlock");
  expect(doc.firstChild?.attrs.language).toBe(language);
  expect(doc.textContent).toBe(code);
  expect(error).not.toHaveBeenCalled();
}

// REQ-019
it("allows only one source block with unmarked text", async () => {
  await render();
  expect(Object.keys(editor.schema.nodes).sort()).toEqual(["codeBlock", "doc", "text"]);
  expect(Object.keys(editor.schema.marks)).toEqual([]);
  const block = editor.state.doc.firstChild!;
  expect(() => editor.schema.topNodeType.createChecked(null, [block, block])).toThrow();
  expect(() => editor.schema.topNodeType.createChecked()).toThrow();
  await key("Backspace");
  await key("ArrowUp");
  await key("ArrowDown");
  check("");
  for (let i = 0; i < 4; i++) await key("Enter");
  check("\n\n\n\n");
  await key("a", true);
  await key("Backspace");
  check("");
  expect(save).toHaveBeenLastCalledWith("", "javascript");
});

// REQ-019
it("bounds the gutter for a large converted note and keeps every source line editable", async () => {
  const source =
    "x".repeat(146205) + "\n" + ("a".repeat(36) + "\n").repeat(34757) + "z".repeat(27282);
  host.classList.add("document-scroll");
  const writeClipboardText = vi.fn().mockResolvedValue(undefined);
  await render(source, { readOnly: true, writeClipboardText });
  const gutter = host.querySelector<HTMLElement>(".ygdria-code-block-gutter")!;
  expect(source.split("\n")).toHaveLength(34759);
  expect(gutter.childElementCount).toBe(1);
  expect(gutter.hidden).toBe(false);
  const pre = host.querySelector("pre")!;
  expect(pre.textContent).toBe(source);
  expect(host.querySelector(".hljs-keyword")).toBeNull();
  const height = parseFloat(pre.style.lineHeight);
  expect(height).toBeGreaterThan(0);
  const measure = vi.spyOn(pre, "getClientRects");
  let top = 0;
  vi.spyOn(gutter, "getBoundingClientRect").mockImplementation(
    () => new DOMRect(0, top, 80, 34759 * height),
  );
  const scroll = async () => {
    await act(async () => {
      host.dispatchEvent(new Event("scroll"));
      await new Promise(requestAnimationFrame);
    });
    return gutter.textContent!.trim().split("\n");
  };
  const first = await scroll();
  expect(first[0]).toBe("1");
  expect(first.length).toBeLessThan(200);
  top = window.innerHeight - 34759 * height;
  expect((await scroll()).at(-1)).toBe("34759");
  expect(measure).not.toHaveBeenCalled();
  await act(async () => host.querySelector<HTMLButtonElement>(".reader-copy")!.click());
  expect(writeClipboardText).toHaveBeenCalledExactlyOnceWith(source);
  expect(save).not.toHaveBeenCalled();
  await render(source, { readOnly: false });
  expect(host.querySelector("pre")).toBe(pre);
  await act(async () => {
    editor.commands.insertContentAt(source.length + 1, "\nend");
  });
  check(source + "\nend");
  expect((await scroll()).at(-1)).toBe("34760");
  await render("small\nnote");
  expect(host.querySelectorAll(".ygdria-code-block-gutter span")).toHaveLength(2);
  expect(host.querySelector("pre")!.style.lineHeight).toBe("");
}, 15000);

// REQ-019
it("uses fixed lines beyond either limit and restores wrapped rows for smaller input", async () => {
  const layout = () => host.querySelector(".ygdria-code-block-body")!.classList;
  await render("一".repeat(34134), { readOnly: true });
  expect(layout().contains("is-fixed-lines")).toBe(true);
  await render("a\n".repeat(10000), { readOnly: true });
  expect(layout().contains("is-fixed-lines")).toBe(true);
  await render("x".repeat(102400), { readOnly: true, language: "plaintext" });
  expect(layout().contains("is-fixed-lines")).toBe(false);
  expect(save).not.toHaveBeenCalled();
});

// REQ-117
it("indents selected lines, outdents and supports undo and redo", async () => {
  await render("one\ntwo");
  await key("a", true);
  await key("Tab");
  check("    one\n    two");
  await key("Tab", false, true);
  check("one\ntwo");
  await key("a", true);
  await key("Delete");
  check("");
  await key("z", true);
  check("one\ntwo");
  await key("y", true);
  check("");
});

// REQ-019
it("pastes literal text and HTML-only lines, ignoring files and drops", async () => {
  await render();
  await paste("<b>keep</b>\r\n  next\n", "<p>ignore</p>");
  await paste("", "<p><b>A</b></p><p>B<br>C</p>");
  check("<b>keep</b>\n  next\nA\nB\nC");
  const writes = save.mock.calls.length;
  await paste("", "", true);
  await paste("", '<img src="other">');
  const drop = new Event("drop", { bubbles: true, cancelable: true });
  editor.view.dom.dispatchEvent(drop);
  expect(drop.defaultPrevented).toBe(true);
  expect(save).toHaveBeenCalledTimes(writes);
});

// REQ-019
it("uses the clipboard adapter for literal paste and full source copy", async () => {
  const source = "<tag>\n  value\n";
  const writeClipboardText = vi.fn().mockResolvedValue(undefined);
  await render("", { readClipboardText: async () => source, writeClipboardText });
  await key("V", true, true);
  check(source);
  await act(async () =>
    host.querySelector<HTMLButtonElement>(".ygdria-code-block-actions button")!.click(),
  );
  expect(writeClipboardText).toHaveBeenCalledExactlyOnceWith(source);
});

// REQ-019
it("keeps an unregistered language selected while rendering plain source", async () => {
  await render("const a = 1;", { language: "my-language" });
  expect(host.querySelector("select")?.value).toBe("my-language");
  expect(host.querySelector(".hljs-keyword")).toBeNull();
  await key("Enter");
  expect(save).toHaveBeenLastCalledWith(expect.any(String), "my-language");
});

// REQ-019
it("changes syntax highlighting without replacing the editor or its selection", async () => {
  const code = "const value = 42;";
  await render(code, { language: "plaintext" });
  const current = editor;
  expect(host.querySelector(".hljs-keyword")).toBeNull();
  await act(async () => {
    editor.commands.setTextSelection({ from: 2, to: 5 });
  });
  const combo = host.querySelector("select")!;
  await act(async () => {
    combo.value = "typescript";
    combo.dispatchEvent(new Event("change", { bubbles: true }));
  });
  expect(save).toHaveBeenCalledExactlyOnceWith(code, "typescript");
  await render(code, { language: "typescript" });
  expect(editor).toBe(current);
  expect(editor.state.selection).toMatchObject({ from: 2, to: 5 });
  check(code, "typescript");
  await vi.waitFor(() => expect(host.querySelector(".hljs-keyword")?.textContent).toBe("const"));
  await render(code, { language: "plaintext" });
  await vi.waitFor(() => expect(host.querySelector(".hljs-keyword")).toBeNull());
  expect(save).toHaveBeenCalledOnce();
});

// REQ-117
it("supports search and replacement and applies external refreshes without writing", async () => {
  await render("a a", { readOnly: true });
  await act(async () => {
    window.dispatchEvent(new Event(EDITOR_OPEN_SEARCH_EVENT));
    editor.commands.setSearchTerm("a");
    editor.commands.replaceAll("b");
  });
  expect(host.querySelector(".ygdria-search-bar")).not.toBeNull();
  check("a a");
  await render("x x", { readOnly: false });
  check("x x");
  expect(save).not.toHaveBeenCalled();
  await act(async () => {
    editor.commands.setSearchTerm("x");
    editor.commands.replaceAll("y");
  });
  check("y y");
  expect(save).toHaveBeenCalledExactlyOnceWith("y y", "javascript");
});

// REQ-019
it("rejects malformed language metadata at the save boundary", async () => {
  await render("original");
  await act(async () => {
    editor.commands.updateAttributes("codeBlock", { language: null });
  });
  expect(error).toHaveBeenCalledWith("invalid");
  expect(save).not.toHaveBeenCalled();
});

// REQ-019
it("5000 行短代码调整宽度时仅生成视口行号", async () => {
  await render("x\n".repeat(4999), { readOnly: true, language: "plaintext" });
  const measure = vi.spyOn(host.querySelector("pre")!, "getClientRects");
  await act(async () => {
    window.dispatchEvent(new Event("resize"));
    await new Promise(requestAnimationFrame);
  });
  expect(host.querySelectorAll(".ygdria-code-block-gutter span")).toHaveLength(1);
  expect(
    host.querySelector(".ygdria-code-block-gutter")!.textContent!.split("\n").length,
  ).toBeLessThan(200);
  expect(measure).not.toHaveBeenCalled();
});

// REQ-019
it("选区移动不重新遍历文档查找代码块", async () => {
  await render("const answer = 42;");
  const scan = vi.spyOn(editor.state.doc, "descendants");
  await act(async () => {
    editor.commands.setTextSelection(5);
  });
  expect(scan).not.toHaveBeenCalled();
});

// REQ-019、REQ-021
it("原生高亮跟随固定行滚动，下一处不拆分源码，关闭后清理范围", async () => {
  const highlights = new Map<string, Set<Range>>();
  vi.stubGlobal("Highlight", Set);
  vi.stubGlobal("CSS", { ...CSS, highlights });
  host.classList.add("document-scroll");
  await render("abc\n".repeat(5000), { readOnly: true, language: "plaintext" });
  const pre = host.querySelector("pre")!;
  const original = pre.textContent;
  vi.spyOn(host, "getBoundingClientRect").mockReturnValue(new DOMRect(0, 0, 720, 480));
  vi.spyOn(pre, "getBoundingClientRect").mockReturnValue(new DOMRect(0, -24000, 720, 120024));
  await act(async () => {
    editor.commands.setSearchTerm("abc");
    host.dispatchEvent(new Event("scroll"));
    await new Promise(requestAnimationFrame);
  });
  const ranges = () => [...highlights.get("ygdria-matches")!];
  expect(ranges().some((range) => range.startOffset === 4000)).toBe(true);
  expect(ranges().length).toBeLessThanOrEqual(512);
  await act(async () => {
    editor.commands.searchNext();
  });
  expect([...highlights.get("ygdria-current")!][0].toString()).toBe("abc");
  expect(pre.textContent).toBe(original);
  expect(pre.querySelector(".ygdria-search-current")).toBeNull();
  await act(async () => {
    editor.commands.clearSearch();
  });
  expect(highlights.size).toBe(0);
});
