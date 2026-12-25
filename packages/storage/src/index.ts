import type { AttachmentStorageAdapter } from "@ygdria/application/ports";
import { createHash, randomUUID } from "node:crypto";
import { createReadStream, existsSync } from "node:fs";
import { copyFile, mkdir, readFile, readdir, rename, rm, stat, unlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { mediaType } from "./content-type.js";

export function createAttachmentStorage(
  inMemoryDatabase: boolean,
  databaseUrl: string | undefined,
): { adapter: AttachmentStorageAdapter; root: string } {
  const attachmentRoot = inMemoryDatabase
    ? join(tmpdir(), `ygdria-memory-attachments-${randomUUID()}`)
    : resolve(dirname(databaseUrl ?? "ygdria.db"), "attachments");

  const storedPath = (key: string) => {
    if (!/^attachments\/[^/\\:\0]+$/.test(key) || /^attachments\/\.{1,2}$/.test(key))
      throw new Error("Invalid attachment key");
    return join(attachmentRoot, key.slice("attachments/".length));
  };
  const adapter: AttachmentStorageAdapter = {
    openStored(key) {
      const file = storedPath(key);
      return existsSync(file) ? createReadStream(file) : undefined;
    },
    async storedMime(key) {
      const file = storedPath(key);
      return existsSync(file) ? mediaType(file) : undefined;
    },
    async copyToTemporary(key, destination) {
      try {
        await copyFile(storedPath(key), destination);
        return true;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
        throw error;
      }
    },
    async inspectTemporaryFile(tempFilePath) {
      const data = await readFile(tempFilePath);
      return {
        size: data.length,
        contentHash: `sha256:${createHash("sha256").update(data).digest("hex")}`,
        mimeType: await mediaType(tempFilePath),
      };
    },
    async moveToStorage(tempFilePath, storageKey) {
      const target = resolve(attachmentRoot, storageKey.replace(/^attachments\//, ""));
      await mkdir(dirname(target), { recursive: true });
      try {
        await rename(tempFilePath, target);
      } catch (error: unknown) {
        if ((error as NodeJS.ErrnoException).code !== "EXDEV") throw error;
        try {
          await copyFile(tempFilePath, target);
          await unlink(tempFilePath);
        } catch (copyError) {
          try {
            await rm(target, { force: true });
          } catch {
            /* best-effort cleanup */
          }
          throw copyError;
        }
      }
    },
    async deleteTemporaryFile(tempFilePath) {
      try {
        await unlink(tempFilePath);
      } catch {
        /* file may already be cleaned up */
      }
    },
    async deleteStorageFile(storageKey) {
      const target = resolve(attachmentRoot, storageKey.replace(/^attachments\//, ""));
      await rm(target, { force: true });
    },
    async storageModifiedAt(storageKey) {
      const target = resolve(attachmentRoot, storageKey.replace(/^attachments\//, ""));
      try {
        return (await stat(target)).mtimeMs;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
        throw error;
      }
    },
    async listStorageKeys() {
      const walk = async (directory: string, prefix = ""): Promise<string[]> => {
        const entries: string[] = [];
        const dir = await readdir(directory, { withFileTypes: true });
        for (const entry of dir) {
          const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
          const target = join(directory, entry.name);
          if (entry.isDirectory()) entries.push(...(await walk(target, relative)));
          else entries.push(`attachments/${relative}`);
        }
        return entries;
      };
      try {
        await mkdir(attachmentRoot, { recursive: true });
      } catch {
        /* root exists */
      }
      try {
        return await walk(attachmentRoot);
      } catch {
        return [];
      }
    },
  };

  return { adapter, root: attachmentRoot };
}

export { mediaType };
