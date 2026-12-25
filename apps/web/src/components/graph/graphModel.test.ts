import { describe, expect, it } from "vitest";
import {
  buildAdjacency,
  decorateNodes,
  fitTransform,
  nodeRadius,
  screenToWorld,
} from "./graphModel.js";
import type { GraphEdge } from "@ygdria/contracts";
import { labelGrid } from "./graphCanvas";

const edge = (source: string, target: string): GraphEdge => ({ source, target, kind: "link" });

describe("graphModel", () => {
  // REQ-016
  it("groups linked branches and masks private titles independently of unnamed notes", () => {
    const nodes = ["a", "b", "c", "d", "e", "f", "g", "isolated", "private"].map((id) => ({
      id,
      title: id === "isolated" ? "" : id,
      isProtected: id === "private",
    }));
    const edges = [
      edge("a", "b"),
      edge("a", "c"),
      edge("a", "d"),
      edge("d", "private"),
      edge("e", "f"),
      edge("f", "g"),
    ];
    const view = decorateNodes({ nodes, edges }, "Protected", "Untitled");
    expect(view[0].group).toBe(view[3].group);
    expect(view[4].group).toBe(view[6].group);
    expect(view[4].group).not.toBe(view[0].group);
    expect(view[7]).toMatchObject({ group: -1, label: "Untitled" });
    expect(view[8]).toMatchObject({ group: view[0].group, label: "Protected" });
  });

  // REQ-016
  it("keeps labels inside the viewport and clear of occupied nodes and titles", () => {
    const reserve = labelGrid(390, 700);
    reserve(60, 60, 20, 20, true);
    expect(reserve(10, 60, 80, 18)).toBe(false);
    expect(reserve(10, 90, 80, 18)).toBe(true);
    expect(reserve(70, 100, 80, 18)).toBe(false);
    expect(reserve(340, 120, 80, 18)).toBe(false);
    expect(reserve(280, 120, 80, 18)).toBe(true);
  });

  // REQ-016
  it("builds undirected adjacency and treats isolated nodes as empty", () => {
    const adjacency = buildAdjacency([edge("a", "b"), edge("b", "c")]);
    expect([...adjacency.get("b")!].sort()).toEqual(["a", "c"]);
    expect(adjacency.get("a")).toEqual(new Set(["b"]));
    expect(adjacency.get("z")).toBeUndefined();
  });

  // REQ-016
  it("scales node radius by degree with a cap", () => {
    expect(nodeRadius(0)).toBe(3.5);
    expect(nodeRadius(10)).toBeGreaterThan(nodeRadius(1));
    expect(nodeRadius(400)).toBe(14);
  });

  // REQ-016
  it("maps screen coordinates back to the zoomed and translated graph", () => {
    const transform = { x: 120, y: -40, k: 1.5 };
    expect(screenToWorld({ x: 135, y: -70 }, transform)).toEqual({ x: 10, y: -20 });
  });

  // REQ-016
  it("fits a point cloud inside the viewport with padding", () => {
    const transform = fitTransform(
      [
        { x: 0, y: 0 },
        { x: 100, y: 50 },
      ],
      { width: 400, height: 300 },
      50,
    );
    expect(transform).toEqual({ x: 100, y: 100, k: 2 });
    expect(screenToWorld({ x: 100, y: 100 }, transform)).toEqual({ x: 0, y: 0 });
    expect(screenToWorld({ x: 300, y: 200 }, transform)).toEqual({ x: 100, y: 50 });
  });

  // REQ-016
  it("returns a centered identity transform for an empty graph", () => {
    expect(fitTransform([], { width: 400, height: 300 })).toEqual({ x: 200, y: 150, k: 1 });
  });
});
