import DOMPurify from "dompurify";
import { markdownToTiptap, orderedListType, richTextStyles } from "@ygdria/document/markdown";

const attributes = [
  "align",
  "alt",
  "title",
  "width",
  "height",
  "href",
  "src",
  "start",
  "colspan",
  "rowspan",
  "data-colwidth",
  "data-type",
  "data-checked",
  "data-ygdria-redacted",
  "data-ygdria-footnote-ref",
  "data-ygdria-footnote-def",
  "data-footnote-id",
  "open",
  "type",
  "class",
  "id",
  "data-formula",
  "data-ygdria-math-block",
  "data-ygdria-math-inline",
  "data-note-title",
  "data-note-id",
  "data-language",
];

const textColor =
  /^(?:#[\da-f]{3,8}|[a-z]+|(?:rgb|hsl)a?\([\d.,%\s]+\)|var\(--editor-(?:text|highlight)-(?:default|\d+)\))$/i;

function applyTextStyle(node: HTMLElement, value: string) {
  const css = richTextStyles(value);
  if (node.tagName === "SPAN") {
    if (css.color && textColor.test(css.color)) node.style.color = css.color;
    if (/^\d+(?:\.\d+)?(?:px|pt)$/.test(css.fontSize)) node.style.fontSize = css.fontSize;
  } else if (
    node.tagName === "MARK" &&
    css.backgroundColor &&
    textColor.test(css.backgroundColor)
  ) {
    node.style.backgroundColor = css.backgroundColor;
  } else if (node.matches("p,h1,h2,h3,h4,h5,h6") && css.textAlign) {
    node.style.textAlign = css.textAlign;
  } else if (node instanceof HTMLOListElement && !node.type) {
    const type = orderedListType(css.listStyleType);
    if (type) node.type = type;
  }
}

const sanitizer = DOMPurify(window);
const styles = new WeakMap<Element, string>();
sanitizer.addHook("uponSanitizeAttribute", (node, attr) => {
  if (attr.attrName === "style") styles.set(node, attr.attrValue);
});
sanitizer.addHook("afterSanitizeAttributes", (node) => {
  if (!(node instanceof HTMLElement)) return;
  if (node instanceof HTMLTableCellElement) {
    // Use the browser's bounded spans before allocating table columns.
    if (node.hasAttribute("colspan")) node.setAttribute("colspan", String(node.colSpan));
    if (node.hasAttribute("rowspan"))
      node.rowSpan = Math.min(node.rowSpan, node.closest("table")?.rows.length ?? 1);
  }
  const style = styles.get(node);
  if (style) applyTextStyle(node, style);
  if (node.matches("p,h1,h2,h3,h4,h5,h6") && !node.style.textAlign) {
    const align = node.getAttribute("align") || "";
    if (/^(left|center|right|justify)$/.test(align)) node.style.textAlign = align;
  }
  // The HTML parser only needs language classes on code elements.
  if (node.tagName !== "CODE") node.removeAttribute("class");
});

function sanitizeHtml(html: string) {
  const fragment = sanitizer.sanitize(html, {
    ALLOWED_TAGS: (
      "a abbr b blockquote br code del details div em h1 h2 h3 h4 h5 h6 hr i img " +
      "kbd li mark ol p pre s small span strong sub summary sup table tbody td th thead tr u ul"
    ).split(" "),
    ALLOWED_ATTR: attributes,
    ALLOW_DATA_ATTR: false,
    ALLOW_ARIA_ATTR: false,
    RETURN_DOM_FRAGMENT: true,
  });
  for (const node of fragment.querySelectorAll("[id]")) {
    const anchor = document.createElement("span");
    anchor.dataset.fileAnchor = node.id;
    node.removeAttribute("id");
    if (node.matches("h1,h2,h3,h4,h5,h6,p,td,th,li")) node.prepend(anchor);
    else node.before(anchor);
  }
  const template = document.createElement("template");
  template.content.append(fragment);
  return template.innerHTML;
}

export function parse(source: string) {
  return markdownToTiptap(source, { sanitizeHtml, preserveCodeWhitespace: true }).document;
}

// 每次读取仍以磁盘内容为准。仅保留最近四份较小文档的解析结果。
const recent = new Map<string, { source: string; content: ReturnType<typeof parse> }>();

export function parseFile(id: string, source: string) {
  const previous = recent.get(id);
  recent.delete(id);
  if (previous?.source === source) {
    recent.set(id, previous);
    return previous.content;
  }
  const content = parse(source);
  if (source.length <= 256 * 1024) {
    const oldest = recent.keys().next();
    if (recent.size >= 4 && !oldest.done) recent.delete(oldest.value);
    recent.set(id, { source, content });
  }
  return content;
}
