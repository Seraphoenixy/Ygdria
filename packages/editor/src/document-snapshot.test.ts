import { sameDocument } from "@ygdria/document";
import { Schema, Slice, Fragment } from "@tiptap/pm/model";
import { tableNodes } from "@tiptap/pm/tables";
import { expect, it } from "vitest";
import { createDocumentSnapshot } from "./document-snapshot.js";

// REQ-086
it("matches ProseMirror JSON and retains unchanged rows, marks, widths and prior snapshots", () => {
  const schema = new Schema({
    nodes: {
      doc: { content: "block+" },
      paragraph: { group: "block", content: "text*" },
      text: {},
      ...tableNodes({ tableGroup: "block", cellContent: "block+", cellAttributes: {} }),
    },
    marks: { strong: {} },
  });
  const row = (value: string) =>
    schema.node("table_row", null, [
      schema.node("table_cell", { colwidth: [99] }, [
        schema.node("paragraph", null, [schema.text(value, [schema.mark("strong")])]),
      ]),
    ]);
  const doc = schema.node("doc", null, [
    schema.node("table", null, [row("A"), row("B")]),
    schema.node("paragraph"),
  ]);
  const snapshot = createDocumentSnapshot();
  const original = snapshot(doc);
  expect(snapshot(doc)).toBe(original);
  const edited = doc.replace(4, 5, new Slice(Fragment.from(schema.text("C")), 0, 0));
  const next = snapshot(edited);
  expect(original).toEqual(doc.toJSON());
  expect(next).toEqual(edited.toJSON());
  expect(next.content![1]).toBe(original.content![1]);
  const rows = (value: typeof original) => (value.content![0] as { content: unknown[] }).content;
  expect(rows(next)[1]).toBe(rows(original)[1]);
  expect(rows(next)[0]).not.toBe(rows(original)[0]);
  expect(snapshot(doc)).toEqual(doc.toJSON());
});

// REQ-086
it("比较一万行表格时跳过共享行并识别末行变化", () => {
  let reads = 0;
  const row = {
    get content() {
      reads++;
      return ["a"];
    },
  };
  const rows = Array(10000).fill(row);
  const before = { content: [...rows, { content: ["last"] }] };
  expect(sameDocument(before, { content: [...rows, { content: ["last"] }] })).toBe(true);
  expect(sameDocument(before, { content: [...rows, { content: ["new"] }] })).toBe(false);
  expect(reads).toBe(0);
});
