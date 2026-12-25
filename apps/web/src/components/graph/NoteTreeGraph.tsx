import { useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { ChevronRight, Code2, FileText, Lock, Network, ListCollapse, ListTree } from "lucide-react";
import type { YgdriaClient } from "@ygdria/api-client";
import type { TreePlacement } from "../../types/workspace";
import { groupPlacements } from "@ygdria/client-core/tree";
import { t, type Locale } from "@ygdria/workspace-ui/i18n";

function groupBranches(placements: TreePlacement[]) {
  return groupPlacements(
    placements.filter((placement) => !placement.isTrash && !placement.isTrashed),
    "parentPlacementId",
  );
}

type NoteTreeGraphProps = {
  client: YgdriaClient;
  locale: Locale;
  onOpenNote: (noteId: string, placementId: string) => void;
  switcher: ReactNode;
};

export function NoteTreeGraph({ client, locale, onOpenNote, switcher }: NoteTreeGraphProps) {
  const tree = useQuery({
    queryKey: ["tree"],
    queryFn: () => client.tree(() => {}),
    staleTime: 30_000,
    select: groupBranches,
  });
  const [expanded, setExpanded] = useState<Map<string, boolean>>(new Map());
  const roots = tree.data?.get(null) ?? [];

  function renderBranch(placement: TreePlacement, depth: number): ReactNode {
    const { placementId, noteId, isProtected } = placement;
    const children = tree.data?.get(placementId) ?? [];
    const open = expanded.get(placementId) ?? depth < 2;
    const root = placement.isSystem && depth === 0;
    const title = root
      ? t(locale, "rootNode")
      : isProtected
        ? t(locale, "graphProtectedNode")
        : placement.title || t(locale, "untitledNote");
    const Icon = root ? Network : isProtected ? Lock : placement.type === "code" ? Code2 : FileText;
    return (
      <li key={placementId}>
        <div
          className="graph-tree-node"
          data-level={root ? "root" : children.length ? "branch" : "leaf"}
        >
          <button title={title} onClick={() => onOpenNote(noteId, placementId)}>
            <Icon size={16} aria-hidden />
            <span>{title}</span>
          </button>
          {children.length > 0 && (
            <button
              aria-expanded={open}
              aria-label={`${t(locale, open ? "collapseNote" : "expandNote")} · ${title}`}
              onClick={() => setExpanded((previous) => new Map(previous).set(placementId, !open))}
            >
              {children.length}
              <ChevronRight size={14} aria-hidden />
            </button>
          )}
        </div>
        {open && children.length > 0 && (
          <ul>{children.map((child) => renderBranch(child, depth + 1))}</ul>
        )}
      </li>
    );
  }

  function toggleAll(open: boolean) {
    const next = new Map<string, boolean>();
    for (const id of tree.data?.keys() ?? []) {
      if (id !== null) next.set(id, open);
    }
    setExpanded(next);
  }

  return (
    <div className="graph-view">
      <div className="graph-header">
        {switcher}
        <span className="graph-actions">
          <button className="graph-btn" onClick={() => toggleAll(true)} disabled={!roots.length}>
            <ListTree size={16} aria-hidden />
            {t(locale, "graphExpandAll")}
          </button>
          <button className="graph-btn" onClick={() => toggleAll(false)} disabled={!roots.length}>
            <ListCollapse size={16} aria-hidden />
            {t(locale, "graphCollapseAll")}
          </button>
        </span>
      </div>
      {roots.length ? (
        <div className="graph-tree">
          <ul>{roots.map((root) => renderBranch(root, 0))}</ul>
        </div>
      ) : (
        <div className="graph-empty">
          {t(
            locale,
            tree.isError ? "graphLoadFailed" : tree.isLoading ? "loading" : "graphTreeEmpty",
          )}
        </div>
      )}
    </div>
  );
}
