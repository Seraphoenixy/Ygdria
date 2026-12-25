import type { YgdriaClient } from "@ygdria/api-client";
import {
  attachmentIdsFromDocument,
  createNoteSchema,
  sameCustomProperties,
  SYSTEM_ROOT_PLACEMENT_ID,
  type NoteContent,
} from "@ygdria/contracts";
import { remapArchiveAssets, uploadArchiveAssets, verifyArchiveAssets } from "./archiveAssets";
import { remapArchiveReferences } from "./archiveReferences";
import type { ArchiveEntry, NoteArchive } from "./noteArchive";

type ImportCounts = { notes: number; attachments: number; failed: number; errors: string[] };

function datesOf(entry: ArchiveEntry) {
  const { createdAt, updatedAt } = entry;
  return createdAt && updatedAt ? { createdAt, updatedAt } : undefined;
}

// 清单按父位置在前、同级按原顺序排列。每个位置只能引用此前出现的位置。
function validateTree(value: unknown): asserts value is NoteArchive {
  const archive = value as Partial<NoteArchive> | null;
  if (archive?.format !== "ygdria" || archive.version !== 1 || !Array.isArray(archive.entries))
    throw new Error("Unsupported Ygdria archive");
  const positions = new Set<string>();
  const originals = new Map<string, ArchiveEntry>();
  for (const entry of archive.entries) {
    if (
      typeof entry?.sourcePlacementId !== "string" ||
      !entry.sourcePlacementId ||
      positions.has(entry.sourcePlacementId) ||
      (entry.parentSourceId !== null && !positions.has(entry.parentSourceId)) ||
      typeof entry.noteId !== "string" ||
      !entry.noteId ||
      (entry.type !== "code" && entry.type !== "text") ||
      (entry.type === "code"
        ? typeof entry.content !== "string"
        : !entry.content || typeof entry.content === "string" || entry.content.type !== "doc")
    )
      throw new Error("Invalid Ygdria archive entry");
    positions.add(entry.sourcePlacementId);
    const original = originals.get(entry.noteId);
    if (original) {
      if (
        original.type !== entry.type ||
        original.title !== entry.title ||
        original.codeLanguage !== entry.codeLanguage ||
        !sameCustomProperties(original.customProperties, entry.customProperties) ||
        JSON.stringify(original.content) !== JSON.stringify(entry.content)
      )
        throw new Error("Conflicting copies of note " + entry.noteId);
      continue;
    }
    originals.set(entry.noteId, entry);
    createNoteSchema.parse({
      title: entry.title,
      type: entry.type,
      importedDates: datesOf(entry),
      customProperties: entry.customProperties,
      ...(entry.type === "code"
        ? { code: entry.content, codeLanguage: entry.codeLanguage }
        : { content: entry.content }),
    });
  }
}

export async function importNoteArchive(
  client: YgdriaClient,
  archive: unknown,
  files: Record<string, Uint8Array> | undefined,
  target: string | undefined,
  summary: ImportCounts,
) {
  validateTree(archive);
  const parents = new Set(archive.entries.map((entry) => entry.parentSourceId));
  const referenced = new Set<string>();
  for (const entry of archive.entries) {
    for (const id of attachmentIdsFromDocument(entry.content)) referenced.add(id);
  }
  const assets = await verifyArchiveAssets(archive.assets, files, referenced);
  if (!archive.entries.length) return;

  // 先建立位置和笔记映射，再写入可能含前向引用、双向引用的正文。
  const placements = new Map<string | null, string>([[null, target ?? SYSTEM_ROOT_PLACEMENT_ID]]);
  const ids = new Map<string, string>();
  const pending: { entry: ArchiveEntry; id: string; version: number }[] = [];
  for (const entry of archive.entries) {
    const parentPlacementId = placements.get(entry.parentSourceId)!;
    const existing = ids.get(entry.noteId);
    if (existing) {
      const clone = await client.clonePlacement(existing, parentPlacementId);
      placements.set(entry.sourcePlacementId, clone.id);
      continue;
    }
    const { id, version } = await client.createNote({
      title: entry.title,
      parentPlacementId,
      type: entry.type,
      importedDates: datesOf(entry),
      customProperties: entry.customProperties,
      ...(entry.type === "code"
        ? { code: entry.content as string, codeLanguage: entry.codeLanguage }
        : {}),
    });
    summary.notes++;
    ids.set(entry.noteId, id);
    if (entry.type === "text") pending.push({ entry, id, version });
    if (parents.has(entry.sourcePlacementId)) {
      const siblings = await client.placementChildren(parentPlacementId);
      const position = siblings.find((item) => item.noteId === id);
      if (!position) throw new Error("Missing imported placement: " + entry.title);
      placements.set(entry.sourcePlacementId, position.placementId);
    }
  }
  const recordFailure = (label: string, error: unknown) => {
    summary.failed++;
    summary.errors.push(label + ": " + (error instanceof Error ? error.message : String(error)));
  };
  const urls = await uploadArchiveAssets(
    client,
    assets,
    ids.get(archive.entries[0].noteId)!,
    recordFailure,
  );
  summary.attachments += urls.size;
  for (const { entry, id, version } of pending) {
    const doc = remapArchiveReferences(entry.content as NoteContent, ids);
    try {
      await client.updateNote(id, {
        content: remapArchiveAssets(doc, urls),
        expectedVersion: version,
        ...(datesOf(entry) ? { importedUpdatedAt: entry.updatedAt } : {}),
      });
    } catch (error) {
      recordFailure(entry.title, error);
    }
  }
}
