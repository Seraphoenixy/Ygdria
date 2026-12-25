import type { LayoutData } from "mermaid";
import { expect, it, vi } from "vitest";
import { analyzeEdges, layoutForward, layoutWithReturns } from "./flowRoutes.js";

const node = (id: string, x: number, y: number) =>
  ({ id, x, y, width: 80, height: 48, isGroup: false, shape: "squareRect" }) as const;
const link = (start: string, end: string) => ({ id: start + end, start, end });
const main = [link("A", "B"), link("B", "C")];
const back = { ...link("C", "A"), label: "retry", width: 48, height: 24 };
const vertical = [node("A", 100, 20), node("B", 100, 120), node("C", 100, 220)];

function uploadFlow(direction: string): LayoutData {
  const edges = [
    link("start", "probe"),
    link("probe", "done"),
    link("probe", "copy"),
    link("probe", "receive"),
    link("copy", "receive"),
    link("copy", "check"),
    link("receive", "check"),
    link("check", "drop"),
    link("check", "move"),
    link("move", "tx"),
    link("tx", "undo"),
    link("tx", "done"),
    link("done", "save"),
    link("save", "used"),
    link("save", "idle"),
  ];
  const ids = new Set(edges.flatMap((e) => [e.start, e.end]));
  return {
    direction,
    config: { flowchart: { subGraphTitleMargin: { top: 10, bottom: 10 } } },
    nodes: [...ids].map((id) => ({
      ...node(id, 0, 0),
      shape: ["probe", "check", "tx", "save"].includes(id) ? "diamond" : "squareRect",
      width: id === "undo" ? 280 : 170,
    })),
    edges: edges.map((e) => ({
      ...e,
      label: e.id,
      width: e.id === "probedone" ? 150 : 68,
      height: 28,
    })),
  };
}

// REQ-048
it.each(["TB", "BT", "LR", "RL"])(
  "routes the upload decisions through separate side ports and a straight %s spine",
  (direction) => {
    const data = uploadFlow(direction);
    expect(layoutForward(data)).toBe(true);
    const horizontal = direction === "LR" || direction === "RL";
    const along = horizontal ? "x" : "y";
    const across = horizontal ? "y" : "x";
    const sign = direction === "BT" || direction === "RL" ? -1 : 1;
    const nodes = Object.fromEntries(data.nodes.map((n) => [n.id, n]));
    const routes = Object.fromEntries(data.edges.map((e) => [e.id, e.points!]));
    expect(data.edges.filter((e) => e.points?.length === 2)).toHaveLength(12);
    expect(nodes.probe[across]).toBe(nodes.used[across]);
    expect((nodes.used[along]! - nodes.probe[along]!) * sign).toBeGreaterThan(0);
    expect(nodes.check[along]).toBe(nodes.drop[along]);
    expect(nodes.tx[along]).toBe(nodes.undo[along]);
    const outer = routes.probedone[1][across];
    const inner = routes.copycheck[1][across];
    expect(outer * routes.probereceive[1][across]).toBeLessThan(0);
    expect(outer * inner).toBeGreaterThan(0);
    expect(Math.abs(outer) - Math.abs(inner)).toBeGreaterThan(horizontal ? 28 : 109);
    for (const e of data.edges) {
      const points = e.points!;
      expect(e.curve).toBe("rounded");
      expect(points.length).toBeLessThanOrEqual(4);
      const segments = points.slice(1).map((p, i) => [points[i], p]);
      expect(segments.every(([a, b]) => a.x === b.x || a.y === b.y)).toBe(true);
      expect(
        segments.some(([a, b]) =>
          a.x === b.x
            ? e.x === a.x && Math.abs(a.y - b.y) > e.height!
            : e.y! + 10 === a.y && Math.abs(a.x - b.x) > e.width!,
        ),
      ).toBe(true);
    }
  },
);

// REQ-048、REQ-061
it("retains a final join on axis even when a terminal branch is declared first", () => {
  const data = uploadFlow("TB");
  data.edges = data.edges.filter((e) => e.start !== "save" && e.start !== "done");
  data.nodes = data.nodes.filter((n) => !["save", "used", "idle"].includes(n.id));
  expect(layoutForward(data)).toBe(true);
  const join = data.nodes.find((n) => n.id === "done")!;
  const tip = data.edges.find((e) => e.id === "probedone")!.points!.at(-1)!;
  expect(tip.y).toBe(join.y);
  expect(tip.x).toBe(join.x! - join.width! / 2);
});

// REQ-048、REQ-061
it("leaves independent paths, cycles and blocked ports unchanged for ELK", () => {
  for (const edge of [link("drop", "done"), link("done", "probe"), link("copy", "tx")]) {
    const data = uploadFlow("TB");
    data.edges.push(edge);
    const original = structuredClone(data);
    expect(layoutForward(data)).toBe(false);
    expect(data).toEqual(original);
  }
});

// 配置读取、表单提交与写入校验形成两个共用设置页的环。
function settingsFlow(direction: string): LayoutData {
  const store = (id: string) => ({ ...node(id, 0, 0), shape: "cylinder" as const, height: 68 });
  const check = (id: string) => ({
    ...node(id, 0, 0),
    shape: "diamond" as const,
    width: 204,
    height: 112,
  });
  const edge = (start: string, end: string, width = 20) => ({
    ...link(start, end),
    label: start + end,
    width,
    height: 28,
  });
  return {
    direction,
    config: {},
    nodes: [
      store("prefs"),
      node("ui", 0, 0),
      node("form", 0, 0),
      store("db"),
      check("current"),
      node("ignore", 0, 0),
      check("valid"),
      node("error", 0, 0),
      node("revision", 0, 0),
      node("trash", 0, 0),
    ],
    edges: [
      edge("prefs", "ui", 164),
      edge("prefs", "form", 84),
      edge("db", "current", 36),
      edge("current", "form"),
      edge("current", "ignore"),
      edge("form", "prefs", 148),
      edge("form", "valid", 168),
      edge("valid", "error"),
      edge("valid", "db"),
      edge("db", "revision", 84),
      edge("db", "trash", 116),
    ],
  };
}

// REQ-048、REQ-061
it.each(["TB", "BT", "LR", "RL"])(
  "aligns the settings flow and separates the two %s loops",
  async (direction) => {
    const data = settingsFlow(direction);
    const layout = vi.fn();
    const { returns } = analyzeEdges(
      data.edges,
      data.nodes.map((n) => n.id),
    );
    const ids = data.edges.map((e) => e.id);
    expect(await layoutWithReturns(data, returns, layout)).toBe(true);
    expect(layout).not.toHaveBeenCalled();
    expect(data.edges.map((e) => e.id)).toEqual(ids);
    const horizontal = direction === "LR" || direction === "RL";
    const along = horizontal ? "x" : "y";
    const across = horizontal ? "y" : "x";
    const sign = direction === "BT" || direction === "RL" ? -1 : 1;
    const byId = Object.fromEntries(data.nodes.map((n) => [n.id, n]));
    const chain = ["prefs", "form", "valid", "db", "current", "ignore"].map((id) => byId[id]);
    expect(new Set(chain.map((n) => n[across])).size).toBe(1);
    for (let i = 1; i < chain.length; i++)
      expect(sign * (chain[i][along]! - chain[i - 1][along]!)).toBeGreaterThan(0);
    expect(byId.revision[across]).toBe(byId.trash[across]);
    expect(byId.revision[across]).toBe(byId.error[across]);
    const [a, b] = [...returns].map((e) => e.points![1][across] - byId.form[across]!);
    expect(a * b).toBeLessThan(0);
    const segments = data.edges.flatMap((edge) => {
      const points = edge.points!;
      expect(points.length).toBeLessThanOrEqual(4);
      const lines = points.slice(1).map((p, i) => [points[i], p]);
      expect(lines.every(([a, b]) => a.x === b.x || a.y === b.y)).toBe(true);
      expect(
        lines.some(([a, b]) =>
          a.x === b.x
            ? edge.x === a.x && Math.abs(a.y - b.y) >= edge.height!
            : edge.y === a.y && Math.abs(a.x - b.x) >= edge.width!,
        ),
      ).toBe(true);
      return lines;
    });
    for (const [a, b] of segments.filter(([a, b]) => a.x === b.x))
      for (const [c, d] of segments.filter(([c, d]) => c.y === d.y))
        expect((a.y - c.y) * (b.y - c.y) < 0 && (c.x - a.x) * (d.x - a.x) < 0).toBe(false);
  },
);

// REQ-048、REQ-061
it("retains general layout for a join or a return label longer than its lane", async () => {
  for (const join of [true, false]) {
    const data = settingsFlow("LR");
    if (join) data.edges.push(link("ui", "valid"));
    else data.edges.find((e) => e.id === "formprefs")!.width = 900;
    const layout = vi.fn(async () => {});
    const before = structuredClone(data);
    const { returns } = analyzeEdges(
      data.edges,
      data.nodes.map((n) => n.id),
    );
    await layoutWithReturns(data, returns, layout);
    expect(layout).toHaveBeenCalledOnce();
    expect(data).toEqual(before);
  }
});

async function route(data: LayoutData) {
  const { returns } = analyzeEdges(data.edges);
  return layoutWithReturns(data, returns, async ({ edges }) => {
    expect(edges.every((e) => !returns.has(e))).toBe(true);
  });
}

// REQ-048、REQ-061
it("uses the first declared node for a cycle and an external entry when present", () => {
  const order = ["A", "B", "C"];
  const cycle = [back, ...main];
  expect([...analyzeEdges(cycle, order).returns]).toEqual([back]);
  expect([...analyzeEdges([...cycle, link("S", "B")], order).returns]).toEqual([main[0]]);
  expect(analyzeEdges([...main, link("A", "C")]).returns.size).toBe(0);
});

// REQ-048、REQ-061
it.each(["TB", "BT", "LR", "RL"])(
  "routes %s returns between side midpoints with two bends",
  async (direction) => {
    const horizontal = direction === "LR" || direction === "RL";
    const sign = direction === "TB" || direction === "RL" ? -1 : 1;
    const nodes = vertical.map(({ id, x, y }) => {
      const u = direction === "BT" || direction === "RL" ? 240 - y : y;
      return horizontal ? node(id, u, x) : node(id, x, u);
    });
    const data: LayoutData = { direction, nodes, config: {}, edges: [...main, { ...back }] };
    expect(await route(data)).toBe(true);
    const edge = data.edges[2];
    const along = horizontal ? "x" : "y",
      across = horizontal ? "y" : "x";
    const points = edge.points!;
    const side = 100 + sign * (horizontal ? 24 : 40);
    const lane = points[1][across];
    expect((lane - side) * sign).toBeGreaterThan(0);
    expect(points.map((p) => p[along])).toEqual([
      nodes[2][along],
      nodes[2][along],
      nodes[0][along],
      nodes[0][along],
    ]);
    expect(points.map((p) => p[across])).toEqual([side, lane, lane, side]);
    expect(edge[along]).toBe(120);
    expect(edge[across]).toBe(lane);
  },
);

// REQ-048、REQ-061
it("keeps opposite labels on straight, separate lines with the upward arrow on the left", async () => {
  const data: LayoutData = {
    direction: "TB",
    config: {},
    nodes: vertical.slice(0, 2),
    edges: [
      { ...link("A", "B"), label: "send", width: 36, height: 24 },
      { ...link("B", "A"), label: "return", width: 48, height: 24 },
    ],
  };
  expect(await route(data)).toBe(true);
  const [down, up] = data.edges;
  expect(up.x! + 24).toBeLessThan(down.x! - 18);
  expect(up.points).toEqual([
    { x: up.x, y: 96 },
    { x: up.x, y: 44 },
  ]);
  expect(down.points).toEqual([
    { x: down.x, y: 44 },
    { x: down.x, y: 96 },
  ]);
  expect(down.label).toBe("send");
});

// REQ-048、REQ-061
it("avoids a branch on the left and leaves the original edges intact when both sides are blocked", async () => {
  const data: LayoutData = {
    direction: "TB",
    config: {},
    nodes: [...vertical, node("X", 0, 220)],
    edges: [...main, { ...back }],
  };
  expect(await route(data)).toBe(true);
  expect(data.edges[2].points![1].x).toBeGreaterThan(140);
  data.nodes.push(node("Y", 200, 220));
  const saved = structuredClone(data.edges);
  expect(await route(data)).toBe(false);
  expect(data.edges).toEqual(saved);
});

// REQ-048、REQ-061
it("separates two returns ending at the same node and keeps source edge order", async () => {
  const data: LayoutData = {
    direction: "TB",
    config: {},
    nodes: [...vertical, node("D", 100, 320)],
    edges: [...main, link("C", "D"), { ...back }, link("D", "A")],
  };
  expect(await route(data)).toBe(true);
  expect(data.edges.map((e) => e.id)).toEqual(["AB", "BC", "CD", "CA", "DA"]);
  const ports = data.edges
    .slice(3)
    .map((e) => e.points!.at(-1)!.x)
    .sort((a, b) => a - b);
  expect(ports).toEqual([60, 140]);
});
