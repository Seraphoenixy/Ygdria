import { useRowWindow } from "../../hooks/useRowWindow";
import { ChevronRight, Code2, FileText, Folder, Plus, Search, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type CSSProperties, type KeyboardEvent, type MouseEvent, type ReactNode } from "react";
import { useTagStats } from "../../hooks/useTagStats";
import { YgdriaClient } from "@ygdria/api-client";
import { t, type Locale } from "@ygdria/workspace-ui/i18n";
import { isPhoneLayout } from "../../platform/mobileLayout";
import type { TreePlacement } from "../../types/workspace";
import { focusedTree, treeIndex, matchingPaths } from "@ygdria/client-core/tree";

type NewTabSearchProps = {
  treeData: TreePlacement[] | undefined;
  focusedPlacementId?: string;
  /** True while the initial note-tree request is still loading. */
  loading?: boolean;
  locale: Locale;
  decryptedTitles: Map<string, string>;
  openNote: (noteId: string, isTrashed?: boolean, editing?: boolean, openInNewTab?: boolean, placementId?: string) => void;
  createNewNote: () => Promise<void>;
  creatingNote: boolean;
  /** Enables the frequent-tags section and routes tag taps to the search page. */
  client?: YgdriaClient;
  onOpenTagSearch?: (tag: string) => void;
};

type Row = { placement: TreePlacement; depth: number; path: string };

/**
 * A note-tree-like quick finder shown on a fresh "New tab".
 *
 * When no query is entered it behaves as a read-only browse of the whole tree
 * (roots expanded). As soon as the user types, it filters by title and keeps
 * the ancestor branches visible so a match is always shown in its tree context,
 * exactly like the in-tree search box — but on a dedicated full-page surface.
 */
export function NewTabSearch({ treeData, focusedPlacementId, loading = false, locale, decryptedTitles, openNote, createNewNote, creatingNote, client, onOpenTagSearch }: NewTabSearchProps) {
  const inputRef = useRef<HTMLInputElement>(null);
  const rowRefs = useRef<(HTMLDivElement | null)[]>([]);
  const initializedRoot = useRef<string | null>(null);

  const [query, setQuery] = useState("");
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [userExpanded, setUserExpanded] = useState<Set<string>>(() => new Set());

  const placements = useMemo(
    () => focusedTree(treeData ?? [], focusedPlacementId),
    [treeData, focusedPlacementId],
  );

  const tagStats = useTagStats(client, focusedPlacementId, !!onOpenTagSearch);
  const { byId, childrenByParent, rootIds } = treeIndex(placements);

  const resolveTitle = (placement: TreePlacement): string => {
    if (placement.isSystem && placement.parentPlacementId === null) return t(locale, "rootNode");
    if (placement.isProtected) return decryptedTitles.get(placement.noteId) ?? `[${t(locale, "protectedNote")}]`;
    return placement.title;
  };

  // Build the visible rows + effective expansion in one pass so closures stay fresh.
  const { rows, expanded, isSearching, term } = useMemo(() => {
    const normalized = query.trim().toLocaleLowerCase();
    const searching = normalized.length > 0;

    const matches = searching
      ? matchingPaths(byId, (placement) => resolveTitle(placement).toLocaleLowerCase().includes(normalized))
      : null;
    const effectiveExpanded = matches ?? userExpanded;
    const visible: Row[] = [];
    const stack = (childrenByParent.get(null) ?? []).map((placement) => ({ placement, depth: 0, path: "" })).reverse();
    while (stack.length) {
      const row = stack.pop()!;
      const { placement, depth, path } = row;
      if (placement.isTrash || (matches && !matches.has(placement.placementId))) continue;
      visible.push(row);
      if (!effectiveExpanded.has(placement.placementId)) continue;
      const children = childrenByParent.get(placement.placementId) ?? [];
      const childPath = path ? `${path} / ${resolveTitle(placement)}` : resolveTitle(placement);
      for (let i = children.length - 1; i >= 0; i--) {
        stack.push({ placement: children[i], depth: depth + 1, path: childPath });
      }
    }

    return { rows: visible, expanded: effectiveExpanded, isSearching: searching, term: normalized };
  }, [query, placements, byId, childrenByParent, decryptedTitles, locale, userExpanded]);

  // Expand roots once the tree is first available.
  useEffect(() => {
    if (initializedRoot.current === (focusedPlacementId ?? "") || rootIds.size === 0) return;
    setUserExpanded(new Set(rootIds));
    initializedRoot.current = focusedPlacementId ?? "";
  }, [rootIds, focusedPlacementId]);

  // Focus the input as soon as the page opens. On phones, however, this
  // immediately raises the IME and turns the note home into a search screen
  // that hides the tree; only focus on pointer/keyboard-first layouts. Tapping
  // the field still focuses it on a phone.
  useEffect(() => {
    if (!isPhoneLayout()) inputRef.current?.focus();
  }, []);

  // Reset keyboard selection whenever the result set changes.
  useEffect(() => {
    setSelectedIndex(0);
  }, [query, placements]);

  // Keep the active row visible.
  useEffect(() => {
    rowRefs.current[selectedIndex]?.scrollIntoView({ block: "nearest" });
  }, [selectedIndex]);

  const openRow = (row: Row, event?: MouseEvent<HTMLElement>) => {
    const openInNewTab = Boolean(event && (event.ctrlKey || event.metaKey));
    openNote(row.placement.noteId, Boolean(row.placement.isTrashed), false, openInNewTab, row.placement.placementId);
  };

  const toggleExpand = (placementId: string) => {
    setUserExpanded((current) => {
      const next = new Set(current);
      if (next.has(placementId)) next.delete(placementId);
      else next.add(placementId);
      return next;
    });
  };

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setSelectedIndex((index) => Math.min(rows.length - 1, index + 1));
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setSelectedIndex((index) => Math.max(0, index - 1));
    } else if (event.key === "Enter") {
      event.preventDefault();
      const row = rows[selectedIndex];
      if (row) openRow(row);
    } else if (event.key === "Escape") {
      if (query) setQuery("");
      else inputRef.current?.blur();
    }
  };

  const highlight = (title: string): ReactNode => {
    if (!isSearching || !term) return title;
    const index = title.toLocaleLowerCase().indexOf(term);
    if (index < 0) return title;
    return (
      <>
        {title.slice(0, index)}
        <mark>{title.slice(index, index + term.length)}</mark>
        {title.slice(index + term.length)}
      </>
    );
  };

  const showEmpty = rows.length === 0;
  const phone = isPhoneLayout();
  const { ref, start, end, style } = useRowWindow(rows.length, phone ? 49 : 35, selectedIndex);
  const emptyMessage = isSearching
    ? t(locale, "searchNoResults")
    : loading && placements.length === 0
      // The first tree request is still in flight. Saying "no notes yet" here
      // made a slow (but successful) cold start look like an empty vault.
      ? t(locale, "loading")
      : placements.length === 0
        ? t(locale, phone ? "newTabNoNotesPhone" : "newTabNoNotes")
        : t(locale, "searchNoResults");

  return (
    <div className="new-tab-search">
      <div className="nts-header">
        <div className="nts-input">
          <Search size={20} />
          <input
            ref={inputRef}
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={handleKeyDown}
            placeholder={t(locale, "newTabSearchPlaceholder")}
            aria-label={t(locale, "searchNotes")}
          />
          {query && (
            <button className="nts-clear" type="button" aria-label={t(locale,"searchClear")} onClick={() => {
              setQuery("");
              inputRef.current?.focus();
            }}>
              <X size={16} />
            </button>
          )}
        </div>
        {/* Keyboard navigation hints are desktop-only; on a phone they are
            both unreadable and unusable, and they steal vertical space. */}
        {!phone && <p className="nts-hint">{t(locale, "newTabSearchHint")}</p>}
      </div>

      {!query && tagStats.data && tagStats.data.length > 0 && onOpenTagSearch && (
        <section className="nts-tags" aria-labelledby="nts-frequent-tags">
          <h2 id="nts-frequent-tags" className="nts-tag-heading">{t(locale, "frequentTags")}</h2>
          <div className="nts-tag-suggestions">
            {tagStats.data.slice(0, 10).map((ts) => (
              <button key={ts.tag} type="button" className="nts-tag-suggestion" onClick={() => onOpenTagSearch(ts.tag)}>
                {ts.tag} <span className="nts-tag-count">{ts.count}</span>
              </button>
            ))}
          </div>
        </section>
      )}

      {showEmpty ? (
        <div className="nts-empty">{emptyMessage}</div>
      ) : (
        <div
          ref={ref}
          style={style}
          className="nts-tree"
          role="listbox"
          aria-label={t(locale, "noteTree")}
        >
          {rows.slice(start, end).map((row, offset) => {
            const index = start + offset;
            const placement = row.placement;
            const children = childrenByParent.get(placement.placementId) ?? [];
            const hasChildren = children.length > 0;
            const isExpanded = isSearching ? true : expanded.has(placement.placementId);
            const title = resolveTitle(placement);
            return (
              <div
                key={placement.placementId}
                ref={(element) => {
                  rowRefs.current[index] = element;
                }}
                className={`nts-row ${index === selectedIndex ? "selected" : ""} ${placement.isTrashed ? "trashed" : ""} ${placement.isArchived ? "archived" : ""}`}
                style={{ paddingLeft: 12 + row.depth * 18, "--phone-indent": `${row.depth * 12}px` } as CSSProperties}
                role="option"
                aria-selected={index === selectedIndex}
                title={row.path}
                onMouseEnter={() => setSelectedIndex(index)}
                onClick={(event) => openRow(row, event)}
              >
                {hasChildren ? (
                  <button
                    type="button"
                    className={`nts-toggle ${isExpanded ? "expanded" : ""}`}
                    aria-label={t(locale, isExpanded ? "collapseNote" : "expandNote")}
                    onClick={(event) => {
                      event.stopPropagation();
                      toggleExpand(placement.placementId);
                    }}
                  >
                    <ChevronRight size={16} />
                  </button>
                ) : (
                  <span className="nts-toggle" aria-hidden="true" />
                )}
                {hasChildren || placement.isCalendar ? (
                  <Folder className="nts-icon" size={16} />
                ) : placement.type === "code" ? (
                  <Code2 className="nts-icon" size={16} />
                ) : (
                  <FileText className="nts-icon" size={16} />
                )}
                <span className="nts-title">{highlight(title)}</span>
                {isSearching && row.path && <span className="nts-path">{row.path}</span>}
              </div>
            );
          })}
        </div>
      )}

      <div className="nts-footer">
        {isSearching && rows.length > 0 && (
          <span className="nts-count">
            {t(locale, "newTabSearchCount", { count: String(rows.length) })}
          </span>
        )}
        <button
          className="nts-new-note"
          type="button"
          disabled={creatingNote}
          onClick={() => void createNewNote()}
        >
          <Plus size={16} />
          {t(locale, "newNote")}
        </button>
      </div>
    </div>
  );
}
