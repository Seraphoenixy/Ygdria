import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, rm, symlink, truncate, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { Library } from "./files";

describe("Reader file access", () => {
  let base: string, root: string, library: Library;
  beforeEach(async () => {
    library = new Library();
    base = await mkdtemp(path.join(tmpdir(), "ygdria-reader-"));
    root = path.join(base, "root");
    await mkdir(path.join(root, "docs"), { recursive: true });
    await mkdir(path.join(root, "node_modules"));
    await writeFile(path.join(root, "guide.md"), "guide");
    await writeFile(path.join(root, "README.md"), "\uFEFF# Home");
    await writeFile(path.join(root, "docs", "Release notes.MARKDOWN"), "notes");
    await writeFile(path.join(root, "image.png"), "png");
    await writeFile(path.join(base, "outside.md"), "outside");
  });
  afterEach(async () => {
    await rm(base, { recursive: true, force: true });
  });

  // REQ-079、REQ-143
  it("opens Markdown README first and skips excluded directories and binary assets", async () => {
    await writeFile(path.join(root, "app.ts"), "export {}");
    const home = await library.grant(root);
    expect(home.file).toBe("README.md");
    expect(await library.read(home)).toBe("# Home");
    expect((await library.list({ root, file: "" })).map((e) => e.name)).toEqual([
      "docs",
      "app.ts",
      "guide.md",
      "README.md",
    ]);
    const doc = await library.follow(home, "docs/Release%20notes.MARKDOWN#anchor");
    expect(await library.read(doc)).toBe("notes");
    expect(await library.follow(doc, "../")).toEqual(home);
    expect(await library.image(doc, "../image.png?rev=1")).toBe("data:image/png;base64,cG5n");
  });

  // REQ-079、REQ-212
  it("reads UTF-8 code through direct opens, tree paths and relative links", async () => {
    const file = path.join(root, "docs", "demo file.TSX");
    const code = "\tconst name = '示例';\r\n\r\n";
    await writeFile(file, "\uFEFF" + code);
    const direct = await library.grant(file);
    expect(await library.read(direct)).toBe(code);
    const home = await library.grant(root);
    const target = await library.follow(home, "docs/demo%20file.TSX");
    expect(target.file).toBe("docs/demo file.TSX");
    expect(await library.read(target)).toBe(code);
    await writeFile(file, "changed");
    expect(await library.read({ root: home.root, file: target.file })).toBe("changed");
    await writeFile(path.join(base, "outside.ts"), "outside");
    await expect(library.follow(home, "../outside.ts")).rejects.toThrow();
  });

  // REQ-079
  it("keeps Markdown index priority and opens source-only directories", async () => {
    const dir = path.join(root, "src");
    await mkdir(dir);
    await writeFile(path.join(dir, "Dockerfile"), "FROM scratch");
    await writeFile(path.join(dir, ".env"), "KEY=value");
    await writeFile(path.join(dir, "README.txt"), "plain");
    expect((await library.grant(dir)).file).toBe("Dockerfile");
    const home = await library.grant(root);
    await expect(library.follow(home, "src/")).rejects.toThrow("No directory index");
    await writeFile(path.join(dir, "z.md"), "markdown");
    expect((await library.grant(dir)).file).toBe("z.md");
    await writeFile(path.join(dir, "README.markdown"), "index");
    expect((await library.follow(home, "src/")).file).toBe("src/README.markdown");
  });

  // REQ-079、REQ-143
  it("validates size and UTF-8 on each read even for text extensions", async () => {
    const file = path.join(root, "data.txt");
    await writeFile(file, "");
    const location = await library.grant(file);
    expect(await library.read(location)).toBe("");
    for (const bytes of [Buffer.from("abc\0def"), Buffer.from([0xc3, 0x28])]) {
      await writeFile(file, bytes);
      await expect(library.read(location)).rejects.toThrow("Expected UTF-8 text");
    }
    await truncate(file, 16 * 1024 * 1024 + 1);
    await expect(library.read(location)).rejects.toThrow("File too large");
  });

  // REQ-079、REQ-143
  it("requires a grant and rejects links outside the selected directory", async () => {
    await expect(library.read({ root, file: "guide.md" })).rejects.toThrow();
    const doc = await library.grant(path.join(root, "docs", "Release notes.MARKDOWN"));
    for (const link of [
      "../guide.md",
      "%2e%2e%2fguide.md",
      "file:///guide.md",
      "//server/share/guide.md",
      "C:/guide.md",
      "https://example.org/guide.md",
    ]) {
      await expect(library.follow(doc, link)).rejects.toThrow();
    }
    await expect(library.image(doc, "../image.png")).rejects.toThrow();
    await expect(library.grant(path.join(root, "image.png"))).rejects.toThrow();
    const home = await library.grant(root);
    await expect(library.image(home, "guide.md")).rejects.toThrow();
    await expect(library.read({ root, file: "image.png" })).rejects.toThrow();
    await expect(library.list({ root, file: ".." })).rejects.toThrow();
  });

  // REQ-080、REQ-143
  it("rechecks canonical paths when following a directory junction", async () => {
    const home = await library.grant(root);
    await symlink(base, path.join(root, "link"), "junction");
    await expect(library.follow(home, "link/outside.md")).rejects.toThrow();
  });
});
