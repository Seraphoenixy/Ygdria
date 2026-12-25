import { useRowWindow } from "../../hooks/useRowWindow";
import { TreeBranch } from "@ygdria/workspace-ui/TreeBranch";
import { Code2, Copy, Ellipsis, Folder, Lock, Plus } from "lucide-react";
import { memo, useLayoutEffect, useRef, useMemo, useState, type DragEvent } from "react";
import { treeIndex } from "@ygdria/client-core/tree";
import type React from "react";
import { t, type Locale } from "@ygdria/workspace-ui/i18n";
import { effectiveSelectedPlacementIds } from "../../lib/tree-selection";
import type { TreePlacement } from "../../types/workspace";

function isMovable(placement: TreePlacement) {
  return !placement.isSystem && !placement.isCalendar && !placement.isTrash && !placement.isTrashed;
}

export function NoteTree({
  phone = false,
  paused = false,
  placements,
  expanded,
  search,
  selectedNoteId,
  selectedPlacementId,
  selectedPlacementIds,
  locale,
  matchesSearch,
  decryptedTitles,
  onSelect,
  onToggle,
  onCreateChild,
  onContextMenu,
  onMove,
  creatingNote,
}: {
  phone?: boolean;
  paused?: boolean;
  placements: TreePlacement[];
  expanded: Set<string>;
  search: string;
  selectedNoteId?: string;
  selectedPlacementId?: string;
  selectedPlacementIds: Set<string>;
  locale: Locale;
  matchesSearch: (placement: TreePlacement) => boolean;
  /** Decrypted titles for protected notes (noteId -> title). Empty when locked. */
  decryptedTitles: Map<string, string>;
  onSelect: (placement: TreePlacement, event: React.MouseEvent<HTMLElement>) => void;
  onToggle: (placementId: string) => void;
  onCreateChild: (placementId: string) => void;
  onContextMenu: (placement: TreePlacement, event: React.MouseEvent<HTMLElement>) => void;
  onMove: (placementIds: string[], parentPlacementId: string, position: number) => void;
  creatingNote: boolean;
}) {
  type DropMode = "before" | "inside" | "after";
  const [draggingIds, setDraggingIds] = useState<string[]>();
  const [dropTarget, setDropTarget] = useState<{ placementId: string; mode: DropMode }>();
  const selectionIds = useMemo(
    () => effectiveSelectedPlacementIds(selectedPlacementIds, selectedPlacementId),
    [selectedPlacementIds, selectedPlacementId],
  );
  const { byId, byNoteId, childrenByParent } = useMemo(() => treeIndex(placements), [placements]);
  const hasSearch = search.trim().length > 0;
  const canMoveTo = (sourceId: string, parentPlacementId: string | null) => {
    let currentId = parentPlacementId;
    const seen = new Set<string>();
    while (currentId && !seen.has(currentId)) {
      if (currentId === sourceId) return false;
      seen.add(currentId);
      currentId = byId.get(currentId)?.parentPlacementId ?? null;
    }
    return true;
  };
  const dropModeFor = (event: DragEvent<HTMLDivElement>): DropMode => {
    const { top, height } = event.currentTarget.getBoundingClientRect();
    const offset = (event.clientY - top) / height;
    // Keep the outer quarters for sibling reordering. The central half always
    // means nesting, including when two leaf notes are currently siblings.
    return offset < 0.25 ? "before" : offset > 0.75 ? "after" : "inside";
  };
  const dropFor = (event: DragEvent<HTMLDivElement>, target: TreePlacement) => {
    if (phone || target.isTrash || target.isTrashed) return;
    let sourceIds = draggingIds;
    if (!sourceIds) {
      try {
        const ids: unknown = JSON.parse(event.dataTransfer.getData("text/plain"));
        if (!Array.isArray(ids)) return;
        sourceIds = ids.filter((id) => {
          const item = byId.get(id);
          return item && isMovable(item);
        });
      } catch {
        return;
      }
    }
    if (!sourceIds.length || sourceIds.includes(target.placementId)) return;
    const mode = dropModeFor(event);
    if (target.isCalendar && mode === "before") return;
    const parentPlacementId = mode === "inside" ? target.placementId : target.parentPlacementId;
    if (!parentPlacementId || sourceIds.some((id) => !canMoveTo(id, parentPlacementId))) return;
    return { mode, parentPlacementId, sourceIds };
  };
  const handleDrop = (event: DragEvent<HTMLDivElement>, target: TreePlacement) => {
    event.preventDefault();
    const drop = dropFor(event, target);
    setDraggingIds(undefined);
    setDropTarget(undefined);
    if (!drop) return;
    const { mode, parentPlacementId, sourceIds } = drop;
    // 日历固定在普通笔记之前，服务端仅对移除拖动项后的普通笔记编号。
    if (target.isCalendar && mode === "after") {
      onMove(sourceIds, parentPlacementId, 0);
      return;
    }
    const moving = new Set(sourceIds);
    const siblings = (childrenByParent.get(parentPlacementId) ?? []).filter(
      (item) => isMovable(item) && !moving.has(item.placementId),
    );
    const index =
      mode === "inside"
        ? siblings.length
        : siblings.findIndex((item) => item.placementId === target.placementId);
    if (index >= 0) onMove(sourceIds, parentPlacementId, index + (mode === "after" ? 1 : 0));
  };
  const filter = hasSearch ? matchesSearch : undefined;
  const lastRows = useRef<
    | { rows: { placement: TreePlacement; depth: number }[]; indices: Map<string, number> }
    | undefined
  >(undefined);
  const visible = useMemo(() => {
    if (paused) return lastRows.current ?? { rows: [], indices: new Map<string, number>() };
    const rows: { placement: TreePlacement; depth: number }[] = [];
    const indices = new Map<string, number>();
    const stack = (childrenByParent.get(null) ?? [])
      .map((placement) => ({ placement, depth: 0 }))
      .reverse();
    while (stack.length) {
      const row = stack.pop()!;
      const { placement, depth } = row;
      if (placement.isTrash || (filter && !filter(placement))) continue;
      indices.set(placement.placementId, rows.length);
      rows.push(row);
      if (!filter && !expanded.has(placement.placementId)) continue;
      const children = childrenByParent.get(placement.placementId) ?? [];
      for (let i = children.length - 1; i >= 0; i--)
        stack.push({ placement: children[i], depth: depth + 1 });
    }
    return { rows, indices };
  }, [childrenByParent, expanded, filter, paused]);
  useLayoutEffect(() => {
    lastRows.current = visible;
  }, [visible]);
  const { rows, indices } = visible;
  const height = phone ? 48 : 34;
  const { ref, virtual, start, end, style } = useRowWindow(
    rows.length,
    height,
    indices.get(selectedPlacementId ?? "") ?? -1,
    paused,
  );
  const handlers = {
    onSelect,
    onToggle,
    onCreateChild,
    onContextMenu,
    onDragStart: (event: DragEvent<HTMLDivElement>, placement: TreePlacement) => {
      if (phone || !isMovable(placement)) return;
      const sourceIds = selectionIds.has(placement.placementId)
        ? placements
            .filter((item) => selectionIds.has(item.placementId) && isMovable(item))
            .sort((a, b) => a.position - b.position || a.placementId.localeCompare(b.placementId))
            .map((item) => item.placementId)
        : [placement.placementId];
      event.dataTransfer.effectAllowed = "move";
      event.dataTransfer.setData("text/plain", JSON.stringify(sourceIds));
      setDraggingIds(sourceIds);
    },
    onDragEnd: () => {
      setDraggingIds(undefined);
      setDropTarget(undefined);
    },
    onDragOver: (event: DragEvent<HTMLDivElement>, placement: TreePlacement) => {
      const drop = dropFor(event, placement);
      if (!drop) {
        setDropTarget(undefined);
        return;
      }
      event.preventDefault();
      event.dataTransfer.dropEffect = "move";
      setDropTarget({ placementId: placement.placementId, mode: drop.mode });
    },
    onDragLeave: (event: DragEvent<HTMLDivElement>) => {
      if (!event.currentTarget.contains(event.relatedTarget as Node)) setDropTarget(undefined);
    },
    onDrop: handleDrop,
  };
  const events = useRef(handlers);
  useLayoutEffect(() => {
    events.current = handlers;
  });
  const renderRow = ({ placement, depth }: (typeof rows)[number]) => {
    const children = childrenByParent.get(placement.placementId) ?? [];
    const hasChildren = children.length > 0;
    const isExpanded = expanded.has(placement.placementId);
    const title =
      placement.isSystem && placement.parentPlacementId === null
        ? t(locale, "rootNode")
        : placement.isProtected
          ? (decryptedTitles.get(placement.noteId) ?? `[${t(locale, "protectedNote")}]`)
          : placement.title;
    const isDraggable = !phone && isMovable(placement);
    const isDropTarget = dropTarget?.placementId === placement.placementId;
    const isCloned = (byNoteId.get(placement.noteId)?.length ?? 0) > 1;
    const isRelatedClone =
      Boolean(selectedPlacementId) &&
      placement.noteId === selectedNoteId &&
      placement.placementId !== selectedPlacementId;

    return (
      <NoteRow
        key={placement.placementId}
        placement={placement}
        depth={depth}
        locale={locale}
        phone={phone}
        virtual={virtual}
        active={placement.placementId === selectedPlacementId}
        hasChildren={hasChildren}
        isExpanded={isExpanded}
        isCloned={isCloned}
        isRelatedClone={isRelatedClone}
        title={title}
        creatingNote={creatingNote}
        selected={selectedPlacementIds.has(placement.placementId)}
        dragging={!!draggingIds?.includes(placement.placementId)}
        dropMode={isDropTarget ? dropTarget.mode : undefined}
        isDraggable={isDraggable}
        events={events}
      />
    );
  };
  const hasMatches = !hasSearch || rows.length > 0;
  return (
    <>
      <div ref={ref} style={style} className={virtual ? "tree-list tree-window" : "tree-list"}>
        {rows.slice(start, end).map(renderRow)}
      </div>
      {!hasMatches && <p className="tree-no-match">{t(locale, "noMatchingNotes")}</p>}
    </>
  );
}

type RowEvents = Pick<
  React.ComponentProps<typeof NoteTree>,
  "onSelect" | "onToggle" | "onCreateChild" | "onContextMenu"
> & {
  onDragStart: (event: DragEvent<HTMLDivElement>, placement: TreePlacement) => void;
  onDragEnd: () => void;
  onDragLeave: (event: DragEvent<HTMLDivElement>) => void;
  onDragOver: (event: DragEvent<HTMLDivElement>, placement: TreePlacement) => void;
  onDrop: (event: DragEvent<HTMLDivElement>, placement: TreePlacement) => void;
};
const NoteRow = memo(function NoteRow({
  placement,
  depth,
  locale,
  phone,
  virtual,
  active,
  hasChildren,
  isExpanded,
  isCloned,
  isRelatedClone,
  title,
  creatingNote,
  selected,
  dragging,
  dropMode,
  isDraggable,
  events,
}: {
  placement: TreePlacement;
  depth: number;
  locale: Locale;
  phone: boolean;
  virtual: boolean;
  active: boolean;
  hasChildren: boolean;
  isExpanded: boolean;
  isCloned: boolean;
  isRelatedClone: boolean;
  title: string;
  creatingNote: boolean;
  selected: boolean;
  dragging: boolean;
  dropMode?: string;
  isDraggable: boolean;
  events: React.RefObject<RowEvents>;
}) {
  return (
    <TreeBranch
      visible={!virtual}
      title={title}
      depth={depth}
      active={active}
      onSelect={(event) => events.current.onSelect(placement, event)}
      onAuxClick={(event) => {
        if (event.button === 1) {
          event.preventDefault();
          events.current.onSelect(placement, event);
        }
      }}
      toggle={
        hasChildren
          ? {
              expanded: isExpanded,
              label: t(locale, isExpanded ? "collapseNote" : "expandNote"),
              onToggle: () => events.current.onToggle(placement.placementId),
            }
          : undefined
      }
      leafIcon={
        placement.isCalendar ? (
          <Folder className="tree-icon" size={16} />
        ) : placement.type === "code" ? (
          <Code2 className="tree-icon" size={16} />
        ) : undefined
      }
      prefix={
        Boolean(placement.isProtected) && (
          <Lock className="tree-lock-icon" size={14} aria-label={t(locale, "protectedNote")} />
        )
      }
      labelClass={isRelatedClone ? "clone-related" : undefined}
      actions={
        <>
          {isCloned && (
            <Copy className="tree-clone-mark" size={14} aria-label={t(locale, "cloneMarker")} />
          )}
          {phone && !placement.isTrashed && (
            <button
              type="button"
              className="mobile-tree-more"
              aria-label={t(locale, "moreActions")}
              onClick={(event) => {
                event.stopPropagation();
                events.current.onContextMenu(placement, event);
              }}
            >
              <Ellipsis size={20} />
            </button>
          )}
          {!phone && !placement.isTrashed && (
            <button
              className="tree-add"
              disabled={creatingNote}
              aria-label={t(locale, "createChild", { title: placement.title })}
              onClick={(event) => {
                event.stopPropagation();
                events.current.onCreateChild(placement.placementId);
              }}
            >
              <Plus size={16} />
            </button>
          )}
        </>
      }
      rowProps={{
        className: [
          selected && "multi-selected",
          placement.isTrashed && "trashed",
          placement.isArchived && "archived",
          dragging && "dragging",
          dropMode && `drop-${dropMode}`,
        ]
          .filter(Boolean)
          .join(" "),
        draggable: isDraggable,
        onDragStart: (event) => events.current.onDragStart(event, placement),
        onDragEnd: () => events.current.onDragEnd(),
        onDragOver: (event) => events.current.onDragOver(event, placement),
        onDragLeave: (event) => events.current.onDragLeave(event),
        onDrop: (event) => events.current.onDrop(event, placement),
        onContextMenu: (event) => events.current.onContextMenu(placement, event),
      }}
    />
  );
});
