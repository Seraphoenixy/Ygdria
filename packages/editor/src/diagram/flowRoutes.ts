import type { LayoutData } from "mermaid";
import { isDecision } from "./decision.js";

type Edge = LayoutData["edges"][number];
type Point = { x: number; y: number };
type Box = { left: number; right: number; top: number; bottom: number };

// 从入口按声明顺序遍历。只有指向当前路径上祖先的边才是回边，汇合边保留在主图中。
export function analyzeEdges(edges: Edge[], order: string[] = []) {
  const outgoing = new Map<string, Map<string, Edge>>();
  const targets = new Set<string>();
  let parallel = false;
  for (const edge of edges) {
    const { start, end } = edge;
    if (!start || !end || start === end) continue;
    const links = outgoing.get(start) ?? new Map<string, Edge>();
    if (links.has(end)) parallel = true;
    links.set(end, edge);
    outgoing.set(start, links);
    targets.add(end);
  }
  const returns = new Set<Edge>();
  const seen = new Set<string>();
  const active = new Set<string>();
  const ids = [...new Set([...order, ...outgoing.keys()])];
  for (const root of [...ids.filter((id) => !targets.has(id)), ...ids]) {
    if (seen.has(root)) continue;
    const stack = [root];
    while (stack.length) {
      const id = stack.at(-1)!;
      seen.add(id);
      active.add(id);
      const next = outgoing.get(id)?.entries().next().value;
      if (!next) {
        active.delete(id);
        stack.pop();
        continue;
      }
      const [end, edge] = next;
      outgoing.get(id)!.delete(end);
      if (active.has(end)) returns.add(edge);
      else if (!seen.has(end)) stack.push(end);
    }
  }
  return { parallel, returns, needsSeparateEdges: parallel || returns.size > 0 };
}

function bounds(a: Point, b: Point): Box {
  return {
    left: Math.min(a.x, b.x),
    right: Math.max(a.x, b.x),
    top: Math.min(a.y, b.y),
    bottom: Math.max(a.y, b.y),
  };
}

function box({
  x = 0,
  y = 0,
  width = 0,
  height = 0,
}: Partial<Point> & { width?: number; height?: number }) {
  return bounds({ x: x - width / 2, y: y - height / 2 }, { x: x + width / 2, y: y + height / 2 });
}

function overlaps(a: Box, b: Box) {
  return (
    a.left < b.right + 6 && a.right > b.left - 6 && a.top < b.bottom + 6 && a.bottom > b.top - 6
  );
}

function occupied(edge: Edge) {
  const points = edge.points ?? [];
  const boxes = points.slice(1).map((p, i) => bounds(points[i], p));
  if (edge.label) boxes.push(box(edge));
  return boxes;
}

const rectangles = new Set(["squareRect", "rect", "roundedRect", "rounded"]);
const sidePorts = new Set([
  ...rectangles,
  "diamond",
  "diam",
  "decision",
  "question",
  "stadium",
  "circle",
  "hexagon",
  "cylinder",
]);

function axes(direction: string) {
  const horizontal = direction === "LR" || direction === "RL";
  const reverse = direction === "BT" || direction === "RL";
  return {
    reverse,
    along: horizontal ? "x" : "y",
    across: horizontal ? "y" : "x",
    span: horizontal ? "width" : "height",
    breadth: horizontal ? "height" : "width",
    min: horizontal ? "top" : "left",
    max: horizontal ? "bottom" : "right",
    // 下行图的回边在左，右行图的回边在下。反向图同时翻转两条轴。
    preferred: horizontal !== reverse ? 1 : -1,
    point: (u: number, v: number) => (horizontal ? { x: u, y: v } : { x: v, y: u }),
  } as const;
}

type MeasuredNode = LayoutData["nodes"][number] & { width: number; height: number };
type Node = MeasuredNode & Point;
type Connection = {
  axis: ReturnType<typeof axes>;
  start: Node;
  end: Node;
  edge: Edge;
  busy: Box[];
};

function clear(edge: Edge, busy: Box[]) {
  return occupied(edge).every((b) => !busy.some((o) => overlaps(b, o)));
}

// 双向连接的接点关于边中点对称，间距包含标签宽度和箭头间隙。
function straightPair({ axis, start, end, edge, busy }: Connection, other: Edge) {
  const { along, across, span, breadth, preferred, point } = axis;
  if (Math.abs(start[across] - end[across]) > 0.01) return false;
  const width = Math.min(start[breadth], end[breadth]);
  const gap = Math.max(
    Math.min(width / 6, 18),
    ((edge[breadth] ?? 0) + (other[breadth] ?? 0)) / 4 + 5,
  );
  if (gap > width / 2 - 8) return false;
  const sign = Math.sign(start[along] - end[along]);
  const a = start[along] - (sign * start[span]) / 2;
  const b = end[along] + (sign * end[span]) / 2;
  if (sign * (a - b) < Math.max(edge[span] ?? 0, other[span] ?? 0) + 24) return false;
  const line = (from: number, to: number, offset: number) => ({
    points: [point(from, offset), point(to, offset)],
    curve: "rounded",
    ...point((from + to) / 2, offset),
  });
  const back = line(a, b, start[across] + preferred * gap);
  const forward = line(b, a, start[across] - preferred * gap);
  if (!clear({ ...edge, ...back }, busy) || !clear({ ...other, ...forward }, busy)) return false;
  Object.assign(edge, back);
  Object.assign(other, forward);
  return true;
}

// 从两端侧边中点引出直线。仅在候选线与已有节点、标签或连线相交时向外移动。
function sideRoute({ axis, start, end, edge, busy }: Connection) {
  const { along, across, span, breadth, min, max, preferred, point } = axis;
  const from = start[along],
    to = end[along];
  if (Math.abs(from - to) < (edge[span] ?? 0) + 24) return false;
  const area = bounds(point(from, -Infinity), point(to, Infinity));
  const nearby = busy.filter((b) => overlaps(area, b));
  const gap = Math.max(26, (edge[breadth] ?? 0) / 2 + 16);
  for (const side of [preferred, -preferred]) {
    const a = start[across] + (side * start[breadth]) / 2;
    const b = end[across] + (side * end[breadth]) / 2;
    const boundary = Math.max(side * a, side * b);
    const near = side > 0 ? min : max;
    const far = side > 0 ? max : min;
    let distance = boundary + gap;
    nearby.sort((x, y) => side * (x[near] - y[near]));
    for (const obstacle of nearby) {
      if (side * obstacle[near] > distance + gap) break;
      distance = Math.max(distance, side * obstacle[far] + gap);
    }
    const lane = side * distance;
    const points = [point(from, a), point(from, lane), point(to, lane), point(to, b)];
    const route = { points, curve: "rounded", ...point((from + to) / 2, lane) };
    if (!clear({ ...edge, ...route }, nearby)) continue;
    Object.assign(edge, route);
    return true;
  }
  return false;
}

type SpineRow = {
  node: MeasuredNode;
  next?: Edge;
  leaves: { edge: Edge; node: MeasuredNode; size: number }[];
  stack: number;
  side: number;
  u: number;
};

type Lane = { edge: Edge; from: number; to: number; side: number };

// 移除跨层边后，沿主链收集每一行的终止分支。识别阶段不修改原图。
function planSpine(
  data: LayoutData,
  returns: Set<Edge>,
  { preferred, span }: ReturnType<typeof axes>,
  order?: Map<string, number>,
) {
  const nodes = new Map(data.nodes.map((n) => [n.id, n]));
  if (data.nodes.some((n) => n.isGroup || !sidePorts.has(n.shape ?? "") || !n.width || !n.height))
    return false;
  const children = new Map<string, Edge[]>();
  const parents = new Set<string>();
  // 末端汇合点可能没有出边，仍属于主链。
  const continuing = new Set(order?.keys());
  for (const edge of data.edges) {
    if (!edge.start || !edge.end || !nodes.has(edge.start) || !nodes.has(edge.end)) return false;
    continuing.add(edge.start);
    if (returns.has(edge)) continue;
    if (parents.has(edge.end)) return false;
    parents.add(edge.end);
    const list = children.get(edge.start) ?? [];
    list.push(edge);
    children.set(edge.start, list);
  }
  const roots = data.nodes.filter((n) => !parents.has(n.id));
  if (roots.length !== 1) return false;
  const rows: SpineRow[] = [];
  const index = new Map<string, number>();
  let current = roots[0];
  while (current) {
    const links = children.get(current.id) ?? [];
    const next =
      links.find((e) => continuing.has(e.end!)) ??
      (order || links.length === 1 ? links[0] : undefined);
    const leaves = links
      .filter((e) => e !== next)
      .map((edge) => {
        const node = nodes.get(edge.end!) as MeasuredNode;
        return { edge, node, size: Math.max(node[span], edge[span] ?? 0) };
      });
    if (leaves.some(({ node }) => continuing.has(node.id)) || leaves.length > 3) return false;
    index.set(current.id, rows.length);
    const stack =
      leaves.reduce((sum, leaf) => sum + leaf.size, 0) + Math.max(0, leaves.length - 1) * 20;
    rows.push({ node: current as MeasuredNode, next, leaves, stack, side: -preferred, u: 0 });
    if (!next) break;
    current = nodes.get(next.end!)!;
  }
  if (!order && !rows.some((row) => row.leaves.length)) return false;

  // 共用端点的相邻环使用相反侧的端口。嵌套环和交错环交给通用布局。
  const loops: Lane[] = [];
  for (const edge of returns) {
    const from = index.get(edge.end!);
    const to = index.get(edge.start!);
    if (from === undefined || to === undefined || from >= to) return false;
    loops.push({ edge, from, to, side: preferred });
  }
  loops.sort((a, b) => a.from - b.from);
  let previous = -1;
  for (const loop of loops) {
    if (loop.from < previous) return false;
    if (loop.from === previous) {
      if (rows[previous].leaves.length) return false;
      loop.side = rows[previous].side;
    }
    for (let i = loop.from; i <= loop.to; i++) rows[i].side = -loop.side;
    previous = loop.to;
  }

  return { rows, loops };
}

// 去掉单入口的终点后，只有拓扑次序唯一的图才能把所有中间步骤排在同一条轴上。
export function layoutForward(data: LayoutData) {
  if (data.nodes.length > 64 || data.edges.length > 48 || !data.nodes.some(isDecision))
    return false;
  const degree = new Map(data.nodes.map((node) => [node.id, 0]));
  const outgoing = new Map<string, Edge[]>();
  for (const edge of data.edges) {
    if (!edge.start || !edge.end || !degree.has(edge.start) || !degree.has(edge.end)) return false;
    const list = outgoing.get(edge.start) ?? [];
    if (list.some((other) => other.end === edge.end)) return false;
    list.push(edge);
    outgoing.set(edge.start, list);
    degree.set(edge.end, degree.get(edge.end)! + 1);
  }
  for (const [id, count] of degree) if (count === 1 && !outgoing.has(id)) degree.delete(id);
  const index = new Map<string, number>();
  const pending = [...degree.keys()].filter((id) => degree.get(id) === 0);
  while (pending.length === 1) {
    const id = pending.pop()!;
    index.set(id, index.size);
    for (const edge of outgoing.get(id) ?? []) {
      const end = edge.end!;
      if (!degree.has(end)) continue;
      const count = degree.get(end)! - 1;
      degree.set(end, count);
      if (!count) pending.push(end);
    }
  }
  if (index.size !== degree.size) return false;
  const axis = axes(data.direction);
  const lanes: Lane[] = [];
  const edges = data.edges.filter((edge) => {
    const from = index.get(edge.start!)!;
    const to = index.get(edge.end!);
    if (to === undefined || to === from + 1) return true;
    lanes.push({ edge, from, to, side: axis.preferred });
    return false;
  });
  const plan = planSpine({ ...data, edges }, new Set(), axis, index);
  if (!plan || plan.rows.some((row) => row.leaves.length > 1)) return false;
  // 长分支先选侧边。共用端点或交错的区间必须分居两侧，严格嵌套的区间可共用一侧。
  const { rows } = plan;
  lanes.sort((a, b) => b.to - b.from - (a.to - a.from));
  for (const [i, lane] of lanes.entries()) {
    const previous = lanes.slice(0, i);
    const side = [axis.preferred, -axis.preferred].find((side) =>
      previous.every((other) => {
        const start = Math.max(lane.from, other.from);
        const end = Math.min(lane.to, other.to);
        if (start > end) return true;
        if (other.side === side) return other.from < lane.from && lane.to < other.to;
        // 两侧都有跨层线时，当前行没有可用的终止分支端口。
        return !rows.slice(start, end + 1).some((row) => row.leaves.length);
      }),
    );
    if (side === undefined) return false;
    lane.side = side;
    for (let j = lane.from; j <= lane.to; j++) rows[j].side = -side;
  }
  return placeSpine(data, rows, lanes.reverse(), axis, true);
}

function placeSpine(
  data: LayoutData,
  rows: SpineRow[],
  lanes: Lane[],
  axis: ReturnType<typeof axes>,
  forward: boolean,
) {
  const { span, breadth, point, reverse } = axis;
  const at = (u: number, v: number) => point(reverse ? -u : u, v);
  const margin = data.config.flowchart?.subGraphTitleMargin;
  const offset = ((margin?.top ?? 0) + (margin?.bottom ?? 0)) / 2;
  function connect(edge: Edge, points: Point[], label: Point) {
    edge.points = points;
    edge.curve = "rounded";
    if (edge.label) {
      edge.x = label.x;
      edge.y = label.y - offset;
    }
  }
  // 同侧分支按节点中心对齐，连线长度包含标签和两端的箭头间距。
  const columns = new Map<number, number>();
  const forkAt = (row: SpineRow) => row.node[breadth] / 2 + (row.leaves.length > 1 ? 24 : 0);
  let cursor = 0;
  for (const row of rows) {
    const { node, leaves, next, side } = row;
    for (const { edge, node: leaf } of leaves) {
      const gap = Math.max(52, (edge[breadth] ?? 0) + 40);
      columns.set(side, Math.max(columns.get(side) ?? 0, forkAt(row) + gap + leaf[breadth] / 2));
    }
    // 横向分支可占用相邻两层的部分留白。
    const extent = Math.max(node[span], forward ? row.stack : row.stack - 32);
    row.u = cursor + extent / 2;
    cursor += extent + Math.max(40, (next?.[span] ?? 0) + 32);
  }
  // 两个端点之间需要容纳跨层标签和折角。
  for (const { edge, from, to } of lanes) {
    if (rows[to].u - rows[from].u < (edge[span] ?? 0) + 32) return false;
  }
  for (const [i, row] of rows.entries()) {
    const { node, u, next, leaves, side } = row;
    Object.assign(node, at(u, 0));
    const port = node[breadth] / 2;
    const fork = forkAt(row);
    let top = u - row.stack / 2;
    for (const { edge, node: leaf, size } of leaves) {
      const center = top + size / 2;
      top += size + 20;
      const column = columns.get(side)!;
      const end = column - leaf[breadth] / 2;
      Object.assign(leaf, at(center, side * column));
      const points = [at(u, side * port)];
      if (center !== u) points.push(at(u, side * fork), at(center, side * fork));
      points.push(at(center, side * end));
      connect(edge, points, at(center, (side * (fork + end)) / 2));
    }
    if (!next) continue;
    const target = rows[i + 1];
    const a = u + node[span] / 2;
    const b = target.u - target.node[span] / 2;
    connect(next, [at(a, 0), at(b, 0)], at((a + b) / 2, 0));
  }
  const placed: (Lane & { boundary: number })[] = [];
  for (const route of lanes) {
    const { edge, from, to, side } = route;
    const a = rows[forward ? from : to],
      b = rows[forward ? to : from];
    const radius = Math.max(
      ...rows
        .slice(from, to + 1)
        .map((r) => Math.max(r.node[breadth], r === rows[to] ? 0 : (r.next?.[breadth] ?? 0)) / 2),
      ...placed.filter((l) => l.side === side && from < l.from && l.to < to).map((l) => l.boundary),
    );
    const half = (edge[breadth] ?? 0) / 2;
    const lane = side * (radius + half + 36);
    if (forward) placed.push({ ...route, boundary: Math.abs(lane) + half });
    connect(
      edge,
      [
        at(a.u, (side * a.node[breadth]) / 2),
        at(a.u, lane),
        at(b.u, lane),
        at(b.u, (side * b.node[breadth]) / 2),
      ],
      at((a.u + b.u) / 2, lane),
    );
  }
  return true;
}

// ELK 负责其余主图布局。回边无法避开障碍时，由调用方对完整图重新布局。
export async function layoutWithReturns(
  data: LayoutData,
  returns: Set<Edge>,
  layout: (graph: LayoutData) => Promise<unknown>,
) {
  const axis = axes(data.direction);
  const plan = planSpine(data, returns, axis);
  if (plan && placeSpine(data, plan.rows, plan.loops, axis, false)) return true;
  // Mermaid 的边界求交函数引用测量时的节点对象，布局必须更新同一对象的坐标。
  const byId = new Map(data.nodes.map((node) => [node.id, node]));
  const forward = data.edges.filter((e) => !returns.has(e)).map((e) => ({ ...e }));
  const back = [...returns].map((e) => ({ ...e }));
  const pairs = new Map<Edge, Edge>();
  for (const edge of back) {
    const start = byId.get(edge.start!)?.shape ?? "";
    const end = byId.get(edge.end!)?.shape ?? "";
    if (!sidePorts.has(start) || !sidePorts.has(end)) return false;
    const other = forward.find((e) => e.start === edge.end && e.end === edge.start);
    if (other && rectangles.has(start) && rectangles.has(end)) {
      pairs.set(edge, other);
      // 预留两个标签所需的层间距，布局完成后恢复正向边原有的标签。
      if (edge.label) {
        other.label ||= edge.label;
        other.width = Math.max(other.width ?? 0, edge.width ?? 0);
        other.height = Math.max(other.height ?? 0, edge.height ?? 0);
      }
    }
  }
  await layout({ ...data, edges: forward });
  if (data.nodes.some((n) => n.x == null || n.y == null || !n.width || !n.height)) return false;
  const originals = new Map(data.edges.map((e) => [e.id, e]));
  for (const other of pairs.values()) {
    const original = originals.get(other.id)!;
    other.label = original.label;
    other.width = original.width;
    other.height = original.height;
  }
  const routed: Edge[] = [];
  const obstacles: Box[] = [];
  for (const edge of back) {
    const start = byId.get(edge.start!) as Node;
    const end = byId.get(edge.end!) as Node;
    const other = pairs.get(edge);
    const busy = [
      ...obstacles,
      ...data.nodes.filter((node) => node !== start && node !== end).map(box),
      ...forward.filter((e) => e !== other).flatMap(occupied),
    ];
    const connection = { axis, start, end, edge, busy };
    if (other && straightPair(connection, other)) {
      routed.push(other);
    } else {
      if (other) busy.push(...occupied(other));
      if (!sideRoute(connection)) return false;
    }
    obstacles.push(...occupied(edge));
    routed.push(edge);
  }
  // Mermaid 绘制标签时会叠加分组标题上下边距的一半。
  const margin = data.config.flowchart?.subGraphTitleMargin;
  const labelOffset = ((margin?.top ?? 0) + (margin?.bottom ?? 0)) / 2;
  for (const edge of routed) {
    if (edge.label && edge.y != null) edge.y -= labelOffset;
  }
  for (const edge of [...forward, ...back]) Object.assign(originals.get(edge.id)!, edge);
  return true;
}
