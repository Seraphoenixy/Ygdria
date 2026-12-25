import type { YgdriaClient } from "@ygdria/api-client";
import { mapWithConcurrency } from "../transfer/map-with-concurrency.js";
/** Subset of YgdriaClient needed for attachment transfer in sync. */
export type AttachmentTransferClient = Pick<
  YgdriaClient,
  | "hasAttachmentByHash"
  | "downloadAttachmentByHash"
  | "uploadAttachmentByHash"
  | "syncNoteContent"
  | "syncNoteContentBatch"
>;

const BATCH_CONTENT_CHUNK_SIZE = 80;
export const hydrateNoteContents = async <
  T extends { entityType: string; changeKind: string; data: Record<string, unknown> | null },
>(
  changes: T[],
  source: AttachmentTransferClient,
  snapshotSession?: string,
  shouldStop?: () => boolean,
): Promise<T[]> => {
  // Collect indices of notes that need content hydration
  const pending: Array<{ index: number; id: string; hash: string }> = [];
  for (let i = 0; i < changes.length; i++) {
    const c = changes[i];
    if (
      c.entityType === "note" &&
      c.changeKind !== "deleted" &&
      c.data &&
      typeof c.data.contentHash === "string" &&
      typeof c.data.contentData !== "string"
    )
      pending.push({ index: i, id: String(c.data.id), hash: c.data.contentHash });
  }
  if (pending.length === 0) return changes;

  const result = [...changes] as T[];
  // Process in chunks to stay within server limits and response size bounds
  for (let offset = 0; offset < pending.length; offset += BATCH_CONTENT_CHUNK_SIZE) {
    if (shouldStop?.()) break;
    const chunk = pending.slice(offset, offset + BATCH_CONTENT_CHUNK_SIZE);
    const ids = chunk.map((p) => p.id);
    const hashes = chunk.map((p) => p.hash);
    const batch = await source.syncNoteContentBatch(ids, hashes, snapshotSession);
    await mapWithConcurrency(chunk, 3, async (entry) => {
      if (shouldStop?.()) return;
      const content =
        batch.contents[entry.id] ??
        (await source.syncNoteContent(entry.id, entry.hash, snapshotSession));
      if (content.contentHash !== entry.hash)
        throw new Error("Sync note content hash differs from metadata");
      result[entry.index] = {
        ...result[entry.index],
        data: { ...result[entry.index].data!, ...content },
      } as T;
    });
  }
  return result;
};

export function attachmentTransfer(
  assertActive: () => void,
  report: (completed: number, total: number) => void,
) {
  const ATTACHMENT_TRANSFER_CONCURRENCY = 6;
  const copyAttachments = async (
    changes: Array<{
      entityType: string;
      changeKind: string;
      data: Record<string, unknown> | null;
    }>,
    source: AttachmentTransferClient,
    destination: AttachmentTransferClient,
    destinationOrigin?: "remote",
    rejectedNoteIds?: ReadonlySet<string>,
    shouldStop?: () => boolean,
  ) => {
    // References use stable IDs even when several IDs share the same bytes.
    const refsById = new Map<
      string,
      { id: string; contentHash: string; filename: string; noteId: string }
    >();
    for (const change of changes) {
      if (change.entityType !== "note" || change.changeKind === "deleted" || !change.data) continue;
      const noteId = typeof change.data.id === "string" ? change.data.id : undefined;
      if (!noteId || rejectedNoteIds?.has(noteId)) continue;
      const refs = Array.isArray(change.data.attachmentRefs)
        ? (change.data.attachmentRefs as Array<{
            id?: string;
            contentHash?: string;
            filename?: string;
          }>)
        : [];
      for (const ref of refs) {
        if (!ref.id || !ref.contentHash || !ref.filename) continue;
        if (!refsById.has(ref.id)) {
          refsById.set(ref.id, {
            id: ref.id,
            contentHash: ref.contentHash,
            filename: ref.filename,
            noteId,
          });
        }
      }
    }
    const entries = [...refsById.values()];
    const total = entries.length;
    if (total === 0) return;

    let completed = 0;
    function updateProgress() {
      completed += 1;
      report(completed, total);
    }

    // Establish a source file per hash before copying missing references.
    const byHash = new Map<string, typeof entries>();
    for (const ref of entries) {
      const group = byHash.get(ref.contentHash);
      if (group) group.push(ref);
      else byHash.set(ref.contentHash, [ref]);
    }
    type Ref = (typeof entries)[number];
    const transfer = async (ref: Ref, reuse: boolean) => {
      try {
        const upload = (data: Blob | null) => {
          assertActive();
          return destination.uploadAttachmentByHash(
            ref.contentHash,
            ref.noteId,
            ref.filename,
            data,
            destinationOrigin,
            ref.id,
          );
        };
        if (reuse) {
          try {
            await upload(null);
            return true;
          } catch (error) {
            // The reusable file can disappear between the check and copy.
            if (
              (error as { statusCode?: number } | null)?.statusCode !== 404 ||
              !(error instanceof Error) ||
              !/attachment.*not found/i.test(error.message)
            )
              throw error;
          }
        }
        const { blob } = await source.downloadAttachmentByHash(ref.contentHash);
        if (shouldStop?.()) return;
        await upload(blob);
        return true;
      } catch (error) {
        // A permanently deleted note may have rejected the change.
        if (
          (error as { statusCode?: number } | null)?.statusCode !== 404 ||
          !(error instanceof Error) ||
          !/note not found/i.test(error.message)
        )
          throw error;
        return false;
      } finally {
        updateProgress();
      }
    };
    const aliases: Ref[] = [];
    await mapWithConcurrency(
      [...byHash.values()],
      ATTACHMENT_TRANSFER_CONCURRENCY,
      async (group) => {
        for (let offset = 0; offset < group.length; offset += 64) {
          if (shouldStop?.()) return;
          const chunk = group.slice(offset, offset + 64);
          const hash = chunk[0].contentHash;
          const batch =
            chunk.length > 1
              ? await destination.hasAttachmentByHash(
                  hash,
                  undefined,
                  chunk.map((ref) => ref.id),
                )
              : undefined;
          if (batch?.matchedIds) {
            const matched = new Set(batch.matchedIds);
            let reusable = batch.exists;
            for (const ref of chunk) {
              if (shouldStop?.()) return;
              if (matched.has(ref.id)) updateProgress();
              else if (reusable) aliases.push(ref);
              else reusable = !!(await transfer(ref, false));
            }
            continue;
          }
          // Older peers only support a single reference per lookup.
          for (const ref of chunk) {
            if (shouldStop?.()) return;
            const existing = await destination.hasAttachmentByHash(hash, ref.id);
            if (shouldStop?.()) return;
            if (existing.id === ref.id) updateProgress();
            else await transfer(ref, !!existing.canReuse);
          }
        }
      },
    );
    await mapWithConcurrency(aliases, ATTACHMENT_TRANSFER_CONCURRENCY, async (ref) => {
      if (!shouldStop?.()) await transfer(ref, true);
    });
  };

  return copyAttachments;
}
