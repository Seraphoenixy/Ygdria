import type { HistoryRecords } from "../ports/records.js";
import { attachmentIdsFromDocument, type NoteContent, type SearchResult } from "@ygdria/contracts";
import { ConflictError, NotFoundError } from "@ygdria/domain";
import type { noteCommands } from "../notes/index.js";
import type { Notebook } from "../ports/index.js";
type HistoryStore = HistoryRecords &
  Pick<Notebook, "attachmentKey" | "decodeStoredContent" | "queries" | "recordChange" | "run">;

export function noteQueries(repo: HistoryStore, notes: ReturnType<typeof noteCommands>) {
  const { get, update } = notes;
  function revisions(noteId: string) {
    if (!get(noteId)) throw new NotFoundError();
    return repo.revisions(noteId).map((revision) => ({
      ...revision,
      createdAt: new Date(revision.createdAt).toISOString(),
    }));
  }
  function clearExcessRevisions(limit: number) {
    if (!Number.isInteger(limit) || limit < -1)
      throw new ConflictError("Revision limit must be -1 or a non-negative integer");
    if (limit === -1) return { count: 0 };
    const revisionIds: string[] = [];
    repo.run(() => {
      const noteIds = repo.revisedNotes();
      const selectExcess = repo.staleRevisions;
      const remove = repo.removeRevision;
      for (const { noteId } of noteIds) {
        for (const { id: revisionId } of selectExcess(noteId, limit) as Array<{ id: string }>) {
          remove(revisionId);
          revisionIds.push(revisionId);
          repo.recordChange("revision", revisionId, "deleted");
        }
      }
    });
    return { count: revisionIds.length };
  }
  function revisionContent(noteId: string, revisionId: string) {
    const note = get(noteId);
    if (!note) throw new NotFoundError();
    if (note.isProtected) throw new ConflictError("Cannot access protected note revisions");
    const revision = repo.revision(revisionId, noteId);
    if (!revision) throw new NotFoundError("Revision not found");
    const raw = repo.decodeStoredContent(revision.contentData, revision.contentCodec);
    let content: NoteContent | string = raw;
    if (revision.noteType !== "code") {
      // 早期修订没有类型字段，只把结构完整的文档识别为富文本。
      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch {
        if (revision.noteType === "text") throw new ConflictError("Invalid revision document");
      }
      if (parsed?.type === "doc" && (parsed.content === undefined || Array.isArray(parsed.content)))
        content = parsed;
      else if (revision.noteType === "text") throw new ConflictError("Invalid revision document");
    }
    const missingAttachments =
      typeof content === "string"
        ? 0
        : [...attachmentIdsFromDocument(content)].filter((id) => !repo.attachmentKey(id)).length;
    return { content, codeLanguage: revision.codeLanguage ?? "plaintext", missingAttachments };
  }
  function restoreRevision(noteId: string, revisionId: string, expectedVersion: number) {
    const { content, codeLanguage } = revisionContent(noteId, revisionId);
    return update(
      noteId,
      typeof content === "string"
        ? { type: "code", code: content, codeLanguage, expectedVersion }
        : { type: "text", content, expectedVersion },
      true,
    );
  }
  function search(
    query: string,
    includeArchived = false,
    placementId?: string,
    tag?: string,
  ): SearchResult[] {
    if (!query.trim()) return [];
    return repo.queries.searchPage({ q: query, includeArchived, placementId, tag }).items;
  }

  function searchByTag(tag: string, includeArchived = false, placementId?: string): SearchResult[] {
    if (!tag.trim()) return [];
    return repo.queries.searchPage({ tag, includeArchived, placementId }).items;
  }

  return { revisions, clearExcessRevisions, revisionContent, restoreRevision, search, searchByTag };
}
