import type { ExternalTreeNode, NoteQueries } from "@ygdria/application/ports";
import {
  CALENDAR_NOTE_ID,
  SYSTEM_ROOT_NOTE_ID,
  SYSTEM_ROOT_PLACEMENT_ID,
  SYSTEM_TRASH_NOTE_ID,
  SYSTEM_TRASH_PLACEMENT_ID,
  type NoteSearchQuery,
  type TagStats,
} from "@ygdria/contracts";
import { NotFoundError } from "@ygdria/domain";
import type { SqliteDatabase } from "../connection.js";
import { searchNotes, subtreeFilter } from "./note-search.js";
export function createQueries(sqlite: SqliteDatabase): NoteQueries {
  function externalNodeFromRow(row: ExternalTreeNode): ExternalTreeNode {
    return {
      ...row,
      title: row.isProtected ? "" : row.title,
      isProtected: Boolean(row.isProtected),
      hasChildren: Boolean(row.hasChildren),
    };
  }

  function externalVisibility(includeArchived: boolean) {
    return [
      SYSTEM_ROOT_NOTE_ID,
      SYSTEM_TRASH_NOTE_ID,
      SYSTEM_TRASH_PLACEMENT_ID,
      includeArchived ? 1 : 0,
    ] as const;
  }

  function externalNodeQuery(where: string, order = "p.position,p.id", limit?: number) {
    return `SELECT p.id placementId,p.note_id noteId,p.parent_placement_id parentPlacementId,p.position,
              n.title,n.is_protected isProtected,
              EXISTS(SELECT 1 FROM placements c JOIN notes cn ON cn.id=c.note_id
                WHERE c.parent_placement_id=p.id AND cn.deleted_at IS NULL
                  AND cn.id NOT IN (?,?) AND c.id<>? AND (?=1 OR cn.archived_at IS NULL)) hasChildren
            FROM placements p JOIN notes n ON n.id=p.note_id
            WHERE n.deleted_at IS NULL AND n.id NOT IN (?,?) AND p.id<>?
              AND (?=1 OR n.archived_at IS NULL) ${where}
            ORDER BY ${order}${limit === undefined ? "" : " LIMIT ?"}`;
  }

  function externalOne(placementId: string, includeArchived: boolean): ExternalTreeNode {
    const visibility = externalVisibility(includeArchived);
    const row = sqlite
      .prepare(externalNodeQuery("AND p.id=?"))
      .get(...visibility, ...visibility, placementId) as ExternalTreeNode | undefined;
    if (!row) throw new NotFoundError("Tree node not found");
    return externalNodeFromRow(row);
  }

  function externalRoots(includeArchived = false, limit = 50, cursor?: string) {
    const visibility = externalVisibility(includeArchived);
    const cursorRow = cursor ? externalOne(cursor, includeArchived) : undefined;
    const after = cursorRow ? "AND (p.position>? OR (p.position=? AND p.id>?))" : "";
    const params = cursorRow
      ? [
          ...visibility,
          ...visibility,
          SYSTEM_ROOT_PLACEMENT_ID,
          cursorRow.position,
          cursorRow.position,
          cursorRow.placementId,
          limit + 1,
        ]
      : [...visibility, ...visibility, SYSTEM_ROOT_PLACEMENT_ID, limit + 1];
    const rows = sqlite
      .prepare(
        externalNodeQuery(`AND p.parent_placement_id=? ${after}`, "p.position,p.id", limit + 1),
      )
      .all(...params) as ExternalTreeNode[];
    return externalPage(rows, limit);
  }

  function externalNode(placementId: string, includeArchived = false) {
    return externalOne(placementId, includeArchived);
  }

  function externalChildren(
    placementId: string,
    includeArchived = false,
    limit = 50,
    cursor?: string,
  ) {
    externalOne(placementId, includeArchived);
    const visibility = externalVisibility(includeArchived);
    const cursorRow = cursor ? externalOne(cursor, includeArchived) : undefined;
    const after = cursorRow ? "AND (p.position>? OR (p.position=? AND p.id>?))" : "";
    const params = cursorRow
      ? [
          ...visibility,
          ...visibility,
          placementId,
          cursorRow.position,
          cursorRow.position,
          cursorRow.placementId,
          limit + 1,
        ]
      : [...visibility, ...visibility, placementId, limit + 1];
    const rows = sqlite
      .prepare(
        externalNodeQuery(`AND p.parent_placement_id=? ${after}`, "p.position,p.id", limit + 1),
      )
      .all(...params) as ExternalTreeNode[];
    return externalPage(rows, limit);
  }

  function externalPage(rows: ExternalTreeNode[], limit: number) {
    const items = rows.slice(0, limit).map((row) => externalNodeFromRow(row));
    return { items, nextCursor: rows.length > limit ? (items.at(-1)?.placementId ?? null) : null };
  }

  function externalSubtree(
    placementId: string,
    includeArchived = false,
    maxDepth = 1,
    maxNodes = 100,
  ) {
    externalOne(placementId, includeArchived);
    const visibility = externalVisibility(includeArchived);
    const rows = sqlite
      .prepare(
        `WITH RECURSIVE subtree(placementId,noteId,parentPlacementId,position,title,isProtected,depth) AS (
         SELECT p.id,p.note_id,p.parent_placement_id,p.position,n.title,n.is_protected,0
         FROM placements p JOIN notes n ON n.id=p.note_id
         WHERE p.id=? AND n.deleted_at IS NULL AND n.id NOT IN (?,?) AND p.id<>? AND (?=1 OR n.archived_at IS NULL)
         UNION ALL
         SELECT p.id,p.note_id,p.parent_placement_id,p.position,n.title,n.is_protected,s.depth+1
         FROM placements p JOIN notes n ON n.id=p.note_id JOIN subtree s ON p.parent_placement_id=s.placementId
         WHERE s.depth<? AND n.deleted_at IS NULL AND n.id NOT IN (?,?) AND p.id<>? AND (?=1 OR n.archived_at IS NULL)
       )
       SELECT s.*, EXISTS(SELECT 1 FROM placements c JOIN notes cn ON cn.id=c.note_id
         WHERE c.parent_placement_id=s.placementId AND cn.deleted_at IS NULL AND cn.id NOT IN (?,?) AND c.id<>? AND (?=1 OR cn.archived_at IS NULL)) hasChildren
       FROM subtree s ORDER BY depth,position,placementId LIMIT ?`,
      )
      .all(
        placementId,
        ...visibility,
        maxDepth,
        ...visibility,
        ...visibility,
        maxNodes,
      ) as ExternalTreeNode[];
    return rows.map((row) => externalNodeFromRow(row));
  }

  function externalResolve(
    query: string,
    includeArchived = false,
    parentPlacementId?: string,
    limit = 20,
  ) {
    const visibility = externalVisibility(includeArchived);
    const escaped = query.replace(/[\\%_]/g, "\\$&");
    const parent = parentPlacementId ? "AND p.parent_placement_id=?" : "";
    const params = parentPlacementId
      ? [...visibility, ...visibility, `%${escaped}%`, parentPlacementId, limit]
      : [...visibility, ...visibility, `%${escaped}%`, limit];
    const rows = sqlite
      .prepare(
        externalNodeQuery(
          `AND n.is_protected=0 AND n.title LIKE ? ESCAPE '\\' ${parent}`,
          "p.position,p.id",
          limit,
        ),
      )
      .all(...params) as ExternalTreeNode[];
    return rows.map((row) => externalNodeFromRow(row));
  }

  function recentHistory(limit = 200, includeArchived = false) {
    const notes = sqlite
      .prepare(
        `SELECT id,title,updated_at updatedAt,deleted_at IS NOT NULL isTrashed,archived_at IS NOT NULL isArchived
         FROM notes
         WHERE id NOT IN (?,?,?) AND is_protected=0 ${includeArchived ? "" : "AND (deleted_at IS NOT NULL OR archived_at IS NULL)"}
         ORDER BY updated_at DESC
         LIMIT ?`,
      )
      .all(SYSTEM_ROOT_NOTE_ID, SYSTEM_TRASH_NOTE_ID, CALENDAR_NOTE_ID, limit) as Array<{
      id: string;
      title: string;
      updatedAt: number;
      isTrashed: boolean;
    }>;
    if (!notes.length) return [];
    const placements = sqlite
      .prepare(
        `WITH RECURSIVE paths(id) AS (
           SELECT id FROM placements WHERE note_id IN (SELECT value FROM json_each(?))
           UNION
           SELECT p.parent_placement_id FROM paths JOIN placements p ON p.id=paths.id
           WHERE p.parent_placement_id IS NOT NULL
         )
         SELECT p.id,p.note_id noteId,p.parent_placement_id parentPlacementId,n.title
         FROM paths JOIN placements p ON p.id=paths.id
         JOIN notes n ON n.id=p.note_id
         ORDER BY p.note_id,p.created_at,p.id`,
      )
      .all(JSON.stringify(notes.map((note) => note.id))) as Array<{
      id: string;
      noteId: string;
      parentPlacementId: string | null;
      title: string;
    }>;
    const byId = new Map(placements.map((placement) => [placement.id, placement]));
    const firstPlacementByNote = new Map<string, string>();
    for (const placement of placements) {
      if (!firstPlacementByNote.has(placement.noteId)) {
        firstPlacementByNote.set(placement.noteId, placement.id);
      }
    }
    const pathFor = (noteId: string) => {
      const path: string[] = [];
      const seen = new Set<string>();
      let placement = byId.get(firstPlacementByNote.get(noteId) ?? "");
      // The selected placement is the title shown above the breadcrumb, so only
      // include its ancestors. `seen` keeps corrupted legacy trees from looping.
      while (placement?.parentPlacementId && !seen.has(placement.id)) {
        seen.add(placement.id);
        placement = byId.get(placement.parentPlacementId);
        if (placement) path.push(placement.title);
      }
      return path.reverse();
    };
    return notes.map((note) => ({
      ...note,
      isTrashed: Boolean(note.isTrashed),
      path: pathFor(note.id),
      updatedAt: new Date(note.updatedAt).toISOString(),
    }));
  }
  function searchPage(input: NoteSearchQuery) {
    return sqlite.transaction(() => searchNotes(sqlite, input))();
  }
  function tagStats(placementId?: string): TagStats[] {
    const scope = placementId === undefined ? "" : "AND " + subtreeFilter(sqlite, placementId);
    const rows = sqlite
      .prepare(
        `SELECT jt.value tag, COUNT(*) count
         FROM notes n
         JOIN json_each(n.properties_json, '$.tags') jt
         WHERE n.deleted_at IS NULL AND n.is_protected=0 ${scope}
         GROUP BY jt.value
         ORDER BY count DESC, tag ASC
         LIMIT 100`,
      )
      .all(...(placementId === undefined ? [] : [placementId])) as TagStats[];
    return rows;
  }

  function externalPlacements(noteId: string) {
    const placements = sqlite
      .prepare(
        `SELECT id placementId,parent_placement_id parentPlacementId,position
         FROM placements WHERE note_id=? ORDER BY created_at,id`,
      )
      .all(noteId) as Array<{
      placementId: string;
      parentPlacementId: string | null;
      position: number;
    }>;
    return placements;
  }

  return {
    externalRoots,
    externalNode,
    externalChildren,
    externalSubtree,
    externalResolve,
    recentHistory,
    searchPage,
    tagStats,
    externalPlacements,
  };
}
