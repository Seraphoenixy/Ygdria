import type { LayoutData, LayoutLoaderDefinition, MermaidConfig } from "mermaid";
import elkLayouts from "@mermaid-js/layout-elk";
import type { DiagramMode } from "../code-block-host.js";
import { compactDecision, isDecision } from "./decision.js";
import { layoutForest, markCrossings, refineLayout } from "./flowLayout.js";
import { analyzeEdges, layoutForward, layoutWithReturns } from "./flowRoutes.js";
import { straighten } from "./straighten.js";

let sequence = 0;

let mermaidModule: Promise<typeof import("mermaid")> | undefined;
function loadMermaid() {
  return (mermaidModule ??= import("mermaid")
    .then((module) => {
      module.default.startOnLoad = false;
      module.default.registerLayoutLoaders(layouts);
      return module;
    })
    .catch((error) => {
      mermaidModule = undefined;
      throw error;
    }));
}

const elk = elkLayouts.find((layout) => layout.name === "elk");
let elkModule: ReturnType<LayoutLoaderDefinition["loader"]> | undefined;
function loadLayout(layout: LayoutLoaderDefinition) {
  if (layout !== elk) return layout.loader();
  return (elkModule ??= layout.loader().catch((error) => {
    elkModule = undefined;
    throw error;
  }));
}

function preloadLayout(code?: string) {
  if (elk && (code === undefined || /^[ \t]*(?:flowchart|graph)\b/m.test(code)))
    return loadLayout(elk);
}

// 预加载只请求模块，不触发绘制。
export async function preloadDiagram(code?: string) {
  await Promise.allSettled([loadMermaid(), preloadLayout(code)]);
}

// 首图和挂载后的视图共用任务。预绘制失败由视图按正常路径处理。
export function prepareDiagram(code: string, scope: object) {
  const controller = new AbortController();
  const theme = document.documentElement.dataset.theme ?? "light";
  const result = renderDiagram(code, theme, scope, controller.signal, "reader");
  if ("then" in result) void result.catch(() => undefined);
  return () => controller.abort();
}

const layouts: LayoutLoaderDefinition[] = elkLayouts.map((layout) => ({
  ...layout,
  async loader() {
    const engine = (await loadLayout(
      layout,
    )) as typeof import("@mermaid-js/layout-elk/dist/render.js");
    const { createCommonLayoutRenderer, defaultMeasureLayout } = await loadMermaid();
    return {
      render(data, svg, helpers, options) {
        const { config } = data;
        const canCustomize =
          layout.name === "elk" &&
          data.type === "flowchart-elk" &&
          typeof engine.runElkLayoutCore === "function" &&
          typeof engine.prepareLayoutForElk === "function";
        const decisions = canCustomize ? data.nodes.filter(isDecision) : [];
        const flat =
          canCustomize &&
          !data.nodes.some((n) => n.isGroup) &&
          !data.edges.some((e) => e.start === e.end);
        const routing = config.elk?.mergeEdges
          ? analyzeEdges(
              data.edges,
              data.nodes.map((n) => n.id),
            )
          : undefined;
        if (!canCustomize && !routing?.needsSeparateEdges)
          return engine.render(data, svg, helpers, options);
        const separate = {
          ...config,
          elk: { ...config.elk, mergeEdges: false, cycleBreakingStrategy: "MODEL_ORDER" as const },
        };
        const returns =
          flat && routing?.returns.size && !routing.parallel ? routing.returns : undefined;
        if (routing?.needsSeparateEdges && !returns) data.config = separate;
        if (!canCustomize) return engine.render(data, svg, helpers, options);
        const render = createCommonLayoutRenderer({
          prepareLayout: engine.prepareLayoutForElk,
          async measureLayout(graph, context) {
            const measure = await defaultMeasureLayout(graph, context);
            for (const node of decisions)
              compactDecision(node, measure.nodeElements.get(node.id)?.node());
            return measure;
          },
          async runLayoutCore(graph, context) {
            const run = (g: LayoutData) => engine.runElkLayoutCore(g, context);
            const simple =
              canCustomize &&
              !graph.nodes.some((n) => n.isGroup) &&
              !graph.edges.some(
                (e) => e.thickness === "invisible" || (e.minlen ?? e.length ?? 1) > 1,
              );
            const auto = flat && simple;
            if (
              auto &&
              !routing?.needsSeparateEdges &&
              (layoutForest(graph) || layoutForward(graph))
            )
              return;
            if (!returns || !(await layoutWithReturns(graph, returns, run))) {
              if (returns) graph.config = separate;
              await run(graph);
              if (auto) await refineLayout(graph, run);
            }
            straighten(graph, simple && !routing?.parallel);
          },
          paintOptions: { skipIntersect: true },
        });
        return render(data, svg, helpers, options);
      },
    };
  },
}));

function palette() {
  const styles = getComputedStyle(document.documentElement);
  const token = (name: string) => styles.getPropertyValue("--" + name).trim();
  return {
    fontFamily: token("font-sans"),
    surface: token("color-surface"),
    panel: token("color-surface-2"),
    text: token("color-fg"),
    muted: token("color-fg-muted"),
    border: token("color-border"),
    borderStrong: token("color-border-strong"),
    outline: token("graph-line"),
  };
}
type Palette = ReturnType<typeof palette>;

function config(p: Palette, dark: boolean): MermaidConfig {
  return {
    startOnLoad: false,
    securityLevel: "strict",
    suppressErrorRendering: true,
    theme: "base",
    htmlLabels: false,
    fontFamily: p.fontFamily,
    flowchart: {
      defaultRenderer: "elk",
      curve: "rounded",
      padding: 12,
      wrappingWidth: 320,
      subGraphTitleMargin: { top: 10, bottom: 10 },
    },
    elk: { mergeEdges: true, keepEntryNodeOnTop: true },
    themeVariables: {
      darkMode: dark,
      fontFamily: p.fontFamily,
      fontSize: "16px",
      background: p.surface,
      textColor: p.text,
      lineColor: p.muted,
      primaryColor: p.surface,
      primaryBorderColor: p.outline,
      primaryTextColor: p.text,
      secondaryColor: p.panel,
      secondaryTextColor: p.text,
      secondaryBorderColor: p.border,
      tertiaryColor: p.panel,
      tertiaryTextColor: p.text,
      tertiaryBorderColor: p.border,
      clusterBkg: p.panel,
      clusterBorder: p.border,
      titleColor: p.text,
      edgeLabelBackground: p.surface,
      actorBkg: p.panel,
      actorTextColor: p.text,
      actorBorder: p.outline,
      actorLineColor: p.border,
      signalColor: p.muted,
      signalTextColor: p.text,
      noteBkgColor: p.panel,
      noteBorderColor: p.border,
      noteTextColor: p.text,
      labelBoxBkgColor: p.panel,
      labelBoxBorderColor: p.border,
      labelTextColor: p.text,
      loopTextColor: p.text,
      activationBkgColor: p.panel,
      activationBorderColor: p.muted,
    },
    sequence: {
      actorFontFamily: p.fontFamily,
      noteFontFamily: p.fontFamily,
      messageFontFamily: p.fontFamily,
      actorFontWeight: 600,
      actorFontSize: 15,
      messageFontSize: 15,
      noteFontSize: 15,
      noteFontWeight: 550,
    },
    themeCSS: `
      .cluster-label tspan {font-weight:600}
      .node.default > .label-container {stroke-width:1.25px}
      .flowchart-link.edge-thickness-normal {stroke-width:1.5px;stroke-linecap:round;stroke-linejoin:round}
      .flowchart-link.edge-pattern-dotted {stroke-dasharray:4 5}
      .edgeLabel rect.background {opacity:1}
      .actor-line {stroke-dasharray:5 5;stroke-width:1.4px}
      .messageText {paint-order:stroke;stroke:${p.surface};stroke-width:4px;stroke-linejoin:round}
      .messageLine0,.messageLine1 {stroke-width:1.4px}
      .noteText {font-weight:550}
    `,
  };
}

const translation = /translate\(([-.\d]+)[, ]+([-.\d]+)/;
type Point = { x: number; y: number };

// ELK 的 data-points 保留了转角圆滑处理前的坐标，标签和分组标题只读取这些坐标。
function edgePoints(path: Element): Point[] {
  try {
    const points: unknown = JSON.parse(atob(path.getAttribute("data-points") ?? ""));
    if (
      Array.isArray(points) &&
      points.every((p) => Number.isFinite(p?.x) && Number.isFinite(p?.y))
    )
      return points;
  } catch {
    // 缺少可用坐标时保留原始标签位置。
  }
  return [];
}

function verticalSegments(root: Element) {
  const lines: { x: number; top: number; bottom: number }[] = [];
  for (const path of root.querySelectorAll("path.flowchart-link[data-points]")) {
    const points = edgePoints(path);
    for (let i = 1; i < points.length; i++) {
      const a = points[i - 1],
        b = points[i];
      if (a.x === b.x) lines.push({ x: a.x, top: Math.min(a.y, b.y), bottom: Math.max(a.y, b.y) });
    }
  }
  return lines;
}

// 只校正横线上标签内容的垂直对齐，保留 ELK 的标签锚点、折点和端点。
function alignEdgeLabels(root: Element) {
  const paths = new Map(
    Array.from(
      root.querySelectorAll<SVGPathElement>("path.flowchart-link[data-id]"),
      (path) => [path.dataset.id, path] as const,
    ),
  );
  for (const label of root.querySelectorAll<SVGGElement>(".edgeLabel > .label[data-id]")) {
    const path = paths.get(label.dataset.id);
    const anchor = label.parentElement?.getAttribute("transform")?.match(translation);
    const box = label.querySelector<SVGRectElement>("rect.background[width]");
    if (!path || !anchor || !box || !label.querySelector("text")) continue;
    const x = Number(anchor[1]),
      y = Number(anchor[2]);
    const halfWidth = Number(box.getAttribute("width")) / 2;
    const halfHeight = Number(box.getAttribute("height")) / 2;
    const points = edgePoints(path);
    for (let i = 1; i < points.length; i++) {
      const a = points[i - 1],
        b = points[i];
      if (a.y !== b.y || Math.abs(a.y - y) > halfHeight) continue;
      if (Math.min(a.x, b.x) + halfWidth > x || Math.max(a.x, b.x) - halfWidth < x) continue;
      box.parentElement?.style.setProperty("translate", `0 ${a.y - y}px`);
      break;
    }
  }
}

// 穿过分组上边界的连接线可能与居中的标题重合。将标题移至同一行的空白区。
function placeTitle(rect: SVGRectElement, lines: ReturnType<typeof verticalSegments>) {
  const title = rect.parentElement?.querySelector(".cluster-label");
  const origin = title?.getAttribute("transform")?.match(translation);
  if (!title || !origin) return;
  const left = Number(rect.getAttribute("x")),
    right = left + Number(rect.getAttribute("width"));
  const x = Number(origin[1]),
    y = Number(origin[2]);
  const width = left + right - 2 * x;
  if (width <= 0) return;
  const wires = lines
    .filter((l) => l.top < y + 19 && l.bottom > y && l.x > left && l.x < right)
    .map((l) => l.x)
    .sort((a, b) => a - b);
  if (!wires.some((w) => w > x - 6 && w < x + width + 6)) return;
  const edges = [left, ...wires, right];
  let start = left,
    space = 0;
  for (let i = 1; i < edges.length; i++) {
    const gap = edges[i] - edges[i - 1];
    if (gap > space) {
      space = gap;
      start = edges[i - 1];
    }
  }
  const scale = Math.min(1, (space - 18) / width);
  if (scale < 0.7) return;
  const position = start + (space - width * scale) / 2;
  title.setAttribute("transform", `translate(${position},${y + 9 * (1 - scale)}) scale(${scale})`);
}

// 字体和线条样式在 Mermaid 完成测量与布线后应用，避免字重改变节点尺寸和换行。
function finishDiagram(root: Element, p: Palette) {
  const flow = root.classList.contains("flowchart");
  if (!flow && root.getAttribute("aria-roledescription") !== "sequence") return;
  if (flow) alignEdgeLabels(root);
  const border = `color-mix(in srgb, ${p.borderStrong} 65%, ${p.outline})`;
  const ink = `color-mix(in srgb, ${p.muted} 72%, ${p.text})`;
  const scope = /^diagram\d+$/.test(root.id) ? `#${root.id}` : ":root";
  const style = root.ownerDocument.createElementNS("http://www.w3.org/2000/svg", "style");
  style.textContent = flow
    ? `
    ${scope} g[class="node default"] > .label-container:not(g),
    ${scope} g[class="node default"] > g.label-container > path[fill="none"] {
      stroke:${border}; stroke-width:1.35px;
    }
    ${scope} g[class="node default"] .label tspan.row:first-child .text-inner-tspan {
      font-size:16px; font-weight:600;
    }
    ${scope} g[class="node default"] .label tspan.row:not(:first-child) .text-inner-tspan {
      font-size:14px; fill:${ink};
    }
    ${scope} .edgeLabel rect.background {
      fill:${p.surface}; stroke:${p.border}; stroke-width:1px; rx:6px; ry:6px;
    }
    ${scope} .edgeLabel .text-inner-tspan {font-size:14px; font-weight:500; fill:${ink}}
    ${scope} path.flowchart-link.edge-pattern-dotted {stroke-dasharray:5 4; stroke-linecap:butt}
    ${scope} .marker path.arrowMarkerPath {stroke-linejoin:round}
    ${scope} .marker[id$="-pointEnd"] path, ${scope} .marker[id$="-pointStart"] path {stroke:none}
  `
    : `
    ${scope} rect.actor {stroke:${border}; stroke-width:1.35px}
    ${scope} [id$="-arrowhead"] path {stroke:none}
    ${scope} .actor-line {stroke:${border}; stroke-dasharray:4 5; stroke-width:1px}
    ${scope} text.messageText {font-size:15px!important; fill:${p.text}; stroke-width:6px}
    ${scope} .messageLine0, ${scope} .messageLine1 {stroke-width:1.5px}
    ${scope} .messageLine1 {stroke-dasharray:5 4!important}
  `;
  root.append(style);

  // 保留箭头尖端与连线路径的相对位置。圆点、叉号及其他特殊标记沿用原定义。
  for (const marker of root.querySelectorAll("marker")) {
    const start = marker.id.endsWith("-pointStart");
    if (
      flow &&
      (start || marker.id.endsWith("-pointEnd")) &&
      marker.getAttribute("viewBox") === "0 0 10 10"
    ) {
      const offset = start ? 0 : 10;
      const ref = Number(marker.getAttribute("refX"));
      const width = Number(marker.getAttribute("markerWidth"));
      marker.setAttribute("refX", String(offset + ((ref - offset) * width) / 10));
    } else if (!flow && marker.id.endsWith("-arrowhead")) {
      marker.setAttribute("viewBox", "0 0 10 10");
    } else continue;
    marker.setAttribute("markerWidth", "10");
    marker.setAttribute("markerHeight", "10");
  }
}

// 只有排版连接的分层图按行对齐。并列分组保留原来的分栏和顺序。
function alignLayers(root: Element) {
  if (
    !root.classList.contains("flowchart") ||
    !root.querySelector("path.edge-thickness-invisible") ||
    root.querySelector("path[data-edge]:not(.edge-thickness-invisible)")
  )
    return;
  const layers = [];
  const groups = root.querySelectorAll("g.nodes > g.root");
  if (groups.length < 2 || groups.length !== root.querySelectorAll("g.cluster").length) return;
  let count = 0;
  for (const group of groups) {
    const origin = group.getAttribute("transform")?.match(translation);
    const rect = group.querySelector("g.cluster > rect");
    const title = group.querySelector("g.cluster-label");
    const label = title?.getAttribute("transform")?.match(translation);
    if (!origin || !rect || !title || !label || group.querySelector("g.root")) return;
    const x = Number(origin[1]);
    const left = x + Number(rect.getAttribute("x"));
    const top = Number(origin[2]) + Number(rect.getAttribute("y"));
    const right = left + Number(rect.getAttribute("width"));
    const bottom = top + Number(rect.getAttribute("height"));
    if (!(left < right && top < bottom)) return;
    const rows = new Map<string, { node: Element; box: Element; center: number }[]>();
    for (const node of group.querySelectorAll("g.node")) {
      const pos = node.getAttribute("transform")?.match(translation);
      const box = node.querySelector("rect.label-container");
      if (!pos || !box) return;
      const row = rows.get(pos[2]) ?? [];
      row.push({ node, box, center: Number(pos[1]) });
      rows.set(pos[2], row);
      count++;
    }
    if (!rows.size) return;
    layers.push({ rows, rect, title, label, x, left, top, right, bottom });
  }
  if (count !== root.querySelectorAll("g.node").length) return;
  const left = Math.min(...layers.map((l) => l.left));
  const right = Math.max(...layers.map((l) => l.right));
  for (const layer of layers) {
    if (layers.some((l) => l !== layer && l.bottom > layer.top && l.top < layer.bottom)) continue;
    const { rows, rect, title, label, x } = layer;
    const shift = (left + right - layer.left - layer.right) / 2;
    rect.setAttribute("x", String(left - x));
    rect.setAttribute("width", String(right - left));
    title.setAttribute("transform", `translate(${Number(label[1]) + shift},${label[2]})`);

    for (const [y, row] of rows) {
      const width = (right - left - 32 - 12 * (row.length - 1)) / row.length;
      if (row.some(({ box }) => Number(box.getAttribute("width")) > width)) continue;
      row.sort((a, b) => a.center - b.center);
      row.forEach(({ node, box }, i) => {
        const center = left - x + 16 + width / 2 + i * (width + 12);
        node.setAttribute("transform", `translate(${center},${y})`);
        box.setAttribute("x", String(-width / 2));
        box.setAttribute("width", String(width));
      });
    }
  }
}

export function styleDiagram(svg: string, colors: Palette) {
  const xml = new DOMParser().parseFromString(svg, "image/svg+xml");
  const root = xml.documentElement;
  if (root.localName !== "svg") throw new Error("Invalid SVG");
  const clusters = root.querySelectorAll<SVGRectElement>("g.cluster > rect");
  if (clusters.length) {
    const lines = verticalSegments(root);
    for (const rect of clusters) placeTitle(rect, lines);
    alignLayers(root);
  } else if (root.classList.contains("flowchart")) {
    const paths = root.querySelectorAll("path.flowchart-link[data-points]");
    if (paths.length > 1 && paths.length <= 48)
      markCrossings(new Map(Array.from(paths, (path) => [path, edgePoints(path)])), colors.surface);
  }
  const [, , width, height] = (root.getAttribute("viewBox") ?? "").split(/[ ,]+/).map(Number);
  finishDiagram(root, colors);
  const markup = new XMLSerializer().serializeToString(root);
  return {
    svg: markup,
    width: width || 800,
    height: height || 500,
  };
}

type Preview = ReturnType<typeof styleDiagram>;
type RenderJob = { task: Promise<Preview>; users: Set<AbortSignal> };
type DiagramCache = {
  jobs: Map<string, RenderJob>;
  results: Map<string, Preview>;
  size: number;
};

// 缓存随所属正文或阅读窗口释放。各视图独立管理图片 URL。
const caches = new WeakMap<object, DiagramCache>();
const maxCharacters = 2 * 1024 * 1024;

function remember(cache: DiagramCache, key: string, result: Preview) {
  const size = key.length + result.svg.length;
  if (size > maxCharacters) return;
  for (const [oldKey, old] of cache.results) {
    if (cache.results.size < 12 && cache.size + size <= maxCharacters) break;
    cache.results.delete(oldKey);
    cache.size -= oldKey.length + old.svg.length;
  }
  cache.results.set(key, result);
  cache.size += size;
}

// Mermaid 配置为全局状态。每次绘制前检查是否仍有视图需要该结果。
let pending = Promise.resolve();
let queued = 0;

// 文件选择期间初始化流程图解析器和 ELK。已有正文请求时优先绘制正文。
export async function warmFlowchart(signal: AbortSignal) {
  if (sequence || queued || !elk || signal.aborted) return;
  const [{ default: mermaid }] = await Promise.all([loadMermaid(), loadLayout(elk)]);
  pending = pending
    .then(async () => {
      if (sequence || queued || signal.aborted) return;
      const container = document.createElement("div");
      container.style.cssText = "position:fixed;visibility:hidden;pointer-events:none";
      document.body.append(container);
      try {
        mermaid.initialize(config(palette(), document.documentElement.dataset.theme === "dark"));
        await mermaid.render("diagram" + ++sequence, "flowchart TD\nA -->|1| B", container);
      } finally {
        container.remove();
      }
    })
    .catch(() => undefined);
  return pending;
}

export function renderDiagram(
  code: string,
  theme: string,
  scope: object,
  signal: AbortSignal,
  mode: DiagramMode = "note",
) {
  let cache = caches.get(scope);
  if (!cache) {
    cache = { jobs: new Map(), results: new Map(), size: 0 };
    caches.set(scope, cache);
  }
  const key = theme + "\0" + code;
  const hit = cache.results.get(key);
  if (hit) {
    cache.results.delete(key);
    cache.results.set(key, hit);
    return hit;
  }
  const existing = cache.jobs.get(key);
  if (existing) {
    existing.users.add(signal);
    return existing.task;
  }
  const users = new Set([signal]);
  const check = () => {
    for (const user of users) if (!user.aborted) return;
    throw new DOMException("Diagram no longer visible", "AbortError");
  };
  const yieldBeforeDraw = mode === "note" || queued > 0;
  queued++;
  const task = pending.then(async () => {
    try {
      check();
      // 笔记每次绘制前允许处理输入和取消请求，Reader 仅在队列为空时直接绘制。
      if (yieldBeforeDraw) {
        await new Promise((resolve) => setTimeout(resolve, 0));
        check();
      }
      if (mode === "reader") void preloadLayout(code)?.catch(() => undefined);
      const result = await draw(code, theme, check);
      remember(cache, key, result);
      return result;
    } finally {
      queued--;
      cache.jobs.delete(key);
    }
  });
  cache.jobs.set(key, { task, users });
  pending = task.then(
    () => undefined,
    () => undefined,
  );
  return task;
}

async function draw(code: string, theme: string, check: () => void) {
  const { default: mermaid } = await loadMermaid();
  check();
  const colors = palette();
  mermaid.initialize(config(colors, theme === "dark"));
  const { svg } = await mermaid.render("diagram" + ++sequence, code);
  check();
  return styleDiagram(svg, colors);
}
