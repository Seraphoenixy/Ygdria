// @vitest-environment jsdom
import { expect, it } from "vitest";
import { findDocumentRanges } from "./document-search.js";
import { computePlainMatches, stepMatch } from "./text-search.js";

// REQ-081
it("matches inline formatting and syntax tokens without crossing block boundaries", () => {
  const root = document.createElement("article");
  root.innerHTML =
    "<p>See <b>Type</b><a>Script</a></p><pre><code><span>const</span> x = <span>2</span>;</code></pre><p>abc<br>def</p>";
  expect(findDocumentRanges(root, "see typescript").map(String)).toEqual(["See TypeScript"]);
  expect(findDocumentRanges(root, "const x = 2").map(String)).toEqual(["const x = 2"]);
  expect(findDocumentRanges(root, "Scriptconst")).toHaveLength(0);
  expect(findDocumentRanges(root, "abcdef")).toHaveLength(0);
});

// REQ-081
it("skips gutters, controls and duplicate formula text and stops at the requested limit", () => {
  const root = document.createElement("article");
  root.innerHTML =
    '<div class="diagram-tools">hit</div><div class="ygdria-code-block-toolbar">hit</div><span aria-hidden="true">hit</span><span data-ygdria-redacted>hit</span><annotation>hit</annotation><p>hit hit</p>';
  expect(findDocumentRanges(root, "hit")).toHaveLength(2);
  expect(findDocumentRanges(root, "hit", 1)).toHaveLength(1);
  expect(findDocumentRanges(root, "")).toHaveLength(0);
});

// REQ-081
it("uses the same literal matching and cyclic navigation as Markdown search", () => {
  const root = document.createElement("article");
  root.textContent = "a+b A+B axb";
  const plain = computePlainMatches(root.textContent, "a+b", {
    caseSensitive: false,
    wholeWord: false,
  });
  expect(
    findDocumentRanges(root, "a+b").map((range) => ({
      from: range.startOffset,
      to: range.endOffset,
    })),
  ).toEqual(plain);
  expect(stepMatch(0, 2, -1)).toBe(1);
  expect(stepMatch(1, 2, 1)).toBe(0);
  expect(stepMatch(0, 0, 1)).toBe(-1);
});
