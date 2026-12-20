type SyncEntry = {
  entityType?: unknown;
  entityId?: unknown;
  changeKind?: unknown;
  data?: { id?: unknown; parentPlacementId?: unknown } | null;
};

/** Order one materialized batch for application, without changing cursor/change ids.
 * Run before request splitting too, so older receivers see parents before children. */
export function orderSyncChanges<T>(changes: readonly T[]): T[] {
  const entry = (change: T): SyncEntry =>
    change && typeof change === "object" ? (change as SyncEntry) : {};
  const notes: T[] = [],
    placements: T[] = [],
    orders: T[] = [],
    others: T[] = [];
  for (const change of changes) {
    const type = entry(change).entityType;
    (type === "note"
      ? notes
      : type === "placement"
        ? placements
        : type === "placement-order"
          ? orders
          : others
    ).push(change);
  }
  const sorted = orderPlacements(placements, (change) => {
    const value = entry(change);
    if (value.changeKind === "deleted" || !value.data) return {};
    return { id: value.data.id ?? value.entityId, parentPlacementId: value.data.parentPlacementId };
  });
  return [...notes, ...sorted, ...orders, ...others];
}

/** Match the stable order of repeated left-to-right passes without rescanning
 * deferred children. A child can share its last parent's pass only when it
 * occurs later in the input. Duplicated parent ids must all complete first. */
export function orderPlacements<T>(
  rows: readonly T[],
  describe: (row: T) => { id?: unknown; parentPlacementId?: unknown },
  keepUnresolved = false,
): T[] {
  const entries = rows.map(describe);
  const parents = new Map<
    string,
    {
      remaining: number;
      lastPass: number;
      lastIndex: number;
      children: number[];
    }
  >();
  for (const { id } of entries) {
    if (typeof id !== "string") continue;
    const group = parents.get(id);
    if (group) group.remaining++;
    else parents.set(id, { remaining: 1, lastPass: 0, lastIndex: -1, children: [] });
  }
  const ready: number[] = [];
  const passes = new Int32Array(rows.length).fill(-1);
  for (const [index, { parentPlacementId }] of entries.entries()) {
    const parent = typeof parentPlacementId === "string" && parents.get(parentPlacementId);
    if (parent) parent.children.push(index);
    else {
      passes[index] = 0;
      ready.push(index);
    }
  }
  for (const index of ready) {
    const id = entries[index].id;
    if (typeof id !== "string") continue;
    const group = parents.get(id)!;
    const pass = passes[index];
    if (pass > group.lastPass || (pass === group.lastPass && index > group.lastIndex)) {
      group.lastPass = pass;
      group.lastIndex = index;
    }
    if (--group.remaining) continue;
    for (const child of group.children) {
      passes[child] = group.lastPass + Number(child < group.lastIndex);
      ready.push(child);
    }
  }
  if (ready.length < rows.length && !keepUnresolved)
    throw Object.assign(new Error("Sync placement dependencies contain a cycle"), {
      statusCode: 409,
      code: "SYNC_PLACEMENT_CYCLE",
    });
  const buckets: T[][] = [];
  const unresolved: T[] = [];
  for (let index = 0; index < rows.length; index++) {
    const pass = passes[index];
    if (pass < 0) unresolved.push(rows[index]);
    else (buckets[pass] ??= []).push(rows[index]);
  }
  return buckets.flat().concat(unresolved);
}
