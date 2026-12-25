import { expect, it } from "vitest";
import { readFileSync } from "node:fs";
import config from "../capacitor.config";

// REQ-044
it("reserves Android system insets and resizes the editor above the keyboard", () => {
  expect(config.android?.adjustMarginsForEdgeToEdge).toBe("auto");
  expect(config.plugins?.Keyboard?.resizeOnFullScreen).toBe(true);
  const manifest = readFileSync(
    new URL("../android/app/src/main/AndroidManifest.xml", import.meta.url),
    "utf8",
  );
  expect(manifest).toMatch(/<activity\s[^>]*android:windowSoftInputMode="adjustResize"/);
});

// 工程检查 调试与发布安装隔离
it("keeps the debug app separate from the installed release", () => {
  const build = readFileSync(new URL("../android/app/build.gradle", import.meta.url), "utf8");
  expect(build).toContain(`applicationId "${config.appId}"`);
  expect(build).toMatch(/debug\s*\{[^}]*applicationIdSuffix "\.debug"/);
});
