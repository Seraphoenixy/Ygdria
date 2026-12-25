import { buildSearchRegex, matchTextSpans } from "./text-search.js";

const skip =
  "[aria-hidden=true],[data-ygdria-redacted],.ygdria-code-block-toolbar,.diagram-tools,annotation,button";
const boundary = "p,pre,div,h1,h2,h3,h4,h5,h6,li,td,th,br,hr,img,blockquote,summary,details,figure";

// 静态正文的链接、强调和高亮标记可以分割连续文本。块边界和非正文控件中断匹配。
export function findDocumentRanges(parent: HTMLElement, term: string, limit = 5000) {
  const ranges: Range[] = [];
  if (!term || limit <= 0) return ranges;
  const pattern = buildSearchRegex(term, { caseSensitive: false, wholeWord: false });
  const run: { node: Text; text: string }[] = [];
  function flush() {
    if (!run.length) return;
    for (const { start, startOffset, end, endOffset } of matchTextSpans(run, pattern)) {
      const range = parent.ownerDocument.createRange();
      range.setStart(start.node, startOffset);
      range.setEnd(end.node, endOffset);
      ranges.push(range);
      if (ranges.length >= limit) break;
    }
    run.length = 0;
  }
  function visit(element: Element) {
    for (const node of element.childNodes) {
      if (ranges.length >= limit) return;
      if (node instanceof Text && node.data) run.push({ node, text: node.data });
      if (!(node instanceof Element)) continue;
      if (node.matches(skip)) {
        flush();
        continue;
      }
      const block = node.matches(boundary);
      if (block) flush();
      visit(node);
      if (block) flush();
    }
  }
  visit(parent);
  flush();
  return ranges;
}
