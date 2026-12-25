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
 * Satisfy narrow columns that fit within the equal share first (rounded up to a
 * whole pixel so they never wrap), then distribute the remaining space among
 * overflowing columns using square-root demand weights.
 */
function waterFill(
  preferred: number[],
  demand: number[],
  available: number,
  minimum: number,
): number[] {
  const widths = preferred.map(() => minimum);
  const active = new Set<number>();
  for (let column = 0; column < preferred.length; column++) {
    if (preferred[column] > minimum) active.add(column);
  }
  let remaining = available - minimum * widths.length;

  let locked = true;
  while (locked && active.size > 0) {
    locked = false;
    const fairExtra = remaining / active.size;
    for (const column of active) {
      const gap = Math.ceil(preferred[column]) - minimum;
      if (gap <= fairExtra) {
        widths[column] += gap;
        remaining -= gap;
        active.delete(column);
        locked = true;
      }
    }
  }

  if (active.size === 0 || remaining <= 0) return widths;

  const order = [...active]
    .map((column) => {
      const gap = preferred[column] - minimum;
      return { column, gap, weight: Math.sqrt(Math.max(gap, demand[column])) };
    })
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

export function createTextMeasure(win: Window | null): TextMeasure {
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
        const width = context.measureText(text).width;
        // Reserve 1px for subpixel shaping differences between Canvas 2D and DOM layout.
        return width > 0 ? width + 1 : 0;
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

function letterSpacingOf(element: Element | null): number {
  if (!element) return 0;
  const win = element.ownerDocument.defaultView;
  if (!win) return 0;
  const value = Number.parseFloat(win.getComputedStyle(element).letterSpacing);
  return Number.isFinite(value) && value > 0 ? value : 0;
}

function sumProperties(style: CSSStyleDeclaration, properties: string[]): number {
  let total = 0;
  for (const property of properties) {
    const value = Number.parseFloat(style.getPropertyValue(property));
    if (Number.isFinite(value)) total += value;
  }
  return total;
}

/** Horizontal padding and borders of an element, 0 when styles do not resolve. */
function horizontalBox(element: Element): number {
  const win = element.ownerDocument.defaultView;
  if (!win) return 0;
  const style = win.getComputedStyle(element);
  return sumProperties(style, [
    "padding-left",
    "padding-right",
    "border-left-width",
    "border-right-width",
  ]);
}

function horizontalMargin(element: Element): number {
  const win = element.ownerDocument.defaultView;
  if (!win) return 0;
  const style = win.getComputedStyle(element);
  return sumProperties(style, ["margin-left", "margin-right"]);
}

function pseudoWidth(
  element: Element,
  pseudo: "::before" | "::after",
  measure: TextMeasure,
): number {
  const win = element.ownerDocument.defaultView;
  if (!win) return 0;
  const style = win.getComputedStyle(element, pseudo);
  const content = style.content;
  if (!content || content === "none" || content === "normal") return 0;
  if (style.display === "none" || style.position === "absolute" || style.position === "fixed") {
    return 0;
  }
  let width = Number.parseFloat(style.width);
  if (!Number.isFinite(width) || width <= 0) {
    const text = content.replace(/^["']|["']$/g, "");
    width = text ? measure(text, fontOf(element)) : 0;
  }
  return (
    width +
    sumProperties(style, [
      "padding-left",
      "padding-right",
      "border-left-width",
      "border-right-width",
      "margin-left",
      "margin-right",
    ])
  );
}

function inlineExtra(element: Element, measure: TextMeasure): number {
  return (
    horizontalBox(element) +
    horizontalMargin(element) +
    pseudoWidth(element, "::before", measure) +
    pseudoWidth(element, "::after", measure)
  );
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
      const spacing = letterSpacingOf(node.parentElement);
      if (isPreformatted) {
        // A code block breaks at newlines; measuring it as one line would
        // overstate the column by the length of every line combined.
        for (const line of text.split("\n")) {
          current += measure(line, font) + (line.length > 1 ? (line.length - 1) * spacing : 0);
          flush();
        }
      } else {
        current += measure(text, font) + (text.length > 1 ? (text.length - 1) * spacing : 0);
      }
      return;
    }
    if (node.nodeType !== 1) return;
    const element = node as Element;
    const win = element.ownerDocument.defaultView;
    if (win) {
      const position = win.getComputedStyle(element).position;
      if (position === "absolute" || position === "fixed") return;
    }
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
    if (tag === "input") {
      const width = win ? Number.parseFloat(win.getComputedStyle(element).width) : Number.NaN;
      current += (Number.isFinite(width) && width > 0 ? width : 16) + horizontalMargin(element);
      return;
    }
    if (
      tag === "li" &&
      (element.getAttribute("data-type") === "taskItem" || element.hasAttribute("data-checked"))
    ) {
      flush();
      // Task items lay out their checkbox label and body div side by side via flex.
      let rowWidth = 0;
      for (const child of Array.from(element.children)) {
        rowWidth +=
          measureWidestLine(child, measure, false) + horizontalBox(child) + horizontalMargin(child);
      }
      const gap = win ? Number.parseFloat(win.getComputedStyle(element).gap) : Number.NaN;
      if (Number.isFinite(gap) && gap > 0 && element.children.length > 1) {
        rowWidth += gap * (element.children.length - 1);
      }
      widest = Math.max(widest, rowWidth);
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
    const extra = inlineExtra(element, measure);
    if (extra > 0) {
      // Inline padding, margins, and ::before/::after icons widen the run once.
      current += measureWidestLine(element, measure, isPreformatted) + extra;
      return;
    }
    for (const child of Array.from(element.childNodes)) walk(child, isPreformatted);
  };
  for (const child of Array.from(root.childNodes)) walk(child, preformatted);
  flush();
  return widest;
}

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

export const TABLE_CELL_MIN_WIDTH = 25;

// The editor supplies immutable document cells. Static documents use the DOM cells directly.
type TableRows<T extends object> = {
  key: object;
  count: number;
  hasRowSpans: boolean;
  cells: (index: number) => ArrayLike<T>;
  colspan: (cell: T) => number;
  rowspan: (cell: T) => number;
};

const sampledStarts = new WeakMap<object, Map<number, number[]>>();

/**
 * Visual start column of each cell for the sampled rows. A rowspan cell from
 * an earlier row occupies its columns, so the cells of later rows start after
 * those columns even though the rows themselves omit the spanned cell.
 */
function visualColumnStarts<T extends object>(table: TableRows<T>, rowIndices: number[]) {
  if (!table.hasRowSpans) return undefined;
  const cached = sampledStarts.get(table.key);
  if (cached) return cached;
  const result = new Map<number, number[]>();
  if (rowIndices.length === 0) return result;
  const wanted = new Set(rowIndices);
  const lastRow = rowIndices[rowIndices.length - 1];
  // First row index (exclusive) at which each column becomes free again.
  const occupiedUntil = new Map<number, number>();
  for (let rowIndex = 0; rowIndex <= lastRow; rowIndex++) {
    const row = table.cells(rowIndex);
    const starts: number[] | undefined = wanted.has(rowIndex) ? [] : undefined;
    let column = 0;
    for (let i = 0; i < row.length; i++) {
      const cell = row[i];
      while ((occupiedUntil.get(column) ?? 0) > rowIndex) column++;
      starts?.push(column);
      const colspan = table.colspan(cell);
      const rowspan = table.rowspan(cell);
      if (rowspan > 1) {
        const end = rowIndex + rowspan;
        for (let index = column; index < column + colspan; index++) {
          if (end > (occupiedUntil.get(index) ?? 0)) occupiedUntil.set(index, end);
        }
      }
      column += colspan;
    }
    if (starts) result.set(rowIndex, starts);
  }
  sampledStarts.set(table.key, result);
  return result;
}

export function measureSampledCells<T extends object>(
  rows: ArrayLike<Element>,
  table: TableRows<T>,
  measure: TextMeasure,
  cache?: WeakMap<Element, { node: T; width: number }>,
): CellMeasure[] {
  const cells: CellMeasure[] = [];
  const indices = sampleRowIndices(table.count);
  const startsByRow = visualColumnStarts(table, indices);
  for (const rowIndex of indices) {
    const row = table.cells(rowIndex);
    const rowElement = rows[rowIndex];
    if (!rowElement) continue;
    const elements = Array.from(rowElement.children);
    const starts = startsByRow?.get(rowIndex);
    let fallbackColumn = 0;
    for (let cellIndex = 0; cellIndex < row.length; cellIndex++) {
      const cell = row[cellIndex];
      const colspan = table.colspan(cell);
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
    }
  }
  return cells;
}

export function layoutColumnWidths(
  count: number,
  cells: CellMeasure[],
  available: number,
  expanded = false,
) {
  // On narrow panes, allow horizontal scrolling before long text columns
  // shrink to a few glyphs. Short columns keep their natural widths.
  const budget =
    available > 0 && count > 1 && cells.some((cell) => cell.width > 0)
      ? Math.max(available, count * (expanded ? 160 : 112))
      : available;
  return computeColumnWidths(count, cells, budget);
}

export function writeColumnWidths(
  table: HTMLTableElement,
  colgroup: HTMLTableColElement,
  widths: number[],
  cellMinWidth = TABLE_CELL_MIN_WIDTH,
) {
  const columns = Array.from(colgroup.children) as HTMLElement[];
  let total = 0;
  for (let index = 0; index < columns.length; index++) {
    const width = widths[index] ?? cellMinWidth;
    total += width;
    const value = `${width}px`;
    if (columns[index].style.width !== value) columns[index].style.width = value;
    if (columns[index].style.minWidth !== "") columns[index].style.minWidth = "";
  }
  const tableWidth = `${total}px`;
  if (table.style.width !== tableWidth) table.style.width = tableWidth;
  if (table.style.minWidth !== "") table.style.minWidth = "";
}

export function observeTableWidth(wrapper: HTMLElement, remeasure: () => void) {
  if (typeof ResizeObserver === "undefined") return;
  const metrics = () => {
    const style = wrapper.ownerDocument.defaultView?.getComputedStyle(wrapper);
    return [wrapper.clientWidth, style?.fontSize, style?.fontFamily, style?.fontWeight].join("|");
  };
  let previous = metrics();
  const observer = new ResizeObserver(() => {
    const next = metrics();
    if (previous === next) return;
    previous = next;
    remeasure();
  });
  observer.observe(wrapper);
  let active = true;
  wrapper.ownerDocument.fonts?.ready
    .then(() => {
      if (active) remeasure();
    })
    .catch(() => {});
  return () => {
    active = false;
    observer.disconnect();
  };
}
