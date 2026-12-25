import { Extension } from "@tiptap/core";
import { Fragment, type Node } from "@tiptap/pm/model";
import { Plugin, Selection } from "@tiptap/pm/state";
import { columnResizingPluginKey, TableMap } from "@tiptap/pm/tables";
import { TABLE_CELL_MIN_WIDTH } from "./table-layout.js";

export { TABLE_CELL_MIN_WIDTH };
const LARGE_TABLE_ROWS = 200;

export function resizeTableColumn(table: Node, map: TableMap, column: number, width: number): Node {
  const targets = new Map<number, number>();
  for (let row = 0; row < map.height; row++) {
    const position = map.map[row * map.width + column];
    if (position && !targets.has(position)) targets.set(position, column - map.colCount(position));
  }

  let changed = false;
  const rows: Node[] = [];
  table.forEach((row, rowOffset) => {
    let rowChanged = false;
    const cells: Node[] = [];
    row.forEach((cell, cellOffset) => {
      const index = targets.get(rowOffset + 1 + cellOffset);
      if (index === undefined || cell.attrs.colwidth?.[index] === width) {
        cells.push(cell);
        return;
      }
      const widths = cell.attrs.colwidth?.slice() ?? Array<number>(cell.attrs.colspan).fill(0);
      widths[index] = width;
      cells.push(cell.type.create({ ...cell.attrs, colwidth: widths }, cell.content, cell.marks));
      rowChanged = true;
    });
    rows.push(rowChanged ? row.copy(Fragment.fromArray(cells)) : row);
    changed ||= rowChanged;
  });
  return changed ? table.copy(Fragment.fromArray(rows)) : table;
}

export const LargeTableResize = Extension.create({
  name: "largeTableResize",
  // Handle large-table gestures before Tiptap's regular column resize handler.
  priority: 110,
  addProseMirrorPlugins() {
    let cancel: (() => void) | undefined;
    return [new Plugin({
      view: () => ({ destroy: () => cancel?.() }),
      props: {
        handleDOMEvents: {
          mousedown: (view, event) => {
            if (!view.editable || event.button !== 0 || cancel) return false;
            const resize = columnResizingPluginKey.getState(view.state);
            if (!resize || resize.activeHandle < 0 || resize.dragging) return false;
            const state = view.state;
            const $cell = state.doc.resolve(resize.activeHandle);
            const cell = $cell.nodeAfter;
            if (!cell || $cell.depth < 2) return false;
            const table = $cell.node(-1);
            if (table.childCount < LARGE_TABLE_ROWS) return false;
            const cellElement = view.nodeDOM($cell.pos) as HTMLElement | null;
            const wrapper = cellElement?.closest<HTMLElement>(".tableWrapper");
            const win = cellElement?.ownerDocument.defaultView;
            if (!cellElement || !wrapper || !win) return false;

            const map = TableMap.get(table);
            const column = map.colCount($cell.pos - $cell.start(-1)) + cell.attrs.colspan - 1;
            const cellRect = cellElement.getBoundingClientRect();
            const wrapperRect = wrapper.getBoundingClientRect();
            const widths: number[] = cell.attrs.colwidth ?? [];
            const known = widths.filter(Boolean);
            const startWidth = widths[cell.attrs.colspan - 1] ||
              (cellRect.width - known.reduce((sum, width) => sum + width, 0)) /
                (cell.attrs.colspan - known.length);
            const edge = cellRect.right - wrapperRect.left + wrapper.scrollLeft;
            const startX = event.clientX;
            const widthAt = (x: number) => Math.max(TABLE_CELL_MIN_WIDTH, Math.round(startWidth + x - startX));
            const guide = wrapper.ownerDocument.createElement("div");
            guide.className = "table-column-guide";
            guide.setAttribute("aria-hidden", "true");
            const moveGuide = (x: number) => {
              guide.style.transform = `translateX(${edge + widthAt(x) - startWidth}px)`;
            };
            moveGuide(startX);
            wrapper.append(guide);

            const move = (moveEvent: MouseEvent) => {
              if (moveEvent.buttons & 1) moveGuide(moveEvent.clientX);
              else cancel?.();
            };
            const finish = (upEvent: MouseEvent) => {
              if (upEvent.button !== 0) return;
              cancel?.();
              if (!view.editable || view.state.doc !== state.doc || upEvent.clientX === startX) return;
              const resized = resizeTableColumn(table, map, column, widthAt(upEvent.clientX));
              if (resized === table) return;
              const current = view.state;
              const tableStart = $cell.before(-1);
              const tr = current.tr.replaceWith(tableStart, tableStart + table.nodeSize, resized);
              tr.setSelection(Selection.fromJSON(tr.doc, current.selection.toJSON()));
              tr.setStoredMarks(current.storedMarks);
              tr.setMeta(columnResizingPluginKey, { setHandle: -1 });
              view.dispatch(tr);
            };
            const escape = (keyEvent: KeyboardEvent) => {
              if (keyEvent.key === "Escape") cancel?.();
            };
            const clear = () => {
              guide.remove();
              win.removeEventListener("mousemove", move);
              win.removeEventListener("mouseup", finish);
              win.removeEventListener("blur", clear);
              win.removeEventListener("keydown", escape);
              cancel = undefined;
            };
            cancel = clear;
            win.addEventListener("mousemove", move);
            win.addEventListener("mouseup", finish);
            win.addEventListener("blur", clear);
            win.addEventListener("keydown", escape);
            event.preventDefault();
            return true;
          },
        },
      },
    })];
  },
});
