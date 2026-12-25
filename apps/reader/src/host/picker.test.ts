import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { Library } from "./files";
import { createPicker } from "./picker";

let base: string, profile: string, project: string, document: string;
beforeEach(async () => {
  base = await realpath(await mkdtemp(path.join(tmpdir(), "reader-picker-")));
  profile = path.join(base, "profile");
  project = path.join(base, "示例 project");
  document = path.join(project, "docs", "guide.md");
  await mkdir(profile);
  await mkdir(path.dirname(document), { recursive: true });
  await writeFile(document, "# Guide");
});
afterEach(async () => {
  await rm(base, { recursive: true, force: true });
});

function dialog(...filePaths: string[]) {
  return vi.fn(async () => ({ canceled: !filePaths.length, filePaths }));
}

// REQ-079
it("shares the selected folder or file's parent across dialogs and Reader sessions", async () => {
  const folderDialog = dialog(project);
  await createPicker(profile, new Library(), folderDialog)(true);
  expect(folderDialog).toHaveBeenCalledWith({
    properties: ["openDirectory"],
    defaultPath: undefined,
  });

  const fileDialog = dialog(document);
  await createPicker(profile, new Library(), fileDialog)(false);
  expect(fileDialog).toHaveBeenCalledWith({ properties: ["openFile"], defaultPath: project });

  const library = new Library();
  const cancel = dialog();
  expect(await createPicker(profile, library, cancel)(true)).toBeNull();
  const root = path.dirname(document);
  expect(cancel).toHaveBeenCalledWith({ properties: ["openDirectory"], defaultPath: root });
  await expect(library.list({ root, file: "" })).rejects.toThrow("Invalid path");
});

// REQ-079
it("retains the last directory after cancellation or a rejected selection", async () => {
  const library = new Library();
  await createPicker(profile, library, dialog(project))(true);
  await createPicker(profile, library, dialog())(false);
  await expect(
    createPicker(profile, library, dialog(path.join(base, "missing")))(false),
  ).rejects.toThrow();
  const next = dialog();
  await createPicker(profile, library, next)(true);
  expect(next).toHaveBeenCalledWith(expect.objectContaining({ defaultPath: project }));
});

// REQ-079
it("falls back to the system default when the directory disappears or becomes a file", async () => {
  const library = new Library();
  await createPicker(profile, library, dialog(project))(true);
  await rm(project, { recursive: true });
  const next = dialog();
  const pick = createPicker(profile, library, next);
  await pick(false);
  await writeFile(project, "file");
  await pick(true);
  expect(next).toHaveBeenNthCalledWith(1, { properties: ["openFile"], defaultPath: undefined });
  expect(next).toHaveBeenNthCalledWith(2, {
    properties: ["openDirectory"],
    defaultPath: undefined,
  });
});

// REQ-079
it("opens a file even when the preference cannot be written", async () => {
  const location = await createPicker(document, new Library(), dialog(document))(false);
  expect(location).toEqual({ root: path.dirname(document), file: "guide.md" });
});
