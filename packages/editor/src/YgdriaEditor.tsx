import { sameDocument } from "@ygdria/document";
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { X } from "lucide-react";
import { EditorContent, NodeViewContent, NodeViewWrapper, ReactNodeViewRenderer, useEditor, type NodeViewProps } from "@tiptap/react";
import StarterKit from "@tiptap/starter-kit";
import { Table } from "@tiptap/extension-table";
import TableRow from "@tiptap/extension-table-row";
import TableHeader from "@tiptap/extension-table-header";
import TableCell from "@tiptap/extension-table-cell";
import TaskList from "@tiptap/extension-task-list";
import TaskItem from "@tiptap/extension-task-item";
import Link from "@tiptap/extension-link";
import Image from "@tiptap/extension-image";
import { Highlight } from "@tiptap/extension-highlight";
import { TextAlign } from "@tiptap/extension-text-align";
import { Underline } from "@tiptap/extension-underline";
import { TextStyle, Color, FontSize } from "@tiptap/extension-text-style";
import { Extension, Node, isActive, type Editor } from "@tiptap/core";
import type { NoteContent } from "@ygdria/document";
import { hasPastedContent, normalizePastedHtml, pasteClipboardHtml } from "./clipboard.js";
import { markdownToTiptap, tiptapToMarkdown } from "@ygdria/document/markdown";
import { orderedListType } from "@ygdria/document/markdown";
import { ListContinuity } from "./list-continuity.js";
import { CodeBlockProvider } from "./code-block-host.js";
import { YgdriaCodeBlock, setEditorEditable } from "./CodeBlock.js";
import { SearchReplace, SearchReplaceBar } from "./SearchReplaceBar.js";
import { useEditorSearch } from "./useEditorSearch.js";
import { Redacted } from "./Redacted.js";
import { FootnoteContent } from "./Footnote.js";
import { observeDocumentInteractions } from "./document-interactions.js";
import { NoteReference, activateNoteReference } from "./NoteReference.js";
import { resetTableWidths, selectTable, selectTableColumn, selectTableRow, TABLE_ACTION_LABELS } from "./table-actions.js";
import { EXPAND_TABLE, localizeTableTools } from "./table-reading.js";
import { LargeTableResize, TABLE_CELL_MIN_WIDTH } from "./large-table-resize.js";
import { AutoWidthTableView } from "./table-auto-width.js";
import { deferBlocks, whenNearby } from "./nearby-blocks.js";
import { createDocumentSnapshot } from "./document-snapshot.js";
import { activateFileLink, externalExtensions, type ExternalDocument } from "./external-document.js";
import { observeEditorImages, type ResolveImage } from "./image-resolver.js";
import { formulaClass, renderFormula } from "./formula.js";

const OrderedListType = Extension.create({
  name: "orderedListType",
  addGlobalAttributes() {
    return [
      {
        types: ["orderedList"],
        attributes: {
          type: {
            default: null,
            parseHTML: (element) =>
              orderedListType(element.getAttribute("type") ?? element.style.listStyleType) ?? null,
            renderHTML: (attributes) => {
              const listType = orderedListType(attributes.type);
              return listType ? { type: listType } : {};
            },
          },
        },
      },
    ];
  },
});

type EditorContextMenu = { x: number; y: number; hasSelection: boolean; isInTable: boolean } | null;

function createClipboardShortcuts(readText: () => Promise<string>, onError: () => void) {
  return Extension.create({
    name: "clipboardShortcuts",
    addKeyboardShortcuts() {
      return {
        "Mod-Shift-v": () => {
          if (!this.editor.isEditable) return false;
          readText().then((text) => {
            if (!this.editor.isDestroyed && this.editor.isEditable && text)
              this.editor.view.pasteText(text);
          }).catch(() => {
            onError();
          });
          return true;
        },
      };
    },
  });
}

const Indent = Extension.create({
  name: "indent",
  addCommands() {
    return {
      indent:
        () =>
        ({ editor }: { editor: any }) => {
          return editor.commands.sinkListItem("listItem");
        },
      outdent:
        () =>
        ({ editor }: { editor: any }) => {
          return editor.commands.liftListItem("listItem");
        },
    } as any;
  },
  addKeyboardShortcuts() {
    return {
      Tab: () => {
        // Inside a table, mirror the Table extension's shortcut: move to
        // the next cell, appending a row at the end. Indent's own keymap may
        // run first depending on plugin order, so delegate explicitly.
        if (this.editor.isActive("table")) {
          if ((this.editor.commands as any).goToNextCell()) return true;
          if (!this.editor.can().addRowAfter()) return false;
          return this.editor.chain().addRowAfter().goToNextCell().run();
        }
        return (this.editor.commands as any).sinkListItem("listItem");
      },
      "Shift-Tab": () => {
        if (this.editor.isActive("table")) {
          return (this.editor.commands as any).goToPreviousCell();
        }
        return (this.editor.commands as any).liftListItem("listItem");
      },
    };
  },
});

// Attachment URLs require an authenticated fetch. Do not place them in an
// image's `src` during initial rendering: browsers cannot add API credentials
// to that request. The resolver below replaces this source with an object URL.
const AuthenticatedImage = Image.extend({
  renderHTML({ HTMLAttributes }) {
    const source = HTMLAttributes.src;
    if (typeof source === "string" && /\/api\/v1\/attachments\/[^/?#]+(?:[?#].*)?$/i.test(source)) {
      const { src: _src, ...attributes } = HTMLAttributes;
      return ["img", { ...attributes, decoding: "async", "data-ygdria-source": source }];
    }
    return ["img", { ...HTMLAttributes, decoding: "async", loading: "lazy" }];
  },
});

function MathNodeView({ node, editor }: NodeViewProps) {
  const displayMode = node.type.name === "mathBlock";
  const formula = node.attrs.formula ?? "";
  const ref = useRef<HTMLElement>(null);
  useLayoutEffect(() => {
    const element = ref.current;
    if (!element) return;
    const render = () => renderFormula(element, formula, displayMode);
    if (!deferBlocks(editor.state.doc.childCount) || element.closest("table")) return render();
    element.textContent = formula;
    return whenNearby(element, render);
  }, [formula, displayMode, editor]);
  return (
    <NodeViewWrapper
      ref={ref}
      as={displayMode ? "div" : "span"}
      className={formulaClass(displayMode)}
      contentEditable={false}
    />
  );
}

const MathInline = Node.create({
  name: "mathInline",
  inline: true,
  group: "inline",
  atom: true,
  addAttributes() { return { formula: { default: "" } }; },
  parseHTML() { return [{ tag: "span[data-math-inline]" }]; },
  renderHTML({ HTMLAttributes }) { return ["span", { "data-math-inline": "", "data-formula": HTMLAttributes.formula }]; },
  addNodeView() { return ReactNodeViewRenderer(MathNodeView); },
});

const MathBlock = Node.create({
  name: "mathBlock",
  group: "block",
  atom: true,
  addAttributes() { return { formula: { default: "" } }; },
  parseHTML() { return [{ tag: "div[data-math-block]" }]; },
  renderHTML({ HTMLAttributes }) { return ["div", { "data-math-block": "", "data-formula": HTMLAttributes.formula }]; },
  addNodeView() { return ReactNodeViewRenderer(MathNodeView); },
});

const FootnoteRef = Node.create({
  name: "footnoteRef",
  inline: true,
  group: "inline",
  atom: true,
  addAttributes() { return { id: { default: "1" } }; },
  parseHTML() {
    return [{
      tag: "sup[data-ygdria-footnote-ref]",
      getAttrs: (el) => ({ id: (el as HTMLElement).getAttribute("data-footnote-id") ?? "1" }),
    }];
  },
  renderHTML({ node }) {
    const id = String(node.attrs.id ?? "1");
    return ["sup", { class: "ygdria-footnote-ref", role: "link", tabindex: "0", "data-ygdria-footnote-ref": "", "data-footnote-id": id }, `[${id}]`];
  },
});

function FootnoteDefView({ node }: NodeViewProps) {
  const id = String(node.attrs.id ?? "1");
  return (
    <NodeViewWrapper as="div" className="ygdria-footnote-def" data-ygdria-footnote-def="" data-footnote-id={id}>
      <FootnoteContent id={id}>
        <NodeViewContent className="ygdria-footnote-body" />
      </FootnoteContent>
    </NodeViewWrapper>
  );
}

const FootnoteDef = Node.create({
  name: "footnoteDef",
  group: "block",
  content: "inline*",
  addAttributes() { return { id: { default: "1" } }; },
  parseHTML() {
    return [{
      tag: "div[data-ygdria-footnote-def]",
      getAttrs: (el) => ({ id: (el as HTMLElement).getAttribute("data-footnote-id") ?? "1" }),
    }];
  },
  renderHTML({ node }) {
    const id = String(node.attrs.id ?? "1");
    return ["div", { class: "ygdria-footnote-def", "data-ygdria-footnote-def": "", "data-footnote-id": id }, 0];
  },
  addNodeView() { return ReactNodeViewRenderer(FootnoteDefView); },
});

function createMathNormalizer() {
  const cache = new WeakMap<object, NoteContent>();
  const hasMath = (node: any): boolean =>
    node?.type === "mathInline" ||
    (typeof node?.text === "string" && node.text.includes("$")) ||
    (Array.isArray(node?.content) && node.content.some(hasMath));
  const splitInlineMath = (node: any) => {
    if (node?.type !== "text" || typeof node.text !== "string") return [normalizeNode(node)];
    const formulaPattern = /(?<!\\)\$([^$\n]+?)\$/g;
    const parts: any[] = [];
    let position = 0;
    let match: RegExpExecArray | null;
    while ((match = formulaPattern.exec(node.text))) {
      if (match.index > position)
        parts.push({ ...node, text: node.text.slice(position, match.index) });
      parts.push({ type: "mathInline", attrs: { formula: match[1].trim() } });
      position = match.index + match[0].length;
    }
    if (position === 0) return [node];
    if (position < node.text.length) parts.push({ ...node, text: node.text.slice(position) });
    return parts;
  };
  const normalizeNode = (node: any): any => {
    if (!node || typeof node !== "object") return node;
    const cached = cache.get(node);
    if (cached) return cached;
    const result = normalizeUncached(node);
    cache.set(node, result);
    return result;
  };
  const normalizeUncached = (node: any): any => {
    if (!node || typeof node !== "object") return node;
    const hasMalformedMath =
      node.type === "paragraph" &&
      (node.content ?? []).some(
        (child: any) =>
          child.type === "mathInline" &&
          /[\u3400-\u9fff\u3000-\u303f“”]/.test(child.attrs?.formula ?? ""),
      );
    if (hasMalformedMath) {
      const restored = (node.content ?? [])
        .map((child: any) =>
          child.type === "mathInline"
            ? `$${child.attrs?.formula ?? ""}$`
            : child.type === "text"
              ? (child.text ?? "")
              : "",
        )
        .join("");
      return normalizeNode({ ...node, content: [{ type: "text", text: restored }] });
    }
    const text =
      node.type === "paragraph"
        ? (node.content ?? []).every((child: any) => child.type === "text")
          ? (node.content ?? []).map((child: any) => child.text ?? "").join("")
          : ""
        : "";
    const blockFormula = text.match(/^\$\$\s*([\s\S]*?)\s*\$\$$/);
    if (blockFormula) return { type: "mathBlock", attrs: { formula: blockFormula[1].trim() } };
    if (!Array.isArray(node.content)) return node;
    let changed = false;
    const content = [];
    for (const child of node.content) {
      const parts = splitInlineMath(child);
      if (parts.length !== 1 || parts[0] !== child) changed = true;
      for (const part of parts) content.push(part);
    }
    return changed ? { ...node, content } : node;
  };
  return (content: NoteContent) =>
    hasMath(content) ? (normalizeNode(content) as NoteContent) : content;
}

export function YgdriaEditor({
  content,
  onSave,
  locale = "zh-CN",
  onUploadImage,
  resolveImageSrc,
  onEditorReady,
  onNavigateNote,
  readOnly: requestedReadOnly = false,
  externalDocument,
  markdownView = false,
  onPendingInput,
  markdownNotices,
  onUploadError,
  documentId,
  searchSnippet,
  readClipboardText,
  readClipboardHtml,
  writeClipboardText,
}: {
  content: NoteContent;
  onSave?: (content: NoteContent) => void;
  locale?: "zh-CN" | "en";
  onUploadImage?: (file: File) => Promise<string>;
  /** Resolves authenticated attachment URLs to browser-displayable object URLs. */
  resolveImageSrc?: ResolveImage;
  onEditorReady?: (editor: Editor) => void;
  /** Open a referenced note through the host application's workspace. */
  onNavigateNote?: (noteId: string) => void;
  readOnly?: boolean;
  externalDocument?: ExternalDocument;
  markdownView?: boolean;
  onPendingInput?: (commit: () => void) => void;
  /** Localized conversion notices supplied by the host application's i18n. */
  markdownNotices?: { html: string; unsupported: string };
  /** Called when an image upload or paste fails, so the host can surface a toast. */
  onUploadError?: (message: string) => void;
  /** Stable owning-note identity; protects a reused editor from stale content. */
  documentId?: string;
  searchSnippet?: string;
  /** Optional clipboard read function for plain text (defaults to navigator.clipboard.readText). */
  readClipboardText?: () => Promise<string>;
  /** Optional clipboard read function for HTML (defaults to navigator.clipboard.read). */
  readClipboardHtml?: () => Promise<string | null>;
  /** Optional clipboard write function (defaults to navigator.clipboard.writeText). */
  writeClipboardText?: (text: string) => Promise<void>;
}) {
  const readOnly = requestedReadOnly || !!externalDocument;
  const [contextMenu, setContextMenu] = useState<EditorContextMenu>(null);
  const [expandedTable, setExpandedTable] = useState<NoteContent | null>(null);
  const contextMenuRef = useRef<HTMLDivElement>(null);
  const lastPointerTypeRef = useRef<string | null>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const onSaveRef = useRef(onSave);
  const onNavigateNoteRef = useRef(onNavigateNote);
  onNavigateNoteRef.current = onNavigateNote;
  const externalRef = useRef(externalDocument);
  externalRef.current = externalDocument;
  const adapters = useRef({ onUploadImage, readClipboardText, writeClipboardText });
  adapters.current = { onUploadImage, readClipboardText, writeClipboardText };
  const doReadText = () => adapters.current.readClipboardText?.() ?? navigator.clipboard.readText();
  const doWriteText = (text: string) =>
    adapters.current.writeClipboardText?.(text) ?? navigator.clipboard.writeText(text);
  // Leaving edit mode removes `onSave` before this component's Markdown
  // cleanup runs. Keep the most recent editable callback so that cleanup can
  // still commit the Markdown draft for the note that owned this editor.
  const lastEditableOnSaveRef = useRef(onSave);
  const onUploadErrorRef = useRef(onUploadError);
  const documentIdRef = useRef(documentId);
  const initializedEditor = useRef<Editor | null>(null);
  const snapshot = useMemo(createDocumentSnapshot, [documentId]);
  onSaveRef.current = onSave;
  if (onSave) lastEditableOnSaveRef.current = onSave;
  onUploadErrorRef.current = onUploadError;
  const normalizeMathContent = useMemo(createMathNormalizer, [documentId]);
  const emitted = useRef<NoteContent | undefined>(undefined);
  const normalizedContent = useMemo(
    () =>
      content === emitted.current && documentId === documentIdRef.current
        ? content
        : normalizeMathContent(content),
    [content, normalizeMathContent, documentId],
  );
  const blockCount = normalizedContent.content?.length ?? 0;
  // 仅扩展组合变化时重建实例。正文、语言与编辑状态在原视图上更新。
  const isExternal = !!externalDocument;
  const revealLabel = externalDocument?.revealLabel ?? "";
  const extensions = useMemo(
    () => [
      // Link and Underline are configured explicitly below; disable the
      // StarterKit variants to avoid registering the same Tiptap extension twice.
      StarterKit.configure({ codeBlock: false, link: false, underline: false }),
      ListContinuity,
      OrderedListType,
      YgdriaCodeBlock,
      Underline,
      TextStyle,
      Color,
      FontSize,
      Highlight.configure({ multicolor: true }),
      TextAlign.configure({ types: ["heading", "paragraph"] }),
      LargeTableResize,
      // Columns without a stored width are sized from their content instead
      // of the browser's auto table layout; see table-auto-width.ts.
      Table.configure({
        resizable: true,
        cellMinWidth: TABLE_CELL_MIN_WIDTH,
        View: AutoWidthTableView,
      }),
      TableRow,
      TableHeader,
      TableCell,
      TaskList,
      TaskItem.configure({ nested: true }),
      ...(isExternal
        ? externalExtensions(revealLabel)
        : [Link, AuthenticatedImage]),
      MathInline,
      MathBlock,
      FootnoteRef,
      FootnoteDef,
      createClipboardShortcuts(doReadText, () => onUploadErrorRef.current?.("Clipboard read failed")),
      Indent,
      ...(isExternal ? [] : [NoteReference, Redacted]),
      SearchReplace,
    ],
    [isExternal, revealLabel],
  );
  const attributes = { class: "ygdria-document ygdria-editor", lang: locale, spellcheck: "false" };
  const editor = useEditor({
    // Reader 直接挂载只读文档。笔记等待挂载，避免挂起期间触发实例销毁。
    immediatelyRender: isExternal,
    extensions,
    content: normalizedContent as any,
    // 笔记初始化时注册列宽拖动插件。外部文件始终只读，直接使用表格阅读视图。
    editable: !isExternal,
    onUpdate: ({ editor }: { editor: Editor }) => {
      // View-mode transactions (including plugin and selection updates) must
      // never persist content. Otherwise a stale editor can overwrite the
      // note selected after it.
      if (editor.isEditable) {
        emitted.current = snapshot(editor.state.doc);
        onSaveRef.current?.(emitted.current);
      }
    },
    editorProps: {
      attributes,
      transformPastedHTML: normalizePastedHtml,
      handlePaste: (view, event, slice) => {
        const text = event.clipboardData?.getData("text/plain") ?? "";
        // Some applications provide HTML which sanitizes/parses to nothing,
        // alongside usable plain text. Never consume that text as an empty paste.
        if (text) {
          if (hasPastedContent(slice)) return false;
          return view.pasteText(text);
        }
        // Rich content with text must not be replaced by an accompanying
        // bitmap representation (Office and browsers can provide both).
        if (slice.content.textBetween(0, slice.content.size).trim().length) return false;
        // Browsers expose screenshots and copied files as ClipboardItems, not
        // HTML. Tiptap does not upload those files by itself, so handle them
        // before the default parser silently drops them.
        const files = Array.from(event.clipboardData?.items ?? [])
          .filter((item) => item.kind === "file" && item.type.startsWith("image/"))
          .map((item) => item.getAsFile())
          .filter((file): file is File => file !== null);
        const upload = adapters.current.onUploadImage;
        if (files.length === 0 || !upload) return false;

        const insertionStart = view.state.selection.from;
        void (async () => {
          let position = insertionStart;
          for (const file of files) {
            try {
              const src = await upload(file);
              if (view.isDestroyed || !view.editable) return;
              // Content can change while the attachment uploads. Clamp the
              // saved position rather than using a possibly stale selection.
              position = Math.min(position, view.state.doc.content.size);
              const image = view.state.schema.nodes.image?.create({ src });
              if (!image) return;
              view.dispatch(view.state.tr.insert(position, image));
              position += image.nodeSize;
            } catch (error) {
              // Leave the existing document untouched if an upload fails, but
              // surface the reason so the host can notify the user.
              onUploadErrorRef.current?.(error instanceof Error ? error.message : String(error));
            }
          }
        })();
        return true;
      },
      handleKeyDown: (view, event) => {
        // Keep Delete scoped to the editor: a selected text/node range is
        // removed here, while a collapsed cursor keeps ProseMirror's normal
        // forward-delete behaviour.
        if (event.key !== "Delete" || view.state.selection.empty) return false;
        view.dispatch(view.state.tr.deleteSelection());
        return true;
      },
      handleDOMEvents: {
        // DOM handlers also run in read-only mode, where ProseMirror skips
        // editable keyboard handlers and does not treat a click as an edit.
        click: (_view, event) =>
          activateFileLink(event, externalRef.current) ||
          activateNoteReference(event, onNavigateNoteRef.current),
        auxclick: (_view, event) =>
          event.button === 1 && activateFileLink(event, externalRef.current),
        keydown: (_view, event) => event.key === "Enter" && activateNoteReference(event, onNavigateNoteRef.current),
        copy: (view, event) => {
          const sel = view.state.selection as { from: number; node?: { type?: { name?: string }; attrs?: Record<string, unknown> } };
          if (sel.node?.type?.name === "image") {
            event.preventDefault();
            void copySelectedImage(view);
            return true;
          }
          return false;
        },
        cut: (view, event) => {
          const sel = view.state.selection as { from: number; node?: { type?: { name?: string }; attrs?: Record<string, unknown> } };
          if (sel.node?.type?.name === "image") {
            event.preventDefault();
            void copySelectedImage(view).then((ok) => {
              if (ok && view.editable && !view.isDestroyed) {
                view.dispatch(view.state.tr.deleteSelection());
              }
            });
            return true;
          }
          return false;
        },
        pointerdown: (_view, event) => {
          lastPointerTypeRef.current = (event as PointerEvent).pointerType || null;
          return false;
        },
        contextmenu: (view, event) => {
          if (externalRef.current) return false;
          const isTouchContext =
            lastPointerTypeRef.current === "touch" ||
            (lastPointerTypeRef.current === null &&
              typeof window !== "undefined" &&
              window.matchMedia?.("(pointer: coarse)").matches);
          // Let touch devices use the native OS text-selection handles and
          // floating Copy/Cut/Paste bar instead of blocking them with a
          // pointer-positioned desktop menu.
          if (isTouchContext) return false;
          event.preventDefault();
          window.dispatchEvent(new Event("ygdria:editor-context-menu-open"));
          const mouseEvent = event as MouseEvent;
          const hasSelection = !view.state.selection.empty;
          const isInTable = isActive(view.state, "table");
          setContextMenu({
            x: Math.max(8, Math.min(mouseEvent.clientX, window.innerWidth - 368)),
            y: Math.max(8, Math.min(mouseEvent.clientY, window.innerHeight - (isInTable ? 560 : 230))),
            hasSelection,
            isInTable,
          });
          return true;
        },
      },
    },
  }, [extensions]);
  // Keep one editor instance across mode changes so the just-edited document
  // remains visible while its asynchronous save updates the query cache.
  useLayoutEffect(() => {
    if (editor && !editor.isDestroyed && !isExternal) setEditorEditable(editor, !readOnly);
    if (readOnly) setContextMenu(null);
  }, [editor, readOnly, isExternal]);
  useLayoutEffect(() => {
    if (!editor || editor.isDestroyed) return;
    const dom = editor.view.dom;
    if (dom.lang !== locale) {
      editor.setOptions({ editorProps: { ...editor.options.editorProps, attributes } });
    }
    localizeTableTools(dom, locale);
    const expand = (event: Event) => {
      if (dom.closest(".table-reading-dialog")) return;
      setExpandedTable({ type: "doc", content: [(event as CustomEvent).detail] });
    };
    dom.addEventListener(EXPAND_TABLE, expand);
    return () => dom.removeEventListener(EXPAND_TABLE, expand);
  }, [editor, locale]);
  useEffect(() => setExpandedTable(null), [documentId, markdownView]);
  useEffect(() => {
    if (!editor || editor.isDestroyed) return;
    return observeDocumentInteractions(editor.view.dom);
  }, [editor]);
  useEffect(() => {
    if (!editor || editor.isDestroyed) return;
    const documentChanged = documentIdRef.current !== documentId;
    // Tiptap has already parsed the initial content and filled in default attributes.
    if (initializedEditor.current !== editor) {
      initializedEditor.current = editor;
      if (!documentChanged) return;
    }
    // `useEditor` treats `content` as initial state. Synchronize explicitly
    // when an existing editor is retargeted or when the same note is refreshed
    // by an external update (for example, a completed sync), without emitting
    // a save. Comparing the documents avoids resetting the cursor after the
    // normal save response republishes content that is already on screen.
    if (!documentChanged && sameDocument(snapshot(editor.state.doc), normalizedContent)) return;
    const { from, to } = editor.state.selection;
    emitted.current = undefined;
    editor.commands.setContent(normalizedContent as any, { emitUpdate: false });
    if (!documentChanged) editor.commands.setTextSelection({ from, to });
    documentIdRef.current = documentId;
  }, [normalizedContent, documentId, editor, snapshot]);
  const { searchOpen, closeSearch } = useEditorSearch(editor, searchSnippet, normalizedContent, markdownView, !externalDocument);
  const onRendered = externalDocument?.onRendered;
  useEffect(() => {
    if (editor && !editor.isDestroyed) onRendered?.(editor.view.dom);
  }, [editor, normalizedContent, onRendered]);
  useEffect(() => () => editor?.destroy(), [editor]);
  useEffect(() => {
    if (!editor || editor.isDestroyed || !resolveImageSrc || markdownView) return;
    return observeEditorImages(
      editor.view.dom,
      resolveImageSrc,
      externalDocument?.onImageError,
      !externalDocument,
    );
  }, [editor, resolveImageSrc, documentId, markdownView, externalDocument?.onImageError]);
  useEffect(() => {
    if (editor && !editor.isDestroyed) onEditorReady?.(editor);
  }, [editor]);

  useEffect(() => {
    const close = (event: KeyboardEvent) => {
      if (event.key !== "Escape" || event.defaultPrevented || event.isComposing) return;
      if (contextMenu) setContextMenu(null);
      else if (searchOpen && !document.querySelector('[role="dialog"], [role="menu"]')) closeSearch();
      else return;
      event.preventDefault();
    };
    const closeOnPointerDown = () => setContextMenu(null);
    window.addEventListener("keydown", close);
    window.addEventListener("mousedown", closeOnPointerDown);
    window.addEventListener("pointerdown", closeOnPointerDown);
    return () => {
      window.removeEventListener("keydown", close);
      window.removeEventListener("mousedown", closeOnPointerDown);
      window.removeEventListener("pointerdown", closeOnPointerDown);
    };
  }, [contextMenu, searchOpen, markdownView, editor]);

  useLayoutEffect(() => {
    const menu = contextMenuRef.current;
    if (!contextMenu || !menu) return;
    const vw = window.visualViewport?.width ?? window.innerWidth;
    const vh = window.visualViewport?.height ?? window.innerHeight;
    const clampedX = Math.max(8, Math.min(contextMenu.x, vw - menu.offsetWidth - 8));
    const clampedY = Math.max(8, Math.min(contextMenu.y, vh - menu.offsetHeight - 8));
    if (clampedX !== contextMenu.x || clampedY !== contextMenu.y) {
      setContextMenu((current) => (current ? { ...current, x: clampedX, y: clampedY } : null));
    }
  }, [contextMenu]);

  // ── Markdown view state ──
  const [markdownText, setMarkdownText] = useState("");
  const markdownTextRef = useRef("");
  const originalMarkdownRef = useRef("");
  const [markdownReady, setMarkdownReady] = useState(false);
  const [exportHasUnsupported, setExportHasUnsupported] = useState(false);
  const [importHasUnsupported, setImportHasUnsupported] = useState(false);
  const markdownInitializedRef = useRef(false);

  useEffect(() => {
    if (!markdownView || !markdownReady) return;
    const timer = setTimeout(() => {
      setImportHasUnsupported(markdownToTiptap(markdownText).warnings.length > 0);
    }, 250);
    return () => clearTimeout(timer);
  }, [markdownView, markdownReady, markdownText]);

  const commitMarkdown = () => {
    if (!markdownInitializedRef.current) return;
    if (markdownTextRef.current === originalMarkdownRef.current) return;
    const { document } = markdownToTiptap(markdownTextRef.current);
    (onSaveRef.current ?? lastEditableOnSaveRef.current)?.(document);
    originalMarkdownRef.current = markdownTextRef.current;
    if (editor && !editor.isDestroyed) {
      // The explicit save above uses the normal auto-save path. Do not emit a
      // second update for the same Markdown edit.
      editor.commands.setContent(document as any, { emitUpdate: false });
    }
  };

  // Convert source on a save boundary or when leaving Markdown view.
  useEffect(() => {
    if (markdownView && !markdownInitializedRef.current && editor) {
      const json = snapshot(editor.state.doc);
      const { markdown, warnings } = tiptapToMarkdown(json);
      setExportHasUnsupported(warnings.some((warning) => !warning.startsWith("Complex table serialized as HTML")));
      setImportHasUnsupported(false);
      setMarkdownText(markdown);
      markdownTextRef.current = markdown;
      originalMarkdownRef.current = markdown;
      setMarkdownReady(true);
      markdownInitializedRef.current = true;
    } else if (!markdownView && markdownInitializedRef.current) {
      commitMarkdown();
      markdownInitializedRef.current = false;
      setMarkdownReady(false);
    }
  }, [markdownView, editor]);

  const handleMarkdownChange = (nextMarkdown: string) => {
    setMarkdownText(nextMarkdown);
    markdownTextRef.current = nextMarkdown;
    onPendingInput?.(commitMarkdown);
  };

  // Switching notes or leaving edit mode unmounts the editor directly. Commit
  // pending Markdown once in that case as well, instead of losing the draft.
  useEffect(() => () => {
    if (markdownInitializedRef.current) commitMarkdown();
  }, []);

  const labels = {
    ...(locale === "zh-CN"
      ? {
          cut: "剪切",
          copy: "复制",
          markdown: "复制为 Markdown",
          paste: "粘贴",
          plain: "以纯文本粘贴",
        }
      : {
          cut: "Cut",
          copy: "Copy",
          markdown: "Copy as Markdown",
          paste: "Paste",
          plain: "Paste as plain text",
        }),
    ...TABLE_ACTION_LABELS[locale],
  };
  const closeMenu = () => setContextMenu(null);
  const selectedMarkdown = () => {
    if (!editor || editor.state.selection.empty) return "";
    const { from, to } = editor.state.selection;
    const selected = editor.state.doc.cut(from, to).toJSON() as NoteContent;
    return tiptapToMarkdown(selected).markdown;
  };
  const selectedPlainText = () => {
    if (!editor || editor.state.selection.empty) return "";
    const { from, to } = editor.state.selection;
    return editor.state.doc.textBetween(from, to, "\n\n");
  };
  const copySelectedImage = async (view = editor?.view): Promise<boolean> => {
    if (!view) return false;
    const sel = view.state.selection as { from: number; node?: { type?: { name?: string }; attrs?: Record<string, unknown> } };
    if (sel.node?.type?.name !== "image") return false;
    const src = String(sel.node.attrs?.src ?? "");
    const alt = String(sel.node.attrs?.alt ?? "");
    const imgEl = view.nodeDOM(sel.from) as HTMLElement | null;
    const targetImg =
      imgEl?.tagName === "IMG"
        ? (imgEl as HTMLImageElement)
        : (imgEl?.querySelector?.("img") as HTMLImageElement | null);
    if (
      targetImg &&
      targetImg.complete &&
      targetImg.naturalWidth > 0 &&
      typeof ClipboardItem !== "undefined" &&
      navigator.clipboard?.write
    ) {
      try {
        const canvas = document.createElement("canvas");
        canvas.width = targetImg.naturalWidth;
        canvas.height = targetImg.naturalHeight;
        const ctx = canvas.getContext("2d");
        if (ctx) {
          ctx.drawImage(targetImg, 0, 0);
          const blob = await new Promise<Blob | null>((resolve) =>
            canvas.toBlob(resolve, "image/png"),
          );
          if (blob) {
            const htmlBlob = new Blob(
              [`<img src="${src.replace(/"/g, "&quot;")}" alt="${alt.replace(/"/g, "&quot;")}">`],
              { type: "text/html" },
            );
            await navigator.clipboard.write([
              new ClipboardItem({ "image/png": blob, "text/html": htmlBlob }),
            ]);
            return true;
          }
        }
      } catch {
        // Fall through to markdown / execCommand fallback
      }
    }
    if (src) {
      await doWriteText(`![${alt}](${src})`);
      return true;
    }
    return false;
  };
  const clipboardCommand = async (command: "cut" | "copy") => {
    if (editor) {
      const sel = editor.state.selection as { from: number; node?: { type?: { name?: string } } };
      if (sel.node?.type?.name === "image") {
        const copied = await copySelectedImage();
        if (copied) {
          if (command === "cut" && !readOnly) {
            editor.chain().focus().deleteSelection().run();
          }
          closeMenu();
          return;
        }
      }
    }
    const text = selectedPlainText();
    if (!readOnly && !editor?.view.hasFocus()) {
      editor?.commands.focus();
    }
    let executed = false;
    try {
      executed = document.execCommand(command);
    } catch {
      executed = false;
    }
    if (command === "copy" && !executed && text) {
      try {
        await doWriteText(text);
      } catch {
        // Clipboard write rejected
      }
    } else if (command === "cut" && !executed && !readOnly && text) {
      try {
        await doWriteText(text);
        editor?.chain().focus().deleteSelection().run();
      } catch {
        // Clipboard write rejected
      }
    }
    closeMenu();
  };
  const doReadHtml = readClipboardHtml ?? (async () => {
    if (!navigator.clipboard?.read) return null;
    const [item] = await navigator.clipboard.read();
    if (item?.types.includes("text/html")) {
      return (await item.getType("text/html")).text();
    }
    return null;
  });
  const paste = async (plain: boolean) => {
    if (!editor || !editor.isEditable) return;
    try {
      if (!plain) {
        let html: string | null = null;
        try {
          html = await doReadHtml();
        } catch {
          // readHtml failed; fall back to readText below
        }
        if (editor.isDestroyed || !editor.isEditable) return;
        if (html && pasteClipboardHtml(editor.view, html)) {
          closeMenu();
          return;
        }
      }
      const text = await doReadText();
      if (!editor.isDestroyed && editor.isEditable && text) editor.view.pasteText(text);
    } catch {
      onUploadErrorRef.current?.("Clipboard read failed");
    }
    closeMenu();
  };

  return (
    <>
      {markdownView ? (
        <div className="ygdria-markdown-view">
          {markdownNotices && (exportHasUnsupported || importHasUnsupported || /<(?:p|table|h[1-6]|pre)\b/i.test(markdownText)) && (
            <p className="ygdria-markdown-notice" role="status">
              {exportHasUnsupported || importHasUnsupported ? markdownNotices.unsupported : markdownNotices.html}
            </p>
          )}
          <textarea
            ref={textareaRef}
            className="ygdria-markdown-textarea"
            value={markdownText}
            onChange={(e) => handleMarkdownChange(e.target.value)}
            placeholder={locale === "zh-CN" ? "在此输入 Markdown 源码..." : "Enter Markdown source here..."}
            disabled={!markdownReady}
            spellCheck={false}
          />
        </div>
      ) : (
        <CodeBlockProvider
          writeText={writeClipboardText}
          diagramScope={readOnly ? externalDocument?.diagramScope ?? content : undefined}
          initialDiagram={externalDocument?.initialDiagram}
        >
          <EditorContent
            editor={editor}
            className={[
              "ygdria-rich-content",
              readOnly && blockCount >= 300 && "ygdria-deferred-layout",
              readOnly && deferBlocks(blockCount) && "ygdria-deferred-tables",
            ].filter(Boolean).join(" ")}
          />
        </CodeBlockProvider>
      )}
      {expandedTable && createPortal(
        <dialog
          className="table-reading-dialog"
          aria-label={labels.tablePreview}
          ref={(element) => { if (element && !element.open) element.showModal(); }}
          onClose={() => setExpandedTable(null)}
          onDoubleClick={(event) => event.stopPropagation()}
        >
          <header>
            <strong>{labels.tablePreview}</strong>
            <button type="button" onClick={(event) => event.currentTarget.closest("dialog")?.close()}>
              <X size={16} /> {labels.closeTable}
            </button>
          </header>
          <div className="table-reading-body">
            <YgdriaEditor
              content={expandedTable}
              readOnly
              locale={locale}
              externalDocument={externalDocument && { ...externalDocument, onRendered: undefined }}
              resolveImageSrc={resolveImageSrc}
              writeClipboardText={writeClipboardText}
              onNavigateNote={onNavigateNote && ((id) => { setExpandedTable(null); onNavigateNote(id); })}
            />
          </div>
        </dialog>,
        document.body,
      )}
      {searchOpen && (
        <SearchReplaceBar
          locale={locale}
          markdownView={markdownView}
          editor={editor}
          textarea={textareaRef.current}
          markdownText={markdownText}
          onMarkdownChange={handleMarkdownChange}
          onClose={closeSearch}
          readOnly={readOnly}
        />
      )}
      {contextMenu && (
        <div
          ref={contextMenuRef}
          className="action-menu editor-context-menu"
          role="menu"
          style={{ left: contextMenu.x, top: contextMenu.y }}
          onPointerDown={(event) => event.stopPropagation()}
          onMouseDown={(event) => {
            event.preventDefault();
            event.stopPropagation();
          }}
          onClick={(event) => event.stopPropagation()}
        >
          <EditorMenuButton
            icon="✂"
            label={labels.cut}
            shortcut="Ctrl+X"
            disabled={readOnly || !contextMenu.hasSelection}
            onClick={() => clipboardCommand("cut")}
          />
          <EditorMenuButton
            icon="⧉"
            label={labels.copy}
            shortcut="Ctrl+C"
            disabled={!contextMenu.hasSelection}
            onClick={() => clipboardCommand("copy")}
          />
          <EditorMenuButton
            icon="▧"
            label={labels.markdown}
            disabled={!contextMenu.hasSelection}
            onClick={async () => {
              const markdown = selectedMarkdown();
              if (markdown) await doWriteText(markdown);
              closeMenu();
            }}
          />
          <div className="editor-context-separator" />
          <EditorMenuButton
            icon="▣"
            label={labels.paste}
            shortcut="Ctrl+V"
            disabled={readOnly}
            onClick={() => void paste(false)}
          />
          <EditorMenuButton
            icon="▣"
            label={labels.plain}
            shortcut="Ctrl+Shift+V"
            disabled={readOnly}
            onClick={() => void paste(true)}
          />
          {contextMenu.isInTable && (
            <>
              <div className="editor-context-separator" />
              <EditorMenuButton
                icon="↑"
                label={labels.addRowBefore}
                disabled={readOnly}
                onClick={() => { editor?.chain().focus().addRowBefore().run(); closeMenu(); }}
              />
              <EditorMenuButton
                icon="↓"
                label={labels.addRowAfter}
                disabled={readOnly}
                onClick={() => { editor?.chain().focus().addRowAfter().run(); closeMenu(); }}
              />
              <EditorMenuButton
                icon="🗑"
                label={labels.deleteRow}
                disabled={readOnly}
                onClick={() => { editor?.chain().focus().deleteRow().run(); closeMenu(); }}
              />
              <div className="editor-context-separator" />
              <EditorMenuButton
                icon="←"
                label={labels.addColumnBefore}
                disabled={readOnly}
                onClick={() => { editor?.chain().focus().addColumnBefore().run(); closeMenu(); }}
              />
              <EditorMenuButton
                icon="→"
                label={labels.addColumnAfter}
                disabled={readOnly}
                onClick={() => { editor?.chain().focus().addColumnAfter().run(); closeMenu(); }}
              />
              <EditorMenuButton
                icon="🗑"
                label={labels.deleteColumn}
                disabled={readOnly}
                onClick={() => { editor?.chain().focus().deleteColumn().run(); closeMenu(); }}
              />
              <EditorMenuButton
                icon="↔"
                label={labels.resetWidths}
                disabled={readOnly}
                onClick={() => { resetTableWidths(editor); closeMenu(); }}
              />
              <div className="editor-context-separator" />
              <EditorMenuButton
                icon="▭"
                label={labels.selectRow}
                onClick={() => { selectTableRow(editor); closeMenu(); }}
              />
              <EditorMenuButton
                icon="▯"
                label={labels.selectColumn}
                onClick={() => { selectTableColumn(editor); closeMenu(); }}
              />
              <EditorMenuButton
                icon="⊞"
                label={labels.selectTable}
                onClick={() => { selectTable(editor); closeMenu(); }}
              />
            </>
          )}
        </div>
      )}
    </>
  );
}

function EditorMenuButton({
  icon,
  label,
  shortcut,
  disabled = false,
  onClick,
}: {
  icon: string;
  label: string;
  shortcut?: string;
  disabled?: boolean;
  onClick: () => void;
}) {
  return (
    <button type="button" role="menuitem" disabled={disabled} onClick={onClick}>
      <span className="editor-context-icon" aria-hidden="true">
        {icon}
      </span>
      <span>{label}</span>
      {shortcut && <kbd>{shortcut}</kbd>}
    </button>
  );
}
