// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { Editor, type JSONContent } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import TaskList from "@tiptap/extension-task-list";
import TaskItem from "@tiptap/extension-task-item";
import { ListContinuity } from "./list-continuity.js";

function createListEditor(content: JSONContent) {
  return new Editor({
    extensions: [
      StarterKit.configure({ codeBlock: false, link: false, underline: false }),
      ListContinuity,
      TaskList,
      TaskItem.configure({ nested: true }),
    ],
    content,
  });
}

function pressBackspace(editor: Editor) {
  const event = new KeyboardEvent("keydown", { key: "Backspace", bubbles: true, cancelable: true });
  editor.view.dom.dispatchEvent(event);
}

describe("ListContinuity", () => {
  // REQ-117
  it("deletes an empty middle bullet item on Backspace without splitting the list", () => {
    const editor = createListEditor({
      type: "doc",
      content: [
        {
          type: "bulletList",
          content: [
            { type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: "first" }] }] },
            { type: "listItem", content: [{ type: "paragraph" }] },
            { type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: "third" }] }] },
          ],
        },
      ],
    });
    try {
      // Place cursor inside the empty second item's paragraph.
      let secondItemParaPos = -1;
      editor.state.doc.descendants((node, pos) => {
        if (node.type.name === "paragraph" && node.content.size === 0) {
          secondItemParaPos = pos + 1;
          return false;
        }
        return true;
      });
      editor.commands.setTextSelection(secondItemParaPos);
      pressBackspace(editor);

      expect(editor.state.doc.firstChild?.type.name).toBe("bulletList");
      const list = editor.state.doc.firstChild!;
      expect(list.type.name).toBe("bulletList");
      expect(list.childCount).toBe(2);
      expect(list.child(0).textContent).toBe("first");
      expect(list.child(1).textContent).toBe("third");
      // Cursor moves to the end of the previous item ("first").
      expect(editor.state.selection.$from.parent.textContent).toBe("first");
      expect(editor.state.selection.$from.parentOffset).toBe(5);
    } finally {
      editor.destroy();
    }
  });

  // REQ-117
  it("deletes an empty middle task item on Backspace without splitting the task list", () => {
    const editor = createListEditor({
      type: "doc",
      content: [
        {
          type: "taskList",
          content: [
            { type: "taskItem", attrs: { checked: false }, content: [{ type: "paragraph", content: [{ type: "text", text: "a" }] }] },
            { type: "taskItem", attrs: { checked: false }, content: [{ type: "paragraph" }] },
            { type: "taskItem", attrs: { checked: true }, content: [{ type: "paragraph", content: [{ type: "text", text: "c" }] }] },
          ],
        },
      ],
    });
    try {
      let emptyParaPos = -1;
      editor.state.doc.descendants((node, pos) => {
        if (node.type.name === "paragraph" && node.content.size === 0) {
          emptyParaPos = pos + 1;
          return false;
        }
        return true;
      });
      editor.commands.setTextSelection(emptyParaPos);
      pressBackspace(editor);

      expect(editor.state.doc.firstChild?.type.name).toBe("taskList");
      const list = editor.state.doc.firstChild!;
      expect(list.type.name).toBe("taskList");
      expect(list.childCount).toBe(2);
      expect(list.child(0).textContent).toBe("a");
      expect(list.child(1).textContent).toBe("c");
    } finally {
      editor.destroy();
    }
  });

  // REQ-117
  it("still lifts the last empty item out of a list on Backspace", () => {
    const editor = createListEditor({
      type: "doc",
      content: [
        {
          type: "bulletList",
          content: [
            { type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: "first" }] }] },
            { type: "listItem", content: [{ type: "paragraph" }] },
          ],
        },
      ],
    });
    try {
      let emptyParaPos = -1;
      editor.state.doc.descendants((node, pos) => {
        if (node.type.name === "paragraph" && node.content.size === 0) {
          emptyParaPos = pos + 1;
          return false;
        }
        return true;
      });
      editor.commands.setTextSelection(emptyParaPos);
      pressBackspace(editor);

      expect(editor.state.doc.child(0).type.name).toBe("bulletList");
      expect(editor.state.doc.child(0).childCount).toBe(1);
      expect(editor.state.doc.child(1).type.name).toBe("paragraph");
    } finally {
      editor.destroy();
    }
  });

  // REQ-117
  it("merges adjacent compatible lists when the separator between them is deleted", () => {
    const editor = createListEditor({
      type: "doc",
      content: [
        {
          type: "orderedList",
          content: [
            { type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: "one" }] }] },
          ],
        },
        { type: "paragraph" },
        {
          type: "orderedList",
          content: [
            { type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: "two" }] }] },
          ],
        },
      ],
    });
    try {
      const separatorPos = editor.state.doc.child(0).nodeSize;
      const separatorEnd = separatorPos + editor.state.doc.child(1).nodeSize;
      editor.view.dispatch(editor.state.tr.delete(separatorPos, separatorEnd));

      expect(editor.state.doc.firstChild?.type.name).toBe("orderedList");
      const merged = editor.state.doc.firstChild!;
      expect(merged.type.name).toBe("orderedList");
      expect(merged.childCount).toBe(2);
      expect(merged.child(0).textContent).toBe("one");
      expect(merged.child(1).textContent).toBe("two");
    } finally {
      editor.destroy();
    }
  });

  // REQ-151
  it("does not merge adjacent lists of different types", () => {
    const editor = createListEditor({
      type: "doc",
      content: [
        {
          type: "bulletList",
          content: [
            { type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: "bullet" }] }] },
          ],
        },
        { type: "paragraph" },
        {
          type: "orderedList",
          content: [
            { type: "listItem", content: [{ type: "paragraph", content: [{ type: "text", text: "ordered" }] }] },
          ],
        },
      ],
    });
    try {
      const separatorPos = editor.state.doc.child(0).nodeSize;
      const separatorEnd = separatorPos + editor.state.doc.child(1).nodeSize;
      editor.view.dispatch(editor.state.tr.delete(separatorPos, separatorEnd));

      expect(editor.state.doc.child(0).type.name).toBe("bulletList");
      expect(editor.state.doc.child(1).type.name).toBe("orderedList");
    } finally {
      editor.destroy();
    }
  });
});
