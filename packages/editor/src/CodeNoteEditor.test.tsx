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

it("keeps an unregistered language selected while rendering plain source", async () => {
  await render("const a = 1;", { language: "my-language" });
  expect(host.querySelector("select")?.value).toBe("my-language");
  expect(host.querySelector(".hljs-keyword")).toBeNull();
  await key("Enter");
  expect(save).toHaveBeenLastCalledWith(expect.any(String), "my-language");
});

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

it("rejects malformed language metadata at the save boundary", async () => {
  await render("original");
  await act(async () => {
    editor.commands.updateAttributes("codeBlock", { language: null });
  });
  expect(error).toHaveBeenCalledWith("invalid");
  expect(save).not.toHaveBeenCalled();
});
