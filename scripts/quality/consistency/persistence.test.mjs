import assert from "node:assert/strict";
import test from "node:test";
import ts from "typescript";
import { collectSettings, entries } from "./persistence.mjs";

// 工程检查 配置事实提取
test("提取配置文件名、动态键前缀与原生偏好键，忽略注释", () => {
  const sample = ts.createSourceFile(
    "apps/reader/src/host/example.ts",
    [
      'const file = path.join(profile, "other.json");',
      'const custom = path.join(profile, "new.state");',
      'localStorage.setItem("reader.extra", value);',
      'sessionStorage.getItem("cursor:" + id);',
      'Preferences.set({key: "reader.option", value});',
      '// localStorage.getItem("comment");',
    ].join("\n"),
    ts.ScriptTarget.Latest,
    true,
  );
  const items = entries(sample);
  assert.deepEqual(
    items.map((item) => item.key),
    ["other.json", "new.state", "reader.extra", "cursor:", "reader.option"],
  );
});

// 工程检查 配置事实提取
test("实际存储入口提供名称和行号，不传递配置值", () => {
  const settings = collectSettings();
  for (const [file, key] of [
    ["apps/reader/src/host/picker.ts", "last-open-directory.txt"],
    ["apps/reader/src/ui/App.tsx", "scroll:"],
    ["apps/reader/src/ui/App.tsx", "sidebarWidth"],
    ["apps/reader/src/ui/Settings.tsx", "serif"],
    ["apps/desktop/src/main/main.ts", "window-preferences.json"],
    ["apps/web/src/platform/syncIdentity.ts", "ygdria.sync.receipt:"],
    ["apps/web/src/settings/settingsStore.ts", "syncConnectionTimeoutSeconds"],
    ["apps/server/src/config.ts", "server.port"],
    ["apps/mobile/src/config.ts", "ygdria.api"],
  ]) {
    const record = settings.find((item) => item.path === file && item.key === key);
    assert.ok(record && record.line > 0, file + " 未提取 " + key);
  }
  for (const record of settings)
    assert.deepEqual(Object.keys(record).sort(), ["key", "line", "path"]);
});
