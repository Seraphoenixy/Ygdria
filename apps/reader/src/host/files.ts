import path from "node:path";
import { isUtf8 } from "node:buffer";
import { open, readdir, realpath, stat } from "node:fs/promises";
import type { Entry, Location } from "../api";
import { isMarkdown } from "../format";

const excluded = new Set(["node_modules", "dist", "out", "coverage", "target"]);
const images = new Map(
  Object.entries({
    ".png": "png",
    ".jpg": "jpeg",
    ".jpeg": "jpeg",
    ".webp": "webp",
    ".gif": "gif",
    ".avif": "avif",
    ".svg": "svg+xml",
    ".bmp": "bmp",
  }),
);

// 目录枚举只检查名称。读取时再校验整个文件的编码与控制字符。
const binary =
  /\.(?:7z|avi|bin|class|db|dll|docx?|exe|flac|gz|ico|jar|mkv|mov|mp[34]|o|ogg|pdf|pptx?|rar|sqlite3?|tar|ttf|wasm|wav|webm|woff2?|xlsx?|xz|zip)$/i;
function documentCandidate(file: string) {
  const extension = path.extname(file).toLowerCase();
  return !binary.test(file) && (!images.has(extension) || extension === ".svg");
}

function markdownReadme(entry: Entry) {
  return !entry.directory && /^readme\./i.test(entry.name) && isMarkdown(entry.name);
}

function within(root: string, file: string) {
  const relative = path.relative(root, file);
  if (relative === ".." || relative.startsWith(".." + path.sep) || path.isAbsolute(relative))
    throw new Error("Outside reader root");
}

async function load(file: string, maxBytes: number) {
  const handle = await open(file, "r");
  try {
    const info = await handle.stat();
    if (!info.isFile()) throw new Error("Unsupported file");
    if (info.size > maxBytes) throw new Error("File too large");
    return await handle.readFile();
  } finally {
    await handle.close();
  }
}

export class Library {
  private roots = new Set<string>();

  // 仅文件选择器、启动参数和系统拖放可新增目录授权。
  async grant(input: string): Promise<Location> {
    if (!input || !path.isAbsolute(input)) throw new Error("Expected a local path");
    const absolute = await realpath(input);
    const info = await stat(absolute);
    if (info.isDirectory()) {
      this.roots.add(absolute);
      const entries = await this.list({ root: absolute, file: "" });
      const first =
        entries.find(markdownReadme) ??
        entries.find((e) => !e.directory && isMarkdown(e.name)) ??
        entries.find((e) => !e.directory && !e.name.startsWith("."));
      return { root: absolute, file: first?.name ?? "" };
    }
    if (!info.isFile() || !documentCandidate(absolute)) throw new Error("Expected UTF-8 text");
    const root = path.dirname(absolute);
    this.roots.add(root);
    return { root, file: path.basename(absolute) };
  }

  private async resolve({ root, file }: Location) {
    if (!this.roots.has(root) || path.isAbsolute(file) || /[:\0]/.test(file))
      throw new Error("Invalid path");
    const full = path.resolve(root, file);
    within(root, full);
    const canonical = await realpath(full);
    within(root, canonical);
    return canonical;
  }

  async list(location: Location): Promise<Entry[]> {
    const entries = await readdir(await this.resolve(location), { withFileTypes: true });
    return entries
      .filter((e) =>
        e.isDirectory()
          ? !e.name.startsWith(".") && !excluded.has(e.name)
          : e.isFile() && documentCandidate(e.name),
      )
      .map((e) => ({ name: e.name, directory: e.isDirectory() }))
      .sort(
        (a, b) =>
          Number(b.directory) - Number(a.directory) ||
          a.name.localeCompare(b.name, undefined, { numeric: true }),
      );
  }

  async document(location: Location) {
    const full = await this.resolve(location);
    if (!documentCandidate(full) || !(await stat(full)).isFile())
      throw new Error("Expected UTF-8 text");
    return full;
  }

  async read(location: Location) {
    const bytes = await load(await this.document(location), 16 * 1024 * 1024);
    if (!isUtf8(bytes)) throw new Error("Expected UTF-8 text");
    const text = bytes.toString("utf8").replace(/^\uFEFF/, "");
    if (/[\x00-\x08\x0e-\x1a\x1c-\x1f]/.test(text)) throw new Error("Expected UTF-8 text");
    return text;
  }

  private async relative(location: Location, link: string) {
    const decoded = decodeURIComponent(link.split(/[?#]/, 1)[0]);
    if (!decoded || /^[/\\]|[:\0]/.test(decoded)) throw new Error("Expected a relative link");
    const file = path.join(path.dirname(location.file), decoded);
    return this.resolve({ root: location.root, file });
  }

  async follow(location: Location, link: string) {
    const full = await this.relative(location, link);
    const file = path.relative(location.root, full).split(path.sep).join("/");
    const next = { root: location.root, file };
    if ((await stat(full)).isDirectory()) {
      const readme = (await this.list(next)).find(markdownReadme);
      next.file = [file, readme?.name].filter(Boolean).join("/");
      if (!readme) throw new Error("No directory index");
    }
    await this.document(next);
    return next;
  }

  async image(location: Location, link: string) {
    const full = await this.relative(location, link);
    const type = images.get(path.extname(full).toLowerCase());
    if (!type) throw new Error("Unsupported image");
    const bytes = await load(full, 24 * 1024 * 1024);
    return "data:image/" + type + ";base64," + bytes.toString("base64");
  }
}
