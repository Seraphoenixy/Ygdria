// Short notes keep synchronous highlighting and the existing table layout path.
export function deferBlocks(blockCount: number) {
  return blockCount >= 12 && typeof IntersectionObserver !== "undefined";
}

const callbacks = new WeakMap<Element, () => void>();
let observer: IntersectionObserver | undefined;

function activateBlock(element: Element) {
  const start = callbacks.get(element);
  if (!start) return;
  observer?.unobserve(element);
  callbacks.delete(element);
  start();
}

/** Pixel-only positions predate deferred column measurements and math rendering. */
export function layoutBlocksForPixelRestore(dom: HTMLElement) {
  dom.querySelectorAll(".ygdria-math, .tableWrapper").forEach(activateBlock);
}

/** Start expensive block work once, just before the block enters the viewport. */
export function whenNearby(element: Element, start: () => void) {
  // The editor scrolls inside the application window.
  const options = { rootMargin: "800px 0px", scrollMargin: "800px 0px" };
  observer ??= new IntersectionObserver((entries) => {
    for (const { target, isIntersecting } of entries) {
      if (isIntersecting) activateBlock(target);
    }
  }, options);
  callbacks.set(element, start);
  observer.observe(element);
  return () => {
    observer?.unobserve(element);
    callbacks.delete(element);
  };
}
