import type Database from "better-sqlite3";
import {
  attachmentIdsFromSerializedDocument,
  noteReferenceIdsFromSerializedDocument,
  noteReferenceIdsFromDocument,
} from "@ygdria/document";
import { decodeStoredContent, referenceDocument, type ContentCodec } from "../content-codec.js";

export function readAttachmentIds(data: Uint8Array, codec: ContentCodec) {
  const document = referenceDocument(data, codec, "image");
  return document ? attachmentIdsFromSerializedDocument(document) : new Set<string>();
}

/** Trashed notes retain attachments. Only live notes appear in the owner list. */
export function referencedAttachmentIds(
  sqlite: Database.Database,
  onLiveOwner?: (id: string, noteId: string, title: string) => void,
) {
  const ids = new Set<string>();
  const owners = onLiveOwner ? "id,title,deleted_at deletedAt," : "";
  const rows = sqlite
    .prepare(
      `SELECT ${owners} content_data contentData,content_codec contentCodec
       FROM notes WHERE is_protected=0 AND type<>'code'`,
    )
    .iterate() as Iterable<{
    contentData: Buffer;
    contentCodec: ContentCodec;
    id: string;
    title: string;
    deletedAt: number | null;
  }>;
  for (const row of rows) {
    for (const id of readAttachmentIds(row.contentData, row.contentCodec)) {
      ids.add(id);
      if (onLiveOwner && row.deletedAt === null) onLiveOwner(id, row.id, row.title);
    }
  }
  return ids;
}

/**
 * Derived projection of internal body links. Every `noteReference` node in a
 * note's stored document becomes one (note_id, target_note_id) row, mirroring
 * how notes_fts mirrors searchable text. Consumers (the knowledge graph, the
 * future backlink views) read this table instead of decoding every stored
 * document on demand.
 *
 * Dangling targets are allowed — a note may link to one that was deleted or
 * never existed — so `target_note_id` deliberately has no foreign key. Readers
 * join `notes` when they need only live notes.
 *
 * Maintenance rule: every write path that changes a note's stored content
 * (domain create/update and the sync apply bypass) must call
 * `replaceNoteLinks` inside the same transaction. Deletions need no handling:
 * the cascade on `note_id` removes links with their note.
 */

/** Extract link targets from stored content; [] for protected/code/invalid. */
export function readNoteLinkTargets(
  contentData: Buffer | Uint8Array,
  codec: ContentCodec,
): string[] {
  // Protected bodies are ciphertext and code notes carry plain text — neither
  // can contain a noteReference node, and parsing them is pointless.
  if (codec === "ciphertext-v1") return [];
  try {
    const document = referenceDocument(contentData, codec, "noteReference");
    return document ? [...noteReferenceIdsFromSerializedDocument(document)] : [];
  } catch {
    return [];
  }
}

/** Replace the stored link rows of one note. Call inside the writing transaction. */
export function replaceNoteLinks(
  sqlite: Database.Database,
  noteId: string,
  contentData: Buffer | Uint8Array,
  codec: ContentCodec,
  code = false,
): void {
  sqlite.prepare("DELETE FROM note_links WHERE note_id=?").run(noteId);
  if (code || codec === "ciphertext-v1") return;
  const insert = sqlite.prepare(
    "INSERT OR IGNORE INTO note_links (note_id,target_note_id) VALUES (?,?)",
  );
  for (const target of readNoteLinkTargets(contentData, codec)) insert.run(noteId, target);
}

function visitLinks(sqlite: Database.Database, visit: (id: string, targets: Set<string>) => void) {
  const rows = sqlite
    .prepare("SELECT id,content_data,content_codec FROM notes WHERE is_protected=0 AND type='text'")
    .iterate() as Iterable<{ id: string; content_data: Buffer; content_codec: ContentCodec }>;
  for (const row of rows) {
    try {
      const document = JSON.parse(decodeStoredContent(row.content_data, row.content_codec));
      if (
        document?.type !== "doc" ||
        (document.content !== undefined && !Array.isArray(document.content))
      ) {
        throw new Error("Invalid document");
      }
      visit(row.id, noteReferenceIdsFromDocument(document));
    } catch (cause) {
      throw new Error(`Cannot project links for note ${row.id}`, { cause });
    }
  }
}

export function inspectNoteLinks(sqlite: Database.Database) {
  const find = sqlite.prepare("SELECT target_note_id FROM note_links WHERE note_id=?").pluck();
  let missing = 0;
  let stale = Number(
    sqlite
      .prepare(
        "SELECT COUNT(*) FROM note_links l LEFT JOIN notes n ON n.id=l.note_id WHERE n.id IS NULL OR n.type<>'text' OR n.is_protected=1",
      )
      .pluck()
      .get(),
  );
  visitLinks(sqlite, (id, targets) => {
    for (const target of find.all(id) as string[]) if (!targets.delete(target)) stale++;
    missing += targets.size;
  });
  return { missing, stale };
}

export function rebuildNoteLinks(sqlite: Database.Database): number {
  return sqlite.transaction(() => {
    sqlite.prepare("DELETE FROM note_links").run();
    const insert = sqlite.prepare("INSERT INTO note_links (note_id,target_note_id) VALUES (?,?)");
    let count = 0;
    visitLinks(sqlite, (id, targets) => {
      for (const target of targets) {
        insert.run(id, target);
        count++;
      }
    });
    return count;
  })();
}
