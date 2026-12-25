import { openTab } from "../tabs.js";

export type Location = { root: string; file: string };

export function key(location: Location) {
  return location.root + "/" + location.file;
}
export const basename = (path: string) => path.split(/[/\\]/).at(-1) || path;

export type Page = { location: Location; anchor?: string };
type Navigation = { tabs: Location[]; history: Page[]; index: number };
type Action =
  | { open: Page; newTab?: boolean }
  | { close: Location }
  | { step: number }
  | { move: string; target: string };
export const initial: Navigation = { tabs: [], history: [], index: -1 };

export function navigate(state: Navigation, action: Action): Navigation {
  const { tabs, history, index } = state;
  const current = history[index]?.location;
  const activeId = current && key(current);
  if ("move" in action) {
    const from = tabs.findIndex((tab) => key(tab) === action.move);
    const to = tabs.findIndex((tab) => key(tab) === action.target);
    if (from < 0 || to < 0 || from === to) return state;
    const reordered = tabs.slice();
    reordered.splice(from, 1);
    reordered.splice(to, 0, tabs[from]);
    return { ...state, tabs: reordered };
  }
  if ("step" in action) {
    const next = index + action.step;
    if (!history[next]) return state;
    const target = openTab(tabs, history[next].location, key, activeId);
    return { tabs: target.tabs, history, index: next };
  }
  if ("close" in action) {
    const match = (item: Location) => key(item) === key(action.close);
    const position = tabs.findIndex(match);
    if (position < 0) return state;
    const remaining = tabs.filter((tab) => !match(tab));
    if (!remaining.length) return initial;
    const kept = history.slice(0, index + 1).filter((page) => !match(page.location));
    if (match(current)) {
      const neighbor = remaining[Math.min(position, remaining.length - 1)];
      if (!kept.length || key(kept[kept.length - 1].location) !== key(neighbor))
        kept.push({ location: neighbor });
      return { tabs: remaining, history: kept, index: kept.length - 1 };
    }
    return {
      tabs: remaining,
      history: kept.concat(history.slice(index + 1).filter((page) => !match(page.location))),
      index: kept.length - 1,
    };
  }
  const { location, anchor } = action.open;
  if (activeId === key(location) && !anchor) return state;
  const target = openTab(tabs, location, key, action.newTab ? undefined : activeId);
  const pages = [...history.slice(0, index + 1), { location: target.active, anchor }].slice(-200);
  return { tabs: target.tabs, history: pages, index: pages.length - 1 };
}

/** 切换文件或重新加载后，只接受最后一次读取。 */
export function createReaderSession() {
  let generation = 0;
  return {
    load(
      location: Location,
      read: (location: Location) => Promise<string>,
      loaded: (page: { location: Location; source: string }) => void,
      failed: (reason: unknown) => void,
    ) {
      const request = ++generation;
      void read(location).then(
        (source) => {
          if (request === generation) loaded({ location, source });
        },
        (error) => {
          if (request === generation) failed(error);
        },
      );
      return () => {
        if (request === generation) generation++;
      };
    },
  };
}
