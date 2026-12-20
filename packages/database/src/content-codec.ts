import { zstdCompressSync, zstdDecompressSync } from "node:zlib";

export type ContentCodec = "identity" | "zstd-v1" | "ciphertext-v1";

export type StoredContent = {
  data: Buffer;
  codec: ContentCodec;
  size: number;
};

const ZSTD_THRESHOLD_BYTES = 2 * 1024;

/** Encodes normal TipTap JSON for storage without changing its logical hash. */
export function encodeDocumentContent(contentJson: string): StoredContent {
  const raw = Buffer.from(contentJson, "utf8");
  if (raw.byteLength < ZSTD_THRESHOLD_BYTES) return { data: raw, codec: "identity", size: raw.byteLength };
  const compressed = zstdCompressSync(raw);
  return compressed.byteLength < raw.byteLength
    ? { data: compressed, codec: "zstd-v1", size: raw.byteLength }
    : { data: raw, codec: "identity", size: raw.byteLength };
}

/** Ciphertext is intentionally never compressed. */
export function encodeCiphertextContent(ciphertext: string): StoredContent {
  const data = Buffer.from(ciphertext, "utf8");
  return { data, codec: "ciphertext-v1", size: data.byteLength };
}

function decodedBytes(data: Uint8Array, codec: ContentCodec) {
  if (codec === "zstd-v1") return zstdDecompressSync(data);
  return Buffer.isBuffer(data) ? data : Buffer.from(data.buffer, data.byteOffset, data.byteLength);
}

export function decodeStoredContent(data: Buffer | Uint8Array, codec: ContentCodec): string {
  return decodedBytes(data, codec).toString("utf8");
}

/** A JSON node type must appear literally or use a Unicode escape. A positive
 * byte match still requires structural validation by the document parser. */
export function referenceDocument(
  data: Uint8Array,
  codec: ContentCodec,
  type: "image" | "noteReference",
): string | undefined {
  if (codec === "ciphertext-v1") return;
  const bytes = decodedBytes(data, codec);
  if (!bytes.includes('"' + type + '"') && !bytes.includes("\\u")) return;
  return bytes.toString("utf8");
}
