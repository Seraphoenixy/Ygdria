import { Fragment, type Node as ProseMirrorNode } from "@tiptap/pm/model";
import { Selection } from "@tiptap/pm/state";
import type { EditorView, ViewMutationRecord } from "@tiptap/pm/view";
import { columnResizingPluginKey, TableMap } from "@tiptap/pm/tables";
import { TableView, updateColumns } from "@tiptap/extension-table";
import { deferBlocks, whenNearby } from "./nearby-blocks.js";
import { TableReading } from "./table-reading.js";
import { hasRowSpans } from "./table-spans.js";
import {
  createTextMeasure,
  layoutColumnWidths,
  measureSampledCells,
  observeTableWidth,
  writeColumnWidths,
  type CellMeasure,
  type TextMeasure,
} from "./table-layout.js";

export {
  computeColumnWidths,
  estimateTextWidth,
  sampleRowIndices,
  TABLE_AUTO_WIDTH_DEFAULTS,
  type CellMeasure,
  type TableAutoWidthOptions,
  type TextMeasure,
} from "./table-layout.js";

/** Matches the Table extension's default `handleWidth`. */
const RESIZE_HANDLE_WIDTH = 5;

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
  return measureSampledCells(
    root.children,
    {
      key: table,
      count: table.childCount,
      hasRowSpans: hasRowSpans(table),
      cells: (index) => table.child(index).content.content,
      colspan: (cell) => Math.max(1, Number(cell.attrs.colspan) || 1),
      rowspan: (cell) => Math.max(1, Number(cell.attrs.rowspan) || 1),
    },
    measure,
    cache,
  );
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
  private stopObserving?: () => void;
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
    this.stopObserving?.();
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
    const widths = layoutColumnWidths(
      known.length,
      cells,
      available,
      Boolean(this.dom.closest(".table-reading-dialog")),
    );
    this.computedWidths = widths;
    this.writeWidths(widths);
    this.updateReading();
  }

  private observe(): void {
    this.stopObserving = observeTableWidth(this.dom, () => {
      this.measurements = new WeakMap();
      this.schedule();
    });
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
    writeColumnWidths(this.table, this.colgroup, widths, this.cellMinWidth);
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
