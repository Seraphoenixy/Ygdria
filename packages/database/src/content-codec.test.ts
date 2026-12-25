import { describe, expect, it } from "vitest";
import { decodeStoredContent, encodeDocumentContent } from "./content-codec.js";
import { readAttachmentIds, readNoteLinkTargets } from "./projections/note-links.js";

// 工程检查 正文编码扫描
it("scans byte ranges and escaped node types for both plain and compressed content", () => {
  const id = "11111111-1111-4111-8111-111111111111";
  for (const length of [0, 4000]) {
    const json = JSON.stringify({
      type: "doc",
      content: [
        { type: "image", attrs: { src: "/api/v1/attachments/" + id } },
        { type: "noteReference", attrs: { noteId: "linked" } },
        { type: "text", text: "a".repeat(length) },
      ],
    })
      .replace('"image"', '"\\u0069mage"')
      .replace('"noteReference"', '"\\u006eoteReference"');
    const { data, codec } = encodeDocumentContent(json);
    const padded = new Uint8Array(data.length + 4);
    padded.set(data, 2);
    const view = padded.subarray(2, -2);
    expect(decodeStoredContent(view, codec)).toBe(json);
    expect([...readAttachmentIds(view, codec)]).toEqual([id]);
    expect(readNoteLinkTargets(view, codec)).toEqual(["linked"]);
    expect(readAttachmentIds(view, "ciphertext-v1").size).toBe(0);
  }
});

describe("note content codec", () => {
  // REQ-207
  it("keeps documents below 2KB uncompressed", () => {
    const content = JSON.stringify({
      type: "doc",
      content: [{ type: "paragraph", content: [{ type: "text", text: "short" }] }],
    });
    const stored = encodeDocumentContent(content);
    expect(stored.codec).toBe("identity");
    expect(stored.size).toBe(Buffer.byteLength(content));
    expect(decodeStoredContent(stored.data, stored.codec)).toBe(content);
  });

  // REQ-207
  it("compresses repetitive documents at or above 2KB and decodes losslessly", () => {
    const content = JSON.stringify({
      type: "doc",
      content: Array.from({ length: 80 }, () => ({
        type: "paragraph",
        content: [{ type: "text", text: "repeated TipTap JSON structure " }],
      })),
    });
    const stored = encodeDocumentContent(content);
    expect(Buffer.byteLength(content)).toBeGreaterThanOrEqual(2 * 1024);
    expect(stored.codec).toBe("zstd-v1");
    expect(stored.data.byteLength).toBeLessThan(stored.size);
    expect(decodeStoredContent(stored.data, stored.codec)).toBe(content);
  });
});
