import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { NoteContent } from "@ygdria/document";
import {
  MAX_HIGHLIGHTED_CODE_BYTES,
  highlightCode,
  normalizeCodeLanguage,
} from "./code-highlighting.js";
import { StaticDocument } from "./renderer.js";

describe("code highlighting", () => {
  // REQ-019
  it("highlights registered languages and normalizes common aliases", () => {
    const result = highlightCode("const answer: number = 42;", "ts");

    expect(normalizeCodeLanguage("ts")).toBe("typescript");
    expect(normalizeCodeLanguage("jsx")).toBe("javascript");
    expect(normalizeCodeLanguage("tsx")).toBe("typescript");
    expect(result.highlighted).toBe(true);
    expect(JSON.stringify(result.tree)).toContain("hljs-keyword");
  });

  // REQ-019、REQ-212
  it("falls back to escaped plain text for unknown languages", () => {
    const document: NoteContent = {
      type: "doc",
      content: [{
        type: "codeBlock",
        attrs: { language: "unknown-language" },
        content: [{ type: "text", text: "<script>alert('x')</script>" }],
      }],
    };
    const markup = renderToStaticMarkup(<StaticDocument document={document} />);

    expect(highlightCode("hello", "unknown-language").highlighted).toBe(false);
    expect(markup).toContain("&lt;script&gt;");
    expect(markup).not.toContain("<script>");
  });

  // REQ-019、REQ-048
  it("does not highlight code blocks larger than 100 KiB", () => {
    const result = highlightCode("x".repeat(MAX_HIGHLIGHTED_CODE_BYTES + 1), "javascript");

    expect(result.tooLarge).toBe(true);
    expect(result.highlighted).toBe(false);
  });

  // REQ-019
  it("renders language metadata, copy control, and token classes", () => {
    const document: NoteContent = {
      type: "doc",
      content: [{
        type: "codeBlock",
        attrs: { language: "javascript" },
        content: [{ type: "text", text: "const value = true;" }],
      }],
    };
    const markup = renderToStaticMarkup(<StaticDocument document={document} />);

    expect(markup).toContain('data-language="javascript"');
    expect(markup).toContain("Copy code");
    expect(markup).toContain("hljs-keyword");
  });
});

// REQ-019
it("至少十五种不同语言产生高亮标记", () => {
  const samples = {
    bash: "echo hello",
    c: "int main(void) { return 0; }",
    cpp: "class Example {};",
    csharp: "public class Example {}",
    css: "body { color: red; }",
    go: "package main",
    java: "public class Example {}",
    javascript: "const answer = 42;",
    json: '{"answer": 42}',
    python: "def answer(): return 42",
    ruby: "def answer; 42; end",
    rust: "fn main() {}",
    sql: "SELECT 42 FROM example",
    typescript: "const answer: number = 42;",
    xml: "<title>Example</title>",
  };
  const languages = new Set<string>();
  for (const [name, sample] of Object.entries(samples)) {
    const result = highlightCode(sample, name);
    expect(result.highlighted, name).toBe(true);
    expect(JSON.stringify(result.tree), name).toContain("hljs-");
    languages.add(result.language);
  }
  expect(languages.size).toBeGreaterThanOrEqual(15);
});
