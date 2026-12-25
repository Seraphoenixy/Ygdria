import { Fragment, Schema, Slice } from "@tiptap/pm/model";
import { tableNodes } from "@tiptap/pm/tables";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import {
  groupPlacements,
  matchingPaths,
  subtreeIds,
} from "../../packages/client-core/src/tree/index.ts";
import {
  AttachmentService,
  type AttachmentStorageAdapter,
} from "../../packages/application/src/attachments/index.ts";
import { createNoteService } from "../../packages/application/src/index.ts";
import { orderSyncChanges, SYSTEM_ROOT_PLACEMENT_ID } from "../../packages/contracts/src/index.ts";
import { applyMigrations, createDatabase, notebook } from "../../packages/database/src/index.ts";
import { markdownToTiptap, tiptapToMarkdown } from "../../packages/document/src/markdown.ts";
import { createDocumentSnapshot } from "../../packages/editor/src/document-snapshot.ts";
import { computeMatches } from "../../packages/editor/src/search-replace.ts";
import {
  computeColumnWidths,
  sampleRowIndices,
} from "../../packages/editor/src/table-auto-width.ts";
import { hasRowSpans } from "../../packages/editor/src/table-spans.ts";

const results: { name: string; medianMs: number; p95Ms: number; budgetMs: number }[] = [];

function measure(name: string, budgetMs: number, expected: number, run: () => number) {
  const samples: number[] = [];
  for (let i = 0; i < 30; i++) {
    const start = performance.now();
    const value = run();
    const elapsed = performance.now() - start;
    assert.equal(value, expected, name);
    if (i >= 5) samples.push(elapsed);
  }
  samples.sort((a, b) => a - b);
  const percentile = (p: number) => samples[Math.ceil(samples.length * p) - 1];
  results.push({ name, medianMs: percentile(0.5), p95Ms: percentile(0.95), budgetMs });
}

const placements = Array.from({ length: 10_000 }, (_, i) => ({
  placementId: String(i),
  noteId: String(i),
  position: i,
  title: "Entry " + i,
  parentPlacementId: "root",
}));
measure(
  "tree-group-10000",
  8,
  10_000,
  () => groupPlacements(placements, "parentPlacementId").get("root")!.length,
);
const chain = placements
  .map((node, i) => ({ ...node, parentPlacementId: i ? String(i - 1) : null }))
  .reverse();
const byId = new Map(chain.map((node) => [node.placementId, node]));
const children = groupPlacements(chain, "parentPlacementId");
measure(
  "tree-filter-10000",
  10,
  10_000,
  () => matchingPaths(byId, (node) => node.title.includes("999")).size,
);
measure("tree-focus-10000", 10, 9_000, () => subtreeIds("1000", children).size);
const reversed = chain.slice(-2000).map(({ placementId, parentPlacementId }) => ({
  entityType: "placement",
  entityId: placementId,
  changeKind: "updated",
  data: { id: placementId, parentPlacementId },
}));
measure("sync-order-2000", 8, 2000, () => {
  const result = orderSyncChanges(reversed);
  return result.every((item, i) => item.entityId === String(i)) ? result.length : -1;
});

const schema = new Schema({
  nodes: {
    doc: { content: "block+" },
    paragraph: { group: "block", content: "text*" },
    text: { group: "inline" },
    ...tableNodes({ tableGroup: "block", cellContent: "block+", cellAttributes: {} }),
  },
  marks: { strong: {} },
});
const strong = [schema.mark("strong")];
const fragments = Array.from({ length: 10_000 }, (_, i) =>
  schema.text(i % 2 ? "ble text " : "searcha", i % 2 ? strong : []),
);
const doc = schema.node("doc", null, [schema.node("paragraph", null, fragments)]);
measure(
  "editor-find-10000",
  12,
  5000,
  () => computeMatches(doc, "searchable", { wholeWord: false, caseSensitive: false }).length,
);

const cell = schema.node("table_cell", null, [schema.node("paragraph", null, [schema.text("OK")])]);
const rows = Array.from({ length: 10_000 }, () =>
  schema.node("table_row", null, Array(10).fill(cell)),
);
const table = schema.node("table", null, rows);
const sampled = sampleRowIndices(rows.length).flatMap((row) =>
  [420, 80, 650, 0, 0, 210, 95, 0, 0, 0].map((width, column) => ({
    width: row === 0 ? 150 : width,
    column,
    colspan: 1,
  })),
);
assert.ok(sampled.length <= 560);
assert.equal(hasRowSpans(table), false);
measure("table-edit-layout-10000x10", 5, 1100, () => {
  const changed = table.replace(4, 4, table.slice(3, 4));
  if (hasRowSpans(changed)) return -1;
  return computeColumnWidths(10, sampled, 1100).reduce((sum, width) => sum + width, 0);
});

const largeDocument = schema.node("doc", null, [table]);
const snapshotDocument = createDocumentSnapshot();
let editIndex = 0;
measure("editor-snapshot-10000x10", 12, 10000, () => {
  const edited = largeDocument.replace(
    4,
    5,
    new Slice(Fragment.from(schema.text(String(editIndex++))), 0, 0),
  );
  const snapshot = snapshotDocument(edited) as ReturnType<typeof edited.toJSON>;
  assert.equal(
    snapshot.content[0].content[0].content[0].content[0].content[0].text,
    String(editIndex - 1) + "K",
  );
  return snapshot.content[0].content.length;
});

const markdown = Array.from(
  { length: 250 },
  (_, i) => `## Section ${i}\n\n**Review** [SWE-${i}](https://example.org/${i}) 安全审计`,
).join("\n\n");
measure("markdown-roundtrip-500", 100, 500, () => {
  const source = markdownToTiptap(markdown).document;
  return markdownToTiptap(tiptapToMarkdown(source).markdown).document.content?.length ?? 0;
});

const store = createDatabase(":memory:");
try {
  const { sqlite } = store;
  applyMigrations(sqlite);
  const service = createNoteService(notebook(store.sqlite));
  const body = "软件设计测试规范文档".repeat(120);
  const insert = sqlite.prepare(`INSERT INTO notes
    (id,title,content_data,content_codec,content_size,content_hash,plain_text,created_at,updated_at)
    VALUES (?,?,x'7b7d','identity',2,'fixture',?,0,?)`);
  sqlite.transaction(() => {
    for (let i = 0; i < 5000; i++)
      insert.run(String(i), "SWE-" + i, body + (i % 50 === 0 ? "危险分析" : ""), i);
  })();
  for (const q of ["危险", "危险分析"]) {
    measure(`han-search-5000-${q.length}`, 10, 100, () => {
      const page = service.searchPage({ q });
      assert.equal(page.items.length, 30);
      assert.ok(page.items[0].snippet.includes(`<mark>${q}</mark>`));
      return page.total;
    });
  }
  const attachmentService = new AttachmentService(
    notebook(store.sqlite),
    {} as AttachmentStorageAdapter,
  );
  const document = Buffer.from(
    JSON.stringify({
      type: "doc",
      content: Array.from({ length: 32 }, () => ({
        type: "paragraph",
        content: [{ type: "text", text: "软件开发过程检查记录".repeat(3) }],
      })),
    }),
  );
  const place = sqlite.prepare("INSERT INTO placements VALUES (?,?,?,?,0,0)");
  const baseCount = service.tree().length;
  sqlite.transaction(() => {
    sqlite
      .prepare("UPDATE notes SET content_data=?,content_size=? WHERE content_hash='fixture'")
      .run(document, document.length);
    for (let i = 0; i < 5000; i++)
      place.run("p" + i, String(i), i === 0 ? SYSTEM_ROOT_PLACEMENT_ID : "p0", i);
  })();
  measure("workspace-tree-5000", 50, baseCount + 5000, () => service.tree().length);
  measure("recent-paths-200-of-5000", 10, 200, () => {
    const history = service.recentHistory();
    assert.ok(history.some((row) => row.path.includes("SWE-0")));
    return history.length;
  });
  measure("placement-size-5000", 40, 5000, () => service.sizeForPlacement("p0").subtree.noteCount);
  sqlite
    .prepare(
      "INSERT INTO attachments VALUES ('fixture','example.png','image/png',42,'attachments/fixture','hash',0)",
    )
    .run();
  measure("attachments-overview-5000", 80, 2, () => {
    const overview = attachmentService.attachmentOverview();
    assert.equal(overview.unusedCount, 1);
    return overview.attachments.length + overview.unusedCount;
  });
} finally {
  store.sqlite.close();
}

mkdirSync("artifacts/quality", { recursive: true });
writeFileSync(
  "artifacts/quality/performance.json",
  JSON.stringify(
    {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      warmup: 5,
      samples: 25,
      results,
    },
    null,
    2,
  ) + "\n",
);
console.table(
  results.map((row) => ({
    ...row,
    medianMs: row.medianMs.toFixed(3),
    p95Ms: row.p95Ms.toFixed(3),
  })),
);
for (const row of results) {
  if (row.medianMs <= row.budgetMs) continue;
  console.error(`${row.name} exceeded the median budget of ${row.budgetMs} ms`);
  process.exitCode = 1;
}
