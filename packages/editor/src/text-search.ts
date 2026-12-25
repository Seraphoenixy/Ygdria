export interface SearchOptionsState {
  caseSensitive: boolean;
  wholeWord: boolean;
}

export function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** 汉字各自形成边界，其他字母和数字组成连续单词。 */
export function buildSearchRegex(term: string, options: SearchOptionsState): RegExp {
  const body = escapeRegex(term);
  const word = String.raw`(?!\p{Script=Han})[\p{L}\p{N}]`;
  const left = /^\p{Script=Han}/u.test(term) ? "" : "(?<!" + word + ")";
  const right = /\p{Script=Han}$/u.test(term) ? "" : "(?!" + word + ")";
  const pattern = options.wholeWord ? left + "(" + body + ")" + right : "(" + body + ")";
  return new RegExp(pattern, options.caseSensitive ? "gu" : "gui");
}

export const clampCurrent = (current: number, count: number): number =>
  count === 0 ? -1 : Math.min(Math.max(current < 0 ? 0 : current, 0), count - 1);

interface PlainMatch {
  from: number;
  to: number;
}

export function computePlainMatches(
  text: string,
  term: string,
  options: SearchOptionsState,
): PlainMatch[] {
  if (!term) return [];
  return Array.from(text.matchAll(buildSearchRegex(term, options)), (match) => ({
    from: match.index,
    to: match.index + match[0].length,
  }));
}

export function stepMatch(current: number, count: number, direction: 1 | -1) {
  return count ? (current + direction + count) % count : -1;
}

// 忽略大小写时，非 ASCII 字符的大小写折叠可能改变长度或匹配范围。
function* matchOffsets(text: string, pattern: RegExp, literal?: string) {
  if (literal && (!pattern.ignoreCase || (isAscii(literal) && isAscii(text)))) {
    const source = pattern.ignoreCase ? text.toLowerCase() : text;
    const needle = pattern.ignoreCase ? literal.toLowerCase() : literal;
    let from = source.indexOf(needle);
    while (from !== -1) {
      const to = from + needle.length;
      yield { from, to };
      from = source.indexOf(needle, to);
    }
    return;
  }
  for (const match of text.matchAll(pattern)) {
    if (match[0].length) yield { from: match.index, to: match.index + match[0].length };
  }
}

function isAscii(text: string) {
  return !/[^\x00-\x7f]/.test(text);
}

// 一个连续文本段可以由多个不同样式的节点组成，起止位置按原节点偏移返回。
export function* matchTextSpans<T extends { text: string }>(
  spans: T[],
  pattern: RegExp,
  literal?: string,
) {
  const text = spans.map((span) => span.text).join("");
  let index = 0;
  let offset = 0;
  for (const { from, to } of matchOffsets(text, pattern, literal)) {
    while (offset + spans[index].text.length <= from) offset += spans[index++].text.length;
    const start = spans[index];
    const startOffset = from - offset;
    while (offset + spans[index].text.length < to) offset += spans[index++].text.length;
    yield { start, startOffset, end: spans[index], endOffset: to - offset };
  }
}
