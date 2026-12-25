import Fastify from "fastify";
import { describe,expect,it,vi } from "vitest";
import { registerAttachmentRoutes } from "./attachments.js";

function createApp() {
  const attachments = {
    clearUnusedAttachments: vi.fn(() => ({ count: 0, attachmentStorageKeys: [] })),
    cleanOrphanFiles: vi.fn(async () => ({ deletedKeys: [] })),
    runStorageCleanup: vi.fn(async () => ({ deletedKeys: [] })),
  };
  const app = Fastify();
  registerAttachmentRoutes(app, {
    attachments: attachments as any,
    recordOutbound: () => true,
  });
  return { app, attachments };
}

describe("unused attachment cleanup", () => {
  // REQ-199
  it("拒绝带旧截止时间的清理请求，防止扩大删除范围", async () => {
    const { app, attachments } = createApp();
    try {
      const response = await app.inject({
        method: "DELETE", url: "/api/v1/attachments/unused?before=123",
      });
      expect(response.statusCode).toBe(400);
      expect(attachments.clearUnusedAttachments).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  // REQ-028
  it("skips the orphan-file scan when requested", async () => {
    const { app, attachments } = createApp();
    try {
      const response = await app.inject({ method: "DELETE", url: "/api/v1/attachments/unused?scanOrphans=0" });
      expect(response.statusCode).toBe(200);
      expect(attachments.clearUnusedAttachments).toHaveBeenCalledWith();
      expect(attachments.runStorageCleanup).toHaveBeenCalledOnce();
      expect(attachments.cleanOrphanFiles).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });

  // REQ-028、REQ-198
  it("keeps a full orphan-file scan for explicit cleanup", async () => {
    const { app, attachments } = createApp();
    try {
      const response = await app.inject({ method: "DELETE", url: "/api/v1/attachments/unused" });
      expect(response.statusCode).toBe(200);
      expect(attachments.cleanOrphanFiles).toHaveBeenCalledOnce();
      expect(attachments.runStorageCleanup).not.toHaveBeenCalled();
    } finally {
      await app.close();
    }
  });
});
