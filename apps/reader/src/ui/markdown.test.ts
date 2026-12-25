// @vitest-environment jsdom
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Document } from "./Document";
import { parse, parseFile } from "./markdown";
import { isDiagram } from "@ygdria/editor/diagram";
import { markdownToTiptap, richNodeToHtml, type RichNode } from "@ygdria/document/markdown";

const location = { root: "authorized", file: "file.md" };
let body: HTMLDivElement;
let root: ReturnType<typeof createRoot>;
beforeEach(() => {
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue(null);
  body = document.body.appendChild(document.createElement("div"));
  root = createRoot(body);
});
afterEach(async () => {
  await act(async () => root.unmount());
  body.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});
async function render(source: string) {
  await act(async () =>
    root.render(createElement(Document, { source, location, onLink: vi.fn() })),
  );
}
function codeBlocks(source: string) {
  return (parse(source).content as RichNode[])
    .filter((node) => node.type === "codeBlock")
    .map((node) => ({
      code: node.content?.map((child) => child.text).join("") ?? "",
      language: node.attrs?.language,
    }));
}

// 工程检查 文档缓存淘汰
it("reuses an unchanged file and evicts the least recently read document", () => {
  const a = parseFile("a", "# First");
  const b = parseFile("b", "# Second");
  parseFile("c", "# Third");
  parseFile("d", "# Fourth");
  expect(parseFile("a", "# First")).toBe(a);
  parseFile("e", "# Fifth");
  expect(parseFile("b", "# Second")).not.toBe(b);
  expect(parseFile("a", "# Changed")).toEqual(parse("# Changed"));
  expect(parseFile("a", "# First")).not.toBe(a);
});

// 工程检查 文档缓存容量
it("does not retain large Markdown files", () => {
  const source = "x".repeat(256 * 1024 + 1);
  expect(parseFile("large", source)).not.toBe(parseFile("large", source));
});

// REQ-080
it("keeps a multiline README header in its aligned HTML paragraphs", async () => {
  const image = vi.fn().mockResolvedValue("data:image/png;base64,AA==");
  vi.stubGlobal("reader", { image });
  await render(
    [
      '<p align="center">',
      '  <img src="assets/logo.png" alt="Logo" width="96" height="96" />',
      "</p>",
      "",
      '<h1 align="center">Project</h1>',
      "",
      '<p align="center">',
      "  <strong>Summary</strong><br />",
      "  Description",
      "</p>",
      "",
      '<p align="center">',
      '  <img alt="Node" src="https://example.org/node.svg" />',
      '  <a href="tools.md"><img alt="Tools" src="https://example.org/tools.svg" /></a>',
      "</p>",
      "",
      '<p align="center">',
      '  <a href="#features">Features</a> ·',
      '  <a href="#usage">Usage</a>',
      "</p>",
      "",
      "---",
      "",
      "## Features",
    ].join("\n"),
  );
  const editor = body.querySelector<HTMLElement>(".ygdria-editor")!;
  expect(Array.from(editor.children, (node) => node.tagName)).toEqual([
    "P",
    "H1",
    "P",
    "P",
    "P",
    "HR",
    "H2",
  ]);
  const [logo, title, summary, badges, nav] = Array.from(editor.children) as HTMLElement[];
  for (const block of [logo, title, summary, badges, nav])
    expect(block.style.textAlign).toBe("center");
  expect(image).toHaveBeenCalledExactlyOnceWith(location, "assets/logo.png");
  const icon = logo.querySelector("img[data-ygdria-source]")!;
  expect([icon.getAttribute("width"), icon.getAttribute("height")]).toEqual(["96", "96"]);
  expect(summary.querySelector("strong")?.textContent).toBe("Summary");
  expect(summary.querySelectorAll("br")).toHaveLength(1);
  expect(summary.textContent).toBe("SummaryDescription");
  expect(badges.textContent).toBe("Node Tools");
  expect(badges.querySelector("a[data-link='tools.md'] .image-label")?.textContent).toBe("Tools");
  expect(nav.textContent).toBe("Features · Usage");
  expect(nav.querySelector("a")?.dataset.link).toBe("#features");
  expect(editor.querySelector("h2")?.dataset.heading).toBe("features");
});

// REQ-136
it("preserves literal code and nonbreaking spaces and limits inline images to Reader", async () => {
  const source = [
    '<p align="right">',
    '  <code>a  b</code>&nbsp;<img src="icon.png" alt="Icon">',
    "  Caption",
    "</p>",
  ].join("\n");
  vi.stubGlobal("reader", { image: vi.fn().mockResolvedValue("data:image/png;base64,AA==") });
  await render(source);
  const paragraph = body.querySelector("p")!;
  expect(paragraph.style.textAlign).toBe("right");
  expect(paragraph.textContent).toBe("a  b\u00a0 Caption");
  expect(paragraph.querySelector("img")?.alt).toBe("Icon");
  expect(markdownToTiptap(source).document.content).toMatchObject([
    { type: "paragraph" },
    { type: "image" },
    { type: "paragraph" },
  ]);
});

// REQ-080、REQ-136
it("reads exported typography without accepting document-defined layout or resource URLs", async () => {
  const html = richNodeToHtml(
    {
      type: "paragraph",
      attrs: { textAlign: "right" },
      content: [
        {
          type: "text",
          text: "Sample",
          marks: [
            { type: "textStyle", attrs: { color: "var(--editor-text-2)", fontSize: "18px" } },
            { type: "highlight", attrs: { color: "#ffee00" } },
          ],
        },
      ],
    },
    [],
  );
  await render(
    html +
      '\n\n<span style="position:fixed;color:var(--unknown);background:url(https://example.org/img)">Raw</span>',
  );
  expect(body.querySelector("p")?.style.textAlign).toBe("right");
  expect(body.querySelector("mark")?.style.backgroundColor).toBe("rgb(255, 238, 0)");
  expect(body.querySelector("span")?.style.color).toBe("var(--editor-text-2)");
  expect(body.querySelector("span")?.style.fontSize).toBe("18px");
  expect(body.querySelector(".ygdria-editor")?.innerHTML).not.toMatch(
    /position:|--unknown|example.org/,
  );
});

// REQ-139
it("keeps masked text out of anchors and resolves reference labels before slugging", async () => {
  await render("# [[note:id|Title]] <span data-ygdria-redacted>Secret</span>");
  expect(body.querySelector("h1")?.dataset.heading).toMatch(/^title-?$/);
});

// REQ-136
it("preserves code whitespace and literal markup from Markdown and exported HTML", () => {
  const blocks = codeBlocks(
    [
      "~~~html",
      "<b>text</b>",
      "",
      "~~~",
      "",
      '<pre><code data-language="ts">  const n = 1;&#10;</code></pre>',
    ].join("\n"),
  );
  expect(blocks.map(({ language, code }) => [language, code])).toEqual([
    ["html", "<b>text</b>\n"],
    ["ts", "  const n = 1;\n"],
  ]);
});

// REQ-136
it("keeps reference titles in a single table cell and preserves literal code", async () => {
  const source = "| A | B |\n|---|---|\n| [[note:abc|Title]] | Other |\n\n`[[note:abc|Title]]`";
  await render(source);
  expect(Array.from(body.querySelectorAll("td"), (cell) => cell.textContent)).toEqual([
    "Title",
    "Other",
  ]);
  expect(body.querySelector("code")?.textContent).toBe("[[note:abc|Title]]");
  expect(body.querySelector("td a")).toBeNull();
});

// REQ-136
it("matches the mixed and nested task groups in notes with read-only checkboxes", async () => {
  const source = "1. First\n2. [x] Done\n   - [ ] Nested\n3. Last";
  await render(source);
  const groups = Array.from(
    body.querySelector(".ygdria-editor")!.children,
    (list) => list.getAttribute("data-type") ?? "orderedList",
  );
  expect(groups).toEqual(["orderedList", "taskList", "orderedList"]);
  expect(markdownToTiptap(source).document.content).toMatchObject(groups.map((type) => ({ type })));
  expect(body.querySelector("ol:last-child")?.getAttribute("start")).toBe("3");
  expect(
    Array.from(body.querySelectorAll("input"), (input) => [input.disabled, input.checked]),
  ).toEqual([
    [true, true],
    [true, false],
  ]);
  expect(
    body.querySelector('[data-checked="true"] > div [data-checked="false"]')?.textContent,
  ).toContain("Nested");
});

// REQ-061
it("accepts a flowchart in a less fence and keeps ordinary Less and text blocks unchanged", () => {
  const graph = "flowchart TD\n    A[Start] --> B[Check]\n    B -->|Retry| A";
  const block = codeBlocks(["~~~less", graph, "~~~"].join("\n"))[0];
  expect(block.code).toBe(graph);
  expect(isDiagram(block.language, block.code)).toBe(true);
  expect(isDiagram("mermaid", "sequenceDiagram\nA->>B: Hi")).toBe(true);
  expect(isDiagram("less", "@gap: 12px;\n.box { padding: @gap; }")).toBe(false);
  expect(isDiagram("text", graph)).toBe(false);
});

// REQ-061、REQ-084
it("renders headings, duplicate anchors, formulas, code and tables", async () => {
  const source = [
    "# A heading",
    "## A heading",
    "$x^2$",
    "",
    "| A | B |",
    "|---|---|",
    "| 1 | 2 |",
    "",
    "~~~mermaid",
    "flowchart LR",
    "A-->B",
    "~~~",
  ].join("\n");
  await render(source);
  const blocks = codeBlocks(source);
  expect(
    Array.from(body.querySelectorAll<HTMLElement>("[data-heading]"), (h) => h.dataset.heading),
  ).toEqual(["a-heading", "a-heading-1"]);
  expect(body.querySelector(".katex")).not.toBeNull();
  expect(body.querySelectorAll(".tableWrapper td")).toHaveLength(2);
  expect(blocks[0].code).toBe("flowchart LR\nA-->B");
  expect(blocks[0].language).toBe("mermaid");
});

// REQ-080
it("preserves document links without enabling navigation or page-controlled styling", async () => {
  const image = vi.fn().mockResolvedValue("data:image/png;base64,AA==");
  vi.stubGlobal("reader", { image });
  await render(
    '<p align="center"><img src="assets/icon.png" onerror="bad()"></p>\n\n[Doc](other.md#topic)\n\n<script>bad()</script><iframe src="https://example.org"></iframe><div id="root" class="tabs" style="position:fixed"><a href="javascript:bad()">bad</a></div>',
  );
  expect(image).toHaveBeenCalledExactlyOnceWith(location, "assets/icon.png");
  expect(body.querySelector("img")?.getAttribute("src")).toBe("data:image/png;base64,AA==");
  expect(body.querySelector("a")?.dataset.link).toBe("other.md#topic");
  expect(
    body.querySelector("script,iframe,[onerror],[id=root],.tabs,[href^=javascript],[style*=fixed]"),
  ).toBeNull();
  expect(body.querySelectorAll("a[data-link]")).toHaveLength(1);
  expect(body.querySelector("a[data-link]")?.getAttribute("href")).toBe("#");
});

// REQ-080
it("retains local HTML anchors, disclosure content and keyboard labels", async () => {
  await render(
    '<details open><summary>Details</summary><h2 id="custom">Heading</h2><p align="center">Press <kbd>Ctrl</kbd></p></details>',
  );
  expect(body.querySelector("details[open] summary")?.textContent).toBe("Details");
  expect(body.querySelector("h2 [data-anchor=custom]")).not.toBeNull();
  expect(body.querySelector<HTMLElement>("details p")?.style.textAlign).toBe("center");
  expect(body.querySelector("kbd")?.textContent).toBe("Ctrl");
});

// REQ-136
it("keeps Markdown index tables and links inside their disclosure", async () => {
  await render([
    "<details>",
    "<summary>Contents</summary>",
    "",
    "| Topic | Diagram |",
    "| --- | --- |",
    "| Storage | [Write](storage.md#write) |",
    "",
    "</details>",
    "",
    "## Next",
  ].join("\n"));
  const details = body.querySelector("details")!;
  expect(details.open).toBe(false);
  expect(details.querySelector("summary")?.textContent).toBe("Contents");
  expect(details.querySelector("table a[data-link]")?.textContent).toBe("Write");
  expect(details.querySelector("h2")).toBeNull();
  expect(body.querySelector("h2")?.textContent).toBe("Next");
});

// REQ-080
it("retains unmatched disclosure content and ignores closing tags in code", () => {
  const source = "<details><summary>A</summary>\n\n```html\n</details>\n```\n\nAfter";
  const nodes = parse(source).content as RichNode[];
  expect(nodes.map((n) => n.type)).toEqual(["fileDetails", "codeBlock", "paragraph"]);
});
