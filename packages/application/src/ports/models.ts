export type PlacementSnapshot = {
  placements: Array<{
    id: string;
    noteId: string;
    parentPlacementId: string | null;
    position: number;
    createdAt: number;
    updatedAt: number;
  }>;
  autoTrashedNoteIds: string[];
};
// Row shapes returned by better-sqlite3 queries. These mirror the column
// aliases used in the SQL strings and replace `any` escapes at query sites.
export type NoteRow = {
  id: string;
  title: string;
  type: string;
  content_data: Buffer;
  content_codec: string;
  properties_json: string;
  version: number;
  archived_at: number | null;
  created_at: number;
  updated_at: number;
  is_protected: 0 | 1;
};
export type TreeRow = {
  protectedVersion?: number | null;
  placementId: string;
  noteId: string;
  parentPlacementId: string | null;
  position: number;
  title: string;
  contentData: Buffer | null;
  contentCodec: string;
  isProtected: 0 | 1;
  type: string;
  isTrashed: 0 | 1;
  isArchived: 0 | 1;
  isSystem: 0 | 1;
  isCalendar: 0 | 1;
  isTrash: 0 | 1;
};
export type PositionRow = { p: number };
export type ArchivedNoteRow = {
  id: string;
  title: string;
  archivedAt: number;
  updatedAt: number;
};
export type RevisionRow = {
  id: string;
  contentHash: string;
  createdAt: number;
};
export type SearchRow = {
  noteId: string;
  title: string;
  snippet: string;
  updatedAt: number;
  isArchived: 0 | 1;
};
export type IdRow = { id: string };
export type NoteIdRow = { note_id: string };
export type ExternalTreeNode = {
  placementId: string;
  noteId: string;
  parentPlacementId: string | null;
  position: number;
  title: string;
  isProtected: boolean;
  hasChildren: boolean;
};
