type Source = {
  images: Set<HTMLImageElement>;
  url?: string;
};

/** One request per source per editor. Revoke object URLs after the last image leaves. */
export function observeEditorImages(
  root: HTMLElement,
  resolve: (source: string) => Promise<string>,
) {
  const sources = new Map<string, Source>();
  const owners = new WeakMap<HTMLImageElement, string>();
  const revoke = (url?: string) => {
    if (url?.startsWith("blob:")) URL.revokeObjectURL(url);
  };

  function attach(image: HTMLImageElement) {
    const src = image.dataset.ygdriaSource ?? image.getAttribute("src");
    if (!src) return;
    const existing = sources.get(src);
    owners.set(image, src);
    if (existing) {
      existing.images.add(image);
      if (existing.url && image.getAttribute("src") !== existing.url) image.src = existing.url;
      return;
    }
    const item: Source = { images: new Set([image]) };
    sources.set(src, item);
    void resolve(src)
      .then((url) => {
        if (sources.get(src) !== item) {
          revoke(url);
          return;
        }
        item.url = url;
        for (const element of item.images) {
          if (element.getAttribute("src") !== url) element.src = url;
        }
      })
      .catch(() => {
        if (sources.get(src) === item) sources.delete(src);
      });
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
      const previous = owners.get(image);
      if (previous) {
        const item = sources.get(previous);
        item?.images.delete(image);
        owners.delete(image);
        released.add(previous);
      }
      if (root.contains(image)) attach(image);
    }
    for (const source of released) {
      const item = sources.get(source);
      if (!item || item.images.size) continue;
      revoke(item.url);
      sources.delete(source);
    }
  });
  observer.observe(root, {
    childList: true,
    subtree: true,
    attributeFilter: ["data-ygdria-source"],
  });
  return () => {
    observer.disconnect();
    for (const item of sources.values()) revoke(item.url);
    sources.clear();
  };
}
