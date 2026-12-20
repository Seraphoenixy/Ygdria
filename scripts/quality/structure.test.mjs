import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import { posix } from "node:path";
import test from "node:test";
import ts from "typescript";

const forbidden = {
  "apps/mcp": ["domain", "database", "sqlite"],
  "apps/web": ["domain", "database", "sqlite"],
  "packages/api-client": ["domain", "database", "sqlite", "apps"],
  "packages/editor": ["domain", "database", "sqlite", "apps"],
  "packages/shared": ["domain", "database", "editor", "api-client", "sqlite", "apps"],
  "packages/database": ["domain", "editor", "api-client", "apps"],
  "packages/domain": ["api-client", "apps"],
};

function destination(file, specifier) {
  if (["better-sqlite3", "node:sqlite", "sqlite3"].includes(specifier)) return "sqlite";
  const target = specifier.startsWith(".") ? posix.join(posix.dirname(file), specifier) : specifier;
  if (target.startsWith("apps/")) return "apps";
  return /^(?:@ygdria|packages)\/([^/]+)/.exec(target)?.[1];
}

test("production imports respect the workspace dependency direction", () => {
  const failures = [];
  for (const [area, excluded] of Object.entries(forbidden)) {
    const files = globSync(area + "/src/**/*.{ts,tsx,mts,cts}");
    assert.ok(files.length, area);
    for (const file of files) {
      if (/\.(test|spec)\.[cm]?tsx?$/.test(file)) continue;
      const { importedFiles } = ts.preProcessFile(readFileSync(file, "utf8"), true, true);
      for (const { fileName } of importedFiles) {
        if (excluded.includes(destination(file.replaceAll("\\", "/"), fileName))) {
          failures.push(`${file} imports ${fileName}`);
        }
      }
    }
  }
  assert.deepEqual(failures, []);
});

test("translations have identical keys and named parameters in each locale", () => {
  const path = "apps/web/src/lib/i18n.ts";
  const source = ts.createSourceFile(path, readFileSync(path, "utf8"), ts.ScriptTarget.Latest);
  const dictionary = source.statements
    .filter(ts.isVariableStatement)
    .flatMap((statement) => statement.declarationList.declarations)
    .find((item) => item.name.getText(source) === "dictionary")?.initializer;
  const literal = ts.isAsExpression(dictionary) ? dictionary.expression : dictionary;
  assert.ok(ts.isObjectLiteralExpression(literal));
  const locales = new Map();
  for (const group of literal.properties) {
    const messages = new Map();
    for (const entry of group.initializer.properties) {
      const key = entry.name.text;
      const value = entry.initializer.text;
      assert.ok(!messages.has(key), "Duplicate translation: " + key);
      assert.ok(value?.trim(), "Empty translation: " + key);
      messages.set(key, [...new Set(value.match(/\{\w+\}/g))].sort());
    }
    locales.set(group.name.text, messages);
  }
  assert.ok(locales.has("zh-CN") && locales.has("en"));
  for (const [locale, messages] of locales) {
    assert.deepEqual(
      messages,
      locales.get("en"),
      "Translation keys or parameters differ in " + locale,
    );
  }
});
