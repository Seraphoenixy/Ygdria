import { useLayoutEffect, useRef, useState } from "react";
import CodeBlockLowlight from "@tiptap/extension-code-block-lowlight";
import { findChildren, type Editor } from "@tiptap/core";
import { deferBlocks, whenNearby } from "./nearby-blocks.js";
import { isDiagram, preloadDiagram } from "./diagram/index.js";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import {
  NodeViewContent,
  NodeViewWrapper,
  ReactNodeViewRenderer,
  type NodeViewProps,
} from "@tiptap/react";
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
type HighlightNode = {
  value?: string;
  properties?: { className?: string | string[] };
  children?: HighlightNode[];
};

function flatten(nodes: HighlightNode[] | undefined, inherited: string[] = []): FlatToken[] {
  return (nodes ?? []).flatMap((node) => {
    const own = node.properties?.className;
    const classes = [...inherited, ...(Array.isArray(own) ? own : own ? [own] : [])];
    if (node.children) return flatten(node.children, classes);
    return [{ text: node.value || "", classes }];
  });
}

function blockDecorations(block: {
  pos: number;
  node: { textContent: string; attrs: { language?: string }; nodeSize: number };
}) {
  const { textContent, attrs } = block.node;
  if (isDiagram(attrs.language ?? "", textContent)) return [];
  let from = block.pos + 1;
  const decorations: Decoration[] = [];
  const highlighted = highlightCode(textContent, attrs.language);
  for (const token of flatten(highlighted.tree.children)) {
    const to = from + token.text.length;
    if (token.classes.length && to > from)
      decorations.push(Decoration.inline(from, to, { class: token.classes.join(" ") }));
    from = to;
  }
  return decorations;
}

function allDecorations(doc: Parameters<typeof findChildren>[0]) {
  const decorations = findChildren(doc, (node) => node.type.name === "codeBlock").flatMap((block) =>
    blockDecorations(block as any),
  );
  return DecorationSet.create(doc, decorations);
}

type Highlights = { decorations: DecorationSet; dirty: Set<number> };
const highlightPluginKey = new PluginKey<Highlights>("ygdria-code-highlighting");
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

function debouncedHighlightPlugin() {
  return new Plugin<Highlights>({
    key: highlightPluginKey,
    state: {
      init: (_, state) => ({
        decorations: deferBlocks(state.doc.childCount)
          ? DecorationSet.empty
          : allDecorations(state.doc),
        dirty: new Set<number>(),
      }),
      apply(tr, previous) {
        const refresh = tr.getMeta(highlightPluginKey) as Set<number> | "dirty" | undefined;
        if (!tr.docChanged && !refresh) return previous;
        const doc = tr.doc;
        let decorations = previous.decorations.map(tr.mapping, doc);
        let dirty = previous.dirty;
        if (tr.docChanged) {
          dirty = new Set<number>();
          for (const pos of previous.dirty) {
            const mapped = tr.mapping.mapResult(pos);
            if (!mapped.deleted) dirty.add(mapped.pos);
          }
          // 操作范围使用最终文档坐标。转换为普通段落时移除保留下来的语法标记。
          const visit = (from: number, to: number) => {
            doc.nodesBetween(from, to, (node, pos) => {
              if (!node.isTextblock) return;
              if (node.type.name === "codeBlock") dirty.add(pos);
              else if (decorations !== DecorationSet.empty) {
                const stale = decorations.find(pos + 1, pos + node.nodeSize - 1);
                if (stale.length) decorations = decorations.remove(stale);
              }
              return false;
            });
          };
          if (tr.mapping.maps.length > 32) {
            const start = tr.before.content.findDiffStart(doc.content);
            if (start !== null)
              visit(start, Math.max(start, tr.before.content.findDiffEnd(doc.content)?.b ?? start));
          } else {
            tr.mapping.maps.forEach((map, index) => {
              const rest = tr.mapping.slice(index + 1);
              const step = tr.steps[index];
              // 节点属性步骤没有位置映射，按步骤记录的位置更新语言。
              if ("pos" in step && typeof step.pos === "number") {
                const pos = rest.map(step.pos);
                if (doc.nodeAt(pos)?.type.name === "codeBlock") dirty.add(pos);
              }
              map.forEach((_a, _b, from, to) => {
                const start = rest.map(from, -1),
                  end = rest.map(to, 1);
                visit(Math.min(start, end), Math.max(start, end));
              });
            });
          }
        }
        if (refresh) {
          const next: Decoration[] = [];
          for (const pos of refresh === "dirty" ? dirty : refresh) {
            if (pos < 0 || pos >= doc.content.size) continue;
            const node = doc.nodeAt(pos);
            if (node?.type.name !== "codeBlock") continue;
            const old = decorations.find(pos + 1, pos + node.nodeSize - 1);
            if (refresh !== "dirty" && old.length) continue;
            decorations = decorations.remove(old);
            for (const token of blockDecorations({ node, pos })) next.push(token);
          }
          decorations = decorations.add(doc, next);
          if (refresh === "dirty") dirty = new Set();
        }
        return { decorations, dirty };
      },
    },
    props: { decorations: (state) => highlightPluginKey.getState(state)?.decorations },
    view() {
      let timer: ReturnType<typeof setTimeout> | undefined;
      return {
        update(view, previous) {
          if (
            view.state.doc === previous.doc ||
            !highlightPluginKey.getState(view.state)?.dirty.size
          )
            return;
          clearTimeout(timer);
          timer = setTimeout(() => {
            if (!view.isDestroyed)
              view.dispatch(view.state.tr.setMeta(highlightPluginKey, "dirty"));
          }, 120);
        },
        destroy() {
          clearTimeout(timer);
        },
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
    const preview =
      diagramMode === "reader" && diagram && !editor.isEditable && !isCodeTooLarge(code);
    if (preview) void preloadDiagram(code);
    return whenNearby(
      pre,
      () => {
        if (editor.isDestroyed) return;
        if (!diagram) {
          const pos = getPos();
          if (typeof pos === "number") highlightNearby(editor, pos);
        }
        setActive(true);
      },
      preview,
    );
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
  addNodeView() {
    return ReactNodeViewRenderer(CodeBlockNodeView);
  },
  addProseMirrorPlugins() {
    return [debouncedHighlightPlugin()];
  },
}).configure({
  lowlight: editorLowlight,
  defaultLanguage: "plaintext",
  enableTabIndentation: true,
  tabSize: 4,
});
