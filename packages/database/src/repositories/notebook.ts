import type { Notebook, NoteRow } from "@ygdria/application/ports";
import { type SqliteDatabase } from "../connection.js";
import {
  decodeStoredContent,
  encodeCiphertextContent,
  encodeDocumentContent,
} from "../content-codec.js";
import { rawContentHash, stableContentHash } from "../content-hash.js";
import {
  readAttachmentIds,
  referencedAttachmentIds,
  replaceNoteLinks,
} from "../projections/note-links.js";
import { addNoteToSearchIndex, removeNoteFromSearchIndex } from "../projections/search-index.js";
import { pruneNoteRevisions } from "../retention-policy.js";
import { getMaxChangeId, recordChange, recordChanges } from "../sync-change-log.js";
import { clearUnreferencedAttachments, enqueueStorageCleanup } from "./attachment-cleanup.js";
import { createQueries } from "./queries.js";
import { recordRepository } from "./records.js";

export function notebook(sqlite: SqliteDatabase): Notebook {
  return {
    ...recordRepository(sqlite),
    queries: createQueries(sqlite),
    attachmentByHash(hash, id) {
      const query =
        "SELECT id,filename,mime_type mimeType,size,storage_key storageKey,content_hash contentHash,created_at createdAt FROM attachments WHERE content_hash=?";
      return (
        id === undefined
          ? sqlite.prepare(query + " LIMIT 1").get(hash)
          : sqlite.prepare(query + " AND id=?").get(hash, id)
      ) as ReturnType<Notebook["attachmentByHash"]>;
    },
    setAttachmentMime(id, type) {
      sqlite.prepare("UPDATE attachments SET mime_type=? WHERE id=?").run(type, id);
    },
    run: (work) => sqlite.transaction(work)(),
    version: () => getMaxChangeId(sqlite),
    trashNote: (id, trash) =>
      sqlite
        .prepare(
          `SELECT n.* FROM notes n WHERE n.id=? AND n.deleted_at IS NOT NULL
       AND EXISTS(SELECT 1 FROM placements p WHERE p.note_id=n.id AND p.parent_placement_id=?)`,
        )
        .get(id, trash) as (NoteRow & { deleted_at: number }) | undefined,
    enableSecureDeletion: () => sqlite.pragma("secure_delete=ON"),
    purgePlaintextResidue() {
      sqlite.pragma("wal_checkpoint(TRUNCATE)");
      sqlite.exec("VACUUM");
      sqlite.pragma("wal_checkpoint(TRUNCATE)");
    },
    decodeStoredContent,
    encodeDocumentContent,
    encodeCiphertextContent,
    rawContentHash,
    stableContentHash,
    readAttachmentIds,
    addNoteToSearchIndex: (id) => addNoteToSearchIndex(sqlite, id),
    removeNoteFromSearchIndex: (id) => removeNoteFromSearchIndex(sqlite, id),
    replaceNoteLinks: (...args) => replaceNoteLinks(sqlite, ...args),
    recordChange: (...args) => recordChange(sqlite, ...args),
    recordChanges: (changes) => recordChanges(sqlite, changes),
    pruneNoteRevisions: (id) => pruneNoteRevisions(sqlite, id),
    referencedAttachmentIds: (visit) => referencedAttachmentIds(sqlite, visit),
    enqueueStorageCleanup: (...args) => enqueueStorageCleanup(sqlite, ...args),
    clearUnreferencedAttachments: (reason) => clearUnreferencedAttachments(sqlite, reason),
  };
}
