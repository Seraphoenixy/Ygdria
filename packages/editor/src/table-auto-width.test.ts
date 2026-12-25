// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";
import { Schema, Node as PmNode } from "@tiptap/pm/model";
import { tableNodes, TableMap } from "@tiptap/pm/tables";
import { tableHeaderRows } from "./table-reading.js";
import { hasRowSpans } from "./table-spans.js";
import { observeDocumentTables } from "./document-tables.js";
import {
  AutoWidthTableView,
  computeColumnWidths,
  estimateTextWidth,
  fillColumnWidths,
  firstRowColumnWidths,
  measureTableCells,
  sampleRowIndices,
  TABLE_AUTO_WIDTH_DEFAULTS,
  type CellMeasure,
} from "./table-auto-width.js";

/** Options without a single-column cap, for the distribution tests. */
const uncapped = {
  minColumnWidth: 60,
  maxColumnWidth: 100_000,
  maxColumnRatio: 1,
  cellPadding: 20,
};

const total = (widths: number[]) => widths.reduce((sum, width) => sum + width, 0);

describe("computeColumnWidths", () => {
  // REQ-020
  it("reserves the last fractional pixel of a short column when other columns wrap", () => {
    const cells = [600, 61.37, 600].map((width, column) => ({ column, colspan: 1, width }));
    const widths = computeColumnWidths(3, cells, 800);
    expect(widths[1]).toBe(85);
    expect(total(widths)).toBe(800);
  });

  // REQ-020
  it("keeps preferred widths when they fit", () => {
    const cells: CellMeasure[] = [
      { column: 0, colspan: 1, width: 200 },
      { column: 1, colspan: 1, width: 300 },
    ];
    expect(computeColumnWidths(2, cells, 700, uncapped)).toEqual([220, 320]);
  });

  // REQ-020
  it("keeps a short table narrow instead of stretching it to the container", () => {
    const cells: CellMeasure[] = [
      { column: 0, colspan: 1, width: 40 },
      { column: 1, colspan: 1, width: 40 },
    ];
    expect(computeColumnWidths(2, cells, 900, uncapped)).toEqual([60, 60]);
  });

  // REQ-020
  it("gives a short column its minimum and the rest to the long one", () => {
    const cells: CellMeasure[] = [
      { column: 0, colspan: 1, width: 40 },
      { column: 1, colspan: 1, width: 900 },
    ];
    const widths = computeColumnWidths(2, cells, 600, uncapped);
    expect(widths[0]).toBe(60);
    expect(widths[1]).toBe(540);
    expect(total(widths)).toBe(600);
  });

  // REQ-020
  it("gives more space to longer content when columns overflow", () => {
    const cells: CellMeasure[] = [
      { column: 0, colspan: 1, width: 100 },
      { column: 1, colspan: 1, width: 200 },
      { column: 2, colspan: 1, width: 400 },
    ];
    const widths = computeColumnWidths(3, cells, 600, uncapped);
    expect(total(widths)).toBe(600);
    expect(widths[2]).toBeGreaterThan(widths[1]);
    expect(widths[1]).toBeGreaterThan(widths[0]);
    expect(widths.every((width) => width >= 60)).toBe(true);
  });

  // REQ-020
  it("shares space across populated columns when long labels precede empty cells", () => {
    const row = (...widths: number[]): CellMeasure[] =>
      widths.map((width, column) => ({ column, colspan: 1, width }));
    const cells = [
      { column: 0, colspan: 5, width: 250 },
      ...row(86, 57, 177, 326, 74),
      { column: 0, colspan: 5, width: 108 },
      ...Array.from({ length: 15 }, () => [
        ...row(700, 61, 650, 0, 0),
        ...row(0, 0, 600, 0, 0),
      ]).flat(),
    ];

    let previous = [0, 0, 0];
    for (const available of [600, 700, 800, 1200]) {
      const widths = computeColumnWidths(5, cells, available);
      expect(total(widths)).toBe(available);
      expect(widths[1]).toBe(84);
      expect(widths[0]).toBeGreaterThan(previous[0]);
      expect(widths[2]).toBeGreaterThan(previous[2]);
      expect(widths[2]).toBeGreaterThan(widths[0]);
      expect(widths[0]).toBeGreaterThan(widths[3]);
      expect(widths[3]).toBeGreaterThanOrEqual(TABLE_AUTO_WIDTH_DEFAULTS.minColumnWidth);
      previous = widths;
    }
    expect(computeColumnWidths(5, cells, 2000)).toEqual([723, 84, 673, 349, 97]);
  });

  // REQ-020
  it("redistributes width when empty cells are filled without changing the widest cell", () => {
    const cells = Array.from({ length: 10 }, (_, index) => [
      { column: 0, colspan: 1, width: 500 },
      { column: 1, colspan: 1, width: index === 0 ? 500 : 0 },
    ]).flat();
    const sparse = computeColumnWidths(2, cells, 500, uncapped);
    expect(sparse[0]).toBeGreaterThan(sparse[1]);
    const filled = cells.map((cell) => ({ ...cell, width: 500 }));
    expect(computeColumnWidths(2, filled, 500, uncapped)).toEqual([250, 250]);
  });

  // REQ-137、REQ-150
  it("shares the width of overflowing merged content across its columns", () => {
    const cells = [{ column: 0, colspan: 2, width: 1000 }];
    expect(computeColumnWidths(2, cells, 500, uncapped)).toEqual([250, 250]);
  });

  // REQ-020
  it("widens a merged cell's columns when the merged content does not fit", () => {
    const cells: CellMeasure[] = [
      { column: 0, colspan: 2, width: 400 },
      { column: 0, colspan: 1, width: 40 },
      { column: 1, colspan: 1, width: 40 },
    ];
    const widths = computeColumnWidths(2, cells, 2000, uncapped);
    expect(total(widths)).toBeGreaterThanOrEqual(420);
    expect(widths[0]).toBeCloseTo(widths[1], 0);
  });

  // REQ-020
  it("caps a single column at the ratio of the container", () => {
    const cells: CellMeasure[] = [
      { column: 0, colspan: 1, width: 4000 },
      { column: 1, colspan: 1, width: 80 },
    ];
    const widths = computeColumnWidths(2, cells, 800, {
      minColumnWidth: 60,
      maxColumnWidth: 500,
      maxColumnRatio: 0.5,
      cellPadding: 20,
    });
    expect(widths[0]).toBe(400);
    expect(widths[1]).toBe(100);
  });

  // REQ-020
  it("lets a single-column table use the whole container", () => {
    const widths = computeColumnWidths(1, [{ column: 0, colspan: 1, width: 4000 }], 800, {
      minColumnWidth: 60,
      maxColumnWidth: 500,
      maxColumnRatio: 0.5,
      cellPadding: 20,
    });
    expect(widths[0]).toBe(800);
  });

  // REQ-020
  it("returns minimum widths when the container cannot hold them", () => {
    const cells: CellMeasure[] = Array.from({ length: 12 }, (_, column) => ({
      column,
      colspan: 1,
      width: 300,
    }));
    const widths = computeColumnWidths(12, cells, 500, uncapped);
    expect(widths).toEqual(new Array(12).fill(60));
  });

  // REQ-020
  it("fills the container for a table without text", () => {
    expect(computeColumnWidths(3, [], 600, uncapped)).toEqual([200, 200, 200]);
  });

  // REQ-020
  it("returns whole pixels that add up exactly", () => {
    const cells: CellMeasure[] = [
      { column: 0, colspan: 1, width: 71 },
      { column: 1, colspan: 1, width: 133 },
      { column: 2, colspan: 1, width: 201 },
    ];
    const widths = computeColumnWidths(3, cells, 400, uncapped);
    expect(widths.every((width) => Number.isInteger(width))).toBe(true);
    expect(total(widths)).toBe(400);
  });

  // REQ-020
  it("is idempotent", () => {
    const cells: CellMeasure[] = [
      { column: 0, colspan: 1, width: 120 },
      { column: 1, colspan: 1, width: 640 },
    ];
    const first = computeColumnWidths(2, cells, 500, uncapped);
    const second = computeColumnWidths(
      2,
      cells.map((cell, index) => ({ ...cell, width: first[index] - uncapped.cellPadding })),
      500,
      uncapped,
    );
    expect(second).toEqual(first);
  });

  // REQ-020
  it("falls back to the content widths when no width is available", () => {
    expect(computeColumnWidths(2, [{ column: 0, colspan: 1, width: 100 }], 0, uncapped)).toEqual([
      120, 60,
    ]);
  });

  // REQ-020
  it("does not cap a column below its content while the table still fits", () => {
    const cells: CellMeasure[] = [
      { column: 0, colspan: 1, width: 600 },
      { column: 1, colspan: 1, width: 80 },
    ];
    const widths = computeColumnWidths(2, cells, 900, {
      minColumnWidth: 60,
      maxColumnWidth: 5000,
      maxColumnRatio: 0.5,
      cellPadding: 20,
    });
    // The preferred widths (620 + 100) fit in 900, so the 450px ratio cap
    // must not squeeze the wide column and leave the table short.
    expect(widths).toEqual([620, 100]);
  });

  // REQ-020
  it("applies the cap once the preferred widths overflow", () => {
    const cells: CellMeasure[] = [
      { column: 0, colspan: 1, width: 600 },
      { column: 1, colspan: 1, width: 600 },
    ];
    const widths = computeColumnWidths(2, cells, 900, {
      minColumnWidth: 60,
      maxColumnWidth: 5000,
      maxColumnRatio: 0.5,
      cellPadding: 20,
    });
    expect(widths[0]).toBe(450);
    expect(widths[1]).toBe(450);
    expect(total(widths)).toBe(900);
  });

  // REQ-020
  it("rounds a column up rather than a fraction below its content", () => {
    const cells: CellMeasure[] = [
      { column: 0, colspan: 1, width: 100.4 },
      { column: 1, colspan: 1, width: 100.4 },
    ];
    const widths = computeColumnWidths(2, cells, 400, { ...uncapped, cellPadding: 0 });
    expect(widths).toEqual([101, 101]);
    expect(widths.every((width) => width >= 100.4)).toBe(true);
  });

  // REQ-020
  it("keeps the total inside the container when rounding up would overflow", () => {
    const cells: CellMeasure[] = [
      { column: 0, colspan: 1, width: 133.3 },
      { column: 1, colspan: 1, width: 133.3 },
      { column: 2, colspan: 1, width: 133.3 },
    ];
    const widths = computeColumnWidths(3, cells, 400, { ...uncapped, cellPadding: 0 });
    expect(widths.every((width) => Number.isInteger(width))).toBe(true);
    expect(total(widths)).toBe(400);
  });

  // REQ-020
  it("uses each cell's own padding instead of the shared default", () => {
    const cells: CellMeasure[] = [
      { column: 0, colspan: 1, width: 100, padding: 40 },
      { column: 1, colspan: 1, width: 100, padding: 12 },
    ];
    expect(computeColumnWidths(2, cells, 900, uncapped)).toEqual([140, 112]);
  });

  // REQ-020
  it("gives narrow columns their full width before widening a wide one", () => {
    const cells: CellMeasure[] = [
      { column: 0, colspan: 1, width: 900 },
      { column: 1, colspan: 1, width: 40 },
      { column: 2, colspan: 1, width: 50 },
    ];
    const widths = computeColumnWidths(3, cells, 400, uncapped);
    // The two narrow columns render on one line; only the wide one wraps.
    expect(widths[1]).toBe(60);
    expect(widths[2]).toBe(70);
    expect(widths[0]).toBe(270);
    expect(total(widths)).toBe(400);
  });

  // REQ-020
  it("does not starve a single-row narrow column when wide columns have many rows", () => {
    const cells: CellMeasure[] = [
      { column: 1, colspan: 1, width: 90.2 },
      ...Array.from({ length: 12 }, () => [
        { column: 0, colspan: 1, width: 420 },
        { column: 2, colspan: 1, width: 420 },
      ]).flat(),
    ];
    const widths = computeColumnWidths(3, cells, 720);
    expect(widths[1]).toBe(114);
    expect(total(widths)).toBe(720);
  });
});

describe("sampleRowIndices", () => {
  // REQ-020
  it("returns every row for a small table", () => {
    expect(sampleRowIndices(3)).toEqual([0, 1, 2]);
  });

  // REQ-020
  it("bounds the sample for a large table and keeps the tail", () => {
    const indices = sampleRowIndices(10_000);
    expect(indices.length).toBeLessThanOrEqual(56);
    expect(indices[0]).toBe(0);
    expect(indices.at(-1)).toBe(9999);
  });
});

describe("estimateTextWidth", () => {
  // REQ-020
  it("treats CJK glyphs as one em and Latin as less", () => {
    expect(estimateTextWidth("表格", 16)).toBe(32);
    expect(estimateTextWidth("ab", 16)).toBeLessThan(32);
    expect(estimateTextWidth("ab", 16, true)).toBeGreaterThan(estimateTextWidth("ab", 16));
  });
});

const tableSchema = new Schema({
  nodes: {
    doc: { content: "block+" },
    paragraph: { group: "block", content: "text*", toDOM: () => ["p", 0] },
    text: { group: "inline" },
    ...tableNodes({ tableGroup: "block", cellContent: "block+", cellAttributes: {} }),
  },
});

function tableNode(): PmNode {
  const cell = (type: "table_header" | "table_cell", text: string, attrs: object = {}) => ({
    type,
    attrs,
    content: [{ type: "paragraph", content: [{ type: "text", text }] }],
  });
  return PmNode.fromJSON(tableSchema, {
    type: "table",
    content: [
      { type: "table_row", content: [cell("table_header", "name"), cell("table_header", "value")] },
      { type: "table_row", content: [cell("table_cell", "a"), cell("table_cell", "b")] },
    ],
  });
}

describe("tableHeaderRows", () => {
  // REQ-020
  it("keeps consecutive header rows together and excludes the body", () => {
    const table = tableNode();
    const group = table.type.create(null, [table.child(0), table.child(0), table.child(1)]);
    expect(tableHeaderRows(group)).toEqual([0, 1]);
    expect(tableHeaderRows(table.type.create(null, [table.child(0)]))).toEqual([]);
  });

  // REQ-020
  it("does not move a header spanning into body rows", () => {
    const table = tableNode();
    const first = table.child(0).child(0);
    const header = table
      .child(0)
      .type.create(null, [
        first.type.create({ rowspan: 2 }, first.content),
        table.child(0).child(1),
      ]);
    const body = table.child(1).type.create(null, [table.child(1).child(1)]);
    expect(tableHeaderRows(table.type.create(null, [header, body]))).toEqual([]);
  });
});

// REQ-020、REQ-150
it.each([170, 480, 1600])("matches static and note table widths at %i pixels", (available) => {
  const view = new AutoWidthTableView(tableNode(), 25);
  const root = document.body.appendChild(document.createElement("article"));
  const title = "Column heading ".repeat(4);
  const value = "Long value ".repeat(8);
  const head = `<tr><th>${title}</th><th>B</th></tr>`;
  const body = `<tr><td>A</td><td>${value}</td></tr>`;
  view.contentDOM.innerHTML = head + body;
  root.innerHTML = `<div class="tableWrapper"><table><thead>${head}</thead><tbody>${body}</tbody></table></div>`;
  const wrapper = root.firstElementChild!;
  Object.defineProperty(wrapper, "clientWidth", { value: available });
  const widths = (element: Element) =>
    Array.from(element.querySelectorAll("col"), (col) => col.style.width);
  const stop = observeDocumentTables(root);
  try {
    root.append(view.dom);
    view.applyLayout(available);
    expect(widths(wrapper)).toHaveLength(2);
    expect(widths(wrapper)).toEqual(widths(view.dom));
    expect(wrapper.querySelector("table")!.style.width).toBe(view.table.style.width);
  } finally {
    stop?.();
    view.destroy();
    root.remove();
  }
});

// REQ-020
it("updates automatic widths without mapping all 10000 rows", () => {
  const small = tableNode();
  const table = small.type.create(
    null,
    Array.from({ length: 10_000 }, () => small.child(1)),
  );
  const edited = table.replace(4, 4, table.slice(3, 4));
  const view = new AutoWidthTableView(table, 25);
  const map = vi.spyOn(TableMap, "get");
  try {
    view.applyLayout(720);
    expect(view.update(edited)).toBe(true);
    view.applyLayout(720);
    expect(map).not.toHaveBeenCalled();
  } finally {
    map.mockRestore();
    view.destroy();
  }
});

describe("measureTableCells", () => {
  // REQ-020
  it("invalidates row span information when a merged row changes", () => {
    const original = tableNode();
    const row = original.firstChild!;
    const first = row.child(0);
    const merged = row.type.create(null, [
      first.type.create({ rowspan: 2 }, first.content), row.child(1),
    ]);
    const edited = original.type.create(null, [merged, original.child(1)]);
    expect(hasRowSpans(original)).toBe(false);
    expect(hasRowSpans(edited)).toBe(true);
    expect(hasRowSpans(original)).toBe(false);
  });

  // REQ-020
  it("reuses the measurements of unchanged cells", () => {
    const host = document.createElement("table");
    host.innerHTML = "<tbody><tr><th>a</th><th>b</th></tr><tr><td>c</td><td>d</td></tr></tbody>";
    const root = host.querySelector("tbody")!;
    const cache = new WeakMap();
    let reads = 0;
    const measure = () => ++reads;
    const table = tableNode();
    measureTableCells(root, table, measure, cache);
    measureTableCells(root, table, measure, cache);
    expect(reads).toBe(4);
    const changed = table.replace(4, 4, table.slice(4, 5));
    measureTableCells(root, changed, measure, cache);
    expect(reads).toBe(5);
  });

  // REQ-020
  it("measures each cell's text and tracks visual columns", () => {
    const host = document.createElement("table");
    host.innerHTML = `
      <tbody>
        <tr><th><p>name</p></th><th><p>value</p></th></tr>
        <tr><td><p>a</p></td><td><p>b</p></td></tr>
      </tbody>`;
    const measure = (text: string) => text.length * 10;
    const cells = measureTableCells(host.querySelector("tbody")!, tableNode(), measure);
    expect(cells).toEqual([
      { column: 0, colspan: 1, width: 40 },
      { column: 1, colspan: 1, width: 50 },
      { column: 0, colspan: 1, width: 10 },
      { column: 1, colspan: 1, width: 10 },
    ]);
  });

  // REQ-020
  it("keeps visual columns after a rowspan cell", () => {
    const node = PmNode.fromJSON(tableSchema, {
      type: "table",
      content: [
        {
          type: "table_row",
          content: [
            {
              type: "table_header",
              attrs: { rowspan: 2 },
              content: [{ type: "paragraph", content: [{ type: "text", text: "12" }] }],
            },
            {
              type: "table_header",
              content: [{ type: "paragraph", content: [{ type: "text", text: "description" }] }],
            },
            { type: "table_header", content: [{ type: "paragraph" }] },
            { type: "table_header", content: [{ type: "paragraph" }] },
          ],
        },
        {
          type: "table_row",
          content: [
            {
              type: "table_cell",
              content: [{ type: "paragraph", content: [{ type: "text", text: "ab" }] }],
            },
            {
              type: "table_cell",
              content: [{ type: "paragraph", content: [{ type: "text", text: "cd" }] }],
            },
            { type: "table_cell", content: [{ type: "paragraph" }] },
          ],
        },
      ],
    });
    const host = document.createElement("table");
    host.innerHTML = `
      <tbody>
        <tr><th rowspan="2"><p>12</p></th><th><p>description</p></th><th><p></p></th><th><p></p></th></tr>
        <tr><td><p>ab</p></td><td><p>cd</p></td><td><p></p></td></tr>
      </tbody>`;
    const cells = measureTableCells(host.querySelector("tbody")!, node, (text) => text.length * 10);
    expect(cells).toEqual([
      { column: 0, colspan: 1, width: 20 },
      { column: 1, colspan: 1, width: 110 },
      { column: 2, colspan: 1, width: 0 },
      { column: 3, colspan: 1, width: 0 },
      { column: 1, colspan: 1, width: 20 },
      { column: 2, colspan: 1, width: 20 },
      { column: 3, colspan: 1, width: 0 },
    ]);
  });

  // REQ-020
  it("keeps visual columns after a cell spanning columns and rows", () => {
    const node = PmNode.fromJSON(tableSchema, {
      type: "table",
      content: [
        {
          type: "table_row",
          content: [
            {
              type: "table_header",
              attrs: { colspan: 2, rowspan: 2 },
              content: [{ type: "paragraph", content: [{ type: "text", text: "wide" }] }],
            },
            {
              type: "table_header",
              content: [{ type: "paragraph", content: [{ type: "text", text: "x" }] }],
            },
          ],
        },
        {
          type: "table_row",
          content: [
            {
              type: "table_cell",
              content: [{ type: "paragraph", content: [{ type: "text", text: "y" }] }],
            },
          ],
        },
      ],
    });
    const host = document.createElement("table");
    host.innerHTML = `
      <tbody>
        <tr><th colspan="2" rowspan="2"><p>wide</p></th><th><p>x</p></th></tr>
        <tr><td><p>y</p></td></tr>
      </tbody>`;
    const cells = measureTableCells(host.querySelector("tbody")!, node, (text) => text.length * 10);
    expect(cells.map((cell) => [cell.column, cell.colspan, cell.width])).toEqual([
      [0, 2, 40],
      [2, 1, 10],
      [2, 1, 10],
    ]);
  });

  // REQ-020
  it("advances the column by colspan and starts a new line per paragraph", () => {
    const node = PmNode.fromJSON(tableSchema, {
      type: "table",
      content: [
        {
          type: "table_row",
          content: [
            {
              type: "table_header",
              attrs: { colspan: 2 },
              content: [
                { type: "paragraph", content: [{ type: "text", text: "wide" }] },
                { type: "paragraph", content: [{ type: "text", text: "ab" }] },
              ],
            },
          ],
        },
      ],
    });
    const host = document.createElement("table");
    host.innerHTML = `<tbody><tr><th><p>wide</p><p>ab</p></th></tr></tbody>`;
    const cells = measureTableCells(host.querySelector("tbody")!, node, (text) => text.length * 10);
    expect(cells).toEqual([{ column: 0, colspan: 2, width: 40 }]);
  });

  // REQ-020
  it("breaks lines at block boundaries and hard breaks", () => {
    const host = document.createElement("table");
    host.innerHTML = `<tbody><tr><td><p>one</p><p>three</p><br><span>two</span></td></tr></tbody>`;
    const cells = measureTableCells(
      host.querySelector("tbody")!,
      tableNode(),
      (text) => text.length,
    );
    expect(cells[0].width).toBe(5);
  });

  // REQ-020
  it("breaks a code block into lines instead of summing them", () => {
    const host = attachedTable(
      `<tbody><tr><td><pre style="padding: 0; border: 0"><code>a\nbb\nccc</code></pre></td></tr></tbody>`,
    );
    try {
      const cells = measureTableCells(
        host.querySelector("tbody")!,
        tableNode(),
        (text) => text.length,
      );
      expect(cells[0].width).toBe(3);
    } finally {
      host.remove();
    }
  });

  // REQ-020
  it("adds the horizontal box of the cell itself", () => {
    const host = attachedTable(
      `<tbody><tr><td style="padding-left: 11px; padding-right: 11px; border-left: 1px solid red; border-right: 1px solid red"><p>name</p></td></tr></tbody>`,
    );
    try {
      const cells = measureTableCells(
        host.querySelector("tbody")!,
        tableNode(),
        (text) => text.length,
      );
      expect(cells[0].padding).toBe(24);
    } finally {
      host.remove();
    }
  });

  // REQ-020
  it("counts inline code padding once per element", () => {
    const host = attachedTable(
      `<tbody><tr><td><p>x <code style="padding-left: 2px; padding-right: 2px">ab</code></p></td></tr></tbody>`,
    );
    try {
      const cells = measureTableCells(
        host.querySelector("tbody")!,
        tableNode(),
        (text) => text.length,
      );
      // "x " + "ab" + 2px of inline padding on each side.
      expect(cells[0].width).toBe(8);
    } finally {
      host.remove();
    }
  });

  // REQ-020
  it("includes inline margins, letter spacing, and task item checkboxes", () => {
    const host = attachedTable(
      `<tbody>
        <tr>
          <td><p style="letter-spacing: 2px">abcd</p></td>
          <td><ul data-type="taskList" style="padding-left: 0"><li data-type="taskItem"><label><input type="checkbox" style="width: 16px; margin-right: 4px" /></label><div><p>task</p></div></li></ul></td>
        </tr>
      </tbody>`,
    );
    try {
      const cells = measureTableCells(
        host.querySelector("tbody")!,
        tableNode(),
        (text) => text.length,
      );
      expect(cells[0].width).toBe(10);
      expect(cells[1].width).toBe(24);
    } finally {
      host.remove();
    }
  });
});

/** A table attached to the document, so computed styles resolve. */
function attachedTable(body: string): HTMLTableElement {
  const host = document.createElement("table");
  host.innerHTML = body;
  document.body.appendChild(host);
  return host;
}

describe("firstRowColumnWidths and fillColumnWidths", () => {
  // REQ-150
  it("reports zero for columns without a stored width", () => {
    expect(firstRowColumnWidths(tableNode())).toEqual([0, 0]);
  });

  // REQ-150
  it("expands a merged cell's widths across its colspan", () => {
    const node = PmNode.fromJSON(tableSchema, {
      type: "table",
      content: [
        {
          type: "table_row",
          content: [
            {
              type: "table_header",
              attrs: { colspan: 2, colwidth: [100, 140] },
              content: [{ type: "paragraph" }],
            },
          ],
        },
      ],
    });
    expect(firstRowColumnWidths(node)).toEqual([100, 140]);
  });

  // REQ-150
  it("stores computed widths only for columns without a stored width", () => {
    const table = PmNode.fromJSON(tableSchema, {
      type: "table",
      content: [
        {
          type: "table_row",
          content: [
            {
              type: "table_header",
              attrs: { colwidth: [150] },
              content: [{ type: "paragraph", content: [{ type: "text", text: "name" }] }],
            },
            {
              type: "table_header",
              content: [{ type: "paragraph", content: [{ type: "text", text: "value" }] }],
            },
          ],
        },
      ],
    });
    const filled = fillColumnWidths(table, [150, 220], [150, 0]);
    expect(firstRowColumnWidths(filled)).toEqual([150, 220]);
    expect(filled.textContent).toBe(table.textContent);
    expect(filled.nodeSize).toBe(table.nodeSize);
  });

  // REQ-020
  it("returns the same node when nothing is missing", () => {
    const table = tableNode();
    expect(fillColumnWidths(table, [150, 220], [150, 220])).toBe(table);
  });
});

describe("TABLE_AUTO_WIDTH_DEFAULTS", () => {
  // REQ-020
  it("keeps readable bounds", () => {
    expect(TABLE_AUTO_WIDTH_DEFAULTS.minColumnWidth).toBeGreaterThan(25);
    expect(TABLE_AUTO_WIDTH_DEFAULTS.maxColumnRatio).toBeLessThan(1);
  });
});
