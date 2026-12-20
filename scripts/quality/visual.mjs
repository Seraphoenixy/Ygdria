import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, join, resolve } from "node:path";
import { build } from "esbuild";

const update = process.argv.includes("--update");
if (update && (process.env.CI || process.platform !== "win32")) {
  throw new Error("Visual baselines are updated on a local Windows desktop");
}
const electron = createRequire(resolve("apps/desktop/package.json"))("electron");
const output = resolve("artifacts/quality/visual");
mkdirSync(output, { recursive: true });
const parent = realpathSync(output);
const work = mkdtempSync(join(parent, "renderer-"));
try {
  await build({
    entryPoints: ["apps/web/quality/scenes.tsx"],
    bundle: true,
    outfile: join(work, "scenes.js"),
    loader: { ".woff": "dataurl", ".woff2": "dataurl", ".ttf": "dataurl", ".svg": "dataurl" },
    jsx: "automatic",
    define: { "process.env.NODE_ENV": '"production"', "import.meta.env": "{}" },
  });
  writeFileSync(
    join(work, "index.html"),
    `<!doctype html>
    <html lang="zh-CN"><meta charset="utf-8">
    <meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src data:; img-src data:">
    <link rel="stylesheet" href="scenes.css"><body><div id="root"></div><script src="scenes.js"></script></body></html>`,
  );
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  const result = spawnSync(
    electron,
    [resolve("scripts/quality/capture.cjs"), work, update ? "update" : "check"],
    { stdio: "inherit", windowsHide: true, env, timeout: 120_000 },
  );
  if (result.error) throw result.error;
  process.exitCode = result.status ?? 1;
} finally {
  if (dirname(realpathSync(work)) === parent)
    rmSync(work, { recursive: true, force: true, maxRetries: 3 });
}
