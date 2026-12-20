export function plainText(document: unknown) {
  const blocks: string[] = [];
  const urls: string[] = [];
  const isInline = (node: any) =>
    node?.type === "text" || node?.type === "noteReference" || node?.type === "hardBreak";
  const collectInline = (node: any, buf: string[]) => {
    if (!node) return;
    if (node.type === "text" && typeof node.text === "string") {
      buf.push(node.text);
      if (Array.isArray(node.marks)) {
        for (const mark of node.marks) {
          if (mark?.type === "link" && typeof mark.attrs?.href === "string" && mark.attrs.href) {
            urls.push(mark.attrs.href);
          }
        }
      }
      return;
    }
    if (node.type === "noteReference" && typeof node.attrs?.title === "string") {
      buf.push(node.attrs.title);
      return;
    }
    if (node.type === "hardBreak") {
      buf.push(" ");
      return;
    }
    if (Array.isArray(node.content)) {
      for (const child of node.content) collectInline(child, buf);
    }
  };
  const walk = (node: any) => {
    if (!node) return;
    const children = Array.isArray(node.content) ? node.content : null;
    if (children && children.some(isInline)) {
      const buf: string[] = [];
      for (const child of children) {
        if (isInline(child)) collectInline(child, buf);
        else walk(child);
      }
      const text = buf.join("").trim();
      if (text) blocks.push(text);
      return;
    }
    if (isInline(node)) {
      const buf: string[] = [];
      collectInline(node, buf);
      const text = buf.join("").trim();
      if (text) blocks.push(text);
      return;
    }
    if (children) children.forEach(walk);
  };
  walk(document);
  for (const url of new Set(urls)) blocks.push(url);
  return blocks.join(" ");
}
