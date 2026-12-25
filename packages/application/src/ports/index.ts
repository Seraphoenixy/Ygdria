export interface AttachmentStorageAdapter {
  openStored(key: string): import("node:stream").Readable | undefined;
  storedMime(key: string): Promise<string | undefined>;
  copyToTemporary(key: string, destination: string): Promise<boolean>;
  inspectTemporaryFile(tempFilePath: string):
    | Promise<{ size: number; contentHash: string; mimeType: string }>
    | {
        size: number;
        contentHash: string;
        mimeType: string;
      };
  moveToStorage(tempFilePath: string, storageKey: string): Promise<void> | void;
  deleteTemporaryFile(tempFilePath: string): Promise<void> | void;
  deleteStorageFile(storageKey: string): Promise<void> | void;
  /** Returns keys below Ygdria's attachment storage root only. */
  listStorageKeys(): Promise<string[]> | string[];
  storageModifiedAt?(storageKey: string): Promise<number | undefined> | number | undefined;
}

export * from "./models.js";
export * from "./records.js";
export * from "./sync.js";
import type { NoteSearchPage, NoteSearchQuery, TagStats } from "@ygdria/contracts";
import type { ExternalTreeNode, NoteRow } from "./models.js";
import type { ContentCodec, RecordRepository } from "./records.js";

export type ChangeKind = "created" | "updated" | "deleted";
type Encoded = { data: Buffer; codec: ContentCodec; size: number };
type ExternalPage = { items: ExternalTreeNode[]; nextCursor: string | null };
export interface NoteQueries {
  externalRoots(includeArchived?: boolean, limit?: number, cursor?: string): ExternalPage;
  externalChildren(
    id: string,
    includeArchived?: boolean,
    limit?: number,
    cursor?: string,
  ): ExternalPage;
  externalNode(id: string, includeArchived?: boolean): ExternalTreeNode;
  externalResolve(
    query: string,
    includeArchived?: boolean,
    parent?: string,
    limit?: number,
  ): ExternalTreeNode[];
  externalSubtree(
    id: string,
    includeArchived?: boolean,
    depth?: number,
    limit?: number,
  ): ExternalTreeNode[];
  recentHistory(
    limit?: number,
    includeArchived?: boolean,
  ): { id: string; title: string; updatedAt: string; isTrashed: boolean; path: string[] }[];
  searchPage(input: NoteSearchQuery): NoteSearchPage;
  tagStats(placementId?: string): TagStats[];
  externalPlacements(
    noteId: string,
  ): { placementId: string; parentPlacementId: string | null; position: number }[];
}

export interface Notebook extends RecordRepository {
  queries: NoteQueries;
  attachmentByHash(
    hash: string,
    id?: string,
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
  setAttachmentMime(id: string, type: string): void;
  trashNote(id: string, trash: string): (NoteRow & { deleted_at: number }) | undefined;
  version(): number;
  run<T>(work: () => T): T;
  enableSecureDeletion(): void;
  purgePlaintextResidue(): void;
  addNoteToSearchIndex(id: string): void;
  removeNoteFromSearchIndex(id: string): void;
  replaceNoteLinks(id: string, data: Buffer, codec: ContentCodec, code?: boolean): void;
  pruneNoteRevisions(id: string): void;
  recordChange(
    type: string,
    id: string,
    kind: ChangeKind,
    timestamp?: number,
    sourceKey?: string,
  ): void;
  recordChanges(
    changes: Array<{ entityType: string; entityId: string; changeKind: ChangeKind }>,
  ): void;
  referencedAttachmentIds(visit?: (id: string, noteId: string, title: string) => void): Set<string>;
  readAttachmentIds(data: Buffer, codec: ContentCodec): Set<string>;
  enqueueStorageCleanup(key: string, reason: string, at?: number): void;
  clearUnreferencedAttachments(reason: string): string[];
  decodeStoredContent(data: Buffer, codec: ContentCodec): string;
  encodeDocumentContent(value: string): Encoded;
  encodeCiphertextContent(value: string): Encoded;
  rawContentHash(value: string): string;
  stableContentHash(value: unknown): string;
}

export interface AccessStore {
  probe(): void;
  initialized(): boolean;
  read(key: string): string | null;
  write(key: string, value: string, time: number): void;
  remove(key: string): void;
  run<T>(operation: () => T): T;
  protectedIds(): string[];
  replaceCiphertext(id: string, version: number, ciphertext: string, time: number): boolean;
}
