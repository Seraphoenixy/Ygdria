import assert from "node:assert/strict";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "../index.js";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { EtapiClient } from "../client/etapi-client.js";
import { registerTreeNavigation } from "./get-tree.js";

// REQ-073
test("tree navigation exposes only placement-ID based tools", async () => {
  const server = createServer({ baseUrl: "http://127.0.0.1:4318" });
  const client = new Client({ name: "test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    const names = (await client.listTools()).tools.map((tool) => tool.name);
    for (const name of ["get_tree", "list_tree_roots", "get_tree_node", "list_tree_children", "get_tree_subtree"]) {
      assert.ok(!names.includes(name));
    }
    for (const name of ["get_tree_overview", "resolve_tree_nodes"]) {
      assert.ok(names.includes(name));
    }
  } finally {
    await client.close();
    await server.close();
  }
});

// REQ-073
test("resolve_tree_nodes resolves a multi-segment path in one tool call", async () => {
  const server = new McpServer({ name: "tree-test", version: "1.0.0" });
  registerTreeNavigation(
    server,
    new EtapiClient({
      baseUrl: "http://127.0.0.1:4318",
      fetchImpl: (async (url) => {
        const parsed = new URL(String(url));
        const query = parsed.searchParams.get("query");
        const parent = parsed.searchParams.get("parentPlacementId");
        if (query === "Work" && !parent) {
          return Response.json({
            items: [
              { placementId: "p-work", title: "Work" },
              { placementId: "p-worklog", title: "Worklog" },
            ],
          });
        }
        if (query === "2026" && parent === "p-work") {
          return Response.json({ items: [{ placementId: "p-2026", title: "2026" }] });
        }
        if (query === "Report" && parent === "p-2026") {
          return Response.json({ items: [{ placementId: "p-report", title: "Report" }] });
        }
        return Response.json({ items: [] });
      }) as typeof fetch,
    }),
  );
  const client = new Client({ name: "test", version: "1.0.0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b);
  await client.connect(a);
  try {
    const res = await client.callTool({
      name: "resolve_tree_nodes",
      arguments: { path: ["Work", "2026", "Report"] },
    });
    assert.deepEqual(res.structuredContent, {
      items: [{ placementId: "p-report", title: "Report" }],
    });
  } finally {
    await client.close();
    await server.close();
  }
});
