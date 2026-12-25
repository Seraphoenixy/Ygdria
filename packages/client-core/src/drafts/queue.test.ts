import { afterEach, expect, it, vi } from "vitest";
import type { NoteResponse } from "@ygdria/contracts";
import { createDraftQueue } from "./index.js";

afterEach(() => {
  vi.useRealTimers();
});

function queue() {
  const note: NoteResponse = {
    id: "note",
    type: "code",
    title: "note",
    content: "",
    createdAt: "",
    updatedAt: "",
    version: 1,
  };
  const write = vi.fn(
    async ({ base, patch }: { base: NoteResponse; patch: { code?: string } }) => ({
      ...base,
      content: patch.code ?? "",
      version: base.version + 1,
    }),
  );
  const drafts = createDraftQueue({
    context: { current: { note, id: note.id, editing: true } },
    write,
    refresh: vi.fn(),
    setConflict: vi.fn(),
    published: vi.fn(),
    discarded: vi.fn(),
  });
  return { drafts, write };
}

// REQ-086
it("持续编辑到十五秒后按最后输入提交", async () => {
  vi.useFakeTimers();
  const { drafts, write } = queue();
  drafts.stage({ code: "first" });
  await vi.advanceTimersByTimeAsync(9000);
  drafts.stage({ code: "second" });
  await vi.advanceTimersByTimeAsync(5999);
  expect(write).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(1);
  expect(write).toHaveBeenCalledExactlyOnceWith(
    expect.objectContaining({ patch: { code: "second" } }),
  );
  expect(drafts.hasDrafts()).toBe(false);
});

// REQ-002、REQ-097、REQ-171
it("在途回执只推进已提交批次，下一批使用新版本", async () => {
  vi.useFakeTimers();
  const { drafts, write } = queue();
  let complete!: () => void;
  const pending = new Promise<void>((resolve) => {
    complete = resolve;
  });
  write.mockImplementationOnce(async ({ base }) => {
    await pending;
    return { ...base, content: "first", version: 2 };
  });
  drafts.stage({ code: "first" });
  const first = drafts.flush("note");
  drafts.stage({ code: "second" });
  complete();
  await first;
  expect(drafts.isBlocked("note")).toBe(true);
  expect(await drafts.flushAll()).toBe(true);
  expect(write.mock.calls[1][0]).toMatchObject({ base: { version: 2 }, patch: { code: "second" } });
});
