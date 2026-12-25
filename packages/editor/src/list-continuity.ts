import { Extension } from "@tiptap/core";
import type { Node as ProseMirrorNode } from "@tiptap/pm/model";
import { Plugin, PluginKey, Selection } from "@tiptap/pm/state";
import { canJoin } from "@tiptap/pm/transform";

const LIST_TYPES = new Set(["bulletList", "orderedList", "taskList"]);
const LIST_ITEM_TYPES = new Set(["listItem", "taskItem"]);

function canMergeLists(prev: ProseMirrorNode, curr: ProseMirrorNode): boolean {
  if (prev.type !== curr.type || !LIST_TYPES.has(prev.type.name)) return false;
  if (prev.type.name === "orderedList") {
    return (prev.attrs.type ?? null) === (curr.attrs.type ?? null);
  }
  return true;
}

function findJoinableListBoundary(doc: ProseMirrorNode): number | null {
  const scan = (container: ProseMirrorNode, contentStart: number): number | null => {
    let offset = 0;
    for (let i = 0; i < container.childCount; i++) {
      const child = container.child(i);
      if (i > 0 && canMergeLists(container.child(i - 1), child)) {
        const boundary = contentStart + offset;
        if (canJoin(doc, boundary)) return boundary;
      }
      if (!child.isLeaf && child.childCount > 0) {
        const nested = scan(child, contentStart + offset + 1);
        if (nested !== null) return nested;
      }
      offset += child.nodeSize;
    }
    return null;
  };
  return scan(doc, 0);
}

/**
 * Keeps contiguous lists from splitting when middle items or separators are deleted:
 * 1. Backspace on an empty middle listItem/taskItem deletes that item and moves the
 *    cursor to the end of the previous item instead of lifting it into a paragraph.
 * 2. Adjacent compatible lists left side-by-side by any edit are joined automatically.
 */
export const ListContinuity = Extension.create({
  name: "listContinuity",
  priority: 1000,

  addKeyboardShortcuts() {
    return {
      Backspace: () => {
        const { state, dispatch } = this.editor.view;
        const { selection } = state;
        if (!selection.empty) return false;
        const { $from } = selection;
        if ($from.parentOffset !== 0 || $from.parent.content.size !== 0) return false;

        let itemDepth = -1;
        for (let depth = $from.depth; depth >= 1; depth--) {
          if (LIST_ITEM_TYPES.has($from.node(depth).type.name)) {
            itemDepth = depth;
            break;
          }
        }
        if (itemDepth < 1) return false;

        const itemNode = $from.node(itemDepth);
        if (itemNode.childCount !== 1) return false;

        const listDepth = itemDepth - 1;
        const listNode = $from.node(listDepth);
        if (!LIST_TYPES.has(listNode.type.name)) return false;

        const itemIndex = $from.index(listDepth);
        if (itemIndex <= 0 || itemIndex >= listNode.childCount - 1) return false;

        const itemStart = $from.before(itemDepth);
        const itemEnd = $from.after(itemDepth);
        const tr = state.tr.delete(itemStart, itemEnd);
        const target = Selection.near(tr.doc.resolve(itemStart), -1);
        dispatch(tr.setSelection(target).scrollIntoView());
        return true;
      },
    };
  },

  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: new PluginKey("listContinuity"),
        appendTransaction(transactions, _oldState, newState) {
          if (!transactions.some((tr) => tr.docChanged)) return null;
          let tr = newState.tr;
          let joined = false;
          let boundary = findJoinableListBoundary(tr.doc);
          while (boundary !== null) {
            tr = tr.join(boundary);
            joined = true;
            boundary = findJoinableListBoundary(tr.doc);
          }
          return joined ? tr : null;
        },
      }),
    ];
  },
});
