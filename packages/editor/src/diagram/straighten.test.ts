import type { LayoutData } from "mermaid";
import { expect, it } from "vitest";
import { straighten } from "./straighten.js";

type Node = LayoutData["nodes"][number];
type Edge = LayoutData["edges"][number];
const node = (
  id: string,
  x: number,
  y: number,
  shape: "squareRect" | "diamond" = "squareRect",
): Node => ({ id, x, y, shape, width: 80, height: 40, isGroup: false });
const edge = (start: string, end: string, points: number[][]): Edge => ({
  id: start + end,
  curve: "rounded",
  start,
  end,
  points: points.map(([x, y]) => ({ x, y })),
});
function graph(nodes: Node[], edges: Edge[]): LayoutData {
  return {
    direction: "TB",
    nodes,
    edges,
    config: { flowchart: { subGraphTitleMargin: { top: 10, bottom: 10 } } },
  };
}

// REQ-048
it("keeps the login success arrow pointing up into Ready beside the failure loop", () => {
  const x = 146.66666666666669;
  const success = edge("Login", "Ready", [
    [x, 963],
    [146.66666666666663, 826],
  ]);
  Object.assign(success, { label: "成功", x, y: 884.5, width: 36, height: 28 });
  const loop = edge("Login", "Login", [
    [144, 975],
    [124, 975],
    [124, 991],
    [144, 991],
  ]);
  const before = structuredClone(loop);
  straighten(graph([node("Login", 184, 983), node("Ready", x, 806)], [loop, success]));
  expect(success.points).toEqual([
    { x, y: 963 },
    { x, y: 826 },
  ]);
  expect(success).toMatchObject({ x, y: 884.5, label: "成功" });
  expect(loop).toEqual(before);
});

// REQ-048、REQ-061
it("drops duplicate ports on either end without removing the real elbow", () => {
  const link = edge("a", "b", [
    [40, 0],
    [40, 1e-12],
    [200, -1e-12],
    [200, 180],
    [200 + 1e-12, 180],
  ]);
  straighten(graph([node("a", 0, 0), node("b", 200, 200)], [link]), false);
  expect(link.points).toEqual([
    { x: 40, y: 0 },
    { x: 200, y: 0 },
    { x: 200, y: 180 },
  ]);
});

// REQ-048、REQ-061
it("connects offset nodes vertically without moving nodes or reusing a busy port", () => {
  const branch = edge("a", "b", [
    [0, 20],
    [0, 80],
    [24, 80],
    [24, 180],
  ]);
  const trunk = edge("a", "c", [
    [12, 20],
    [12, 60],
    [150, 60],
    [150, 180],
  ]);
  const data = graph([node("a", 0, 0), node("b", 24, 200), node("c", 150, 200)], [branch, trunk]);
  const nodes = structuredClone(data.nodes);
  straighten(data);
  expect(data.nodes).toEqual(nodes);
  expect(branch.points).toEqual([
    { x: -4, y: 20 },
    { x: -4, y: 180 },
  ]);
  expect(branch.curve).toBe("rounded");
});

// REQ-048、REQ-061
it.each([
  [1, 1],
  [-1, 1],
  [1, -1],
  [-1, -1],
])(
  "uses a rounded elbow between offset shapes and keeps its label on the line (%i,%i)",
  (sx, sy) => {
    const link = edge("a", "b", [
      [0, 20 * sy],
      [0, 100 * sy],
      [200 * sx, 100 * sy],
      [200 * sx, 180 * sy],
    ]);
    Object.assign(link, { label: "content", width: 80, height: 28, x: 0, y: 0 });
    straighten(graph([node("a", 0, 0, "diamond"), node("b", 200 * sx, 200 * sy)], [link]));
    expect(link.points).toEqual([
      { x: 40 * sx, y: 0 },
      { x: 200 * sx, y: 0 },
      { x: 200 * sx, y: 180 * sy },
    ]);
    expect(link.curve).toBe("rounded");
    expect(link.x).toBe(120 * sx);
    expect(link.y! + 10).toBe(0);
  },
);

// REQ-048、REQ-061
it("projects both diamond ports onto the original lane even without simplification", () => {
  const link = edge("a", "b", [
    [8, 16],
    [10, 20],
    [10, 180],
    [8, 184],
  ]);
  straighten(graph([node("a", 0, 0, "diamond"), node("b", 0, 200, "diamond")], [link]), false);
  expect(link.points?.map((p) => p.x)).toEqual([10, 10, 10, 10]);
  expect(link.points![0].y).toBe(15);
  expect(link.points!.at(-1)!.y).toBe(185);
});

// REQ-048、REQ-061
it("keeps horizontal diamond entry and exit on the actual outline", () => {
  const link = edge("a", "b", [
    [32, 4],
    [40, 5],
    [160, 5],
    [168, 4],
  ]);
  straighten(graph([node("a", 0, 0, "diamond"), node("b", 200, 0, "diamond")], [link]));
  expect(link.points?.map((p) => p.y)).toEqual([5, 5, 5, 5]);
  expect(link.points![0].x).toBe(30);
  expect(link.points!.at(-1)!.x).toBe(170);
});

// REQ-048、REQ-061
it("uses orthogonal rounded fallback segments even when the graph exceeds the search budget", () => {
  const link = edge("a", "b", [
    [0, 20],
    [20, 60],
    [180, 160],
    [200, 180],
  ]);
  link.curve = "linear";
  const data = graph([node("a", 0, 0), node("b", 200, 200)], [link]);
  for (let i = 0; i < 63; i++) data.nodes.push(node(String(i), 500, i * 100));
  straighten(data);
  const points = link.points!;
  expect(points[0]).toEqual({ x: 0, y: 20 });
  expect(points.at(-1)).toEqual({ x: 200, y: 180 });
  expect(points.slice(1).every((p, i) => p.x === points[i].x || p.y === points[i].y)).toBe(true);
  expect(link.curve).toBe("rounded");
});

// REQ-048、REQ-061
it("keeps a relay clear of the middle node and uses its existing side lane", () => {
  const link = edge("a", "b", [
    [0, 20],
    [0, 40],
    [150, 40],
    [150, 260],
    [0, 260],
    [0, 280],
  ]);
  straighten(graph([node("a", 0, 0), node("b", 0, 300), node("obstacle", 0, 150)], [link]));
  expect(link.points).toEqual([
    { x: 40, y: 0 },
    { x: 150, y: 0 },
    { x: 150, y: 300 },
    { x: 40, y: 300 },
  ]);
});

// REQ-048、REQ-061
it("routes around a crossing when every direct path would cut the other edge", () => {
  const branch = edge("a", "b", [
    [0, 20],
    [0, 100],
    [200, 100],
    [200, 180],
  ]);
  const barrier = edge("c", "d", [
    [100, -40],
    [100, 240],
  ]);
  const data = graph(
    [node("a", 0, 0), node("b", 200, 200), node("c", 100, -60), node("d", 100, 260)],
    [branch, barrier],
  );
  const before = structuredClone(barrier);
  straighten(data);
  expect(barrier).toEqual(before);
  const points = branch.points!;
  // 第二轮可直接接入下方通道，整条线保持在障碍的两侧和下方。
  expect(points).toHaveLength(4);
  expect(points[1].x).toBe(0);
  expect(points[1].y).toBe(points[2].y);
  expect(points[2].y).toBeGreaterThan(280);
  expect(points.at(-1)).toEqual({ x: 200, y: 220 });
});

// REQ-048、REQ-061
it("leaves the original path intact when a label blocks the shortcut", () => {
  const link = edge("a", "b", [
    [-40, 0],
    [-96, 0],
    [-96, 200],
    [-40, 200],
  ]);
  const other = edge("c", "d", [
    [120, 20],
    [120, 180],
  ]);
  Object.assign(other, { label: "reserved", width: 320, height: 28, x: 120, y: 90 });
  const data = graph(
    [node("a", 0, 0), node("b", 0, 200), node("c", 120, 0), node("d", 120, 200)],
    [link, other],
  );
  const original = structuredClone(data);
  straighten(data);
  expect(data).toEqual(original);
  other.width = 90;
  straighten(data);
  expect(link.points).toEqual([
    { x: 0, y: 20 },
    { x: 0, y: 180 },
  ]);
});

// REQ-048、REQ-061
it("skips groups, oversized diagrams, unmeasured paths and self loops", () => {
  for (const kind of ["group", "size", "missing", "loop"]) {
    const link = edge("a", "b", [
      [0, 20],
      [0, 80],
      [24, 80],
      [24, 180],
    ]);
    const data = graph([node("a", 0, 0), node("b", 24, 200)], [link]);
    if (kind === "group") data.nodes[0].isGroup = true;
    if (kind === "size")
      for (let i = 0; i < 63; i++) data.nodes.push(node(String(i), 500, i * 100));
    if (kind === "missing") data.edges.push({ id: "other", start: "b", end: "a" });
    if (kind === "loop") link.end = "a";
    const original = structuredClone(data);
    straighten(data);
    expect(data).toEqual(original);
  }
});
