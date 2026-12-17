import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { EtapiClient } from "../client/etapi-client.js";
import { failure, success } from "./shared.js";

type ResolvedNode = {
  placementId: string;
  title: string;
  [key: string]: unknown;
};

async function resolveByPath(
  client: Pick<EtapiClient, "resolveTreeNodes">,
  path: string[],
  parentPlacementId: string | undefined,
  includeArchived: boolean,
  limit: number,
): Promise<{ items: ResolvedNode[] }> {
  let parentIds: Array<string | undefined> = [parentPlacementId];
  let current: ResolvedNode[] = [];
  for (const segment of path) {
    const next: ResolvedNode[] = [];
    for (const parentId of parentIds.slice(0, 10)) {
      const response = (await client.resolveTreeNodes({
        query: segment,
        parentPlacementId: parentId,
        includeArchived,
        limit: 100,
      })) as { items?: ResolvedNode[] };
      const matches = (response.items ?? []).filter((item) => item.title === segment);
      next.push(...matches);
    }
    current = next;
    if (current.length === 0) break;
    parentIds = current.map((item) => item.placementId);
  }
  return { items: current.slice(0, limit) };
}

export function registerTreeNavigation(server: McpServer, client: EtapiClient): void {
  server.registerTool(
    "resolve_tree_nodes",
    {
      title: "Resolve Ygdria tree nodes by name or path",
      description:
        "Find candidate placement nodes by a title fragment (query) or an exact multi-segment title path (path), then navigate with their placementId values.",
      inputSchema: {
        query: z.string().trim().min(1).max(500).optional(),
        path: z.array(z.string().trim().min(1).max(500)).min(1).max(20).optional(),
        parentPlacementId: z.string().min(1).optional(),
        includeArchived: z.boolean().optional().default(false),
        limit: z.number().int().min(1).max(100).default(20),
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    async ({ query, path, parentPlacementId, includeArchived, limit }) => {
      try {
        if ((!query && !path) || (query && path)) {
          throw new Error("Provide either query or path.");
        }
        if (path) {
          return success(
            await resolveByPath(client, path, parentPlacementId, includeArchived, limit),
          );
        }
        return success(
          await client.resolveTreeNodes({
            query: query!,
            parentPlacementId,
            includeArchived,
            limit,
          }),
        );
      } catch (error) {
        return failure(error);
      }
    },
  );
}
