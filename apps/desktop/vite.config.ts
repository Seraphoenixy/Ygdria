import path from "node:path";
import { defineConfig, mergeConfig } from "vite";
import electron from "vite-plugin-electron/simple";
import web from "../web/vite.config";

export default defineConfig(
  mergeConfig(web, {
    plugins: [
      electron({
        main: {
          entry: path.resolve(import.meta.dirname, "src/main/main.ts"),
          onstart({ startup }) {
            // Vite runs from apps/web, while Electron's package entry is in apps/desktop.
            // Development terminals (including some Node tooling) can export this
            // compatibility flag. Electron then launches its main entry as plain
            // Node, so `electron.app` is undefined and the desktop process exits.
            delete process.env.ELECTRON_RUN_AS_NODE;
            startup(["../desktop", "--no-sandbox"]);
          },
          vite: {
            build: {
              outDir: path.resolve(import.meta.dirname, "out/main"),
              lib: false,
              rolldownOptions: {
                input: path.resolve(import.meta.dirname, "src/main/main.ts"),
                // `ws` optionally loads these native accelerators.  If Vite bundles
                // them, a missing optional package becomes a startup error instead of
                // falling back to ws's built-in JavaScript implementation.
                external: ["better-sqlite3", "bufferutil", "utf-8-validate"],
                output: { entryFileNames: "[name].cjs", format: "cjs" },
              },
            },
          },
        },
        preload: {
          input: path.resolve(import.meta.dirname, "src/preload/preload.ts"),
          // Electron's isolated, sandboxed preload is CommonJS. Use a
          // matching extension as well: a `.mjs` filename can make the
          // packaged runtime treat this CommonJS bundle as ESM, leaving
          // the renderer without its local-API credential bridge.
          vite: {
            build: {
              outDir: path.resolve(import.meta.dirname, "out/preload"),
              rolldownOptions: { output: { entryFileNames: "[name].cjs", format: "cjs" } },
            },
          },
        },
      }),
    ],
  }),
);
