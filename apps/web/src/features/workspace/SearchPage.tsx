import { useEffect, useMemo, useRef, useState } from "react";
import { useInfiniteQuery } from "@tanstack/react-query";
import { useTagStats } from "../../hooks/useTagStats";
import { ExternalLink, ScanSearch, Search, SlidersHorizontal, X } from "lucide-react";
import { TAG_MAX_LENGTH, type NoteSearchQuery, type SearchResult } from "@ygdria/contracts";
import type { YgdriaClient } from "@ygdria/api-client";
import type { SearchPreset } from "../../hooks/useWorkspaceTabs";
import { t, type Locale } from "@ygdria/workspace-ui/i18n";
import { ancestorChain } from "../../lib/tree-paths";
import { focusedTree, treeIndex } from "@ygdria/client-core/tree";
import { isPhoneLayout } from "../../platform/mobileLayout";
import type { TreePlacement } from "../../types/workspace";

type Filters = SearchPreset & {
  q: string;
  type?: "text" | "code";
  from?: string;
  through?: string;
};

type Sort = NonNullable<NoteSearchQuery["sort"]>;

function localMidnight(day: string, next = false) {
  const date = new Date(day + "T00:00:00");
  if (next) date.setDate(date.getDate() + 1);
  return date.getTime();
}

function requestFor(form: Filters): NoteSearchQuery {
  return {
    q: form.q.trim() || undefined,
    tag: form.tag?.trim() || undefined,
    type: form.type,
    placementId: form.placementId,
    includeArchived: form.includeArchived,
    updatedFrom: form.from ? localMidnight(form.from) : undefined,
    updatedBefore: form.through ? localMidnight(form.through, true) : undefined,
  };
}

export function SearchPage({
  client,
  locale,
  isActive,
  onOpenNote,
  preset,
  tree,
  focusedPlacementId,
  onExitFocus,
}: {
  client: YgdriaClient;
  locale: Locale;
  isActive: boolean;
  onOpenNote: (noteId: string, snippet?: string, placementId?: string) => void;
  preset?: SearchPreset;
  tree?: TreePlacement[];
  focusedPlacementId?: string;
  onExitFocus?: () => void;
}) {
  const [form, setForm] = useState<Filters>({ q: "" });
  const [submitted, setSubmitted] = useState<Filters>();
  const [previousFocus, setPreviousFocus] = useState(focusedPlacementId);
  const [expanded, setExpanded] = useState(false);
  const [sort, setSort] = useState<Sort>("relevance");
  const [contextMenu, setContextMenu] = useState<{
    result: SearchResult;
    x: number;
    y: number;
  } | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const visible = useMemo(
    () => focusedTree(tree ?? [], focusedPlacementId),
    [tree, focusedPlacementId],
  );
  const { byId } = treeIndex(visible);
  const focus = focusedPlacementId ? byId.get(focusedPlacementId) : undefined;
  const focusChanged = previousFocus !== focusedPlacementId;
  // Discard a narrower selection before a query can run against the previous branch.
  if (focusChanged) {
    setPreviousFocus(focusedPlacementId);
    const next = { ...form, placementId: undefined };
    setForm(next);
    setSubmitted(form === submitted ? next : undefined);
    setContextMenu(null);
  }
  const branch =
    form.placementId && (!focusedPlacementId || byId.has(form.placementId))
      ? form.placementId
      : focusedPlacementId;
  const narrow = branch !== focusedPlacementId ? branch : undefined;
  const includeArchived = form.includeArchived ?? (focus?.isArchived || undefined);
  const update = (patch: Partial<Filters>) => setForm((current) => ({ ...current, ...patch }));
  const query = form.q.trim();
  const tagQuery = query.startsWith("tag:");
  const shortTerm =
    !tagQuery &&
    [...query.matchAll(/\p{Script=Han}+/gu)].some(([value]) => Array.from(value).length < 2);
  const invalidDates = !!(form.from && form.through && form.through < form.from);
  const filters = [form.tag?.trim(), narrow, form.type, form.from, form.through].filter(
    Boolean,
  ).length;
  const filterCount = filters + Number(!!includeArchived !== !!focus?.isArchived);
  const canSearch =
    !shortTerm &&
    !invalidDates &&
    (tagQuery ? !!query.slice(4).trim() : !!query || filters > 0 || !!branch);
  const active = !focusChanged && canSearch && form === submitted;
  const request = active
    ? requestFor({ ...form, placementId: branch, includeArchived })
    : undefined;
  const results = useInfiniteQuery({
    queryKey: ["search", "pages", client.getServerUrl(), request, sort],
    queryFn: async ({ pageParam }) => {
      const page = await client.searchPage({ ...request, sort, offset: pageParam, limit: 30 });
      if (!Array.isArray(page.items)) throw new Error(t(locale, "searchUpgrade"));
      return page;
    },
    initialPageParam: 0,
    getNextPageParam: (last, _pages, offset) =>
      last.hasMore && last.items.length ? offset + last.items.length : undefined,
    enabled: active && isActive,
    staleTime: 30_000,
    retry: false,
  });
  const tags = useTagStats(client, branch, isActive && expanded && !focusChanged);
  const pathFor = useMemo(() => {
    const labels = new Map<string, string>();
    return (id: string) => {
      const cached = labels.get(id);
      if (cached !== undefined) return cached;
      const path = ancestorChain(id, byId)
        .map((id) => byId.get(id))
        .filter(
          (item) => item && (item.parentPlacementId || item.placementId === focusedPlacementId),
        )
        .map((item) =>
          item!.isProtected ? t(locale, "protectedNote") : item!.title || t(locale, "untitledNote"),
        )
        .join(" / ");
      labels.set(id, path);
      return path;
    };
  }, [byId, focusedPlacementId, locale]);
  const focusTitle =
    focusedPlacementId && (pathFor(focusedPlacementId) || t(locale, "searchScopeMissing"));
  const scopes = useMemo(() => {
    if (!expanded) return null;
    const collator = new Intl.Collator(locale, { numeric: true });
    return [...byId.values()]
      .filter((p) => !p.isTrashed && !p.isTrash && p.parentPlacementId !== null)
      .map((p) => [p.placementId, pathFor(p.placementId)])
      .sort((a, b) => collator.compare(a[1], b[1]))
      .map(([id, path]) => (
        <option key={id} value={id}>
          {path}
        </option>
      ));
  }, [byId, pathFor, locale, expanded]);
  const items = useMemo(() => {
    const all = results.data?.pages.flatMap((page) => page.items) ?? [];
    return [...new Map(all.map((item) => [item.noteId, item])).values()];
  }, [results.data]);
  const total = results.data?.pages[0]?.total ?? 0;

  useEffect(() => {
    inputRef.current?.closest(".document-scroll")?.scrollTo?.(0, 0);
  }, [focusedPlacementId]);

  useEffect(() => {
    if (!preset) return;
    const next = { q: "", ...preset };
    setForm(next);
    setSubmitted(next);
    setExpanded(!isPhoneLayout());
    inputRef.current?.closest(".document-scroll")?.scrollTo?.(0, 0);
  }, [preset]);

  useEffect(() => {
    if (isActive && !isPhoneLayout()) inputRef.current?.focus({ preventScroll: true });
    else setContextMenu(null);
  }, [isActive, preset]);
  useEffect(() => {
    if (!contextMenu) return;
    const close = () => setContextMenu(null);
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") close();
    };
    window.addEventListener("pointerdown", close);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("pointerdown", close);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [contextMenu]);

  const openResult = (result: SearchResult) =>
    onOpenNote(
      result.noteId,
      submitted?.q && result.snippet.includes("<mark>") ? result.snippet : undefined,
      branch ? result.matchedPlacementIds?.[0] : undefined,
    );

  return (
    <article className="search-page">
      <h1>{t(locale, "searchTitle")}</h1>
      {focusTitle && (
        <div className="search-focus">
          <ScanSearch size={16} aria-hidden />
          <span title={focusTitle}>{t(locale, "searchFocused", { title: focusTitle })}</span>
          {onExitFocus && (
            <button type="button" onClick={onExitFocus}>
              {t(locale, "searchExitFocus")}
            </button>
          )}
        </div>
      )}
      <form
        className="search-page-form"
        onSubmit={(event) => {
          event.preventDefault();
          if (!canSearch) return;
          const next = tagQuery ? { ...form, q: "", tag: query.slice(4).trim() } : form;
          if (isPhoneLayout()) {
            if (document.activeElement instanceof HTMLElement) document.activeElement.blur();
            setExpanded(false);
          } else if (tagQuery) setExpanded(true);
          if (next === submitted) void results.refetch();
          setForm(next);
          setSubmitted(next);
        }}
      >
        <div className="search-controls">
          <div className="search-page-input">
            <Search size={19} aria-hidden />
            <input
              ref={inputRef}
              value={form.q}
              enterKeyHint="search"
              maxLength={500}
              onChange={(event) => update({ q: event.target.value })}
              placeholder={t(locale, "searchNotes")}
              aria-label={t(locale, "searchNotes")}
            />
            {form.q && (
              <button
                type="button"
                aria-label={t(locale, "searchClear")}
                onClick={() => {
                  update({ q: "" });
                  inputRef.current?.focus();
                }}
              >
                <X size={16} />
              </button>
            )}
          </div>
          <button
            type="button"
            aria-label={t(locale, "searchFilters")}
            aria-expanded={expanded}
            onClick={() => setExpanded(!expanded)}
          >
            <SlidersHorizontal size={16} aria-hidden />
            <span>{t(locale, "searchFilters")}</span>
            {filterCount > 0 && <b>{filterCount}</b>}
          </button>
          <button type="submit" disabled={!canSearch}>
            {t(locale, "searchAction")}
          </button>
        </div>
        {!expanded && filterCount > 0 && (
          <button type="button" className="search-active-filters" onClick={() => setExpanded(true)}>
            {[
              narrow && (pathFor(narrow) || t(locale, "searchScopeMissing")),
              form.tag?.trim() && `#${form.tag.trim()}`,
              form.type && t(locale, form.type === "code" ? "searchCode" : "searchText"),
              form.from,
              form.through,
              !!includeArchived !== !!focus?.isArchived &&
                t(locale, includeArchived ? "searchArchived" : "searchExcludeArchived"),
            ]
              .filter(Boolean)
              .join(" · ")}
          </button>
        )}
        {expanded && (
          <div className="search-filters">
            <label>
              {t(locale, "searchScope")}
              <select
                value={branch ?? ""}
                onChange={(event) => update({ placementId: event.target.value || undefined })}
              >
                <option value={focusedPlacementId ?? ""}>
                  {focusTitle || t(locale, "searchEntireTree")}
                </option>
                {narrow && !byId.has(narrow) && (
                  <option value={narrow}>{t(locale, "searchScopeMissing")}</option>
                )}
                {scopes}
              </select>
            </label>
            <label>
              {t(locale, "searchTag")}
              <input
                list="search-tags"
                placeholder={t(locale, "searchTagHint")}
                maxLength={TAG_MAX_LENGTH}
                value={form.tag ?? ""}
                onChange={(event) => update({ tag: event.target.value })}
              />
              <datalist id="search-tags">
                {tags.data?.map(({ tag }) => (
                  <option key={tag} value={tag} />
                ))}
              </datalist>
            </label>
            <label>
              {t(locale, "searchType")}
              <select
                value={form.type ?? ""}
                onChange={(event) =>
                  update({ type: (event.target.value || undefined) as Filters["type"] })
                }
              >
                <option value="">{t(locale, "searchAllTypes")}</option>
                <option value="text">{t(locale, "searchText")}</option>
                <option value="code">{t(locale, "searchCode")}</option>
              </select>
            </label>
            <label>
              {t(locale, "searchFrom")}
              <input
                type="date"
                value={form.from ?? ""}
                onChange={(event) => update({ from: event.target.value })}
              />
            </label>
            <label>
              {t(locale, "searchTo")}
              <input
                type="date"
                value={form.through ?? ""}
                onChange={(event) => update({ through: event.target.value })}
              />
            </label>
            <div className="search-options">
              <label>
                <input
                  type="checkbox"
                  checked={!!includeArchived}
                  onChange={(event) => update({ includeArchived: event.target.checked })}
                />
                {t(locale, "searchArchived")}
              </label>
              <button
                type="button"
                disabled={!filterCount}
                onClick={() => {
                  setForm({ q: form.q });
                  inputRef.current?.focus();
                }}
              >
                {t(locale, "searchReset")}
              </button>
            </div>
          </div>
        )}
      </form>
      {!active ? (
        <p className="search-page-message">
          {t(
            locale,
            invalidDates ? "searchDatesInvalid" : shortTerm ? "minSearchLength" : "searchHint",
          )}
        </p>
      ) : results.isPending ? (
        <p className="search-page-message">{t(locale, "loading")}</p>
      ) : !items.length && !results.isError ? (
        <p className="search-page-message">{t(locale, "searchNoResults")}</p>
      ) : (
        <>
          {items.length > 0 && (
            <>
              <div className="search-summary">
                <span role="status">
                  {t(locale, "searchFound", { shown: String(items.length), total: String(total) })}
                </span>
                <select
                  aria-label={t(locale, "searchSort")}
                  value={sort}
                  onChange={(event) => setSort(event.target.value as Sort)}
                >
                  <option value="relevance">{t(locale, "searchRelevance")}</option>
                  <option value="updated">{t(locale, "searchUpdated")}</option>
                  <option value="title">{t(locale, "searchByTitle")}</option>
                </select>
              </div>
              <div className="search-results">
                {items.map((result) => {
                  const id = result.matchedPlacementIds?.[0];
                  return (
                    <button
                      type="button"
                      key={result.noteId}
                      className="search-result"
                      onClick={() => openResult(result)}
                      onContextMenu={(event) => {
                        event.preventDefault();
                        setContextMenu({ result, x: event.clientX, y: event.clientY });
                      }}
                    >
                      <strong>{result.title}</strong>
                      {result.snippet && (
                        <span>
                          <Snippet value={result.snippet} />
                        </span>
                      )}
                      <span className="search-result-meta">
                        <time dateTime={result.updatedAt}>
                          {new Date(result.updatedAt).toLocaleString(locale)}
                        </time>
                        {result.isArchived && (
                          <span className="tag-badge">{t(locale, "archived")}</span>
                        )}
                        {result.tags?.slice(0, 2).map((tag) => (
                          <span className="tag-badge" key={tag}>
                            {tag}
                          </span>
                        ))}
                        {(result.tags?.length ?? 0) > 2 && <span>+{result.tags.length - 2}</span>}
                        {id && pathFor(id).includes(" / ") && (
                          <span className="search-result-path" title={pathFor(id)}>
                            {pathFor(id)}
                          </span>
                        )}
                      </span>
                    </button>
                  );
                })}
              </div>
            </>
          )}
          {results.isError && (
            <p role="alert" className="search-page-message search-page-error">
              {t(locale, "searchFailed")} {results.error.message}
            </p>
          )}
          {results.hasNextPage && (
            <button
              className="search-more"
              type="button"
              disabled={results.isFetching}
              onClick={() => void results.fetchNextPage()}
            >
              {t(locale, results.isFetchingNextPage ? "loading" : "searchMore")}
            </button>
          )}
        </>
      )}
      {contextMenu && (
        <div
          className="action-menu search-result-context-menu"
          style={{ left: contextMenu.x, top: contextMenu.y }}
          role="menu"
          onPointerDown={(event) => event.stopPropagation()}
          onClick={(event) => event.stopPropagation()}
        >
          <button
            role="menuitem"
            onClick={() => {
              openResult(contextMenu.result);
              setContextMenu(null);
            }}
          >
            <ExternalLink size={16} /> {t(locale, "openInNewTab")}
          </button>
        </div>
      )}
    </article>
  );
}

function Snippet({ value }: { value: string }) {
  let marked = false;
  return (
    <>
      {value.split(/(<mark>|<\/mark>)/).map((part, index) => {
        if (part === "<mark>") {
          marked = true;
          return null;
        }
        if (part === "</mark>") {
          marked = false;
          return null;
        }
        return marked ? <mark key={index}>{part}</mark> : part;
      })}
    </>
  );
}
