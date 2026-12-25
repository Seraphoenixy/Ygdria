/** 已打开的目标保留原位置。指定可替换的标签时复用其位置，否则追加。 */
export function openTab<T>(tabs: T[], target: T, key: (tab: T) => string, replaceId?: string) {
  const id = key(target);
  const existing = tabs.find((item) => key(item) === id);
  if (existing) return { tabs, active: existing };
  const index = replaceId === undefined ? -1 : tabs.findIndex((item) => key(item) === replaceId);
  if (index < 0) return { tabs: [...tabs, target], active: target };
  const next = tabs.slice();
  next[index] = target;
  return { tabs: next, active: target };
}
