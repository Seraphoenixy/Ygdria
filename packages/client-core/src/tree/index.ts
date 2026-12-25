export type TreePlacement = {
  placementId: string;
  noteId: string;
  parentPlacementId: string | null;
  position: number;
  title: string;
  type?: "text" | "code";
  /** Present for protected notes — the ciphertext payload stored on the server. */
  contentJson?: string;
  protectedVersion?: number;
  isTrashed?: boolean;
  isArchived?: boolean;
  isSystem?: boolean;
  isCalendar?: boolean;
  isTrash?: boolean;
  isProtected?: boolean;
};

const emptyTree: TreePlacement[] = [];
function buildIndex(tree: readonly TreePlacement[]) {
  const byId = new Map<string, TreePlacement>();
  const rootIds = new Set<string>();
  for (const placement of tree) {
    byId.set(placement.placementId, placement);
    if (placement.parentPlacementId === null || placement.isSystem || placement.isCalendar)
      rootIds.add(placement.placementId);
  }
  const byNoteId = groupPlacements(tree, "noteId");
  const childrenByParent = groupPlacements(tree, "parentPlacementId");
  for (const siblings of childrenByParent.values()) {
    if (siblings.length > 1) siblings.sort((a, b) => a.position - b.position);
  }
  return {
    byId,
    byNoteId,
    childrenByParent,
    rootIds,
    firstLive: (id: string) => byNoteId.get(id)?.find((p) => !p.isTrash && !p.isTrashed),
  };
}
export type TreeIndex = ReturnType<typeof buildIndex>;
const indexes = new WeakMap<readonly TreePlacement[], TreeIndex>();

/** Query snapshots are immutable. Share lookups until the tree array changes. */
export function treeIndex(tree: readonly TreePlacement[] = emptyTree) {
  const existing = indexes.get(tree);
  if (existing) return existing;
  const index = buildIndex(tree);
  indexes.set(tree, index);
  return index;
}

export function groupPlacements<K extends "parentPlacementId" | "noteId">(
  tree: readonly TreePlacement[],
  field: K,
) {
  const groups = new Map<TreePlacement[K], TreePlacement[]>();
  for (const node of tree) {
    const key = node[field];
    const group = groups.get(key);
    if (group) group.push(node);
    else groups.set(key, [node]);
  }
  return groups;
}

/** Each matching branch stops at the first ancestor already included. */
export function matchingPaths(
  byId: ReadonlyMap<string, TreePlacement>,
  matches: (node: TreePlacement) => boolean,
) {
  const included = new Set<string>();
  for (const node of byId.values()) {
    if (!matches(node)) continue;
    let current: TreePlacement | undefined = node;
    while (current && !included.has(current.placementId)) {
      included.add(current.placementId);
      current = current.parentPlacementId ? byId.get(current.parentPlacementId) : undefined;
    }
  }
  return included;
}

/** Set iteration visits newly added descendants once, regardless of input order. */
export function subtreeIds(rootId: string, children: ReadonlyMap<string | null, TreePlacement[]>) {
  const included = new Set([rootId]);
  for (const id of included) {
    for (const child of children.get(id) ?? []) included.add(child.placementId);
  }
  return included;
}

/** Keep clones tied to their placement, with the focused node as the visible root. */
export function focusedTree(tree: TreePlacement[], rootId?: string) {
  if (!rootId) return tree;
  const inside = subtreeIds(rootId, treeIndex(tree).childrenByParent);
  return tree
    .filter((node) => inside.has(node.placementId) && !node.isTrashed && !node.isTrash)
    .map((node) => (node.placementId === rootId ? { ...node, parentPlacementId: null } : node));
}
