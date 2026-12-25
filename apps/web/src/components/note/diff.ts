import { tiptapToDiffLines } from "@ygdria/document/markdown";
export type DiffOp = { type: "equal" | "insert" | "delete"; text: string };

/**
 * Flatten note content into an array of lines for diffing. Code notes (plain
 * strings) map one input line to one diff line, which `revertHunk` relies on
 * to reconstruct content by joining lines back. Rich-text documents go through
 * the shared Markdown converter so diff lines match the note's visual lines:
 * inline marks no longer split a paragraph into fragments, and hard breaks /
 * code-block newlines produce real line breaks.
 */
export function linesFromContent(content: unknown): string[] {
  if (typeof content === "string") return content.split("\n");
  if (!content || typeof content !== "object") return [];
  return tiptapToDiffLines(content as Parameters<typeof tiptapToDiffLines>[0]);
}

// Myers 按编辑距离保存对角线。超过预算后保留公共首尾，中段按整段替换。
export function lcsDiff(a: string[], b: string[]): DiffOp[] {
  let first = 0,
    endA = a.length,
    endB = b.length;
  while (first < endA && first < endB && a[first] === b[first]) first++;
  while (endA > first && endB > first && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }
  const ops: DiffOp[] = [];
  for (let i = 0; i < first; i++) ops.push({ type: "equal", text: a[i] });
  const n = endA - first,
    m = endB - first;
  const trace: Int32Array[] = [];
  const limit = 1024;
  let budget = 2_000_000;
  let found = false;
  if (n && m && Math.abs(n - m) <= limit) {
    outer: for (let d = 0; d <= Math.min(limit, n + m); d++) {
      const row = new Int32Array(2 * d + 1);
      const prev = trace[d - 1];
      trace.push(row);
      for (let k = -d; k <= d; k += 2) {
        const i = k + d;
        let x =
          d === 0 ? 0 : k === -d || (k !== d && prev[i - 2] < prev[i]) ? prev[i] : prev[i - 2] + 1;
        let y = x - k;
        while (x < n && y < m && a[first + x] === b[first + y]) {
          if (--budget < 0) break outer;
          x++;
          y++;
        }
        row[i] = x;
        if (x === n && y === m) {
          const reverse: DiffOp[] = [];
          for (let depth = d; depth > 0; depth--) {
            const diagonal = x - y;
            const offset = diagonal + depth;
            const last = trace[depth - 1];
            const insert =
              diagonal === -depth || (diagonal !== depth && last[offset - 2] < last[offset]);
            const oldX = insert ? last[offset] : last[offset - 2];
            const oldY = oldX - diagonal + (insert ? -1 : 1);
            while (x > oldX && y > oldY) {
              reverse.push({ type: "equal", text: a[first + --x] });
              y--;
            }
            if (insert) reverse.push({ type: "insert", text: b[first + --y] });
            else reverse.push({ type: "delete", text: a[first + --x] });
          }
          for (let i = reverse.length - 1; i >= 0; i--) ops.push(reverse[i]);
          found = true;
          break outer;
        }
      }
    }
  }
  if (!found) {
    for (let i = first; i < endA; i++) ops.push({ type: "delete", text: a[i] });
    for (let i = first; i < endB; i++) ops.push({ type: "insert", text: b[i] });
  }
  for (let i = endA; i < a.length; i++) ops.push({ type: "equal", text: a[i] });
  return ops;
}

export type DiffLineView = {
  type: "context" | "added" | "removed";
  oldNo: number | null;
  newNo: number | null;
  text: string;
};
export type DiffHunk = {
  oldStart: number;
  oldLines: number;
  newStart: number;
  newLines: number;
  lines: DiffLineView[];
};
type SplitRow = { old: DiffLineView | null; new: DiffLineView | null };

const CONTEXT_LINES = 3;

/** Coalesce a flat op list into GitHub-style hunks with `CONTEXT_LINES` of surrounding context. */
export function buildHunks(ops: DiffOp[]): DiffHunk[] {
  const inHunk = new Array<boolean>(ops.length).fill(false);
  for (let k = 0; k < ops.length; k++) {
    if (ops[k].type === "equal") continue;
    for (let d = -CONTEXT_LINES; d <= CONTEXT_LINES; d++) {
      const idx = k + d;
      if (idx >= 0 && idx < ops.length) inHunk[idx] = true;
    }
  }
  const hunks: DiffHunk[] = [];
  let o = 0,
    n = 0;
  let k = 0;
  while (k < ops.length) {
    if (!inHunk[k]) {
      o++;
      n++;
      k += 1;
      continue;
    }
    const start = k;
    while (k < ops.length && inHunk[k]) k += 1;
    const slice = ops.slice(start, k);

    const oldBefore = o,
      newBefore = n;
    const lines: DiffLineView[] = [];
    for (const op of slice) {
      if (op.type === "equal") {
        lines.push({ type: "context", oldNo: o + 1, newNo: n + 1, text: op.text });
        o += 1;
        n += 1;
      } else if (op.type === "delete") {
        lines.push({ type: "removed", oldNo: o + 1, newNo: null, text: op.text });
        o += 1;
      } else {
        lines.push({ type: "added", oldNo: null, newNo: n + 1, text: op.text });
        n += 1;
      }
    }
    hunks.push({
      oldStart: oldBefore + 1,
      oldLines: o - oldBefore,
      newStart: newBefore + 1,
      newLines: n - newBefore,
      lines,
    });
  }
  return hunks;
}

/**
 * Pair adjacent removal/addition runs into rows for the split view. This
 * mirrors GitHub's side-by-side presentation: a replacement occupies one
 * red/green row rather than two rows with an empty cell in between.
 */
export function buildSplitRows(lines: DiffLineView[]): SplitRow[] {
  const rows: SplitRow[] = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index];
    if (line.type === "context") {
      rows.push({ old: line, new: line });
      index += 1;
      continue;
    }

    const removed: DiffLineView[] = [];
    const added: DiffLineView[] = [];
    while (lines[index]?.type === "removed") removed.push(lines[index++]);
    while (lines[index]?.type === "added") added.push(lines[index++]);
    const count = Math.max(removed.length, added.length);
    for (let row = 0; row < count; row++)
      rows.push({ old: removed[row] ?? null, new: added[row] ?? null });
  }
  return rows;
}

/**
 * Apply the inverse of a single hunk to the current (new-side) lines: replace
 * the new-side region of the hunk with the old-side lines (context + removed),
 * which restores the base content for that region. Only meaningful for
 * plain-text (code) notes whose content is a string.
 */
export function revertHunk(currentLines: string[], hunk: DiffHunk): string {
  const oldSide = hunk.lines.filter((line) => line.type !== "added").map((line) => line.text);
  const start = hunk.newStart - 1;
  const end = start + hunk.newLines;
  return [...currentLines.slice(0, start), ...oldSide, ...currentLines.slice(end)].join("\n");
}

export function compareContent(before: unknown, after: unknown) {
  const ops = lcsDiff(linesFromContent(before), linesFromContent(after));
  let added = 0,
    removed = 0;
  for (const op of ops) {
    if (op.type === "insert") added++;
    if (op.type === "delete") removed++;
  }
  return { added, removed, hunks: buildHunks(ops) };
}
