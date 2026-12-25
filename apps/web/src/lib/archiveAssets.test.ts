import { createHash } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import type { YgdriaClient } from "@ygdria/api-client";
import {
  exportArchiveAssets,
  verifyArchiveAssets,
  uploadArchiveAssets,
  remapArchiveAssets,
} from "@ygdria/client-core/transfer/archiveAssets";

const id = "78af664a-8539-42d9-be68-d72ab6cca8eb";
const src = "/api/v1/attachments/" + id;
const url = "/api/v1/attachments/b15e6e3e-81f1-4af7-a00f-58c66f20e01a";
const image = { type: "image", attrs: { src: src + "?a=1#b", width: 60, alt: "a" } };
const content = {
  type: "doc",
  content: [
    { type: "paragraph", content: [image, { type: "text", text: src }] },
    { type: "image", attrs: { src: "https://example.org" + src } },
    image,
  ],
};
const bytes = Uint8Array.from({ length: 70001 }, (_, i) => i % 256);
const contentHash = "sha256:" + createHash("sha256").update(bytes).digest("hex");
const row = { id, filename: "图 1.png", size: bytes.length, contentHash };

function setup(attachments = [row]) {
  const api = {
    listAttachments: vi.fn().mockResolvedValue({ attachments }),
    downloadAttachment: vi.fn().mockResolvedValue(new Blob([bytes])),
    uploadAttachmentByHash: vi.fn().mockResolvedValue({ filename: row.filename, url }),
  };
  return { api, client: api as unknown as YgdriaClient };
}

describe("archive assets", () => {
  // REQ-090
  it("uses the original names and disambiguates collisions in reference order", async () => {
    const names = ["图 1.png", "图 1.PNG", "图 1.png", "图/例.png", "图:例.png", "CON.jpg"];
    const rows = names.map((filename) => ({ ...row, id: crypto.randomUUID(), filename }));
    const { client } = setup([...rows].reverse());
    const files: Record<string, Uint8Array> = {};
    const nodes = rows.map(({ id }) => ({
      type: "image",
      attrs: { src: "/api/v1/attachments/" + id },
    }));
    const assets = await exportArchiveAssets(
      client,
      [{ content: { type: "doc", content: nodes } }],
      files,
    );
    expect(assets.map((asset) => "path" in asset && asset.path)).toEqual([
      "!!!assets/图 1.png",
      "!!!assets/图 1-2.PNG",
      "!!!assets/图 1-3.png",
      "!!!assets/图_例.png",
      "!!!assets/图_例-2.png",
      "!!!assets/_CON.jpg",
    ]);
    const verified = await verifyArchiveAssets(assets, files, new Set(rows.map((r) => r.id)));
    expect(verified.map((asset) => asset.filename)).toEqual(names);
  });

  // REQ-017
  it("accepts ID-based legacy paths and rejects paths outside the asset directory", async () => {
    const legacy = { id, filename: row.filename, contentHash };
    const files = { ["!!!assets/" + id]: bytes, "!!!assets/../other.png": bytes };
    const ids = new Set([id]);
    expect(await verifyArchiveAssets([legacy], files, ids)).toHaveLength(1);
    await expect(
      verifyArchiveAssets([{ ...legacy, path: "!!!assets/../other.png" }], files, ids),
    ).rejects.toThrow("Invalid attachment path");
  });

  // REQ-090、REQ-192
  it.each(["zip", "json"])("preserves shared images in %s", async (format) => {
    const { client, api } = setup();
    const files = format === "zip" ? {} : undefined;
    const assets = await exportArchiveAssets(client, [{ content }, { content }], files);
    expect(api.downloadAttachment).toHaveBeenCalledExactlyOnceWith(id);
    expect(assets).toHaveLength(1);
    const verified = await verifyArchiveAssets(
      JSON.parse(JSON.stringify(assets)),
      files,
      new Set([id]),
    );
    const urls = await uploadArchiveAssets(client, verified, "root");
    expect(api.uploadAttachmentByHash).toHaveBeenCalledExactlyOnceWith(
      contentHash,
      "root",
      row.filename,
      expect.any(Blob),
    );
    const blob = api.uploadAttachmentByHash.mock.calls[0][3] as Blob;
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(bytes);
    const mapped = remapArchiveAssets(content, urls);
    expect(JSON.stringify(mapped)).toBe(
      JSON.stringify(content).replaceAll(src + "?a=1#b", url + "?a=1#b"),
    );
    expect(image.attrs.src).toBe(src + "?a=1#b");
  });

  // REQ-090
  it("keeps image nodes and addresses when the source has no attachment record", async () => {
    const { client, api } = setup([]);
    const assets = await exportArchiveAssets(client, [{ content }]);
    expect(assets).toEqual([{ id, missing: true }]);
    const verified = await verifyArchiveAssets(assets, undefined, new Set([id]));
    const urls = await uploadArchiveAssets(client, verified, "root");
    expect(remapArchiveAssets(content, urls)).toEqual(content);
    expect(api.downloadAttachment).not.toHaveBeenCalled();
    expect(api.uploadAttachmentByHash).not.toHaveBeenCalled();
  });

  // REQ-017
  it("rejects modified bytes before upload", async () => {
    const { client, api } = setup();
    const files: Record<string, Uint8Array> = {};
    const assets = await exportArchiveAssets(client, [{ content }], files);
    Object.values(files)[0][0] ^= 1;
    await expect(verifyArchiveAssets(assets, files, new Set([id]))).rejects.toThrow(
      "Invalid attachment",
    );
    expect(api.uploadAttachmentByHash).not.toHaveBeenCalled();
  });

  // REQ-017
  it("ignores URL-like text in code and unrelated attributes", async () => {
    const { client, api } = setup();
    expect(
      await exportArchiveAssets(client, [
        { content: src },
        { content: { type: "paragraph", attrs: { src } } },
      ]),
    ).toEqual([]);
    expect(api.listAttachments).not.toHaveBeenCalled();
  });
});
