import { projectionFor } from "@ygdria/domain";
import type { ContentCodec, Notebook } from "../ports/index.js";

type Change = {
  id: string;
  type: string;
  protected: boolean;
  body?: { data: Buffer; codec: ContentCodec };
  kind: "created" | "updated";
  log?: false | { sourceKey?: string; timestamp?: number };
};

/** 调用方持有事务，已移除旧检索项并完成版本条件更新。仅元数据变化时保留原出链。 */
export function applyNoteChange(
  repo: Pick<Notebook, "replaceNoteLinks" | "addNoteToSearchIndex" | "recordChange">,
  change: Change,
) {
  const { id, body, kind, log } = change;
  const projection = projectionFor(change.type, change.protected);
  if (body) repo.replaceNoteLinks(id, body.data, body.codec, !projection.links);
  if (projection.searchable) repo.addNoteToSearchIndex(id);
  if (log !== false) repo.recordChange("note", id, kind, log?.timestamp, log?.sourceKey);
}

/** 本地保护和同步保护在同一写入事务内清除普通修订。 */
export function clearPlaintextHistory(
  repo: Pick<Notebook, "revisionIds" | "removeRevisions">,
  noteId: string,
  record: Notebook["recordChange"],
) {
  const revisions = repo.revisionIds(noteId);
  repo.removeRevisions(noteId);
  for (const { id } of revisions) record("revision", id, "deleted");
}
