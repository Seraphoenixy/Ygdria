import {
  forceCollide,
  forceLink,
  forceManyBody,
  forceSimulation,
  forceX,
  forceY,
  type SimulationNodeDatum,
} from "d3-force";
import { nodeRadius } from "./graphModel";

export type LayoutPoint = SimulationNodeDatum & {
  x: number;
  y: number;
  degree: number;
  group: number;
};

type LayoutLine = { source: LayoutPoint; target: LayoutPoint };
export type LayoutInput = { points: LayoutPoint[]; lines: LayoutLine[]; aspect: number };
export type LayoutDrag = { index: number; x: number; y: number; fixed: boolean };
export type LayoutFrame = { positions: Float64Array; settled: boolean };

export function createSimulation({ points, lines, aspect }: LayoutInput) {
  return forceSimulation<LayoutPoint, LayoutLine>(points)
    .force(
      "link",
      forceLink<LayoutPoint, LayoutLine>(lines)
        .distance(({ source, target }) => (source.group === target.group ? 92 : 155))
        .strength(0.48),
    )
    .force("charge", forceManyBody<LayoutPoint>().strength(-225))
    .force(
      "collide",
      forceCollide<LayoutPoint>((node) => nodeRadius(node.degree) + 22),
    )
    .force("x", forceX<LayoutPoint>(0).strength(0.042 / aspect))
    .force("y", forceY<LayoutPoint>(0).strength(0.042 * aspect))
    .alphaDecay(0.055);
}
