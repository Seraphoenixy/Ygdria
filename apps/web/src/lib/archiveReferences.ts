/** 在解析后的节点上重写引用，同时覆盖 Markdown 和 HTML 表格中的笔记链接。 */
export function remapArchiveReferences<T>(content: T, ids: ReadonlyMap<string, string>): T {
  if (!ids.size || !content || typeof content !== "object") return content;
  const node = content as { type?: unknown; attrs?: { noteId?: unknown }; content?: unknown[] };
  if (node.type === "noteReference" && typeof node.attrs?.noteId === "string") {
    const noteId = ids.get(node.attrs.noteId);
    if (noteId) return { ...content, attrs: { ...node.attrs, noteId } };
  }
  return Array.isArray(node.content)
    ? { ...content, content: node.content.map((child) => remapArchiveReferences(child, ids)) }
    : content;
}
