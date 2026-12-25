import assert from "node:assert/strict";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer } from "./index.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { EtapiClient } from "./client/etapi-client.js";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { registerDeleteNote } from "./tools/delete-note.js";
import { registerUploadImage } from "./tools/upload-image.js";

async function inspectServer(): Promise<{
  tools: string[];
  resourceTemplates: string[];
}> {
  const server = createServer({
    baseUrl: "http://127.0.0.1:4318",
  });
  const client = new Client({ name: "ygdria-test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();

  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    const [tools, templates] = await Promise.all([
      client.listTools(),
      client.listResourceTemplates(),
    ]);
    return {
      tools: tools.tools.map((tool) => tool.name).sort(),
      resourceTemplates: templates.resourceTemplates.map((template) => template.uriTemplate),
    };
  } finally {
    await client.close();
    await server.close();
  }
}

// REQ-042、REQ-094
test("all tools are available under the Ygdria access switch", async () => {
  const result = await inspectServer();
  assert.deepEqual(result.resourceTemplates, ["ygdria://note/{noteId}"]);
  assert.deepEqual(result.tools, [
    "append_content",
    "create_notes",
    "delete_notes",
    "edit_content",
    "get_notes",
    "get_section",
    "get_tree_overview",
    "list_tags",
    "move_placements",
    "replace_section",
    "resolve_tree_nodes",
    "search_notes",
    "update_note",
    "update_tags",
    "upload_image",
  ]);
});

// REQ-076
test("delete_notes validates versions and reports per-item success and structural conflicts through MCP", async () => {
  let calls = 0;
  const server = new McpServer({ name: "delete-test", version: "1.0.0" });
  registerDeleteNote(
    server,
    new EtapiClient({
      baseUrl: "http://127.0.0.1:4318",
      fetchImpl: (async () => {
        calls++;
        return calls === 1
          ? Response.json({ id: "note-1", deleted: true, undoId: "undo-1" })
          : Response.json({ error: { message: "Note has child placements" } }, { status: 409 });
      }) as typeof fetch,
    }),
  );
  const client = new Client({ name: "test", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
  try {
    const tool = (await client.listTools()).tools[0];
    assert.ok(tool);
    assert.equal(tool.annotations?.destructiveHint, true);
    assert.ok(tool.inputSchema.required?.includes("items"));
    for (const args of [
      { items: [{ noteId: "note-1" }] },
      { items: [{ noteId: "note-1", expectedVersion: 0 }] },
    ]) {
      const invalid = await client.callTool({ name: "delete_notes", arguments: args });
      assert.equal(invalid.isError, true);
    }
    assert.equal(calls, 0);
    const batch = await client.callTool({
      name: "delete_notes",
      arguments: {
        items: [
          { noteId: "note-1", expectedVersion: 1 },
          { noteId: "note-2", expectedVersion: 1 },
        ],
      },
    });
    const structured = batch.structuredContent as {
      items: Array<{ noteId: string; ok: boolean; result?: unknown; error?: { status: number; details: { error: { message: string } } } }>;
      processed: number;
    };
    assert.equal(structured.processed, 2);
    assert.deepEqual(structured.items[0], {
      noteId: "note-1",
      ok: true,
      result: { id: "note-1", deleted: true, undoId: "undo-1" },
    });
    assert.equal(structured.items[1]!.ok, false);
    assert.equal(structured.items[1]!.error!.status, 409);
    assert.equal(structured.items[1]!.error!.details.error.message, "Note has child placements");
    assert.equal(calls, 2);
  } finally {
    await client.close();
    await server.close();
  }
});

// REQ-075
test("upload_image reads filePath and uploads base64 to ETAPI", async () => {
  const dir = mkdtempSync(join(tmpdir(), "ygdria-mcp-img-"));
  const filePath = join(dir, "diagram.png");
  writeFileSync(filePath, Buffer.from("png-bytes"));
  const server = new McpServer({ name: "upload-test", version: "1.0.0" });
  registerUploadImage(
    server,
    new EtapiClient({
      baseUrl: "http://127.0.0.1:4318",
      fetchImpl: (async (url, init) => {
        assert.equal(url, "http://127.0.0.1:4318/etapi/notes/note-1/images");
        const body = JSON.parse(String(init?.body));
        assert.equal(body.filename, "diagram.png");
        assert.equal(body.dataBase64, Buffer.from("png-bytes").toString("base64"));
        return Response.json({
          id: "att-1",
          filename: "diagram.png",
          url: "/api/v1/attachments/att-1",
          markdown: "![diagram.png](/api/v1/attachments/att-1)",
        });
      }) as typeof fetch,
    }),
  );
  const client = new Client({ name: "test", version: "1.0.0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await server.connect(b);
  await client.connect(a);
  try {
    const res = await client.callTool({
      name: "upload_image",
      arguments: { noteId: "note-1", filePath },
    });
    assert.deepEqual(res.structuredContent, {
      id: "att-1",
      filename: "diagram.png",
      url: "/api/v1/attachments/att-1",
      markdown: "![diagram.png](/api/v1/attachments/att-1)",
    });
  } finally {
    await client.close();
    await server.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

// REQ-089
test("五个批量工具接受一至五十项，越界时不执行任何请求", async () => {
  const { registerCreateNote } = await import("./tools/create-note.js");
  const { registerConvenienceTools } = await import("./tools/convenience.js");
  let calls = 0;
  const api = new EtapiClient({
    baseUrl: "http://127.0.0.1:4318",
    fetchImpl: async () => {
      calls++;
      return Response.json({ id: "n", version: 1, title: "Title", content: "Body" });
    },
  });
  const server = new McpServer({ name: "batch-test", version: "1" });
  registerCreateNote(server, api);
  registerConvenienceTools(server, api);
  registerDeleteNote(server, api);
  const client = new Client({ name: "test", version: "1" });
  const [input, output] = InMemoryTransport.createLinkedPair();
  await server.connect(output);
  await client.connect(input);
  try {
    for (const [name, key, item] of [
      ["get_notes", "noteIds", "note"],
      ["create_notes", "items", { title: "Title" }],
      ["update_tags", "items", { noteId: "n", addTags: ["tag"], expectedVersion: 1 }],
      ["move_placements", "moves", { placementId: "p", parentPlacementId: "root" }],
      ["delete_notes", "items", { noteId: "n", expectedVersion: 1 }],
    ] as const) {
      for (const count of [0, 1, 50, 51]) {
        calls = 0;
        const result = await client.callTool({ name, arguments: { [key]: Array(count).fill(item) } });
        const accepted = count === 1 || count === 50;
        assert.equal(!!result.isError, !accepted, name + " " + count);
        assert.equal(calls, accepted ? count : 0, name + " " + count);
      }
    }
  } finally {
    await client.close();
    await server.close();
  }
});
