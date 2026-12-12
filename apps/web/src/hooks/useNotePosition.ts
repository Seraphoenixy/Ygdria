import { useCallback, useLayoutEffect, useRef, useState } from "react";
import type { ComponentProps } from "react";
import type { YgdriaEditor } from "@ygdria/editor";

type Editor = Parameters<NonNullable<ComponentProps<typeof YgdriaEditor>["onEditorReady"]>>[0];
export type FocusTarget = "body" | "title" | number;
type Position = { top: number; left: number; from?: number; to?: number };

function readPosition(id: string): Position | undefined {
  try {
    const value = JSON.parse(localStorage.getItem("ygdria.position." + id) ?? "null");
    if (Number.isFinite(value?.top) && Number.isFinite(value?.left))
      return { top: value.top, left: value.left };
  } catch {
    /* Storage can be disabled. */
  }
}

/** Only scroll coordinates persist across launches. Selections stay in this window. */
export function useNotePosition(id: string | undefined, editing: boolean, snippet?: string) {
  const documentScrollRef = useRef<HTMLDivElement>(null);
  const [activeEditor, setEditor] = useState<Editor | null>(null);
  const positions = useRef(new Map<string, Position>()).current;
  const focusRequest = useRef<{ id: string; target: FocusTarget } | null>(null);
  const handleEditorReady = useCallback((editor: Editor | null) => setEditor(editor), []);
  const anchor = useRef<{ element?: Element; y: number; top: number; left: number } | null>(null);
  const capture = useCallback(() => {
    const area = documentScrollRef.current;
    if (!area) return;
    const rect = area.getBoundingClientRect();
    const element =
      document
        .elementFromPoint(rect.left + rect.width / 2, rect.top + 32)
        ?.closest(".ygdria-editor > *") ?? undefined;
    anchor.current = {
      element,
      y: element?.getBoundingClientRect().top ?? 0,
      top: area.scrollTop,
      left: area.scrollLeft,
    };
  }, []);

  useLayoutEffect(() => {
    const area = documentScrollRef.current;
    if (
      !id ||
      !area ||
      !activeEditor ||
      activeEditor.isDestroyed ||
      !area.contains(activeEditor.view.dom)
    )
      return;
    const position = positions.get(id) ?? readPosition(id);
    if (position && !snippet) {
      if (position.from !== undefined && position.to !== undefined) {
        activeEditor.commands.setTextSelection({ from: position.from, to: position.to });
      }
      area.scrollTop = position.top;
      area.scrollLeft = position.left;
    }
    const remember = () => {
      const selection = !activeEditor.isDestroyed ? activeEditor.state.selection : undefined;
      const next = { ...positions.get(id), top: area.scrollTop, left: area.scrollLeft };
      if (selection && activeEditor.isEditable) {
        next.from = selection.from;
        next.to = selection.to;
      }
      positions.set(id, next);
    };
    const persist = () => {
      const saved = positions.get(id);
      if (!saved) return;
      try {
        localStorage.setItem(
          "ygdria.position." + id,
          JSON.stringify({ top: saved.top, left: saved.left }),
        );
      } catch {
        /* The window still retains the position. */
      }
    };
    const leave = () => {
      remember();
      persist();
    };
    remember();
    area.addEventListener("scroll", remember);
    activeEditor.on("selectionUpdate", remember);
    window.addEventListener("pagehide", leave);
    return () => {
      // React may already have replaced the scroll container's children.
      // Reading scrollTop here would record the empty view's zero offset.
      persist();
      area.removeEventListener("scroll", remember);
      activeEditor.off("selectionUpdate", remember);
      window.removeEventListener("pagehide", leave);
    };
  }, [id, activeEditor, positions]);

  useLayoutEffect(() => {
    const area = documentScrollRef.current;
    if (
      !area ||
      !id ||
      !activeEditor ||
      activeEditor.isDestroyed ||
      !area.contains(activeEditor.view.dom)
    )
      return;
    const request = focusRequest.current;
    const previous = anchor.current;
    anchor.current = null;
    if (editing && request?.id === id) {
      focusRequest.current = null;
      if (request.target === "title") {
        const input = area.querySelector<HTMLInputElement>(".note-title-input");
        input?.focus();
        input?.select();
        area.scrollTop = 0;
        return;
      }
      const saved = positions.get(id);
      activeEditor.view.dom.focus({ preventScroll: true });
      if (typeof request.target === "number")
        activeEditor.commands.setTextSelection(request.target);
      else if (saved?.from !== undefined)
        activeEditor.commands.setTextSelection({ from: saved.from, to: saved.to ?? saved.from });
      activeEditor.view.focus();
    }
    if (!previous) return;
    const restore = () => {
      if (previous.element && area.contains(previous.element)) {
        area.scrollTop += previous.element.getBoundingClientRect().top - previous.y;
      } else area.scrollTop = previous.top;
      area.scrollLeft = previous.left;
    };
    restore();
    const frame = requestAnimationFrame(() => {
      if (
        editing &&
        typeof request?.target === "number" &&
        !activeEditor.isDestroyed &&
        activeEditor.view.hasFocus() &&
        !activeEditor.state.selection.empty
      ) {
        activeEditor.commands.setTextSelection(request.target);
      }
      restore();
    });
    return () => cancelAnimationFrame(frame);
  }, [editing, activeEditor, id, positions]);

  return { documentScrollRef, activeEditor, focusRequest, capture, handleEditorReady };
}
