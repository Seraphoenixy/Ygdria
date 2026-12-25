import type { LayoutData } from "mermaid";

type Node = LayoutData["nodes"][number];
const decisions = new Set(["diamond", "diam", "decision", "question"]);

export function isDecision(node: Node) {
  return !node.isGroup && decisions.has(node.shape ?? "");
}

// 从节点中心沿连线方向求交。菱形边界满足 |dx| / 半宽 + |dy| / 半高 = 1。
const intersect: NonNullable<Node["calcIntersect"]> = ({ x, y, width, height }, point) => {
  const dx = point.x - x;
  const dy = point.y - y;
  const distance = 2 * (Math.abs(dx) / width + Math.abs(dy) / height);
  return distance ? { x: x + dx / distance, y: y + dy / distance } : { x, y };
};

export function compactDecision(node: Node, element: SVGElement | null | undefined) {
  if (!isDecision(node) || !element || !node.width || !node.height) return;
  const polygon = element.querySelector("polygon.label-container");
  const label = element.querySelector<SVGGElement>("g.label");
  if (!polygon || !label) return;
  const box = label.getBBox();
  if (!(box.width > 0 && box.height > 0)) return;

  // 在标签四角各留水平 3、垂直 4 个单位的余量，按菱形边界反推所需高度。
  const width = Math.ceil(node.width + box.width * 0.12);
  const fraction = (box.width + 6) / width;
  if (fraction >= 1) return;
  const height = Math.max(44, Math.ceil((box.height + 8) / (1 - fraction)));
  if (height >= node.height) return;

  node.width = width;
  node.height = height;
  node.calcIntersect = intersect;
  polygon.removeAttribute("transform");
  polygon.setAttribute("points", `0,${height / 2} ${width / 2},0 0,${-height / 2} ${-width / 2},0`);
  label.setAttribute(
    "transform",
    `translate(${-box.x - box.width / 2},${-box.y - box.height / 2})`,
  );
}
