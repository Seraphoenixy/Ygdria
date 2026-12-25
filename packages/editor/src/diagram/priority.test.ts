// @vitest-environment jsdom
import { expect, it, vi } from "vitest";
import { prepareDocumentForPrint, whenNearby } from "../nearby-blocks.js";

// REQ-048
it("prioritizes visible diagrams, cancels work outside the margin and activates print immediately", () => {
  vi.useFakeTimers();
  type Notify = (entries: Partial<IntersectionObserverEntry>[]) => void;
  let near!: Notify, visible!: Notify;
  vi.stubGlobal(
    "IntersectionObserver",
    class {
      constructor(callback: Notify, options?: IntersectionObserverInit) {
        if (options?.rootMargin) near = callback;
        else visible = callback;
      }
      observe() {}
      unobserve() {}
    },
  );
  const root = document.createElement("div");
  root.className = "ygdria-code-block";
  const block = () => root.appendChild(document.createElement("pre"));
  const first = block(),
    second = block(),
    third = block(),
    last = block();
  const start = vi.fn();
  try {
    const stops = [first, second, third, last].map((target) =>
      whenNearby(target, () => start(target), true),
    );
    near([first, second, third, last].map((target) => ({ target, isIntersecting: true })));
    visible([{ target: first, isIntersecting: true }]);
    near([{ target: third, isIntersecting: false }]);
    stops[3]();
    vi.advanceTimersByTime(179);
    expect(start).toHaveBeenCalledExactlyOnceWith(first);
    vi.advanceTimersByTime(1);
    expect(start.mock.calls).toEqual([[first], [second]]);
    near([{ target: third, isIntersecting: true }]);
    prepareDocumentForPrint(root);
    expect(start.mock.calls).toEqual([[first], [second], [third]]);
    vi.runAllTimers();
    expect(start).toHaveBeenCalledTimes(3);
  } finally {
    vi.useRealTimers();
    vi.unstubAllGlobals();
  }
});
