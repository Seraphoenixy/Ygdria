import type { LayoutData } from "mermaid";

type Edge = LayoutData["edges"][number];
type Point = { x: number; y: number };

type Line = { left: number; right: number; top: number; bottom: number };

function segment(a: Point, b: Point): Line | undefined {
  if (Math.abs(a.x - b.x) > 0.01 && Math.abs(a.y - b.y) > 0.01) return;
  return {
    left: Math.min(a.x, b.x),
    right: Math.max(a.x, b.x),
    top: Math.min(a.y, b.y),
    bottom: Math.max(a.y, b.y),
  };
}

function crossing(a: Line, b: Line, clearance: number) {
  const [v, h] = a.right - a.left < 0.01 ? [a, b] : [b, a];
  if (v.right - v.left > 0.01 || h.bottom - h.top > 0.01) return;
  if (
    h.left + clearance < v.left &&
    v.left < h.right - clearance &&
    v.top + clearance < h.top &&
    h.top < v.bottom - clearance
  )
    return { x: v.left, y: h.top };
}

function nearCorner(lines: Line[], p: Point) {
  return lines.some(
    (s) =>
      Math.min(Math.abs(s.left - p.x), Math.abs(s.right - p.x)) < 6 &&
      Math.min(Math.abs(s.top - p.y), Math.abs(s.bottom - p.y)) < 6,
  );
}

// 在后画的直线下方留出断口，交点靠近折角或分支接点时保留原线条。
export function markCrossings(paths: Map<Element, Point[]>, surface: string) {
  if (paths.size > 48) return;
  const segments = [...paths].flatMap(([path, points]) =>
    points.slice(1).flatMap((p, i) => {
      const line = segment(points[i], p);
      return line ? [{ path, ...line }] : [];
    }),
  );
  if (segments.length > 512) return;
  let count = 0;
  for (const [i, line] of segments.entries()) {
    for (let j = 0; j < i; j++) {
      const other = segments[j];
      if (line.path === other.path) continue;
      const p = crossing(line, other, 10);
      if (!p || nearCorner(segments, p)) continue;
      const gap = line.path.ownerDocument.createElementNS("http://www.w3.org/2000/svg", "circle");
      gap.setAttribute("cx", String(p.x));
      gap.setAttribute("cy", String(p.y));
      gap.setAttribute("r", "5");
      gap.setAttribute("fill", surface);
      line.path.before(gap);
      if (++count === 96) return;
    }
  }
}

// 同一分支的公共线段可复用。不同来源和目标的重叠比单点相交更难辨认。
function quality(data: LayoutData) {
  let conflicts = 0;
  let cost = 0;
  const segments = data.edges.flatMap((edge) => {
    const points = edge.points ?? [];
    return points.slice(1).flatMap((b, i) => {
      const a = points[i];
      const c = points[i + 2];
      cost += Math.hypot(b.x - a.x, b.y - a.y);
      if (c && Math.abs((b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x)) > 0.01) cost += 36;
      const line = segment(a, b);
      return line ? [{ edge, ...line }] : [];
    });
  });
  for (const [i, a] of segments.entries()) {
    for (let j = 0; j < i; j++) {
      const b = segments[j];
      if (a.edge === b.edge || a.edge.start === b.edge.start || a.edge.end === b.edge.end) continue;
      const w = Math.min(a.right, b.right) - Math.max(a.left, b.left);
      const h = Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top);
      if (w < -0.01 || h < -0.01) continue;
      if (Math.max(w, h) > 6) conflicts += 2;
      else {
        const p = crossing(a, b, 0.01);
        if (p) conflicts += nearCorner(segments, p) ? 2 : 1;
      }
    }
  }
  return { conflicts, cost };
}

// 仅在中小型流程图存在冲突时比较第二种布线。两次布局共用已测量的节点。
export async function refineLayout(
  graph: LayoutData,
  run: (graph: LayoutData) => Promise<unknown>,
) {
  if (
    graph.nodes.length <= 64 &&
    graph.edges.length <= 48 &&
    graph.edges.every((e) => e.points?.length) &&
    graph.edges.reduce((count, e) => count + e.points!.length, 0) <= 512
  ) {
    const first = quality(graph);
    if (first.conflicts) {
      const original = graph.nodes.map((node) => ({ node, x: node.x, y: node.y }));
      const edges = graph.edges.map((e) => ({ ...e, points: undefined }));
      // 纵向合流图拆开共用线段时，优先缩短各层之间的连线。
      const vertical = graph.direction !== "LR" && graph.direction !== "RL";
      const elk = graph.config.elk;
      const config: LayoutData["config"] = {
        ...graph.config,
        elk: {
          ...elk,
          mergeEdges: false,
          cycleBreakingStrategy: "GREEDY",
          nodePlacementStrategy:
            vertical && elk?.mergeEdges ? "NETWORK_SIMPLEX" : elk?.nodePlacementStrategy,
        },
      };
      const alternate: LayoutData = { ...graph, nodes: graph.nodes.slice(), edges, config };
      let accept = false;
      try {
        await run(alternate);
        if (
          alternate.edges.every((e) => e.points && e.points.length >= 2) &&
          alternate.edges.reduce((sum, e) => sum + e.points!.length, 0) <= 512 &&
          alternate.nodes.every((n) => Number.isFinite(n.x) && Number.isFinite(n.y))
        ) {
          const second = quality(alternate);
          accept = second.conflicts < first.conflicts && second.cost <= first.cost * 1.35;
        }
      } catch {
        // 备选布局失败时继续绘制已完成的原布局。
      }
      if (accept) {
        const byId = new Map(edges.map((e) => [e.id, e]));
        for (const edge of graph.edges) Object.assign(edge, byId.get(edge.id));
      } else {
        for (const { node, x, y } of original) Object.assign(node, { x, y });
      }
    }
  }
  compactLayers(graph);
}
// 无标签的矩形分解图按声明顺序划分子树空间。组、汇合点和环继续使用 ELK。
export function layoutForest({ nodes, edges, direction }: LayoutData) {
  if (
    !edges.length ||
    edges.length >= nodes.length ||
    nodes.length > 200 ||
    nodes.some((n) => n.isGroup || n.shape !== "squareRect" || !n.width || !n.height)
  )
    return false;
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const links = new Map<string, Edge[]>();
  const children = new Set<string>();
  for (const edge of edges) {
    if (
      edge.label ||
      !edge.start ||
      !edge.end ||
      !byId.has(edge.start) ||
      !byId.has(edge.end) ||
      children.has(edge.end)
    )
      return false;
    children.add(edge.end);
    const list = links.get(edge.start) ?? [];
    list.push(edge);
    links.set(edge.start, list);
  }
  const horizontal = direction === "LR" || direction === "RL";
  const span = horizontal ? "width" : "height";
  const breadth = horizontal ? "height" : "width";
  const sign = direction === "RL" || direction === "BT" ? -1 : 1;
  const at = (u: number, v: number) => (horizontal ? { x: sign * u, y: v } : { x: v, y: sign * u });
  const ranks: number[] = [];
  const slots = new Map<
    string,
    { depth: number; center: number; size: number; childrenSize: number }
  >();
  function measure(id: string, depth: number): number {
    const node = byId.get(id)!;
    ranks[depth] = Math.max(ranks[depth] ?? 0, node[span]!);
    const list = links.get(id) ?? [];
    const childrenSize =
      list.reduce((total, edge) => total + measure(edge.end!, depth + 1), 0) +
      Math.max(0, list.length - 1) * 18;
    const size = Math.max(node[breadth]!, childrenSize);
    slots.set(id, { depth, center: 0, size, childrenSize });
    return size;
  }
  function place(id: string, start: number) {
    const slot = slots.get(id)!;
    slot.center = start + slot.size / 2;
    let childStart = slot.center - slot.childrenSize / 2;
    for (const edge of links.get(id) ?? []) {
      place(edge.end!, childStart);
      childStart += slots.get(edge.end!)!.size + 18;
    }
  }
  let cursor = 0;
  for (const node of nodes)
    if (!children.has(node.id)) {
      const size = measure(node.id, 0);
      place(node.id, cursor);
      cursor += size + 38;
    }
  if (slots.size !== nodes.length) return false;
  let offset = 0;
  const centers = ranks.map((size) => {
    const center = offset + size / 2;
    offset += size + 60;
    return center;
  });
  for (const node of nodes) {
    const { center, depth } = slots.get(node.id)!;
    Object.assign(node, at(centers[depth], center));
  }
  for (const edge of edges) {
    const a = slots.get(edge.start!)!,
      b = slots.get(edge.end!)!;
    const from = centers[a.depth] + byId.get(edge.start!)![span]! / 2;
    const to = centers[b.depth] - byId.get(edge.end!)![span]! / 2;
    const fork = centers[a.depth] + ranks[a.depth] / 2 + 30;
    edge.points = [at(from, a.center)];
    if (a.center !== b.center) edge.points.push(at(fork, a.center), at(fork, b.center));
    edge.points.push(at(to, b.center));
    edge.curve = "rounded";
  }
  return true;
}

// 只移除沿布局方向贯穿全图的空带。节点、标签、折点及斜线的占用区间保持原尺寸。
export function compactLayers(graph: LayoutData) {
  const horizontal = graph.direction === "LR" || graph.direction === "RL";
  const axis = horizontal ? "x" : "y";
  const span = horizontal ? "width" : "height";
  const margin = graph.config.flowchart?.subGraphTitleMargin;
  const labelOffset = horizontal ? 0 : ((margin?.top ?? 0) + (margin?.bottom ?? 0)) / 2;
  const bands: { min: number; max: number }[] = [];
  const points = new Set<Point>();
  for (const node of graph.nodes) {
    const center = node[axis];
    if (node.isGroup || center == null || !node[span]) return;
    const half = node[span]! / 2 + 18;
    bands.push({ min: center - half, max: center + half });
  }
  for (const edge of graph.edges) {
    if (edge.label && edge[axis] != null) {
      const center = edge[axis]! + labelOffset;
      const half = (edge[span] ?? 0) / 2 + 8;
      bands.push({ min: center - half, max: center + half });
    }
    const line = edge.points ?? [];
    for (const [i, p] of line.entries()) {
      points.add(p);
      const prev = line[i - 1],
        next = line[i + 1];
      if (prev && next && prev.x === p.x && next.x === p.x) continue;
      if (prev && next && prev.y === p.y && next.y === p.y) continue;
      const a = prev && prev.x !== p.x && prev.y !== p.y ? prev[axis] : p[axis];
      bands.push({ min: Math.min(a, p[axis]) - 10, max: Math.max(a, p[axis]) + 10 });
    }
  }
  bands.sort((a, b) => a.min - b.min);
  const gaps: { start: number; end: number; removed: number }[] = [];
  if (!bands.length) return;
  let end = bands[0].max,
    removed = 0;
  for (const band of bands) {
    if (band.min > end) {
      gaps.push({ start: end, end: band.min, removed });
      removed += band.min - end;
    }
    end = Math.max(end, band.max);
  }
  if (!gaps.length) return;
  function shift(value: number) {
    let lo = 0,
      hi = gaps.length;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (gaps[mid].start < value) lo = mid + 1;
      else hi = mid;
    }
    if (!lo) return value;
    const gap = gaps[lo - 1];
    return value - gap.removed - (Math.min(value, gap.end) - gap.start);
  }
  for (const node of graph.nodes) node[axis] = shift(node[axis]!);
  for (const p of points) p[axis] = shift(p[axis]);
  for (const edge of graph.edges)
    if (edge.label && edge[axis] != null)
      edge[axis] = shift(edge[axis]! + labelOffset) - labelOffset;
}
