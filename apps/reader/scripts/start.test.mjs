import path from "node:path";
import { expect, it, vi } from "vitest";
import electron from "vite-plugin-electron/simple";
import { createReaderServer } from "./start.mjs";

// Exercise Vite's actual transforms and update propagation without spawning Electron.
vi.mock("vite-plugin-electron/simple", () => ({
  default: vi.fn(() => [
    {
      name: "reader-test",
      config: () => ({
        cacheDir: "node_modules/.vite/reader-test",
        server: { preTransformRequests: false },
      }),
    },
  ]),
}));

// 工程检查 Reader 开发服务器与热更新
it("serves React refresh and shared styles on the Reader's bound loopback port", async () => {
  const file = path.resolve("sample document.md");
  const server = await createReaderServer([file]);
  try {
    await server.listen(0);
    const url = server.resolvedUrls.local[0];
    expect(url).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/$/);
    const html = await (await fetch(url)).text();
    expect(html).toContain("/@vite/client");
    expect(html).toContain("/@react-refresh");
    const nonce = /script-src 'self' 'nonce-([^']+)'/.exec(html)?.[1];
    expect(nonce).toBeTruthy();
    expect(html).toContain(`nonce="${nonce}"`);
    expect(html).toContain(`connect-src 'self' ws://${new URL(url).host};`);

    const { main, preload } = electron.mock.calls[0][0];
    const define = main.vite.plugins[0].config().define;
    expect(JSON.parse(define.READER_DEV_URL)).toBe(url);
    vi.stubEnv("ELECTRON_RUN_AS_NODE", "1");
    const startup = vi.fn();
    await main.onstart({ startup });
    const [args, options] = startup.mock.calls[0];
    expect(args).toEqual([path.join(server.config.root, "out/dev/main.cjs"), file]);
    expect(options.env.ELECTRON_RUN_AS_NODE).toBeUndefined();
    expect(preload.vite.build.rolldownOptions.output.format).toBe("cjs");
    const reload = vi.fn();
    await preload.onstart({ startup, reload });
    expect(startup.mock.calls[1][0]).toEqual(args);
    expect(reload).not.toHaveBeenCalled();
    process.electronApp = {};
    try {
      await preload.onstart({ startup, reload });
      expect(reload).toHaveBeenCalledOnce();
    } finally {
      delete process.electronApp;
    }

    const hot = vi.spyOn(server.environments.client.hot, "send");
    for (const relative of [
      "src/ui/App.tsx",
      "src/ui/Document.tsx",
      "src/ui/reader.css",
      "../../packages/editor/src/code-highlighting.tsx",
      "../../packages/workspace-ui/src/styles/content/editor.css",
    ]) {
      const absolute = path.resolve(server.config.root, relative).replaceAll("\\", "/");
      const id = relative.startsWith("..") ? "/@fs/" + absolute : "/" + relative;
      const result = await server.transformRequest(id);
      expect(result.code).toContain("hot.accept");
      hot.mockClear();
      server.watcher.emit("change", absolute);
      await vi.waitFor(() =>
        expect(hot).toHaveBeenCalledWith(
          expect.objectContaining({
            type: "update",
            updates: expect.arrayContaining([expect.objectContaining({ acceptedPath: id })]),
          }),
        ),
      );
    }
  } finally {
    await server.close();
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
  }
}, 15000);
