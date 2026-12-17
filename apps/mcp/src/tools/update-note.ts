import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { EtapiError, type EtapiClient } from "../client/etapi-client.js";
import { compactMutationResult, failure, success, versionConflict } from "./shared.js";

export function registerUpdateNote(server: McpServer, client: EtapiClient): void {
  server.registerTool(
    "update_note",
    {
      title: "Update a Ygdria note",
      description:
        "Update title, body, or tags using the current version from a read, resource, or prior write response. On conflict, this tool reads and returns the latest note; reconsider the edit and never retry the stale version.",
      inputSchema: {
        noteId: z.string().min(1),
        expectedVersion: z.number().int().positive(),
        codeLanguage: z.string().trim().min(1).max(64).optional(),
        title: z.string().trim().min(1).max(500).optional(),
        content: z.string().max(10_000_000).optional(),
        tags: z.array(z.string().trim().min(1).max(64)).max(20).optional(),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ noteId, ...update }) => {
      try {
        if (
          update.title === undefined &&
          update.content === undefined &&
          update.tags === undefined &&
          update.codeLanguage === undefined
        ) {
          throw new Error(
            "Provide at least one editable field: title, content, tags, or codeLanguage.",
          );
        }
        return success(compactMutationResult(await client.updateNote(noteId, update)));
      } catch (error) {
        if (error instanceof EtapiError && error.status === 409) {
          return versionConflict(client, noteId);
        }
        return failure(error);
      }
    },
  );
}
