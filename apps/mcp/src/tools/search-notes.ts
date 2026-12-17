import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { EtapiClient } from "../client/etapi-client.js";
import { failure, success } from "./shared.js";

export function registerSearchNotes(server: McpServer, client: EtapiClient): void {
  server.registerTool(
    "search_notes",
    {
      title: "Search Ygdria notes",
      description:
        "Search Ygdria notes by keyword, exact tag, or both. Optionally limit results to a placement and all its descendants. Results include noteId and matchedPlacementIds; snippets are plain text.",
      inputSchema: {
        query: z.string().trim().min(1).max(500).optional().describe("Text to search for"),
        tag: z
          .string()
          .trim()
          .min(1)
          .max(64)
          .optional()
          .describe("Exact tag filter (can be used with or without query)"),
        includeArchived: z.boolean().optional().default(false),
        placementId: z
          .string()
          .min(1)
          .optional()
          .describe("Optional placement root; includes this tree node and all descendants"),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ query, includeArchived, placementId, tag }) => {
      try {
        if (!query && !tag) {
          throw new Error("Provide query, tag, or both.");
        }
        return success(
          query
            ? await client.searchNotes(query, includeArchived, placementId, tag)
            : await client.searchByTag(tag!, includeArchived, placementId),
        );
      } catch (error) {
        return failure(error);
      }
    },
  );
}
