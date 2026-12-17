import { readFile, stat } from "node:fs/promises";
import { basename } from "node:path";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { EtapiClient } from "../client/etapi-client.js";
import { failure, success } from "./shared.js";

const MAX_IMAGE_BYTES = 20 * 1024 * 1024;
const FILENAME_PATTERN = /^[^/\\\x00-\x1f]+$/;

export function registerUploadImage(server: McpServer, client: EtapiClient): void {
  server.registerTool(
    "upload_image",
    {
      title: "Upload an image attachment to a Ygdria note",
      description:
        "Upload an image (maximum 20 MiB) to a note via ETAPI and return attachment metadata and a Markdown image snippet. Prefer filePath so image bytes stay out of model context.",
      inputSchema: {
        noteId: z.string().min(1),
        filePath: z.string().min(1).optional(),
        dataBase64: z.string().min(4).optional(),
        filename: z.string().min(1).max(255).regex(FILENAME_PATTERN).optional(),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ noteId, filePath, dataBase64, filename }) => {
      try {
        if ((!filePath && !dataBase64) || (filePath && dataBase64)) {
          throw new Error("Provide either filePath or dataBase64.");
        }
        let resolvedFilename = filename;
        let resolvedBase64 = dataBase64;
        if (filePath) {
          const info = await stat(filePath);
          if (!info.isFile()) {
            throw new Error("filePath must point to a regular file.");
          }
          if (info.size === 0 || info.size > MAX_IMAGE_BYTES) {
            throw new Error("Image file size must be between 1 byte and 20 MiB.");
          }
          resolvedFilename ??= basename(filePath);
          if (!FILENAME_PATTERN.test(resolvedFilename) || resolvedFilename.length > 255) {
            throw new Error("Derived filename is invalid.");
          }
          resolvedBase64 = (await readFile(filePath)).toString("base64");
        } else if (!resolvedFilename) {
          throw new Error("filename is required when uploading dataBase64.");
        }
        return success(
          await client.uploadImage(noteId, {
            filename: resolvedFilename,
            dataBase64: resolvedBase64!,
          }),
        );
      } catch (error) {
        return failure(error);
      }
    },
  );
}
