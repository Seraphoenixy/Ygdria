// @vitest-environment happy-dom
import { describe, expect, it } from "vitest";
import { Schema, Node as PmNode } from "@tiptap/pm/model";
import { tableNodes } from "@tiptap/pm/tables";
import {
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
  it("keeps preferred widths when they fit", () => {
    const cells: CellMeasure[] = [
      { column: 0, colspan: 1, width: 200 },
      { column: 1, colspan: 1, width: 300 },
    ];
    expect(computeColumnWidths(2, cells, 700, uncapped)).toEqual([220, 320]);
  });

  it("keeps a short table narrow instead of stretching it to the container", () => {
    const cells: CellMeasure[] = [
      { column: 0, colspan: 1, width: 40 },
      { column: 1, colspan: 1, width: 40 },
    ];
    expect(computeColumnWidths(2, cells, 900, uncapped)).toEqual([60, 60]);
  });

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

  it("shares overflow by remaining deficit instead of equally", () => {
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

  it("lets a single-column table use the whole container", () => {
    const widths = computeColumnWidths(1, [{ column: 0, colspan: 1, width: 4000 }], 800, {
      minColumnWidth: 60,
      maxColumnWidth: 500,
      maxColumnRatio: 0.5,
      cellPadding: 20,
    });
    expect(widths[0]).toBe(800);
  });

  it("returns minimum widths when the container cannot hold them", () => {
    const cells: CellMeasure[] = Array.from({ length: 12 }, (_, column) => ({
      column,
      colspan: 1,
      width: 300,
    }));
    const widths = computeColumnWidths(12, cells, 500, uncapped);
    expect(widths).toEqual(new Array(12).fill(60));
  });

  it("fills the container for a table without text", () => {
    expect(computeColumnWidths(3, [], 600, uncapped)).toEqual([200, 200, 200]);
  });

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

  it("falls back to the content widths when no width is available", () => {
    expect(computeColumnWidths(2, [{ column: 0, colspan: 1, width: 100 }], 0, uncapped)).toEqual([
      120, 60,
    ]);
  });
});

describe("sampleRowIndices", () => {
  it("returns every row for a small table", () => {
    expect(sampleRowIndices(3)).toEqual([0, 1, 2]);
  });

  it("bounds the sample for a large table and keeps the tail", () => {
    const indices = sampleRowIndices(10_000);
    expect(indices.length).toBeLessThanOrEqual(56);
    expect(indices[0]).toBe(0);
    expect(indices.at(-1)).toBe(9999);
  });
});

describe("estimateTextWidth", () => {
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

describe("measureTableCells", () => {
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
});

describe("firstRowColumnWidths and fillColumnWidths", () => {
  it("reports zero for columns without a stored width", () => {
    expect(firstRowColumnWidths(tableNode())).toEqual([0, 0]);
  });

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

  it("returns the same node when nothing is missing", () => {
    const table = tableNode();
    expect(fillColumnWidths(table, [150, 220], [150, 220])).toBe(table);
  });
});

describe("TABLE_AUTO_WIDTH_DEFAULTS", () => {
  it("keeps readable bounds", () => {
    expect(TABLE_AUTO_WIDTH_DEFAULTS.minColumnWidth).toBeGreaterThan(25);
    expect(TABLE_AUTO_WIDTH_DEFAULTS.maxColumnRatio).toBeLessThan(1);
  });
});
