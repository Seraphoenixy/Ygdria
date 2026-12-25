import { useLayoutEffect, useRef, useState } from "react";

// 容器维持完整滚动高度，实际行只覆盖视口及前后缓冲区。
export function useRowWindow(count: number, height: number, selected: number, paused = false) {
  const ref = useRef<HTMLDivElement>(null);
  const [range, setRange] = useState({ start: 0, end: 48 });
  const virtual = count > 120;
  const previous = useRef<number | undefined>(undefined);
  useLayoutEffect(() => {
    const list = ref.current;
    if (paused || !virtual || !list) {
      if (!virtual) previous.current = undefined;
      return;
    }
    const parent = list.closest<HTMLElement>(".note-tree,.document-scroll") ?? list.parentElement;
    if (!parent) return;
    const offset = () => parent.getBoundingClientRect().top - list.getBoundingClientRect().top;
    const update = () => {
      const size = Math.ceil((parent.clientHeight || window.innerHeight) / height) + 16;
      const start = Math.min(
        Math.max(0, count - size),
        Math.max(0, Math.floor(offset() / height) - 8),
      );
      const end = Math.min(count, start + size);
      setRange((old) => (old.start === start && old.end === end ? old : { start, end }));
    };
    if (selected >= 0 && previous.current !== selected) {
      const top = selected * height - offset();
      const bottom = top + height - parent.clientHeight;
      const header =
        list.parentElement?.querySelector<HTMLElement>(".nts-header")?.offsetHeight ?? 0;
      if (top < header) parent.scrollTop += top - header;
      else if (bottom > 0) parent.scrollTop += bottom;
    }
    previous.current = selected;
    update();
    parent.addEventListener("scroll", update);
    window.addEventListener("resize", update);
    const observer = typeof ResizeObserver !== "undefined" ? new ResizeObserver(update) : undefined;
    observer?.observe(parent);
    if (list.parentElement) observer?.observe(list.parentElement);
    return () => {
      parent.removeEventListener("scroll", update);
      window.removeEventListener("resize", update);
      observer?.disconnect();
    };
  }, [count, height, selected, paused, virtual]);
  const start = virtual ? Math.min(range.start, count) : 0;
  const end = paused ? start : virtual ? Math.min(range.end, count) : count;
  return {
    ref,
    virtual,
    start,
    end,
    style:
      virtual || paused
        ? {
            paddingTop: start * height,
            paddingBottom: (count - end) * height,
            overflowAnchor: "none" as const,
          }
        : undefined,
  };
}
