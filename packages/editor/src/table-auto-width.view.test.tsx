// @vitest-environment happy-dom
import { afterEach, describe, expect, it } from "vitest";
import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { Editor } from "@tiptap/core";
import type { NoteContent } from "@ygdria/shared";
import { YgdriaEditor } from "./YgdriaEditor.js";

(globalThis as Record<string, unknown>).IS_REACT_ACT_ENVIRONMENT = true;

function tableDocument(): NoteContent {
  const cell = (type: "tableHeader" | "tableCell", text: string) => ({
    type,
    content: [{ type: "paragraph", content: [{ type: "text", text }] }],
  });
  return {
    type: "doc",
    content: [
      {
        type: "table",
        content: [
          {
            type: "tableRow",
            content: [cell("tableHeader", "name"), cell("tableHeader", "value")],
          },
          { type: "tableRow", content: [cell("tableCell", "a"), cell("tableCell", "b")] },
        ],
      },
    ],
  };
}

describe("auto table column widths", () => {
  let root: Root | undefined;
  let editor: Editor | undefined;

  afterEach(async () => {
    await act(async () => root?.unmount());
    root = undefined;
    editor = undefined;
    document.body.innerHTML = "";
  });

  async function mount(props: Partial<ComponentProps<typeof YgdriaEditor>> = {}) {
    const host = document.createElement("div");
    document.body.appendChild(host);
    root = createRoot(host);
    await act(async () =>
      root!.render(
        <YgdriaEditor
          content={tableDocument()}
          locale="en"
          onEditorReady={(ready) => {
            editor = ready;
          }}
          {...props}
        />,
      ),
    );
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 32));
    });
    return host;
  }

  function columns(host: HTMLElement): HTMLElement[] {
    return Array.from(host.querySelectorAll<HTMLElement>("table > colgroup > col"));
  }

  it("sizes columns from their content without storing widths", async () => {
    const host = await mount();
    const widths = columns(host).map((column) => column.style.width);
    expect(widths).toHaveLength(2);
    expect(widths.every((width) => /^\d+px$/.test(width))).toBe(true);
    const table = host.querySelector("table");
    expect(table?.style.width).toMatch(/^\d+px$/);

    // The document keeps no colwidth, so Markdown export stays GFM.
    let stored: unknown = null;
    editor?.state.doc.descendants((node) => {
      if (node.type.name === "tableHeader" || node.type.name === "tableCell") {
        if (node.attrs.colwidth) stored = node.attrs.colwidth;
      }
      return true;
    });
    expect(stored).toBeNull();
  });

  it("leaves an explicit width untouched", async () => {
    const document: NoteContent = {
      type: "doc",
      content: [
        {
          type: "table",
          content: [
            {
              type: "tableRow",
              content: [
                {
                  type: "tableHeader",
                  attrs: { colwidth: [180] },
                  content: [{ type: "paragraph", content: [{ type: "text", text: "name" }] }],
                },
                {
                  type: "tableHeader",
                  attrs: { colwidth: [240] },
                  content: [{ type: "paragraph", content: [{ type: "text", text: "value" }] }],
                },
              ],
            },
          ],
        },
      ],
    };
    const host = await mount({ content: document });
    const widths = columns(host).map((column) => column.style.width);
    expect(widths).toEqual(["180px", "240px"]);
  });

  it("re-measures after the table content changes", async () => {
    const host = await mount();
    const before = columns(host).map((column) => column.style.width);
    await act(async () => {
      editor?.commands.insertContentAt(3, "a much longer heading");
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 32));
    });
    const after = columns(host).map((column) => column.style.width);
    expect(after[0]).not.toBe(before[0]);
  });
});
