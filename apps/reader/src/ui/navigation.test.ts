import { expect, it } from "vitest";
import { initial, key, navigate } from "@ygdria/client-core/reader";
const a = { root: "one", file: "README.md" };
const b = { root: "two", file: "README.md" };
const c = { root: "one", file: "docs/test.md" };

// REQ-047
it("replaces the active tab while preserving back, forward and anchors", () => {
  const one = navigate(initial, { open: { location: a, anchor: "intro" } });
  const two = navigate(one, { open: { location: b } });
  expect(two.tabs).toEqual([b]);
  const back = navigate(two, { step: -1 });
  expect(back.tabs).toEqual([a]);
  expect(back.history[back.index].anchor).toBe("intro");
  expect(navigate(back, { step: 1 })).toEqual(two);
  const three = navigate(back, { open: { location: c } });
  expect(three.tabs).toEqual([c]);
  expect(navigate(three, { step: 1 })).toBe(three);
  expect(navigate(three, { close: c })).toEqual(initial);
});

// REQ-047
it("replaces in place and selects existing tabs even on an explicit new-tab request", () => {
  const one = navigate(initial, { open: { location: a } });
  const two = navigate(one, { open: { location: b }, newTab: true });
  const selected = navigate(two, { open: { location: { ...a } }, newTab: true });
  expect(selected.tabs).toEqual([a, b]);
  expect(selected.history[selected.index].location).toBe(a);
  const replaced = navigate(selected, { open: { location: c } });
  expect(replaced.tabs).toEqual([c, b]);
  const back = navigate(replaced, { step: -1 });
  expect(back.tabs).toEqual([a, b]);
  const closed = navigate(back, { close: a });
  expect(closed.tabs).toEqual([b]);
  expect(closed.history.map((page) => page.location)).toEqual([b]);
  expect(navigate(closed, { step: -1 })).toBe(closed);
});

// REQ-047
it("keeps paths distinct, reuses tabs and truncates forward history", () => {
  const one = navigate(initial, { open: { location: a } });
  const two = navigate(one, { open: { location: b }, newTab: true });
  expect(two.tabs).toEqual([a, b]);
  const back = navigate(two, { step: -1 });
  const three = navigate(back, { open: { location: c, anchor: "section" }, newTab: true });
  expect(three.history.map((page) => page.location)).toEqual([a, c]);
  expect(three.history[three.index].anchor).toBe("section");
  const again = navigate(three, { open: { location: a } });
  expect(again.tabs).toEqual([a, b, c]);
  const closed = navigate(again, { close: a });
  expect(closed.history[closed.index].location).toEqual(b);
  expect(closed.history.some((page) => page.location === a)).toBe(false);
  expect(navigate(navigate(closed, { close: c }), { close: b })).toEqual(initial);
});

// REQ-047
it("reorders tabs without changing the active page or back history", () => {
  const state = [a, b, c].reduce(
    (prior, location) => navigate(prior, { open: { location }, newTab: true }),
    initial,
  );
  const moved = navigate(state, { move: key(a), target: key(c) });
  expect(moved.tabs).toEqual([b, c, a]);
  expect(moved.history).toBe(state.history);
  expect(moved.index).toBe(state.index);
  expect(navigate(moved, { step: -1 }).history[1].location).toEqual(b);
});
