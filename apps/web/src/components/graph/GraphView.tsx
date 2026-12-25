import { useEffect, useMemo, useRef, useState, type PointerEvent, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import {
  Eye,
  EyeOff,
  FileText,
  GitFork,
  Info,
  List,
  Lock,
  Minus,
  Network,
  Plus,
  Scan,
  Shuffle,
  Waypoints,
} from "lucide-react";
import { startLayout, type GraphLayout } from "./graphLayout";
import type { YgdriaClient } from "@ygdria/api-client";
import { t, type Locale } from "@ygdria/workspace-ui/i18n";
import { NoteTreeGraph } from "./NoteTreeGraph";
import {
  buildAdjacency,
  decorateNodes,
  fitTransform,
  screenToWorld,
  type GraphNodeView,
  type ViewTransform,
} from "./graphModel";
import {
  drawGraph,
  graphPalette,
  createHitTest,
  hoverBackdrop,
  type GraphPoint,
  type GraphLine,
} from "./graphCanvas";

type GraphProps = {
  client: YgdriaClient;
  locale: Locale;
  onOpenNote: (noteId: string, placementId?: string) => void;
};

export function GraphView(props: GraphProps) {
  const [tree, setTree] = useState(false);
  const switcher = (
    <div className="graph-modes" role="group" aria-label={t(props.locale, "graphView")}>
      <button className="graph-btn" aria-pressed={!tree} onClick={() => setTree(false)}>
        <GitFork size={16} aria-hidden />
        {t(props.locale, "graphLinks")}
      </button>
      <button className="graph-btn" aria-pressed={tree} onClick={() => setTree(true)}>
        <Network size={16} aria-hidden />
        {t(props.locale, "graphTree")}
      </button>
    </div>
  );
  return tree ? (
    <NoteTreeGraph {...props} switcher={switcher} />
  ) : (
    <LinkGraph {...props} switcher={switcher} />
  );
}

type Drag = {
  pointerId: number;
  node?: GraphPoint;
  startX: number;
  startY: number;
  origin: ViewTransform;
  moved: boolean;
};

function UnlinkedNotes({
  nodes,
  locale,
  onOpenNote,
}: Pick<GraphProps, "locale" | "onOpenNote"> & { nodes: GraphNodeView[] }) {
  const [limit, setLimit] = useState(60);
  return (
    <div className="graph-unlinked">
      <div className="graph-unlinked-intro">
        <GitFork size={24} aria-hidden />
        <span>{t(locale, "graphEmpty")}</span>
      </div>
      <div className="graph-note-list">
        {nodes.slice(0, limit).map((node) => {
          const Icon = node.isProtected ? Lock : FileText;
          return (
            <button key={node.id} onClick={() => onOpenNote(node.id)} title={node.label}>
              <Icon size={16} aria-hidden />
              <span>{node.label}</span>
            </button>
          );
        })}
      </div>
      {nodes.length > limit && (
        <button className="graph-btn" onClick={() => setLimit((current) => current + 60)}>
          {t(locale, "searchMore")}
        </button>
      )}
    </div>
  );
}

function LinkGraph({ client, locale, onOpenNote, switcher }: GraphProps & { switcher: ReactNode }) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const simulation = useRef<GraphLayout | null>(null);
  const pick = useRef<ReturnType<typeof createHitTest> | null>(null);
  const pending = useRef<number | null>(null);
  const needsFit = useRef(true);
  const backdrop = useRef<HTMLCanvasElement | null>(null);
  const settled = useRef(false);
  const nodes = useRef<GraphPoint[]>([]);
  const links = useRef<GraphLine[]>([]);
  const transform = useRef<ViewTransform>({ x: 0, y: 0, k: 1 });
  const autoFit = useRef(true);
  const hover = useRef<string | undefined>(undefined);
  const colors = useRef<ReturnType<typeof graphPalette> | null>(null);
  const drag = useRef<Drag | null>(null);
  const [isolated, setIsolated] = useState<boolean>();
  const [showPoints, setShowPoints] = useState(false);
  const [zoom, setZoom] = useState(100);
  const lastZoomSync = useRef({ percent: 100, time: 0 });
  const [layout, setLayout] = useState(0);
  const { data, isLoading, isError, error } = useQuery({
    queryKey: ["graph"],
    queryFn: () => client.graph(),
    staleTime: 60_000,
  });
  const adjacency = useMemo(() => buildAdjacency(data?.edges ?? []), [data]);
  const allNodes = useMemo(
    () =>
      data
        ? decorateNodes(
            data,
            t(locale, "graphProtectedNode"),
            t(locale, "untitledNote"),
            adjacency,
          ).sort((a, b) => b.degree - a.degree)
        : [],
    [data, locale, adjacency],
  );
  const isolatedCount = allNodes.length - adjacency.size;
  const hasLinks = Boolean(data?.edges.length);
  // Keep connected notes visible when isolated notes dominate the initial fit.
  const showIsolated = !hasLinks || (isolated ?? isolatedCount <= adjacency.size);
  const visible = useMemo(
    () => (showIsolated ? allNodes : allNodes.filter((node) => node.degree)),
    [allNodes, showIsolated],
  );
  const ready = visible.length > 0 && !isError;
  const showCanvas = ready && (hasLinks || showPoints);

  const paint = useRef(() => {});
  const draw = useRef((geometry = true) => {
    if (geometry) {
      pick.current = null;
      backdrop.current = null;
      needsFit.current = true;
    }
    if (pending.current !== null) return;
    pending.current = requestAnimationFrame(() => {
      pending.current = null;
      paint.current();
    });
  });
  paint.current = () => {
    const canvas = canvasRef.current;
    if (!canvas || !colors.current) return;
    if (needsFit.current && autoFit.current && nodes.current.length) {
      pick.current = null;
      const width = canvas.clientWidth;
      const height = Math.max(1, canvas.clientHeight - 52);
      transform.current = fitTransform(
        nodes.current,
        { width, height },
        Math.min(55, width * 0.12, height * 0.15),
      );
      transform.current.y += hasLinks ? 10 : 32;
    }
    needsFit.current = false;
    const percent = Math.round(transform.current.k * 100);
    const now = performance.now();
    const shouldSyncZoom =
      lastZoomSync.current.percent !== percent &&
      (settled.current || now - lastZoomSync.current.time >= 120);
    if (shouldSyncZoom) {
      lastZoomSync.current = { percent, time: now };
      setZoom(percent);
    }
    const scene = {
      canvas,
      palette: colors.current,
      nodes: nodes.current,
      links: links.current,
      transform: transform.current,
    };
    const animating = !settled.current || drag.current !== null;
    if (hover.current && settled.current && !drag.current) {
      backdrop.current ??= hoverBackdrop(scene);
    }
    drawGraph(scene, {
      hover: hover.current,
      neighbors: hover.current ? adjacency.get(hover.current) : undefined,
      backdrop: hover.current ? backdrop.current : null,
      animating,
    });
  };

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !showCanvas) return;
    const resize = () => {
      const dpr = window.devicePixelRatio || 1;
      const width = Math.max(1, Math.round(canvas.clientWidth * dpr));
      const height = Math.max(1, Math.round(canvas.clientHeight * dpr));
      if (canvas.width === width && canvas.height === height) return;
      canvas.width = width;
      canvas.height = height;
      draw.current();
    };
    colors.current = graphPalette(canvas);
    resize();
    const observer = new ResizeObserver(resize);
    observer.observe(canvas);
    const themeObserver = new MutationObserver(() => {
      colors.current = graphPalette(canvas);
      backdrop.current = null;
      draw.current(false);
    });
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["data-theme"],
    });
    return () => {
      if (pending.current !== null) cancelAnimationFrame(pending.current);
      pending.current = null;
      pick.current = null;
      backdrop.current = null;
      observer.disconnect();
      themeObserver.disconnect();
    };
  }, [showCanvas]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!showCanvas || !data || !canvas) return;
    const aspect = Math.min(
      2,
      Math.max(0.55, canvas.clientWidth / Math.max(1, canvas.clientHeight)),
    );
    const columns = Math.max(1, Math.round(Math.sqrt(visible.length * aspect * 0.7)));
    const scale = Math.sqrt(visible.length) * 42;
    const points = visible.map((node, index) => {
      const angle = 2.4 * (node.group < 0 ? index : node.group) + layout * 1.2;
      const distance = node.group < 0 ? scale : Math.sqrt(node.group) * 115;
      const phase = index * 2.4 + layout;
      return {
        ...node,
        index,
        x: hasLinks
          ? (distance * Math.cos(angle) + 48 * Math.cos(phase)) * aspect
          : (index % columns) * 140,
        y: hasLinks
          ? distance * Math.sin(angle) + 48 * Math.sin(phase)
          : Math.floor(index / columns) * 84,
      };
    });
    const index = new Map(points.map((node) => [node.id, node]));
    const lines = data.edges.map((edge) => ({
      source: index.get(edge.source)!,
      target: index.get(edge.target)!,
    }));
    nodes.current = points;
    links.current = lines;
    hover.current = undefined;
    drag.current = null;
    autoFit.current = true;
    settled.current = !hasLinks;
    if (!hasLinks) {
      canvas.setAttribute("aria-busy", "false");
      draw.current();
      return;
    }
    canvas.setAttribute("aria-busy", "true");
    const sim = startLayout({ points, lines, aspect }, (done) => {
      settled.current = done;
      if (done) canvas.setAttribute("aria-busy", "false");
      draw.current();
    });
    simulation.current = sim;
    draw.current();
    return () => {
      sim.stop();
      simulation.current = null;
    };
  }, [data, visible, hasLinks, layout, showCanvas]);

  const fitView = () => {
    autoFit.current = true;
    hover.current = undefined;
    draw.current();
  };

  const zoomAt = (factor: number, pointer?: { x: number; y: number }) => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const center = pointer ?? { x: canvas.clientWidth / 2, y: canvas.clientHeight / 2 };
    const world = screenToWorld(center, transform.current);
    const k = Math.min(Math.max(transform.current.k * factor, 0.05), 4);
    if (k === transform.current.k) return;
    hover.current = undefined;
    autoFit.current = false;
    transform.current = { k, x: center.x - world.x * k, y: center.y - world.y * k };
    draw.current();
  };

  const hitTest = (event: PointerEvent<HTMLCanvasElement>) => {
    const bounds = event.currentTarget.getBoundingClientRect();
    pick.current ??= createHitTest(nodes.current, transform.current);
    return pick.current(
      event.clientX - bounds.left,
      event.clientY - bounds.top,
      event.pointerType === "touch",
    );
  };

  const onPointerMove = (event: PointerEvent<HTMLCanvasElement>) => {
    const action = drag.current;
    if (!action) {
      const node = hitTest(event);
      event.currentTarget.style.cursor = node ? "pointer" : "grab";
      if (node?.id !== hover.current) {
        hover.current = node?.id;
        draw.current(false);
      }
      return;
    }
    if (action.pointerId !== event.pointerId) return;
    const dx = event.clientX - action.startX,
      dy = event.clientY - action.startY;
    if (!action.moved && Math.hypot(dx, dy) < 5) return;
    action.moved = true;
    autoFit.current = false;
    event.currentTarget.style.cursor = "grabbing";
    const { node, origin } = action;
    if (node) {
      const bounds = event.currentTarget.getBoundingClientRect();
      const pointer = screenToWorld(
        { x: event.clientX - bounds.left, y: event.clientY - bounds.top },
        origin,
      );
      node.x = node.fx = pointer.x;
      node.y = node.fy = pointer.y;
      simulation.current?.drag(node, true);
    } else {
      transform.current = { ...origin, x: origin.x + dx, y: origin.y + dy };
    }
    draw.current();
  };

  const finishDrag = (event: PointerEvent<HTMLCanvasElement>) => {
    const action = drag.current;
    if (!action || action.pointerId !== event.pointerId) return;
    drag.current = null;
    event.currentTarget.style.cursor = "grab";
    hover.current = undefined;
    if (action.node) {
      action.node.fx = action.node.fy = undefined;
      if (action.moved) simulation.current?.drag(action.node, false);
      if (!action.moved && event.type === "pointerup") onOpenNote(action.node.id);
    }
    draw.current(false);
  };

  const Visibility = showIsolated ? Eye : EyeOff;
  return (
    <div className="graph-view">
      <div className="graph-header">
        {switcher}
        <span className="graph-stats">
          {isLoading
            ? t(locale, "loading")
            : t(locale, "graphStats", {
                nodes: String(visible.length),
                edges: String(data?.edges.length ?? 0),
              })}
        </span>
        {hasLinks && isolatedCount > 0 && (
          <button
            className="graph-btn graph-isolated"
            aria-pressed={showIsolated}
            onClick={() => setIsolated(!showIsolated)}
          >
            <Visibility size={16} aria-hidden />
            {t(locale, "graphIsolated", { count: String(isolatedCount) })}
          </button>
        )}
        {!hasLinks && ready && (
          <button className="graph-btn graph-isolated" onClick={() => setShowPoints(!showPoints)}>
            {showPoints ? <List size={16} aria-hidden /> : <Waypoints size={16} aria-hidden />}
            {t(locale, showPoints ? "graphList" : "graphPoints")}
          </button>
        )}
      </div>
      {!ready ? (
        <div className="graph-empty">
          <GitFork size={34} aria-hidden />
          <h2>
            {t(locale, isError ? "graphLoadFailed" : isLoading ? "loading" : "graphTreeEmpty")}
          </h2>
          {!isLoading && <p>{isError ? error?.message : t(locale, "graphEmpty")}</p>}
        </div>
      ) : !showCanvas ? (
        <UnlinkedNotes nodes={visible} locale={locale} onOpenNote={onOpenNote} />
      ) : (
        <div className="graph-canvas-wrap">
          <canvas
            ref={canvasRef}
            className="graph-canvas"
            aria-label={t(locale, "graphLinks")}
            onPointerDown={(event) => {
              if (drag.current || event.button !== 0) return;
              event.currentTarget.setPointerCapture(event.pointerId);
              const node = hitTest(event);
              hover.current = node?.id;
              drag.current = {
                node,
                pointerId: event.pointerId,
                startX: event.clientX,
                startY: event.clientY,
                origin: transform.current,
                moved: false,
              };
              draw.current(false);
            }}
            onPointerMove={onPointerMove}
            onPointerUp={finishDrag}
            onPointerCancel={finishDrag}
            onLostPointerCapture={finishDrag}
            onPointerLeave={() => {
              if (!drag.current && hover.current) {
                hover.current = undefined;
                draw.current(false);
              }
            }}
            onWheel={(event) => {
              const bounds = event.currentTarget.getBoundingClientRect();
              zoomAt(Math.exp(-event.deltaY * 0.0015), {
                x: event.clientX - bounds.left,
                y: event.clientY - bounds.top,
              });
            }}
            onDoubleClick={fitView}
          />
          {!hasLinks && (
            <div className="graph-hint">
              <Info size={16} aria-hidden />
              {t(locale, "graphEmpty")}
            </div>
          )}
          <div className="graph-zoom" role="group" aria-label={t(locale, "graphView")}>
            <button
              aria-label={t(locale, "graphZoomOut")}
              title={t(locale, "graphZoomOut")}
              disabled={zoom <= 5}
              onClick={() => zoomAt(1 / 1.25)}
            >
              <Minus size={17} />
            </button>
            <span>{zoom}%</span>
            <button
              aria-label={t(locale, "graphZoomIn")}
              title={t(locale, "graphZoomIn")}
              disabled={zoom >= 400}
              onClick={() => zoomAt(1.25)}
            >
              <Plus size={17} />
            </button>
            <button
              aria-label={t(locale, "graphFit")}
              title={t(locale, "graphFit")}
              onClick={fitView}
            >
              <Scan size={17} />
            </button>
            {hasLinks && (
              <button
                aria-label={t(locale, "graphRelayout")}
                title={t(locale, "graphRelayout")}
                onClick={() => setLayout((value) => value + 1)}
              >
                <Shuffle size={17} />
              </button>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
