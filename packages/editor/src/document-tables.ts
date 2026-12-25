import { deferBlocks, whenNearby } from "./nearby-blocks.js";
import {
  createTextMeasure,
  layoutColumnWidths,
  measureSampledCells,
  observeTableWidth,
  TABLE_CELL_MIN_WIDTH,
  writeColumnWidths,
  type TextMeasure,
} from "./table-layout.js";

function storedWidths(row: HTMLTableRowElement) {
  const widths: number[] = [];
  for (const cell of row.cells) {
    const values = cell.dataset.colwidth?.split(",").map(Number) ?? [];
    const valid = values.every((value) => Number.isFinite(value) && value >= 0);
    for (let i = 0; i < cell.colSpan; i++) widths.push(valid ? (values[i] ?? 0) : 0);
  }
  return widths;
}

function layoutTable(table: HTMLTableElement, measure: TextMeasure) {
  const wrapper = table.parentElement!;
  const rows = table.rows;
  if (!rows.length) return;
  // Static note previews can already have a React-owned colgroup with saved widths.
  const saved =
    table.firstElementChild?.tagName === "COLGROUP"
      ? (table.firstElementChild as HTMLTableColElement)
      : null;
  const known = saved
    ? Array.from(saved.children, (col) => parseFloat((col as HTMLElement).style.width) || 0)
    : storedWidths(rows[0]);
  if (!known.length) return;
  const group = saved ?? table.ownerDocument.createElement("colgroup");
  if (!saved) {
    for (let i = 0; i < known.length; i++) group.append(table.ownerDocument.createElement("col"));
    table.prepend(group);
  }
  let stop: (() => void) | undefined;
  if (known.every(Boolean)) {
    writeColumnWidths(
      table,
      group,
      known.map((width) => Math.max(TABLE_CELL_MIN_WIDTH, width)),
    );
  } else if (known.some(Boolean)) {
    // A partial resize leaves unspecified columns to the browser, as in TableView.
    let total = 0;
    known.forEach((width, i) => {
      const column = group.children[i] as HTMLTableColElement;
      column.style[width ? "width" : "minWidth"] = `${Math.max(TABLE_CELL_MIN_WIDTH, width)}px`;
      total += width || TABLE_CELL_MIN_WIDTH;
    });
    table.style.minWidth = `${total}px`;
  } else {
    const hasRowSpans = !!table.querySelector("[rowspan]");
    const update = () => {
      const cells = measureSampledCells<HTMLTableCellElement>(
        rows,
        {
          key: table,
          count: rows.length,
          hasRowSpans,
          cells: (index) => rows[index].cells,
          colspan: (cell) => cell.colSpan,
          rowspan: (cell) => cell.rowSpan,
        },
        measure,
      );
      const widths = layoutColumnWidths(known.length, cells, wrapper.clientWidth);
      writeColumnWidths(table, group, widths);
    };
    update();
    stop = observeTableWidth(wrapper, update);
  }
  return () => {
    stop?.();
    if (!saved) group.remove();
    table.style.width = "";
    table.style.minWidth = "";
  };
}

/** The static document has already been sanitized and its tables wrapped. */
export function observeDocumentTables(root: HTMLElement) {
  const tables = root.querySelectorAll<HTMLTableElement>(".tableWrapper > table");
  if (!tables.length) return;
  const defer = deferBlocks(root.childElementCount);
  const measure = createTextMeasure(root.ownerDocument.defaultView);
  const cleanups = Array.from(tables, (table) => {
    let stop: (() => void) | undefined;
    const start = () => {
      stop = layoutTable(table, measure);
    };
    if (defer) stop = whenNearby(table.parentElement!, start);
    else start();
    return () => stop?.();
  });
  return () => cleanups.forEach((cleanup) => cleanup());
}
