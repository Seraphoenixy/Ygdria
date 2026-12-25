import type { YgdriaClient } from "@ygdria/api-client";
import type { NoteResponse } from "@ygdria/contracts";
import {
  assetDirectory,
  exportArchiveAssets,
  remapArchiveAssets,
  type ArchiveAsset,
} from "./archiveAssets";

export const archivePath = "!!!ygdria.json";

export type ArchiveEntry = {
  sourcePlacementId: string;
  parentSourceId: string | null;
  noteId: string;
  title: string;
  type: "text" | "code";
  codeLanguage?: string;
  customProperties?: NoteResponse["customProperties"];
  content: NoteResponse["content"];
  createdAt?: string;
  updatedAt?: string;
};

type ExportPlacement = Pick<ArchiveEntry, "sourcePlacementId" | "parentSourceId"> & {
  note: Pick<NoteResponse, "id" | "title" | "type" | "content"> &
    Partial<Pick<NoteResponse, "codeLanguage" | "customProperties" | "createdAt" | "updatedAt">>;
};

export type NoteArchive = {
  format: "ygdria";
  version: 1;
  entries: ArchiveEntry[];
  assets: ArchiveAsset[];
};

/** 仅改写供离线阅读的图片地址，原生清单保留正文和附件 ID。 */
export function archivePreviewNotes(archive: NoteArchive) {
  const urls = new Map<string, string>();
  for (const asset of archive.assets) {
    if ("path" in asset && asset.path) {
      const name = asset.path.slice(assetDirectory.length + 1);
      const encoded = encodeURIComponent(name).replaceAll("(", "%28").replaceAll(")", "%29");
      urls.set(asset.id, `${assetDirectory}/${encoded}`);
    }
  }
  const prefixes = new Map<string, string>();
  return archive.entries.map(({ sourcePlacementId, parentSourceId, noteId, content, ...note }) => {
    const prefix = parentSourceId ? prefixes.get(parentSourceId)! + "../" : "";
    prefixes.set(sourcePlacementId, prefix);
    return {
      sourcePlacementId,
      parentSourceId,
      note: { ...note, id: noteId, content: remapArchiveAssets(content, urls, prefix) },
    };
  });
}

/** 仅导出可见正文及其引用的资源。未导出的父节点不参与新树的层级计算。 */
export async function exportNoteArchive(
  client: YgdriaClient,
  notes: readonly ExportPlacement[],
  files?: Record<string, Uint8Array>,
): Promise<NoteArchive> {
  const placements = new Set(notes.map((entry) => entry.sourcePlacementId));
  const entries = notes.map(({ sourcePlacementId, parentSourceId, note }) => ({
    sourcePlacementId,
    parentSourceId: parentSourceId && placements.has(parentSourceId) ? parentSourceId : null,
    noteId: note.id,
    title: note.title,
    type: note.type,
    codeLanguage: note.codeLanguage,
    customProperties: note.customProperties,
    content: note.content,
    createdAt: note.createdAt,
    updatedAt: note.updatedAt,
  }));
  const assets = await exportArchiveAssets(client, entries, files);
  const archive: NoteArchive = { format: "ygdria", version: 1, entries, assets };
  if (files) files[archivePath] = new TextEncoder().encode(JSON.stringify(archive));
  return archive;
}
