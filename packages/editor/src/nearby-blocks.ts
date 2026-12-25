// Short notes keep synchronous highlighting and the existing table layout path.
export function deferBlocks(blockCount: number) {
  return blockCount >= 12 && typeof IntersectionObserver !== "undefined";
}

type Activation = { start: () => void; diagram: boolean; timer?: number };
const callbacks = new WeakMap<Element, Activation>();
let observer: IntersectionObserver | undefined;
let visible: IntersectionObserver | undefined;

function stopObserving(element: Element) {
  const entry = callbacks.get(element);
  if (!entry) return;
  clearTimeout(entry.timer);
  observer?.unobserve(element);
  if (entry.diagram) visible?.unobserve(element);
  callbacks.delete(element);
  return entry;
}

function activateBlock(element: Element) {
  stopObserving(element)?.start();
}

/** Pixel-only positions predate deferred column measurements and math rendering. */
export function layoutBlocksForPixelRestore(dom: HTMLElement) {
  dom.querySelectorAll(".ygdria-math, .tableWrapper").forEach(activateBlock);
}

/** Printing includes offscreen blocks that have never intersected the viewport. */
export function prepareDocumentForPrint(dom: HTMLElement) {
  layoutBlocksForPixelRestore(dom);
  dom.querySelectorAll(".ygdria-code-block pre").forEach(activateBlock);
}

/** Start expensive block work once, just before the block enters the viewport. */
export function whenNearby(element: Element, start: () => void, diagram = false) {
  // The editor scrolls inside the application window.
  const options = { rootMargin: "800px 0px", scrollMargin: "800px 0px" };
  observer ??= new IntersectionObserver((entries) => {
    for (const { target, isIntersecting } of entries) {
      const entry = callbacks.get(target);
      if (!entry) continue;
      if (!isIntersecting) {
        clearTimeout(entry.timer);
        entry.timer = undefined;
      } else if (!entry.diagram) {
        activateBlock(target);
      } else {
        // 相邻图表延后预绘制，滚入视口或打印时立即激活。
        entry.timer ??= window.setTimeout(() => activateBlock(target), 180);
      }
    }
  }, options);
  callbacks.set(element, { start, diagram });
  observer.observe(element);
  if (diagram) {
    visible ??= new IntersectionObserver((entries) => {
      for (const { target, isIntersecting } of entries) {
        if (isIntersecting) activateBlock(target);
      }
    });
    visible.observe(element);
  }
  return () => {
    stopObserving(element);
  };
}
