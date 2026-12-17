import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { EtapiClient } from "../client/etapi-client.js";
import { runBatch, success } from "./shared.js";

export function registerDeleteNote(server: McpServer, client: EtapiClient): void {
  server.registerTool(
    "delete_notes",
    {
      title: "Move Ygdria notes to trash",
      description:
        "Move 1 to 50 notes to the recoverable trash sequentially using each note's current expectedVersion. Removes every placement (clone) of each note. Refuses system or protected notes and notes with children at any placement. Returns per-item undoId values; restore through Ygdria. Does not permanently delete. Stops on authentication or permission errors.",
      inputSchema: {
        items: z
          .array(
            z.object({
              noteId: z.string().min(1),
              expectedVersion: z.number().int().positive(),
            }),
          )
          .min(1)
          .max(50),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ items }) =>
      success(
        await runBatch(
          items,
          ({ noteId, expectedVersion }) => client.deleteNote(noteId, expectedVersion),
          ({ noteId }) => ({ noteId }),
        ),
      ),
  );
}
