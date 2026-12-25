import { useEffect } from "react";
import { isPhoneLayout } from "../platform/mobileLayout";

/**
 * Edge-swipe gestures for the phone layout.
 *
 * - When the note-tree drawer is closed, a horizontal swipe starting from the
 *   left screen edge (≤ 44px) opens it.
 * - When the drawer is open, a leftward swipe starting ON the drawer surface
 *   (or its scrim) closes it.
 *
 * Only attaches on phones (narrow viewport or native shell) so desktop is
 * untouched. Listeners are passive; we only read coordinates, never prevent
 * default scrolling.
 */
export function blocksWorkspaceGesture(target: EventTarget | null): boolean {
  if (
    !(target instanceof Element) ||
    target.closest(
      'dialog, [role="menu"], input, textarea, select, [contenteditable="true"], .editor-toolbar, .note-inspector, .inspector-drawer-scrim',
    )
  )
    return true;
  let el: Element | null = target;
  while (el && el !== document.body) {
    const style = getComputedStyle(el);
    if (el.scrollWidth > el.clientWidth + 1 && /auto|scroll|overlay/.test(style.overflowX)) {
      return true;
    }
    el = el.parentElement;
  }
  return false;
}

export function useMobileGestures({
  treeOpen,
  onOpenTree,
  onCloseTree,
}: {
  treeOpen: boolean;
  onOpenTree: () => void;
  onCloseTree: () => void;
}) {
  useEffect(() => {
    let startX = 0;
    let startY = 0;
    let tracking = false;
    let startedOnDrawer = false;

    const onStart = (event: TouchEvent) => {
      if (
        event.touches.length !== 1 ||
        !isPhoneLayout() ||
        document.body.classList.contains("reading-mode")
      ) {
        tracking = false;
        return;
      }
      const target = event.touches[0].target as HTMLElement | null;
      // Never hijack text selection, editing, or horizontal scrolling
      // (editor panes, code blocks, tables, carousels).
      if (blocksWorkspaceGesture(target)) {
        tracking = false;
        return;
      }
      startX = event.touches[0].clientX;
      startY = event.touches[0].clientY;
      startedOnDrawer = Boolean(target && target.closest(".note-tree-panel, .tree-drawer-scrim"));
      tracking = true;
    };

    const onMove = (event: TouchEvent) => {
      if (!tracking || event.touches.length !== 1) return;
      const dx = event.touches[0].clientX - startX;
      const dy = event.touches[0].clientY - startY;
      // Ignore mostly-vertical drags (e.g. scrolling the document).
      if (Math.abs(dy) > 10 && Math.abs(dx) < Math.abs(dy)) tracking = false;
      if (!tracking || Math.abs(dx) < Math.abs(dy) * 1.4) return;
      if (treeOpen) {
        // Only close when the gesture began on the drawer surface / scrim.
        if (startedOnDrawer && dx < -50) {
          onCloseTree();
          tracking = false;
        }
      } else if (startX <= 44 && dx > 60) {
        onOpenTree();
        tracking = false;
      }
    };

    const onEnd = () => {
      tracking = false;
    };

    document.addEventListener("touchstart", onStart, { passive: true });
    document.addEventListener("touchmove", onMove, { passive: true });
    document.addEventListener("touchend", onEnd);
    document.addEventListener("touchcancel", onEnd);
    return () => {
      document.removeEventListener("touchstart", onStart);
      document.removeEventListener("touchmove", onMove);
      document.removeEventListener("touchend", onEnd);
      document.removeEventListener("touchcancel", onEnd);
    };
  }, [treeOpen, onOpenTree, onCloseTree]);
}
