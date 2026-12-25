import { createHash } from "node:crypto";
import { expect, it, vi } from "vitest";
import { unzipSync } from "fflate";
import { YgdriaClient } from "@ygdria/api-client";
import { SYSTEM_ROOT_PLACEMENT_ID } from "@ygdria/contracts";
import { buildApp } from "../../server/src/host/index";
import { exportNoteArchive } from "@ygdria/client-core/transfer/noteArchive";
import { importNoteArchive } from "@ygdria/client-core/transfer/importNoteArchive";
import { useNoteTransfer } from "../src/hooks/useNoteTransfer";

vi.mock("react", async (original) => ({
  ...(await original<typeof import("react")>()),
  useRef: (current: unknown) => ({ current }),
}));

const png = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);
const digest = (bytes: Uint8Array) => "sha256:" + createHash("sha256").update(bytes).digest("hex");
const image = (id: string) => ({
  type: "image",
  attrs: { src: `/api/v1/attachments/${id}?size=1#pixel`, alt: "图", width: 1 },
});

// REQ-090、REQ-192
it.each(["markdown", "html"] as const)(
  "links %s pages to the original image filename",
  async (format) => {
    const id = crypto.randomUUID();
    const filename = "图 1 (#2).png";
    const tree = ["Root", "Child", "Leaf"].map((title, i) => ({
      placementId: "p" + i,
      parentPlacementId: i ? "p" + (i - 1) : null,
      noteId: "n" + i,
      title,
      position: 0,
    }));
    const client = {
      getNote: async (noteId: string) => ({
        id: noteId,
        title: tree.find((row) => row.noteId === noteId)!.title,
        type: "text",
        content: {
          type: "doc",
          content: [
            noteId === "n0"
              ? { type: "image", attrs: { src: image(id).attrs.src, alt: "图" } }
              : image(id),
          ],
        },
      }),
      listAttachments: async () => ({
        attachments: [{ id, filename, size: png.length, contentHash: digest(png) }],
      }),
      downloadAttachment: async () => new Blob([Uint8Array.from(png)]),
    } as unknown as YgdriaClient;
    const url = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:test");
    vi.stubGlobal("document", { createElement: () => ({ click() {} }) });
    try {
      const transfer = useNoteTransfer({
        client,
        tree,
        locale: "en",
        unlocked: false,
        session: {} as Parameters<typeof useNoteTransfer>[0]["session"],
        refreshTree: vi.fn(),
        onImportComplete: vi.fn(),
      });
      await transfer.exportPlacements([tree[0]], format);
      const blob = url.mock.calls[0][0] as Blob;
      const files = unzipSync(new Uint8Array(await blob.arrayBuffer()));
      const read = (path: string) => new TextDecoder().decode(files[path]);
      const path = "!!!assets/" + filename;
      expect(Object.keys(files).filter((name) => name.startsWith("!!!assets/"))).toEqual([path]);
      expect(digest(files[path])).toBe(digest(png));
      const ext = format === "html" ? ".html" : ".md";
      const href = "!!!assets/%E5%9B%BE%201%20%28%232%29.png?size=1#pixel";
      expect(read("Root" + ext)).toContain(
        format === "markdown" ? `![图](${href})` : `src="${href}"`,
      );
      expect(read("Root/Child/Leaf" + ext)).toContain("../../" + href);
      const archive = JSON.parse(read("!!!ygdria.json"));
      expect(archive.assets[0]).toMatchObject({ id, filename, path });
      expect(archive.entries[2].content.content[0]).toEqual(image(id));
    } finally {
      url.mockRestore();
      vi.unstubAllGlobals();
    }
  },
);

// REQ-017、REQ-090
it.each(["json", "zip"])(
  "restores shared files and cloned branches over HTTP in %s",
  async (format) => {
    const start = () =>
      buildApp({ databaseUrl: ":memory:", maintenanceIntervalMs: 0, enableEtapi: false });
    const source = start();
    const destination = start();
    try {
      const open = async (app: typeof source) => {
        app.log.level = "silent";
        return new YgdriaClient(await app.listen({ host: "127.0.0.1", port: 0 }));
      };
      const from = await open(source);
      const to = await open(destination);
      const root = await from.createNote({ title: "根", tags: ["未导出"], customProperties: { 来源: "归档" } });
      const file = await from.uploadAttachmentByHash(
        digest(png),
        root.id,
        "图 1.png",
        new Blob([Uint8Array.from(png)]),
      );
      const content = { type: "doc", content: [image(file.id)] };
      const note = await from.updateNote(root.id, { content, expectedVersion: root.version });
      const first = await from.createNote({ title: "子项", content });
      const code = await from.createNote({
        title: "子项",
        type: "code",
        codeLanguage: "js",
        code: "// [[note:test]]\n",
      });
      const files: Record<string, Uint8Array> | undefined = format === "zip" ? {} : undefined;
      const archive = await exportNoteArchive(
        from,
        [
          { sourcePlacementId: "root", parentSourceId: null, note },
          { sourcePlacementId: "first", parentSourceId: "root", note: first },
          { sourcePlacementId: "clone", parentSourceId: "root", note: first },
          { sourcePlacementId: "nested", parentSourceId: "clone", note: code },
        ],
        files,
      );
      const summary = { notes: 0, attachments: 0, failed: 0, errors: [], estimatedBytes: 0 };
      if (files) expect(files["!!!assets/图 1.png"]).toBeDefined();
      await importNoteArchive(
        to,
        JSON.parse(JSON.stringify(archive)),
        files,
        SYSTEM_ROOT_PLACEMENT_ID,
        summary,
      );
      expect(summary).toMatchObject({ notes: 3, attachments: 1, failed: 0 });
      const tree = await to.tree();
      const restored = tree.find((entry) => entry.title === root.title)!;
      expect((await to.getNote(restored.noteId)).customProperties).toEqual({ 来源: "归档" });
      const children = tree
        .filter((entry) => entry.parentPlacementId === restored.placementId)
        .sort((a, b) => a.position - b.position);
      expect(children).toHaveLength(2);
      expect(children[0].noteId).toBe(children[1].noteId);
      const nested = tree.find((entry) => entry.parentPlacementId === children[1].placementId)!;
      expect(await to.getNote(nested.noteId)).toMatchObject({
        type: "code",
        codeLanguage: "js",
        content: code.content,
        createdAt: code.createdAt,
      });
      const { attachments } = await to.listAttachments();
      expect(attachments).toHaveLength(1);
      const target = attachments[0];
      expect(target.id).not.toBe(file.id);
      expect(target.filename).toBe(file.filename);
      expect(
        digest(new Uint8Array(await (await to.downloadAttachment(target.id)).arrayBuffer())),
      ).toBe(digest(png));
      for (const id of [restored.noteId, children[0].noteId]) {
        expect(await to.getNote(id)).toMatchObject({
          content: { type: "doc", content: [image(target.id)] },
          tags: [],
        });
      }
    } finally {
      await Promise.all([source.close(), destination.close()]);
    }
  },
);
