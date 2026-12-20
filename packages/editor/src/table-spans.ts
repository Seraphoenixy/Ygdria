import type { Node as ProseMirrorNode } from "@tiptap/pm/model";

// Unchanged ProseMirror rows keep their identity across edits and resizes.
const spans = new WeakMap<ProseMirrorNode, boolean>();

export function hasRowSpans(table: ProseMirrorNode): boolean {
  const cached = spans.get(table);
  if (cached !== undefined) return cached;
  const result = table.content.content.some((row) => {
    let value = spans.get(row);
    if (value === undefined) {
      value = row.content.content.some((cell) => cell.attrs.rowspan > 1);
      spans.set(row, value);
    }
    return value;
  });
  spans.set(table, result);
  return result;
}
