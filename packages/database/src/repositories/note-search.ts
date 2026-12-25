import type { SearchRow } from "@ygdria/application/ports";
import {
  readTags,
  CALENDAR_NOTE_ID,
  SYSTEM_ROOT_NOTE_ID,
  SYSTEM_TRASH_NOTE_ID,
  type NoteSearchPage,
  type NoteSearchQuery,
  type SearchResult,
} from "@ygdria/contracts";
import { NotFoundError } from "@ygdria/domain";
import { type SqliteDatabase } from "../connection.js";
import { hanPairs } from "../projections/han-index.js";

const subtree = `WITH RECURSIVE subtree AS (
  SELECT id,note_id FROM placements WHERE id=?
  UNION SELECT p.id,p.note_id FROM placements p JOIN subtree s ON p.parent_placement_id=s.id
)`;

/** Match notes once even when several placements are within the same branch. */
export function subtreeFilter(sqlite: SqliteDatabase, placementId: string) {
  const found = sqlite
    .prepare(
      `SELECT p.id FROM placements p JOIN notes n ON n.id=p.note_id
      WHERE p.id=? AND n.deleted_at IS NULL`,
    )
    .get(placementId);
  if (!found) throw new NotFoundError("Placement not found");
  return `n.id IN (${subtree} SELECT note_id FROM subtree)`;
}

function attachPlacements(sqlite: SqliteDatabase, items: SearchResult[], placementId?: string) {
  if (!items.length) return;
  const byId = new Map(items.map((item) => [item.noteId, item]));
  const rows = sqlite
    .prepare(
      `
    ${placementId ? subtree : ""}
    SELECT id, note_id FROM ${placementId ? "subtree" : "placements"}
    WHERE note_id IN (${items.map(() => "?").join(",")})
    ORDER BY ${placementId ? "id" : "created_at,id"}
  `,
    )
    .all(...(placementId ? [placementId] : []), ...byId.keys()) as {
    id: string;
    note_id: string;
  }[];
  for (const row of rows) byId.get(row.note_id)!.matchedPlacementIds!.push(row.id);
}

/** Match and count notes before attaching their possibly multiple tree positions. */
export function searchNotes(sqlite: SqliteDatabase, input: NoteSearchQuery): NoteSearchPage {
  const empty = { items: [], total: 0, hasMore: false };
  const { placementId, type, updatedFrom, updatedBefore, includeArchived, sort } = input;
  const tag = input.tag?.trim();
  const query = input.q?.trim() ?? "";
  const limit = Math.max(1, Math.min(input.limit ?? 30, 100));
  const offset = Math.max(0, input.offset ?? 0);
  if (!query && !tag && !placementId && !type && updatedFrom == null && updatedBefore == null)
    return empty;
  const han = [...new Set(Array.from(query.matchAll(/\p{Script=Han}+/gu), (m) => m[0]))];
  if (han.some((term) => Array.from(term).length < 2)) return empty;
  const words = query.replace(/\p{Script=Han}+/gu, " ").match(/[\p{L}\p{N}_]+/gu) ?? [];
  if (query && !words.length && !han.length) return empty;

  const filters = ["n.deleted_at IS NULL", "n.is_protected=0", "n.id NOT IN (?,?,?)"];
  const params: (number | string)[] = [SYSTEM_ROOT_NOTE_ID, SYSTEM_TRASH_NOTE_ID, CALENDAR_NOTE_ID];
  if (!includeArchived) filters.push("n.archived_at IS NULL");
  if (placementId) {
    filters.push(subtreeFilter(sqlite, placementId));
    params.push(placementId);
  }
  if (type) {
    filters.push("n.type=?");
    params.push(type);
  }
  if (updatedFrom != null) {
    filters.push("n.updated_at>=?");
    params.push(updatedFrom);
  }
  if (updatedBefore != null) {
    filters.push("n.updated_at<?");
    params.push(updatedBefore);
  }
  if (tag) {
    filters.push(
      "EXISTS (SELECT 1 FROM json_each(n.properties_json,'$.tags') jt WHERE jt.value=?)",
    );
    params.push(tag);
  }
  if (words.length) {
    filters.push("notes_fts MATCH ?");
    params.push(words.map((word) => `"${word}"*`).join(" AND "));
  }
  if (han.length) {
    // The index narrows candidates. A scattered set of pairs alone cannot prove a phrase match.
    filters.push(
      words.length
        ? "n.rowid IN (SELECT rowid FROM notes_han WHERE notes_han MATCH ?)"
        : "notes_han MATCH ?",
    );
    params.push(
      hanPairs(query)
        .map((pair) => `"${pair}"`)
        .join(" AND "),
    );
    for (const term of han) {
      filters.push("(instr(n.title,?)>0 OR instr(n.plain_text,?)>0)");
      params.push(term, term);
    }
  }

  // Start with matching FTS rowids. Otherwise SQLite may walk every unprotected
  // note through the visibility index before consulting the Han index.
  const index = words.length ? "notes_fts" : han.length ? "notes_han" : null;
  const source = index ? `${index} CROSS JOIN notes n ON n.rowid=${index}.rowid` : "notes n";
  const from = `FROM ${source} WHERE ${filters.join(" AND ")}`;
  const snippet = words.length
    ? "snippet(notes_fts,1,'<mark>','</mark>','…',10)"
    : "substr(n.plain_text,1,200)";
  const preview = han.length
    ? `CASE WHEN instr(n.plain_text,?)>0 THEN substr(n.plain_text,max(1,instr(n.plain_text,?)-60),180)
       ELSE ${words.length ? snippet : "n.title"} END`
    : snippet;
  const order =
    sort === "title"
      ? "n.title COLLATE NOCASE,"
      : sort === "updated" || !query
        ? ""
        : `titleHit DESC,${words.length ? "bm25(notes_fts)," : ""}`;
  const rows = sqlite
    .prepare(
      `
    SELECT n.id noteId,n.title title,n.updated_at updatedAt,n.properties_json properties,
      n.archived_at IS NOT NULL isArchived, instr(lower(n.title),lower(?))>0 titleHit,
      ${preview} snippet ${from}
    ORDER BY ${order} n.updated_at DESC,n.id LIMIT ? OFFSET ?
  `,
    )
    .all(query, ...(han.length ? [han[0], han[0]] : []), ...params, limit, offset) as Array<
    SearchRow & { properties: string; titleHit: number }
  >;
  const total =
    rows.length < limit && (rows.length || !offset)
      ? offset + rows.length
      : (sqlite
          .prepare(`SELECT count(*) ${from}`)
          .pluck()
          .get(...params) as number);
  const marks = han.length
    ? new RegExp(han.sort((a, b) => b.length - a.length).join("|"), "gu")
    : null;
  const items: SearchResult[] = rows.map((row) => ({
    noteId: row.noteId,
    title: row.title,
    matchedField: !query ? "property" : row.titleHit ? "title" : "content",
    snippet: marks ? row.snippet.replace(marks, "<mark>$&</mark>") : row.snippet,
    updatedAt: new Date(row.updatedAt).toISOString(),
    tags: readTags(row.properties),
    isArchived: Boolean(row.isArchived),
    matchedPlacementIds: [],
  }));
  attachPlacements(sqlite, items, placementId);
  return { items, total, hasMore: offset + items.length < total };
}
