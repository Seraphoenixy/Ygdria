// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";
import { unzipSync, zipSync } from "fflate";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { WorkspaceLayout } from "../workspace/WorkspaceLayout";
import {
  buildMarkdownExportArchive,
  markdownArchiveFilename,
  markdownDownloadFilename,
  useNoteTransfer,
} from "./useNoteTransfer";
import {
  buildHtmlExportArchive,
  buildSingleHtmlExportDocument,
  htmlDownloadFilename,
} from "@ygdria/client-core/transfer/htmlExport";

describe("Markdown export filename", () => {
  // REQ-090、REQ-192
  it("uses the note title", () => {
    expect(markdownDownloadFilename("我的笔记")).toBe("我的笔记.md");
  });

  // REQ-090、REQ-192
  it("removes filename path separators and falls back for empty titles", () => {
    expect(markdownDownloadFilename("draft:/today?")).toBe("draft__today_.md");
    expect(markdownDownloadFilename("... ")).toBe("ygdria-notes.md");
  });
});

describe("Markdown archive filename", () => {
  // REQ-090、REQ-192
  it("names the zip after the single exported top-level note", () => {
    expect(
      markdownArchiveFilename([
        { parentSourceId: null, title: "我的笔记本" },
        { parentSourceId: "root", title: "子笔记" },
      ]),
    ).toBe("我的笔记本.zip");
  });

  // REQ-090、REQ-192
  it("sanitizes path separators in the top-level note title", () => {
    expect(markdownArchiveFilename([{ parentSourceId: null, title: "a/b:c?" }])).toBe("a_b_c_.zip");
  });

  // REQ-090、REQ-192
  it("keeps the generic name when several roots are exported", () => {
    expect(
      markdownArchiveFilename([
        { parentSourceId: null, title: "第一篇" },
        { parentSourceId: null, title: "第二篇" },
      ]),
    ).toBe("ygdria-notes.zip");
  });

  // REQ-090、REQ-192
  it("keeps the generic name when the root was skipped (locked protected note)", () => {
    expect(
      markdownArchiveFilename([
        { parentSourceId: "locked-root", title: "子笔记" },
      ]),
    ).toBe("ygdria-notes.zip");
  });
});

describe("Markdown multi-note export", () => {
  // REQ-090、REQ-192
  it("keeps distinct bodies for colliding root and sibling filenames", () => {
    const archive = buildMarkdownExportArchive(
      ["A", "a", "B?", "B:"].map((title, index) => ({
        sourcePlacementId: String(index),
        parentSourceId: index < 2 ? null : "0",
        title,
        markdown: String(index),
      })),
    );
    const files = unzipSync(archive);
    const body = (path: string) => new TextDecoder().decode(files[path]);
    expect(["A.md", "a-2.md", "A/B_.md", "A/B_-2.md"].map(body)).toEqual(["0", "1", "2", "3"]);
  });

  // REQ-090
  it("keeps multiple notes and their hierarchy in a ZIP archive", async () => {
    const archive = buildMarkdownExportArchive([
      { sourcePlacementId: "root", parentSourceId: null, title: "Root", markdown: "root body" },
      { sourcePlacementId: "child", parentSourceId: "root", title: "Child", markdown: "child body" },
    ]);
    const files = unzipSync(archive);
    const decoder = new TextDecoder();
    const manifest = JSON.parse(decoder.decode(files["!!!meta.json"])) as {
      files: Array<{ title: string; dataFileName: string; dirFileName?: string; children?: Array<{ title: string; dataFileName: string }> }>;
    };

    expect(decoder.decode(files["Root.md"])).toBe("root body");
    expect(decoder.decode(files["Root/Child.md"])).toBe("child body");
    expect(manifest.files[0]).toMatchObject({
      title: "Root",
      dataFileName: "Root.md",
      dirFileName: "Root",
      children: [{ title: "Child", dataFileName: "Child.md" }],
    });
  });
});

// REQ-017、REQ-117
it("imports a mixed file selection under the same parent and reports failures together", async () => {
  type TransferOptions = Parameters<typeof useNoteTransfer>[0];
  const createNote = vi.fn<TransferOptions["client"]["createNote"]>(async ({ title }) => ({
    id: title,
    title,
    type: "text",
    content: null,
    version: 1,
    createdAt: "",
    updatedAt: "",
  }));
  const updateNote = vi.fn().mockResolvedValue({});
  const uploadAttachmentByHash = vi.fn().mockResolvedValue({ url: "/api/v1/attachments/image" });
  const options: TransferOptions = {
    client: {
      createNote,
      updateNote,
      uploadAttachmentByHash,
    } as unknown as TransferOptions["client"],
    tree: [],
    locale: "en",
    refreshTree: vi.fn(),
    session: {} as TransferOptions["session"],
    unlocked: false,
    onImportComplete: vi.fn(),
  };
  const host = document.createElement("div");
  const root = createRoot(host);
  let transfer: ReturnType<typeof useNoteTransfer>;
  let importing: Promise<void> | undefined;

  function Workspace() {
    transfer = useNoteTransfer(options);
    return createElement(WorkspaceLayout, {
      treeCollapsed: false,
      showInspector: false,
      inspectorCollapsed: true,
      hasWindowControls: false,
      locale: "en",
      importInputRef: transfer.importInputRef,
      importAccept: ".md,.json,.zip",
      onImport: (event) => {
        importing = transfer.importNotes(event);
      },
      onDismissContextMenus: () => {},
      children: null,
    });
  }

  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  const logError = vi.spyOn(console, "error").mockImplementation(() => {});
  try {
    await act(async () => root.render(createElement(Workspace)));
    const input = host.querySelector("input")!;
    expect(input.multiple).toBe(true);

    const archive = zipSync({
      "Archived.md": new TextEncoder().encode("![Image](image.png)"),
      "image.png": new Uint8Array([1, 2, 3]),
    });
    const files = [
      new File(["Markdown body"], "Markdown.md"),
      new File(["{"], "Invalid.json"),
      new File([JSON.stringify({ notes: [{ title: "JSON note" }] })], "Valid.json"),
      new File([Uint8Array.from(archive).buffer], "Notes.zip"),
    ];
    transfer!.openImportDialog("target-placement");
    Object.defineProperty(input, "files", { get: () => files });
    input.dispatchEvent(new Event("change", { bubbles: true }));
    expect(importing).toBeDefined();
    await importing;

    expect(createNote.mock.calls.map(([note]) => [note.title, note.parentPlacementId])).toEqual([
      ["Markdown", "target-placement"],
      ["JSON note", "target-placement"],
      ["Archived", "target-placement"],
    ]);
    expect(updateNote.mock.calls.map(([id]) => id)).toEqual(["Markdown", "Archived"]);
    expect(options.refreshTree).toHaveBeenCalledOnce();
    expect(options.onImportComplete).toHaveBeenCalledExactlyOnceWith({
      notes: 3,
      attachments: 1,
      failed: 1,
      errors: [expect.stringMatching(/^Invalid\.json: /)],
      estimatedBytes: files.reduce((total, file) => total + file.size, 0),
    });
  } finally {
    await act(async () => root.unmount());
    logError.mockRestore();
    vi.unstubAllGlobals();
  }
});

// REQ-090、REQ-192
it.each([true, false])("exports protected dates only when unlocked (%s)", async (unlocked) => {
  type Options = Parameters<typeof useNoteTransfer>[0];
  const tree = [
    {
      placementId: "p",
      noteId: "n",
      title: "",
      position: 0,
      parentPlacementId: null,
      isProtected: true,
      contentJson: "old",
    },
  ];
  const dates = { createdAt: "2020-01-01T00:00:00.000Z", updatedAt: "2020-01-02T00:00:00.000Z" };
  const getNote = vi.fn().mockResolvedValue({ ...dates, contentCiphertext: "current" });
  const decrypt = vi.fn().mockResolvedValue({ title: "Title", content: { type: "doc" } });
  const root = createRoot(document.createElement("div"));
  let transfer: ReturnType<typeof useNoteTransfer>;
  function Workspace() {
    transfer = useNoteTransfer({
      client: { getNote } as unknown as Options["client"],
      session: { decrypt } as unknown as Options["session"],
      tree,
      unlocked,
      locale: "en",
      refreshTree: vi.fn(),
      onImportComplete: vi.fn(),
    });
    return null;
  }
  const url = vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:test");
  const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => {});
  try {
    await act(async () => root.render(createElement(Workspace)));
    await transfer!.exportPlacements(tree, "json");
    const blob = url.mock.calls[0][0] as Blob;
    const { entries } = JSON.parse(await blob.text());
    if (unlocked) {
      expect(decrypt).toHaveBeenCalledWith("current");
      expect(entries).toEqual([
        expect.objectContaining({ ...dates, title: "Title", content: { type: "doc" } }),
      ]);
      expect(entries[0]).not.toHaveProperty("contentCiphertext");
    } else {
      expect(getNote).not.toHaveBeenCalled();
      expect(decrypt).not.toHaveBeenCalled();
      expect(entries).toEqual([]);
    }
  } finally {
    url.mockRestore();
    click.mockRestore();
    await act(async () => root.unmount());
  }
});

describe("HTML note-tree export", () => {
  // REQ-090、REQ-192
  it("reserves the index page and handles case-insensitive collisions", () => {
    const files = unzipSync(
      buildHtmlExportArchive(
        ["Index", "index"].map((title) => ({
          noteId: title,
          sourcePlacementId: title,
          parentSourceId: null,
          title,
          type: "text",
          content: { type: "doc", content: [] },
        })),
      ),
    );
    expect(Object.keys(files)).toEqual(
      expect.arrayContaining(["index.html", "Index-2.html", "index-3.html"]),
    );
  });

  // REQ-090、REQ-192
  it("builds a navigable HTML archive with relative note links, tables, and ordered list types", () => {
    const archive = buildHtmlExportArchive([
      {
        noteId: "n-root",
        sourcePlacementId: "p-root",
        parentSourceId: null,
        title: "NASA-HDBK-2203",
        type: "text",
        content: {
          type: "doc",
          content: [
            {
              type: "heading",
              attrs: { level: 2 },
              content: [{ type: "text", text: "1. 目的" }],
            },
            {
              type: "paragraph",
              content: [
                { type: "noteReference", attrs: { noteId: "n-child", title: "8.27 检查单" } },
              ],
            },
          ],
        },
      },
      {
        noteId: "n-child",
        sourcePlacementId: "p-child",
        parentSourceId: "p-root",
        title: "8.27 检查单",
        type: "text",
        content: {
          type: "doc",
          content: [
            {
              type: "table",
              content: [
                {
                  type: "tableRow",
                  content: [
                    {
                      type: "tableHeader",
                      attrs: { colspan: 2, rowspan: 1 },
                      content: [{ type: "paragraph", content: [{ type: "text", text: "Header" }] }],
                    },
                  ],
                },
                {
                  type: "tableRow",
                  content: [
                    {
                      type: "tableCell",
                      content: [
                        {
                          type: "orderedList",
                          attrs: { start: 2, type: "a" },
                          content: [
                            {
                              type: "listItem",
                              content: [
                                { type: "paragraph", content: [{ type: "text", text: "Item b" }] },
                              ],
                            },
                          ],
                        },
                      ],
                    },
                    {
                      type: "tableCell",
                      content: [
                        {
                          type: "paragraph",
                          content: [
                            { type: "noteReference", attrs: { noteId: "n-root", title: "Back" } },
                          ],
                        },
                      ],
                    },
                  ],
                },
              ],
            },
          ],
        },
      },
    ]);

    const files = unzipSync(archive);
    const decoder = new TextDecoder();
    expect(files["index.html"]).toBeDefined();
    expect(files["assets/style.css"]).toBeDefined();
    expect(files["assets/tree.js"]).toBeDefined();

    const treeJs = decoder.decode(files["assets/tree.js"]);
    expect(treeJs).toContain("NASA-HDBK-2203");
    expect(treeJs).toContain("8.27 检查单");

    const rootHtml = decoder.decode(files["NASA-HDBK-2203.html"]);
    const childHtml = decoder.decode(files["NASA-HDBK-2203/8.27 检查单.html"]);

    expect(rootHtml).toContain('href="assets/style.css"');
    expect(rootHtml).toContain('src="assets/tree.js"');
    expect(rootHtml).toContain('data-current-path="NASA-HDBK-2203.html"');
    expect(rootHtml).toContain('href="NASA-HDBK-2203/8.27%20%E6%A3%80%E6%9F%A5%E5%8D%95.html"');
    expect(rootHtml).toContain('id="ygdria-resizer"');
    expect(rootHtml).toContain('id="ygdria-sidebar-close"');
    expect(rootHtml).toContain("ygdria-tree-toggle");
    expect(rootHtml).toContain('class="ygdria-outline"');
    expect(rootHtml).toContain('id="ygdria-outline-resizer"');
    expect(rootHtml).toContain('id="ygdria-outline-close"');
    expect(rootHtml).toContain('id="ygdria-outline-filter"');
    expect(rootHtml).toContain('href="#h-1"');
    expect(rootHtml).toContain('<h2 id="h-1">1. 目的</h2>');
    expect(childHtml).toContain('href="../assets/style.css"');
    expect(childHtml).toContain('src="../assets/tree.js"');
    expect(childHtml).toContain('href="../NASA-HDBK-2203.html"');
    expect(childHtml).toContain('<th colspan="2" rowspan="1">');
    expect(childHtml).toContain('<ol start="2" type="a">');
  });

  // REQ-090、REQ-192
  it("exports a single note as standalone HTML", () => {
    expect(htmlDownloadFilename("6.1 - 安全设计")).toBe("6.1 - 安全设计.html");
    const html = buildSingleHtmlExportDocument({
      noteId: "n-1",
      sourcePlacementId: "p-1",
      parentSourceId: null,
      title: "6.1 - 安全设计",
      type: "code",
      content: "if (a && b) {}",
    });
    expect(html).toContain("<style>");
    expect(html).toContain("if (a &amp;&amp; b) {}");
  });
});

// REQ-017、REQ-018
it.each([true, false])("preserves legacy Markdown headings and resolves available IDs (IDs: %s)", async (hasIds) => {
  type TransferOptions = Parameters<typeof useNoteTransfer>[0];
  let seq = 0;
  const createNote = vi.fn<TransferOptions["client"]["createNote"]>(async ({ title }) => ({
    id: `new-${++seq}`,
    title,
    type: "text",
    content: null,
    version: 1,
    createdAt: "",
    updatedAt: "",
  }));
  const updateNote = vi.fn().mockResolvedValue({});
  const placementChildren = vi.fn(async () => [
    { noteId: "new-1", placementId: "pl-1" },
    { noteId: "new-2", placementId: "pl-2" },
  ]);
  const options: TransferOptions = {
    client: {
      createNote,
      updateNote,
      placementChildren,
    } as unknown as TransferOptions["client"],
    tree: [],
    locale: "en",
    refreshTree: vi.fn(),
    session: {} as TransferOptions["session"],
    unlocked: false,
    onImportComplete: vi.fn(),
  };

  const archive = buildMarkdownExportArchive([
    {
      noteId: hasIds ? "old-root" : undefined,
      sourcePlacementId: "p-root",
      parentSourceId: null,
      title: "Root",
      markdown: [
        "# First heading",
        "See [[note:old-child|Child]] and [[note:external-id|Outside]].",
        "",
        '<table><tr><td><span data-note-id="old-child" data-note-title="In table"></span></td></tr></table>',
        "",
        "`[[note:old-child|literal]]`",
      ].join("\n"),
    },
    {
      noteId: hasIds ? "old-child" : undefined,
      sourcePlacementId: "p-child",
      parentSourceId: "p-root",
      title: "Child",
      markdown: "Back to [[note:old-root|Root]].",
    },
  ]);

  const host = document.createElement("div");
  const root = createRoot(host);
  let transfer: ReturnType<typeof useNoteTransfer>;
  let importing: Promise<void> | undefined;

  function Workspace() {
    transfer = useNoteTransfer(options);
    return createElement(WorkspaceLayout, {
      treeCollapsed: false,
      showInspector: false,
      inspectorCollapsed: true,
      hasWindowControls: false,
      locale: "en",
      importInputRef: transfer.importInputRef,
      importAccept: ".md,.json,.zip",
      onImport: (event) => {
        importing = transfer.importNotes(event);
      },
      onDismissContextMenus: () => {},
      children: null,
    });
  }

  try {
    await act(async () => {
      root.render(createElement(Workspace));
    });
    const input = transfer!.importInputRef.current!;
    const zipFile = new File([Uint8Array.from(archive).buffer], "Export.zip");
    transfer!.openImportDialog("target-placement");
    Object.defineProperty(input, "files", { get: () => [zipFile] });
    input.dispatchEvent(new Event("change", { bubbles: true }));
    await importing;

    expect(updateNote).toHaveBeenCalledTimes(2);
    const rootDoc = JSON.stringify(updateNote.mock.calls[0][1].content);
    const childDoc = JSON.stringify(updateNote.mock.calls[1][1].content);
    expect(createNote.mock.calls[1][0].parentPlacementId).toBe("pl-1");
    expect(rootDoc).toContain(hasIds ? '"noteId":"new-2"' : '"noteId":"old-child"');
    if (hasIds) expect(rootDoc).not.toContain('"noteId":"old-child"');
    expect(rootDoc).toContain("In table");
    expect(rootDoc).toContain("First heading");
    expect(rootDoc).toContain("[[note:old-child|literal]]");
    expect(rootDoc).toContain('"noteId":"external-id"');
    expect(childDoc).toContain(hasIds ? '"noteId":"new-1"' : '"noteId":"old-root"');
  } finally {
    await act(async () => root.unmount());
  }
});
