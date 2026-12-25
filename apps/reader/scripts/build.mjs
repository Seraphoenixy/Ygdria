import { build as bundle } from "esbuild";
import { build } from "vite";
import { fileURLToPath } from "node:url";
import { copyFile } from "node:fs/promises";

const root = fileURLToPath(new URL("../", import.meta.url));
await bundle({
  entryPoints: ["src/host/main.ts", "src/host/preload.ts"],
  absWorkingDir: root,
  bundle: true,
  platform: "node",
  format: "cjs",
  external: ["electron"],
  define: { READER_DEV_URL: "undefined" },
  outdir: "out",
  outExtension: { ".js": ".cjs" },
});
await copyFile(
  new URL("../../../assets/icons/ygdria-forest-mark.png", import.meta.url),
  root + "out/icon.png",
);
await build({
  root,
  base: "./",
  logLevel: "warn",
  build: { target: "es2022", outDir: "out/ui", chunkSizeWarningLimit: 1800 },
});
