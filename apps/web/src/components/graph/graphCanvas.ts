import type { SimulationNodeDatum } from "d3-force";
import { nodeRadius, type GraphNodeView, type ViewTransform } from "./graphModel";

export type GraphPoint = GraphNodeView &
  SimulationNodeDatum & {
    x: number;
    y: number;
    text?: { font: string; label: string; width: number };
  };

export type GraphLine = { source: GraphPoint; target: GraphPoint };

export function graphPalette(canvas: HTMLCanvasElement) {
  const style = getComputedStyle(canvas);
  const token = (name: string) => style.getPropertyValue("--graph-" + name).trim();
  return {
    groups: ["blue", "teal", "violet", "amber", "rose"].map(token),
    muted: token("muted"),
    isolated: token("isolated"),
    line: token("line"),
    paper: token("paper"),
    stroke: token("stroke"),
    label: token("label"),
    font: style.fontFamily,
  };
}

export function screenRadius(node: GraphNodeView, zoom: number) {
  return (nodeRadius(node.degree) + 1) * Math.min(1.35, Math.max(0.42, Math.sqrt(zoom)));
}

// The largest pointer target has a radius under 32 CSS pixels. Only the
// pointer cell and its eight neighbors can contain a hit.
export function createHitTest(nodes: GraphPoint[], { x, y, k }: ViewTransform) {
  const buckets = new Map<number, number[]>();
  const cell = (value: number) => Math.floor(value / 32);
  const key = (col: number, row: number) => row * 1048576 + col;
  for (let i = 0; i < nodes.length; i++) {
    const node = nodes[i];
    const id = key(cell(node.x * k + x), cell(node.y * k + y));
    const bucket = buckets.get(id);
    if (bucket) bucket.push(i);
    else buckets.set(id, [i]);
  }
  return (px: number, py: number, touch: boolean): GraphPoint | undefined => {
    let closest = Infinity,
      best = Infinity;
    const col = cell(px),
      row = cell(py);
    for (let r = row - 1; r <= row + 1; r++)
      for (let c = col - 1; c <= col + 1; c++) {
        const bucket = buckets.get(key(c, r));
        if (!bucket) continue;
        for (const i of bucket) {
          const node = nodes[i];
          const dx = node.x * k - (px - x),
            dy = node.y * k - (py - y);
          if (Math.abs(dx) > 25 || Math.abs(dy) > 25) continue;
          const distance = Math.hypot(dx, dy);
          if (distance > best || (distance === best && i >= closest)) continue;
          const reach = Math.max(touch ? 18 : 7, screenRadius(node, k) + 4);
          if (distance <= reach) {
            best = distance;
            closest = i;
          }
        }
      }
    return closest === Infinity ? undefined : nodes[closest];
  };
}

// Reserve small screen-space cells so label placement stays bounded on dense graphs.
export function labelGrid(width: number, height: number) {
  const columns = Math.ceil(width / 6);
  const cells = new Uint8Array(columns * Math.ceil(height / 6));
  return (x: number, y: number, w: number, h: number, force = false) => {
    const left = Math.max(0, Math.floor(x / 6));
    const right = Math.min(columns, Math.ceil((x + w) / 6));
    const top = Math.max(0, Math.floor(y / 6));
    const bottom = Math.ceil(Math.min(height, y + h) / 6);
    if (!force) {
      if (x < 2 || y < 2 || x + w > width - 2 || y + h > height - 2) return false;
      for (let row = top; row < bottom; row++)
        for (let col = left; col < right; col++) if (cells[row * columns + col]) return false;
    }
    for (let row = top; row < bottom; row++)
      cells.fill(1, row * columns + left, row * columns + right);
    return true;
  };
}

function measure(ctx: CanvasRenderingContext2D, node: GraphPoint, limit: number) {
  const points = Array.from(node.label.slice(0, 160));
  let label = points.slice(0, limit).join("");
  if (label.length < node.label.length) label += "…";
  return { label, width: Math.ceil(ctx.measureText(label).width) };
}

const dimAll = Symbol("dim");

type Scene = {
  canvas: HTMLCanvasElement;
  palette: ReturnType<typeof graphPalette>;
  nodes: GraphPoint[];
  links: GraphLine[];
  transform: ViewTransform;
};

export function drawGraph(
  { canvas, palette, nodes, links, transform }: Scene,
  {
    hover,
    neighbors,
    backdrop,
    animating = false,
    ctx = canvas.getContext("2d"),
  }: {
    hover?: string | typeof dimAll;
    neighbors?: Set<string>;
    backdrop?: HTMLCanvasElement | null;
    animating?: boolean;
    ctx?: CanvasRenderingContext2D | null;
  },
) {
  if (!ctx) return;
  const { k, x: dx, y: dy } = transform;
  const width = canvas.clientWidth,
    height = canvas.clientHeight;
  const dpr = window.devicePixelRatio || 1;
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, canvas.width / dpr, canvas.height / dpr);
  if (backdrop) ctx.drawImage(backdrop, 0, 0, canvas.width / dpr, canvas.height / dpr);
  const color = (node: GraphPoint) =>
    node.isProtected
      ? palette.muted
      : node.group < 0
        ? palette.isolated
        : palette.groups[node.group % palette.groups.length];
  const reserve = labelGrid(width, height);
  reserve(width - 254, height - 68, 254, 68, true);
  const dense = nodes.length * 3200 > width * height && k < 0.5;

  // Batch visible edges by stroke color and line state so large graphs avoid
  // issuing one GPU stroke call per edge.
  type EdgeBatch = { stroke: string; width: number; alpha: number; coords: number[] };
  const batches = new Map<string, EdgeBatch>();
  for (const { source, target } of links) {
    const active = Boolean(hover && (source.id === hover || target.id === hover));
    if (backdrop && !active) continue;
    const x = source.x * k + dx,
      y = source.y * k + dy;
    const u = target.x * k + dx,
      v = target.y * k + dy;
    if (
      Math.max(x, u) < 0 ||
      Math.min(x, u) > width ||
      Math.max(y, v) < 0 ||
      Math.min(y, v) > height
    )
      continue;
    const alpha = active ? 0.88 : hover ? 0.11 : 0.45;
    const stroke = active || source.group === target.group ? color(source) : palette.line;
    const lineWidth = active ? 2 : 1.25;
    const batchKey = `${active ? 1 : 0}|${stroke}`;
    let batch = batches.get(batchKey);
    if (!batch) {
      batch = { stroke, width: lineWidth, alpha, coords: [] };
      batches.set(batchKey, batch);
    }
    batch.coords.push(x, y, (x + u) / 2 + (v - y) * 0.07, (y + v) / 2 - (u - x) * 0.07, u, v);
  }
  for (const batch of batches.values()) {
    ctx.globalAlpha = batch.alpha;
    ctx.strokeStyle = batch.stroke;
    ctx.lineWidth = batch.width;
    ctx.beginPath();
    const { coords } = batch;
    for (let i = 0; i < coords.length; i += 6) {
      ctx.moveTo(coords[i], coords[i + 1]);
      ctx.quadraticCurveTo(coords[i + 2], coords[i + 3], coords[i + 4], coords[i + 5]);
    }
    ctx.stroke();
  }

  const labels: GraphPoint[] = [];
  for (const node of nodes) {
    const x = node.x * k + dx,
      y = node.y * k + dy;
    if (x < -24 || y < -24 || x > width + 24 || y > height + 24) continue;
    const radius = screenRadius(node, k);
    const active = node.id === hover,
      related = neighbors?.has(node.id);
    const dim = hover && !active && !related;
    reserve(x - radius, y - radius, 2 * radius, 2 * radius, true);
    if (backdrop && dim) continue;
    const fill = color(node);
    const hub = node.degree >= 3;
    if (!dim && (hub || active || related)) {
      ctx.globalAlpha = active ? 0.24 : 0.14;
      ctx.fillStyle = fill;
      ctx.beginPath();
      ctx.arc(x, y, radius + (active ? 7 : 5), 0, 2 * Math.PI);
      ctx.fill();
    }
    ctx.globalAlpha = dim ? 0.22 : 1;
    ctx.fillStyle = fill;
    ctx.strokeStyle = palette.stroke;
    ctx.lineWidth = Math.min(2, radius * 0.33);
    ctx.beginPath();
    ctx.arc(x, y, radius, 0, 2 * Math.PI);
    ctx.fill();
    ctx.stroke();
    if (active) {
      ctx.beginPath();
      ctx.arc(x, y, radius + 5, 0, 2 * Math.PI);
      ctx.strokeStyle = fill;
      ctx.stroke();
    }
    if (active) labels.unshift(node);
    else if (!dim && (related || hub || (!animating && (!dense || !links.length)))) {
      labels.push(node);
    }
  }

  ctx.globalAlpha = 1;
  ctx.textAlign = "center";
  ctx.textBaseline = "middle";
  ctx.lineJoin = "round";
  ctx.lineWidth = 4;
  ctx.strokeStyle = palette.paper;
  const normal = "500 12px " + palette.font;
  const strong = "600 14px " + palette.font;
  let currentFont = "";
  for (const node of labels) {
    const active = node.id === hover;
    const hub = node.degree >= 3;
    const font = active || hub ? strong : normal;
    if (currentFont !== font) {
      currentFont = font;
      ctx.font = font;
    }
    if (node.text?.font !== font) node.text = { ...measure(ctx, node, hub ? 15 : 12), font };
    const { label, width: textWidth } = active
      ? measure(ctx, node, Math.max(5, Math.floor((width - 24) / 15)))
      : node.text;
    const w = textWidth + 8,
      h = hub || active ? 20 : 18;
    const x = node.x * k + dx,
      y = node.y * k + dy;
    const gap = screenRadius(node, k) + (active || hub ? 9 : 6);
    const cx = Math.max(w / 2 + 3, Math.min(width - w / 2 - 3, x));
    const candidates = [
      [cx, y + gap + h / 2],
      [cx, y - gap - h / 2],
      [x + gap + w / 2, y],
      [x - gap - w / 2, y],
    ];
    const position = candidates.find(([px, py]) => reserve(px - w / 2, py - h / 2, w, h));
    if (!position && !active) continue;
    const [px, py] = position ?? [cx, y > height / 2 ? y - gap - h / 2 : y + gap + h / 2];
    if (!position) reserve(px - w / 2, py - h / 2, w, h, true);
    ctx.fillStyle = node.degree || active ? palette.label : palette.muted;
    if (!animating || active) ctx.strokeText(label, px, py);
    ctx.fillText(label, px, py);
  }
}

// Reuse the dimmed geometry between pointer moves. Limit the extra bitmap to
// 16 MiB and discard it on layout, viewport, zoom or theme changes.
export function hoverBackdrop(scene: Scene) {
  const { canvas, nodes } = scene;
  if (nodes.length < 100 || canvas.width * canvas.height > 4_194_304) return null;
  const bitmap = document.createElement("canvas");
  bitmap.width = canvas.width;
  bitmap.height = canvas.height;
  const ctx = bitmap.getContext("2d");
  if (!ctx) return null;
  drawGraph(scene, { hover: dimAll, ctx });
  return bitmap;
}
