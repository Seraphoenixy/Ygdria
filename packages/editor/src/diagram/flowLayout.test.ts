// @vitest-environment jsdom
import type { LayoutData } from "mermaid";
import { expect, it, vi } from "vitest";
import { compactLayers, layoutForest, markCrossings, refineLayout } from "./flowLayout.js";

const node = (id: string, x = 0, y = 0) => ({
  id,
  shape: "squareRect" as const,
  isGroup: false as const,
  width: 80,
  height: 40,
  x,
  y,
});
const link = (start: string, end: string) => ({ id: start + end, start, end });

// REQ-048
it.each(["TB", "BT", "LR", "RL"])(
  "centers unequal subtrees and preserves sibling order in %s",
  (direction) => {
    const [a, b, c, d, e, f, g] = ["A", "B", "C", "D", "E", "F", "G"].map((id) => node(id));
    a.width = 380;
    const graph: LayoutData = {
      direction,
      config: {},
      nodes: [a, b, c, d, e, f, g],
      edges: [link("A", "B"), link("A", "C"), link("B", "D"), link("B", "E"), link("F", "G")],
    };
    expect(layoutForest(graph)).toBe(true);
    const horizontal = direction === "LR" || direction === "RL";
    const along = horizontal ? "x" : "y",
      across = horizontal ? "y" : "x";
    const sign = direction === "BT" || direction === "RL" ? -1 : 1;
    expect(b[along]).toBe(c[along]);
    expect((d[along] - b[along]) * sign).toBeGreaterThan(0);
    expect(b[across]).toBe((d[across] + e[across]) / 2);
    expect(a[across]).toBe((d[across] + c[across]) / 2);
    expect(f[across]).toBe(g[across]);
    expect(f[across]).toBeGreaterThan(c[across]);
    for (const edge of graph.edges) expect(edge.points?.length).toBeLessThanOrEqual(4);
  },
);

// REQ-048、REQ-061
it("leaves shared targets, labels and cycles to the general layout", () => {
  for (const edges of [
    [link("A", "C"), link("B", "C")],
    [{ ...link("A", "B"), label: "label" }],
    [link("A", "B"), link("B", "A")],
  ]) {
    const graph: LayoutData = {
      direction: "TB",
      config: {},
      nodes: [node("A"), node("B"), node("C")],
      edges,
    };
    const original = structuredClone(graph);
    expect(layoutForest(graph)).toBe(false);
    expect(graph).toEqual(original);
  }
});

// REQ-048、REQ-061
it("compacts blank bands without moving ports relative to nodes or shrinking label space", () => {
  const a = node("A", 60, 40),
    b = node("B", 60, 360);
  const edge = {
    ...link("A", "B"),
    label: "text",
    width: 90,
    height: 30,
    x: 60,
    y: 190,
    points: [
      { x: 60, y: 60 },
      { x: 60, y: 340 },
    ],
  };
  const graph: LayoutData = {
    direction: "TB",
    nodes: [a, b],
    config: { flowchart: { subGraphTitleMargin: { top: 10, bottom: 10 } } },
    edges: [edge],
  };
  compactLayers(graph);
  expect(b.y).toBeLessThan(360);
  expect(edge.points[0].y).toBe(a.y + 20);
  expect(edge.points[1].y).toBe(b.y - 20);
  expect(edge.y + 10).toBe((a.y + b.y) / 2);
  expect(edge.points[1].y - edge.points[0].y).toBeGreaterThan(edge.height + 40);
  const result = structuredClone(graph);
  compactLayers(graph);
  expect(graph).toEqual(result);
});

function crossed(): LayoutData {
  return {
    direction: "TB",
    config: {},
    nodes: [node("A", 0, 50), node("B", 120, 50), node("C", 60, 0), node("D", 60, 100)],
    edges: [
      {
        ...link("A", "B"),
        points: [
          { x: 40, y: 50 },
          { x: 80, y: 50 },
        ],
      },
      {
        ...link("C", "D"),
        points: [
          { x: 60, y: 20 },
          { x: 60, y: 80 },
        ],
      },
    ],
  };
}

// REQ-048、REQ-061
it("compares one alternate route and keeps original node and edge identities", async () => {
  const graph = crossed();
  const target = graph.nodes[2],
    edge = graph.edges[1];
  const run = vi.fn(async (other: LayoutData) => {
    expect(other.config.elk?.mergeEdges).toBe(false);
    other.nodes[2].x = other.nodes[3].x = 240;
    other.edges[0].points = graph.edges[0].points;
    other.edges[1].points = [
      { x: 240, y: 20 },
      { x: 240, y: 80 },
    ];
  });
  await refineLayout(graph, run);
  expect(graph.nodes[2]).toBe(target);
  expect(graph.edges[1]).toBe(edge);
  expect(target.x).toBe(240);
  expect(edge.points![0].x).toBe(240);
  await refineLayout(graph, run);
  expect(run).toHaveBeenCalledOnce();
});

// REQ-048、REQ-061
it("restores measured positions if a second pass fails or creates excessive detours", async () => {
  for (const fail of [true, false]) {
    const graph = crossed();
    const before = structuredClone(graph);
    await refineLayout(graph, async (other) => {
      other.nodes[2].x = 500;
      if (fail) throw new Error("layout");
      for (const [i, edge] of other.edges.entries())
        edge.points = [
          { x: i, y: 0 },
          { x: i, y: 1000 },
        ];
    });
    expect(graph).toEqual(before);
  }
});

// REQ-048、REQ-061
it("marks a crossing without modifying paths or breaking a branch junction", () => {
  const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  svg.innerHTML = '<path d="M0 40H100"/><path d="M50 0V90"/><path d="M70 40V90"/>';
  const [h, v, branch] = Array.from(svg.querySelectorAll("path"));
  markCrossings(
    new Map([
      [
        h,
        [
          { x: 0, y: 40 },
          { x: 100, y: 40 },
        ],
      ],
      [
        v,
        [
          { x: 50, y: 0 },
          { x: 50, y: 90 },
        ],
      ],
      [
        branch,
        [
          { x: 70, y: 40 },
          { x: 70, y: 90 },
        ],
      ],
    ]),
    "white",
  );
  expect(svg.querySelectorAll("circle")).toHaveLength(1);
  expect(v.previousElementSibling?.getAttribute("cx")).toBe("50");
  expect(v.getAttribute("d")).toBe("M50 0V90");
});
