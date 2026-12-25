import { createAttachmentStorage } from "@ygdria/storage";
import { expect, it } from "vitest";

// REQ-103、REQ-167
it("附件读取拒绝绝对路径、盘符、反斜杠和上级目录", async () => {
  const { adapter } = createAttachmentStorage(true, undefined);
  expect(adapter.openStored("attachments/missing")).toBeUndefined();
  for (const key of [
    "/file",
    "C:/file",
    "attachments/C:file",
    "attachments\\file",
    "../file",
    "attachments/..",
    "attachments/../file",
  ]) {
    expect(() => adapter.openStored(key)).toThrow("Invalid attachment key");
    await expect(adapter.storedMime(key)).rejects.toThrow("Invalid attachment key");
  }
});
