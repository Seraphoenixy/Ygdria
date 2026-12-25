// @vitest-environment happy-dom
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { describe, expect, it } from "vitest";
import { Redacted } from "./Redacted.js";
import {
  applyCopiedFormat,
  captureFormatFromEditor,
  findWordOffsetsInText,
  shouldIncludeBlockFormat,
} from "./format-painter.js";

function createTestEditor(content: Record<string, unknown>) {
  return new Editor({
    extensions: [StarterKit, Redacted],
    content,
  });
}

describe("format-painter", () => {
  // REQ-125
  it("segments Chinese words with Intl.Segmenter instead of selecting the whole run", () => {
    const text = "测试中文分词效果";
    const result = findWordOffsetsInText(text, 3);
    const selected = text.slice(result.start, result.end);
    expect(selected.length).toBeGreaterThan(0);
    expect(selected.length).toBeLessThan(text.length);
  });

  // REQ-125
  it("handles mixed Chinese and English word boundaries", () => {
    const text = "使用 TypeScript 开发";
    const result = findWordOffsetsInText(text, 6);
    expect(text.slice(result.start, result.end)).toBe("TypeScript");
  });

  // REQ-125
  it("only includes block formatting when selection is collapsed or covers the full block", () => {
    const editor = createTestEditor({
      type: "doc",
      content: [{ type: "paragraph", content: [{ type: "text", text: "Hello world" }] }],
    });
    try {
      // Partial inline selection inside a paragraph
      editor.commands.setTextSelection({ from: 2, to: 6 });
      expect(shouldIncludeBlockFormat(editor)).toBe(false);

      // Collapsed cursor
      editor.commands.setTextSelection(3);
      expect(shouldIncludeBlockFormat(editor)).toBe(true);

      // Full paragraph selection
      editor.commands.setTextSelection({ from: 1, to: 12 });
      expect(shouldIncludeBlockFormat(editor)).toBe(true);
    } finally {
      editor.destroy();
    }
  });

  // REQ-125
  it("preserves target block type when applying partial inline format including redacted", () => {
    const editor = createTestEditor({
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [{ type: "text", text: "secret", marks: [{ type: "bold" }, { type: "redacted" }] }],
        },
        {
          type: "heading",
          attrs: { level: 2 },
          content: [{ type: "text", text: "Target heading" }],
        },
      ],
    });
    try {
      // Select partial text inside first paragraph
      editor.commands.setTextSelection({ from: 2, to: 5 });
      const copied = captureFormatFromEditor(editor, {
        isBold: true,
        isItalic: false,
        isUnderline: false,
        isStrike: false,
        isCode: false,
        isRedacted: true,
        color: "",
        highlight: "",
        headingLevel: undefined,
        align: "left",
        isBulletList: false,
        isOrderedList: false,
        isTaskList: false,
        isBlockquote: false,
        isCodeBlock: false,
      });
      expect(copied.includeBlock).toBe(false);
      expect(copied.redacted).toBe(true);

      // Apply to a partial selection inside the H2 heading
      editor.commands.setTextSelection({ from: 10, to: 16 });
      applyCopiedFormat(editor, copied);

      const secondNode = editor.state.doc.child(1);
      expect(secondNode.type.name).toBe("heading");
      expect(secondNode.attrs.level).toBe(2);
      const hasRedacted = secondNode.content.content.some((node) =>
        node.marks.some((mark) => mark.type.name === "redacted"),
      );
      expect(hasRedacted).toBe(true);
    } finally {
      editor.destroy();
    }
  });
});
