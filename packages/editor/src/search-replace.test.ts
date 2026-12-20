import { describe, it, expect } from "vitest";
import { buildSearchRegex, computeMatches, escapeRegex } from "./search-replace.js";

// A minimal stand-in for a ProseMirror doc: a single text node at offset 0.
function fakeDoc(text: string) {
  return {
    descendants(cb: (node: any, pos: number) => void) {
      cb({ isText: true, text }, 0);
    },
  };
}

describe("escapeRegex", () => {
  it("escapes regex metacharacters", () => {
    expect(escapeRegex("a.b*c")).toBe("a\\.b\\*c");
  });
});

describe("buildSearchRegex", () => {
  it("is case-insensitive by default", () => {
    const re = buildSearchRegex("hello", { caseSensitive: false, wholeWord: false });
    expect(re.test("HELLO")).toBe(true);
  });

  it("respects case sensitivity", () => {
    const re = buildSearchRegex("hello", { caseSensitive: true, wholeWord: false });
    expect(re.test("HELLO")).toBe(false);
    expect(re.test("hello")).toBe(true);
  });

  it("whole-word matching excludes partial overlaps", () => {
    const re = buildSearchRegex("cat", { caseSensitive: false, wholeWord: true });
    expect(re.test("cat")).toBe(true);
    expect(re.test("category")).toBe(false);
    expect(re.test("a cat sat")).toBe(true);
  });

  it("treats CJK characters as word units", () => {
    const re = buildSearchRegex("苹果", { caseSensitive: false, wholeWord: true });
    expect(re.test("苹果")).toBe(true);
    expect(re.test("红苹果")).toBe(false);
  });
});

describe("computeMatches", () => {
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

  it("returns no matches for an empty term", () => {
    expect(computeMatches(fakeDoc("hello"), "", { caseSensitive: false, wholeWord: false })).toEqual([]);
  });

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
