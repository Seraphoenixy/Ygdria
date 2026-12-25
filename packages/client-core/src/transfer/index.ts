import { unzipSync, zipSync } from "fflate";
import type { YgdriaClient } from "@ygdria/api-client";
import {
  customPropertiesSchema,
  noteContentSchema,
  SYSTEM_ROOT_PLACEMENT_ID,
  type NoteContent,
} from "@ygdria/contracts";
import {
  legacyArchiveMarkdownToTiptap,
  markdownToTiptap,
  tiptapToMarkdown,
} from "@ygdria/document/markdown";
import { parseFrontMatter } from "./frontMatter";
import { mapWithConcurrency } from "./map-with-concurrency";
import { treeIndex } from "../tree/index.js";
import { archivePath, archivePreviewNotes, exportNoteArchive } from "./noteArchive";
import { assetDirectory } from "./archiveAssets";
import { importNoteArchive } from "./importNoteArchive";
import { remapArchiveReferences } from "./archiveReferences";
import {
  buildHtmlExportArchive,
  buildSingleHtmlExportDocument,
  htmlDownloadFilename,
  type HtmlExportNote,
} from "./htmlExport";
import type { TreePlacement } from "../tree/index.js";
import type { ProtectedClientSession, ProtectedPayload } from "../protection/client-crypto";

export type ImportSummary = {
  notes: number;
  attachments: number;
  failed: number;
  /** One line per failed item, identified by file name and any archive path. */
  errors: string[];
  estimatedBytes: number;
};

type TransferOptions = {
  client: YgdriaClient;
  tree: TreePlacement[];
  session: ProtectedClientSession;
  unlocked: boolean;
  readFormat: () => "html" | "markdown" | "json";
  text: (
    key: "htmlCollapse" | "htmlExpandSidebar" | "htmlExpandOutline" | "untitledNote",
  ) => string;
  download: (file: Blob, filename: string) => void;
};

async function sha256(bytes: Uint8Array) {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", Uint8Array.from(bytes).buffer),
  );
  return `sha256:${Array.from(digest, (part) => part.toString(16).padStart(2, "0")).join("")}`;
}

function archiveAssetPath(files: Record<string, Uint8Array>, basePath: string, reference: string) {
  let decoded = reference.trim().split(/[?#]/, 1)[0];
  if (!decoded) return undefined;
  try {
    decoded = decodeURIComponent(decoded);
  } catch {
    // Keep a malformed percent escape literal; it may still match an archive entry.
  }
  const normalized = decoded.replace(/\\/g, "/").replace(/^(\.\/)+/, "");
  const candidates = [
    `${basePath}${normalized}`,
    `${basePath}${normalized.split("/").at(-1) ?? normalized}`,
  ];
  return candidates.find((path) => files[path]);
}

/** Matches one local attachment reference without matching filename substrings. */
function attachmentReferencePattern() {
  return /!?\[[^\]]*\]\(([^\s)]+)[^)]*\)|<img[^>]+src=["']([^"']+)["'][^>]*>|<a[^>]+href=["']([^"']+)["'][^>]*>/gi;
}

/** Sanitize a note title into a download base name without path separators. */
function safeDownloadBaseName(title: string) {
  return title
    .replace(/[<>:"/\\|?*\u0000-\u001F]/g, "_")
    .replace(/[. ]+$/, "")
    .trim();
}

/** Keep note titles as download names without allowing path separators. */
export function markdownDownloadFilename(title: string) {
  return `${safeDownloadBaseName(title) || "ygdria-notes"}.md`;
}

/**
 * Download name for a multi-note ZIP export. Named after the exported
 * top-level note; only unambiguous when exactly one root exists (the usual
 * "one note with children" export), otherwise the generic name stays. Roots
 * are derived here so callers cannot accidentally name a child note.
 */
export function markdownArchiveFilename(
  notes: Array<{ parentSourceId: string | null; title: string }>,
) {
  const roots = notes.filter((n) => n.parentSourceId === null);
  return `${safeDownloadBaseName(roots.length === 1 ? roots[0].title : "") || "ygdria-notes"}.zip`;
}

export type MarkdownExportNote = {
  noteId?: string;
  sourcePlacementId: string;
  parentSourceId: string | null;
  title: string;
  markdown: string;
};

type MarkdownArchiveNode = {
  noteId?: string;
  title: string;
  dataFileName: string;
  dirFileName?: string;
  children?: MarkdownArchiveNode[];
};

function markdownArchiveBaseName(title: string, fallback: string, usedNames: Set<string>) {
  const baseName = markdownDownloadFilename(title).replace(/\.md$/i, "") || fallback;
  let candidate = baseName;
  let suffix = 2;
  while (usedNames.has(candidate.toLowerCase())) candidate = `${baseName}-${suffix++}`;
  usedNames.add(candidate.toLowerCase());
  return candidate;
}

/** Build a Markdown ZIP that the existing ZIP importer can restore as a tree. */
export function buildMarkdownExportArchive(
  notes: readonly MarkdownExportNote[],
  files: Record<string, Uint8Array> = {},
) {
  const encoder = new TextEncoder();
  const exportedIds = new Set(notes.map((note) => note.sourcePlacementId));
  const childrenByParent = new Map<string | null, MarkdownExportNote[]>();
  for (const note of notes) {
    const parentId =
      note.parentSourceId && exportedIds.has(note.parentSourceId) ? note.parentSourceId : null;
    childrenByParent.set(parentId, [...(childrenByParent.get(parentId) ?? []), note]);
  }

  const buildNode = (
    note: MarkdownExportNote,
    basePath: string,
    siblingNames: Set<string>,
  ): MarkdownArchiveNode => {
    const baseName = markdownArchiveBaseName(
      note.title,
      `note-${note.sourcePlacementId.slice(0, 8)}`,
      siblingNames,
    );
    files[`${basePath}${baseName}.md`] = encoder.encode(note.markdown);
    const children = childrenByParent.get(note.sourcePlacementId) ?? [];
    const childNames = new Set<string>();
    return {
      ...(note.noteId ? { noteId: note.noteId } : {}),
      title: note.title,
      dataFileName: `${baseName}.md`,
      ...(children.length > 0
        ? {
            dirFileName: baseName,
            children: children.map((child) =>
              buildNode(child, `${basePath}${baseName}/`, childNames),
            ),
          }
        : {}),
    };
  };

  const rootNames = new Set<string>([assetDirectory]);
  const manifest = {
    files: (childrenByParent.get(null) ?? []).map((note) => buildNode(note, "", rootNames)),
  };
  files["!!!meta.json"] = encoder.encode(JSON.stringify(manifest, null, 2));
  return zipSync(files);
}

function replaceImportedNoteLinks(
  markdown: string,
  files: Record<string, Uint8Array>,
  basePath: string,
  importedNotes: Map<string, { id: string; title: string }>,
) {
  const targetFor = (reference: string) => {
    if (/^(https?:|data:|\/)/i.test(reference)) return undefined;
    const archivePath = archiveAssetPath(files, basePath, reference);
    return archivePath ? importedNotes.get(archivePath) : undefined;
  };
  // Trilium exports note links as HTML anchors. Preserve external anchors,
  // but turn local links to another exported note into native references.
  let result = markdown.replace(
    /<a\b[^>]*\bhref=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi,
    (matched, reference, label) => {
      const target = targetFor(reference);
      if (!target) return matched;
      const title =
        String(label)
          .replace(/<[^>]*>/g, "")
          .trim() || target.title;
      return `[[note:${target.id}|${title}]]`;
    },
  );
  result = result.replace(/(?<!!)\[([^\]]*)\]\(([^\s)]+)[^)]*\)/g, (matched, label, reference) => {
    const target = targetFor(reference);
    return target ? `[[note:${target.id}|${label || target.title}]]` : matched;
  });
  return result;
}

async function attemptImport(summary: ImportSummary, label: string, unit: () => Promise<void>) {
  try {
    await unit();
  } catch (error) {
    summary.failed += 1;
    const reason = error instanceof Error ? error.message : String(error);
    summary.errors.push(`${label}: ${reason}`);
    console.error(`Import failed for ${label}`, error);
  }
}

function collectSubtreePlacements(tree: TreePlacement[], roots: TreePlacement[]): TreePlacement[] {
  const { childrenByParent } = treeIndex(tree);
  const subtree: TreePlacement[] = [];
  const seen = new Set<string>();
  const queue = [...roots];
  for (const current of queue) {
    if (seen.has(current.placementId)) continue;
    seen.add(current.placementId);
    if (!current.isSystem && !current.isTrash) {
      subtree.push(current);
    }
    for (const child of childrenByParent.get(current.placementId) ?? []) {
      if (!seen.has(child.placementId)) queue.push(child);
    }
  }
  return subtree;
}

/** Imports and exports notes without coupling the transfer workflow to workspace UI state. */
export function createTransfer({
  client,
  tree,
  session,
  unlocked,
  readFormat,
  text,
  download,
}: TransferOptions) {
  const exportPlacements = async (
    placements: TreePlacement[],
    formatOverride?: ReturnType<TransferOptions["readFormat"]>,
  ) => {
    const format = formatOverride ?? readFormat();
    const rootIds = new Set(placements.map((placement) => placement.placementId));
    const subtree = collectSubtreePlacements(tree, placements);
    // Protected notes are only exportable when the client session is unlocked.
    // When locked, they are skipped so their ciphertext is never written out
    // and no plaintext leaks into a user-selected export file.
    const exportable = subtree.filter((placement: any) => !placement.isProtected || unlocked);
    const notePromiseCache = new Map<string, ReturnType<YgdriaClient["getNote"]>>();
    const fetchNoteDeduped = (noteId: string) => {
      let pending = notePromiseCache.get(noteId);
      if (!pending) {
        pending = client.getNote(noteId);
        notePromiseCache.set(noteId, pending);
      }
      return pending;
    };
    const notes = await mapWithConcurrency(exportable, 10, async (placement: TreePlacement) => {
      const note = await fetchNoteDeduped(placement.noteId);
      if (placement.isProtected) {
        const ciphertext = note.contentCiphertext ?? placement.contentJson;
        if (!ciphertext) throw new Error("Missing protected content: " + placement.noteId);
        const payload = await session.decrypt<ProtectedPayload>(ciphertext);
        const properties = JSON.parse(payload.propertiesJson || "{}");
        return {
          sourcePlacementId: placement.placementId,
          parentSourceId: rootIds.has(placement.placementId) ? null : placement.parentPlacementId,
          note: {
            id: placement.noteId,
            title: payload.title,
            type: note.type,
            codeLanguage: properties.codeLanguage,
            customProperties: customPropertiesSchema.optional().parse(properties.customProperties),
            content:
              note.type === "code"
                ? String(payload.content)
                : noteContentSchema.parse(payload.content),
            createdAt: note.createdAt,
            updatedAt: note.updatedAt,
            isProtected: true as const,
          },
        };
      }
      return {
        sourcePlacementId: placement.placementId,
        parentSourceId: rootIds.has(placement.placementId) ? null : placement.parentPlacementId,
        note,
      };
    });
    const archiveFiles: Record<string, Uint8Array> = {};
    const archive =
      format === "json" || notes.length > 1
        ? await exportNoteArchive(client, notes, format === "json" ? undefined : archiveFiles)
        : undefined;
    const pages = archive && format !== "json" ? archivePreviewNotes(archive) : notes;
    if (format === "html") {
      const htmlNotes: HtmlExportNote[] = pages.map(
        ({ sourcePlacementId, parentSourceId, note }) => ({
          noteId: note.id,
          sourcePlacementId,
          parentSourceId,
          title: note.title,
          type: note.type === "code" ? "code" : "text",
          content: note.content,
        }),
      );
      const htmlLabels = {
        collapse: text("htmlCollapse"),
        expandSidebar: text("htmlExpandSidebar"),
        expandOutline: text("htmlExpandOutline"),
      };
      const htmlArchive =
        htmlNotes.length > 1
          ? buildHtmlExportArchive(htmlNotes, htmlLabels, archiveFiles)
          : undefined;
      const archiveFilename = markdownArchiveFilename(htmlNotes);
      const htmlContents: BlobPart = htmlArchive
        ? htmlArchive.buffer instanceof ArrayBuffer
          ? new Uint8Array(htmlArchive.buffer, htmlArchive.byteOffset, htmlArchive.byteLength)
          : Uint8Array.from(htmlArchive)
        : htmlNotes.length === 1
          ? buildSingleHtmlExportDocument(htmlNotes[0], htmlLabels)
          : "";
      const blob = new Blob([htmlContents], {
        type: htmlArchive ? "application/zip" : "text/html;charset=utf-8",
      });
      download(
        blob,
        htmlArchive
          ? archiveFilename
          : htmlNotes.length === 1
            ? htmlDownloadFilename(htmlNotes[0].title)
            : "ygdria-notes.html",
      );
      return;
    }

    const markdownNotes =
      format === "json"
        ? []
        : await Promise.all(
            pages.map(async ({ sourcePlacementId, parentSourceId, note }) => ({
              noteId: note.id,
              sourcePlacementId,
              parentSourceId,
              title: note.title,
              // Markdown is produced locally from the already-fetched note so
              // export works against servers without ETAPI (standalone/mobile).
              markdown:
                note.type === "code"
                  ? String(note.content ?? "")
                  : tiptapToMarkdown(note.content as NoteContent).markdown,
            })),
          );
    const markdownArchive =
      format === "markdown" && markdownNotes.length > 1
        ? buildMarkdownExportArchive(markdownNotes, archiveFiles)
        : undefined;
    // Name the zip after the exported top-level note (see markdownArchiveFilename).
    const archiveFilename = markdownArchiveFilename(markdownNotes);
    const contents =
      format === "json"
        ? JSON.stringify(archive)
        : (markdownArchive ?? markdownNotes[0]?.markdown ?? "");
    const blob = new Blob([contents], {
      type:
        format === "json"
          ? "application/json"
          : markdownArchive
            ? "application/zip"
            : "text/markdown",
    });
    download(
      blob,
      format === "json"
        ? "ygdria-notes.json"
        : markdownArchive
          ? archiveFilename
          : markdownNotes.length === 1
            ? markdownDownloadFilename(markdownNotes[0].title)
            : "ygdria-notes.md",
    );
  };

  const importFile = async (
    file: File,
    importTargetPlacementId: string | undefined,
    summary: ImportSummary,
  ) => {
    // One child-list fetch per created note instead of one whole-tree fetch
    // (the old approach was O(n²) in payload size for large archives).
    const childrenCache = new Map<string, Map<string, string>>();
    const placementOf = async (noteId: string, parentPlacementId: string | null | undefined) => {
      const parentKey = parentPlacementId ?? SYSTEM_ROOT_PLACEMENT_ID;
      let byNote = childrenCache.get(parentKey);
      if (!byNote?.has(noteId)) {
        const items = await client.placementChildren(parentKey);
        byNote = new Map(items.map((item) => [item.noteId, item.placementId]));
        childrenCache.set(parentKey, byNote);
      }
      return byNote.get(noteId);
    };
    const createImportedNote = async (input: Parameters<YgdriaClient["createNote"]>[0]) => {
      const note = await client.createNote(input);
      summary.notes += 1;
      childrenCache.delete(input.parentPlacementId ?? SYSTEM_ROOT_PLACEMENT_ID);
      return note;
    };
    const attempt = (label: string, unit: () => Promise<void>) =>
      attemptImport(summary, `${file.name}/${label}`, unit);
    const filename = file.name.toLowerCase();
    if (filename.endsWith(".zip")) {
      const files = unzipSync(new Uint8Array(await file.arrayBuffer()));
      const decoder = new TextDecoder();
      if (files[archivePath]) {
        const archive = JSON.parse(decoder.decode(files[archivePath]));
        return importNoteArchive(client, archive, files, importTargetPlacementId, summary);
      }
      const triliumMeta = files["!!!meta.json"];
      if (triliumMeta) {
        const meta = JSON.parse(decoder.decode(triliumMeta)) as { files?: any[] };
        // 旧版 Ygdria 仅写入 files 树，正文首个标题属于原文。Trilium 另有格式元数据。
        const legacyYgdria =
          Object.keys(meta).length === 1 &&
          meta.files?.every(
            (root) =>
              typeof root.title === "string" &&
              typeof root.dataFileName === "string" &&
              /\.md$/i.test(root.dataFileName) &&
              !("type" in root) &&
              !("attachments" in root),
          );
        const importedNotes = new Map<string, { id: string; title: string }>();
        const remappedNoteIds = new Map<string, string>();
        const pendingContent: Array<{ source: any; note: any; basePath: string; body: string }> =
          [];
        const importNode = async (
          source: any,
          parentPlacementId: string | undefined,
          basePath: string,
        ) => {
          let tags: string[] = [];
          let body = "";
          if (
            typeof source.dataFileName === "string" &&
            files[`${basePath}${source.dataFileName}`]
          ) {
            // Strip the fence here (CRLF-safe) so only the body flows through
            // link rewriting and the content upload below.
            const parsed = parseFrontMatter(
              decoder.decode(files[`${basePath}${source.dataFileName}`]),
            );
            tags = parsed.data.tags;
            body = legacyYgdria ? parsed.body : parsed.body.replace(/^\s*#\s+[^\r\n]+\r?\n+/, "");
          }
          const note = await createImportedNote({
            title: source.title || text("untitledNote"),
            parentPlacementId,
            ...(tags.length ? { tags } : {}),
          });
          const placement = await placementOf(note.id, parentPlacementId);
          if (
            typeof source.noteId === "string" &&
            source.noteId &&
            !remappedNoteIds.has(source.noteId)
          ) {
            remappedNoteIds.set(source.noteId, note.id);
          }
          if (typeof source.dataFileName === "string" && files[`${basePath}${source.dataFileName}`])
            importedNotes.set(`${basePath}${source.dataFileName}`, {
              id: note.id,
              title: source.title || text("untitledNote"),
            });
          pendingContent.push({ source, note, basePath, body });
          const childBase = source.dirFileName ? `${basePath}${source.dirFileName}/` : basePath;
          for (const child of source.children ?? []) await importNode(child, placement, childBase);
        };
        const importContent = async ({
          source,
          note,
          basePath,
          body: fencedBody,
        }: {
          source: any;
          note: any;
          basePath: string;
          body: string;
        }) => {
          const attachmentUrls = new Map<string, string>();
          const upload = async (archivePath: string, filename = archivePath.split("/").at(-1)!) => {
            if (attachmentUrls.has(archivePath)) return attachmentUrls.get(archivePath)!;
            const bytes = files[archivePath];
            const resolvedFilename = filename.trim() || archivePath.split("/").at(-1)?.trim();
            // Some Trilium exports contain an empty attachment metadata record.
            // It has no usable filename and must not be sent to the API.
            if (!bytes || !resolvedFilename) return "";
            const result = await client.uploadAttachmentByHash(
              await sha256(bytes),
              note.id,
              resolvedFilename,
              new Blob([bytes]),
            );
            summary.attachments += 1;
            attachmentUrls.set(archivePath, result.url);
            return result.url;
          };
          for (const attachment of source.attachments ?? []) {
            const dataFileName =
              typeof attachment.dataFileName === "string" ? attachment.dataFileName : "";
            const archivePath = archiveAssetPath(files, basePath, dataFileName);
            if (archivePath) await upload(archivePath, dataFileName);
          }
          let markdown = fencedBody;
          if (markdown) {
            markdown = replaceImportedNoteLinks(markdown, files, basePath, importedNotes);
            const attachmentRefs = [...markdown.matchAll(attachmentReferencePattern())];
            const replacementUrls = new Map<string, string>();
            for (const match of attachmentRefs) {
              const reference = match[1] ?? match[2] ?? match[3];
              if (/^(https?:|data:|\/)/i.test(reference)) continue;
              const archivePath = archiveAssetPath(files, basePath, reference);
              const url = archivePath ? await upload(archivePath) : "";
              if (url) replacementUrls.set(reference, url);
            }
            // Replace only the captured value inside each complete Markdown or
            // HTML node. A global filename replacement corrupts overlapping
            // names such as `image.jpg` and `1_image.jpg`.
            markdown = markdown.replace(
              attachmentReferencePattern(),
              (matched, markdownReference, imageReference, linkReference) => {
                const reference = markdownReference ?? imageReference ?? linkReference;
                const url = replacementUrls.get(reference);
                return url ? matched.replace(reference, url) : matched;
              },
            );
          }
          const parse = legacyYgdria ? legacyArchiveMarkdownToTiptap : markdownToTiptap;
          if (markdown.trim())
            await client.updateNote(note.id, {
              content: remapArchiveReferences(parse(markdown).document, remappedNoteIds),
              expectedVersion: note.version,
            });
        };
        for (const root of meta.files ?? [])
          await attempt(`${root.title || root.dataFileName || "node"}`, () =>
            importNode(root, importTargetPlacementId, ""),
          );
        for (const pending of pendingContent)
          await attempt(`${pending.note.title ?? pending.note.id}`, () => importContent(pending));
        return;
      }
      const directories = [
        ...new Set(
          Object.keys(files).flatMap((path) =>
            path
              .split("/")
              .slice(0, -1)
              .map((_part, index, all) => all.slice(0, index + 1).join("/")),
          ),
        ),
      ].filter(Boolean);
      const folderParents = new Map<string, string | undefined>([["", importTargetPlacementId]]);
      for (const directory of directories) {
        await attempt(directory, async () => {
          const parentPath = directory.includes("/")
            ? directory.slice(0, directory.lastIndexOf("/"))
            : "";
          const parent = folderParents.get(parentPath);
          const folder = await createImportedNote({
            title: directory.split("/").at(-1)!,
            parentPlacementId: parent,
          });
          const placement = await placementOf(folder.id, parent);
          if (placement) folderParents.set(directory, placement);
        });
      }
      for (const [path, data] of Object.entries(files).filter(([path]) =>
        /\.(md|markdown)$/i.test(path),
      )) {
        await attempt(path, async () => {
          const directory = path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "";
          const parsed = parseFrontMatter(decoder.decode(data));
          const note = await createImportedNote({
            title:
              parsed.data.title ||
              path
                .split("/")
                .at(-1)!
                .replace(/\.(md|markdown)$/i, ""),
            parentPlacementId: folderParents.get(directory),
            ...(parsed.data.tags.length ? { tags: parsed.data.tags } : {}),
          });
          let markdown = parsed.body;
          const imagePattern = /!\[([^\]]*)\]\(([^\s)]+)(?:\s+[^)]*)?\)/g;
          for (const match of [...markdown.matchAll(imagePattern)]) {
            const imagePath = match[2].replace(/^\.\//, "");
            const source = files[`${directory ? `${directory}/` : ""}${imagePath}`];
            if (!source) continue;
            const upload = await client.uploadAttachmentByHash(
              await sha256(source),
              note.id,
              imagePath.split("/").at(-1)!,
              new Blob([source]),
            );
            summary.attachments += 1;
            markdown = markdown.replace(match[0], `![${match[1]}](${upload.url})`);
          }
          if (markdown.trim())
            await client.updateNote(note.id, {
              content: markdownToTiptap(markdown).document,
              expectedVersion: note.version,
            });
        });
      }
    } else if (filename.endsWith(".json")) {
      const parsed = JSON.parse(await file.text()) as {
        notes?: Array<{ title: string; content?: any }>;
        entries?: Array<{
          sourcePlacementId: string;
          parentSourceId: string | null;
          title: string;
          content?: any;
        }>;
      };
      if ("format" in parsed && parsed.format === "ygdria") {
        return importNoteArchive(client, parsed, undefined, importTargetPlacementId, summary);
      }
      const importedParents = new Map<string, string | undefined>();
      for (const item of parsed.entries ?? []) {
        await attempt(item.title || item.sourcePlacementId, async () => {
          const parent = item.parentSourceId
            ? importedParents.get(item.parentSourceId)
            : importTargetPlacementId;
          const note = await createImportedNote({
            title: item.title || text("untitledNote"),
            content: item.content,
            parentPlacementId: parent,
          });
          const placement = await placementOf(note.id, parent);
          if (placement) importedParents.set(item.sourcePlacementId, placement);
        });
      }
      for (const item of parsed.notes ?? []) {
        await attempt(item.title || "note", () =>
          createImportedNote({
            title: item.title || text("untitledNote"),
            content: item.content,
            parentPlacementId: importTargetPlacementId,
          }).then(() => undefined),
        );
      }
    } else {
      const parsed = parseFrontMatter(await file.text());
      const note = await createImportedNote({
        title: parsed.data.title || file.name.replace(/\.[^.]+$/, "") || text("untitledNote"),
        parentPlacementId: importTargetPlacementId,
        ...(parsed.data.tags.length ? { tags: parsed.data.tags } : {}),
      });
      if (parsed.body.trim())
        await client.updateNote(note.id, {
          content: markdownToTiptap(parsed.body).document,
          expectedVersion: note.version,
        });
    }
  };

  const importFiles = async (files: File[], parentPlacementId?: string) => {
    const summary: ImportSummary = {
      notes: 0,
      attachments: 0,
      failed: 0,
      errors: [],
      estimatedBytes: files.reduce((total, file) => total + file.size, 0),
    };
    for (const file of files)
      await attemptImport(summary, file.name, () => importFile(file, parentPlacementId, summary));
    return summary;
  };
  return { exportPlacements, importFiles };
}
