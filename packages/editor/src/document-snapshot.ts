import type { Node } from "@tiptap/pm/model";
import type { NoteContent } from "@ygdria/document";

/** ProseMirror preserves object identity for unchanged blocks and table rows.
 * The save path treats snapshots as immutable. Keep the cache local to one editor.
 */
export function createDocumentSnapshot() {
  const blocks = new WeakMap<Node, NoteContent>();
  const serialize = (node: Node): NoteContent => {
    const previous = blocks.get(node);
    if (previous) return previous;
    let value: NoteContent;
    if (node.type.spec.tableRole === "table" && node.childCount > 0) {
      value = container(node);
    } else {
      value = node.toJSON();
    }
    blocks.set(node, value);
    return value;
  };
  function container(node: Node): NoteContent {
    const value = node.copy().toJSON() as NoteContent;
    if (node.childCount) value.content = node.content.content.map(serialize);
    return value;
  }
  return (doc: Node) => {
    const current = blocks.get(doc);
    if (current) return current;
    const value = container(doc);
    blocks.set(doc, value);
    return value;
  };
}
