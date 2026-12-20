import { Fragment, type Node as ProseMirrorNode } from "@tiptap/pm/model";
import { Selection } from "@tiptap/pm/state";
import type { EditorView, ViewMutationRecord } from "@tiptap/pm/view";
import { columnResizingPluginKey, TableMap } from "@tiptap/pm/tables";
import { TableView, updateColumns } from "@tiptap/extension-table";
import { deferBlocks, whenNearby } from "./nearby-blocks.js";
import { TableReading } from "./table-reading.js";
import { hasRowSpans } from "./table-spans.js";

/**
 * Columns without a stored `colwidth` are laid out from their content instead
 * of the browser's auto table algorithm: measure each cell's unwrapped text,
 * give every column its preferred width while it fits, and share the space by
 * sampled content when the table would overflow. Widths are applied to the DOM only,
 * so a table imported without explicit widths keeps its GFM representation on
 * export.
 */
export interface TableAutoWidthOptions {
  /** Smallest readable column, about four CJK glyphs. */
  minColumnWidth: number;
  /** Upper bound for a single column, so one long URL cannot take the table. */
  maxColumnWidth: number;
  /** A single column never exceeds this share of the container width. */
  maxColumnRatio: number;
  /** Horizontal cell padding and border, used when a cell's box cannot be measured. */
  cellPadding: number;
}

export const TABLE_AUTO_WIDTH_DEFAULTS: TableAutoWidthOptions = {
  minColumnWidth: 64,
  maxColumnWidth: 560,
  maxColumnRatio: 0.55,
  cellPadding: 23,
};

/** One measured cell, positioned by its first visual column. */
export interface CellMeasure {
  column: number;
  colspan: number;
  /** Unwrapped content width in pixels, excluding cell padding. */
  width: number;
  /**
   * Horizontal padding and borders of this cell, in pixels. Measured from the
   * cell when the DOM resolves styles; otherwise the option default applies.
   */
  padding?: number;
}

/**
 * Distribute `available` pixels across `columnCount` columns.
 *
 * 1. A column's preferred width is the widest unmerged cell it contains,
 *    including that cell's own horizontal padding and borders.
 * 2. A merged cell wider than the columns it spans adds the deficit to them
 *    in proportion to their preferred widths.
 * 3. When the preferred widths fit, they are used unchanged: a short table
 *    stays narrow, and no column is capped below what its content needs.
 * 4. On overflow, cap each column and distribute space above the minimum
 *    according to the sampled cells that would wrap at the minimum.
 * 5. When even the minimum widths do not fit, they are returned as-is and the
 *    table scrolls inside its wrapper.
 * 6. Widths are rounded up to whole pixels whenever the container has slack,
 *    so a column is never a fraction of a pixel narrower than its content.
 */
export function computeColumnWidths(
  columnCount: number,
  cells: CellMeasure[],
  availableWidth: number,
  options: Partial<TableAutoWidthOptions> = {},
): number[] {
  const count = Math.max(1, Math.floor(columnCount));
  const { minColumnWidth, maxColumnWidth, maxColumnRatio, cellPadding } = {
    ...TABLE_AUTO_WIDTH_DEFAULTS,
    ...options,
  };
  const available = Number.isFinite(availableWidth) ? Math.max(0, availableWidth) : 0;
  const preferred = new Array<number>(count).fill(minColumnWidth);
  const demand = new Array<number>(count).fill(0);
  const cap =
    count > 1
      ? Math.max(minColumnWidth, Math.min(maxColumnWidth, available * maxColumnRatio))
      : Math.max(minColumnWidth, available);
  const paddingOf = (cell: CellMeasure) =>
    cell.padding !== undefined && Number.isFinite(cell.padding)
      ? Math.max(0, cell.padding)
      : cellPadding;

  for (const cell of cells) {
    if (cell.colspan !== 1 || cell.column < 0 || cell.column >= count) continue;
    const needed = cell.width + paddingOf(cell);
    preferred[cell.column] = Math.max(preferred[cell.column], needed);
    // A long label contributes once. Each additional cell that needs more
    // than the minimum contributes up to the same per-column limit.
    if (cell.width > 0) demand[cell.column] += Math.max(0, Math.min(needed, cap) - minColumnWidth);
  }
  for (const cell of cells) {
    if (cell.colspan <= 1) continue;
    const start = Math.max(0, Math.min(cell.column, count - 1));
    const end = Math.min(count, start + cell.colspan);
    const total = preferred.slice(start, end).reduce((sum, width) => sum + width, 0);
    const needed = cell.width + paddingOf(cell);
    if (needed <= total) continue;
    const scale = needed / total;
    for (let column = start; column < end; column++) preferred[column] *= scale;
  }

  // Without a measured container there is nothing to distribute against; the
  // content widths are the only useful answer.
  if (available <= 0) return roundWidths(preferred);

  if (!cells.some((cell) => cell.width > 0)) {
    // An empty table has no content to size against; let it fill the text
    // column so it reads as an editing surface.
    return roundWidths(
      new Array<number>(count).fill(Math.max(minColumnWidth, available / count)),
      available,
    );
  }

  const preferredTotal = preferred.reduce((sum, width) => sum + width, 0);
  if (preferredTotal <= available) return roundWidths(preferred, available);

  for (let column = 0; column < count; column++) {
    // Fully satisfied columns need a whole pixel for the last glyph. Allocate
    // fractional remainders among columns that still need to wrap.
    preferred[column] = Math.min(cap, Math.ceil(preferred[column]));
  }
  const cappedTotal = preferred.reduce((sum, width) => sum + width, 0);

  if (cappedTotal <= available) return roundWidths(preferred, available);
  if (minColumnWidth * count >= available) {
    return new Array<number>(count).fill(minColumnWidth);
  }
  return roundWidths(waterFill(preferred, demand, available, minColumnWidth), available);
}

/**
 * Square-root weights moderate the effect of repeated long cells. A column
 * widened by merged content gets at least the weight of one cell of that size.
 * Process columns in the order they reach their preferred widths, leaving
 * any unused share for the remaining columns.
 */
function waterFill(
  preferred: number[],
  demand: number[],
  available: number,
  minimum: number,
): number[] {
  const widths = preferred.map(() => minimum);
  let remaining = available - minimum * widths.length;
  const order = preferred
    .map((width, column) => {
      const gap = width - minimum;
      return { column, gap, weight: Math.sqrt(Math.max(gap, demand[column])) };
    })
    .filter(({ gap }) => gap > 0)
    .sort((a, b) => a.gap / a.weight - b.gap / b.weight);
  let totalWeight = order.reduce((sum, entry) => sum + entry.weight, 0);
  for (const { column, gap, weight } of order) {
    const extra = Math.min(gap, (remaining * weight) / totalWeight);
    widths[column] += extra;
    remaining -= extra;
    totalWeight -= weight;
  }
  return widths;
}

/**
 * Round to whole pixels, never below the measured width when the container has
 * room: a column half a pixel narrower than its content wraps its last glyph.
 * When rounding up would not fit the container, whole pixels are handed out by
 * largest fractional remainder so the total stays inside `available`.
 */
function roundWidths(widths: number[], available?: number): number[] {
  const ceiled = widths.map((width) => Math.max(1, Math.ceil(width)));
  const ceiledTotal = ceiled.reduce((sum, width) => sum + width, 0);
  if (available === undefined || ceiledTotal <= available + 0.001) return ceiled;

  const floors = widths.map((width) => Math.max(1, Math.floor(width)));
  let remaining = Math.max(
    0,
    Math.floor(available) - floors.reduce((sum, width) => sum + width, 0),
  );
  const order = widths
    .map((width, index) => ({ index, fraction: width - Math.floor(width) }))
    .sort((left, right) => right.fraction - left.fraction || left.index - right.index);
  for (const { index } of order) {
    if (remaining <= 0) break;
    floors[index] += 1;
    remaining -= 1;
  }
  return floors;
}

const SAMPLE_HEAD_ROWS = 40;
const SAMPLE_STEPPED_ROWS = 10;
const SAMPLE_TAIL_ROWS = 5;

/** Matches the Table extension's default `handleWidth`. */
const RESIZE_HANDLE_WIDTH = 5;

/**
 * Row indices measured for a table. Large tables measure the first rows, a
 * fixed number of rows spread across the rest, and the tail, so a 10k-row
 * import does not measure every cell.
 */
export function sampleRowIndices(rowCount: number): number[] {
  if (rowCount <= SAMPLE_HEAD_ROWS + SAMPLE_STEPPED_ROWS + SAMPLE_TAIL_ROWS) {
    return Array.from({ length: Math.max(0, rowCount) }, (_, index) => index);
  }
  const indices = new Set<number>();
  for (let row = 0; row < SAMPLE_HEAD_ROWS; row++) indices.add(row);
  const step = Math.ceil((rowCount - SAMPLE_HEAD_ROWS) / SAMPLE_STEPPED_ROWS);
  for (let row = SAMPLE_HEAD_ROWS; row < rowCount; row += step) indices.add(row);
  for (let row = Math.max(SAMPLE_HEAD_ROWS, rowCount - SAMPLE_TAIL_ROWS); row < rowCount; row++) {
    indices.add(row);
  }
  return [...indices].sort((a, b) => a - b);
}

/**
 * Approximate text width without a canvas, used when a 2D context is not
 * available (server rendering, test DOMs). Factors are relative to the font
 * size and deliberately slightly generous.
 */
export function estimateTextWidth(text: string, fontSize: number, monospace = false): number {
  let em = 0;
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    if (char === "\t") em += 2;
    else if (/\s/.test(char)) em += 0.28;
    else if (code >= 0x2e80) em += 1;
    else em += monospace ? 0.6 : 0.52;
  }
  return em * fontSize;
}

function parseFontSize(font: string): number {
  const match = /(\d+(?:\.\d+)?)px/.exec(font);
  return match ? Number(match[1]) : 16;
}

function isMonospace(font: string): boolean {
  return /mono|consolas|courier/i.test(font);
}

export type TextMeasure = (text: string, font: string) => number;

function createTextMeasure(win: Window | null): TextMeasure {
  let context: CanvasRenderingContext2D | null = null;
  try {
    context = win?.document.createElement("canvas").getContext("2d") ?? null;
  } catch {
    context = null;
  }
  return (text, font) => {
    if (context && font) {
      try {
        context.font = font;
        return context.measureText(text).width;
      } catch {
        /* fall through to the estimate */
      }
    }
    return estimateTextWidth(text, parseFontSize(font), isMonospace(font));
  };
}

function fontOf(element: Element | null): string {
  if (!element) return "";
  const win = element.ownerDocument.defaultView;
  if (!win) return "";
  const style = win.getComputedStyle(element);
  if (style.font && style.font !== "") return style.font;
  return `${style.fontStyle || "normal"} ${style.fontWeight || "normal"} ${style.fontSize || "16px"} ${style.fontFamily || "serif"}`;
}

/** Horizontal padding and borders of an element, 0 when styles do not resolve. */
function horizontalBox(element: Element): number {
  const win = element.ownerDocument.defaultView;
  if (!win) return 0;
  const style = win.getComputedStyle(element);
  let total = 0;
  for (const property of [
    "padding-left",
    "padding-right",
    "border-left-width",
    "border-right-width",
  ]) {
    const value = Number.parseFloat(style.getPropertyValue(property));
    if (Number.isFinite(value)) total += value;
  }
  return total;
}

const BLOCK_TAGS = new Set([
  "p",
  "div",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "pre",
  "blockquote",
  "ul",
  "ol",
  "li",
  "table",
  "figure",
]);

/**
 * Widest unwrapped line inside `root`, in pixels. Block-level children start
 * a new line and carry their own left inset (list indent, blockquote padding,
 * pre padding); inline content accumulates until a block boundary or <br>.
 * `root`'s own box is not included, so its caller adds it.
 */
function measureWidestLine(
  root: Element,
  measure: TextMeasure,
  preformatted = root.tagName === "PRE",
): number {
  let widest = 0;
  let current = 0;
  const flush = () => {
    if (current > widest) widest = current;
    current = 0;
  };
  const walk = (node: Node, isPreformatted: boolean) => {
    if (node.nodeType === 3) {
      const text = node.textContent ?? "";
      const font = fontOf(node.parentElement);
      if (isPreformatted) {
        // A code block breaks at newlines; measuring it as one line would
        // overstate the column by the length of every line combined.
        for (const line of text.split("\n")) {
          current += measure(line, font);
          flush();
        }
      } else {
        current += measure(text, font);
      }
      return;
    }
    if (node.nodeType !== 1) return;
    const element = node as Element;
    const tag = element.tagName.toLowerCase();
    if (tag === "br") {
      flush();
      return;
    }
    if (tag === "img") {
      const width = Number(element.getAttribute("width"));
      current += Number.isFinite(width) && width > 0 ? width : 120;
      flush();
      return;
    }
    if (INLINE_BOX_TAGS.has(tag)) {
      // Inline padding is part of the run; measuring the subtree once keeps
      // it from being counted again for every text node it holds.
      current += measureWidestLine(element, measure, isPreformatted) + horizontalBox(element);
      return;
    }
    if (BLOCK_TAGS.has(tag)) {
      flush();
      widest = Math.max(
        widest,
        measureWidestLine(element, measure, tag === "pre") + blockInset(element, tag),
      );
      return;
    }
    for (const child of Array.from(element.childNodes)) walk(child, isPreformatted);
  };
  for (const child of Array.from(root.childNodes)) walk(child, preformatted);
  flush();
  return widest;
}

/** Inline elements whose padding widens the text run they contain. */
const INLINE_BOX_TAGS = new Set(["code", "mark"]);

/**
 * Horizontal inset a block element adds around its text: a list's marker and
 * indentation, a blockquote's rule and padding, a code block's padding.
 */
function blockInset(element: Element, tag: string): number {
  const win = element.ownerDocument.defaultView;
  const style = win?.getComputedStyle(element) ?? null;
  const read = (property: string) => {
    const value = Number.parseFloat(style?.getPropertyValue(property) ?? "");
    return Number.isFinite(value) ? value : null;
  };
  if (tag === "ul" || tag === "ol") return read("padding-left") ?? (tag === "ol" ? 29 : 24);
  if (tag === "blockquote") {
    return (
      (read("padding-left") ?? 16) +
      (read("padding-right") ?? 0) +
      (read("border-left-width") ?? 3) +
      (read("border-right-width") ?? 0)
    );
  }
  if (tag === "pre") {
    return (
      (read("padding-left") ?? 18) +
      (read("padding-right") ?? 18) +
      (read("border-left-width") ?? 1) +
      (read("border-right-width") ?? 1)
    );
  }
  return 0;
}

const sampledStarts = new WeakMap<ProseMirrorNode, Map<number, number[]>>();

/**
 * Visual start column of each cell for the sampled rows. A rowspan cell from
 * an earlier row occupies its columns, so the cells of later rows start after
 * those columns even though the rows themselves omit the spanned cell.
 */
function visualColumnStarts(table: ProseMirrorNode, rowIndices: number[]) {
  if (!hasRowSpans(table)) return undefined;
  const cached = sampledStarts.get(table);
  if (cached) return cached;
  const result = new Map<number, number[]>();
  if (rowIndices.length === 0) return result;
  const wanted = new Set(rowIndices);
  const lastRow = rowIndices[rowIndices.length - 1];
  // First row index (exclusive) at which each column becomes free again.
  const occupiedUntil = new Map<number, number>();
  for (let rowIndex = 0; rowIndex <= lastRow; rowIndex++) {
    const row = table.child(rowIndex);
    const starts: number[] | undefined = wanted.has(rowIndex) ? [] : undefined;
    let column = 0;
    row.forEach((cell) => {
      while ((occupiedUntil.get(column) ?? 0) > rowIndex) column++;
      starts?.push(column);
      const colspan = Math.max(1, Number(cell.attrs.colspan) || 1);
      const rowspan = Math.max(1, Number(cell.attrs.rowspan) || 1);
      if (rowspan > 1) {
        const end = rowIndex + rowspan;
        for (let index = column; index < column + colspan; index++) {
          if (end > (occupiedUntil.get(index) ?? 0)) occupiedUntil.set(index, end);
        }
      }
      column += colspan;
    });
    if (starts) result.set(rowIndex, starts);
  }
  sampledStarts.set(table, result);
  return result;
}

/**
 * Measure the cells of the sampled rows. `root` is the table body element;
 * its rows and cells follow the ProseMirror node order.
 */
export function measureTableCells(
  root: Element,
  table: ProseMirrorNode,
  measure: TextMeasure = createTextMeasure(root.ownerDocument.defaultView),
  cache?: WeakMap<Element, { node: ProseMirrorNode; width: number }>,
): CellMeasure[] {
  const cells: CellMeasure[] = [];
  const rows = root.children;
  const indices = sampleRowIndices(table.childCount);
  const startsByRow = visualColumnStarts(table, indices);
  for (const rowIndex of indices) {
    const row = table.child(rowIndex);
    const rowElement = rows[rowIndex];
    if (!rowElement) continue;
    const elements = Array.from(rowElement.children);
    const starts = startsByRow?.get(rowIndex);
    let fallbackColumn = 0;
    row.forEach((cell, _offset, cellIndex) => {
      const colspan = Math.max(1, Number(cell.attrs.colspan) || 1);
      const element = elements[cellIndex];
      let width = 0;
      if (element) {
        const previous = cache?.get(element);
        if (previous?.node === cell) width = previous.width;
        else {
          width = measureWidestLine(element, measure);
          cache?.set(element, { node: cell, width });
        }
      }
      const measured = element ? horizontalBox(element) : 0;
      const column = starts?.[cellIndex] ?? fallbackColumn;
      cells.push({ column, colspan, width, ...(measured > 0 ? { padding: measured } : {}) });
      fallbackColumn = column + colspan;
    });
  }
  return cells;
}

/** Visual column widths recorded on the first row, 0 for unspecified columns. */
export function firstRowColumnWidths(table: ProseMirrorNode): number[] {
  const widths: number[] = [];
  table.firstChild?.forEach((cell) => {
    const colspan = Math.max(1, Number(cell.attrs.colspan) || 1);
    const colwidth = Array.isArray(cell.attrs.colwidth) ? cell.attrs.colwidth : [];
    for (let index = 0; index < colspan; index++) {
      const width = Number(colwidth[index]);
      widths.push(Number.isFinite(width) && width > 0 ? width : 0);
    }
  });
  return widths;
}

/**
 * Write `widths` into every column whose `known` entry is 0, leaving stored
 * widths untouched. Used to carry the computed layout into the document when
 * a manual resize stores a width for a single column. Rows are rebuilt in one
 * pass so a large table is copied once rather than once per column.
 */
export function fillColumnWidths(
  table: ProseMirrorNode,
  widths: number[],
  known: number[],
): ProseMirrorNode {
  if (widths.length !== known.length) return table;
  const map = TableMap.get(table);
  const rows: ProseMirrorNode[] = [];
  let changed = false;
  table.forEach((row, rowOffset) => {
    let rowChanged = false;
    const cells: ProseMirrorNode[] = [];
    row.forEach((cell, cellOffset) => {
      const start = map.colCount(rowOffset + 1 + cellOffset);
      const colspan = Math.max(1, Number(cell.attrs.colspan) || 1);
      const colwidth: number[] = Array.isArray(cell.attrs.colwidth)
        ? cell.attrs.colwidth.slice()
        : Array<number>(colspan).fill(0);
      let cellChanged = false;
      for (let index = 0; index < colspan; index++) {
        const column = start + index;
        if (column >= widths.length) break;
        if (known[column] > 0 || widths[column] === colwidth[index]) continue;
        colwidth[index] = widths[column];
        cellChanged = true;
      }
      if (!cellChanged) {
        cells.push(cell);
        return;
      }
      cells.push(cell.type.create({ ...cell.attrs, colwidth }, cell.content, cell.marks));
      rowChanged = true;
    });
    rows.push(rowChanged ? row.copy(Fragment.fromArray(cells)) : row);
    changed ||= rowChanged;
  });
  return changed ? table.copy(Fragment.fromArray(rows)) : table;
}

/**
 * Table node view that sizes columns from their content while the table has
 * no stored `colwidth`. Explicit widths (imported HTML or a manual resize)
 * always win and are never overwritten.
 */
export class AutoWidthTableView extends TableView {
  private frame = 0;
  private measurements = new WeakMap<Element, { node: ProseMirrorNode; width: number }>();
  private measure?: TextMeasure;
  private cancelActivation?: () => void;
  private observer: ResizeObserver | null = null;
  /** Widths from the last content-based layout, or null after a stored layout. */
  private computedWidths: number[] | null = null;
  private view: EditorView | null;
  private reading?: TableReading;

  constructor(
    node: ProseMirrorNode,
    cellMinWidth: number,
    view?: EditorView,
    HTMLAttributes: Record<string, any> = {},
  ) {
    super(node, cellMinWidth, view, HTMLAttributes);
    this.view = view ?? null;
    this.dom.addEventListener("mousedown", this.freezeBeforeResize, true);
    if (view && deferBlocks(view.state.doc.childCount)) {
      this.dom.style.setProperty("--table-rows", String(node.childCount));
      this.cancelActivation = whenNearby(this.dom, () => {
        this.cancelActivation = undefined;
        this.observe();
        this.applyLayout(this.dom.clientWidth);
      });
    } else {
      this.observe();
      this.schedule();
    }
  }

  override update(node: ProseMirrorNode): boolean {
    if (!super.update(node)) return false;
    if (this.cancelActivation) this.dom.style.setProperty("--table-rows", String(node.childCount));
    // Re-apply the previous layout synchronously so the table does not
    // collapse to minimum widths for one frame before re-measuring. A column
    // count change invalidates the old widths; the scheduled pass handles it.
    const widths = firstRowColumnWidths(node);
    if (this.computedWidths?.length === widths.length && !widths.some((width) => width > 0)) {
      this.writeWidths(this.computedWidths);
    }
    this.schedule();
    return true;
  }

  destroy(): void {
    this.reading?.destroy();
    this.cancelActivation?.();
    this.dom.removeEventListener("mousedown", this.freezeBeforeResize, true);
    this.cancel();
    this.observer?.disconnect();
    this.observer = null;
  }

  override ignoreMutation(mutation: ViewMutationRecord) {
    if (mutation.type === "attributes" && mutation.attributeName === "data-table-header")
      return true;
    return super.ignoreMutation(mutation);
  }

  stopEvent(event: Event) {
    return event.target instanceof Element && !!event.target.closest(".table-reading-tools");
  }

  private updateReading() {
    if (!this.view) return;
    this.reading ??= new TableReading(this.dom, this.table, this.view.dom, () => this.node);
    this.reading.update();
  }

  /** Recompute and apply column widths for a container width of `available`. */
  applyLayout(available: number): void {
    if (this.node.childCount === 0) return;
    const known = firstRowColumnWidths(this.node);
    if (known.some((width) => width > 0)) {
      // A stored width appeared for some but not all columns (a drag stores
      // only the dragged one). Carry the computed layout into the document so
      // the other columns keep their size instead of collapsing to the
      // browser's auto layout.
      if (
        this.computedWidths &&
        this.computedWidths.length === known.length &&
        known.some((width) => width === 0)
      ) {
        const filled = fillColumnWidths(this.node, this.computedWidths, known);
        this.computedWidths = null;
        if (filled !== this.node) {
          this.replaceNode(filled);
          return;
        }
      }
      this.computedWidths = null;
      this.writeStoredWidths();
      this.updateReading();
      return;
    }
    this.measure ??= createTextMeasure(this.dom.ownerDocument.defaultView);
    const cells = measureTableCells(this.contentDOM, this.node, this.measure, this.measurements);
    // On narrow panes, allow horizontal scrolling before long text columns
    // shrink to a few glyphs. Short columns keep their natural widths.
    const expanded = this.dom.closest(".table-reading-dialog");
    const budget =
      available > 0 && known.length > 1 && cells.some((cell) => cell.width > 0)
        ? Math.max(available, known.length * (expanded ? 160 : 112))
        : available;
    const widths = computeColumnWidths(known.length, cells, budget);
    this.computedWidths = widths;
    this.writeWidths(widths);
    this.updateReading();
  }

  private observe(): void {
    if (typeof ResizeObserver === "undefined") return;
    const remeasure = () => {
      this.measurements = new WeakMap();
      this.schedule();
    };
    let width = this.dom.clientWidth;
    this.observer = new ResizeObserver(() => {
      if (width === this.dom.clientWidth) return;
      width = this.dom.clientWidth;
      remeasure();
    });
    this.observer.observe(this.dom);
    this.dom.ownerDocument.fonts?.ready
      .then(() => {
        if (this.observer) remeasure();
      })
      .catch(() => {});
  }

  private schedule(): void {
    if (this.frame || this.cancelActivation) return;
    const win = this.dom.ownerDocument.defaultView;
    if (!win || typeof win.requestAnimationFrame !== "function") {
      this.applyLayout(this.dom.clientWidth);
      return;
    }
    this.frame = win.requestAnimationFrame(() => {
      this.frame = 0;
      this.applyLayout(this.dom.clientWidth);
    });
  }

  private cancel(): void {
    if (!this.frame) return;
    this.dom.ownerDocument.defaultView?.cancelAnimationFrame(this.frame);
    this.frame = 0;
  }

  private writeWidths(widths: number[]): void {
    const columns = Array.from(this.colgroup.children) as HTMLElement[];
    let total = 0;
    for (let index = 0; index < columns.length; index++) {
      const width = widths[index] ?? this.cellMinWidth;
      total += width;
      const value = `${width}px`;
      if (columns[index].style.width !== value) columns[index].style.width = value;
      if (columns[index].style.minWidth !== "") columns[index].style.minWidth = "";
    }
    const tableWidth = `${total}px`;
    if (this.table.style.width !== tableWidth) this.table.style.width = tableWidth;
    if (this.table.style.minWidth !== "") this.table.style.minWidth = "";
  }

  /** Redraw the column widths stored in the document. */
  private writeStoredWidths(): void {
    const desired = firstRowColumnWidths(this.node).map((width) =>
      Math.max(width || 0, this.cellMinWidth),
    );
    const columns = Array.from(this.colgroup.children) as HTMLElement[];
    const matches =
      columns.length === desired.length &&
      columns.every((column, index) => column.style.width === `${desired[index]}px`);
    if (matches) return;
    updateColumns(this.node, this.colgroup, this.table, this.cellMinWidth);
  }

  /**
   * A drag writes a width only to the dragged column and redraws the rest from
   * the browser's auto algorithm, which would make them jump. Freeze the
   * computed widths into the document before the resize plugin handles the
   * mousedown; replacing a node with an equal-size node maps positions
   * identically, so the plugin's active handle stays valid.
   */
  private freezeBeforeResize = (event: MouseEvent): void => {
    if (!this.view?.editable || event.button !== 0 || !this.computedWidths) return;
    const view = this.view;
    const resize = columnResizingPluginKey.getState(view.state);
    if (!resize || resize.activeHandle < 0 || resize.dragging) return;
    // Only a press on a column edge starts a drag; a plain click inside a cell
    // must not turn the computed widths into stored ones.
    const cell = (event.target as Element | null)?.closest?.("td, th");
    if (!cell) return;
    const rect = cell.getBoundingClientRect();
    const edgeDistance = Math.min(
      Math.abs(event.clientX - rect.left),
      Math.abs(rect.right - event.clientX),
    );
    if (edgeDistance > RESIZE_HANDLE_WIDTH) return;
    const start = this.findPosition();
    if (
      start < 0 ||
      resize.activeHandle < start ||
      resize.activeHandle > start + this.node.nodeSize
    ) {
      return;
    }
    const known = firstRowColumnWidths(this.node);
    if (known.some((width) => width > 0)) return;
    const filled = fillColumnWidths(this.node, this.computedWidths, known);
    if (filled === this.node) return;
    const handle = resize.activeHandle;
    this.computedWidths = null;
    this.replaceNode(filled);
    // The replacement keeps every node size, so the handle position still
    // points at the same cell. The plugin reset it while applying the
    // transaction; restore it so the drag that triggered this still starts.
    view.dispatch(view.state.tr.setMeta(columnResizingPluginKey, { setHandle: handle }));
  };

  private replaceNode(table: ProseMirrorNode): void {
    if (!this.view) return;
    const start = this.findPosition();
    if (start < 0) return;
    const state = this.view.state;
    const transaction = state.tr.replaceWith(start, start + this.node.nodeSize, table);
    try {
      transaction.setSelection(Selection.fromJSON(transaction.doc, state.selection.toJSON()));
    } catch {
      /* keep the selection untouched when it cannot be mapped */
    }
    this.view.dispatch(transaction);
  }

  private findPosition(): number {
    if (!this.view) return -1;
    let position = -1;
    this.view.state.doc.descendants((node, offset) => {
      if (node === this.node) {
        position = offset;
        return false;
      }
      return true;
    });
    return position;
  }
}
