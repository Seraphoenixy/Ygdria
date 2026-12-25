import { Extension, type Editor } from "@tiptap/core";
import type { Node } from "@tiptap/pm/model";
import { Plugin, PluginKey, TextSelection, type Transaction } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";

import {
  buildSearchRegex,
  clampCurrent,
  matchTextSpans,
  stepMatch,
  type SearchOptionsState,
} from "./text-search.js";
export { buildSearchRegex, escapeRegex, type SearchOptionsState } from "./text-search.js";

export interface SearchMatch {
  from: number;
  to: number;
  node?: boolean;
}

interface SearchState {
  term: string;
  options: SearchOptionsState;
  matches: SearchMatch[];
  current: number;
  viewport?: SearchViewportRange;
  decorations: DecorationSet;
  native?: boolean;
}

export const searchPluginKey = new PluginKey<SearchState>("ygdria-search-replace");

export interface SearchViewportRange {
  from: number;
  to: number;
}

export function findMatchIndexInRange(
  matches: ReadonlyArray<{ from: number; to: number }>,
  range?: SearchViewportRange,
): number {
  if (!range || matches.length === 0) return -1;
  return matches.findIndex((match) => match.to >= range.from && match.from <= range.to);
}

export function findNextMatchIndex(
  matches: ReadonlyArray<{ from: number; to: number }>,
  anchorPos?: number,
): number {
  if (matches.length === 0) return -1;
  if (anchorPos === undefined) return 0;
  const idx = matches.findIndex((match) => match.from >= anchorPos);
  return idx >= 0 ? idx : 0;
}

export function findPrevMatchIndex(
  matches: ReadonlyArray<{ from: number; to: number }>,
  anchorPos?: number,
): number {
  if (matches.length === 0) return -1;
  if (anchorPos === undefined) return matches.length - 1;
  for (let i = matches.length - 1; i >= 0; i--) {
    if (matches[i].to <= anchorPos || matches[i].from < anchorPos) return i;
  }
  return matches.length - 1;
}

declare module "@tiptap/core" {
  interface Commands<ReturnType> {
    searchReplace: {
      setSearchTerm: (term: string, viewportRange?: SearchViewportRange) => ReturnType;
      setSearchOptions: (options: Partial<SearchOptionsState>) => ReturnType;
      searchNext: (anchorPos?: number) => ReturnType;
      searchPrev: (anchorPos?: number) => ReturnType;
      revealSearchSnippet: (snippet: string) => ReturnType;
      replaceCurrent: (replacement: string) => ReturnType;
      replaceAll: (replacement: string) => ReturnType;
      clearSearch: () => ReturnType;
    };
  }
}

export function computeMatches(
  doc: any,
  term: string,
  options: SearchOptionsState,
  reading = false,
): SearchMatch[] {
  const matches: SearchMatch[] = [];
  if (!term) return matches;
  const regex = buildSearchRegex(term, options);
  const literal = options.wholeWord ? undefined : term;
  const run: { text: string; pos: number; atomSize?: number }[] = [];
  let endPos = -1;
  function flush() {
    if (!run.length) return;
    for (const { start, startOffset, end, endOffset } of matchTextSpans(run, regex, literal)) {
      const from = start.atomSize ? start.pos : start.pos + startOffset;
      const to = end.pos + (end.atomSize ?? endOffset);
      matches.push(start === end && start.atomSize ? { from, to, node: true } : { from, to });
    }
    run.length = 0;
  }
  doc.descendants((node: any, pos: number) => {
    if (
      reading &&
      node.marks?.some((mark: { type: { name: string } }) => mark.type.name === "redacted")
    ) {
      flush();
      return;
    }
    const isReference = node.type?.name === "noteReference";
    const text = isReference
      ? node.attrs?.title || node.attrs?.noteId || ""
      : node.isText
        ? node.text
        : "";
    if (typeof text !== "string" || !text) return;
    if (pos !== endPos) flush();
    const atomSize = isReference
      ? typeof node.nodeSize === "number"
        ? node.nodeSize
        : 1
      : undefined;
    run.push({ text, pos, atomSize });
    endPos = pos + (atomSize ?? text.length);
  });
  flush();
  return matches;
}

function findSnippetMatch(doc: Node, snippet: string): SearchMatch | undefined {
  const marked = /<mark>([\s\S]+?)<\/mark>/.exec(snippet);
  if (!marked) return;

  // Contiguous inline nodes share one text run; separate blocks are joined by a space.
  let indexedText = "";
  let prevEnd: number | undefined;
  const spans: Array<{ start: number; end: number; position: number; atomSize?: number }> = [];
  doc.descendants((node, position) => {
    const reference = node.type.name === "noteReference";
    const text = reference ? node.attrs.title : node.text;
    if (typeof text !== "string" || !text) return;
    if (spans.length && prevEnd !== position) indexedText += " ";
    const start = indexedText.length;
    indexedText += text;
    spans.push({
      start,
      end: indexedText.length,
      position,
      atomSize: reference ? node.nodeSize : undefined,
    });
    prevEnd = position + (reference ? node.nodeSize : text.length);
  });

  const context = snippet.replaceAll(/<\/?mark>/g, "").replace(/^…|…$/g, "");
  const beforeMatch = snippet.slice(0, marked.index).replace(/^…/, "");
  const contextIndex = indexedText.indexOf(context);
  const offset =
    contextIndex >= 0 ? contextIndex + beforeMatch.length : indexedText.indexOf(marked[1]);
  if (offset < 0) return;
  if (contextIndex < 0 && indexedText.indexOf(marked[1], offset + 1) >= 0) return;

  const startSpan = spans.find(({ start, end }) => offset >= start && offset < end);
  const matchEnd = offset + marked[1].length;
  const endSpan = spans.find(({ start, end }) => matchEnd > start && matchEnd <= end) ?? startSpan;
  if (!startSpan || !endSpan) return;
  if (startSpan.atomSize) {
    return { from: startSpan.position, to: startSpan.position + startSpan.atomSize, node: true };
  }
  return {
    from: startSpan.position + offset - startSpan.start,
    to: endSpan.position + matchEnd - endSpan.start,
  };
}

const lineOffsets = new WeakMap<Node, number[]>();
export function getRichViewportRange(editor: Editor | null): SearchViewportRange | undefined {
  if (!editor || editor.isDestroyed || typeof editor.view?.posAtCoords !== "function") {
    return undefined;
  }
  const scroller = editor.view.dom.closest(".document-scroll") ?? editor.view.dom.parentElement;
  const rect = scroller?.getBoundingClientRect();
  if (!rect || rect.height <= 0 || rect.width <= 0) return undefined;
  const doc = editor.state.doc;
  const block = doc.firstChild;
  const pre =
    doc.childCount === 1 && block?.type.name === "codeBlock"
      ? editor.view.dom.querySelector<HTMLElement>(".is-fixed-lines > pre")
      : null;
  if (pre && block) {
    const height = Number.parseFloat(pre.style.lineHeight);
    if (height > 0) {
      let offsets = lineOffsets.get(block);
      if (!offsets) {
        const text = block.textContent;
        offsets = [1];
        for (let i = text.indexOf("\n"); i >= 0; i = text.indexOf("\n", i + 1)) offsets.push(i + 2);
        lineOffsets.set(block, offsets);
      }
      const top = pre.getBoundingClientRect().top;
      const first = Math.max(0, Math.floor((rect.top - top) / height));
      const last = Math.max(0, Math.ceil((rect.bottom - top) / height));
      return {
        from: offsets[first] ?? doc.content.size,
        to: (offsets[last] ?? doc.content.size) - 1,
      };
    }
  }
  const x = rect.left + Math.min(32, rect.width / 2);
  const top = editor.view.posAtCoords({ left: x, top: rect.top + 8 });
  const bottom = editor.view.posAtCoords({ left: x, top: rect.bottom - 8 });
  if (!top && !bottom) return undefined;
  const from = top ? top.pos : 0;
  const to = bottom ? bottom.pos : editor.state.doc.content.size;
  return { from: Math.min(from, to), to: Math.max(from, to) };
}

const windowSize = 512;
function windowIndices(state: SearchState) {
  const { matches, current, viewport } = state;

  let start = 0;
  if (matches.length > windowSize) {
    if (viewport) {
      let high = matches.length;
      while (start < high) {
        const mid = (start + high) >>> 1;
        if (matches[mid].to < viewport.from) start = mid + 1;
        else high = mid;
      }
      start = Math.max(0, start - 32);
    } else start = Math.max(0, current - 32);
  }
  const end = Math.min(matches.length, start + windowSize);
  const indices: number[] = [];
  for (let i = start; i < end; i++) indices.push(i);
  if (current >= 0 && (current < start || current >= end)) indices.push(current);
  return indices;
}

function decorate(doc: Node, state: SearchState) {
  const { matches, current } = state;
  if (!matches.length || state.native) return DecorationSet.empty;
  const decorations: Decoration[] = [];
  const add = (i: number) => {
    const m = matches[i];
    const attrs = { class: i === current ? "ygdria-search-current" : "ygdria-search-match" };
    decorations.push(
      m.node ? Decoration.node(m.from, m.to, attrs) : Decoration.inline(m.from, m.to, attrs),
    );
  };
  for (const index of windowIndices(state)) add(index);
  return DecorationSet.create(doc, decorations);
}

// 长代码只更新浏览器的绘制范围，保持源码文本节点和行框不变。
function codeHighlights(view: import("@tiptap/pm/view").EditorView) {
  const owned = new Map<string, Range[]>();
  function clear() {
    for (const [name, ranges] of owned) {
      const group = CSS.highlights.get(name);
      for (const range of ranges) group?.delete(range);
      if (!group?.size) CSS.highlights.delete(name);
    }
    owned.clear();
  }
  return {
    clear,
    stale() {
      for (const ranges of owned.values())
        if (ranges.some((range) => range.collapsed || !range.startContainer.isConnected))
          return true;
      return false;
    },
    paint(state: SearchState | undefined) {
      clear();
      if (!state?.native) return;
      for (const index of windowIndices(state)) {
        const match = state.matches[index];
        const from = view.domAtPos(match.from, 1);
        const to = view.domAtPos(match.to, -1);
        const range = view.dom.ownerDocument.createRange();
        range.setStart(from.node, from.offset);
        range.setEnd(to.node, to.offset);
        const name = index === state.current ? "ygdria-current" : "ygdria-matches";
        if (!owned.has(name)) owned.set(name, []);
        owned.get(name)!.push(range);
      }
      for (const [name, ranges] of owned) {
        const group = CSS.highlights.get(name) ?? new Highlight();
        for (const range of ranges) group.add(range);
        CSS.highlights.set(name, group);
      }
    },
  };
}

type SearchMeta =
  | { type: "viewport"; range: SearchViewportRange }
  | { type: "setTerm"; term: string; viewportRange?: SearchViewportRange }
  | { type: "reveal"; match: SearchMatch }
  | { type: "setOptions"; options: Partial<SearchOptionsState> }
  | { type: "next"; anchorPos?: number }
  | { type: "prev"; anchorPos?: number }
  | { type: "afterReplace"; index: number }
  | { type: "afterReplaceAll" }
  | { type: "clear" };

export const SearchReplace = Extension.create({
  name: "searchReplace",
  addCommands() {
    return {
      setSearchTerm:
        (term: string, viewportRange?: SearchViewportRange) =>
        ({ dispatch, tr }: { dispatch?: (tr: Transaction) => void; tr: Transaction }) => {
          if (dispatch) {
            tr.setMeta(searchPluginKey, { type: "setTerm", term, viewportRange } as SearchMeta);
          }
          return true;
        },
      setSearchOptions:
        (options: Partial<SearchOptionsState>) =>
        ({ dispatch, tr }: { dispatch?: (tr: Transaction) => void; tr: Transaction }) => {
          if (dispatch) tr.setMeta(searchPluginKey, { type: "setOptions", options } as SearchMeta);
          return true;
        },
      searchNext:
        (anchorPos?: number) =>
        ({ dispatch, tr }: { dispatch?: (tr: Transaction) => void; tr: Transaction }) => {
          if (dispatch) tr.setMeta(searchPluginKey, { type: "next", anchorPos } as SearchMeta);
          return true;
        },
      searchPrev:
        (anchorPos?: number) =>
        ({ dispatch, tr }: { dispatch?: (tr: Transaction) => void; tr: Transaction }) => {
          if (dispatch) tr.setMeta(searchPluginKey, { type: "prev", anchorPos } as SearchMeta);
          return true;
        },
      revealSearchSnippet:
        (snippet) =>
        ({ dispatch, tr }) => {
          const match = findSnippetMatch(tr.doc, snippet);
          if (!match) return false;
          if (dispatch) tr.setMeta(searchPluginKey, { type: "reveal", match } satisfies SearchMeta);
          return true;
        },
      replaceCurrent:
        (replacement: string) =>
        ({ state, dispatch, tr }: any) => {
          const s = searchPluginKey.getState(state) as SearchState | undefined;
          if (!s || s.current < 0 || !s.matches[s.current]) return false;
          const { from, to } = s.matches[s.current];
          tr.insertText(replacement, from, to);
          tr.setMeta(searchPluginKey, { type: "afterReplace", index: s.current } as SearchMeta);
          if (dispatch) dispatch(tr);
          return true;
        },
      replaceAll:
        (replacement: string) =>
        ({ state, dispatch, tr }: any) => {
          const s = searchPluginKey.getState(state) as SearchState | undefined;
          if (!s || s.matches.length === 0) return false;
          // Apply from the last match backwards so earlier positions stay valid.
          const sorted = [...s.matches].sort((a, b) => b.from - a.from);
          for (const m of sorted) tr.insertText(replacement, m.from, m.to);
          tr.setMeta(searchPluginKey, { type: "afterReplaceAll" } as SearchMeta);
          if (dispatch) dispatch(tr);
          return true;
        },
      clearSearch:
        () =>
        ({ dispatch, tr }: { dispatch?: (tr: Transaction) => void; tr: Transaction }) => {
          if (dispatch) tr.setMeta(searchPluginKey, { type: "clear" } as SearchMeta);
          return true;
        },
    };
  },
  addProseMirrorPlugins() {
    const editor = this.editor;
    return [
      new Plugin<SearchState>({
        key: searchPluginKey,
        state: {
          init: (): SearchState => ({
            term: "",
            options: { caseSensitive: false, wholeWord: false },
            matches: [],
            current: -1,
            decorations: DecorationSet.empty,
          }),
          apply(tr, value) {
            const meta = tr.getMeta(searchPluginKey) as SearchMeta | undefined;
            if (!meta && !tr.docChanged) return value;
            const next: SearchState = {
              viewport: value.viewport,
              decorations: value.decorations,
              term: value.term,
              options: value.options,
              matches: value.matches,
              current: value.current,
            };
            let syncSelection = false;
            if (meta) {
              switch (meta.type) {
                case "reveal":
                  next.term = "";
                  next.matches = [meta.match];
                  next.current = 0;
                  break;
                case "viewport":
                  next.viewport = meta.range;
                  break;
                case "setTerm":
                  next.viewport = meta.viewportRange;
                  next.term = meta.term;
                  next.matches = computeMatches(
                    tr.doc,
                    next.term,
                    next.options,
                    !editor.isEditable,
                  );
                  if (meta.viewportRange) {
                    next.current = findMatchIndexInRange(next.matches, meta.viewportRange);
                    syncSelection = next.current >= 0;
                  } else {
                    next.current = next.matches.length ? 0 : -1;
                    syncSelection = true;
                  }
                  break;
                case "setOptions":
                  next.options = { ...next.options, ...meta.options };
                  next.matches = computeMatches(
                    tr.doc,
                    next.term,
                    next.options,
                    !editor.isEditable,
                  );
                  next.current =
                    next.current >= 0 ? clampCurrent(next.current, next.matches.length) : -1;
                  syncSelection = next.current >= 0;
                  break;
                case "next":
                  if (next.matches.length) {
                    next.current =
                      next.current < 0
                        ? findNextMatchIndex(next.matches, meta.anchorPos)
                        : stepMatch(next.current, next.matches.length, 1);
                    syncSelection = true;
                  }
                  break;
                case "prev":
                  if (next.matches.length) {
                    next.current =
                      next.current < 0
                        ? findPrevMatchIndex(next.matches, meta.anchorPos)
                        : stepMatch(next.current, next.matches.length, -1);
                    syncSelection = true;
                  }
                  break;
                case "afterReplace":
                  next.matches = computeMatches(
                    tr.doc,
                    next.term,
                    next.options,
                    !editor.isEditable,
                  );
                  next.current = clampCurrent(meta.index, next.matches.length);
                  syncSelection = true;
                  break;
                case "afterReplaceAll":
                  next.matches = computeMatches(
                    tr.doc,
                    next.term,
                    next.options,
                    !editor.isEditable,
                  );
                  next.current = -1;
                  syncSelection = false;
                  break;
                case "clear":
                  next.term = "";
                  next.matches = [];
                  next.current = -1;
                  syncSelection = false;
                  break;
              }
            } else if (tr.docChanged && !next.term && next.matches.length) {
              const match = next.matches[0];
              const from = tr.mapping.mapResult(match.from, 1);
              const to = tr.mapping.mapResult(match.to, -1);
              next.matches =
                from.deleted || to.deleted || from.pos >= to.pos
                  ? []
                  : [{ ...match, from: from.pos, to: to.pos }];
              next.current = next.matches.length ? 0 : -1;
            } else if (tr.docChanged) {
              // Content was edited: recompute matches but keep the active match
              // in place without hijacking the user's caret.
              next.matches = computeMatches(tr.doc, next.term, next.options, !editor.isEditable);
              next.current = clampCurrent(next.current, next.matches.length);
            }
            if (syncSelection && next.current >= 0 && next.matches[next.current]) {
              const m = next.matches[next.current];
              tr.setSelection(TextSelection.create(tr.doc, m.from, m.to));
            }
            if (tr.docChanged && next.viewport)
              next.viewport = {
                from: tr.mapping.map(next.viewport.from),
                to: tr.mapping.map(next.viewport.to),
              };
            next.native =
              !!next.term &&
              !!next.matches.length &&
              tr.doc.childCount === 1 &&
              tr.doc.firstChild?.type.name === "codeBlock" &&
              (tr.doc.content.size > 102400 || next.matches.length > windowSize) &&
              typeof Highlight !== "undefined" &&
              typeof CSS !== "undefined" &&
              !!CSS.highlights;
            next.decorations = decorate(tr.doc, next);
            return next;
          },
        },
        view(view) {
          const highlights = codeHighlights(view);
          highlights.paint(searchPluginKey.getState(view.state));
          let frame = 0;
          const refresh = () => {
            frame = 0;
            const s = searchPluginKey.getState(view.state);
            if (!s || s.matches.length <= windowSize) return;
            const range = getRichViewportRange(editor);
            if (range && (range.from !== s.viewport?.from || range.to !== s.viewport.to)) {
              view.dispatch(
                view.state.tr.setMeta(searchPluginKey, {
                  type: "viewport",
                  range,
                } satisfies SearchMeta),
              );
            }
          };
          const schedule = () => {
            if (!frame && (searchPluginKey.getState(view.state)?.matches.length ?? 0) > windowSize)
              frame = requestAnimationFrame(refresh);
          };
          window.addEventListener("scroll", schedule, true);
          window.addEventListener("resize", schedule);
          return {
            update(current, previous) {
              const state = searchPluginKey.getState(current.state);
              if (
                state !== searchPluginKey.getState(previous) ||
                (state?.native && highlights.stale())
              )
                highlights.paint(state);
              if (
                current.state.doc !== previous.doc ||
                searchPluginKey.getState(current.state)?.matches !==
                  searchPluginKey.getState(previous)?.matches
              )
                schedule();
            },
            destroy() {
              highlights.clear();
              if (frame) cancelAnimationFrame(frame);
              window.removeEventListener("scroll", schedule, true);
              window.removeEventListener("resize", schedule);
            },
          };
        },
        props: {
          decorations(state) {
            return searchPluginKey.getState(state)?.decorations ?? DecorationSet.empty;
          },
        },
      }),
    ];
  },
});
