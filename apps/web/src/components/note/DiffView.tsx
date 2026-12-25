import { useMemo, useEffect, useState } from "react";
import { Undo2 } from "lucide-react";
import { t, type Locale } from "@ygdria/workspace-ui/i18n";
import { compareContent, buildSplitRows, type DiffHunk } from "./diff";
export * from "./diff";

const empty = { added: 0, removed: 0, hunks: [] as DiffHunk[], pending: false };
function large(content: unknown) {
  if (typeof content === "string") return content.length > 16384;
  let nodes = 0;
  let characters = 0;
  function visit(value: unknown): boolean {
    if (!value || typeof value !== "object") return false;
    const node = value as { text?: string; content?: unknown[] };
    characters += node.text?.length ?? 0;
    return (
      ++nodes > 256 ||
      characters > 16384 ||
      (Array.isArray(node.content) && node.content.some(visit))
    );
  }
  return visit(content);
}
export function useDiff(before: unknown, after: unknown, enabled = true) {
  const task = useMemo(() => {
    if (!enabled || (before === undefined && after === undefined)) return { result: empty };
    if (typeof Worker !== "undefined" && (large(before) || large(after)))
      return { input: [before, after] as const };
    return { result: { ...compareContent(before, after), pending: false } };
  }, [enabled, before, after]);
  const [completed, setCompleted] = useState<{
    task: typeof task;
    result: ReturnType<typeof compareContent>;
  }>();
  useEffect(() => {
    if (!task.input) {
      setCompleted(undefined);
      return;
    }
    const input = task.input;
    let worker: Worker | undefined;
    let cancelled = false;
    const finish = (result: ReturnType<typeof compareContent>) => {
      worker?.terminate();
      if (!cancelled) setCompleted({ task, result });
    };
    const fallback = () => {
      if (!cancelled) finish(compareContent(...input));
    };
    try {
      worker = new Worker(new URL("./diff.worker.ts", import.meta.url), { type: "module" });
      worker.onmessage = (event) => finish(event.data);
      worker.onerror = fallback;
      worker.postMessage(input);
    } catch {
      fallback();
    }
    return () => {
      cancelled = true;
      worker?.terminate();
    };
  }, [task]);
  return (
    task.result ??
    (completed?.task === task
      ? { ...completed.result, pending: false }
      : { ...empty, pending: true })
  );
}
type DiffViewProps = {
  /** Base (old) content shown on the removed/- side. */
  oldContent?: unknown;
  /** Changed (new) content shown on the added/+ side. */
  newContent?: unknown;
  /** Pre-computed hunks; when omitted they are derived from old/new content. */
  hunks?: DiffHunk[];
  locale: Locale;
  emptyHint?: string;
  /** Layout: classic single-column unified diff, or side-by-side split view. */
  mode?: "unified" | "split";
  /** When provided, each hunk header shows a revert button (code notes only). */
  onRevertHunk?: (hunkIndex: number) => void;
  revertHunkLabel?: string;
  revertHunkTitle?: string;
  isReverting?: boolean;
};

/** GitHub-style diff view, reused by the revision and conflict dialogs. */
export function DiffView({
  oldContent,
  newContent,
  hunks,
  locale,
  emptyHint,
  mode = "unified",
  onRevertHunk,
  revertHunkLabel,
  revertHunkTitle,
  isReverting,
}: DiffViewProps) {
  const diff = useDiff(oldContent, newContent, !hunks);
  const derivedHunks = hunks ?? diff.hunks;
  const [limit, setLimit] = useState(500);
  if (diff.pending) return <p>{t(locale, "loading")}</p>;
  let remaining = limit;
  let hasMore = false;

  if (!derivedHunks.length) {
    // An explicit empty hint (title-only conflicts) renders nothing at all,
    // so the title diff block does not sit next to a contradictory "no
    // differences" note.
    if (emptyHint === "") return null;
    return <p className="revision-diff-hint">{emptyHint ?? t(locale, "revisionNoDiff")}</p>;
  }

  return (
    <>
      {derivedHunks.map((hunk, hi) => {
        if (remaining <= 0) {
          hasMore = true;
          return null;
        }
        const rows = mode === "split" ? buildSplitRows(hunk.lines) : undefined;
        const lines = hunk.lines.slice(0, remaining);
        const split = rows?.slice(0, remaining);
        remaining -= rows?.length ?? hunk.lines.length;
        if (remaining < 0) hasMore = true;
        return (
          <div className={`revision-hunk${mode === "split" ? " split" : ""}`} key={hi}>
            <div className="revision-hunk-header">
              <span className="revision-hunk-range">
                @@ -{hunk.oldStart},{hunk.oldLines} +{hunk.newStart},{hunk.newLines} @@
              </span>
              {onRevertHunk && (
                <button
                  type="button"
                  className="revision-revert-btn"
                  onClick={() => onRevertHunk(hi)}
                  disabled={isReverting}
                  title={revertHunkTitle}
                >
                  <Undo2 size={13} /> {revertHunkLabel}
                </button>
              )}
            </div>
            {split ? (
              <div className="revision-hunk-split">
                {split.map((row, li) => (
                  <div className="split-row" key={li}>
                    <code
                      className={`split-cell old ${row.old?.type === "removed" ? "removed" : row.old?.type === "context" ? "context" : "blank"}`}
                    >
                      <span className="ln">{row.old?.oldNo ?? ""}</span>
                      <span className="txt">{row.old?.text || " "}</span>
                    </code>
                    <code
                      className={`split-cell new ${row.new?.type === "added" ? "added" : row.new?.type === "context" ? "context" : "blank"}`}
                    >
                      <span className="ln">{row.new?.newNo ?? ""}</span>
                      <span className="txt">{row.new?.text || " "}</span>
                    </code>
                  </div>
                ))}
              </div>
            ) : (
              <ol>
                {lines.map((line, li) => (
                  <li className={line.type} key={li}>
                    <span className="ln old">{line.oldNo ?? ""}</span>
                    <span className="ln new">{line.newNo ?? ""}</span>
                    <span className="sign">
                      {line.type === "added" ? "+" : line.type === "removed" ? "−" : " "}
                    </span>
                    <code>{line.text || " "}</code>
                  </li>
                ))}
              </ol>
            )}
          </div>
        );
      })}
      {hasMore ? (
        <button type="button" onClick={() => setLimit(limit + 500)}>
          {t(locale, "revisionMore")}
        </button>
      ) : null}
    </>
  );
}
