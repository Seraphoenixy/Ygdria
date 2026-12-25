import { useLayoutEffect, useRef, useState } from "react";
import CodeBlockLowlight from "@tiptap/extension-code-block-lowlight";
import { findChildren, type Editor } from "@tiptap/core";
import { deferBlocks, whenNearby } from "./nearby-blocks.js";
import { isDiagram, preloadDiagram } from "./diagram/index.js";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import { NodeViewContent, NodeViewWrapper, ReactNodeViewRenderer, type NodeViewProps } from "@tiptap/react";
import { useCodeBlockHost } from "./code-block-host.js";
import {
  CODE_LANGUAGES,
  editorLowlight,
  highlightCode,
  isCodeTooLarge,
  CodeBlockView,
  normalizeCodeLanguage,
} from "./code-highlighting.js";

type FlatToken = { text: string; classes: string[] };
type HighlightNode = { value?: string; properties?: { className?: string | string[] }; children?: HighlightNode[] };

function flatten(nodes: HighlightNode[] | undefined, inherited: string[] = []): FlatToken[] {
  return (nodes ?? []).flatMap((node) => {
    const own = node.properties?.className;
    const classes = [...inherited, ...(Array.isArray(own) ? own : own ? [own] : [])];
    if (node.children) return flatten(node.children, classes);
    return [{ text: node.value || "", classes }];
  });
}

function blockDecorations(block: { pos: number; node: { textContent: string; attrs: { language?: string }; nodeSize: number } }) {
  const { textContent, attrs } = block.node;
  if (isDiagram(attrs.language ?? "", textContent)) return [];
  let from = block.pos + 1;
  const decorations: Decoration[] = [];
  const highlighted = highlightCode(textContent, attrs.language);
  for (const token of flatten(highlighted.tree.children)) {
    const to = from + token.text.length;
    if (token.classes.length && to > from) decorations.push(Decoration.inline(from, to, { class: token.classes.join(" ") }));
    from = to;
  }
  return decorations;
}

function allDecorations(doc: Parameters<typeof findChildren>[0]) {
  const decorations = findChildren(doc, (node) => node.type.name === "codeBlock").flatMap((block) => blockDecorations(block as any));
  return DecorationSet.create(doc, decorations);
}

const highlightPluginKey = new PluginKey<DecorationSet>("ygdria-code-highlighting");
const pendingHighlights = new WeakMap<Editor, Set<number>>();
const editableListeners = new WeakMap<Editor, Set<() => void>>();

/** Store read-only state and notify mounted node views before the next paint. */
export function setEditorEditable(editor: Editor, editable: boolean) {
  editor.setEditable(editable, false);
  editableListeners.get(editor)?.forEach((listener) => listener());
}

function subscribeEditorEditable(editor: Editor, listener: () => void) {
  let listeners = editableListeners.get(editor);
  if (!listeners) {
    listeners = new Set();
    editableListeners.set(editor, listeners);
  }
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

function highlightNearby(editor: Editor, pos: number) {
  let pending = pendingHighlights.get(editor);
  if (!pending) {
    pending = new Set();
    pendingHighlights.set(editor, pending);
    queueMicrotask(() => {
      pendingHighlights.delete(editor);
      if (!editor.isDestroyed) {
        editor.view.dispatch(editor.state.tr.setMeta(highlightPluginKey, pending));
      }
    });
  }
  pending.add(pos);
}

function currentCodeBlock(state: any) {
  const head = state.selection.head;
  return findChildren(state.doc, (node) => node.type.name === "codeBlock")
    .find((block) => block.pos < head && block.pos + block.node.nodeSize >= head);
}

function debouncedHighlightPlugin() {
  return new Plugin<DecorationSet>({
    key: highlightPluginKey,
    state: {
      init: (_, state) => deferBlocks(state.doc.childCount) ? DecorationSet.empty : allDecorations(state.doc),
      apply(transaction, decorations, _oldState, newState) {
        const mapped = decorations.map(transaction.mapping, transaction.doc);
        const refresh = transaction.getMeta(highlightPluginKey) as "all" | "current" | Set<number> | undefined;
        if (!refresh) return mapped;
        if (refresh instanceof Set) {
          const next: Decoration[] = [];
          for (const pos of refresh) {
            if (pos < 0 || pos >= newState.doc.content.size) continue;
            const node = newState.doc.nodeAt(pos);
            if (node?.type.name !== "codeBlock") continue;
            if (!mapped.find(pos + 1, pos + node.nodeSize - 1).length)
              next.push(...blockDecorations({ node, pos }));
          }
          return mapped.add(newState.doc, next);
        }
        if (refresh === "all") return allDecorations(newState.doc);
        const block = currentCodeBlock(newState);
        if (!block) return mapped;
        const from = block.pos + 1;
        const to = block.pos + block.node.nodeSize - 1;
        return mapped.remove(mapped.find(from, to)).add(newState.doc, blockDecorations(block as any));
      },
    },
    props: { decorations: (state) => highlightPluginKey.getState(state) },
    view(_view) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      return {
        update(nextView, previousState) {
          if (nextView.state.doc.eq(previousState.doc) && nextView.state.selection.eq(previousState.selection)) return;
          const oldCount = findChildren(previousState.doc, (node) => node.type.name === "codeBlock").length;
          const newCount = findChildren(nextView.state.doc, (node) => node.type.name === "codeBlock").length;
          const changedInCode = previousState.selection.$head.parent.type.name === "codeBlock" || nextView.state.selection.$head.parent.type.name === "codeBlock";
          if (oldCount === newCount && !changedInCode) return;
          if (timer) clearTimeout(timer);
          timer = setTimeout(() => {
            if (!nextView.isDestroyed) nextView.dispatch(nextView.state.tr.setMeta(highlightPluginKey, oldCount === newCount ? "current" : "all"));
          }, 120);
        },
        destroy() { if (timer) clearTimeout(timer); },
      };
    },
  });
}

function CodeBlockNodeView({ node, updateAttributes, editor, getPos }: NodeViewProps) {
  const code = node.textContent;
  const language = normalizeCodeLanguage(node.attrs.language);
  const diagram = isDiagram(language, code);
  const { tr, initialDiagram, diagramMode } = useCodeBlockHost();
  const [active, setActive] = useState(() => {
    if (diagram && code === initialDiagram) return true;
    const count = editor.state.doc.childCount;
    const deferDiagram = diagram && count > 1 && !editor.isEditable;
    return !deferBlocks(count) && !(deferDiagram && typeof IntersectionObserver !== "undefined");
  });
  const [editable, setEditable] = useState(editor.isEditable);
  const codePreRef = useRef<HTMLPreElement>(null);
  useLayoutEffect(() => {
    const pre = codePreRef.current;
    if (active || !pre) return;
    const preview = diagramMode === "reader" && diagram && !editor.isEditable && !isCodeTooLarge(code);
    if (preview) void preloadDiagram(code);
    return whenNearby(pre, () => {
      if (editor.isDestroyed) return;
      if (!diagram) {
        const pos = getPos();
        if (typeof pos === "number") highlightNearby(editor, pos);
      }
      setActive(true);
    }, preview);
  }, [active, editor, getPos, diagram, code, diagramMode]);
  useLayoutEffect(() => {
    if (!active) return;
    const syncEditable = () => setEditable(editor.isEditable);
    syncEditable();
    const unsubscribe = subscribeEditorEditable(editor, syncEditable);
    const observer = new MutationObserver(syncEditable);
    observer.observe(editor.view.dom, { attributes: true, attributeFilter: ["contenteditable"] });
    return () => {
      unsubscribe();
      observer.disconnect();
    };
  }, [active, editor]);
  const languagePicker = active && (
    <select
      value={language}
      disabled={!editable}
      onMouseDown={(event) => event.stopPropagation()}
      onChange={(event) => updateAttributes({ language: event.target.value })}
      aria-label={tr("codeLanguage")}
    >
      {!CODE_LANGUAGES.some((item) => item.value === language) && (
        <option value={language}>{language}</option>
      )}
      {CODE_LANGUAGES.map((item) => (
        <option key={item.value} value={item.value}>
          {item.label}
        </option>
      ))}
    </select>
  );
  return (
    <CodeBlockView
      code={code}
      language={language}
      editor={{ active, editable, languagePicker, codePreRef, Wrapper: NodeViewWrapper }}
    >
      <NodeViewContent as={"code" as any} />
    </CodeBlockView>
  );
}

export const YgdriaCodeBlock = CodeBlockLowlight.extend({
  addNodeView() { return ReactNodeViewRenderer(CodeBlockNodeView); },
  addProseMirrorPlugins() { return [debouncedHighlightPlugin()]; },
}).configure({ lowlight: editorLowlight, defaultLanguage: "plaintext", enableTabIndentation: true, tabSize: 4 });
