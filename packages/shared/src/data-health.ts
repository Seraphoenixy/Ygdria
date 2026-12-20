import { z } from "zod";

export const healthIssueKind = z.enum([
  "sqlite-integrity",
  "foreign-key",
  "invalid-content-json",
  "content-schema-invalid",
  "content-hash-mismatch",
  "plain-text-mismatch",
  "unknown-note-type",
  "invalid-revision",
  "unplaced-note",
  "placement-cycle",
  "fts-missing",
  "han-index-mismatch",
  "fts-deleted-note-residue",
  "fts-protected-note-residue",
  "fts-dangling",
  "fts-duplicate",
  "attachment-file-missing",
  "attachment-size-mismatch",
  "attachment-hash-mismatch",
  "attachment-storage-key-unsafe",
  "attachment-unreadable",
]);

const count = z.number().int().nonnegative();
export const dataHealthReportSchema = z.object({
  notes: count,
  protectedNotes: count,
  revisions: count,
  placements: count,
  indexedNotes: count,
  attachments: count,
  issues: z.array(z.object({ kind: healthIssueKind, count: count.positive() })),
});

export type DataHealthReport = z.infer<typeof dataHealthReportSchema>;
export type HealthIssueKind = z.infer<typeof healthIssueKind>;
