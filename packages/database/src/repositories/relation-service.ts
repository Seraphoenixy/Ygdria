import {
  CALENDAR_NOTE_ID,
  SYSTEM_ROOT_NOTE_ID,
  SYSTEM_TRASH_NOTE_ID,
  type GraphData,
  type GraphEdge,
  type NoteRelations,
} from "@ygdria/contracts";
import { type createDatabase } from "../connection.js";
import { decodeStoredContent, type ContentCodec } from "../content-codec.js";

type Store = ReturnType<typeof createDatabase>;

type DocumentNode = {
  type: string;
  text?: string;
  attrs?: { noteId?: string; title?: string };
  marks?: { type: string }[];
  content?: DocumentNode[];
};

function referenceContexts(document: DocumentNode, targetId: string) {
  const matches: Array<{ start: number; end: number; label: string }> = [];
  let text = "";
  function visit(node: DocumentNode, hidden = false) {
    const masked = hidden || node.marks?.some((mark) => mark.type === "redacted");
    if (node.type === "noteReference") {
      const label = masked ? "…" : node.attrs?.title || node.attrs?.noteId || "";
      const start = text.length;
      text += label;
      if (node.attrs?.noteId === targetId) matches.push({ start, end: text.length, label });
    } else if (node.type === "text") {
      text += masked ? "…" : (node.text ?? "").replace(/\s+/g, " ");
    } else {
      for (const child of node.content ?? []) visit(child, masked);
      text += " ";
    }
  }
  visit(document);
  return matches.map(({ start, end, label }, occurrence) => ({
    occurrence,
    before: (start > 48 ? "…" : "") + text.slice(Math.max(0, start - 48), start).trimStart(),
    label,
    after: text.slice(end, end + 48).trimEnd() + (text.length > end + 48 ? "…" : ""),
  }));
}

/** Read-only projections of noteReference nodes in saved documents. */
export class RelationService {
  constructor(private store: Store) {}

  listRelations(noteId: string): NoteRelations {
    const targets = this.store.sqlite
      .prepare(
        `
      SELECT n.id noteId, n.title, n.is_protected isProtected
      FROM note_links l JOIN notes n ON n.id=l.target_note_id
      JOIN notes source ON source.id=l.note_id
      WHERE l.note_id=? AND n.id<>l.note_id AND n.deleted_at IS NULL
        AND source.deleted_at IS NULL AND source.is_protected=0
      ORDER BY n.title,n.id
    `,
      )
      .all(noteId) as Array<{ noteId: string; title: string; isProtected: number }>;
    const sources = this.store.sqlite
      .prepare(
        `
      SELECT n.id noteId, n.title, n.content_data data, n.content_codec codec
      FROM note_links l JOIN notes n ON n.id=l.note_id
      JOIN notes target ON target.id=l.target_note_id
      WHERE l.target_note_id=? AND n.id<>l.target_note_id AND target.deleted_at IS NULL
        AND n.deleted_at IS NULL AND n.is_protected=0 AND n.type='text'
      ORDER BY n.title,n.id
    `,
      )
      .iterate(noteId) as Iterable<{
      noteId: string;
      title: string;
      data: Buffer;
      codec: ContentCodec;
    }>;
    const backlinks: NoteRelations["backlinks"] = [];
    for (const source of sources) {
      const document = JSON.parse(decodeStoredContent(source.data, source.codec));
      for (const context of referenceContexts(document, noteId)) {
        backlinks.push({
          noteId: source.noteId,
          title: source.title,
          isProtected: false,
          ...context,
        });
      }
    }
    return {
      outgoingLinks: targets.map(({ noteId, title, isProtected }) => ({
        noteId,
        title: isProtected ? "" : title,
        isProtected: Boolean(isProtected),
      })),
      backlinks,
    };
  }

  /**
   * Read-only projection for the knowledge graph view: every non-deleted,
   * non-system note as a node, internal body links
   * (noteReference nodes) as edges. Protected notes appear as title-less
   * nodes — their stored content is ciphertext only the holding client can
   * decrypt, so their body links are invisible here.
   */
  graph(): GraphData {
    const nodes = (
      this.store.sqlite
        .prepare(
          "SELECT id,CASE WHEN is_protected=1 THEN '' ELSE title END title,is_protected isProtected FROM notes WHERE deleted_at IS NULL AND id NOT IN (?,?,?) ORDER BY title,id",
        )
        .all(SYSTEM_ROOT_NOTE_ID, SYSTEM_TRASH_NOTE_ID, CALENDAR_NOTE_ID) as Array<{
        id: string;
        title: string;
        isProtected: number;
      }>
    ).map((row) => ({ id: row.id, title: row.title, isProtected: Boolean(row.isProtected) }));
    const nodeIds = new Set(nodes.map((node) => node.id));
    const edges: GraphEdge[] = [];
    // Body links come from the note_links projection (kept in step with every
    // content write), so this read never decodes stored documents. The join
    // drops links whose source note is deleted; dangling targets are filtered
    // by the node membership check.
    for (const row of this.store.sqlite
      .prepare(
        "SELECT l.note_id sourceNoteId, l.target_note_id targetNoteId FROM note_links l JOIN notes n ON n.id = l.note_id WHERE n.deleted_at IS NULL AND n.is_protected = 0",
      )
      .all() as Array<{ sourceNoteId: string; targetNoteId: string }>)
      if (
        row.sourceNoteId !== row.targetNoteId &&
        nodeIds.has(row.sourceNoteId) &&
        nodeIds.has(row.targetNoteId)
      )
        edges.push({ source: row.sourceNoteId, target: row.targetNoteId, kind: "link" });
    return { nodes, edges };
  }
}
