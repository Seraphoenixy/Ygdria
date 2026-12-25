import { useLayoutEffect, useMemo, useRef, useState, type ReactNode, type RefObject } from "react";

const fixedLineHeight = 24;

// 大代码块的源码仍由编辑器完整持有。行号只覆盖窗口及上下各一行。
function VisibleLineNumbers({ count }: { count: number }) {
  const ref = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const numbers = ref.current;
    const gutter = numbers?.parentElement;
    if (!numbers || !gutter) return;
    let frame = 0;
    let previousStart = -1;
    let previousEnd = -1;
    const update = () => {
      frame = 0;
      const { top } = gutter.getBoundingClientRect();
      const start = Math.max(0, Math.floor(-top / fixedLineHeight) - 1);
      const end = Math.min(count, Math.ceil((window.innerHeight - top) / fixedLineHeight) + 1);
      if (start === previousStart && end === previousEnd) return;
      previousStart = start;
      previousEnd = end;
      const lines = [];
      for (let i = start; i < end; i++) lines.push(i + 1);
      numbers.style.top = start * fixedLineHeight + "px";
      numbers.textContent = lines.join("\n");
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(update);
    };
    schedule();
    const scroller = gutter.closest(".document-scroll") ?? window;
    scroller.addEventListener("scroll", schedule, true);
    window.addEventListener("resize", schedule);
    const observer =
      typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(schedule);
    observer?.observe(gutter.closest(".ygdria-editor") ?? gutter);
    return () => {
      cancelAnimationFrame(frame);
      scroller.removeEventListener("scroll", schedule, true);
      window.removeEventListener("resize", schedule);
      observer?.disconnect();
    };
  }, [count]);
  return <span ref={ref} />;
}

export function CodeBlockBody({
  code,
  active,
  maxMeasuredLines = Infinity,
  codePreRef,
  children,
}: {
  code: string;
  active: boolean;
  maxMeasuredLines?: number;
  codePreRef: RefObject<HTMLPreElement | null>;
  children: ReactNode;
}) {
  const [lineTops, setLineTops] = useState<number[]>([]);
  const { starts, fixedCount } = useMemo(() => {
    const offsets: number[] = [];
    if (!active) return { starts: offsets, fixedCount: 0 };
    let count = 1;
    if (maxMeasuredLines > 0) offsets.push(0);
    for (let index = code.indexOf("\n"); index !== -1; index = code.indexOf("\n", index + 1)) {
      count++;
      if (count <= maxMeasuredLines) offsets.push(index + 1);
    }
    return count > maxMeasuredLines
      ? { starts: [], fixedCount: count }
      : { starts: offsets, fixedCount: 0 };
  }, [active, code, maxMeasuredLines]);
  useLayoutEffect(() => {
    const pre = codePreRef.current;
    if (!pre || !starts.length || typeof document.createRange().getClientRects !== "function")
      return;
    let frame = 0;
    const updateLineTops = () => {
      if (!pre.getClientRects().length) return;
      const content = pre.querySelector("[data-node-view-content]") ?? pre.firstElementChild;
      if (!content) return;
      const textNodes: Text[] = [];
      const walker = document.createTreeWalker(content, NodeFilter.SHOW_TEXT);
      for (let current = walker.nextNode(); current; current = walker.nextNode())
        textNodes.push(current as Text);
      const preTop = pre.getBoundingClientRect().top;
      const computedStyle = getComputedStyle(pre);
      const lineHeight = Number.parseFloat(computedStyle.lineHeight);
      const fontSize = Number.parseFloat(computedStyle.fontSize);
      // 行号定位使用行框，文字范围定位使用字形框。
      const upperLeading =
        Number.isFinite(lineHeight) && Number.isFinite(fontSize)
          ? Math.max(0, (lineHeight - fontSize) / 2)
          : 0;
      let index = 0;
      let consumed = 0;
      const pointAt = (offset: number) => {
        while (index < textNodes.length - 1 && offset >= consumed + textNodes[index].length) {
          consumed += textNodes[index++].length;
        }
        const node = textNodes[index];
        return node ? { node, offset: Math.min(node.length, offset - consumed) } : null;
      };
      const range = document.createRange();
      const tops = starts.map((start, lineIndex) => {
        const fallback = lineIndex * (Number.isFinite(lineHeight) ? lineHeight : 23.1);
        const a = pointAt(start);
        if (!a) return fallback;
        range.setStart(a.node, a.offset);
        // 空行使用换行符的范围，避免取到相邻行的坐标。
        const b = code[start] === "\n" ? pointAt(start + 1) : null;
        if (b) range.setEnd(b.node, b.offset);
        else range.collapse(true);
        const rect = range.getClientRects()[0];
        return rect ? rect.top - preTop - upperLeading : fallback;
      });
      setLineTops((previous) =>
        previous.length === tops.length &&
        previous.every((top, index) => Math.abs(top - tops[index]) < 0.5)
          ? previous
          : tops,
      );
    };
    const scheduleUpdate = () => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(updateLineTops);
    };
    scheduleUpdate();
    const observer =
      typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(scheduleUpdate);
    observer?.observe(pre);
    return () => {
      cancelAnimationFrame(frame);
      observer?.disconnect();
    };
  }, [active, code, codePreRef, starts]);

  const fixedStyle = fixedCount ? { lineHeight: fixedLineHeight + "px" } : undefined;
  const measured = starts.length > 0 && lineTops.length === starts.length;
  return (
    <div
      className={fixedCount ? "ygdria-code-block-body is-fixed-lines" : "ygdria-code-block-body"}
    >
      <div
        style={fixedStyle}
        className={`ygdria-code-block-gutter${measured ? " is-measured" : ""}`}
        aria-hidden="true"
        contentEditable={false}
      >
        {fixedCount > 0 ? (
          <VisibleLineNumbers count={fixedCount} />
        ) : (
          starts.map((_, i) => (
            <span key={i} style={measured ? { top: `${lineTops[i]}px` } : undefined}>
              {i + 1}
            </span>
          ))
        )}
      </div>
      <pre ref={codePreRef} style={fixedStyle}>
        {children}
      </pre>
    </div>
  );
}
