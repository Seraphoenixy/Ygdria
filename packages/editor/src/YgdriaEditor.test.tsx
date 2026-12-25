// @vitest-environment happy-dom
import { Editor } from "@tiptap/core";
import { act } from "react";
import { createRoot } from "react-dom/client";
import { expect, it, vi } from "vitest";
import { YgdriaEditor } from "./YgdriaEditor.js";

// REQ-018、REQ-154
it("keeps untouched blocks and stable source while editing one formula in Markdown", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const save = vi.fn();
  const content = {
    type: "doc",
    content: [
      { type: "paragraph", content: [{ type: "mathInline", attrs: { formula: "x" } }] },
      {
        type: "paragraph",
        attrs: { textAlign: "left" },
        content: [
          { type: "text", text: "caption", marks: [{ type: "bold" }, { type: "italic" }] },
          { type: "hardBreak" },
        ],
      },
    ],
  };
  const render = (markdownView: boolean) =>
    act(async () => {
      root.render(<YgdriaEditor content={content} markdownView={markdownView} onSave={save} />);
    });
  try {
    await render(true);
    const area = host.querySelector("textarea")!;
    expect(area.value).toContain("$x$");
    const edited = area.value.replace("$x$", "$x^2$");
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
        area,
        edited,
      );
      area.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await render(false);
    expect(save).toHaveBeenCalledOnce();
    expect(save.mock.calls[0][0].content[1]).toEqual(content.content[1]);
    await render(true);
    expect(host.querySelector("textarea")!.value).toBe(edited);
    await render(false);
    expect(save).toHaveBeenCalledOnce();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.unstubAllGlobals();
  }
});

// REQ-048
it("keeps the editor view and undo history across workspace renders and locale changes", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const content = { type: "doc", content: [{ type: "paragraph" }] };
  const ready = vi.fn<(editor: Editor) => void>();
  const render = (locale: "en" | "zh-CN", readOnly: boolean) =>
    act(async () =>
      root.render(
        <YgdriaEditor
          documentId="note"
          content={content}
          locale={locale}
          readOnly={readOnly}
          onEditorReady={ready}
          onNavigateNote={vi.fn()}
          onUploadImage={vi.fn()}
          onSave={vi.fn()}
        />,
      ),
    );
  try {
    await render("en", true);
    const editor = ready.mock.calls[0][0];
    const options = vi.spyOn(editor, "setOptions");
    const update = vi.spyOn(editor.view, "updateState");
    for (let i = 0; i < 5; i++) await render("en", true);
    expect(options).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    await render("en", false);
    expect(editor.isEditable).toBe(true);
    await act(async () => {
      editor.commands.insertContent("draft");
    });
    const selection = editor.state.selection;
    options.mockClear();
    update.mockClear();
    await render("en", false);
    expect(options).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    await render("zh-CN", false);
    expect(ready).toHaveBeenCalledTimes(1);
    expect(editor.view.dom.lang).toBe("zh-CN");
    expect(editor.state.selection.eq(selection)).toBe(true);
    expect(editor.getText()).toBe("draft");
    await act(async () => {
      editor.commands.undo();
    });
    expect(editor.getText()).toBe("");
    await render("zh-CN", true);
    expect(editor.isEditable).toBe(false);
  } finally {
    await act(async () => root.unmount());
    host.remove();
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});

// REQ-116
it("loads the initial document once and still applies external refreshes and note switches", async () => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const host = document.body.appendChild(document.createElement("div"));
  const root = createRoot(host);
  const getJSON = vi.spyOn(Editor.prototype, "getJSON");
  const onSave = vi.fn();
  const render = (id: string, text: string, count: number, readOnly: boolean) =>
    act(async () => {
      const content = Array.from({ length: count }, () => ({
        type: "paragraph",
        content: [{ type: "text", text }],
      }));
      root.render(
        <YgdriaEditor
          documentId={id}
          content={{ type: "doc", content }}
          readOnly={readOnly}
          onSave={onSave}
        />,
      );
    });
  try {
    await render("a", "first", 300, true);
    expect(getJSON).not.toHaveBeenCalled();
    expect(host.querySelectorAll(".ygdria-deferred-layout .ygdria-editor > p")).toHaveLength(300);
    await render("a", "updated", 300, false);
    expect(host.querySelector(".ygdria-deferred-layout")).toBeNull();
    expect(host.querySelector("p")?.textContent).toBe("updated");
    await render("b", "next", 1, true);
    expect(host.querySelector(".ygdria-deferred-layout")).toBeNull();
    expect(host.querySelector(".ygdria-editor")?.textContent).toBe("next");
    expect(onSave).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    host.remove();
    getJSON.mockRestore();
    vi.unstubAllGlobals();
  }
});
