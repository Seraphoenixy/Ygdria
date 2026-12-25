import { useState, type MouseEvent, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { YgdriaClient } from "@ygdria/api-client";
import { StaticDocument } from "@ygdria/editor";
import { ChevronRight, FileText, MoreVertical } from "lucide-react";
import { t, type Locale } from "@ygdria/workspace-ui/i18n";
import type { TreePlacement } from "../../types/workspace";

function ChildPreview({ noteId, client, locale, onNavigateNote }: {
  noteId: string;
  client: YgdriaClient;
  locale: Locale;
  onNavigateNote?: (noteId: string) => void;
}) {
  const preview = useQuery({
    queryKey: ["note", noteId, false],
    queryFn: () => client.getNote(noteId),
    staleTime: 15_000,
  });
  if (preview.isLoading) return <p>{t(locale, "loading")}</p>;
  const content = preview.data?.content;
  return content && typeof content === "object"
    ? <StaticDocument document={content} onNavigateNote={onNavigateNote} />
    : null;
}

export function ChildNoteList({
  children,
  childrenByParent,
  client,
  locale,
  onOpen,
  onMore,
  onNavigateNote,
}: {
  children: TreePlacement[];
  childrenByParent: Map<string | null, TreePlacement[]>;
  client: YgdriaClient;
  locale: Locale;
  onOpen: (placement: TreePlacement) => void;
  onMore: (placement: TreePlacement, event: MouseEvent<HTMLButtonElement>) => void;
  onNavigateNote?: (noteId: string) => void;
}) {
  const [expandedIds, setExpandedIds] = useState<Set<string>>(new Set());
  const nestedChildren = (placementId: string) => (childrenByParent.get(placementId) ?? [])
    .filter((item) => !item.isSystem && !item.isTrash && !item.isTrashed);
  const toggle = (placementId: string) => setExpandedIds((current) => {
    const next = new Set(current);
    next.has(placementId) ? next.delete(placementId) : next.add(placementId);
    return next;
  });
  const renderItem = (placement: TreePlacement): ReactNode => {
    const expanded = expandedIds.has(placement.placementId);
    const nested = expanded ? nestedChildren(placement.placementId) : [];
    return (
      <li key={placement.placementId} className={expanded ? "expanded" : ""}>
        <div className="child-note-row">
          <button className="child-note-toggle" type="button" aria-label={t(locale, expanded ? "collapseNote" : "expandNote")} aria-expanded={expanded} onClick={() => toggle(placement.placementId)}>
            <ChevronRight size={20} />
          </button>
          <button className="child-note-open" type="button" onClick={() => onOpen(placement)}>
            <FileText size={20} aria-hidden="true" />
            <span>{placement.title}</span>
          </button>
          <button className="child-note-actions" type="button" aria-label={t(locale, "moreActions")} onClick={(event) => onMore(placement, event)}>
            <MoreVertical size={20} />
          </button>
        </div>
        {expanded && (
          <div className="child-note-preview">
            {!placement.isProtected && (
              <ChildPreview
                noteId={placement.noteId}
                client={client}
                locale={locale}
                onNavigateNote={onNavigateNote}
              />
            )}
            {nested.length > 0 && <ul className="child-note-nested">{nested.map(renderItem)}</ul>}
          </div>
        )}
      </li>
    );
  };

  return children.length ? <section className="child-notes" aria-label={t(locale, "childNotes")}><ul>{children.map(renderItem)}</ul></section> : null;
}
