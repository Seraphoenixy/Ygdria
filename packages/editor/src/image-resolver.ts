import { whenNearby } from "./nearby-blocks.js";

type Source = {
  images: Set<HTMLImageElement>;
  url?: string;
  controller?: AbortController;
};

export type ResolveImage = (source: string, signal?: AbortSignal) => Promise<string>;

// 图片请求只在同一篇文档内复用，切换笔记或文件时释放结果。
function createImageLoader(
  resolve: ResolveImage,
  onError?: (element: HTMLImageElement, source: string) => void,
  deferAttachments = false,
) {
  const concurrency = deferAttachments ? 4 : Infinity;
  const sources = new Map<string, Source>();
  const queued = new Set<string>();
  let running = 0;
  const owners = new WeakMap<HTMLImageElement, string>();
  const revoke = (url?: string) => {
    if (url?.startsWith("blob:")) URL.revokeObjectURL(url);
  };

  function attach(image: HTMLImageElement, src: string) {
    const existing = sources.get(src);
    owners.set(image, src);
    if (existing) {
      existing.images.add(image);
      if (existing.url && image.getAttribute("src") !== existing.url) image.src = existing.url;
      return;
    }
    sources.set(src, { images: new Set([image]) });
    queued.add(src);
    drain();
  }

  function drain() {
    for (const src of queued) {
      if (running >= concurrency) break;
      queued.delete(src);
      const item = sources.get(src);
      if (item) void load(src, item);
    }
  }

  async function load(src: string, item: Source) {
    running++;
    try {
      if (deferAttachments) item.controller = new AbortController();
      const url = await (item.controller ? resolve(src, item.controller.signal) : resolve(src));
      if (sources.get(src) !== item) return revoke(url);
      item.url = url;
      for (const element of item.images) {
        if (element.getAttribute("src") !== url) element.src = url;
      }
    } catch {
      if (sources.get(src) !== item) return;
      sources.delete(src);
      if (onError) for (const element of item.images) onError(element, src);
    } finally {
      item.controller = undefined;
      running--;
      drain();
    }
  }

  function dispose() {
    queued.clear();
    for (const item of sources.values()) {
      item.controller?.abort();
      revoke(item.url);
    }
    sources.clear();
  }
  function detach(image: HTMLImageElement) {
    const previous = owners.get(image);
    if (previous) {
      sources.get(previous)?.images.delete(image);
      owners.delete(image);
    }
    return previous;
  }
  function release(source: string) {
    const item = sources.get(source);
    if (!item || item.images.size) return;
    queued.delete(source);
    item.controller?.abort();
    revoke(item.url);
    sources.delete(source);
  }
  return { attach, detach, release, dispose, has: (src: string) => sources.has(src) };
}

export function loadDocumentImages(
  images: { element: HTMLImageElement; link: string }[],
  resolve: (source: string) => Promise<string>,
  onError: (element: HTMLImageElement, source: string) => void,
) {
  const loader = createImageLoader(resolve, onError);
  for (const { element, link } of images) {
    element.onerror = () => onError(element, link);
    if (link) loader.attach(element, link);
    else onError(element, link);
  }
  return () => {
    loader.dispose();
    for (const { element } of images) element.onerror = null;
  };
}

export function observeEditorImages(
  root: HTMLElement,
  resolve: ResolveImage,
  onError?: (element: HTMLImageElement, source: string) => void,
  deferAttachments = false,
) {
  const loader = createImageLoader(resolve, onError, deferAttachments);
  const waiting = new Map<HTMLImageElement, () => void>();
  function attach(image: HTMLImageElement) {
    // Mermaid 图像由图表组件创建和释放。
    if (image.closest(".diagram") || image.classList.contains("ProseMirror-separator")) return;
    const src = image.dataset.ygdriaSource ?? image.getAttribute("src");
    if (onError) image.onerror = () => onError(image, src ?? "");
    if (!src) return onError?.(image, "");
    if (
      deferAttachments &&
      image.dataset.ygdriaSource &&
      typeof IntersectionObserver !== "undefined" &&
      !loader.has(src)
    ) {
      const cancel = whenNearby(image, () => {
        waiting.delete(image);
        loader.attach(image, src);
      });
      waiting.set(image, cancel);
    } else loader.attach(image, src);
  }
  root.querySelectorAll("img").forEach(attach);
  const observer = new MutationObserver((records) => {
    const changed = new Set<HTMLImageElement>();
    const collect = (node: Node) => {
      if (!(node instanceof Element)) return;
      if (node instanceof HTMLImageElement) changed.add(node);
      else node.querySelectorAll("img").forEach((image) => changed.add(image));
    };
    for (const record of records) {
      if (record.type === "attributes") collect(record.target);
      record.removedNodes.forEach(collect);
      record.addedNodes.forEach(collect);
    }
    // ProseMirror may move or replace an image in a single mutation batch.
    const released = new Set<string>();
    for (const image of changed) {
      waiting.get(image)?.();
      waiting.delete(image);
      const previous = loader.detach(image);
      if (previous) released.add(previous);
      if (root.contains(image)) attach(image);
    }
    for (const source of released) loader.release(source);
  });
  observer.observe(root, {
    childList: true,
    subtree: true,
    attributeFilter: ["data-ygdria-source"],
  });
  return () => {
    observer.disconnect();
    for (const cancel of waiting.values()) cancel();
    waiting.clear();
    loader.dispose();
  };
}
