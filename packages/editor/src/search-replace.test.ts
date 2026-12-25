// @vitest-environment happy-dom
import { Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { describe, it, expect } from "vitest";
import {
  SearchReplace,
  buildSearchRegex,
  computeMatches,
  escapeRegex,
  findMatchIndexInRange,
  findNextMatchIndex,
  findPrevMatchIndex,
  searchPluginKey,
} from "./search-replace.js";

// A minimal stand-in for a ProseMirror doc: a single text node at offset 0.
function fakeDoc(text: string) {
  return {
    descendants(cb: (node: any, pos: number) => void) {
      cb({ isText: true, text }, 0);
    },
  };
}

describe("escapeRegex", () => {
  // REQ-021
  it("escapes regex metacharacters", () => {
    expect(escapeRegex("a.b*c")).toBe("a\\.b\\*c");
  });
});

describe("buildSearchRegex", () => {
  // REQ-021
  it("is case-insensitive by default", () => {
    const re = buildSearchRegex("hello", { caseSensitive: false, wholeWord: false });
    expect(re.test("HELLO")).toBe(true);
  });

  // REQ-021
  it("respects case sensitivity", () => {
    const re = buildSearchRegex("hello", { caseSensitive: true, wholeWord: false });
    expect(re.test("HELLO")).toBe(false);
    expect(re.test("hello")).toBe(true);
  });

  // REQ-021
  it("whole-word matching excludes partial overlaps", () => {
    const re = buildSearchRegex("cat", { caseSensitive: false, wholeWord: true });
    expect(re.test("cat")).toBe(true);
    expect(re.test("category")).toBe(false);
    expect(re.test("a cat sat")).toBe(true);
  });

  // REQ-021
  it("treats CJK characters as word units", () => {
    const re = buildSearchRegex("苹果", { caseSensitive: false, wholeWord: true });
    expect(re.test("苹果")).toBe(true);
    re.lastIndex = 0;
    expect(re.test("红苹果")).toBe(true);
    expect(buildSearchRegex("文", {wholeWord:true,caseSensitive:false}).test("中文查找")).toBe(true);
  });
});

describe("computeMatches", () => {
  // REQ-153
  it("阅读查找排除遮盖文字，编辑查找仍可定位", () => {
    const doc = {descendants(fn: (node:unknown, pos:number)=>void) {
      fn({ isText: true, text: "hidden", marks: [{type:{name:"redacted"}}]}, 1);
    }};
    const options = {wholeWord:false,caseSensitive:false};
    expect(computeMatches(doc,"hidden",options,true)).toEqual([]);
    expect(computeMatches(doc,"hidden",options,false)).toHaveLength(1);
  });
  // REQ-021
  it("advances through consecutive text spans and references using document positions", () => {
    const doc = {
      descendants(visit: (node: unknown, pos: number) => void) {
        visit({ isText: true, text: "a" }, 1);
        visit({ isText: true, text: "babab" }, 2);
        visit({ type: { name: "noteReference" }, attrs: { title: "abab" }, nodeSize: 1 }, 7);
        visit({ isText: true, text: "a" }, 8);
        visit({ isText: true, text: "b" }, 9);
      },
    };
    expect(computeMatches(doc, "ab", {caseSensitive: true, wholeWord: false})).toEqual([
      {from:1,to:3}, {from:3,to:5}, {from:5,to:7},
      {from:7,to:8,node:true}, {from:7,to:8,node:true}, {from:8,to:10},
    ]);
  });

  // REQ-021
  it("returns all occurrences with correct offsets", () => {
    const matches = computeMatches(fakeDoc("hello world hello"), "hello", {
      caseSensitive: false,
      wholeWord: false,
    });
    expect(matches).toEqual([
      { from: 0, to: 5 },
      { from: 12, to: 17 },
    ]);
  });

  // REQ-021
  it("keeps Unicode case folding and offsets consistent with plain text search", () => {
    const options = { caseSensitive: false, wholeWord: false };
    expect(computeMatches(fakeDoc("İΣςσ"), "σ", options)).toEqual([
      { from: 1, to: 2 },
      { from: 2, to: 3 },
      { from: 3, to: 4 },
    ]);
    expect(computeMatches(fakeDoc("ſs"), "s", options)).toEqual([
      { from: 0, to: 1 },
      { from: 1, to: 2 },
    ]);
  });

  // REQ-021
  it("returns no matches for an empty term", () => {
    expect(computeMatches(fakeDoc("hello"), "", { caseSensitive: false, wholeWord: false })).toEqual([]);
  });

  // REQ-021
  it("matches phrases spanning contiguous inline link nodes without crossing blocks", () => {
    const doc = {
      descendants(cb: (node: any, pos: number) => void) {
        cb({ isText: true, text: "请看" }, 1);
        cb({ isText: true, text: "链接" }, 3);
        cb({ isText: true, text: "文档" }, 5);
        cb({ isText: true, text: "另一段" }, 9);
      },
    };
    expect(
      computeMatches(doc, "请看链接文档", { caseSensitive: false, wholeWord: false }),
    ).toEqual([{ from: 1, to: 7 }]);
    expect(
      computeMatches(doc, "文档另", { caseSensitive: false, wholeWord: false }),
    ).toEqual([]);
  });

  // REQ-021
  it("matches text inside and across inline noteReference nodes", () => {
    const doc = {
      descendants(cb: (node: any, pos: number) => void) {
        cb({ isText: true, text: "要求" }, 1);
        cb({ type: { name: "noteReference" }, attrs: { noteId: "n1", title: "中心软件" }, nodeSize: 1 }, 3);
        cb({ isText: true, text: "规范" }, 4);
      },
    };
    expect(
      computeMatches(doc, "中心软件", { caseSensitive: false, wholeWord: false }),
    ).toEqual([{ from: 3, to: 4, node: true }]);
    expect(
      computeMatches(doc, "要求中心软件规范", { caseSensitive: false, wholeWord: false }),
    ).toEqual([{ from: 1, to: 6 }]);
  });
});

describe("viewport-aware search navigation", () => {
  // REQ-021
  it("resolves in-range, forward, and backward match indices relative to an anchor position", () => {
    const matches = [
      { from: 5, to: 10 },
      { from: 40, to: 45 },
      { from: 80, to: 85 },
    ];
    expect(findMatchIndexInRange(matches, { from: 15, to: 35 })).toBe(-1);
    expect(findMatchIndexInRange(matches, { from: 35, to: 50 })).toBe(1);
    expect(findNextMatchIndex(matches, 30)).toBe(1);
    expect(findNextMatchIndex(matches, 90)).toBe(0);
    expect(findPrevMatchIndex(matches, 30)).toBe(0);
    expect(findPrevMatchIndex(matches, 2)).toBe(2);
  });

  // REQ-021
  it("defers selection when viewport has no matches and searches forward/backward from current position", () => {
    const editor = new Editor({
      extensions: [StarterKit, SearchReplace],
      content: {
        type: "doc",
        content: [
          { type: "paragraph", content: [{ type: "text", text: "alpha first" }] },
          { type: "paragraph", content: [{ type: "text", text: "middle plain text" }] },
          { type: "paragraph", content: [{ type: "text", text: "alpha last" }] },
        ],
      },
    });
    try {
      // Middle paragraph has no "alpha" match.
      editor.commands.setSearchTerm("alpha", { from: 14, to: 30 });
      let state = searchPluginKey.getState(editor.state)!;
      expect(state.matches).toHaveLength(2);
      expect(state.current).toBe(-1);

      // Searching forward from pos 20 jumps to the second match ("alpha last").
      editor.commands.searchNext(20);
      state = searchPluginKey.getState(editor.state)!;
      expect(state.current).toBe(1);

      // Reset with no in-viewport match, then search backward from pos 20 -> hits first match.
      editor.commands.setSearchTerm("alpha", { from: 14, to: 30 });
      editor.commands.searchPrev(20);
      state = searchPluginKey.getState(editor.state)!;
      expect(state.current).toBe(0);

      // When viewport contains a match, setSearchTerm selects it immediately.
      editor.commands.setSearchTerm("alpha", { from: 30, to: 45 });
      state = searchPluginKey.getState(editor.state)!;
      expect(state.current).toBe(1);
    } finally {
      editor.destroy();
    }
  });
});

// REQ-021
it("34759 处匹配保留完整导航和计数，选区复用有限装饰", () => {
  const editor = new Editor({
    extensions: [StarterKit, SearchReplace],
    content: "<p>" + "a ".repeat(34759) + "</p>",
  });
  try {
    editor.commands.setSearchTerm("a", { from: 60001, to: 60020 });
    const read = () => searchPluginKey.getState(editor.state)!;
    expect(read().matches).toHaveLength(34759);
    const set = read().decorations;
    expect(set.find().length).toBeLessThanOrEqual(513);
    expect(set.find(60001, 60020).length).toBeGreaterThan(0);
    editor.commands.setTextSelection(2);
    expect(read().decorations).toBe(set);
    editor.commands.searchNext();
    expect(read().current).toBe(30001);
    editor.commands.clearSearch();
    expect(read().decorations.find()).toHaveLength(0);
  } finally {
    editor.destroy();
  }
});
