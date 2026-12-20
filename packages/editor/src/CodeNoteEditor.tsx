import { useEffect, useLayoutEffect, useState } from "react";
import { Node, type Editor } from "@tiptap/core";
import { EditorContent, useEditor } from "@tiptap/react";
import { closeHistory, history, redo, undo } from "@tiptap/pm/history";
import { keymap } from "@tiptap/pm/keymap";
import { deleteSelection, newlineInCode } from "@tiptap/pm/commands";
import { Plugin, TextSelection, type Command } from "@tiptap/pm/state";
import type { Node as DocumentNode } from "@tiptap/pm/model";
import { parseDocument } from "htmlparser2";
import { YgdriaCodeBlock, setEditorEditable } from "./CodeBlock.js";
import { SearchReplace, SearchReplaceBar } from "./SearchReplaceBar.js";
import { useEditorSearch } from "./useEditorSearch.js";

const externalUpdate = "codeNoteExternalUpdate";

const selectSource: Command = ({ tr, doc }, dispatch) => {
  dispatch?.(tr.setSelection(TextSelection.create(doc, 1, doc.content.size - 1)));
  return true;
};

function indentLines(outdent: boolean): Command {
  return ({ selection, tr, doc }, dispatch) => {
    const { from, to, empty } = selection;
    const text = doc.textContent;
    const spaces = "    ";
    if (empty && !outdent) {
      dispatch?.(tr.insertText(spaces).scrollIntoView());
      return true;
    }
    const start = from === 1 ? 0 : text.lastIndexOf("\n", from - 2) + 1;
    const lineEnd = text.indexOf("\n", Math.max(start, to - 2));
    const end = lineEnd === -1 ? text.length : lineEnd;
    const lines = text.slice(start, end).split("\n");
    const changed = lines.map((line) =>
      outdent ? line.replace(/^(?:\t| {1,4})/, "") : spaces + line,
    );
    const delta = changed[0].length - lines[0].length;
    const result = changed.join("\n");
    if (result.length === end - start) return true;
    tr.insertText(result, start + 1, end + 1);
    const left = Math.max(start + 1, from + delta);
    const right = empty ? left : Math.max(left, to + result.length - (end - start));
    tr.setSelection(
      selection.anchor === from
        ? TextSelection.create(tr.doc, left, right)
        : TextSelection.create(tr.doc, right, left),
    );
    dispatch?.(closeHistory(tr).scrollIntoView());
    return true;
  };
}

function sourceBlock(doc: DocumentNode) {
  const block = doc.firstChild;
  if (
    doc.childCount !== 1 ||
    block?.type.name !== "codeBlock" ||
    !block.type.validContent(block.content) ||
    typeof block.attrs.language !== "string" ||
    !block.attrs.language ||
    block.attrs.language.length > 64
  )
    return;
  return block;
}

const deleteSelectedSource: Command = (state, dispatch) =>
  deleteSelection(state, dispatch && ((tr) => dispatch(closeHistory(tr))));

const CodeDocument = Node.create({
  name: "doc",
  topNode: true,
  content: "codeBlock",
  addProseMirrorPlugins() {
    return [
      history(),
      keymap({
        "Mod-a": selectSource,
        "Mod-z": undo,
        "Mod-y": redo,
        "Mod-Shift-z": redo,
        Enter: newlineInCode,
        "Shift-Enter": newlineInCode,
        "Mod-Enter": newlineInCode,
        Backspace: deleteSelectedSource,
        Delete: deleteSelectedSource,
        Tab: indentLines(false),
        "Shift-Tab": indentLines(true),
      }),
      new Plugin({
        filterTransaction: (tr) =>
          !tr.docChanged || this.editor.isEditable || !!tr.getMeta(externalUpdate),
      }),
    ];
  },
});

const CodeSource = YgdriaCodeBlock.extend({
  selectable: false,
  addKeyboardShortcuts: () => ({}),
  addInputRules: () => [],
  addCommands: () => ({}),
});

const extensions = [
  CodeDocument,
  Node.create({ name: "text", group: "inline" }),
  CodeSource,
  SearchReplace,
];

function sourceDocument(code: string, language: string) {
  return {
    type: "doc",
    content: [
      {
        type: "codeBlock",
        attrs: { language },
        content: code ? [{ type: "text", text: code }] : [],
      },
    ],
  };
}

function htmlSource(html: string) {
  const doc = parseDocument(html);
  const blocks = new Set(["p", "div", "pre", "li", "tr", "h1", "h2", "h3", "h4", "h5", "h6"]);
  function extract(node: (typeof doc.children)[number]): string {
    if (node.type === "text") return node.data;
    if (node.type !== "tag") return "";
    if (node.name === "br") return "\n";
    const text = node.children.map(extract).join("");
    return blocks.has(node.name) && node.next ? text + "\n" : text;
  }
  return doc.children.map(extract).join("");
}

type CodeNoteEditorProps = {
  code: string;
  language?: string;
  locale?: "zh-CN" | "en";
  readOnly?: boolean;
  onChange?: (code: string, language: string) => void;
  onEditorReady?: (editor: Editor) => void;
  onError?: (reason: "invalid" | "clipboard") => void;
  searchSnippet?: string;
  readClipboardText?: () => Promise<string>;
  writeClipboardText?: (text: string) => Promise<void>;
};

export function CodeNoteEditor({
  code,
  language = "plaintext",
  locale = "zh-CN",
  readOnly = false,
  onChange,
  onEditorReady,
  onError,
  searchSnippet,
  readClipboardText,
  writeClipboardText,
}: CodeNoteEditorProps) {
  const [initial] = useState(() => sourceDocument(code, language));
  const editor = useEditor({
    immediatelyRender: false,
    extensions,
    enableCoreExtensions: { keymap: false },
    content: initial,
    editable: !readOnly,
    onUpdate: ({ editor }) => {
      if (!editor.isEditable) return;
      const block = sourceBlock(editor.state.doc);
      if (!block) return onError?.("invalid");
      onChange?.(block.textContent, block.attrs.language);
    },
    editorProps: {
      attributes: {
        class: "ygdria-document ygdria-editor code-note-document",
        spellcheck: "false",
      },
      handleKeyDown(view, event) {
        if (
          !view.editable ||
          !event.shiftKey ||
          !(event.metaKey || event.ctrlKey) ||
          event.key.toLowerCase() !== "v"
        )
          return false;
        const read = readClipboardText ?? (() => navigator.clipboard.readText());
        void read()
          .then((text) => {
            if (!view.isDestroyed && view.editable && text) view.pasteText(text);
          })
          .catch(() => onError?.("clipboard"));
        return true;
      },
      handlePaste(view, event, slice) {
        if (!view.editable) return true;
        const data = event.clipboardData;
        const html = data?.getData("text/html");
        const text =
          data?.getData("text/plain") ||
          (html ? htmlSource(html) : slice.content.textBetween(0, slice.content.size, "\n"));
        if (text)
          view.dispatch(view.state.tr.insertText(text.replace(/\r\n?/g, "\n")).scrollIntoView());
        return true;
      },
      handleDOMEvents: {
        drop: (_view, event) => {
          event.preventDefault();
          return true;
        },
      },
    },
  });

  useLayoutEffect(() => {
    if (editor && !editor.isDestroyed) setEditorEditable(editor, !readOnly);
  }, [editor, readOnly]);

  useLayoutEffect(() => {
    if (!editor || editor.isDestroyed) return;
    const block = editor.state.doc.firstChild;
    if (block?.textContent === code && block.attrs.language === language) return;
    const { tr, selection } = editor.state;
    if (block?.textContent === code) {
      tr.setNodeAttribute(0, "language", language);
    } else {
      const doc = editor.schema.nodeFromJSON(sourceDocument(code, language));
      tr.replaceWith(0, tr.doc.content.size, doc.content);
    }
    const clamp = (pos: number) => Math.max(1, Math.min(pos, code.length + 1));
    tr.setSelection(TextSelection.create(tr.doc, clamp(selection.anchor), clamp(selection.head)));
    editor.view.dispatch(
      tr
        .setMeta(externalUpdate, true)
        .setMeta("preventUpdate", true)
        .setMeta("addToHistory", false),
    );
  }, [editor, code, language]);

  useEffect(() => {
    if (!editor || editor.isDestroyed) return;
    const storage = editor.storage as unknown as {
      codeBlock: { writeClipboardText?: typeof writeClipboardText };
    };
    if (storage.codeBlock) storage.codeBlock.writeClipboardText = writeClipboardText;
  }, [editor, writeClipboardText]);
  useEffect(() => {
    if (editor && !editor.isDestroyed) onEditorReady?.(editor);
  }, [editor]);
  const { searchOpen, closeSearch } = useEditorSearch(editor, searchSnippet, code);
  useEffect(() => {
    if (!searchOpen) return;
    const close = (event: KeyboardEvent) => {
      if (
        event.key !== "Escape" ||
        event.defaultPrevented ||
        event.isComposing ||
        document.querySelector('[role="dialog"], [role="menu"]')
      )
        return;
      event.preventDefault();
      closeSearch();
    };
    window.addEventListener("keydown", close);
    return () => window.removeEventListener("keydown", close);
  }, [searchOpen, closeSearch]);

  return (
    <>
      <EditorContent editor={editor} className="code-note-editor" />
      {searchOpen && (
        <SearchReplaceBar
          locale={locale}
          editor={editor}
          readOnly={readOnly}
          onClose={closeSearch}
          markdownView={false}
          textarea={null}
          markdownText=""
          onMarkdownChange={() => {}}
        />
      )}
    </>
  );
}
