import { useEffect, useState, type RefObject } from "react";
import { ChevronUp, ChevronDown, X } from "lucide-react";
import { findDocumentRanges, stepMatch } from "@ygdria/editor/reading";
import { tr } from "./i18n";

export function Find({
  parent,
  close,
  source,
}: {
  parent: RefObject<HTMLElement | null>;
  close: () => void;
  source?: string;
}) {
  const [text, setText] = useState("");
  const [ranges, setRanges] = useState<Range[]>([]);
  const [index, setIndex] = useState(0);
  useEffect(() => {
    const results = parent.current ? findDocumentRanges(parent.current, text) : [];
    setRanges(results);
    setIndex(0);
    CSS.highlights.set("matches", new Highlight(...results));
    return () => {
      CSS.highlights.delete("matches");
      CSS.highlights.delete("current");
    };
  }, [parent, text, source]);
  useEffect(() => {
    const range = ranges[index];
    const view = parent.current;
    if (!range || !view) return;
    for (let node = range.startContainer.parentElement; node; node = node.parentElement) {
      if (node instanceof HTMLDetailsElement) node.open = true;
    }
    CSS.highlights.set("current", new Highlight(range));
    view.scrollTop +=
      range.getBoundingClientRect().top - view.getBoundingClientRect().top - view.clientHeight / 3;
  }, [index, ranges, parent]);
  const step = (by: 1 | -1) => {
    if (ranges.length) setIndex((i) => stepMatch(i, ranges.length, by));
  };
  return (
    <div className="find">
      <input
        autoFocus
        placeholder={tr("findPlaceholder")}
        value={text}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter") step(e.shiftKey ? -1 : 1);
        }}
      />
      <span>
        {ranges.length ? index + 1 : 0} / {ranges.length}
      </span>
      <button title={tr("findPrev")} onClick={() => step(-1)}>
        <ChevronUp />
      </button>
      <button title={tr("findNext")} onClick={() => step(1)}>
        <ChevronDown />
      </button>
      <button title={tr("close")} onClick={close}>
        <X />
      </button>
    </div>
  );
}
