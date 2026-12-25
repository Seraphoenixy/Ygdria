import { expect, it, vi } from "vitest";
import { createReaderSession } from "./index.js";

// REQ-047
it("导航或关闭后忽略过期的文件内容和错误", async () => {
  const session = createReaderSession();
  const page = { root: "root", file: "first.md" };
  const loaded = vi.fn(),
    failed = vi.fn();
  let resolveOld!: (source: string) => void;
  const old = new Promise<string>((resolve) => {
    resolveOld = resolve;
  });
  session.load(page, () => old, loaded, failed);
  const next = { ...page, file: "next.md" };
  session.load(next, async () => "next", loaded, failed);
  resolveOld("old");
  await old;
  expect(loaded).toHaveBeenCalledExactlyOnceWith({ location: next, source: "next" });
  const cancel = session.load(
    page,
    async () => {
      throw new Error("closed");
    },
    loaded,
    failed,
  );
  cancel();
  await Promise.resolve();
  expect(failed).not.toHaveBeenCalled();
});
