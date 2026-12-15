import { ChevronRight } from "lucide-react";
import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { t, type Locale } from "../../lib/i18n";

const headingSelector = "h1,h2,h3,h4,h5,h6";
type Heading = {
  element: HTMLElement;
  text: string;
  level: number;
  parents: number[];
};

function readHeadings(editor: HTMLElement) {
  const headings: Heading[] = [];
  const parents: number[] = [];
  for (const element of editor.querySelectorAll<HTMLElement>(headingSelector)) {
    const level = Number(element.tagName.slice(1));
    while (parents.length && headings[parents[parents.length - 1]].level >= level) parents.pop();
    let text = element.textContent;
    if (element.querySelector("[data-ygdria-redacted]")) {
      const label = element.cloneNode(true) as HTMLElement;
      for (const hidden of label.querySelectorAll("[data-ygdria-redacted]"))
        hidden.replaceWith("…");
      text = label.textContent;
    }
    headings.push({ element, level, text: text.trim(), parents: [...parents] });
    parents.push(headings.length - 1);
  }
  return headings;
}

type Props = {
  documentScrollRef: RefObject<HTMLDivElement | null>;
  visible: boolean;
  locale: Locale;
  onNavigate: () => void;
};

export function NoteOutline({ documentScrollRef, visible, locale, onNavigate }: Props) {
  const [headings, setHeadings] = useState<Heading[]>([]);
  const [active, setActive] = useState(-1);
  const [collapsed, setCollapsed] = useState(new Set<HTMLElement>());
  const list = useRef<HTMLUListElement>(null);

  useEffect(() => {
    const area = documentScrollRef.current;
    const editor = area?.querySelector<HTMLElement>(".ygdria-editor");
    if (!visible || !area || !editor) return;
    let items = readHeadings(editor);
    setHeadings(items);
    let frame = 0;
    const follow = () => {
      frame = 0;
      if (!items.length) return;
      const threshold = area.getBoundingClientRect().top + Math.min(80, area.clientHeight * 0.2);
      let low = 0;
      let high = items.length;
      while (low < high) {
        const mid = Math.floor((low + high) / 2);
        if (items[mid].element.getBoundingClientRect().top <= threshold) low = mid + 1;
        else high = mid;
      }
      const atEnd =
        area.scrollTop > 0 && area.scrollTop + area.clientHeight >= area.scrollHeight - 1;
      setActive(atEnd ? items.length - 1 : Math.max(0, low - 1));
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(follow);
    };
    follow();
    const changes = new MutationObserver((records) => {
      const changed = records.some((record) => {
        const parent =
          record.target instanceof Element ? record.target : record.target.parentElement;
        if (parent?.closest(headingSelector)) return true;
        return [...record.addedNodes, ...record.removedNodes].some(
          (node) =>
            node instanceof Element &&
            (node.matches(headingSelector) || node.querySelector(headingSelector)),
        );
      });
      if (!changed) return;
      items = readHeadings(editor);
      setHeadings(items);
      setCollapsed(
        (previous) => new Set(items.map((item) => item.element).filter((el) => previous.has(el))),
      );
      schedule();
    });
    changes.observe(editor, { subtree: true, childList: true, characterData: true });
    const resize = new ResizeObserver(schedule);
    resize.observe(area);
    resize.observe(editor);
    area.addEventListener("scroll", schedule, { passive: true });
    return () => {
      area.removeEventListener("scroll", schedule);
      changes.disconnect();
      resize.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [documentScrollRef, visible]);

  // A folded branch represents the current section until the reader expands it.
  const foldedParent = (heading: Heading) =>
    heading.parents.find((index) => collapsed.has(headings[index].element));
  const current = headings[active] ? (foldedParent(headings[active]) ?? active) : -1;
  useLayoutEffect(() => {
    if (!visible) return;
    const row = list.current?.querySelector<HTMLElement>('[aria-current="location"]');
    const pane = list.current?.parentElement;
    if (!row || !pane) return;
    const bounds = pane.getBoundingClientRect();
    const rect = row.getBoundingClientRect();
    if (rect.top < bounds.top) pane.scrollTop += rect.top - bounds.top;
    else if (rect.bottom > bounds.bottom) pane.scrollTop += rect.bottom - bounds.bottom;
  }, [current, visible, headings, collapsed]);

  if (!headings.length) return <p>{t(locale, "noHeadings")}</p>;
  return (
    <ul ref={list} className="note-outline">
      {headings.map((heading, index) => {
        if (foldedParent(heading) !== undefined) return null;
        const hasChildren = headings[index + 1]?.level > heading.level;
        const folded = collapsed.has(heading.element);
        const label = heading.text || t(locale, "untitledHeading");
        return (
          <li
            key={index}
            style={{ paddingInlineStart: heading.parents.length * 12 }}
            className={current === index ? "is-current" : undefined}
          >
            {hasChildren && (
              <button
                type="button"
                className="outline-toggle"
                aria-expanded={!folded}
                aria-label={t(locale, folded ? "expandHeading" : "collapseHeading", {
                  title: label,
                })}
                onClick={() => {
                  const next = new Set(collapsed);
                  if (folded) next.delete(heading.element);
                  else next.add(heading.element);
                  setCollapsed(next);
                }}
              >
                <ChevronRight size={14} aria-hidden />
              </button>
            )}
            <button
              type="button"
              className="outline-jump"
              title={label}
              aria-current={current === index ? "location" : undefined}
              onClick={() => {
                setActive(index);
                const reduced = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
                heading.element.scrollIntoView({
                  block: "start",
                  behavior: reduced ? "instant" : "smooth",
                });
                onNavigate();
              }}
            >
              {label}
            </button>
          </li>
        );
      })}
    </ul>
  );
}
