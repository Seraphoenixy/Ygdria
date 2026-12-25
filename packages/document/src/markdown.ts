import type { NoteContent } from "./index.js";
import { Marked, type Token, type Tokens } from "marked";
import {
  blockNodes,
  escapeHtml,
  htmlToRichNodes,
  orderedListType,
  richNodeToHtml,
  type RichNode,
} from "./markdown-html.js";

export { codeLanguage, orderedListType, richNodeToHtml, richTextStyles, type RichNode } from "./markdown-html.js";

export type ConversionResult = {
  document: NoteContent;
  warnings: string[];
  frontMatter: Record<string, unknown>;
};

const TABLE_DELIMITER = /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/;
const TABLE_ROW_BLOCK_START = /^\s{0,3}(?:#{1,6}\s|>|`{3,}|~{3,}|(?:[*+-]|\d+[.)])\s)/;

function escapeReferencePipes(line: string): string {
  return line.replace(/\[\[note:[^\]]+\]\]/g, (reference) =>
    reference.replace(/(?<!\\)\|/g, "\\|"),
  );
}

/**
 * GFM splits table rows on every unescaped pipe. Escape the separator inside
 * `[[note:id|title]]` on table lines so the cell keeps the whole reference;
 * marked unescapes it again before inline parsing.
 */
function protectTableNoteReferences(source: string): string {
  if (!source.includes("[[note:")) return source;
  const lines = source.split("\n");
  let fence: { char: string; length: number } | null = null;
  const updateFence = (line: string): boolean => {
    const match = /^ {0,3}(`{3,}|~{3,})/.exec(line);
    if (!match) return false;
    const char = match[1][0];
    if (!fence) fence = { char, length: match[1].length };
    else if (fence.char === char && match[1].length >= fence.length) fence = null;
    return true;
  };
  for (let index = 0; index < lines.length; index++) {
    if (updateFence(lines[index])) continue;
    if (fence) continue;
    const delimiter = lines[index + 1];
    if (!delimiter || !delimiter.includes("|") || !TABLE_DELIMITER.test(delimiter)) continue;
    if (!lines[index].includes("|")) continue;
    lines[index] = escapeReferencePipes(lines[index]);
    let row = index + 2;
    while (row < lines.length) {
      const line = lines[row];
      if (
        !line.trim() ||
        !line.includes("|") ||
        TABLE_ROW_BLOCK_START.test(line)
      )
        break;
      lines[row] = escapeReferencePipes(line);
      row++;
    }
    index = row - 1;
  }
  return lines.join("\n");
}

// Mixed lists split at task boundaries. Ordered runs retain their original numbering.
function listGroups(token: Tokens.List) {
  const groups: { type: string; start: number; items: Tokens.ListItem[] }[] = [];
  for (const [index, item] of token.items.entries()) {
    const type = item.task ? "taskList" : token.ordered ? "orderedList" : "bulletList";
    if (groups.at(-1)?.type !== type) {
      groups.push({ type, start: (token.start || 1) + index, items: [] });
    }
    groups.at(-1)!.items.push(item);
  }
  return groups;
}

// Lex extensions respect code boundaries. Whole-source replacements would
// accidentally interpret formulas/references inside fenced or inline code.
const createParser = () => new Marked({
  extensions: [
    {
      name: "ygdriaMathBlock",
      level: "block",
      start: (src) =>
        src.search(
          /^(?: {0,3}\$\$[\s\S]*?\$\$[ \t]*(?:\n|$)| {0,3}\\\[[\s\S]*?\\\][ \t]*(?:\n|$))/m,
        ),
      tokenizer(src) {
        const match =
          /^(?: {0,3}\$\$[ \t]*\n([\s\S]*?)\n {0,3}\$\$[ \t]*(?:\n|$)| {0,3}\$\$([^\n]+?)\$\$[ \t]*(?:\n|$)| {0,3}\\\[[ \t]*\n([\s\S]*?)\n {0,3}\\\][ \t]*(?:\n|$)| {0,3}\\\[[ \t]*(.+?)[ \t]*\\\][ \t]*(?:\n|$))/.exec(
            src,
          );
        if (match)
          return {
            type: "ygdriaMathBlock",
            raw: match[0],
            formula: (match[1] ?? match[2] ?? match[3] ?? match[4]).trim(),
          };
      },
      renderer: (token) =>
        `<div data-ygdria-math-block data-formula="${escapeHtml(encodeURIComponent(token.formula))}"></div>`,
    },
    {
      name: "ygdriaMathInline",
      level: "inline",
      start: (src) => src.indexOf("$"),
      tokenizer(src) {
        const match = /^\$([^$\n]+?)\$(?!\$)/.exec(src);
        if (match) return { type: "ygdriaMathInline", raw: match[0], formula: match[1].trim() };
      },
      renderer: (token) =>
        `<span data-ygdria-math-inline data-formula="${escapeHtml(encodeURIComponent(token.formula))}"></span>`,
    },
    {
      name: "ygdriaReference",
      level: "inline",
      start: (src) => src.indexOf("[[note:"),
      tokenizer(src) {
        const match = /^(!?)\[\[note:([^|\]]+)(?:\|([^\]]*))?\]\]/.exec(src);
        if (match)
          return {
            type: "ygdriaReference",
            raw: match[0],
            embedded: Boolean(match[1]),
            noteId: match[2],
            title: match[3] ?? match[2],
          };
      },
      renderer: (token) =>
        token.embedded
          ? escapeHtml(token.raw)
          : `<span data-note-id="${escapeHtml(token.noteId)}" data-note-title="${escapeHtml(token.title)}"></span>`,
    },
    {
      name: "ygdriaFootnoteDef",
      level: "block",
      start: (src) => src.search(/^ {0,3}\[\^[^\]]+\]:/m),
      tokenizer(src) {
        const match = /^ {0,3}\[\^([^\]]+)\]:[ \t]*(.+(?:\n(?: {2,}|\t).+)*)[ \t]*(?:\n|$)/.exec(
          src,
        );
        if (match) {
          const body = match[2].replace(/\n(?: {2,}|\t)/g, " ").trim();
          return {
            type: "ygdriaFootnoteDef",
            raw: match[0],
            id: match[1].trim(),
            text: body,
            tokens: this.lexer.inlineTokens(body),
          };
        }
      },
      renderer(token) {
        return `<div data-ygdria-footnote-def data-footnote-id="${escapeHtml(token.id)}">${this.parser.parseInline(token.tokens ?? [])}</div>`;
      },
    },
    {
      name: "ygdriaFootnoteRef",
      level: "inline",
      start: (src) => src.indexOf("[^"),
      tokenizer(src) {
        const match = /^\[\^([^\]]+)\](?!:)/.exec(src);
        if (match) {
          return {
            type: "ygdriaFootnoteRef",
            raw: match[0],
            id: match[1].trim(),
          };
        }
      },
      renderer: (token) =>
        `<sup data-ygdria-footnote-ref data-footnote-id="${escapeHtml(token.id)}">[${escapeHtml(token.id)}]</sup>`,
    },
  ],
});

const parser = createParser();

// 旧版归档会转义正文中的星号，未转义的双星号表示粗体。中文标点紧邻
// 后续文字时，标准 Markdown 可能把结束分隔符作为正文。仅在旧归档内识别。
const legacyArchiveParser = createParser().use({
  extensions: [
    {
      name: "ygdriaArchiveBold",
      level: "inline",
      start: (src) => src.indexOf("**"),
      tokenizer(src) {
        const match = /^\*\*((?:\\[^\n]|[^*\\\n])+)\*\*/.exec(src);
        if (match)
          return {
            type: "strong",
            raw: match[0],
            text: match[1],
            tokens: this.lexer.inlineTokens(match[1]),
          };
      },
    },
  ],
});

/** Append imported nodes without changing the existing document or attributes. */
export function appendTiptapDocument(existing: NoteContent, imported: NoteContent): NoteContent {
  return { ...existing, content: [...(existing.content ?? []), ...(imported.content ?? [])] };
}

function sanitizeTiptapNodes(nodes: RichNode[]): RichNode[] {
  const out: RichNode[] = [];
  for (const node of nodes) {
    if (node.type === "text") {
      if (node.text && node.text.length > 0) out.push(node);
      continue;
    }
    const next: RichNode = { ...node };
    if (Array.isArray(next.content)) {
      next.content = sanitizeTiptapNodes(next.content);
    }
    if (next.type === "blockquote") {
      if (!next.content || next.content.length === 0) {
        next.content = [{ type: "paragraph" }];
      }
    } else if (next.type === "listItem" || next.type === "taskItem") {
      const children = next.content ?? [];
      if (children.length === 0) {
        next.content = [{ type: "paragraph" }];
      } else if (children[0].type !== "paragraph") {
        next.content = [{ type: "paragraph" }, ...children];
      }
    } else if (next.type === "heading") {
      const level = Number(next.attrs?.level ?? 1);
      next.attrs = { ...next.attrs, level: Math.min(6, Math.max(1, level)) };
    }
    out.push(next);
  }
  return out;
}

type MarkdownOptions = {
  /** Filter external HTML fragments before converting them to schema nodes. */
  sanitizeHtml?: (html: string) => string;
  preserveCodeWhitespace?: boolean;
};

export function markdownToTiptap(markdown: string, options: MarkdownOptions = {}): ConversionResult {
  return parseMarkdown(markdown, parser, options);
}

export function legacyArchiveMarkdownToTiptap(markdown: string): ConversionResult {
  return parseMarkdown(markdown, legacyArchiveParser);
}

function parseMarkdown(markdown: string, lexer: Marked, options: MarkdownOptions = {}): ConversionResult {
  const warnings: string[] = [];
  let source = markdown.replace(/\r\n?/g, "\n").trim();
  const frontMatter: Record<string, unknown> = {};
  const fm = source.match(/^---\n([\s\S]*?)\n---\n?/);
  if (fm) {
    for (const line of fm[1].split("\n")) {
      const [key, ...value] = line.split(":");
      if (key && value.length) frontMatter[key.trim()] = value.join(":").trim();
    }
    source = source.slice(fm[0].length);
  }
  source = protectTableNoteReferences(source);
  const tokens = lexer.lexer(source);
  const rawContent = options.sanitizeHtml
    ? externalBlocks(tokens, warnings, options)
    : tokens.flatMap((token) => markdownTokenToNodes(token, warnings, options));
  const content = sanitizeTiptapNodes(rawContent);
  return {
    document: {
      type: "doc",
      content: content.length
        ? content
        : [
            {
              type: "paragraph",
              ...(source.trim() && !options.sanitizeHtml ? { content: [{ type: "text", text: source }] } : {}),
            },
          ],
    },
    warnings: [...new Set(warnings)],
    frontMatter,
  };
}

// 空行会把 details 拆成多个 HTML 和 Markdown 块。仅在闭合后归并已过滤的节点。
function externalBlocks(tokens: Token[], warnings: string[], options: MarkdownOptions) {
  const blocks: RichNode[] = [];
  const openings: number[] = [];
  for (const token of tokens) {
    if (token.type === "html" && /^\s*<\/details>\s*$/i.test(token.raw) && openings.length) {
      const index = openings.pop()!;
      const details = blocks[index];
      details.content = (details.content ?? []).concat(blocks.splice(index + 1));
      continue;
    }
    const nodes = markdownTokenToNodes(token, warnings, options);
    if (
      token.type === "html" &&
      nodes.length === 1 &&
      nodes[0].type === "fileDetails" &&
      /^\s*<details\b/i.test(token.raw) &&
      !/<\/details>/i.test(token.raw)
    ) {
      openings.push(blocks.length);
    }
    for (const node of nodes) blocks.push(node);
  }
  return blocks;
}

function markdownTokenToNodes(token: any, warnings: string[], options: MarkdownOptions): RichNode[] {
  const htmlNodes = (html: string) =>
    htmlToRichNodes(options.sanitizeHtml && html.includes("<") ? options.sanitizeHtml(html) : html,
      warnings, Boolean(options.sanitizeHtml));
  const inlineNodes = (tokens: Token[] = []) => htmlNodes(
    parser.Parser.parseInline(tokens.filter((item) => item.type !== "checkbox"), parser.defaults),
  );
  switch (token.type) {
    case "space":
      return [];
    case "heading":
      return [
        {
          type: "heading",
          attrs: { level: token.depth },
          content: inlineNodes(token.tokens),
        },
      ];
    case "paragraph":
    case "text":
      return blockNodes(
        inlineNodes(token.tokens ?? [{ type: "text", raw: token.text, text: token.text }]),
      );
    case "code": {
      // Keep the established clipboard normalization for fenced imports.
      // Native code with significant trailing newlines exports as <pre>.
      const text = String(token.text ?? "");
      const code = options.preserveCodeWhitespace ? text : text.replace(/\n+$/, "");
      return [
        {
          type: "codeBlock",
          attrs: { language: token.lang || null },
          content: code ? [{ type: "text", text: code }] : [],
        },
      ];
    }
    case "blockquote":
      return [
        {
          type: "blockquote",
          content: (token.tokens ?? []).flatMap((child: any) =>
            markdownTokenToNodes(child, warnings, options),
          ),
        },
      ];
    case "hr":
      return [{ type: "horizontalRule" }];
    case "list": {
      return listGroups(token).map(({ type, start, items }) => ({
        type,
        ...(type === "orderedList" ? { attrs: { start } } : {}),
        content: items.map((item) => {
          const content = item.tokens
            .filter((child) => child.type !== "checkbox")
            .flatMap((child) => markdownTokenToNodes(child, warnings, options));
          return {
            type: item.task ? "taskItem" : "listItem",
            ...(item.task ? { attrs: { checked: Boolean(item.checked) } } : {}),
            content: content.length ? content : [{ type: "paragraph" }],
          };
        }),
      }));
    }
    case "table": {
      const cell = (type: string, value: any, index: number): RichNode => ({
        type,
        content: [
          {
            type: "paragraph",
            ...(token.align[index] ? { attrs: { textAlign: token.align[index] } } : {}),
            content: inlineNodes(value.tokens),
          },
        ],
      });
      return [
        {
          type: "table",
          content: [
            {
              type: "tableRow",
              content: token.header.map((value: any, i: number) => cell("tableHeader", value, i)),
            },
            ...token.rows.map((row: any[]) => ({
              type: "tableRow",
              content: row.map((value, i) => cell("tableCell", value, i)),
            })),
          ],
        },
      ];
    }
    case "html":
      return blockNodes(htmlNodes(String(token.text)));
    case "ygdriaMathBlock":
      return [{ type: "mathBlock", attrs: { formula: token.formula } }];
    case "ygdriaFootnoteDef":
      return [
        {
          type: "footnoteDef",
          attrs: { id: token.id },
          content: inlineNodes(token.tokens),
        },
      ];
    default: {
      const raw = String(token.raw ?? token.text ?? "");
      if (!raw.trim()) return [];
      warnings.push(`Unsupported Markdown token '${token.type}' was preserved as text.`);
      return [{ type: "paragraph", content: [{ type: "text", text: raw }] }];
    }
  }
}

function escapeMarkdown(value: string): string {
  return value.replace(/[\\`*_{}\[\]()#+.!|>~$<>&:-]/g, (char) =>
    char === "[" ? "&#91;" : "\\" + char,
  );
}

function codeSpan(value: string): string {
  const fence = "`".repeat(
    Math.max(0, ...Array.from(value.matchAll(/`+/g), (m) => m[0].length)) + 1,
  );
  const pad =
    value.startsWith("`") || value.endsWith("`") || (/^ .* $/.test(value) && value.trim())
      ? " "
      : "";
  return fence + pad + value + pad + fence;
}

export function tiptapToMarkdown(document: NoteContent): { markdown: string; warnings: string[] } {
  return renderMarkdown(document, "exchange");
}

/** 差异视图按显示行比较，结果不用于写回正文。 */
export function tiptapToDiffLines(document: NoteContent): string[] {
  return renderMarkdown(document, "diff")
    .markdown.trimEnd()
    .split("\n")
    .map((line) => (line === "<p></p>" ? "" : line.trimEnd()));
}

function renderMarkdown(document: NoteContent, mode: "exchange" | "diff") {
  const warnings: string[] = [];
  const html = (node: RichNode) => {
    const value = richNodeToHtml(node, warnings);
    // 只处理转换器生成的标签。围栏代码和行内代码中的字面量保持原样。
    return mode === "diff" ? value.replaceAll("<br>", "\n") : value;
  };
  // Markdown 解析器会对非 ASCII 地址编码，并解释反斜杠转义与字符实体。
  const entity = /&(?:#\d+|#x[\da-f]+|[a-z]\w*);/i;
  const needsHtmlUrl = (url: string, title?: string) =>
    /[^\x21-\x7e]|[\\<>|"^{}`[\]]/.test(url) ||
    entity.test(url) ||
    (title != null && (entity.test(title) || /[\r\n|]/.test(title)));
  const ambiguousFormula = (formula: string) =>
    !formula || formula.trim() !== formula || /[\r\n$]/.test(formula);
  const ambiguousFootnote = (id: string) => !id || id.trim() !== id || /[\]\r\n|]/.test(id);
  const needsHtml = (node: RichNode): boolean => {
    if (node.attrs?.textAlign) return true;
    if (node.type === "footnoteRef") return ambiguousFootnote(node.attrs?.id ?? "1");
    if (node.type === "mathInline") return ambiguousFormula(node.attrs?.formula ?? "");
    if (node.type === "hardBreak") return mode === "exchange";
    if (node.type === "image") return true;
    if (
      ["paragraph", "heading", "footnoteDef"].includes(node.type) &&
      (!node.content?.length ||
        /^\s/.test(node.content[0]?.text ?? "") ||
        /\s$/.test(node.content.at(-1)?.text ?? ""))
    )
      return true;
    if (node.type === "text") {
      const marks = node.marks ?? [];
      return (
        marks.length > 1 ||
        marks.some((m) => !["bold", "italic", "strike", "code", "link"].includes(m.type)) ||
        marks.some(
          (m) =>
            (m.type === "link" &&
              (needsHtmlUrl(m.attrs?.href ?? "", m.attrs?.title) ||
                Boolean(m.attrs?.target) ||
                Boolean(m.attrs?.rel))) ||
            (m.type === "code" && /\n/.test(node.text ?? "")),
        ) ||
        (marks.length > 0 && /^\s|\s$/.test(node.text ?? "")) ||
        /[\r\n]/.test(node.text ?? "")
      );
    }
    const children = node.content ?? [];
    return children.some(
      (child, i) =>
        (node.type === "paragraph" && child.type === "paragraph") ||
        needsHtml(child) ||
        (child.type === "mathInline" && children[i + 1]?.type === "mathInline") ||
        (child.marks?.some((mark) => ["bold", "italic", "strike"].includes(mark.type)) &&
          ((/[\p{P}\p{S}]$/u.test(child.text ?? "") &&
            /^[\p{L}\p{N}]/u.test(children[i + 1]?.text ?? "")) ||
            (/^[\p{P}\p{S}]/u.test(child.text ?? "") &&
              /[\p{L}\p{N}]$/u.test(children[i - 1]?.text ?? "")))) ||
        (i > 0 && Boolean(child.marks?.length) && Boolean(children[i - 1].marks?.length)),
    );
  };
  const quoteTitle = (title: unknown) =>
    title == null ? "" : ` "${String(title).replaceAll("\\", "\\\\").replaceAll('"', '\\"')}"`;
  const destination = (src: string) => (src.includes("(") || src.includes(")") ? `<${src}>` : src);
  // 相邻的同类列表或引用用空行分隔时会被合并，后一个块保留独立的 HTML 边界。
  const renderBlocks = (blocks: RichNode[]): string =>
    blocks
      .map((block, index) => {
        if (
          block.type === blocks[index - 1]?.type &&
          ["bulletList", "orderedList", "taskList", "blockquote"].includes(block.type)
        )
          return html(block) + "\n\n";
        // 旧版孤立行内节点占用独立段落，避免与下一块粘连。
        if (
          ["text", "mathInline", "noteReference", "footnoteRef", "hardBreak"].includes(block.type)
        )
          return render({ type: "paragraph", content: [block] });
        return render(block);
      })
      .join("");
  const render = (node: RichNode): string => {
    const children = node.content ?? [];
    const kids = () => children.map(render).join("");
    switch (node.type) {
      case "doc":
        if (
          children.length === 1 &&
          children[0].type === "paragraph" &&
          !children[0].content?.length &&
          !children[0].attrs?.textAlign
        )
          return "";
        return renderBlocks(children);
      case "paragraph":
      case "heading": {
        if (needsHtml(node)) return html(node) + "\n\n";
        return (
          (node.type === "heading" ? "#".repeat(node.attrs?.level || 1) + " " : "") +
          kids() +
          "\n\n"
        );
      }
      case "text": {
        const mark = node.marks?.[0];
        if (needsHtml(node)) return html(node);
        if (mark?.type === "code") return codeSpan(node.text ?? "");
        const value = escapeMarkdown(node.text ?? "");
        if (!mark) return value;
        if (mark.type === "bold") return `**${value}**`;
        if (mark.type === "italic") return `*${value}*`;
        if (mark.type === "strike") return `~~${value}~~`;
        if (mark.type === "link") {
          const href = String(mark.attrs?.href ?? "");
          return `[${value}](${destination(href)}${quoteTitle(mark.attrs?.title)})`;
        }
        return html(node);
      }
      case "hardBreak":
        return "  \n";
      case "horizontalRule":
        return "***\n\n";
      case "blockquote":
        return (
          renderBlocks(children)
            .trimEnd()
            .split("\n")
            .map((line) => `> ${line}`)
            .join("\n") + "\n\n"
        );
      case "codeBlock": {
        const code = children.map((child) => child.text ?? "").join("");
        if (
          /\n$|\r/.test(code) ||
          node.attrs?.language === "" ||
          /[\s`]/.test(node.attrs?.language ?? "")
        )
          return html(node) + "\n\n";
        const fence = "`".repeat(
          Math.max(2, ...Array.from(code.matchAll(/`+/g), (m) => m[0].length)) + 1,
        );
        return `${fence}${node.attrs?.language || ""}\n${code}\n${fence}\n\n`;
      }
      case "orderedList":
        if (orderedListType(node.attrs?.type) || !/^\d{1,9}$/.test(String(node.attrs?.start ?? 1)))
          return html(node) + "\n\n";
      case "bulletList":
      case "taskList":
        return (
          children
            .map((item, i) => {
              const marker =
                node.type === "orderedList"
                  ? `${(node.attrs?.start ?? 1) + i}. `
                  : node.type === "taskList"
                    ? `- [${item.attrs?.checked ? "x" : " "}] `
                    : "- ";
              // 早期文档可能直接在列表下保存文本节点。
              const blocks = item.content ?? [];
              const content = (
                item.type === "text"
                  ? render(item)
                  : (blocks[0]?.type === "paragraph" ? "" : "<p></p>\n\n") + renderBlocks(blocks)
              ).trimEnd();
              const lines = content.split("\n");
              const indent = node.type === "orderedList" ? marker.length : 2;
              return (
                marker +
                lines[0] +
                lines
                  .slice(1)
                  .map((line) => "\n" + " ".repeat(indent) + line)
                  .join("")
              );
            })
            .join("\n\n") + "\n\n"
        );
      case "noteReference": {
        const { noteId = "", title = "" } = node.attrs ?? {};
        return /[\]|\n]/.test(noteId) || /[\]\n]/.test(title)
          ? html(node)
          : `[[note:${noteId}|${title}]]`;
      }
      case "image": {
        const { src = "", alt = "", title, width, height } = node.attrs ?? {};
        if (width || height || needsHtmlUrl(src, title)) return html(node) + "\n\n";
        return `![${escapeMarkdown(alt)}](${destination(src)}${quoteTitle(title)})\n\n`;
      }
      case "mathInline":
        return `$${node.attrs?.formula ?? ""}$`;
      case "mathBlock": {
        const formula = node.attrs?.formula ?? "";
        if (formula.trim() !== formula || /\r|^\$\$[ \t]*$/m.test(formula))
          return html(node) + "\n\n";
        return `$$\n${formula}\n$$\n\n`;
      }
      case "footnoteRef":
        return `[^${node.attrs?.id ?? "1"}]`;
      case "footnoteDef":
        if (needsHtml(node) || ambiguousFootnote(node.attrs?.id ?? "1")) return html(node) + "\n\n";
        return `[^${node.attrs?.id ?? "1"}]: ${kids()}\n\n`;
      case "table": {
        const rows = children;
        const complex =
          node.attrs?.colwidth?.some((w: unknown) => w) ||
          !rows.length ||
          rows.some((row, i) =>
            row.content?.some(
              (cell) =>
                (i === 0 && cell.type !== "tableHeader") ||
                (i > 0 && cell.type !== "tableCell") ||
                cell.attrs?.colspan > 1 ||
                cell.attrs?.rowspan > 1 ||
                cell.attrs?.colwidth?.some((w: unknown) => w) ||
                cell.content?.length !== 1 ||
                cell.content?.[0]?.type !== "paragraph" ||
                needsHtml(cell) ||
                cell.content?.[0]?.content?.some(
                  (n) =>
                    (n.type === "mathInline" && n.attrs?.formula?.includes("|")) ||
                    (n.marks?.some((m) => m.type === "code") && n.text?.includes("|")),
                ),
            ),
          ) ||
          rows.some((row) => row.content?.length !== rows[0].content?.length);
        if (complex) {
          warnings.push(
            "Complex table serialized as HTML to preserve merged cells, widths or rich content.",
          );
          return html(node) + "\n\n";
        }
        const row = (value: RichNode) =>
          "| " +
          (value.content ?? [])
            .map((cell) => render(cell.content![0]).trim().replaceAll("\n", "<br>"))
            .join(" | ") +
          " |";
        const alignments: Record<string, string> = { left: ":---", right: "---:", center: ":---:" };
        const delimiter =
          "| " +
          (rows[0].content ?? [])
            .map((cell) => alignments[cell.content?.[0]?.attrs?.textAlign] ?? "---")
            .join(" | ") +
          " |";
        return [row(rows[0]), delimiter, ...rows.slice(1).map(row)].join("\n") + "\n\n";
      }
      case "listItem":
      case "taskItem":
      case "tableRow":
      case "tableCell":
      case "tableHeader":
        return kids();
      default:
        warnings.push(`Unsupported node '${node.type}' formatting was omitted.`);
        return kids();
    }
  };
  return {
    markdown: render(document as RichNode).trimEnd() + "\n",
    warnings: [...new Set(warnings)],
  };
}

export { plainText } from "./index.js";
