import { expect, it, vi } from "vitest";

// REQ-043
it("重复启动未取得实例锁时退出，不启动本机服务", async () => {
  const buildApp = vi.fn();
  const app = {
    getPath: () => ".",
    getAppPath: () => ".",
    setName: vi.fn(),
    setPath: vi.fn(),
    setAppUserModelId: vi.fn(),
    requestSingleInstanceLock: vi.fn(() => false),
    quit: vi.fn(),
    on: vi.fn(),
    whenReady: vi.fn(async () => {}),
  };
  vi.doMock("electron", () => ({ app }));
  vi.doMock("@ygdria/server/host", () => ({ buildApp }));
  try {
    await import("./main");
    expect(app.requestSingleInstanceLock).toHaveBeenCalledOnce();
    expect(app.quit).toHaveBeenCalledOnce();
    expect(buildApp).not.toHaveBeenCalled();
  } finally {
    vi.doUnmock("electron");
    vi.doUnmock("@ygdria/server/host");
    vi.resetModules();
  }
});
