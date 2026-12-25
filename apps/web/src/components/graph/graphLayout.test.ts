import { afterEach, expect, it, vi } from "vitest";
import { createHitTest, screenRadius, type GraphPoint } from "./graphCanvas";
import { startLayout } from "./graphLayout";
import type { LayoutFrame } from "./graphSimulation";

function fixture() {
  const points = Array.from(
    { length: 500 },
    (_, index) =>
      ({
        id: "node-" + index,
        label: "title-" + index,
        isProtected: false,
        group: index % 5,
        degree: index % 30,
        index,
        x: (index % 25) * 42 - 511,
        y: Math.floor(index / 25) * 45 - 433,
      }) satisfies GraphPoint,
  );
  return {
    points,
    aspect: 1,
    lines: points.slice(1).map((target, i) => ({ source: points[i], target })),
  };
}

afterEach(() => vi.unstubAllGlobals());

// REQ-016
it("matches nearest visible hit targets across grid boundaries, zoom levels and touch radii", () => {
  const { points } = fixture();
  for (const k of [0.05, 0.8, 4]) {
    const pick = createHitTest(points, { x: 15, y: 30, k });
    for (let i = 0; i < 200; i++) {
      const x = (i % 61) - 32,
        y = ((i * 3) % 79) - 40;
      const touch = i % 2 === 0;
      let best = Infinity;
      let expected: GraphPoint | undefined;
      for (const node of points) {
        const distance = Math.hypot(node.x * k - (x - 15), node.y * k - (y - 30));
        if (distance < best && distance <= Math.max(touch ? 18 : 7, screenRadius(node, k) + 4)) {
          best = distance;
          expected = node;
        }
      }
      expect(pick(x, y, touch)).toBe(expected);
    }
  }
});

// REQ-016
it("sends only geometry to the worker and preserves a dragged point on incoming frames", () => {
  const worker = {
    postMessage: vi.fn(),
    terminate: vi.fn(),
    onmessage: null as null | ((event: { data: LayoutFrame }) => void),
  };
  vi.stubGlobal(
    "Worker",
    class {
      constructor() {
        return worker;
      }
    },
  );
  const input = fixture();
  const update = vi.fn();
  const layout = startLayout(input, update);
  const projected = structuredClone(worker.postMessage.mock.calls[0][0]);
  expect(Object.keys(projected.points[0]).sort()).toEqual(["degree", "group", "x", "y"]);
  expect(projected.lines[0].source).toBe(projected.points[0]);
  expect(projected.lines[0].target).toBe(projected.points[1]);
  const point: GraphPoint = input.points[0];
  point.fx = point.x = 50;
  point.fy = point.y = 70;
  layout.drag(point, true);
  expect(worker.postMessage).toHaveBeenLastCalledWith({ index: 0, x: 50, y: 70, fixed: true });
  const positions = new Float64Array(input.points.length * 2).fill(3);
  worker.onmessage!({ data: { positions, settled: false } });
  expect(point).toMatchObject({ x: 50, y: 70 });
  expect(input.points[1]).toMatchObject({ x: 3, y: 3 });
  point.fx = point.fy = undefined;
  layout.drag(point, false);
  worker.onmessage!({ data: { positions, settled: true } });
  expect(point).toMatchObject({ x: 3, y: 3 });
  expect(update).toHaveBeenLastCalledWith(true);
  layout.stop();
  expect(worker.terminate).toHaveBeenCalledOnce();
  expect(worker.onmessage).toBeNull();
});

// REQ-016
it("continues layout locally if the worker fails to load", async () => {
  const worker = {
    postMessage: vi.fn(),
    terminate: vi.fn(),
    onerror: null as null | ((event: Event) => void),
  };
  vi.stubGlobal(
    "Worker",
    class {
      constructor() {
        return worker;
      }
    },
  );
  const update = vi.fn();
  const layout = startLayout(fixture(), update);
  try {
    worker.onerror!(new Event("error"));
    expect(worker.terminate).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(update).toHaveBeenCalledWith(false));
  } finally {
    layout.stop();
  }
});

// REQ-016
it("offloads medium graphs (>= 60 nodes) to the layout worker", () => {
  const worker = {
    postMessage: vi.fn(),
    terminate: vi.fn(),
    onmessage: null as null | ((event: { data: LayoutFrame }) => void),
  };
  vi.stubGlobal(
    "Worker",
    class {
      constructor() {
        return worker;
      }
    },
  );
  const full = fixture();
  const points = full.points.slice(0, 80);
  const lines = points.slice(1).map((target, i) => ({ source: points[i], target }));
  const layout = startLayout({ points, lines, aspect: 1 }, vi.fn());
  try {
    expect(worker.postMessage).toHaveBeenCalledOnce();
  } finally {
    layout.stop();
  }
});
