// @vitest-environment happy-dom
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, type ComponentProps } from "react";
import { createRoot, type Root } from "react-dom/client";
import type { Editor } from "@tiptap/core";
import type { NoteContent } from "@ygdria/document";
import { YgdriaEditor } from "./YgdriaEditor.js";
import { resetTableWidths } from "./table-actions.js";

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

  // REQ-020
  it("clears all stored widths in the selected table in one undoable change", async () => {
    const fixed = {
      type: "table",
      content: [
        {
          type: "tableRow",
          content: [
            {
              type: "tableHeader",
              attrs: { colspan: 2, colwidth: [180, 240] },
              content: [{ type: "paragraph" }],
            },
          ],
        },
        {
          type: "tableRow",
          content: [180, 240].map((width) => ({
            type: "tableCell",
            attrs: { colwidth: [width] },
            content: [{ type: "paragraph" }],
          })),
        },
      ],
    };
    const host = await mount({
      content: { type: "doc", content: [fixed, fixed, { type: "paragraph" }] },
    });
    const before = editor!.state.doc;
    const selection = editor!.state.selection.toJSON();
    await act(async () => {
      resetTableWidths(editor);
      await new Promise((resolve) => setTimeout(resolve, 32));
    });
    const after = editor!.state.doc;
    expect(after.child(1).eq(before.child(1))).toBe(true);
    expect(after.child(0).firstChild!.firstChild!.attrs.colspan).toBe(2);
    after.child(0).forEach((row) => row.forEach((cell) => expect(cell.attrs.colwidth).toBeNull()));
    expect(editor!.state.selection.toJSON()).toEqual(selection);
    expect(columns(host)[0].style.width).not.toBe("180px");
    await act(async () => {
      editor!.commands.undo();
    });
    expect(editor!.state.doc.toJSON()).toEqual(before.toJSON());
  });

  // REQ-020
  it("pins the label row below a merged title and opens a read-only snapshot", async () => {
    const table = {
      type: "table",
      content: [
        {
          type: "tableRow",
          content: [
            {
              type: "tableHeader",
              attrs: { colspan: 2, colwidth: [140, 220] },
              content: [{ type: "paragraph" }],
            },
          ],
        },
        ...["label", "body"].map((text) => ({
          type: "tableRow",
          content: [140, 220].map((width) => ({
            type: "tableCell",
            attrs: { colwidth: [width] },
            content: [{ type: "paragraph", content: [{ type: "text", text }] }],
          })),
        })),
      ],
    };
    const onSave = vi.fn();
    const host = await mount({
      content: { type: "doc", content: [table] },
      readOnly: true,
      onSave,
    });
    const before = editor!.state.doc;
    const header = host.querySelector<HTMLButtonElement>('[data-table-action="freezeHeader"]')!;
    expect(host.querySelector("[data-table-header]")).toBe(host.querySelectorAll("tr")[1]);
    expect(header.textContent).toBe("Freeze header");
    header.click();
    expect(header.getAttribute("aria-pressed")).toBe("false");
    expect(host.querySelector("[data-table-header]")).toBeNull();
    resetTableWidths(editor);
    await act(async () => {
      host.querySelector<HTMLButtonElement>('[data-table-action="expandTable"]')!.click();
    });
    const dialog = document.querySelector<HTMLDialogElement>("dialog[open]")!;
    expect(dialog.querySelector(".ygdria-editor")?.getAttribute("contenteditable")).toBe("false");
    expect(dialog.textContent).toContain("body");
    await act(async () => {
      dialog.querySelector<HTMLButtonElement>("header button")!.click();
    });
    expect(document.querySelector("dialog[open]")).toBeNull();
    expect(editor!.state.doc.toJSON()).toEqual(before.toJSON());
    expect(onSave).not.toHaveBeenCalled();
  });

  // REQ-020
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

  // REQ-020、REQ-150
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

  // REQ-150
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
