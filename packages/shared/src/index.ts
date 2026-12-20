import { z } from "zod";
export * from "./data-health.js";
export { plainText } from "./plain-text.js";

/** Stable IDs for the single system root of every knowledge base. */
export const SYSTEM_ROOT_NOTE_ID = "00000000-0000-4000-8000-000000000001";
export const SYSTEM_ROOT_PLACEMENT_ID = "00000000-0000-4000-8000-000000000002";
export const SYSTEM_TRASH_NOTE_ID = "00000000-0000-4000-8000-000000000003";
export const SYSTEM_TRASH_PLACEMENT_ID = "00000000-0000-4000-8000-000000000004";
export const CALENDAR_NOTE_ID = "00000000-0000-4000-8000-000000000005";
export const CALENDAR_PLACEMENT_ID = "00000000-0000-4000-8000-000000000006";

export const noteTypes = ["text", "code"] as const;
export const noteContentSchema = z
  .object({ type: z.string(), content: z.array(z.unknown()).optional() })
  .passthrough();
export type NoteContent = z.infer<typeof noteContentSchema>;

const attachmentSourcePattern = /^\/api\/v1\/attachments\/([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})(?:[/?#]|$)/i;

/**
 * Returns attachment IDs referenced by image nodes in a TipTap document.
 * Text, code blocks, and arbitrary node attributes are deliberately ignored:
 * a URL-looking string in those locations is not an attachment reference.
 */
export function attachmentIdsFromDocument(content: unknown): Set<string> {
  const ids = new Set<string>();
  const visit = (node: unknown) => {
    if (!node || typeof node !== "object") return;
    const value = node as { type?: unknown; attrs?: unknown; content?: unknown };
    if (value.type === "image" && value.attrs && typeof value.attrs === "object") {
      const src = (value.attrs as { src?: unknown }).src;
      if (typeof src === "string") {
        const match = attachmentSourcePattern.exec(src);
        if (match) ids.add(match[1]);
      }
    }
    if (Array.isArray(value.content)) value.content.forEach(visit);
  };
  visit(content);
  return ids;
}

/** Returns no references when legacy or malformed stored content is not JSON. */
export function attachmentIdsFromSerializedDocument(serialized: string): Set<string> {
  try {
    return attachmentIdsFromDocument(JSON.parse(serialized));
  } catch {
    return new Set<string>();
  }
}

/**
 * Returns note IDs referenced by noteReference nodes (internal [[note:...]]
 * links) in a TipTap document. Only that node type's attrs.noteId counts;
 * titles and URL-shaped text elsewhere are ignored.
 */
export function noteReferenceIdsFromDocument(content: unknown): Set<string> {
  const ids = new Set<string>();
  const visit = (node: unknown) => {
    if (!node || typeof node !== "object") return;
    const value = node as { type?: unknown; attrs?: unknown; content?: unknown };
    if (value.type === "noteReference" && value.attrs && typeof value.attrs === "object") {
      const noteId = (value.attrs as { noteId?: unknown }).noteId;
      if (typeof noteId === "string" && noteId) ids.add(noteId);
    }
    if (Array.isArray(value.content)) value.content.forEach(visit);
  };
  visit(content);
  return ids;
}

/** Returns no references when legacy or malformed stored content is not JSON. */
export function noteReferenceIdsFromSerializedDocument(serialized: string): Set<string> {
  try {
    return noteReferenceIdsFromDocument(JSON.parse(serialized));
  } catch {
    return new Set<string>();
  }
}

// ---------------------------------------------------------------------------
// Knowledge graph (read-only projection served by GET /api/v1/graph)
// ---------------------------------------------------------------------------
// Response-side schemas exist so the HTTP client can describe payloads with
// z.infer instead of handwritten duplicates. They are deliberately loose
// (optional fields + passthrough) and are never parsed at runtime — the
// server is the same codebase, so strict validation would only add friction.
export const graphNodeSchema = z.object({
  id: z.string(),
  /** Empty for protected notes: their title is only readable client-side. */
  title: z.string(),
  isProtected: z.boolean(),
});
export const graphEdgeSchema = z.object({
  source: z.string(),
  target: z.string(),
  kind: z.literal("link"),
});
export const graphDataSchema = z.object({
  nodes: z.array(graphNodeSchema),
  edges: z.array(graphEdgeSchema),
});
export type GraphNode = z.infer<typeof graphNodeSchema>;
export type GraphEdge = z.infer<typeof graphEdgeSchema>;
export type GraphData = z.infer<typeof graphDataSchema>;

// ---------------------------------------------------------------------------
// Note properties (JSON stored in notes.properties_json)
// ---------------------------------------------------------------------------
export const TAG_MAX_LENGTH = 64;
export const TAG_MAX_COUNT = 20;
export const tagSchema = z.string().min(1).max(TAG_MAX_LENGTH);
export const tagsSchema = z.array(tagSchema).max(TAG_MAX_COUNT);
export type NoteProperties = {
  codeLanguage?: string;
  tags?: string[];
  [key: string]: unknown;
};

const importedDatesSchema = z.object({
  createdAt: z.string().datetime(),
  updatedAt: z.string().datetime(),
});
export type ImportedDates = z.infer<typeof importedDatesSchema>;

export const createNoteSchema = z.object({
  importedDates: importedDatesSchema.optional(),
  title: z.string().min(1).max(500),
  parentPlacementId: z.string().nullable().optional(),
  type: z.enum(["text", "code"]).optional(),
  content: noteContentSchema.optional(),
  code: z.string().max(10_000_000).optional(),
  codeLanguage: z.string().min(1).max(64).optional(),
  tags: z.array(z.string().min(1).max(TAG_MAX_LENGTH)).max(TAG_MAX_COUNT).optional(),
});
export const updateNoteSchema = z.object({
  importedUpdatedAt: z.string().datetime().optional(),
  title: z.string().min(1).max(500).optional(),
  /** Convert between a rich-text note and a raw-source code note. */
  type: z.enum(["text", "code"]).optional(),
  content: noteContentSchema.optional(),
  /** Raw source for a code note. Code notes deliberately do not use TipTap JSON. */
  code: z.string().max(10_000_000).optional(),
  codeLanguage: z.string().min(1).max(64).optional(),
  /** Tags to set on the note. When provided, replaces all existing tags. */
  tags: z.array(z.string().min(1).max(TAG_MAX_LENGTH)).max(TAG_MAX_COUNT).optional(),
  /** Client-selected minimum time between revision snapshots; 0 disables throttling. */
  revisionIntervalMs: z.number().int().min(0).max(31_536_000_000).optional(),
  contentCiphertext: z.string().optional(),
  expectedVersion: z.number().int().positive(),
});
export const archiveNoteSchema = z.object({ archived: z.boolean() });
export const restoreRevisionSchema = z.object({
  expectedVersion: z.number().int().positive(),
});
export const placementSchema = z.object({
  noteId: z.string(),
  parentPlacementId: z.string(),
  position: z.number().int().nonnegative().optional(),
});
export const movePlacementsSchema = z.object({
  placementIds: z.array(z.string()).min(1),
  parentPlacementId: z.string(),
  position: z.number().int().nonnegative(),
});

// ---------------------------------------------------------------------------
// API response shapes (z.infer typing aids for @ygdria/api-client)
// ---------------------------------------------------------------------------
/** Shape served by GET/POST/PATCH note endpoints (domain `get()` projection).
 *  Protected notes carry `contentCiphertext` and null `content`; code notes
 *  carry their raw source as `content`; trashed notes additionally have
 *  `deletedAt` and may omit tags/codeLanguage. */
export const noteResponseSchema = z
  .object({
    id: z.string(),
    title: z.string(),
    type: z.enum(["text", "code"]),
    codeLanguage: z.string().optional(),
    tags: z.array(z.string()).optional(),
    content: z.union([noteContentSchema, z.string()]).nullable(),
    contentCiphertext: z.string().optional(),
    version: z.number(),
    createdAt: z.string(),
    updatedAt: z.string(),
    archivedAt: z.number().nullable().optional(),
    deletedAt: z.string().nullable().optional(),
    isProtected: z.boolean().optional(),
  })
  .passthrough();
export type NoteResponse = z.infer<typeof noteResponseSchema>;

/** One row of GET /api/v1/tree. Boolean flags are asserted server-side; the
 *  schema describes the contract the client codes against. Protected notes
 *  carry `contentJson` (the ciphertext payload) instead of a decodable body. */
export const treePlacementSchema = z
  .object({
    placementId: z.string(),
    noteId: z.string(),
    parentPlacementId: z.string().nullable(),
    position: z.number(),
    title: z.string(),
    type: z.enum(["text", "code"]),
    contentJson: z.string().optional(),
    isProtected: z.boolean().optional(),
    isTrashed: z.boolean().optional(),
    isArchived: z.boolean().optional(),
    isSystem: z.boolean().optional(),
    isCalendar: z.boolean().optional(),
    isTrash: z.boolean().optional(),
  })
  .passthrough();
export type TreePlacement = z.infer<typeof treePlacementSchema>;

// ---------------------------------------------------------------------------
// Body links and per-occurrence backlinks.
const linkedNoteSchema = z.object({
  noteId: z.string(),
  title: z.string(),
  isProtected: z.boolean(),
});
export const noteRelationsSchema = z.object({
  outgoingLinks: z.array(linkedNoteSchema),
  backlinks: z.array(linkedNoteSchema.extend({
    occurrence: z.number().int().nonnegative(),
    before: z.string(),
    label: z.string(),
    after: z.string(),
  })),
});
export type NoteRelations = z.infer<typeof noteRelationsSchema>;
export type ApiError = { error: { code: string; message: string } };
export const emptyDocument: NoteContent = { type: "doc", content: [{ type: "paragraph" }] };

// ---------------------------------------------------------------------------
// Unified master-password authentication model
// ---------------------------------------------------------------------------
// The user maintains a single master password. The client derives two
// independent secrets from it, each with its own random salt and domain
// separation string, so that no key reuse is possible:
//
//   1. File key  — PBKDF2(masterPassword, fileSalt,   FILE_CONTEXT)  → AES-256-GCM
//   2. Access    — PBKDF2(masterPassword, accessSalt, ACCESS_CONTEXT) → accessSecret
//                  then SRP-6a registers/logs in with accessSecret as the password.
//
// The master password, the file key, and accessSecret NEVER leave the client.
// The server only stores the two salts, the SRP verifier, and KDF/protocol
// version metadata. Authentication is a PAKE (SRP-6a) challenge-response;
// no replayable material is ever sent.

/** Fixed SRP-6a "username" (I). The app is single-user; the per-deployment
 *  salt already makes each verifier unique, so a constant identifier is safe. */
export const SRP_USERNAME = "ygdria";
/**
 * Domain-separation string mixed into the access-secret KDF input. The file
 * key path is kept unchanged (PBKDF2(password, fileSalt) → AES-GCM) so that
 * existing protected notes continue to decrypt; its domain separation is the
 * distinct random fileSalt plus the AES-256-GCM key usage. The access path
 * additionally mixes in this context string and feeds SRP-6a, so the two
 * derivations never produce reusable material even for the same password.
 */
export const ACCESS_SECRET_CONTEXT = "ygdria/v1/access-secret";
/** PBKDF2-SHA256 iteration count for both derivations. */
export const MASTER_PASSWORD_PBKDF2_ITERATIONS = 600_000;
/** Derived output length in bits (both file key and access secret). */
export const DERIVED_KEY_BITS = 256;
/** Salt length in bytes for both fileSalt and accessSalt. */
export const SALT_BYTES = 16;
/** Sliding idle timeout for device tokens. Fixed; not configurable. */
export const DEVICE_TOKEN_IDLE_TIMEOUT_MS = 5 * 24 * 60 * 60 * 1000;
/** Master password length bounds (UTF-16 code units). */
export const MIN_MASTER_PASSWORD_LENGTH = 8;
export const MAX_MASTER_PASSWORD_LENGTH = 64;
/** Auth protocol/KDF version persisted to support future migration. */
export const AUTH_PROTOCOL_VERSION = "srp6a-v1";
export const KDF_VERSION = "pbkdf2-sha256-v1";

export const searchResultSchema = z.object({
  noteId: z.string(),
  title: z.string(),
  snippet: z.string(),
  matchedField: z.enum(["title", "content", "property"]),
  updatedAt: z.string(),
  tags: z.array(z.string()),
  isArchived: z.boolean().optional(),
  /** Placements inside the selected subtree that contain this note. */
  matchedPlacementIds: z.array(z.string()).optional(),
});
export type SearchResult = z.infer<typeof searchResultSchema>;

export const tagStatsQuerySchema = z.object({
  placementId: z.string().min(1).max(128).optional(),
});
export const noteSearchQuerySchema = tagStatsQuerySchema.extend({
  q: z.string().trim().max(500).optional(),
  tag: z.string().trim().min(1).max(TAG_MAX_LENGTH).optional(),
  type: z.enum(noteTypes).optional(),
  updatedFrom: z.coerce.number().int().min(0).max(8640000000000000).optional(),
  updatedBefore: z.coerce.number().int().min(0).max(8640000000000000).optional(),
  includeArchived: z.enum(["true", "false"]).transform((value) => value === "true").optional(),
  sort: z.enum(["relevance", "updated", "title"]).optional(),
  limit: z.coerce.number().int().min(1).max(100).optional(),
  offset: z.coerce.number().int().min(0).max(2147483647).optional(),
}).refine(({ updatedFrom, updatedBefore }) =>
  updatedFrom === undefined || updatedBefore === undefined || updatedFrom < updatedBefore,
);
export type NoteSearchQuery = z.infer<typeof noteSearchQuerySchema>;
export type NoteSearchPage = { items: SearchResult[]; total: number; hasMore: boolean };

export type TagStats = {
  tag: string;
  count: number;
};

// ---------------------------------------------------------------------------
// Placement deletion undo retention
// ---------------------------------------------------------------------------
// Single source of truth for placement-deletion undo record retention. Both
// the in-request prune (NoteService) and the background maintenance task must
// use these values so the undo window the user observes is consistent and is
// not silently shortened by maintenance.

/** Maximum number of placement-deletion undo records to retain. */
export const PLACEMENT_DELETION_MAX_RECORDS = 50;
/** Retention window for placement-deletion undo records (30 days). */
export const PLACEMENT_DELETION_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

// ---------------------------------------------------------------------------
// Sync data maintenance
// ---------------------------------------------------------------------------
// Replication metadata (change log, cursors, compatibility tombstones) and the durable
// attachment cleanup queue are append-mostly tables. They must be bounded
// without ever weakening the guarantees that depend on them:
//
//   * a cursor may only be discarded once the peer is provably stale, because
//     discarding it forces that peer back onto the full snapshot baseline;
//   * a permanent deletion remains in the change log as its receipt; the
//     compatibility tombstone table stays empty and protocol-2 snapshots use
//     entity absence to reconcile removals;
//   * a cleanup job may only be discarded after it has completed, so retries
//     and orphan rescans keep working exactly as before.

/**
 * How long a sync peer may stay silent before it stops holding back change-log
 * pruning. An expired peer's cursor is dropped in the same
 * transaction that lets pruning move past it, so its next sync starts from the
 * snapshot baseline instead of silently resuming from a pruned position.
 */
export const SYNC_PEER_MAX_INACTIVE_MS = 90 * 24 * 60 * 60 * 1000;
/** Audit window for completed attachment cleanup jobs (30 days). */
export const STORAGE_CLEANUP_JOB_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

/** Row counts above which maintenance reports a capacity warning. */
export const SYNC_CHANGE_LOG_WARN_ROWS = 50_000;
export const SYNC_TOMBSTONE_WARN_ROWS = 20_000;
export const STORAGE_CLEANUP_JOB_WARN_PENDING = 200;
/** Attempts after which a cleanup job is reported as persistently failing. */
export const STORAGE_CLEANUP_JOB_FAILURE_ATTEMPTS = 3;

/**
 * Machine-readable error code returned when a sync peer has been away long
 * enough that the server has gated it behind a mandatory snapshot re-baseline.
 * A client receiving this must rebuild from `/api/v1/sync/snapshot` rather than
 * resuming incremental pull/push; it must not surface it as a normal sync error.
 */
export const SYNC_REBASELINE_REQUIRED = "SYNC_REBASELINE_REQUIRED";

/** How far a synced record may claim to be from the future before the
 * receiving server caps it to its own clock. Honest clocks stay untouched;
 * a run-ahead device cannot mint records that outrank every later, honest
 * edit under last-write-wins. */
export const SYNC_MAX_CLOCK_SKEW_MS = 5 * 60 * 1000;
export const SYNC_SNAPSHOT_EXPIRED = "SYNC_SNAPSHOT_EXPIRED";

/** Machine-readable capacity signals. An empty list means "healthy". */
export type SyncMaintenanceWarning =
  | "change-log-backlog"
  | "change-log-blocked-by-idle-peer"
  | "tombstone-backlog"
  | "storage-cleanup-backlog"
  | "storage-cleanup-failing";

/**
 * Snapshot of everything in the replication metadata that can grow unbounded,
 * plus the reasons it is currently retained.
 *
 * Declared here rather than in the database package so the HTTP client can
 * describe the `/api/v1/maintenance/sync-status` response without depending on
 * SQLite. It is purely observational — reading it never deletes anything.
 */
export type SyncMaintenanceStats = {
  capturedAt: number;
  changeLog: {
    rows: number;
    minId: number | null;
    maxId: number | null;
    oldestCreatedAt: number | null;
    /** Rows already consumed by every active peer, i.e. prunable right now. */
    prunableRows: number;
  };
  tombstones: {
    rows: number;
    /** Compatibility rows maintenance can remove immediately. */
    prunableRows: number;
    /** Legacy rows with no recorded boundary; maintenance removes them. */
    withoutBoundary: number;
    /** Peers currently gated behind a snapshot re-baseline. */
    rebaselineRequiredPeers: number;
    /** Retained compatibility tombstones. Always zero after migration v21. */
    retainedForRebaseline: number;
  };
  peers: {
    total: number;
    active: number;
    expired: number;
    /**
     * Peers the server has gated behind a mandatory snapshot re-baseline
     * because they went silent past the inactivity window. These hold no
     * incremental cursor and must rebuild from the snapshot before resuming.
     */
    rebaselineRequired: number;
    /** MIN(last_advance_id) across all active (non-gated) cursors, null when none. */
    boundary: number | null;
    oldestActivityAt: number | null;
  };
  storageCleanupJobs: {
    pending: number;
    failing: number;
    completed: number;
    /** Completed jobs already past the audit window. */
    prunableCompleted: number;
  };
  placementDeletions: { rows: number };
  database: {
    pageCount: number;
    pageSize: number;
    bytes: number;
    freelistPages: number;
  };
  thresholds: {
    changeLogWarnRows: number;
    tombstoneWarnRows: number;
    storageCleanupWarnPending: number;
    peerMaxInactiveMs: number;
    /** Legacy response field; always zero because tombstone age is ignored. */
    tombstoneMinRetentionMs: number;
    storageJobRetentionMs: number;
  };
  warnings: SyncMaintenanceWarning[];
};

export { orderPlacements, orderSyncChanges } from "./sync-order.js";
