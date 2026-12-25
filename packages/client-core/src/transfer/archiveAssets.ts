import type { YgdriaClient } from "@ygdria/api-client";
import { attachmentIdsFromDocument } from "@ygdria/contracts";
import { mapWithConcurrency } from "./map-with-concurrency";

type Files = Record<string, Uint8Array>;

export type ArchiveAsset =
  | { id: string; missing: true }
  | { id: string; filename: string; contentHash: string; path?: string; base64?: string };

export const assetDirectory = "!!!assets";

function uniqueFilename(filename: string, used: Set<string>) {
  const cleaned =
    filename
      .replace(/[<>:"/\\|?*\u0000-\u001F]/g, "_")
      .trim()
      .replace(/[. ]+$/, "") || "image";
  const safe = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(cleaned)
    ? "_" + cleaned
    : cleaned;
  const dot = safe.lastIndexOf(".");
  const stem = dot > 0 ? safe.slice(0, dot) : safe;
  const extension = dot > 0 ? safe.slice(dot) : "";
  let candidate = safe;
  let suffix = 2;
  while (used.has(candidate.normalize().toLowerCase()))
    candidate = `${stem}-${suffix++}${extension}`;
  used.add(candidate.normalize().toLowerCase());
  return candidate;
}

async function digest(bytes: Uint8Array) {
  const hash = await crypto.subtle.digest("SHA-256", Uint8Array.from(bytes).buffer);
  return (
    "sha256:" + Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, "0")).join("")
  );
}

function encodeBase64(bytes: Uint8Array) {
  // 每个非末尾分块的长度为 3 的倍数，编码后只有末尾可能包含填充符。
  const chunks: string[] = [];
  const step = 3 * 8192;
  for (let i = 0; i < bytes.length; i += step) {
    chunks.push(btoa(String.fromCharCode(...bytes.subarray(i, i + step))));
  }
  return chunks.join("");
}

export async function exportArchiveAssets(
  client: YgdriaClient,
  notes: readonly { content: unknown }[],
  files?: Files,
): Promise<ArchiveAsset[]> {
  const ids = new Set<string>();
  for (const note of notes) {
    for (const id of attachmentIdsFromDocument(note.content)) ids.add(id);
  }
  if (!ids.size) return [];
  const { attachments } = await client.listAttachments();
  const metadata = new Map(attachments.map((row) => [row.id, row]));
  const used = new Set<string>();
  // 按正文首次引用顺序分配文件名，下载完成顺序不影响重名编号。
  const paths = new Map<string, string>();
  if (files) {
    for (const id of ids) {
      const row = metadata.get(id);
      if (row) paths.set(id, `${assetDirectory}/${uniqueFilename(row.filename, used)}`);
    }
  }
  return mapWithConcurrency([...ids], 4, async (id): Promise<ArchiveAsset> => {
    const row = metadata.get(id);
    if (!row) return { id, missing: true };
    const bytes = new Uint8Array(await (await client.downloadAttachment(id)).arrayBuffer());
    if (bytes.length !== row.size || (await digest(bytes)) !== row.contentHash) {
      throw new Error("Attachment verification failed: " + id);
    }
    const { filename, contentHash } = row;
    if (!files) return { id, filename, contentHash, base64: encodeBase64(bytes) };
    const path = paths.get(id)!;
    files[path] = bytes;
    return { id, filename, contentHash, path };
  });
}

type VerifiedAsset = { id: string; filename: string; contentHash: string; bytes: Uint8Array };

export async function verifyArchiveAssets(
  assets: unknown,
  files: Files | undefined,
  referenced: ReadonlySet<string>,
) {
  const verified: VerifiedAsset[] = [];
  if (!Array.isArray(assets) || assets.length !== referenced.size)
    throw new Error("Invalid asset list");
  const seen = new Set<string>();
  for (const asset of assets) {
    if (
      typeof asset?.id !== "string" ||
      !/^[a-f\d]{8}(?:-[a-f\d]{4}){3}-[a-f\d]{12}$/i.test(asset.id) ||
      !referenced.has(asset.id) ||
      seen.has(asset.id)
    )
      throw new Error("Invalid attachment ID");
    const { id, filename, contentHash, base64 } = asset;
    seen.add(id);
    if (asset.missing === true) continue;
    // 旧版清单没有 path，文件名使用附件 ID。
    const path = asset.path === undefined ? `${assetDirectory}/${id}` : asset.path;
    if (
      files &&
      (typeof path !== "string" ||
        !/^!!!assets\/[^/\\\0]+$/.test(path) ||
        path.endsWith("/.") ||
        path.endsWith("/.."))
    )
      throw new Error("Invalid attachment path");
    const bytes = files
      ? files[path]
      : typeof base64 === "string"
        ? Uint8Array.from(atob(base64), (c) => c.charCodeAt(0))
        : undefined;
    if (
      !bytes ||
      typeof filename !== "string" ||
      !filename.trim() ||
      (await digest(bytes)) !== contentHash
    ) {
      throw new Error("Invalid attachment: " + id);
    }
    verified.push({ id, filename, contentHash, bytes });
  }
  return verified;
}

export async function uploadArchiveAssets(
  client: YgdriaClient,
  assets: VerifiedAsset[],
  firstNoteId: string,
  onFailure?: (filename: string, error: unknown) => void,
) {
  const urls = new Map<string, string>();
  for (const { id, filename, contentHash, bytes } of assets) {
    try {
      const data = new Blob([Uint8Array.from(bytes).buffer]);
      const uploaded = await client.uploadAttachmentByHash(
        contentHash,
        firstNoteId,
        filename,
        data,
      );
      // 同一内容在目标库可能已有其他文件名。仅在名称冲突时分配独立附件。
      const result =
        uploaded.filename === filename
          ? uploaded
          : await client.uploadAttachmentByHash(
              contentHash,
              firstNoteId,
              filename,
              data,
              undefined,
              crypto.randomUUID(),
            );
      urls.set(id, result.url);
    } catch (error) {
      if (!onFailure) throw error;
      onFailure(filename, error);
    }
  }
  return urls;
}

/** 只替换图片节点的本地资源地址，保留查询串、锚点和缺失附件的原始地址。 */
export function remapArchiveAssets<T>(
  content: T,
  urls: ReadonlyMap<string, string>,
  prefix = "",
): T {
  if (!urls.size || !content || typeof content !== "object") return content;
  const node = content as { type?: unknown; attrs?: { src?: unknown }; content?: unknown[] };
  if (node.type === "image" && typeof node.attrs?.src === "string") {
    const src = node.attrs.src.replace(/^\/api\/v1\/attachments\/([^/?#]+)/i, (original, id) =>
      urls.has(id) ? prefix + urls.get(id) : original,
    );
    return { ...content, attrs: { ...node.attrs, src } };
  }
  return Array.isArray(node.content)
    ? { ...content, content: node.content.map((part) => remapArchiveAssets(part, urls, prefix)) }
    : content;
}
