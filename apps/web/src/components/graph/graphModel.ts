import type { GraphData, GraphEdge } from "@ygdria/contracts";

export type GraphNodeView = {
  id: string;
  label: string;
  degree: number;
  isProtected: boolean;
  group: number;
};

export type ViewTransform = { x: number; y: number; k: number };

/** Undirected neighbor sets, used for hover highlighting. */
export function buildAdjacency(edges: readonly GraphEdge[]): Map<string, Set<string>> {
  const adjacency = new Map<string, Set<string>>();
  for (const edge of edges) {
    if (!adjacency.has(edge.source)) adjacency.set(edge.source, new Set());
    if (!adjacency.has(edge.target)) adjacency.set(edge.target, new Set());
    adjacency.get(edge.source)!.add(edge.target);
    adjacency.get(edge.target)!.add(edge.source);
  }
  return adjacency;
}

/** Seed groups at local hubs, then assign the remaining branches by distance. */
function groupNodes(adjacency: Map<string, Set<string>>) {
  const groups = new Map<string, number>();
  const queue: string[] = [];
  let next = 0;
  const assign = (id: string, group: number) => {
    if (groups.has(id)) return;
    groups.set(id, group);
    queue.push(id);
  };
  const hubs = [...adjacency.keys()].sort(
    (a, b) => adjacency.get(b)!.size - adjacency.get(a)!.size,
  );
  for (const id of hubs) {
    const neighbors = adjacency.get(id)!;
    if (neighbors.size < 3 || groups.has(id)) continue;
    assign(id, next);
    for (const neighbor of neighbors) assign(neighbor, next);
    next++;
  }
  let cursor = 0;
  function spread() {
    while (cursor < queue.length) {
      const id = queue[cursor++];
      for (const neighbor of adjacency.get(id)!) assign(neighbor, groups.get(id)!);
    }
  }
  spread();
  for (const id of hubs) {
    if (groups.has(id)) continue;
    assign(id, next++);
    spread();
  }
  return groups;
}

export function decorateNodes(
  data: GraphData,
  protectedLabel: string,
  untitledLabel: string,
  adjacency = buildAdjacency(data.edges),
): GraphNodeView[] {
  const groups = groupNodes(adjacency);
  return data.nodes.map((node) => ({
    id: node.id,
    label: node.isProtected ? protectedLabel : node.title || untitledLabel,
    degree: adjacency.get(node.id)?.size ?? 0,
    group: groups.get(node.id) ?? -1,
    isProtected: node.isProtected,
  }));
}

/** Area grows with connectivity but stays inside a readable range. */
export function nodeRadius(degree: number): number {
  return Math.min(3.5 + Math.sqrt(degree) * 2.4, 14);
}

export function screenToWorld(
  point: { x: number; y: number },
  transform: ViewTransform,
): { x: number; y: number } {
  return { x: (point.x - transform.x) / transform.k, y: (point.y - transform.y) / transform.k };
}

/** Transform that centers the world-space bounding box inside the viewport. */
export function fitTransform(
  points: ReadonlyArray<{ x: number; y: number }>,
  viewport: { width: number; height: number },
  padding = 48,
): ViewTransform {
  if (points.length === 0) return { x: viewport.width / 2, y: viewport.height / 2, k: 1 };
  let minX = Infinity,
    maxX = -Infinity,
    minY = Infinity,
    maxY = -Infinity;
  for (const point of points) {
    minX = Math.min(minX, point.x);
    maxX = Math.max(maxX, point.x);
    minY = Math.min(minY, point.y);
    maxY = Math.max(maxY, point.y);
  }
  const width = Math.max(maxX - minX, 1);
  const height = Math.max(maxY - minY, 1);
  const k = Math.min(
    (viewport.width - padding * 2) / width,
    (viewport.height - padding * 2) / height,
    2,
  );
  const clamped = Math.max(k, 0.05);
  return {
    x: viewport.width / 2 - ((minX + maxX) / 2) * clamped,
    y: viewport.height / 2 - ((minY + maxY) / 2) * clamped,
    k: clamped,
  };
}
