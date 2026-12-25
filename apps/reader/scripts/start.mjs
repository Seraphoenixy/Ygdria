import { randomBytes } from "node:crypto";
import path from "node:path";
import react from "@vitejs/plugin-react";
import { createServer } from "vite";
import electron from "vite-plugin-electron/simple";

const root = path.resolve(import.meta.dirname, "..");

export async function createReaderServer(paths) {
  const nonce = randomBytes(18).toString("base64");
  const host = "127.0.0.1";
  const origin = () => `http://${host}:${server.httpServer.address().port}`;
  const launch = ({ startup }) => {
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    return startup([path.join(root, "out/dev/main.cjs"), ...paths], { env });
  };
  const build = {
    outDir: "out/dev",
    emptyOutDir: false,
    rolldownOptions: { output: { format: "cjs", entryFileNames: "[name].cjs" } },
  };
  const server = await createServer({
    root,
    configFile: false,
    mode: "electron",
    html: { cspNonce: nonce },
    server: {
      host,
      port: 5174,
      cors: false,
      watch: { ignored: ["**/apps/reader/out/**"] },
    },
    plugins: [
      react(),
      {
        name: "reader-dev-csp",
        transformIndexHtml(html) {
          const socket = origin().replace("http:", "ws:");
          return html.replace(
            "script-src 'self';",
            `script-src 'self' 'nonce-${nonce}'; connect-src 'self' ${socket};`,
          );
        },
      },
      electron({
        main: {
          onstart: launch,
          vite: {
            build: {
              ...build,
              rolldownOptions: {
                ...build.rolldownOptions,
                input: path.join(root, "src/host/main.ts"),
              },
            },
            plugins: [
              {
                name: "reader-dev-url",
                config: () => ({ define: { READER_DEV_URL: JSON.stringify(origin() + "/") } }),
              },
            ],
          },
        },
        preload: {
          input: path.join(root, "src/host/preload.ts"),
          // Either watcher can finish the initial build last.
          onstart: (context) => (process.electronApp ? context.reload() : launch(context)),
          vite: { build },
        },
      }),
    ],
  });
  return server;
}

if (import.meta.main) {
  const paths = process.argv
    .slice(2)
    .filter((arg) => arg !== "--")
    .map((arg) => path.resolve(arg));
  const server = await createReaderServer(paths);
  await server.listen();
  server.printUrls();
}
