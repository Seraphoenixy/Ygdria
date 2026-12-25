import { useEffect, useState, type ComponentPropsWithoutRef, type CSSProperties } from "react";
import {
  clampInspectorPanelWidth,
  clampTreePanelWidth,
  defaultInspectorPanelWidth,
  defaultTreePanelWidth,
  fitPanelWidthsToViewport,
  INSPECTOR_DRAWER_BREAKPOINT,
  INSPECTOR_PANEL_MIN_WIDTH,
  TREE_PANEL_MIN_WIDTH,
} from "./panelLayout";
import { t, type Locale } from "./i18n";

type Side = "tree" | "inspector";

type FrameProps = ComponentPropsWithoutRef<"main"> & {
  locale: Locale;
  treeCollapsed: boolean;
  inspectorCollapsed: boolean;
  hasWindowControls: boolean;
  widthKeys?: Record<Side, string>;
};

function readWidth(key?: string) {
  if (!key) return;
  const value = Number(localStorage.getItem(key));
  return Number.isInteger(value) && value > 0 ? value : undefined;
}

export function WorkspaceFrame({
  locale,
  treeCollapsed,
  inspectorCollapsed,
  hasWindowControls,
  widthKeys,
  children,
  style,
  className,
  ...props
}: FrameProps) {
  const [viewport, setViewport] = useState(() => window.innerWidth);
  const [preferred, setPreferred] = useState(() => ({
    tree: readWidth(widthKeys?.tree),
    inspector: readWidth(widthKeys?.inspector),
  }));
  const [preview, setPreview] = useState<{ side: Side; width: number }>();
  useEffect(() => {
    const resize = () => setViewport(window.innerWidth);
    window.addEventListener("resize", resize);
    return () => window.removeEventListener("resize", resize);
  }, []);

  useEffect(() => {
    setPreview(undefined);
  }, [treeCollapsed, inspectorCollapsed, viewport]);
  const tree = preferred.tree ?? defaultTreePanelWidth(viewport);
  const fitted = fitPanelWidthsToViewport({
    viewportWidth: viewport,
    treeWidth: tree,
    inspectorWidth:
      preferred.inspector ?? defaultInspectorPanelWidth(viewport, treeCollapsed ? 0 : tree),
    treeCollapsed,
    inspectorVisible: !inspectorCollapsed,
  });
  const treeWidth = preview?.side === "tree" ? preview.width : fitted.treeWidth;
  const inspectorWidth = preview?.side === "inspector" ? preview.width : fitted.inspectorWidth;

  function separator(side: Side) {
    const left = side === "tree";
    const clamp = left
      ? (value: number) =>
          clampTreePanelWidth(value, viewport, inspectorCollapsed ? 0 : fitted.inspectorWidth)
      : (value: number) =>
          clampInspectorPanelWidth(value, viewport, treeCollapsed ? 0 : fitted.treeWidth);
    return (
      <PanelSeparator
        key={side}
        side={side}
        label={t(locale, left ? "treePanelWidth" : "outlinePanelWidth")}
        title={t(locale, "panelResizeHint")}
        width={left ? treeWidth : inspectorWidth}
        min={left ? TREE_PANEL_MIN_WIDTH : INSPECTOR_PANEL_MIN_WIDTH}
        max={clamp(Infinity)}
        onPreview={(width) => setPreview(width === undefined ? undefined : { side, width })}
        onCommit={(width) => {
          const key = widthKeys?.[side];
          if (key) {
            if (width === undefined) localStorage.removeItem(key);
            else localStorage.setItem(key, String(width));
          }
          setPreferred((previous) => ({ ...previous, [side]: width }));
        }}
      />
    );
  }

  return (
    <main
      {...props}
      className={[
        className,
        treeCollapsed && "tree-panel-collapsed",
        inspectorCollapsed && "inspector-panel-collapsed",
        hasWindowControls && "desktop-window-content",
      ]
        .filter(Boolean)
        .join(" ")}
      style={
        {
          ...style,
          "--tree-panel-width": `${treeWidth}px`,
          "--inspector-panel-width": `${inspectorWidth}px`,
        } as CSSProperties
      }
    >
      {children}
      {!treeCollapsed && separator("tree")}
      {!inspectorCollapsed && viewport > INSPECTOR_DRAWER_BREAKPOINT && separator("inspector")}
    </main>
  );
}

function PanelSeparator({
  side,
  label,
  title,
  width,
  min,
  max,
  onPreview,
  onCommit,
}: {
  side: Side;
  label: string;
  title: string;
  width: number;
  min: number;
  max: number;
  onPreview: (width?: number) => void;
  onCommit: (width?: number) => void;
}) {
  const [drag, setDrag] = useState<{ id: number; x: number; width: number }>();
  const direction = side === "tree" ? 1 : -1;
  const clamp = (value: number) => Math.min(max, Math.max(min, Math.round(value)));
  const offset = (x: number) => (drag ? clamp(drag.width + (x - drag.x) * direction) : width);
  const cancel = () => {
    setDrag(undefined);
    onPreview();
  };
  return (
    <div
      className={side === "tree" ? "sidebar-resizer" : "inspector-resizer"}
      role="separator"
      tabIndex={0}
      aria-orientation="vertical"
      aria-label={label}
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuenow={width}
      title={title}
      data-dragging={drag ? "" : undefined}
      onPointerDown={(event) => {
        if (event.button !== 0 || drag) return;
        event.preventDefault();
        event.currentTarget.setPointerCapture(event.pointerId);
        setDrag({ id: event.pointerId, x: event.clientX, width });
      }}
      onPointerMove={(event) => {
        if (drag && drag.id === event.pointerId) onPreview(offset(event.clientX));
      }}
      onPointerUp={(event) => {
        if (!drag || drag.id !== event.pointerId) return;
        const next = offset(event.clientX);
        if (next !== drag.width) onCommit(next);
        cancel();
      }}
      onPointerCancel={(event) => {
        if (drag?.id === event.pointerId) cancel();
      }}
      onLostPointerCapture={(event) => {
        if (drag?.id === event.pointerId) cancel();
      }}
      onDoubleClick={() => onCommit()}
      onKeyDown={(event) => {
        if (drag || event.altKey || event.ctrlKey || event.metaKey) return;
        if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
        event.preventDefault();
        const next = clamp(width + (event.key === "ArrowRight" ? 8 : -8) * direction);
        if (next !== width) onCommit(next);
      }}
    />
  );
}
