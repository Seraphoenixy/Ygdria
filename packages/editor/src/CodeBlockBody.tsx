import { useLayoutEffect, useMemo, useState, type ReactNode, type RefObject } from "react";

export function CodeBlockBody({
  code,
  active,
  maxNumberedLines = Infinity,
  codePreRef,
  children,
}: {
  code: string;
  active: boolean;
  maxNumberedLines?: number;
  codePreRef: RefObject<HTMLPreElement | null>;
  children: ReactNode;
}) {
  const [lineTops, setLineTops] = useState<number[]>([]);
  const starts = useMemo(() => {
    if (!active) return [];
    const offsets = [0];
    for (let index = code.indexOf("\n"); index !== -1; index = code.indexOf("\n", index + 1)) {
      if (offsets.length >= maxNumberedLines) return [];
      offsets.push(index + 1);
    }
    return offsets;
  }, [active, code, maxNumberedLines]);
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

  return (
    <div className="ygdria-code-block-body">
      <div
        hidden={active && !starts.length}
        className={`ygdria-code-block-gutter${lineTops.length === starts.length ? " is-measured" : ""}`}
        aria-hidden="true"
        contentEditable={false}
      >
        {active &&
          starts.map((_, i) => (
            <span
              key={i}
              style={lineTops.length === starts.length ? { top: `${lineTops[i]}px` } : undefined}
            >
              {i + 1}
            </span>
          ))}
      </div>
      <pre ref={codePreRef}>{children}</pre>
    </div>
  );
}
