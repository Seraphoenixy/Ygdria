import type Database from "better-sqlite3";
import {
  attachmentIdsFromSerializedDocument,
  attachmentIdsFromDocument,
  noteReferenceIdsFromSerializedDocument,
  noteReferenceIdsFromDocument,
} from "@ygdria/document";
import { decodeStoredContent, referenceDocument, type ContentCodec } from "../content-codec.js";

export function readAttachmentIds(data: Uint8Array, codec: ContentCodec) {
  const document = referenceDocument(data, codec, "image");
  return document ? attachmentIdsFromSerializedDocument(document) : new Set<string>();
}

// 空标识仅用于标记无法核实的正文，阻止从不完整的引用集合推断附件可删除。
export function registerAttachmentExtractor(sqlite: Database.Database) {
  sqlite.function("ygdria_attachment_ids", { deterministic: true }, (data, codec) => {
    try {
      const doc = JSON.parse(decodeStoredContent(data as Buffer, codec as ContentCodec));
      if (doc?.type === "doc" && (doc.content === undefined || Array.isArray(doc.content)))
        return JSON.stringify([...attachmentIdsFromDocument(doc)]);
    } catch {
      // 损坏的正文保留在原表，供维护检查定位。
    }
    return '[""]';
  });
}

export function rebuildAttachmentReferences(sqlite: Database.Database) {
  sqlite.exec(`
   DELETE FROM note_attachments;
   INSERT INTO note_attachments(note_id,attachment_id)
   SELECT n.id,j.value FROM notes n,json_each(ygdria_attachment_ids(n.content_data,n.content_codec)) j
   WHERE n.type='text' AND n.is_protected=0;
 `);
}

/** Trashed notes retain attachments. Only live notes appear in the owner list. */
export function referencedAttachmentIds(
  sqlite: Database.Database,
  onLiveOwner?: (id: string, noteId: string, title: string) => void,
) {
  const ids = new Set<string>();
  if (!onLiveOwner) {
    for (const id of sqlite
      .prepare("SELECT DISTINCT attachment_id FROM note_attachments")
      .pluck()
      .iterate() as Iterable<string>)
      ids.add(id);
  } else {
    const rows = sqlite
      .prepare(
        `SELECT r.attachment_id id,n.id noteId,n.title,n.deleted_at deletedAt
      FROM note_attachments r JOIN notes n ON n.id=r.note_id`,
      )
      .iterate() as Iterable<{
      id: string;
      noteId: string;
      title: string;
      deletedAt: number | null;
    }>;
    for (const row of rows) {
      ids.add(row.id);
      if (row.deletedAt === null && row.id) onLiveOwner(row.id, row.noteId, row.title);
    }
  }
  if (ids.has("")) {
    for (const id of sqlite
      .prepare("SELECT id FROM attachments")
      .pluck()
      .iterate() as Iterable<string>)
      ids.add(id);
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

function visitLinks(
  sqlite: Database.Database,
  visit: (id: string, targets: Set<string>, attachments: Set<string>) => void,
) {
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
      visit(row.id, noteReferenceIdsFromDocument(document), attachmentIdsFromDocument(document));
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
  stale += Number(
    sqlite
      .prepare(
        "SELECT COUNT(*) FROM note_attachments a LEFT JOIN notes n ON n.id=a.note_id WHERE n.id IS NULL OR n.type<>'text' OR n.is_protected=1",
      )
      .pluck()
      .get(),
  );
  const findAttachments = sqlite
    .prepare("SELECT attachment_id FROM note_attachments WHERE note_id=?")
    .pluck();
  visitLinks(sqlite, (id, targets, attachments) => {
    for (const attachment of findAttachments.all(id) as string[])
      if (!attachments.delete(attachment)) stale++;
    missing += attachments.size;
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
    sqlite.prepare("DELETE FROM note_attachments").run();
    const attach = sqlite.prepare(
      "INSERT INTO note_attachments(note_id,attachment_id) VALUES (?,?)",
    );
    visitLinks(sqlite, (id, targets, attachments) => {
      for (const attachment of attachments) attach.run(id, attachment);
      for (const target of targets) {
        insert.run(id, target);
        count++;
      }
    });
    return count;
  })();
}
