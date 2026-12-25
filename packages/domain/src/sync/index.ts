export function acceptNote(timestamp: number, current: number | undefined, deleted: boolean) {
  return !deleted && (current === undefined || timestamp > current);
}

export function receiveClock(now: number, skew: number) {
  const capped = (value: number) => Math.min(value, now + skew);
  function capRecord(data: Record<string, unknown> | null) {
    if (!data) return data;
    const clamped = { ...data };
    for (const key of ["updatedAt", "createdAt"] as const)
      if (typeof clamped[key] === "number") clamped[key] = capped(clamped[key] as number);
    return clamped;
  }
  return { capped, capRecord };
}

export function placementOrder(current: string[], incoming: unknown[]) {
  const allowed = new Set(current);
  const requested = [...new Set(incoming)].filter(
    (id): id is string => typeof id === "string" && allowed.has(id),
  );
  const present = new Set(requested);
  return [...requested, ...current.filter((id) => !present.has(id))];
}

export function absenceAction(
  generation: number,
  origin: { pendingGeneration: number | null } | undefined,
  pending: boolean,
) {
  if (generation > 0 && origin?.pendingGeneration === generation) return "keep";
  if (pending || (generation > 0 && (!origin || origin.pendingGeneration !== null)))
    return "recover";
  return "remove";
}
