import { useEffect, useState } from "react";
import { AlertTriangle, X } from "lucide-react";
import type { YgdriaClient } from "@ygdria/api-client";
import { noteContentSchema } from "@ygdria/shared";
import { t, type Locale } from "../../lib/i18n";
import { DiffView } from "./DiffView";
import type { SnapshotProperties, SyncConflict } from "../../hooks/useSync";

type SyncConflictsDialogProps = {
  conflicts: SyncConflict[];
  client: Pick<YgdriaClient, "getNote" | "updateNote">;
  remoteClient: Pick<YgdriaClient, "getNote">;
  locale: Locale;
  onResolve: (noteId: string, resolution?: ResolvedSide) => void;
  onClose: () => void;
};

type ResolvedSide = "keepMine" | "takeTheirs" | "deleteRemote";

function formatLocalTime(ts: number, locale: Locale) {
  return new Intl.DateTimeFormat(locale === "zh-CN" ? "zh-CN" : "en-US", {
    dateStyle: "short",
    timeStyle: "short",
  }).format(new Date(ts));
}

type TheirsSnapshot = { version: number; content: unknown; title?: string; properties?: SnapshotProperties };

function snapshotBody(value: unknown) {
  if (typeof value === "string") return { type: "code" as const, code: value };
  const parsed = noteContentSchema.safeParse(value);
  return parsed.success ? { type: "text" as const, content: parsed.data } : undefined;
}

async function applyConflictResolution(
  conflict: SyncConflict,
  side: "keepMine" | "takeTheirs",
  theirs: TheirsSnapshot | null,
  client: Pick<YgdriaClient, "getNote" | "updateNote">,
): Promise<"resolved" | "localUnavailable" | "missingBody"> {
  const body = side === "keepMine" ? snapshotBody(conflict.mineContent) : snapshotBody(theirs?.content);
  if (!conflict.isProtected && !body) return "missingBody";
  if (!conflict.isProtected && body) {
    const title = side === "keepMine" ? conflict.title : theirs?.title;
    const properties = side === "keepMine" ? conflict.mineProperties : theirs?.properties;
    const fields = { ...body, ...properties };
    try {
      const local = await client.getNote(conflict.noteId);
      await client.updateNote(conflict.noteId, {
        ...fields,
        ...(title && { title }),
        expectedVersion: local.version,
      });
    } catch (error) {
      if ((error as { statusCode?: number } | null)?.statusCode === 404) {
        return "localUnavailable";
      }
      throw error;
    }
  }
  return "resolved";
}

function SyncConflictCard({
  conflict,
  client,
  remoteClient,
  locale,
  onResolve,
  selectable,
  selected,
  onToggleSelect,
  batchResolving,
}: Pick<SyncConflictsDialogProps, "client" | "remoteClient" | "locale" | "onResolve"> & {
  conflict: SyncConflict;
  selectable: boolean;
  selected: boolean;
  onToggleSelect: (noteId: string) => void;
  batchResolving: boolean;
}) {
  // Prefer the snapshot captured when the conflict was detected: the remote's
  // live copy may already have been changed by a later sync. Records persisted
  // by older builds carry no snapshot and fall back to a live remote fetch.
  const hasSnapshot = conflict.theirsContent !== undefined;
  const [liveTheirs, setLiveTheirs] = useState<TheirsSnapshot | null>(null);
  const [loadError, setLoadError] = useState(false);
  const [resolving, setResolving] = useState<ResolvedSide | null>(null);
  const [resolveError, setResolveError] = useState<string | null>(null);
  const [localUnavailable, setLocalUnavailable] = useState(false);
  const theirs: TheirsSnapshot | null = hasSnapshot
    ? { version: conflict.theirsVersion, content: conflict.theirsContent, title: conflict.theirsTitle, properties: conflict.theirsProperties }
    : liveTheirs;
  const mineBody = snapshotBody(conflict.mineContent);
  const theirsBody = snapshotBody(theirs?.content);

  useEffect(() => {
    let cancelled = false;
    client
      .getNote(conflict.noteId)
      .catch((error: unknown) => {
        if (
          !cancelled &&
          (error as { statusCode?: number } | null)?.statusCode === 404
        )
          setLocalUnavailable(true);
      });
    return () => {
      cancelled = true;
    };
  }, [client, conflict.noteId]);

  useEffect(() => {
    if (hasSnapshot) return;
    let cancelled = false;
    remoteClient
      .getNote(conflict.noteId)
      .then((note) => {
        if (!cancelled)
          setLiveTheirs({
            version: note.version, content: note.content, title: note.title,
            properties: { tags: note.tags ?? [], codeLanguage: note.codeLanguage },
          });
      })
      .catch(() => {
        if (!cancelled) setLoadError(true);
      });
    return () => {
      cancelled = true;
    };
  }, [remoteClient, conflict.noteId, hasSnapshot]);

  const resolve = async (side: ResolvedSide) => {
    if (resolving || batchResolving) return;
    if (localUnavailable) {
      if (side !== "deleteRemote") return;
      setResolving(side);
      setResolveError(null);
      onResolve(conflict.noteId, side);
      return;
    }
    setResolving(side);
    setResolveError(null);
    try {
      const outcome = await applyConflictResolution(
        conflict,
        side === "keepMine" ? "keepMine" : "takeTheirs",
        theirs,
        client,
      );
      if (outcome === "missingBody") {
        setResolving(null);
        return;
      }
      if (outcome === "localUnavailable") {
        setLocalUnavailable(true);
        setResolving(null);
        return;
      }
      onResolve(conflict.noteId, side);
    } catch (error) {
      setResolving(null);
      setResolveError(error instanceof Error ? error.message : String(error));
    }
  };

  const mine = conflict.mineProperties;
  const remote = theirs?.properties;
  const tagsChanged = mine && remote && JSON.stringify(mine.tags) !== JSON.stringify(remote.tags);
  const languageChanged = mine && remote && mine.codeLanguage !== remote.codeLanguage;
  const theirsTitle = theirs?.title;
  const titleChanged =
    theirsTitle !== undefined && theirsTitle !== conflict.title && !conflict.isProtected;

  return (
    <article className="sync-conflict-card">
      <h3 className="sync-conflict-title">
        {selectable ? (
          <input
            type="checkbox"
            className="sync-conflict-checkbox"
            checked={selected}
            disabled={batchResolving || resolving !== null}
            aria-label={conflict.title || t(locale, "untitledNote")}
            onChange={() => onToggleSelect(conflict.noteId)}
          />
        ) : null}
        {conflict.title || t(locale, "untitledNote")}
        {conflict.noteType === "code" ? (
          <span className="sync-conflict-tag">{t(locale, "untitledCodeNote")}</span>
        ) : null}
      </h3>
      <div className="conflict-dialog-body">
        {conflict.isProtected ? (
          <p className="conflict-protected-note">{t(locale, "syncConflictProtectedNote")}</p>
        ) : loadError ? (
          <p className="revision-error">{t(locale, "conflictLoadFailed")}</p>
        ) : !theirs ? (
          <p>{t(locale, "loading")}</p>
        ) : (
          <>
            {titleChanged ? (
              <div className="revision-hunk conflict-title-diff">
                <div className="revision-hunk-header">
                  <span className="revision-hunk-range">{t(locale, "syncConflictTitleHeader")}</span>
                </div>
                <ol>
                  <li className="removed">
                    <span className="ln old" />
                    <span className="ln new" />
                    <span className="sign">−</span>
                    <code>{theirsTitle || " "}</code>
                  </li>
                  <li className="added">
                    <span className="ln old" />
                    <span className="ln new" />
                    <span className="sign">+</span>
                    <code>{conflict.title || " "}</code>
                  </li>
                </ol>
              </div>
            ) : null}
            <div className="conflict-legend">
              <span className="conflict-legend-remote">
                {t(
                  locale,
                  conflict.direction === "download"
                    ? "syncConflictRemoteVersionOutdated"
                    : "syncConflictRemoteVersion",
                )}
              </span>
              <span className="conflict-legend-local">
                {t(
                  locale,
                  conflict.direction === "download"
                    ? "syncConflictMineVersionWinner"
                    : "syncConflictMineVersion",
                )}
              </span>
            </div>
            {tagsChanged && <>
              <h4>{t(locale, "syncConflictTags")}</h4>
              <DiffView oldContent={remote.tags.join("\n")} newContent={mine.tags.join("\n")} locale={locale} />
            </>}
            {languageChanged && <>
              <h4>{t(locale, "syncConflictLanguage")}</h4>
              <DiffView oldContent={remote.codeLanguage ?? ""} newContent={mine.codeLanguage ?? ""} locale={locale} />
            </>}
            <div className="revision-diff">
              <DiffView
                oldContent={theirs.content}
                newContent={conflict.mineContent}
                locale={locale}
                emptyHint={titleChanged || tagsChanged || languageChanged ? "" : t(locale, "conflictNoDiff")}
              />
            </div>
          </>
        )}
      </div>
      {localUnavailable ? (
        <p className="revision-diff-hint" role="status">
          {t(locale, "syncConflictOriginalUnavailable")}
        </p>
      ) : null}
      <footer className="conflict-actions">
        <span className="sync-conflict-detected">
          {t(locale, "syncConflictDetectedAt", { time: formatLocalTime(conflict.detectedAt, locale) })}
        </span>
        <div className="conflict-actions-primary">
          {localUnavailable ? (
            <button
              type="button"
              className="conflict-taketheirs-btn"
              onClick={() => resolve("deleteRemote")}
              disabled={batchResolving || resolving !== null}
            >
              {t(locale, "syncConflictDeleteRemote")}
            </button>
          ) : (
            <>
              <button
                type="button"
                className="conflict-keepmine-btn"
                onClick={() => resolve("keepMine")}
                disabled={conflict.isProtected || !mineBody || batchResolving || resolving !== null}
              >
                {t(locale, "syncConflictKeepMine")}
              </button>
              <button
                type="button"
                className="conflict-taketheirs-btn"
                onClick={() => resolve("takeTheirs")}
                disabled={(!conflict.isProtected && !theirsBody) || batchResolving || resolving !== null}
              >
                {t(locale, "syncConflictTakeTheirs")}
              </button>
              {!mineBody && !theirsBody && !conflict.isProtected && (loadError || theirs) ? (
                <button
                  type="button"
                  className="conflict-dismiss-btn"
                  disabled={batchResolving || resolving !== null}
                  onClick={() => onResolve(conflict.noteId)}
                >
                  {t(locale, "syncConflictDismissRecord")}
                </button>
              ) : null}
            </>
          )}
        </div>
      </footer>
      {resolveError ? (
        <p className="revision-error" role="alert">
          {t(locale, "syncConflictResolveFailed")} {resolveError}
        </p>
      ) : null}
    </article>
  );
}

/**
 * Lists notes whose edit lost to last-write-wins during the last sync, in
 * either push direction: an upload the remote rejected (a newer remote version
 * won there) or a download the local database rejected (our newer edit won
 * here and the remote edit will be overwritten). Each card shows a
 * GitHub-style diff of the two diverging versions — both snapshotted at
 * conflict-detection time — and lets the user consciously choose which side to
 * keep instead of losing data silently.
 */
export function SyncConflictsDialog({
  conflicts,
  client,
  remoteClient,
  locale,
  onResolve,
  onClose,
}: SyncConflictsDialogProps) {
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [batchResolving, setBatchResolving] = useState<"keepMine" | "takeTheirs" | null>(null);
  const [batchSummary, setBatchSummary] = useState<{ resolved: number; skipped: number } | null>(
    null,
  );

  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => event.key === "Escape" && onClose();
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [onClose]);

  const effectiveSelectedIds = new Set(
    conflicts.filter((item) => selectedIds.has(item.noteId)).map((item) => item.noteId),
  );
  const selectedCount = effectiveSelectedIds.size;
  const allSelected = conflicts.length > 0 && selectedCount === conflicts.length;

  const toggleSelect = (noteId: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(noteId)) next.delete(noteId);
      else next.add(noteId);
      return next;
    });
  };

  const toggleSelectAll = () => {
    if (allSelected) {
      setSelectedIds(new Set());
    } else {
      setSelectedIds(new Set(conflicts.map((item) => item.noteId)));
    }
  };

  const resolveBatch = async (side: "keepMine" | "takeTheirs") => {
    if (batchResolving) return;
    const targets =
      selectedCount > 0 ? conflicts.filter((item) => effectiveSelectedIds.has(item.noteId)) : conflicts;
    if (targets.length === 0) return;

    setBatchResolving(side);
    setBatchSummary(null);
    let resolved = 0;
    let skipped = 0;

    for (const item of targets) {
      if (side === "keepMine" && item.isProtected) {
        skipped++;
        continue;
      }
      try {
        let theirs: TheirsSnapshot | null = null;
        if (side === "takeTheirs" && !item.isProtected) {
          if (item.theirsContent !== undefined) {
            theirs = {
              version: item.theirsVersion,
              content: item.theirsContent,
              title: item.theirsTitle,
              properties: item.theirsProperties,
            };
          } else {
            const remote = await remoteClient.getNote(item.noteId);
            theirs = {
              version: remote.version,
              content: remote.content,
              title: remote.title,
              properties: { tags: remote.tags ?? [], codeLanguage: remote.codeLanguage },
            };
          }
        }
        const outcome = await applyConflictResolution(item, side, theirs, client);
        if (outcome === "resolved") {
          onResolve(item.noteId, side);
          resolved++;
        } else {
          skipped++;
        }
      } catch {
        skipped++;
      }
    }

    setBatchResolving(null);
    if (skipped > 0) {
      setBatchSummary({ resolved, skipped });
    }
  };

  return (
    <div className="conflict-dialog-backdrop" role="presentation" onMouseDown={onClose}>
      <section
        className="conflict-dialog sync-conflicts-dialog"
        role="dialog"
        aria-modal="true"
        aria-labelledby="sync-conflicts-title"
        onMouseDown={(event) => event.stopPropagation()}
      >
        <header>
          <div>
            <h2 id="sync-conflicts-title">
              <AlertTriangle size={18} /> {t(locale, "syncConflictsTitle")}
              {conflicts.length ? ` (${conflicts.length})` : ""}
            </h2>
            <p>{t(locale, "syncConflictsHint")}</p>
          </div>
          <button
            type="button"
            className="revision-dialog-close"
            aria-label={t(locale, "close")}
            onClick={onClose}
          >
            <X size={18} />
          </button>
        </header>
        {conflicts.length > 1 ? (
          <div className="sync-conflicts-batch-bar">
            <label className="sync-conflicts-select-all">
              <input
                type="checkbox"
                checked={allSelected}
                disabled={batchResolving !== null}
                onChange={toggleSelectAll}
              />
              <span>
                {selectedCount > 0
                  ? t(locale, "syncConflictSelectedCount", { count: String(selectedCount) })
                  : t(locale, "syncConflictSelectAll")}
              </span>
            </label>
            <div className="sync-conflicts-batch-actions">
              <button
                type="button"
                className="conflict-keepmine-btn"
                disabled={batchResolving !== null}
                onClick={() => resolveBatch("keepMine")}
              >
                {selectedCount > 0
                  ? t(locale, "syncConflictKeepSelectedMine", { count: String(selectedCount) })
                  : t(locale, "syncConflictKeepAllMine")}
              </button>
              <button
                type="button"
                className="conflict-taketheirs-btn"
                disabled={batchResolving !== null}
                onClick={() => resolveBatch("takeTheirs")}
              >
                {selectedCount > 0
                  ? t(locale, "syncConflictTakeSelectedTheirs", { count: String(selectedCount) })
                  : t(locale, "syncConflictTakeAllTheirs")}
              </button>
            </div>
          </div>
        ) : null}
        {batchSummary ? (
          <p className="revision-error sync-conflicts-batch-status" role="alert">
            {t(locale, "syncConflictBatchResult", {
              resolved: String(batchSummary.resolved),
              skipped: String(batchSummary.skipped),
            })}
          </p>
        ) : null}
        <div className="conflict-dialog-body sync-conflicts-body">
          {conflicts.length === 0 ? (
            <p className="revision-diff-hint">{t(locale, "syncConflictEmpty")}</p>
          ) : (
            conflicts.map((conflict) => (
              <SyncConflictCard
                key={conflict.noteId}
                conflict={conflict}
                client={client}
                remoteClient={remoteClient}
                locale={locale}
                onResolve={onResolve}
                selectable={conflicts.length > 1}
                selected={effectiveSelectedIds.has(conflict.noteId)}
                onToggleSelect={toggleSelect}
                batchResolving={batchResolving !== null}
              />
            ))
          )}
        </div>
        <footer className="conflict-actions">
          <span />
          <div className="conflict-actions-primary">
            <button type="button" className="conflict-dismiss-btn" onClick={onClose}>
              {t(locale, "syncConflictLater")}
            </button>
          </div>
        </footer>
      </section>
    </div>
  );
}
