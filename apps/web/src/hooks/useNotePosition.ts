import { useCallback, useLayoutEffect, useRef, useState } from "react";
import type { ComponentProps } from "react";
import type { YgdriaEditor } from "@ygdria/editor";
import { layoutBlocksForPixelRestore } from "@ygdria/editor/reading";

type Editor = Parameters<NonNullable<ComponentProps<typeof YgdriaEditor>["onEditorReady"]>>[0];
export type FocusTarget = "body" | "title" | number;
type BlockAnchor = { index: number; offset: number };
type Position = { top: number; left: number; block?: BlockAnchor; from?: number; to?: number };

function alignBlock(area: HTMLElement, target: Element, y: number, initial: boolean) {
  const rect = target.getBoundingClientRect();
  const top = area.getBoundingClientRect().top;
  // Reveal a tall paragraph before applying an offset beyond its placeholder.
  area.scrollTop += rect.top - (initial && rect.height < top - y ? top : y);
}

// Column measurements can change the heights of adjacent tables after the first
// frame. Stop correcting immediately if the reader starts navigating.
function settlePosition(area: HTMLElement, align: () => void) {
  let remaining = area.querySelector(".tableWrapper, .ygdria-math") ? 3 : 1;
  const events = ["wheel", "touchstart", "pointerdown", "keydown"];
  const cancel = () => {
    cancelAnimationFrame(frame);
    for (const event of events) area.removeEventListener(event, cancel, true);
  };
  const update = () => {
    align();
    if (--remaining) frame = requestAnimationFrame(update);
    else cancel();
  };
  let frame = requestAnimationFrame(update);
  for (const event of events)
    area.addEventListener(event, cancel, { capture: true, passive: true });
  return cancel;
}

// Top-level blocks follow document order. A binary search also works in paragraph
// margins and when a floating toolbar covers the top of the viewport.
function visibleBlock(area: HTMLElement, dom: HTMLElement): BlockAnchor | undefined {
  if (area.scrollTop <= 0) return;
  const top = area.getBoundingClientRect().top;
  const blocks = dom.children;
  let low = 0;
  let high = blocks.length;
  while (low < high) {
    const mid = Math.floor((low + high) / 2);
    if (blocks[mid].getBoundingClientRect().bottom <= top) low = mid + 1;
    else high = mid;
  }
  // The child note list below the editor moves with the final block.
  const index = Math.min(low, blocks.length - 1);
  const block = blocks[index];
  if (block) return { index, offset: block.getBoundingClientRect().top - top };
}

function readPosition(id: string): Position | undefined {
  try {
    const value = JSON.parse(localStorage.getItem("ygdria.position." + id) ?? "null");
    if (Number.isFinite(value?.top) && Number.isFinite(value?.left)) {
      const block = value.block;
      return {
        top: value.top,
        left: value.left,
        block:
          Number.isSafeInteger(block?.index) && block.index >= 0 && Number.isFinite(block.offset)
            ? block
            : undefined,
      };
    }
  } catch {
    /* Storage can be disabled. */
  }
}

/** Scroll anchors persist across launches. Selections stay in this window. */
export function useNotePosition(
  id: string | undefined,
  editing: boolean,
  snippet?: string,
  serverUrl?: string,
) {
  const positionKey = (serverUrl ? encodeURIComponent(serverUrl) + ":" : "") + (id ?? "");
  const documentScrollRef = useRef<HTMLDivElement>(null);
  const [activeEditor, setEditor] = useState<Editor | null>(null);
  const positions = useRef(new Map<string, Position>()).current;
  const focusRequest = useRef<{ id: string; target: FocusTarget } | null>(null);
  const backlinkRequest = useRef<{
    sourceId: string;
    targetId: string;
    occurrence: number;
  } | null>(null);
  const handleEditorReady = useCallback((editor: Editor | null) => setEditor(editor), []);
  const anchor = useRef<{ element?: Element; y: number; top: number; left: number } | null>(null);
  const capture = useCallback(() => {
    const area = documentScrollRef.current;
    if (!area) return;
    const rect = area.getBoundingClientRect();
    const dom = area.querySelector<HTMLElement>(".ygdria-editor");
    const block = dom && visibleBlock(area, dom);
    const element = dom && block ? dom.children[block.index] : undefined;
    anchor.current = {
      element,
      y: block ? rect.top + block.offset : 0,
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
    const position = positions.get(positionKey) ?? readPosition(positionKey);
    const dom = activeEditor.view.dom;
    let frame = 0;
    let stopAligning: (() => void) | undefined;
    const backlink = backlinkRequest.current;
    let clearHighlight: (() => void) | undefined;
    if (backlink?.sourceId === id) {
      backlinkRequest.current = null;
      const links = Array.from(dom.querySelectorAll<HTMLElement>(".note-reference[data-note-id]"));
      const target = links.filter((link) => link.dataset.noteId === backlink.targetId)[backlink.occurrence];
      if (target) {
        const reveal = () => target.scrollIntoView({ block: "center", inline: "nearest" });
        reveal();
        stopAligning = settlePosition(area, reveal);
        target.classList.add("backlink-target");
        const timeout = window.setTimeout(() => target.classList.remove("backlink-target"), 2500);
        clearHighlight = () => {
          window.clearTimeout(timeout);
          target.classList.remove("backlink-target");
        };
      }
    } else if (position && !snippet) {
      if (position.from !== undefined && position.to !== undefined) {
        activeEditor.commands.setTextSelection({ from: position.from, to: position.to });
      }
      const restore = () => {
        let block = position.block;
        if (
          !block &&
          position.top > 0 &&
          dom.closest(".ygdria-deferred-layout, .ygdria-deferred-tables")
        ) {
          // Resolve pre-anchor pixel positions once using the original full layout.
          area.classList.add("restore-pixels");
          try {
            layoutBlocksForPixelRestore(dom);
            area.scrollTop = position.top;
            block = visibleBlock(area, dom);
          } finally {
            area.classList.remove("restore-pixels");
          }
        }
        const target = block && dom.children[block.index];
        if (target && block) {
          const align = (initial: boolean) => {
            alignBlock(area, target, area.getBoundingClientRect().top + block.offset, initial);
          };
          align(true);
          stopAligning = settlePosition(area, () => align(false));
        } else area.scrollTop = position.top;
        area.scrollLeft = position.left;
      };
      // React mounts code and math contents after ProseMirror creates their wrappers.
      if (
        position.top > 0 &&
        dom.querySelector(".node-codeBlock:empty, .node-mathBlock:empty, .node-mathInline:empty")
      ) {
        frame = requestAnimationFrame(() => {
          frame = 0;
          restore();
          remember();
        });
      } else restore();
    } else if (!snippet) {
      area.scrollTop = 0;
      area.scrollLeft = 0;
    }
    const remember = () => {
      // Switching away before the first frame must preserve the old position.
      if (frame || !area.contains(dom)) return;
      positions.set(positionKey, {
        ...positions.get(positionKey),
        top: area.scrollTop,
        left: area.scrollLeft,
        block: visibleBlock(area, dom),
      });
    };
    const rememberSelection = () => {
      const saved = positions.get(positionKey);
      if (!saved || activeEditor.isDestroyed || !activeEditor.isEditable) return;
      const { from, to } = activeEditor.state.selection;
      saved.from = from;
      saved.to = to;
    };
    const persist = () => {
      const saved = positions.get(positionKey);
      if (!saved) return;
      try {
        localStorage.setItem(
          "ygdria.position." + positionKey,
          JSON.stringify({ top: saved.top, left: saved.left, block: saved.block }),
        );
      } catch {
        /* The window still retains the position. */
      }
    };
    let scrollFrame = 0;
    const onScroll = () => {
      if (scrollFrame) return;
      scrollFrame = requestAnimationFrame(() => {
        scrollFrame = 0;
        remember();
      });
    };
    const flushScroll = () => {
      if (!scrollFrame) return;
      cancelAnimationFrame(scrollFrame);
      scrollFrame = 0;
      remember();
    };
    const leave = () => {
      remember();
      persist();
    };
    remember();
    rememberSelection();
    area.addEventListener("scroll", onScroll);
    activeEditor.on("selectionUpdate", rememberSelection);
    window.addEventListener("pagehide", leave);
    return () => {
      flushScroll();
      cancelAnimationFrame(frame);
      stopAligning?.();
      clearHighlight?.();
      // React may already have replaced the scroll container's children.
      // Reading scrollTop here would record the empty view's zero offset.
      persist();
      area.removeEventListener("scroll", onScroll);
      activeEditor.off("selectionUpdate", rememberSelection);
      window.removeEventListener("pagehide", leave);
    };
  }, [id, activeEditor, positions, positionKey]);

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
      const saved = positions.get(positionKey);
      activeEditor.view.dom.focus({ preventScroll: true });
      if (typeof request.target === "number")
        activeEditor.commands.setTextSelection(request.target);
      else if (saved?.from !== undefined)
        activeEditor.commands.setTextSelection({ from: saved.from, to: saved.to ?? saved.from });
      activeEditor.view.focus();
    }
    if (!previous) return;
    const restore = (initial: boolean) => {
      if (previous.element && area.contains(previous.element)) {
        alignBlock(area, previous.element, previous.y, initial);
      } else area.scrollTop = previous.top;
      area.scrollLeft = previous.left;
    };
    restore(true);
    return settlePosition(area, () => {
      if (
        editing &&
        typeof request?.target === "number" &&
        !activeEditor.isDestroyed &&
        activeEditor.view.hasFocus() &&
        !activeEditor.state.selection.empty
      ) {
        activeEditor.commands.setTextSelection(request.target);
      }
      restore(false);
    });
  }, [editing, activeEditor, id, positions, positionKey]);

  return { documentScrollRef, activeEditor, focusRequest, backlinkRequest, capture, handleEditorReady };
}
