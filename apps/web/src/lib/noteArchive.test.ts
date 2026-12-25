import { describe, it, expect, vi } from "vitest";
import { createHash } from "node:crypto";
import type { YgdriaClient } from "@ygdria/api-client";
import { archivePath, exportNoteArchive } from "@ygdria/client-core/transfer/noteArchive";
import { importNoteArchive } from "@ygdria/client-core/transfer/importNoteArchive";

function setup() {
  let seq = 0;
  const api = {
    createNote: vi.fn(async () => ({ id: "n" + ++seq, version: 3 })),
    clonePlacement: vi.fn(async () => ({ id: "clone" })),
    placementChildren: vi.fn(async () => [{ noteId: "n" + seq, placementId: "p" + seq }]),
    updateNote: vi.fn().mockResolvedValue({}),
  };
  return {
    client: api as unknown as YgdriaClient,
    api,
    summary: { notes: 0, attachments: 0, failed: 0, errors: [] },
  };
}

const reference = (noteId: string) => ({ type: "noteReference", attrs: { noteId, title: "Ref" } });
const doc = (id: string) => ({
  type: "doc",
  content: [
    {
      type: "table",
      content: [
        {
          type: "tableRow",
          content: [
            {
              type: "tableCell",
              attrs: { rowspan: 2 },
              content: [{ type: "paragraph", content: [reference(id), reference("external")] }],
            },
          ],
        },
      ],
    },
  ],
});
const parent = { id: "a", title: "A", type: "text" as const, content: doc("b"), tags: ["omit"] };
const child = { id: "b", title: "B", type: "text" as const, content: doc("a") };
const code = {
  id: "c",
  title: "Code",
  type: "code" as const,
  codeLanguage: "js",
  content: "// [[note:a]]\n",
};
const source = [
  { sourcePlacementId: "p", parentSourceId: null, note: parent },
  { sourcePlacementId: "q", parentSourceId: "p", note: child },
  { sourcePlacementId: "r", parentSourceId: "p", note: parent },
  { sourcePlacementId: "s", parentSourceId: "r", note: code },
];

describe("native note tree archives", () => {
  // REQ-017
  it("records failed uploads and restores the body and remaining images", async () => {
    const { client, api, summary } = setup();
    const archive = await exportNoteArchive(client, [source[0]]);
    const ids = [crypto.randomUUID(), crypto.randomUUID()];
    const images = ids.map((id) => ({
      type: "image",
      attrs: { src: "/api/v1/attachments/" + id },
    }));
    const paragraph = { type: "paragraph", content: [{ type: "text", text: "NASA" }] };
    archive.entries[0].content = { type: "doc", content: [paragraph, ...images] };
    archive.assets = ids.map((id, i) => ({
      id,
      filename: i + ".png",
      base64: btoa(String(i)),
      contentHash: "sha256:" + createHash("sha256").update(String(i)).digest("hex"),
    }));
    const url = "/api/v1/attachments/" + crypto.randomUUID();
    client.uploadAttachmentByHash = vi
      .fn()
      .mockRejectedValueOnce(new Error("upload failed"))
      .mockResolvedValueOnce({ filename: "1.png", url });
    await importNoteArchive(client, archive, undefined, "target", summary);
    expect(summary).toMatchObject({
      notes: 1,
      attachments: 1,
      failed: 1,
      errors: [expect.stringContaining("0.png")],
    });
    expect(api.updateNote).toHaveBeenCalledWith("n1", {
      content: {
        type: "doc",
        content: [paragraph, images[0], { type: "image", attrs: { src: url } }],
      },
      expectedVersion: 3,
    });
  });

  // REQ-017
  it.each(["zip", "json"])(
    "restores bidirectional references, cloned branches and code in %s",
    async (format) => {
      const { client, api, summary } = setup();
      const files: Record<string, Uint8Array> | undefined = format === "zip" ? {} : undefined;
      const result = await exportNoteArchive(client, source, files);
      const raw = files ? new TextDecoder().decode(files[archivePath]) : JSON.stringify(result);
      expect(raw).not.toContain('"tags"');
      await importNoteArchive(client, JSON.parse(raw), files, "target", summary);
      expect(summary).toMatchObject({ notes: 3, failed: 0 });
      expect(api.createNote).toHaveBeenCalledTimes(3);
      expect(api.createNote).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({ parentPlacementId: "target" }),
      );
      expect(api.createNote).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ parentPlacementId: "p1" }),
      );
      expect(api.clonePlacement).toHaveBeenCalledExactlyOnceWith("n1", "p1");
      expect(api.createNote).toHaveBeenNthCalledWith(
        3,
        expect.objectContaining({
          parentPlacementId: "clone",
          type: "code",
          code: code.content,
          codeLanguage: "js",
        }),
      );
      expect(api.updateNote).toHaveBeenCalledTimes(2);
      expect(api.updateNote).toHaveBeenCalledWith("n1", { content: doc("n2"), expectedVersion: 3 });
      expect(api.updateNote).toHaveBeenCalledWith("n2", { content: doc("n1"), expectedVersion: 3 });
    },
  );

  // REQ-017
  it("rejects unknown versions and invalid parent links before creating notes", async () => {
    const { client, api, summary } = setup();
    const archive = await exportNoteArchive(client, source);
    const run = (data: unknown) => importNoteArchive(client, data, undefined, "target", summary);
    await expect(run({ ...archive, version: 2 })).rejects.toThrow();
    await expect(run({ ...archive, assets: [{ id: "extra" }] })).rejects.toThrow();
    await expect(
      run({ ...archive, entries: [...archive.entries, archive.entries[0]] }),
    ).rejects.toThrow();
    archive.entries[2].title = "conflict";
    await expect(run(archive)).rejects.toThrow();
    archive.entries[2].title = parent.title;
    archive.entries[1].parentSourceId = "missing";
    await expect(run(archive)).rejects.toThrow();
    expect(api.createNote).not.toHaveBeenCalled();
  });

  // REQ-017
  it("rejects incomplete image data before creating notes", async () => {
    const { client, api, summary } = setup();
    const archive = await exportNoteArchive(client, [source[0]]);
    const id = "b15e6e3e-81f1-4af7-a00f-58c66f20e01a";
    archive.entries[0].content = {
      type: "doc",
      content: [{ type: "image", attrs: { src: "/api/v1/attachments/" + id } }],
    };
    archive.assets = [{ id, filename: "image.png", contentHash: "invalid" }];
    await expect(importNoteArchive(client, archive, {}, "target", summary)).rejects.toThrow();
    expect(api.createNote).not.toHaveBeenCalled();
  });
});
