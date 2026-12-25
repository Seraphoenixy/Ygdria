import type { LayoutData } from "mermaid";
import { isDecision } from "./decision.js";

type Edge = LayoutData["edges"][number];
type Point = { x: number; y: number };
type Box = Point & { width: number; height: number };
type Node = LayoutData["nodes"][number] & Box;
type Line = { a: Point; b: Point };
const coordinateTolerance = 0.01;

function lines(points: Point[]) {
  const result: Line[] = [];
  let a = points[0];
  for (const b of points.slice(1)) {
    if (Math.hypot(b.x - a.x, b.y - a.y) < coordinateTolerance) continue;
    const prev = result.at(-1);
    if (
      prev &&
      Math.abs(cross(prev, b)) < 0.01 &&
      (a.x - prev.a.x) * (b.x - a.x) + (a.y - prev.a.y) * (b.y - a.y) > 0
    )
      prev.b = b;
    else result.push({ a, b });
    a = b;
  }
  return result;
}

function cross({ a, b }: Line, p: Point) {
  return (b.x - a.x) * (p.y - a.y) - (b.y - a.y) * (p.x - a.x);
}

function intersects(s: Line, t: Line) {
  return cross(s, t.a) * cross(s, t.b) < -0.01 && cross(t, s.a) * cross(t, s.b) < -0.01;
}

function hits(s: Line, box: Box) {
  const { a, b } = s;
  const w = box.width / 2 + 6,
    h = box.height / 2 + 6;
  return (
    Math.min(a.x, b.x) < box.x + w &&
    Math.max(a.x, b.x) > box.x - w &&
    Math.min(a.y, b.y) < box.y + h &&
    Math.max(a.y, b.y) > box.y - h
  );
}

function tooClose(s: Line, t: Line) {
  const point = (p: Point) => ({ x: p.x, y: p.y, width: 0, height: 0 });
  return (
    intersects(s, t) ||
    hits(s, point(t.a)) ||
    hits(s, point(t.b)) ||
    hits(t, point(s.a)) ||
    hits(t, point(s.b))
  );
}

function overlaps(a: Box, b: Box) {
  return (
    Math.abs(a.x - b.x) < (a.width + b.width) / 2 + 8 &&
    Math.abs(a.y - b.y) < (a.height + b.height) / 2 + 8
  );
}

function rect(n: Node) {
  return n.shape === "squareRect" || n.shape === "rect";
}

function port(node: Node, dx: number, dy: number): Point {
  return {
    x: node.x + (Math.sign(dx) * node.width) / 2,
    y: node.y + (Math.sign(dy) * node.height) / 2,
  };
}

// ELK 将矩形包围盒上的端口沿中心射线移到菱形边界，改为沿原水平或垂直线求交。
function alignDiamond(node: LayoutData["nodes"][number] | undefined, tip: Point, next: Point) {
  if (!node || !isDecision(node) || !node.width || !node.height || node.x == null || node.y == null)
    return;
  const dx = next.x - node.x,
    dy = next.y - node.y;
  const w = node.width / 2,
    h = node.height / 2;
  if (Math.abs(dy) >= h - 0.01 && Math.abs(dx) < w) {
    tip.x = next.x;
    tip.y = node.y + Math.sign(dy) * h * (1 - Math.abs(dx) / w);
  } else if (Math.abs(dx) >= w - 0.01 && Math.abs(dy) < h) {
    tip.y = next.y;
    tip.x = node.x + Math.sign(dx) * w * (1 - Math.abs(dy) / h);
  }
}

function orthogonalize(graph: LayoutData) {
  const nodes = new Map(graph.nodes.map((n) => [n.id, n]));
  for (const edge of graph.edges) {
    const points = edge.points;
    if (!points || points.length < 2) continue;
    edge.curve = "rounded";
    const last = points.length - 1;
    alignDiamond(nodes.get(edge.start!), points[0], points[1]);
    alignDiamond(nodes.get(edge.end!), points[last], points[last - 1]);
    // 其他形状的边界接点保持不变，从原通道正交接入。
    const path = [points[0]];
    for (let i = 1; i <= last; i++) {
      // Mermaid 按末段方向放置箭头。先对齐近似相等的坐标，避免浮点误差产生微小折角。
      const a = path.at(-1)!;
      const point = points[i];
      const b = {
        x: Math.abs(point.x - a.x) < coordinateTolerance ? a.x : point.x,
        y: Math.abs(point.y - a.y) < coordinateTolerance ? a.y : point.y,
      };
      if (a.x === b.x && a.y === b.y) continue;
      if (a.x !== b.x && a.y !== b.y) {
        const vertical = Math.abs(b.y - a.y) >= Math.abs(b.x - a.x);
        const firstVertical = path.length === 1 ? vertical : !vertical;
        path.push(firstVertical ? { x: a.x, y: b.y } : { x: b.x, y: a.y });
      }
      path.push(b);
    }
    edge.points = path;
  }
}

// 对齐时优先直连。矩形避开四角，菱形接点限于顶点附近，圆柱使用中线。
function* candidates(a: Node, b: Node) {
  for (const horizontal of [false, true]) {
    const key = horizontal ? "y" : "x";
    const size = horizontal ? "height" : "width";
    const reach = (n: Node) => {
      if (isDecision(n)) return n[size] / 5;
      return rect(n) ? Math.max(0, n[size] / 2 - 12) : 0;
    };
    const lo = Math.max(a[key] - reach(a), b[key] - reach(b));
    const hi = Math.min(a[key] + reach(a), b[key] + reach(b));
    if (lo > hi) continue;
    const d = horizontal ? b.x - a.x : b.y - a.y;
    if (!d) continue;
    const p = port(a, horizontal ? d : 0, horizontal ? 0 : d);
    const q = port(b, horizontal ? -d : 0, horizontal ? 0 : -d);
    for (const v of new Set([(lo + hi) / 2, lo, hi])) {
      const start = { ...p, [key]: v };
      const end = { ...q, [key]: v };
      alignDiamond(a, start, end);
      alignDiamond(b, end, start);
      yield [start, end];
    }
  }
  // 直连受阻时在矩形的同一边选取不同接点，折角两侧都留出箭头空间。
  for (const [s, t] of [
    [a, b],
    [b, a],
  ]) {
    const dx = t.x - s.x,
      dy = t.y - s.y;
    if (!dx || !dy) continue;
    const p = port(s, dx, 0),
      q = port(t, 0, -dy);
    const offsets = (n: Node, size: number) =>
      rect(n) && size >= 48 ? [0, size / 2 - 12, 12 - size / 2] : [0];
    for (const offsetY of offsets(s, s.height)) {
      for (const offsetX of offsets(t, t.width)) {
        const x = q.x + offsetX,
          y = p.y + offsetY;
        if ((x - p.x) * Math.sign(dx) < 22 || (q.y - y) * Math.sign(dy) < 22) continue;
        const path = [
          { x: p.x, y },
          { x, y },
          { x, y: q.y },
        ];
        yield s === a ? path : path.reverse();
      }
    }
  }
}

// 保留已有的中间通道，直接从两端朝向通道的边接入，省去出入节点前的折返。
function* shortcuts(a: Node, b: Node, segments: Line[]) {
  for (const line of segments.slice(1, -1)) {
    const { x, y } = line.a;
    if (x === line.b.x && Math.abs(x - a.x) > a.width / 2 && Math.abs(x - b.x) > b.width / 2) {
      yield [port(a, x - a.x, 0), { x, y: a.y }, { x, y: b.y }, port(b, x - b.x, 0)];
    }
    if (y === line.b.y && Math.abs(y - a.y) > a.height / 2 && Math.abs(y - b.y) > b.height / 2) {
      yield [port(a, 0, y - a.y), { x: a.x, y }, { x: b.x, y }, port(b, 0, y - b.y)];
    }
  }
}

// 两组交错的分支可从外侧绕至目标背面。仅为原先相交的路径预留外侧通道。
function* outside(a: Node, b: Node, boxes: Box[]) {
  for (const [start, end] of [
    [a, b],
    [b, a],
  ]) {
    const x = Math.sign(start.x - end.x),
      y = Math.sign(end.y - start.y);
    if (!x || !y) continue;
    const outerX = x * (Math.max(...boxes.map((n) => x * n.x + n.width / 2)) + 28);
    const outerY = y * (Math.max(...boxes.map((n) => y * n.y + n.height / 2)) + 32);
    const points = [
      port(start, x, 0),
      { x: outerX, y: start.y },
      { x: outerX, y: outerY },
      { x: end.x, y: outerY },
      port(end, 0, y),
    ];
    const extra = 2 * (Math.abs(outerX - start.x) + Math.abs(outerY - end.y));
    if (extra < 1.4 * (Math.abs(start.x - end.x) + Math.abs(start.y - end.y)))
      yield start === a ? points : points.reverse();
  }
}

function* alternatives(a: Node, b: Node, segments: Line[], busy: Line[], boxes: Box[]) {
  for (const points of candidates(a, b)) {
    if (points.length <= segments.length) yield points;
  }
  if (segments.length > 3) yield* shortcuts(a, b, segments);
  if (segments.some((s) => busy.some((t) => intersects(s, t))))
    yield* outside(a, b, [a, b, ...boxes]);
}

function labelPosition(edge: Edge, path: Line[], boxes: Box[], busy: Line[]) {
  const width = edge.width ?? 0,
    height = edge.height ?? 0;
  for (const s of path) {
    const { a, b } = s;
    const dx = b.x - a.x,
      dy = b.y - a.y;
    const room = Math.max(Math.abs(dx) / (width + 24), Math.abs(dy) / (height + 24));
    if (room < 1) continue;
    for (const t of [0.5, 0.35, 0.65, 0.25, 0.75]) {
      if (Math.min(t, 1 - t) * room < 0.5) continue;
      const label = { x: a.x + dx * t, y: a.y + dy * t, width, height };
      if (
        !boxes.some((b) => overlaps(b, label)) &&
        !busy.some((l) => hits(l, label)) &&
        !path.some((l) => l !== s && hits(l, label))
      )
        return label;
    }
  }
}

// 只替换已布线的折线。无法同时留出箭头、标签和相邻路径间距时保留原结果。
export function straighten(graph: LayoutData, simplify = true) {
  orthogonalize(graph);
  if (
    !simplify ||
    graph.nodes.length > 64 ||
    graph.edges.length > 48 ||
    graph.nodes.some((n) => n.isGroup || n.x == null || n.y == null || !n.width || !n.height) ||
    graph.edges.some((e) => !e.points?.length) ||
    graph.edges.reduce((sum, e) => sum + e.points!.length, 0) > 512
  )
    return;
  const nodes = graph.nodes as Node[];
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const margin = graph.config.flowchart?.subGraphTitleMargin;
  const offset = ((margin?.top ?? 0) + (margin?.bottom ?? 0)) / 2;
  const paths = graph.edges.map((edge) => ({ edge, segments: lines(edge.points!) }));
  paths.sort((a, b) => b.segments.length - a.segments.length);
  // 第一轮释放原路径及标签占用的空间，第二轮仅复查仍有折点的路径。
  for (const item of [...paths, ...paths]) {
    const { edge, segments } = item;
    if (segments.length < 2 || edge.start === edge.end) continue;
    const a = byId.get(edge.start!),
      b = byId.get(edge.end!);
    if (!a || !b || ![a, b].every((n) => rect(n) || isDecision(n) || n.shape === "cylinder"))
      continue;
    const obstacles: Box[] = nodes.filter((n) => n !== a && n !== b);
    const busy: Line[] = [];
    for (const other of paths) {
      if (other === item) continue;
      busy.push(...other.segments);
      const e = other.edge;
      if (e.label && e.x != null && e.y != null)
        obstacles.push({ x: e.x, y: e.y + offset, width: e.width ?? 0, height: e.height ?? 0 });
    }
    for (const points of alternatives(a, b, segments, busy, obstacles)) {
      const path = lines(points);
      if (
        path.length !== points.length - 1 ||
        path.slice(1).some((s) => hits(s, a)) ||
        path.slice(0, -1).some((s) => hits(s, b)) ||
        path.some(
          (s) =>
            Math.hypot(s.b.x - s.a.x, s.b.y - s.a.y) < 20 ||
            obstacles.some((box) => hits(s, box)) ||
            busy.some((t) => tooClose(s, t)),
        )
      )
        continue;
      if (edge.label) {
        const label = labelPosition(edge, path, [a, b, ...obstacles], busy);
        if (!label) continue;
        edge.x = label.x;
        edge.y = label.y - offset;
      }
      edge.points = points;
      item.segments = path;
      break;
    }
  }
}
