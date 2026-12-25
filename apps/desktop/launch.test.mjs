import { readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { expect, it } from "vitest";

const launcher = new URL("./launch.cjs", import.meta.url);
const source = readFileSync(launcher, "utf8");

function entry(...args) {
  let loaded;
  runInNewContext(source, {
    process: { argv: ["Ygdria.exe", ...args] },
    require(id) {
      if (id === "electron") return { app: { isPackaged: true } };
      if (id === "node:fs") return { statSync };
      loaded = id;
    },
  });
  return loaded;
}

// REQ-046、REQ-213
it("routes local files and explicit Reader requests before loading the notebook", () => {
  expect(entry(fileURLToPath(launcher))).toBe("./out/reader/main.cjs");
  expect(entry("README.MD")).toBe("./out/reader/main.cjs");
  expect(entry("--reader", ".")).toBe("./out/reader/main.cjs");
  expect(entry(".")).toBe("./out/main/main.cjs");
  expect(entry("--flag")).toBe("./out/main/main.cjs");
  expect(entry()).toBe("./out/main/main.cjs");
});
