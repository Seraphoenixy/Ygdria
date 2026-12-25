import { Extension } from "@tiptap/core";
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

export function computeMatches(doc: any, term: string, options: SearchOptionsState, reading = false): SearchMatch[] {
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
    if (reading && node.marks?.some((mark: {type: {name: string}}) => mark.type.name === "redacted")) {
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

type SearchMeta =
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
          }),
          apply(tr, value) {
            const meta = tr.getMeta(searchPluginKey) as SearchMeta | undefined;
            const next: SearchState = {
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
                case "setTerm":
                  next.term = meta.term;
                  next.matches = computeMatches(tr.doc, next.term, next.options, !editor.isEditable);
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
                  next.matches = computeMatches(tr.doc, next.term, next.options, !editor.isEditable);
                  next.current = next.current >= 0 ? clampCurrent(next.current, next.matches.length) : -1;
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
                  next.matches = computeMatches(tr.doc, next.term, next.options, !editor.isEditable);
                  next.current = clampCurrent(meta.index, next.matches.length);
                  syncSelection = true;
                  break;
                case "afterReplaceAll":
                  next.matches = computeMatches(tr.doc, next.term, next.options, !editor.isEditable);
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
              next.matches = from.deleted || to.deleted || from.pos >= to.pos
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
            return next;
          },
        },
        props: {
          decorations(state) {
            const s = searchPluginKey.getState(state);
            if (!s || s.matches.length === 0) return DecorationSet.empty;
            return DecorationSet.create(
              state.doc,
              s.matches.map((m, i) => {
                const attrs = {
                  class: i === s.current ? "ygdria-search-current" : "ygdria-search-match",
                };
                return m.node
                  ? Decoration.node(m.from, m.to, attrs)
                  : Decoration.inline(m.from, m.to, attrs);
              }),
            );
          },
        },
      }),
    ];
  },
});
