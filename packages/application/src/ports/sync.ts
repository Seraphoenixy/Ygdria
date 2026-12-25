import type { ContentCodec } from "./records.js";
export type NoteAttachments = {
  content_data: Buffer;
  content_codec: ContentCodec;
  is_protected: number;
  type: string;
};
export interface SyncWrites {
  remember(peer: string, id: string): void;
  lastDelete(entityType: string, entityId: string): { deletedAt: number | null };
  versionTime(noteId: string): { updatedAt: number } | undefined;
  noteState(noteId: string):
    | {
        title: string;
        type: string;
        contentHash: string;
        isProtected: number;
        propertiesJson: string;
        version: number;
        deletedAt: number | null;
        archivedAt: number | null;
        updatedAt: number;
      }
    | undefined;
  attachmentRows(): Array<{ id: string; storageKey: string }>;
  removeAttachment(id: string): { changes: number };
  deletionState(entityId: string): { deletedAt: number | null } | undefined;
  purgeNote(entityId: string): NoteAttachments;
  trashNote(deletedAt: number, updatedAt: number, id: string, before: number): { changes: number };
  hasTrash(entityId: string, trashId: string): boolean;
  trashIndex(trashId: string): { p: number };
  addTrash(input: {
    id: string;
    noteId: string;
    parent: string;
    position: number;
    created: number;
    updated: number;
  }): { changes: number };
  previousNote(id: string): (NoteAttachments & { content_hash: string }) | undefined;
  upsertNote(input: {
    id: unknown;
    title: unknown;
    type: unknown;
    data: Buffer;
    codec: unknown;
    size: unknown;
    hash: unknown;
    plainText: unknown;
    protectedFlag: number;
    properties: unknown;
    version: unknown;
    deletedAt: unknown;
    archivedAt: unknown;
    createdAt: unknown;
    updatedAt: number;
  }): { changes: number };
  trashRows(id: string, trashId: string): Array<{ id: string }>;
  removePlacement(id: string): { changes: number };
  livePlacements(id: string, trashId: string): Array<{ id: string }>;
  replaceTrash(input: {
    id: string;
    noteId: string;
    parent: string;
    position: number;
    created: number;
    updated: number;
  }): { changes: number };
  orderVersion(parentPlacementId: string, updatedAt: number): { changes: number };
  currentPositions(
    parent: string,
    root: string,
    trash: string,
    calendar: string,
  ): Array<{ id: string }>;
  setPosition(
    position: number,
    updatedAt: unknown,
    id: string,
    parentId: unknown,
  ): { changes: number };
  removeOlderPlacement(entityId: string, timestamp: number): { changes: number };
  upsertPlacement(input: {
    id: unknown;
    noteId: string;
    parent: {} | null;
    position: unknown;
    createdAt: unknown;
    updatedAt: number;
    keepLocation: boolean;
  }): { changes: number };
  removeRevision(entityId: string): { changes: number };
  saveRevision(input: {
    noteType: "code" | "text" | null;
    codeLanguage: string | null;
    id: string;
    noteId: string;
    data: Buffer;
    codec: string;
    hash: string;
    createdAt: number;
    parentId: string;
  }): { changes: number };
  removeSetting(entityId: string, timestamp: number): { changes: number };
  upsertSetting(key: string, value: string, updatedAt: number): { changes: number };
}
