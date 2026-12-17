import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { EtapiClient } from "../client/etapi-client.js";
import { compactMutationResult, runBatch, success } from "./shared.js";

export function registerCreateNote(server: McpServer, client: EtapiClient): void {
  server.registerTool(
    "create_notes",
    {
      title: "Create Ygdria notes",
      description:
        "Create 1 to 50 notes sequentially within the user-authorized task, returning per-item receipts. Use a unique idempotencyKey per note; on an uncertain network result retry only with the same key and identical parameters within 30 days. Stops on authentication or permission errors.",
      inputSchema: {
        items: z
          .array(
            z.object({
              title: z.string().trim().min(1).max(500),
              parentPlacementId: z.string().min(1).optional(),
              type: z.enum(["text", "code"]).optional().default("text"),
              content: z.string().max(10_000_000).default(""),
              idempotencyKey: z.string().min(1).max(200).optional(),
              tags: z.array(z.string().trim().min(1).max(64)).max(20).optional(),
            }),
          )
          .min(1)
          .max(50),
      },
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    async ({ items }) =>
      success(
        await runBatch(
          items,
          async (item) => compactMutationResult(await client.createNote(item)),
          ({ title }) => ({ title }),
        ),
      ),
  );
}
