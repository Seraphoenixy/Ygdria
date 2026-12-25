import type { Editor } from "@tiptap/core";
import { useCallback, useEffect, useRef, useState } from "react";
import { deferBlocks } from "./nearby-blocks.js";
import { EDITOR_OPEN_SEARCH_EVENT } from "./search-events.js";

export function useEditorSearch(
  editor: Editor | null,
  searchSnippet: string | undefined,
  content: unknown,
  markdownView = false,
  enabled = true,
) {
  const [searchOpen, setSearchOpen] = useState(false);
  const revealedSnippet = useRef<string | undefined>(undefined);
  useEffect(() => {
    if (!editor || markdownView || !searchSnippet || revealedSnippet.current === searchSnippet)
      return;
    let frame = requestAnimationFrame(() => {
      if (editor.isDestroyed || !editor.commands.revealSearchSnippet(searchSnippet)) return;
      const reveal = () => {
        if (!editor.isDestroyed)
          editor.view.dom
            .querySelector(".ygdria-search-current")
            ?.scrollIntoView({ block: "center" });
      };
      reveal();
      if (
        deferBlocks(editor.state.doc.childCount) &&
        editor.view.dom.querySelector(".tableWrapper, .ygdria-math")
      ) {
        // Nearby tables and formulas acquire their final size after the first scroll.
        frame = requestAnimationFrame(() => {
          frame = requestAnimationFrame(reveal);
        });
      }
      revealedSnippet.current = searchSnippet;
    });
    return () => cancelAnimationFrame(frame);
  }, [editor, markdownView, searchSnippet, content]);

  useEffect(() => {
    if (!enabled) return;
    const open = () => {
      const dialog = document.querySelector(".table-reading-dialog[open]");
      if (dialog && (!editor || editor.isDestroyed || !dialog.contains(editor.view.dom))) return;
      if (!searchOpen) {
        setSearchOpen(true);
        return;
      }
      const input = (dialog ?? document).querySelector<HTMLInputElement>(".ygdria-search-input");
      input?.focus();
      input?.select();
    };
    const onKeyDown = (event: KeyboardEvent) => {
      if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === "f") {
        event.preventDefault();
        open();
      }
    };
    window.addEventListener(EDITOR_OPEN_SEARCH_EVENT, open);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener(EDITOR_OPEN_SEARCH_EVENT, open);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [editor, searchOpen, enabled]);

  const closeSearch = useCallback(() => {
    setSearchOpen(false);
    if (editor && !editor.isDestroyed && !markdownView) editor.commands.clearSearch();
  }, [editor, markdownView]);
  return { searchOpen, closeSearch };
}
