// @vitest-environment jsdom
import type { LayoutData } from "mermaid";
import { expect, it } from "vitest";
import { compactDecision } from "./decision.js";

function measure(width: number, height: number) {
  const side = width + height + 24;
  const node: LayoutData["nodes"][number] = {
    id: "decision",
    shape: "diamond",
    isGroup: false,
    width: side,
    height: side,
  };
  const group = document.createElementNS("http://www.w3.org/2000/svg", "g");
  group.innerHTML =
    '<polygon class="label-container" transform="translate(-50,50)" style="fill:red"/><g class="label"><text>Check</text></g>';
  const label = group.querySelector("g")!;
  Object.defineProperty(label, "getBBox", {
    value: () => ({ x: -width / 2, y: 2, width, height }),
  });
  return { node, group, label, side };
}

// REQ-048
it.each([
  [32, 17],
  [64, 17],
  [160, 17],
  [48, 35],
])("keeps a %i × %i label inside a lower decision node", (width, height) => {
  const { node, group, label, side } = measure(width, height);
  compactDecision(node, group);
  expect(node.height!).toBeLessThan(side * 0.8);
  expect(node.width!).toBeLessThan(side * 1.15);
  expect(width / node.width! + height / node.height!).toBeLessThan(1);
  expect(label.getAttribute("transform")).toBe(`translate(0,${-2 - height / 2})`);
  const polygon = group.querySelector("polygon")!;
  expect(polygon.hasAttribute("transform")).toBe(false);
  expect(polygon.style.fill).toBe("red");
  const w = node.width! / 2;
  const h = node.height! / 2;
  expect(polygon.getAttribute("points")).toBe(`0,${h} ${w},0 0,${-h} ${-w},0`);
});

// REQ-048、REQ-061
it("intersects both axes and sloped sides after ELK positions the node", () => {
  const { node, group } = measure(64, 17);
  compactDecision(node, group);
  const bounds = { x: 100, y: 80, width: node.width!, height: node.height! };
  const hit = (x: number, y: number) => node.calcIntersect!(bounds, { x, y });
  expect(hit(100, 0)).toEqual({ x: 100, y: 80 - bounds.height / 2 });
  expect(hit(250, 80)).toEqual({ x: 100 + bounds.width / 2, y: 80 });
  const diagonal = hit(0, 180);
  expect(diagonal.x).toBeLessThan(100);
  expect(diagonal.y).toBeGreaterThan(80);
  expect((100 - diagonal.x) / bounds.width + (diagonal.y - 80) / bounds.height).toBeCloseTo(0.5);
});

// REQ-048、REQ-061
it("leaves other shapes and unmeasured labels unchanged", () => {
  const { node, group, side } = measure(64, 17);
  const other = { ...node, shape: "hexagon" } as const;
  compactDecision(other, group);
  expect(other.height).toBe(side);
  group.querySelector("g")!.remove();
  compactDecision(node, group);
  expect(node.height).toBe(side);
  expect(group.querySelector("polygon")!.getAttribute("transform")).toBe("translate(-50,50)");
});
