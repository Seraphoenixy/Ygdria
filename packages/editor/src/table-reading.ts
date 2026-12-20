import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { TABLE_ACTION_LABELS } from "./table-actions.js";
import { hasRowSpans } from "./table-spans.js";

export const EXPAND_TABLE = "ygdria:expand-table";
type Action = "freezeHeader" | "freezeColumn" | "expandTable";

export function localizeTableTools(root: HTMLElement, locale: keyof typeof TABLE_ACTION_LABELS) {
  for (const button of root.querySelectorAll<HTMLButtonElement>("button[data-table-action]")) {
    const label = TABLE_ACTION_LABELS[locale][button.dataset.tableAction as Action];
    if (button.textContent !== label) button.textContent = label;
  }
}

/** A full-width title above the column labels scrolls away with the document. */
export function tableHeaderRows(table: ProseMirrorNode) {
  const first = table.firstChild;
  if (!first || table.childCount < 2) return [];
  const start =
    first.childCount === 1 &&
    first.firstChild!.attrs.colspan > 1 &&
    first.firstChild!.attrs.rowspan === 1 &&
    table.childCount > 2 &&
    table.child(1).childCount > 1
      ? 1
      : 0;
  const rows: number[] = [];
  for (let index = start; index < table.childCount; index++) {
    const row = table.child(index);
    if (
      !row.childCount ||
      !row.content.content.every((cell) => cell.type.spec.tableRole === "header_cell")
    )
      break;
    rows.push(index);
  }
  // Imported documents may encode the column labels as regular cells.
  const headers = rows.length === 0 || rows.length + start === table.childCount ? [start] : rows;
  const end = start + headers.length;
  // A cell crossing into the body cannot move independently of the rows it spans.
  return headers.some((index) =>
    table.child(index).content.content.some((cell) => index + cell.attrs.rowspan > end),
  )
    ? []
    : headers;
}

/** The wrapper scrolls horizontally. Its vertical scroll source is the surrounding note. */
export class TableReading {
  private readonly tools = document.createElement("div");
  private readonly header = this.button("freezeHeader");
  private readonly column = this.button("freezeColumn");
  private readonly expand = this.button("expandTable");
  private rows: HTMLTableRowElement[] = [];
  private frozen?: boolean;
  private scroller: HTMLElement | null = null;
  private observer?: IntersectionObserver;
  private visible = true;

  constructor(
    private wrapper: HTMLElement,
    private table: HTMLTableElement,
    private editor: HTMLElement,
    private getNode: () => ProseMirrorNode,
  ) {
    this.tools.className = "table-reading-tools";
    this.tools.contentEditable = "false";
    this.tools.onmousedown = (event) => event.preventDefault();
    this.header.onclick = () => {
      this.frozen = this.header.getAttribute("aria-pressed") !== "true";
      this.update();
    };
    this.column.setAttribute("aria-pressed", "false");
    this.column.onclick = () => {
      const active = wrapper.classList.toggle("freeze-first-column");
      this.column.setAttribute("aria-pressed", String(active));
    };
    this.expand.onclick = () => {
      wrapper.dispatchEvent(
        new CustomEvent(EXPAND_TABLE, {
          bubbles: true,
          detail: this.getNode().toJSON(),
        }),
      );
    };
    localizeTableTools(this.tools, editor.lang === "en" ? "en" : "zh-CN");
    wrapper.prepend(this.tools);
    if (
      typeof IntersectionObserver !== "undefined" &&
      editor.closest(".document-scroll, .table-reading-body")
    ) {
      this.observer = new IntersectionObserver(([entry]) => {
        this.visible = entry.isIntersecting;
        this.listen();
      });
      this.observer.observe(wrapper);
    }
  }

  private button(action: Action) {
    const button = document.createElement("button");
    button.type = "button";
    button.dataset.tableAction = action;
    this.tools.append(button);
    return button;
  }

  update() {
    const node = this.getNode();
    const indices = tableHeaderRows(node);
    const enabled =
      this.frozen ??
      node.firstChild?.content.content.every((cell) => cell.type.spec.tableRole === "header_cell");
    this.header.hidden = !indices.length;
    this.header.disabled = false;
    this.header.setAttribute("aria-pressed", String(enabled));
    this.expand.hidden = !!this.editor.closest(".table-reading-dialog");
    if (this.tools.style.width !== this.table.style.width)
      this.tools.style.width = this.table.style.width;
    const available = this.wrapper.clientWidth;
    this.column.hidden =
      this.table.scrollWidth <= available ||
      (this.table.querySelector("col")?.getBoundingClientRect().width ?? 0) >= available - 80 ||
      hasRowSpans(node);
    if (this.column.hidden) {
      this.wrapper.classList.remove("freeze-first-column");
      this.column.setAttribute("aria-pressed", "false");
    }
    this.tools.hidden = this.header.hidden && this.column.hidden && this.expand.hidden;
    const rows = enabled ? indices.map((index) => this.table.rows[index]).filter(Boolean) : [];
    for (const row of this.rows) {
      if (!rows.includes(row)) row.removeAttribute("data-table-header");
    }
    for (const row of rows) {
      if (!row.hasAttribute("data-table-header")) row.setAttribute("data-table-header", "");
    }
    this.rows = rows;
    this.listen();
  }

  private listen() {
    const next =
      this.visible && this.rows.length
        ? this.editor.closest<HTMLElement>(".document-scroll, .table-reading-body")
        : null;
    if (this.scroller !== next) {
      this.scroller?.removeEventListener("scroll", this.align);
      this.scroller = next;
      next?.addEventListener("scroll", this.align, { passive: true });
    }
    this.align();
  }

  private align = () => {
    let offset = 0;
    if (this.scroller && this.rows.length) {
      const first = this.rows[0];
      const last = this.rows[this.rows.length - 1];
      const height = last.offsetTop + last.offsetHeight - first.offsetTop;
      const rect = this.table.getBoundingClientRect();
      const top = this.scroller.getBoundingClientRect().top;
      const fits = height < this.scroller.clientHeight / 2;
      if (this.header.disabled !== !fits) {
        this.header.disabled = !fits;
        this.header.setAttribute("aria-pressed", String(fits));
      }
      if (fits) {
        offset = Math.max(
          0,
          Math.min(top - rect.top - first.offsetTop, rect.height - first.offsetTop - height),
        );
      }
    }
    const value = offset + "px";
    if (this.wrapper.style.getPropertyValue("--table-header-offset") !== value) {
      this.wrapper.style.setProperty("--table-header-offset", value);
    }
  };

  destroy() {
    this.observer?.unobserve(this.wrapper);
    this.scroller?.removeEventListener("scroll", this.align);
    this.tools.remove();
  }
}
