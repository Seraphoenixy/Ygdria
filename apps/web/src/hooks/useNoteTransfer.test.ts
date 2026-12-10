// @vitest-environment happy-dom
import { describe, expect, it, vi } from "vitest";
import { unzipSync, zipSync } from "fflate";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { WorkspaceLayout } from "../components/workspace/WorkspaceLayout";
import {
  buildMarkdownExportArchive,
  markdownArchiveFilename,
  markdownDownloadFilename,
  useNoteTransfer,
} from "./useNoteTransfer";

describe("Markdown export filename", () => {
  it("uses the note title", () => {
    expect(markdownDownloadFilename("我的笔记")).toBe("我的笔记.md");
  });

  it("removes filename path separators and falls back for empty titles", () => {
    expect(markdownDownloadFilename("draft:/today?")).toBe("draft__today_.md");
    expect(markdownDownloadFilename("... ")).toBe("ygdria-notes.md");
  });
});

describe("Markdown archive filename", () => {
  it("names the zip after the single exported top-level note", () => {
    expect(
      markdownArchiveFilename([
        { parentSourceId: null, title: "我的笔记本" },
        { parentSourceId: "root", title: "子笔记" },
      ]),
    ).toBe("我的笔记本.zip");
  });

  it("sanitizes path separators in the top-level note title", () => {
    expect(markdownArchiveFilename([{ parentSourceId: null, title: "a/b:c?" }])).toBe("a_b_c_.zip");
  });

  it("keeps the generic name when several roots are exported", () => {
    expect(
      markdownArchiveFilename([
        { parentSourceId: null, title: "第一篇" },
        { parentSourceId: null, title: "第二篇" },
      ]),
    ).toBe("ygdria-notes.zip");
  });

  it("keeps the generic name when the root was skipped (locked protected note)", () => {
    expect(
      markdownArchiveFilename([
        { parentSourceId: "locked-root", title: "子笔记" },
      ]),
    ).toBe("ygdria-notes.zip");
  });
});

describe("Markdown multi-note export", () => {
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
      treePanelWidth: 250,
      inspectorPanelWidth: 250,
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
