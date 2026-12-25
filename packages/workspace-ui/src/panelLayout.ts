export const RAIL_WIDTH = 48;
export const DOCUMENT_MIN_WIDTH = 420;
export const INSPECTOR_DRAWER_BREAKPOINT = 900;

export const TREE_PANEL_MIN_WIDTH = 220;
export const TREE_PANEL_MAX_WIDTH = 420;
export const TREE_PANEL_VIEWPORT_RATIO = 0.2;

export const INSPECTOR_PANEL_MIN_WIDTH = 200;
export const INSPECTOR_PANEL_DEFAULT_MAX_WIDTH = 340;
export const INSPECTOR_PANEL_MAX_WIDTH = 420;
export const INSPECTOR_PANEL_VIEWPORT_RATIO = 0.17;

function clamp(value: number, min: number, max: number): number {
  return Math.round(Math.min(max, Math.max(min, value)));
}

/**
 * Computes the maximum width allowed for one panel so the document column
 * retains at least `DOCUMENT_MIN_WIDTH` after subtracting the fixed rail and
 * the opposite panel's occupied width.
 */
function maxWidthForSide(
  viewportWidth: number,
  occupiedOppositeWidth: number,
  panelMinWidth: number,
  panelMaxWidth: number,
): number {
  const available = viewportWidth - RAIL_WIDTH - DOCUMENT_MIN_WIDTH - occupiedOppositeWidth;
  return Math.min(panelMaxWidth, Math.max(panelMinWidth, available));
}

export function clampTreePanelWidth(
  width: number,
  viewportWidth: number,
  occupiedInspectorWidth: number,
): number {
  const effectiveOccupiedInspector =
    viewportWidth <= INSPECTOR_DRAWER_BREAKPOINT ? 0 : occupiedInspectorWidth;
  const maxWidth = maxWidthForSide(
    viewportWidth,
    effectiveOccupiedInspector,
    TREE_PANEL_MIN_WIDTH,
    TREE_PANEL_MAX_WIDTH,
  );
  return clamp(width, TREE_PANEL_MIN_WIDTH, maxWidth);
}

export function clampInspectorPanelWidth(
  width: number,
  viewportWidth: number,
  occupiedTreeWidth: number,
): number {
  const maxWidth = maxWidthForSide(
    viewportWidth,
    occupiedTreeWidth,
    INSPECTOR_PANEL_MIN_WIDTH,
    INSPECTOR_PANEL_MAX_WIDTH,
  );
  return clamp(width, INSPECTOR_PANEL_MIN_WIDTH, maxWidth);
}

export function defaultTreePanelWidth(viewportWidth: number): number {
  const target = Math.round(viewportWidth * TREE_PANEL_VIEWPORT_RATIO);
  return clamp(target, TREE_PANEL_MIN_WIDTH, TREE_PANEL_MAX_WIDTH);
}

export function defaultInspectorPanelWidth(
  viewportWidth: number,
  occupiedTreeWidth: number = defaultTreePanelWidth(viewportWidth),
): number {
  const target = Math.round(viewportWidth * INSPECTOR_PANEL_VIEWPORT_RATIO);
  const bounded = clamp(target, INSPECTOR_PANEL_MIN_WIDTH, INSPECTOR_PANEL_DEFAULT_MAX_WIDTH);
  return clampInspectorPanelWidth(bounded, viewportWidth, occupiedTreeWidth);
}

export interface FitPanelWidthsInput {
  viewportWidth: number;
  treeWidth: number;
  inspectorWidth: number;
  treeCollapsed: boolean;
  inspectorVisible: boolean;
}

export interface FitPanelWidthsResult {
  treeWidth: number;
  inspectorWidth: number;
}

/**
 * Keeps both panels within the viewport budget so the central document column
 * retains `DOCUMENT_MIN_WIDTH` even after manual resizing followed by window
 * shrinking or expanding a previously collapsed panel.
 */
export function fitPanelWidthsToViewport({
  viewportWidth,
  treeWidth,
  inspectorWidth,
  treeCollapsed,
  inspectorVisible,
}: FitPanelWidthsInput): FitPanelWidthsResult {
  const inlineInspector = inspectorVisible && viewportWidth > INSPECTOR_DRAWER_BREAKPOINT;

  if (treeCollapsed && !inlineInspector) {
    return { treeWidth, inspectorWidth };
  }
  if (!inlineInspector) {
    return {
      treeWidth: clampTreePanelWidth(treeWidth, viewportWidth, 0),
      inspectorWidth,
    };
  }
  if (treeCollapsed) {
    return {
      treeWidth,
      inspectorWidth: clampInspectorPanelWidth(inspectorWidth, viewportWidth, 0),
    };
  }

  let nextTree = clamp(treeWidth, TREE_PANEL_MIN_WIDTH, TREE_PANEL_MAX_WIDTH);
  let nextInspector = clamp(inspectorWidth, INSPECTOR_PANEL_MIN_WIDTH, INSPECTOR_PANEL_MAX_WIDTH);

  const budget = viewportWidth - RAIL_WIDTH - DOCUMENT_MIN_WIDTH;
  if (nextTree + nextInspector <= budget) {
    return { treeWidth: nextTree, inspectorWidth: nextInspector };
  }

  const minSum = TREE_PANEL_MIN_WIDTH + INSPECTOR_PANEL_MIN_WIDTH;
  if (budget <= minSum) {
    return { treeWidth: TREE_PANEL_MIN_WIDTH, inspectorWidth: INSPECTOR_PANEL_MIN_WIDTH };
  }

  const excess = nextTree + nextInspector - budget;
  const treeSlack = nextTree - TREE_PANEL_MIN_WIDTH;
  const inspectorSlack = nextInspector - INSPECTOR_PANEL_MIN_WIDTH;
  const totalSlack = treeSlack + inspectorSlack;

  if (totalSlack > 0) {
    const treeReduction = Math.round((excess * treeSlack) / totalSlack);
    const inspectorReduction = excess - treeReduction;
    nextTree = clamp(nextTree - treeReduction, TREE_PANEL_MIN_WIDTH, TREE_PANEL_MAX_WIDTH);
    nextInspector = clamp(
      nextInspector - inspectorReduction,
      INSPECTOR_PANEL_MIN_WIDTH,
      INSPECTOR_PANEL_MAX_WIDTH,
    );
  }

  return { treeWidth: nextTree, inspectorWidth: nextInspector };
}
