import { describe, it, expect } from "vitest";
import { appendTiptapDocument, markdownToTiptap, plainText, tiptapToMarkdown } from "@ygdria/document/markdown";
describe("Markdown conversion", () => {
  // REQ-018
  it("keeps note references", () => {
    const d = markdownToTiptap("See [[note:abc|RAIM]]").document;
    expect(JSON.stringify(d)).toContain("noteReference");
    expect(tiptapToMarkdown(d).markdown).toContain("[[note:abc|RAIM]]");
  });
  // REQ-018、REQ-153
  it("round-trips redacted text through Markdown source", () => {
    const source = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "secret", marks: [{ type: "redacted" }] }] }] } as any;
    const markdown = tiptapToMarkdown(source).markdown;
    expect(markdown).toContain("data-ygdria-redacted");
    expect(markdownToTiptap(markdown).document).toMatchObject({ content: [{ content: [{ text: "secret", marks: [{ type: "redacted" }] }] }] });
  });
  // REQ-018
  it("parses a GFM table", () =>
    expect(JSON.stringify(markdownToTiptap("| A | B |\n| - | - |\n| 1 | 2 |").document)).toContain(
      "table",
    ));
  // REQ-018
  it("round-trips tables through Markdown source", () => {
    const document = markdownToTiptap("| A | B |\n| --- | --- |\n| 1 | 2 |").document;
    const markdown = tiptapToMarkdown(document).markdown;

    expect(markdown).toContain("| --- | --- |");
    expect((markdownToTiptap(markdown).document.content?.[0] as any)?.type).toBe("table");
  });
  // REQ-018
  it("keeps note references with pipes inside table cells", () => {
    const document = markdownToTiptap(
      "| 相关链接 | 说明 |\n| --- | --- |\n| [[note:abc|8.01 - 非标称测试]] | 文本 |",
    ).document;
    const table = document.content?.[0] as any;
    expect(table?.type).toBe("table");
    const row = table.content[1];
    expect(row.content).toHaveLength(2);
    expect(row.content[0].content[0].content).toEqual([
      { type: "noteReference", attrs: { noteId: "abc", title: "8.01 - 非标称测试" } },
    ]);
    expect(row.content[1].content[0].content).toEqual([{ type: "text", text: "文本" }]);
  });
  // REQ-018
  it("leaves note references outside table lines untouched", () => {
    const document = markdownToTiptap("| 相关链接 |\n| --- |\n| 1 |\n\n[[note:abc|Title]]").document;
    const paragraph = document.content?.[1] as any;
    expect(paragraph.content).toEqual([
      { type: "noteReference", attrs: { noteId: "abc", title: "Title" } },
    ]);
  });
  // REQ-018
  it("converts standard inline formatting and Trilium image HTML", () => {
    const document = markdownToTiptap("**bold** and *italic* with [link](https://example.com)\n\n<figure><img src=\"/image.png\"></figure>").document;
    const json = JSON.stringify(document);
    expect(json).toContain('"bold"');
    expect(json).toContain('"italic"');
    expect(json).toContain('"link"');
    expect(json).toContain('"image"');
  });
  // REQ-018
  it("round-trips bold formatting through Markdown", () => {
    const document = markdownToTiptap("before **bold** after").document;
    const paragraph = document.content?.[0] as any;
    const bold = paragraph.content?.find((node: any) => node.text === "bold");

    expect(bold?.marks).toContainEqual({ type: "bold" });
    expect(tiptapToMarkdown(document).markdown).toBe("before **bold** after\n");
  });
  // REQ-018
  it("converts HTML tables and preserves their cell text", () => {
    const document = markdownToTiptap("<table><tr><th>Header</th></tr><tr><td>Value</td></tr></table>").document;
    expect((document.content?.[0] as any)?.type).toBe("table");
    expect(JSON.stringify(document)).toContain("Header");
    expect(JSON.stringify(document)).toContain("Value");
  });
  // REQ-048
  it("recognizes inline and block LaTeX formulas", () => {
    const document = markdownToTiptap("Energy is $E = mc^2$.\n\n$$\n\\frac{a}{b}\n$$").document;
    const json = JSON.stringify(document);
    expect(json).toContain("mathInline");
    expect(json).toContain("mathBlock");
    expect(tiptapToMarkdown(document).markdown).toContain("$E = mc^2$");
    expect(tiptapToMarkdown(document).markdown).toContain("\\frac{a}{b}");
  });
  // REQ-018、REQ-048
  it("recognizes MathJax-style bracketed display formulas", () => {
    const document = markdownToTiptap("\\[\n\\text{Destination: 1.0.1.100} \\xrightarrow{\\text{WFP 内核还原}} \\text{Destination: 10.20.112.77}\n\\]").document;

    expect(document.content?.[0]).toMatchObject({
      type: "mathBlock",
      attrs: { formula: "\\text{Destination: 1.0.1.100} \\xrightarrow{\\text{WFP 内核还原}} \\text{Destination: 10.20.112.77}" },
    });
  });
  // REQ-018、REQ-048
  it("keeps LaTeX commands in a single inline formula instead of splitting escape tokens", () => {
    const document = markdownToTiptap("公式为 $\\pm m \\times 2^{\\exp}$，其中“$m$”由尾数推导。").document;
    const nodes = (document.content?.[0] as any)?.content ?? [];
    expect(nodes.filter((node: any) => node.type === "mathInline").map((node: any) => node.attrs.formula)).toEqual([
      "\\pm m \\times 2^{\\exp}",
      "m",
    ]);
  });
  // REQ-018
  it("warns when complex tables downgrade", () => {
    const r = tiptapToMarkdown({
      type: "doc",
      content: [{ type: "table", attrs: { colwidth: [100] }, content: [] }],
    });
    expect(r.warnings.length).toBe(1);
  });
  // REQ-018
  it("keeps fenced code block languages through a round trip", () => {
    const document = markdownToTiptap("```typescript\nconst value: number = 1;\n```").document;
    const codeBlock = document.content?.find((node: any) => node.type === "codeBlock") as any;

    expect(codeBlock?.attrs?.language).toBe("typescript");
    expect(tiptapToMarkdown(document).markdown).toContain("```typescript");
  });
  // REQ-018
  it("removes blank lines immediately before a closing code fence", () => {
    const document = markdownToTiptap("```typescript\nconst value = 1;\n\n```").document;
    const codeBlock = document.content?.find((node: any) => node.type === "codeBlock") as any;

    expect(codeBlock?.content?.[0]?.text).toBe("const value = 1;");
  });
  // REQ-018
  it("removes trailing blank lines from CRLF clipboard code blocks", () => {
    const document = markdownToTiptap("```typescript\r\nconst value = 1;\r\n\r\n```").document;
    const codeBlock = document.content?.find((node: any) => node.type === "codeBlock") as any;

    expect(codeBlock?.content?.[0]?.text).toBe("const value = 1;");
  });
  // REQ-071
  it("appends imported Markdown without replacing the existing document", () => {
    const existing = markdownToTiptap("# Existing\n\nKeep this paragraph.").document;
    const imported = markdownToTiptap("## Imported\n\nAdd this paragraph.").document;

    const combined = appendTiptapDocument(existing, imported);

    expect(combined.content).toHaveLength((existing.content?.length ?? 0) + (imported.content?.length ?? 0));
    expect(tiptapToMarkdown(combined).markdown).toContain("# Existing");
    expect(tiptapToMarkdown(combined).markdown).toContain("## Imported");
  });
  // REQ-018
  it("preserves unsupported Markdown tokens as visible text", () => {
    const { document, warnings } = markdownToTiptap("[shortcut]: https://example.com");

    expect(JSON.stringify(document)).toContain("shortcut");
    expect(warnings.some((warning) => warning.includes("Unsupported Markdown token"))).toBe(true);
  });
  // REQ-018、REQ-152
  it("round-trips GFM footnotes including inline math", () => {
    const source = "Body text[^1] with more[^note].\n\n[^1]: First footnote with $D_i - J_i$.\n\n[^note]: Second footnote.";
    const { document, warnings } = markdownToTiptap(source);

    expect(warnings).toEqual([]);
    const refs = JSON.stringify(document).match(/"type":"footnoteRef"/g);
    const defs = JSON.stringify(document).match(/"type":"footnoteDef"/g);
    expect(refs).toHaveLength(2);
    expect(defs).toHaveLength(2);

    const exported = tiptapToMarkdown(document);
    expect(exported.warnings).toEqual([]);
    expect(exported.markdown).toContain("Body text[^1] with more[^note]");
    expect(exported.markdown).toContain("[^1]: First footnote with $D_i - J_i$");
    expect(exported.markdown).toContain("[^note]: Second footnote");
  });
  // REQ-018
  it("joins inline link text without spaces and indexes link URLs in plainText", () => {
    const document = markdownToTiptap("请看[React](https://react.dev)文档\n\n第二段").document;
    expect(plainText(document)).toBe("请看React文档 第二段 https://react.dev");
  });
});
