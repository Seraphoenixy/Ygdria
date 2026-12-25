import type { Editor } from "@tiptap/core";

export type CopiedFormat = {
  bold: boolean;
  italic: boolean;
  underline: boolean;
  strike: boolean;
  code: boolean;
  redacted: boolean;
  color: string;
  highlight: string;
  headingLevel?: number;
  align: "left" | "center" | "right" | "justify";
  block: "paragraph" | "bulletList" | "orderedList" | "taskList" | "blockquote" | "codeBlock";
  includeBlock: boolean;
  persistent?: boolean;
};

type WordSegment = {
  segment: string;
  index: number;
  isWordLike?: boolean;
};

function findWordBoundsFallback(text: string, offset: number): { start: number; end: number } | null {
  const isWord = (character: string) => /[\p{L}\p{N}_]/u.test(character);
  let start = offset;
  let end = offset;
  while (start > 0 && isWord(text[start - 1] ?? "")) start -= 1;
  while (end < text.length && isWord(text[end] ?? "")) end += 1;
  return start === end ? null : { start, end };
}

/**
 * Finds the word span containing `offset` inside a single block's plain text.
 * Uses `Intl.Segmenter` so Chinese/CJK text segments at word boundaries rather
 * than treating an entire continuous run of characters as one word.
 */
export function findWordOffsetsInText(text: string, offset: number): { start: number; end: number } {
  if (!text) return { start: 0, end: 0 };
  const clampedOffset = Math.max(0, Math.min(text.length, offset));

  if (typeof Intl !== "undefined" && typeof Intl.Segmenter === "function") {
    const segmenter = new Intl.Segmenter("zh-CN", { granularity: "word" });
    const segments = Array.from(segmenter.segment(text)) as WordSegment[];

    // Prefer the word segment strictly enclosing the cursor, or touching it on the right/left.
    const containing = segments.find(
      (item) =>
        item.isWordLike &&
        clampedOffset > item.index &&
        clampedOffset < item.index + item.segment.length,
    );
    if (containing) {
      return { start: containing.index, end: containing.index + containing.segment.length };
    }

    const touching = segments.find(
      (item) =>
        item.isWordLike &&
        (clampedOffset === item.index || clampedOffset === item.index + item.segment.length),
    );
    if (touching) {
      return { start: touching.index, end: touching.index + touching.segment.length };
    }

    return { start: 0, end: text.length };
  }

  return findWordBoundsFallback(text, clampedOffset) ?? { start: 0, end: text.length };
}

export function shouldIncludeBlockFormat(editor: Editor): boolean {
  const { selection } = editor.state;
  if (selection.empty) return true;
  const $from = selection.$from;
  const $to = selection.$to;
  if (!$from.sameParent($to)) return true;
  return selection.from <= $from.start() && selection.to >= $to.end();
}

export function captureFormatFromEditor(
  editor: Editor,
  state: {
    isBold: boolean;
    isItalic: boolean;
    isUnderline: boolean;
    isStrike: boolean;
    isCode: boolean;
    isRedacted: boolean;
    color: string;
    highlight: string;
    headingLevel?: number;
    align: string;
    isBulletList: boolean;
    isOrderedList: boolean;
    isTaskList: boolean;
    isBlockquote: boolean;
    isCodeBlock: boolean;
  },
  persistent = false,
): CopiedFormat {
  return {
    bold: state.isBold,
    italic: state.isItalic,
    underline: state.isUnderline,
    strike: state.isStrike,
    code: state.isCode,
    redacted: state.isRedacted,
    color: state.color,
    highlight: state.highlight,
    headingLevel: state.headingLevel,
    align: state.align as CopiedFormat["align"],
    block: state.isBulletList
      ? "bulletList"
      : state.isOrderedList
        ? "orderedList"
        : state.isTaskList
          ? "taskList"
          : state.isBlockquote
            ? "blockquote"
            : state.isCodeBlock
              ? "codeBlock"
              : "paragraph",
    includeBlock: shouldIncludeBlockFormat(editor),
    persistent,
  };
}

export function applyCopiedFormat(editor: Editor, formatPainter: CopiedFormat): void {
  const selection = editor.state.selection;
  const ranges = selection.ranges
    .map((range) => ({
      from: Math.min(range.$from.pos, range.$to.pos),
      to: Math.max(range.$from.pos, range.$to.pos),
    }))
    .flatMap((range) => {
      if (range.from !== range.to) return [range];
      const $pos = editor.state.doc.resolve(range.from);
      const text = $pos.parent.textContent;
      const offset = $pos.parentOffset;
      const word = findWordOffsetsInText(text, offset);
      const blockStart = $pos.start();
      return [{ from: blockStart + word.start, to: blockStart + word.end }];
    });

  if (!ranges.length) return;

  for (const range of ranges) {
    const chain = editor.chain().focus().setTextSelection(range).unsetAllMarks();
    if (formatPainter.bold) chain.setBold();
    if (formatPainter.italic) chain.setItalic();
    if (formatPainter.underline) chain.setUnderline();
    if (formatPainter.strike) chain.setStrike();
    if (formatPainter.code) chain.setCode();
    if (formatPainter.redacted) chain.setMark("redacted");
    if (formatPainter.color) chain.setColor(formatPainter.color);
    if (formatPainter.highlight) chain.setHighlight({ color: formatPainter.highlight });

    const applyBlock = formatPainter.includeBlock || range.from === range.to;
    if (applyBlock) {
      chain.clearNodes().setParagraph();
      if (formatPainter.headingLevel) {
        chain.setHeading({ level: formatPainter.headingLevel as 1 | 2 | 3 | 4 | 5 | 6 });
      }
      if (formatPainter.block === "bulletList") chain.toggleBulletList();
      if (formatPainter.block === "orderedList") chain.toggleOrderedList();
      if (formatPainter.block === "taskList") chain.toggleTaskList();
      if (formatPainter.block === "blockquote") chain.toggleBlockquote();
      if (formatPainter.block === "codeBlock") chain.toggleCodeBlock();
      chain.setTextAlign(formatPainter.align);
    }

    chain.run();
  }
}
