import type { ExternalRecords } from "../ports/records.js";
import { TAG_MAX_COUNT, TAG_MAX_LENGTH, type NoteContent } from "@ygdria/contracts";
import { markdownToTiptap, tiptapToMarkdown } from "@ygdria/document/markdown";
import { ConflictError, NotFoundError } from "@ygdria/domain";
import { createHash } from "node:crypto";
import type { noteCommands } from "../notes/index.js";
import type { Notebook } from "../ports/index.js";
type ExternalStore = ExternalRecords & Pick<Notebook, "queries" | "run">;

export class PatchTargetError extends Error {
  statusCode = 422;
  code = "PatchTargetError";
  constructor(
    message: string,
    public readonly diagnostics?: {
      editIndex?: number;
      expectedMatches?: number;
      actualMatches?: number;
      candidateOffsets?: number[];
    },
  ) {
    super(message);
  }
}
export type ExternalTextEdit = {
  oldText: string;
  newText: string;
  expectedMatches?: number;
};

function applyLiteralEdits(source: string, edits: ExternalTextEdit[]) {
  const replacements: Array<{ start: number; end: number; text: string; editIndex: number }> = [];
  const matches: number[] = [];
  for (const [editIndex, edit] of edits.entries()) {
    const positions: number[] = [];
    let cursor = 0;
    while (cursor <= source.length) {
      const position = source.indexOf(edit.oldText, cursor);
      if (position === -1) break;
      positions.push(position);
      cursor = position + edit.oldText.length;
    }
    const expected = edit.expectedMatches ?? 1;
    if (positions.length !== expected) {
      throw new PatchTargetError(
        `Edit ${editIndex + 1} expected ${expected} literal match(es), found ${positions.length}`,
        {
          editIndex,
          expectedMatches: expected,
          actualMatches: positions.length,
          candidateOffsets: positions.slice(0, 20),
        },
      );
    }
    matches.push(positions.length);
    for (const start of positions)
      replacements.push({ start, end: start + edit.oldText.length, text: edit.newText, editIndex });
  }
  const ordered = replacements.sort(
    (left, right) => left.start - right.start || left.end - right.end,
  );
  for (let index = 1; index < ordered.length; index += 1) {
    if (ordered[index].start < ordered[index - 1].end) {
      throw new PatchTargetError(
        `Edits ${ordered[index - 1].editIndex + 1} and ${ordered[index].editIndex + 1} overlap`,
      );
    }
  }
  let content = source;
  for (const replacement of [...ordered].sort((left, right) => right.start - left.start)) {
    content =
      content.slice(0, replacement.start) + replacement.text + content.slice(replacement.end);
  }
  return { content, matches };
}

function externalSectionRange(document: NoteContent, headingPath: string[]) {
  const nodes = (document.content ?? []) as Array<{
    type: string;
    attrs?: { level?: number };
    text?: string;
    content?: unknown[];
  }>;
  const textOf = (node: unknown): string => {
    const n = node as { text?: string; content?: unknown[] };
    return n.text ?? (n.content ?? []).map(textOf).join("");
  };
  const path: Array<{ level: number; title: string }> = [];
  const candidates: Array<{ start: number; level: number }> = [];
  nodes.forEach((node, index) => {
    if (node.type !== "heading") return;
    const level = node.attrs?.level ?? 1;
    while (path.length && path[path.length - 1].level >= level) path.pop();
    path.push({ level, title: textOf(node) });
    if (JSON.stringify(path.map((item) => item.title)) === JSON.stringify(headingPath))
      candidates.push({ start: index, level });
  });
  if (candidates.length !== 1)
    throw new PatchTargetError(`Section path expected one match, found ${candidates.length}`);
  const { start, level } = candidates[0];
  let end = start + 1;
  while (
    end < nodes.length &&
    !(nodes[end].type === "heading" && (nodes[end].attrs?.level ?? 1) <= level)
  )
    end++;
  const oldText = tiptapToMarkdown({ type: "doc", content: nodes.slice(start + 1, end) }).markdown;
  return { nodes, start, end, oldText };
}

export function escapeHtml(s: string) {
  return s.replace(
    /[&<>\"]/g,
    (x) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[x]!,
  );
}

export function externalCommands(repo: ExternalStore, notes: ReturnType<typeof noteCommands>) {
  const { get, create, update } = notes;
  function externalNote(noteId: string, format: "markdown" | "json" = "markdown") {
    const note = get(noteId);
    if (!note) throw new NotFoundError();
    if (note.isProtected) throw new ConflictError("Cannot access protected notes via ETAPI");
    const placements = repo.queries.externalPlacements(noteId);
    return {
      id: note.id,
      title: note.title,
      type: note.type,
      content: content(noteId, format),
      contentFormat: format,
      properties: {
        tags: note.tags,
        ...(note.type === "code" ? { codeLanguage: note.codeLanguage } : {}),
      },
      placements,
      version: note.version,
      createdAt: note.createdAt,
      updatedAt: note.updatedAt,
      archivedAt: note.archivedAt === null ? null : new Date(note.archivedAt).toISOString(),
    };
  }

  function externalMutation(
    scope: string,
    key: string | undefined,
    request: unknown,
    write: () => { id: string; version: number; updatedAt: string },
  ): { id: string; version: number; updatedAt: string } {
    if (!key) return write();
    const canonical = (value: unknown): string => {
      if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
      if (value && typeof value === "object")
        return `{${Object.entries(value)
          .filter(([, v]) => v !== undefined)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([k, v]) => `${JSON.stringify(k)}:${canonical(v)}`)
          .join(",")}}`;
      return JSON.stringify(value);
    };
    const hash = createHash("sha256").update(canonical(request)).digest("hex");
    return repo.run(() => {
      repo.pruneReceipts(Date.now() - 30 * 86400_000);
      const receipt = repo.receipt(scope, key);
      if (receipt) {
        if (receipt.request_hash !== hash)
          throw new ConflictError("Idempotency key was already used with different parameters");
        return JSON.parse(receipt.result_json) as {
          id: string;
          version: number;
          updatedAt: string;
        };
      }
      const note = write();
      const result = { id: note.id, version: note.version, updatedAt: note.updatedAt };
      repo.saveReceipt({ scope, key, hash, result: JSON.stringify(result), createdAt: Date.now() });
      return result;
    });
  }

  function externalSection(noteId: string, headingPath: string[]) {
    const note = get(noteId);
    if (!note) throw new NotFoundError();
    if (note.isProtected) throw new ConflictError("Cannot access protected notes via ETAPI");
    if (note.type === "code") throw new ConflictError("Sections are only supported for text notes");
    const section = externalSectionRange(note.content as NoteContent, headingPath);
    return { id: note.id, version: note.version, headingPath, content: section.oldText };
  }

  function operateExternal(
    noteId: string,
    input: {
      operation: "append" | "replace_section" | "tags";
      text?: string;
      headingPath?: string[];
      oldText?: string;
      addTags?: string[];
      removeTags?: string[];
      expectedVersion?: number;
    },
  ) {
    const note = get(noteId);
    if (!note) throw new NotFoundError();
    if (note.isProtected) throw new ConflictError("Cannot modify protected notes via ETAPI");
    if (input.expectedVersion !== undefined && input.expectedVersion !== note.version)
      throw new ConflictError(undefined, note.version);
    if (input.operation === "tags") {
      const removed = new Set(input.removeTags ?? []);
      const tags = [
        ...new Set([...note.tags.filter((tag) => !removed.has(tag)), ...(input.addTags ?? [])]),
      ];
      if (
        tags.length > TAG_MAX_COUNT ||
        tags.some((tag) => !tag.trim() || tag.length > TAG_MAX_LENGTH)
      )
        throw new PatchTargetError(
          `Resulting tags exceed limits (${TAG_MAX_COUNT} tags, ${TAG_MAX_LENGTH} characters each)`,
        );
      return updateExternal(noteId, { tags, expectedVersion: note.version });
    }
    if (input.operation === "append") {
      if (note.type === "code")
        return update(noteId, {
          code: String(note.content ?? "") + (input.text ?? ""),
          expectedVersion: note.version,
        });
      const document = note.content as NoteContent;
      const added = markdownToTiptap(input.text ?? "").document;
      return update(noteId, {
        content: { ...document, content: [...(document.content ?? []), ...(added.content ?? [])] },
        expectedVersion: note.version,
      });
    }
    if (note.type === "code") throw new ConflictError("Sections are only supported for text notes");
    const document = note.content as NoteContent;
    const { nodes, start, end, oldText } = externalSectionRange(document, input.headingPath ?? []);
    if (oldText !== input.oldText)
      throw new PatchTargetError("Section body changed; read the note and regenerate the edit");
    const replacement = markdownToTiptap(input.text ?? "").document.content ?? [];
    return update(noteId, {
      content: {
        ...document,
        content: [...nodes.slice(0, start + 1), ...replacement, ...nodes.slice(end)],
      },
      expectedVersion: note.version,
    });
  }

  function createExternal(input: {
    title: string;
    parentPlacementId?: string;
    type?: "text" | "code";
    content?: string;
    tags?: string[];
  }) {
    const type = input.type ?? "text";
    return create({
      title: input.title,
      parentPlacementId: input.parentPlacementId,
      type,
      ...(type === "code"
        ? { code: input.content ?? "" }
        : input.content === undefined
          ? {}
          : { content: markdownToTiptap(input.content).document }),
      tags: input.tags,
    });
  }

  function updateExternal(
    noteId: string,
    input: {
      title?: string;
      content?: string;
      tags?: string[];
      codeLanguage?: string;
      expectedVersion: number;
    },
  ) {
    const note = get(noteId);
    if (!note) throw new NotFoundError();
    if (note.isProtected) throw new ConflictError("Cannot modify protected notes via ETAPI");
    if (input.codeLanguage !== undefined && note.type !== "code") {
      throw new ConflictError("codeLanguage is only valid for code notes");
    }
    return update(noteId, {
      title: input.title,
      tags: input.tags,
      codeLanguage: input.codeLanguage,
      expectedVersion: input.expectedVersion,
      ...(input.content === undefined
        ? {}
        : note.type === "code"
          ? { code: input.content }
          : { content: markdownToTiptap(input.content).document }),
    });
  }

  function content(noteId: string, format: "markdown" | "json" | "html") {
    const note = get(noteId);
    if (!note) throw new NotFoundError();
    if (note.isProtected) throw new ConflictError("Cannot access protected note content via ETAPI");
    if (note.type === "code") {
      const source = typeof note.content === "string" ? note.content : "";
      if (format === "html")
        return `<article><h1>${escapeHtml(note.title)}</h1><pre><code>${escapeHtml(source)}</code></pre></article>`;
      return source;
    }
    if (format === "json") return note.content;
    if (format === "html")
      return `<article><h1>${escapeHtml(note.title)}</h1><pre>${escapeHtml(tiptapToMarkdown(note.content as NoteContent).markdown)}</pre></article>`;
    return tiptapToMarkdown(note.content as NoteContent).markdown;
  }
  function putContent(
    noteId: string,
    body: string | NoteContent,
    format: "markdown" | "json",
    expectedVersion: number,
    createRevision = true,
  ) {
    const note = get(noteId);
    if (!note) throw new NotFoundError();
    if (note.isProtected) throw new ConflictError("Cannot modify protected note content via ETAPI");
    if (note.type === "code") {
      if (typeof body !== "string")
        throw new ConflictError("Code note content must be plain source text");
      return update(noteId, { code: body, expectedVersion, createRevision });
    }
    const parsed =
      format === "markdown" ? markdownToTiptap(body as string).document : (body as NoteContent);
    return update(noteId, { content: parsed, expectedVersion, createRevision });
  }
  function patchContent(
    noteId: string,
    input: { expectedVersion: number; edits: ExternalTextEdit[]; dryRun?: boolean },
  ) {
    const note = get(noteId);
    if (!note) throw new NotFoundError();
    if (note.isProtected) throw new ConflictError("Cannot modify protected note content via ETAPI");
    if (note.version !== input.expectedVersion) throw new ConflictError(undefined, note.version);
    const source =
      note.type === "code"
        ? typeof note.content === "string"
          ? note.content
          : ""
        : tiptapToMarkdown(note.content as NoteContent).markdown;
    const result = applyLiteralEdits(source, input.edits);
    if (input.dryRun)
      return {
        dryRun: true as const,
        version: note.version,
        matches: result.matches,
        content: result.content,
      };
    return putContent(noteId, result.content, "markdown", input.expectedVersion);
  }

  return {
    externalNote,
    externalMutation,
    externalSection,
    operateExternal,
    createExternal,
    updateExternal,
    content,
    putContent,
    patchContent,
  };
}
