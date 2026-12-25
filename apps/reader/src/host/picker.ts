import type { OpenDialogOptions, OpenDialogReturnValue } from "electron";
import { access, constants, readFile, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import type { Library } from "./files";

async function lastDirectory(file: string) {
  try {
    const directory = await readFile(file, "utf8");
    if (!path.isAbsolute(directory) || !(await stat(directory)).isDirectory()) return;
    await access(directory, constants.R_OK | constants.X_OK);
    return directory;
  } catch {
    return undefined;
  }
}

export function createPicker(
  profile: string,
  library: Library,
  showDialog: (options: OpenDialogOptions) => Promise<OpenDialogReturnValue>,
) {
  const file = path.join(profile, "last-open-directory.txt");
  return async (folder: boolean) => {
    const selection = await showDialog({
      defaultPath: await lastDirectory(file),
      properties: folder ? ["openDirectory"] : ["openFile"],
    });
    if (selection.canceled || !selection.filePaths[0]) return null;
    const location = await library.grant(selection.filePaths[0]);
    // 目录偏好写入失败时仍返回已授权的位置。
    await writeFile(file, location.root).catch(() => undefined);
    return location;
  };
}
