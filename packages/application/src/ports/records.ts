import type {
  ArchivedNoteRow,
  IdRow,
  NoteIdRow,
  NoteRow,
  PlacementSnapshot,
  RevisionRow,
  TreeRow,
} from "./models.js";
export type ContentCodec = "identity" | "zstd-v1" | "ciphertext-v1";
export interface NoteRecords {
  nextPosition(parentPlacementId: string): { p: number };
  insertNote(input: {
    id: string;
    title: string;
    type: string;
    data: Buffer;
    codec: ContentCodec;
    size: number;
    hash: string;
    text: string;
    properties: string;
    version: 1;
    deletedAt: null;
    createdAt: number;
    updatedAt: number;
  }): { changes: number };
  insertPlacement(input: {
    id: string;
    noteId: string;
    parentId: string;
    position: number;
    createdAt: number;
    updatedAt: number;
  }): { changes: number };
  calendarNote(dayPlacementId: string): { noteId?: string } | undefined;
  readNote(noteId: string): NoteRow | undefined;
  archiveTime(noteId: string): { archivedAt: number | null } | undefined;
  archiveState(
    noteId: string,
  ): { deleted_at: number | null; archived_at: number | null; is_protected: number } | undefined;
  setArchive(archivedAt: number | null, updatedAt: number, id: string): { changes: number };
  protectionState(
    noteId: string,
  ):
    | Pick<NoteRow, "version" | "type" | "is_protected" | "content_data" | "content_codec">
    | undefined;
  protectNote(input: {
    expectedVersion: number;
    data: Buffer;
    codec: ContentCodec;
    size: number;
    hash: string;
    updatedAt: number;
    id: string;
  }): { changes: number };
  revisionIds(noteId: string): Array<{ id: string }>;
  removeRevisions(noteId: string): { changes: number };
  unprotectNote(input: {
    expectedVersion: number;
    title: string;
    data: Buffer;
    codec: ContentCodec;
    size: number;
    hash: string;
    text: string;
    properties: string;
    updatedAt: number;
    id: string;
  }): { changes: number };
  archivedNotes(): ArchivedNoteRow[];
  isDeleted(noteId: string): boolean;
  saveCiphertext(input: {
    data: Buffer;
    codec: string;
    size: number;
    hash: string;
    updatedAt: number;
    id: string;
    expectedVersion: number;
  }): { changes: number };
  insertRevision(input: {
    id: string;
    noteId: string;
    data: Buffer;
    codec: ContentCodec;
    hash: string | undefined;
    createdAt: number;
  }): { changes: number };
  properties(noteId: string): { properties_json: string } | undefined;
  changeType(input: {
    title: string;
    type: string;
    data: Buffer;
    codec: ContentCodec;
    size: number;
    hash: string;
    text: string;
    properties: string;
    updatedAt: number;
    id: string;
    expectedVersion: number;
  }): { changes: number };
  saveDocument(input: {
    title: string;
    data: Buffer;
    codec: ContentCodec;
    size: number;
    hash: string | undefined;
    text: string;
    properties: string;
    updatedAt: number;
    id: string;
    expectedVersion: number;
  }): { changes: number };
  saveAttributes(input: {
    title: string;
    properties: string;
    updatedAt: number;
    noteId: string;
    expectedVersion: number;
  }): { changes: number };
  readableDocuments(): Iterable<{ contentData: Buffer; contentCodec: ContentCodec }>;
  attachmentKey(attachmentId: string): { storageKey: string } | undefined;
  removeAttachment(attachmentId: string): { changes: number };
  activeParent(placementId: string): boolean;
  descendant(ancestorId: string, placementId: string): boolean;
  placementSubtree(placementId: string): PlacementSnapshot["placements"];
  subtreeNoteIds(noteId: string): NoteIdRow[];
  placementsForNote(noteId: string): Array<{ id: string }>;
  hasAnyPlacement(noteId: string): boolean;
  moveToTrash(deletedAt: number, updatedAt: number, id: string): { changes: number };
  trashPosition(trashId: string): { position: number };
  insertTrashPlacement(input: {
    id: string;
    noteId: string;
    parentId: string;
    position: number;
    createdAt: number;
    updatedAt: number;
  }): { changes: number };
  lastRevision(noteId: string): { createdAt: number } | undefined;
  calendarPosition(parentPlacementId: string, title: string): { id: string } | undefined;
}

export interface TreeRecords {
  childExists(noteId: string): boolean;
  placementIds(noteId: string): IdRow[];
  detachNote(noteId: string): { changes: number };
  recentDeletions(): Array<{ id: string; snapshot_json: string }>;
  trashPlacements(noteId: string, trashId: string): Array<{ id: string }>;
  deletePosition(id: string): { changes: number };
  rememberOrigins(noteId: string, placements: PlacementSnapshot["placements"]): void;
  origins(noteId: string): PlacementSnapshot["placements"];
  restoreNote(t: number, noteId: string): { changes: number };
  placed(noteId: string): boolean;
  restorePosition(
    id: string,
    noteId: string,
    parentId: string | null,
    position: number,
    createdAt: number,
    updatedAt: number,
  ): { changes: number };
  liveNote(noteId: string): boolean;
  purgeCandidates(
    root: string,
    trash: string,
    before: number | null,
    cutoff: number | null,
  ): IdRow[];
  deleteTrashed(noteId: string): { updatedAt: number } | undefined;
  tree(input: {
    root: string;
    trash: string;
    calendar: string;
    trashPlacement: string;
    trashParent: string;
  }): TreeRow[];
  children(input: {
    root: string;
    trash: string;
    trashPlacement: string;
    parent: string;
    trashParent: string;
  }): Omit<TreeRow, "contentData" | "contentCodec">[];
  rootNote(placementId: string): IdRow | undefined;
  anyAttachment(): boolean;
  subtreeSizes(
    placementId: string,
    withAttachments: number,
  ): Iterable<{
    id: string;
    logical: number;
    stored: number;
    metadata: number;
    contentData: Buffer | null;
    codec: ContentCodec;
  }>;
  attachmentSize(id: string): { size: number } | undefined;
  existingPositions(ids: string[]): Array<{ id: string }>;
  siblings(input: {
    parentId: string;
    ids: string[];
    root: string;
    trash: string;
    calendar: string;
  }): Array<{ id: string }>;
  movePosition(parentId: string, position: number, at: number, id: string): { changes: number };
  markOrder(parentPlacementId: string, updatedAt: number): { changes: number };
  pruneDeletions(cutoff: number, keep: number): { changes: number };
  saveUndo(undoId: string, snapshot: string, time: number): { changes: number };
  undoSnapshot(undoId: string): { snapshot_json: string } | undefined;
  hasPosition(id: string): boolean;
  hasNote(noteId: string): boolean;
  deleteTrashPlacement(noteId: string, trashId: string): { changes: number };
  markUndone(now: number, undoId: string): { changes: number };
}

export interface HistoryRecords {
  revisions(noteId: string): RevisionRow[];
  revisedNotes(): Array<{ noteId: string }>;
  staleRevisions(noteId: string, limit: number): IdRow[];
  removeRevision(id: string): { changes: number };
  revision(
    revisionId: string,
    noteId: string,
  ):
    | {
        contentData: Buffer;
        contentCodec: ContentCodec;
        noteType: "code" | "text" | null;
        codeLanguage: string | null;
      }
    | undefined;
}

export interface ReconciliationRecords {
  peerObjects(peer: string): Array<{ id: string; pendingGeneration: number | null }>;
  allIds(): Array<{ id: string }>;
  outCursor(peer: string): { seq: number } | undefined;
  absentNote(
    id: string,
  ): { title: string; isProtected: number; deletedAt: number | null; type: string } | undefined;
  forgetObject(peer: string, id: string): { changes: number };
  changedLocally(id: string, sequence: number): boolean;
  copyNote(input: {
    replacement: string;
    title: string;
    deletedAt: number | null;
    createdAt: number;
    updatedAt: number;
    id: string;
  }): { changes: number };
  copyPlacement(input: {
    id: string;
    noteId: string;
    parentId: string;
    createdAt: number;
    updatedAt: number;
  }): { changes: number };
  copyBody(replacement: string): { data: Buffer; codec: ContentCodec };
  sourceRevisions(id: string): Array<{ id: string }>;
  copyRevision(revisionId: string, replacement: string, id: string): { changes: number };
  copyPosition(replacement: string): { id: string };
  rememberCopy(peer: string, replacement: string, generation: number): { changes: number };
  childPositions(id: string): Array<{ id: string }>;
  rerootChild(SYSTEM_ROOT_PLACEMENT_ID: string, now: number, id: string): { changes: number };
}

export interface ExternalRecords {
  pruneReceipts(before: number): { changes: number };
  receipt(scope: string, key: string): { request_hash: string; result_json: string } | undefined;
  saveReceipt(input: {
    scope: string;
    key: string;
    hash: string;
    result: string;
    createdAt: number;
  }): { changes: number };
}

export interface AttachmentRecords {
  attachment(
    id: string,
  ):
    | { id: string; filename: string; mimeType: string; size: number; storageKey: string }
    | undefined;
  uploadTarget(noteId: string, includeTrashed: number): { isProtected: number } | undefined;
  digestById(attachmentId: string): { contentHash: string; size: number } | undefined;
  findDuplicate(
    hash: string,
    size: number,
    attachmentId: string | null,
    matchId: string | null,
  ):
    | {
        id: string;
        filename: string;
        mimeType: string;
        size: number;
        storageKey: string;
        contentHash: string;
        createdAt: number;
      }
    | undefined;
  insertAttachment(input: {
    attachmentId: string;
    filename: string;
    mimeType: string;
    size: number;
    storageKey: string;
    contentHash: string;
    t: number;
  }): { changes: number };
  allAttachmentIds(): { id: string }[];
  overview(): Array<{
    id: string;
    filename: string;
    mimeType: string;
    size: number;
    contentHash: string;
    createdAt: number;
  }>;
  storageKeys(): { storageKey: string }[];
  pendingJobs(): { id: string; storageKey: string }[];
  keyInUse(storageKey: string): boolean;
  finishReused(now: number, id: string): { changes: number };
  finishCleanup(now: number, id: string): { changes: number };
  failCleanup(error: string, id: string): { changes: number };
}

export type RecordRepository = NoteRecords &
  TreeRecords &
  HistoryRecords &
  ReconciliationRecords &
  ExternalRecords &
  AttachmentRecords;
