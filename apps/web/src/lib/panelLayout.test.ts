import { describe, expect, it } from "vitest";
import {
  DOCUMENT_MIN_WIDTH,
  INSPECTOR_PANEL_DEFAULT_MAX_WIDTH,
  INSPECTOR_PANEL_MIN_WIDTH,
  RAIL_WIDTH,
  TREE_PANEL_MAX_WIDTH,
  TREE_PANEL_MIN_WIDTH,
  clampInspectorPanelWidth,
  clampTreePanelWidth,
  defaultInspectorPanelWidth,
  defaultTreePanelWidth,
  fitPanelWidthsToViewport,
} from "@ygdria/workspace-ui/panelLayout";

describe("panelLayout", () => {
  // REQ-085、REQ-162
  it("computes viewport-proportional default widths for desktop resolutions", () => {
    expect(defaultTreePanelWidth(1024)).toBe(TREE_PANEL_MIN_WIDTH);
    expect(defaultInspectorPanelWidth(1024, 220)).toBe(INSPECTOR_PANEL_MIN_WIDTH);

    expect(defaultTreePanelWidth(1440)).toBe(288);
    expect(defaultInspectorPanelWidth(1440, 288)).toBe(245);

    expect(defaultTreePanelWidth(1920)).toBe(384);
    expect(defaultInspectorPanelWidth(1920, 384)).toBe(326);

    expect(defaultTreePanelWidth(2560)).toBe(TREE_PANEL_MAX_WIDTH);
    expect(defaultInspectorPanelWidth(2560, 420)).toBe(INSPECTOR_PANEL_DEFAULT_MAX_WIDTH);
  });

  // REQ-085、REQ-162
  it("clamps dragged widths to preserve DOCUMENT_MIN_WIDTH", () => {
    // Viewport 1000 - 48 rail - 420 doc = 532 total panel budget.
    // With tree at 260, inspector cannot exceed 532 - 260 = 272.
    expect(clampInspectorPanelWidth(400, 1000, 260)).toBe(272);
    // With inspector at 260, tree cannot exceed 532 - 260 = 272.
    expect(clampTreePanelWidth(400, 1000, 260)).toBe(272);
  });

  // REQ-085、REQ-162
  it("ignores inspector width when viewport is at or below the drawer breakpoint", () => {
    expect(clampTreePanelWidth(420, 880, 300)).toBe(412); // 880 - 48 - 420 = 412
  });

  // REQ-162
  it("shrinks manually widened panels proportionally when the window narrows", () => {
    const fitted = fitPanelWidthsToViewport({
      viewportWidth: 1100,
      treeWidth: 420,
      inspectorWidth: 420,
      treeCollapsed: false,
      inspectorVisible: true,
    });

    expect(fitted.treeWidth).toBeGreaterThanOrEqual(TREE_PANEL_MIN_WIDTH);
    expect(fitted.inspectorWidth).toBeGreaterThanOrEqual(INSPECTOR_PANEL_MIN_WIDTH);
    expect(fitted.treeWidth + fitted.inspectorWidth + RAIL_WIDTH).toBeLessThanOrEqual(
      1100 - DOCUMENT_MIN_WIDTH,
    );
  });

  // REQ-085、REQ-162
  it("keeps a single expanded panel wider when the opposite panel is collapsed", () => {
    const fitted = fitPanelWidthsToViewport({
      viewportWidth: 1000,
      treeWidth: 420,
      inspectorWidth: 320,
      treeCollapsed: false,
      inspectorVisible: false,
    });

    expect(fitted.treeWidth).toBe(420);
    expect(fitted.inspectorWidth).toBe(320);
  });
});
