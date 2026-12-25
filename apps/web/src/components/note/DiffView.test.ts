import { describe, expect, it } from "vitest";
import { revertHunk, buildHunks, lcsDiff, linesFromContent } from "./DiffView.js";

function doc(...paragraphs: string[]) {
  return {
    type: "doc",
    content: paragraphs.map((text) =>
      text ? { type: "paragraph", content: [{ type: "text", text }] } : { type: "paragraph" },
    ),
  };
}

describe("linesFromContent", () => {
  // REQ-055
  it("keeps one line per visual line for a string (code notes)", () => {
    expect(linesFromContent("a\nb")).toEqual(["a", "b"]);
  });

  // REQ-055
  it("returns no lines for absent content", () => {
    expect(linesFromContent(undefined)).toEqual([]);
    expect(linesFromContent(null)).toEqual([]);
  });

  // REQ-055
  it("joins inline text nodes of one paragraph into a single line", () => {
    const rich = {
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "Hello " },
            { type: "text", marks: [{ type: "bold" }], text: "world" },
          ],
        },
      ],
    };
    expect(linesFromContent(rich)).toEqual(["Hello **world**"]);
  });

  // REQ-055
  it("splits code blocks and hard breaks into real lines", () => {
    const rich = {
      type: "doc",
      content: [
        { type: "codeBlock", content: [{ type: "text", text: "const a = 1;\nconst b = 2;" }] },
        { type: "paragraph", content: [{ type: "text", text: "行1" }, { type: "hardBreak" }, { type: "text", text: "行2" }] },
      ],
    };
    const lines = linesFromContent(rich);
    expect(lines).toContain("const a = 1;");
    expect(lines).toContain("const b = 2;");
    expect(lines).toContain("行1");
    expect(lines).toContain("行2");
  });

  // REQ-055
  it("separates paragraphs so an inline edit does not swallow the block boundary", () => {
    const before = doc("first", "second");
    const after = {
      type: "doc",
      content: [
        { type: "paragraph", content: [{ type: "text", text: "first" }, { type: "hardBreak" }, { type: "text", text: "second" }] },
      ],
    };
    expect(linesFromContent(before)).toEqual(["first", "", "second"]);
    expect(linesFromContent(after)).toEqual(["first", "second"]);
  });

  // REQ-055
  it("renders empty paragraphs as empty diff lines, not HTML fallbacks", () => {
    expect(linesFromContent(doc("above", "", "below"))).toEqual(["above", "", "", "", "below"]);
  });
});

describe("lcsDiff + buildHunks", () => {
  // REQ-055
  it("produces one replacement hunk for a changed line", () => {
    const ops = lcsDiff(["a", "b", "c"], ["a", "B", "c"]);
    expect(ops).toEqual([
      { type: "equal", text: "a" },
      { type: "delete", text: "b" },
      { type: "insert", text: "B" },
      { type: "equal", text: "c" },
    ]);
    const hunks = buildHunks(ops);
    expect(hunks).toHaveLength(1);
    expect(hunks[0].oldStart).toBe(1);
    expect(hunks[0].lines.map((line) => line.type)).toEqual([
      "context",
      "removed",
      "added",
      "context",
    ]);
  });

  // REQ-055
  it("returns no hunks for identical content", () => {
    expect(buildHunks(lcsDiff(["a"], ["a"]))).toHaveLength(0);
  });
});

// REQ-051、REQ-055、REQ-092
it("差异按显式换行分行并保留代码中的字面标签", () => {
  const source = "<p>one<br>two</p>";
  const rich = {
    type: "doc",
    content: [
      { type: "codeBlock", content: [{ type: "text", text: source }] },
      {
        type: "paragraph",
        content: [
          { type: "text", marks: [{ type: "bold" }], text: "one" },
          { type: "hardBreak" },
          { type: "hardBreak" },
          { type: "text", text: "two" },
        ],
      },
    ],
  };
  expect(linesFromContent(rich)).toEqual(["```", source, "```", "", "**one**", "", "two"]);
  expect(linesFromContent(source + "  ")).toEqual([source + "  "]);
});

// REQ-055
it("比较 34759 行的分散修改并按原行号回退，整篇替换保留空行", () => {
  const original = Array.from({ length: 34759 }, (_, i) => String(i));
  const modified = original.slice();
  modified.splice(10, 1, "x", "");
  modified.splice(30000, 2, "y");
  const hunks = buildHunks(lcsDiff(original, modified));
  expect(hunks).toHaveLength(2);
  expect(hunks.reduceRight((lines, h) => revertHunk(lines, h).split("\n"), modified)).toEqual(
    original,
  );
  const all = original.map(() => "");
  const [h] = buildHunks(lcsDiff(original, all));
  expect(revertHunk(all, h)).toBe(original.join("\n"));
});
