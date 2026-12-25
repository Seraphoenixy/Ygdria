import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import { posix } from "node:path";
import test from "node:test";
import ts from "typescript";

const dependencies = {
  "apps/web": ["api-client", "client-core", "contracts", "document", "editor", "workspace-ui"],
  "apps/desktop": ["server/host"],
  "apps/reader": ["client-core/reader", "document", "editor", "workspace-ui"],
  "apps/mobile": ["contracts"],
  "apps/mcp": [],
  "apps/server": ["application", "contracts", "database", "storage"],
  "packages/application": ["domain", "contracts", "document"],
  "packages/domain": ["document"],
  "packages/database": ["domain", "contracts", "document", "application/ports"],
  "packages/storage": ["application/ports"],
  "packages/contracts": ["document"],
  "packages/document": [],
  "packages/editor": ["document"],
  "packages/workspace-ui": ["editor/reading"],
  "packages/client-core": ["document", "contracts", "api-client"],
  "packages/api-client": ["contracts"],
};

const manifests = new Map(
  globSync("{apps,packages}/*/package.json").map((file) => {
    const manifest = JSON.parse(readFileSync(file, "utf8"));
    return [manifest.name, manifest];
  }),
);

function imports(file, source) {
  const result = [];
  if (file.endsWith(".css")) {
    for (const match of source.matchAll(/(?:@import\s+|url\(\s*)["']?([^"'\s)]+)/g)) {
      if (!match[1].startsWith("data:")) result.push([match[1], false]);
    }
    return result;
  }
  const root = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
  function visit(node) {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
      if (node.moduleSpecifier)
        result.push([
          node.moduleSpecifier.text,
          node.isTypeOnly || node.importClause?.isTypeOnly || false,
        ]);
    } else if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === "require"))
    ) {
      const argument = node.arguments[0];
      if (argument && ts.isStringLiteralLike(argument)) result.push([argument.text, false]);
    } else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) {
      result.push([node.argument.literal.text, true]);
    }
    ts.forEachChild(node, visit);
  }
  visit(root);
  return result;
}

function allowed(file, specifier, typeOnly) {
  const area = file.split("/").slice(0, 2).join("/");
  const path = specifier.split("?")[0];
  if (path.startsWith(".")) {
    return posix.normalize(posix.join(posix.dirname(file), path)).startsWith(area + "/");
  }
  if (["better-sqlite3", "node:sqlite", "sqlite3"].includes(path))
    return area === "packages/database";
  if (
    ["react", "react-dom", "fastify", "electron", "@tanstack/react-query"].includes(path) &&
    [
      "packages/domain",
      "packages/application",
      "packages/client-core",
      "packages/document",
      "packages/contracts",
    ].includes(area)
  )
    return false;
  if (!path.startsWith("@ygdria/")) return !/^(?:apps|packages)\//.test(path);
  const [, name, ...parts] = path.split("/");
  const entry = parts.join("/");
  if (!dependencies[area].includes(name) && !dependencies[area].includes(name + "/" + entry))
    return false;
  if (
    (entry === "ports" || (area === "packages/client-core" && name === "api-client")) &&
    !typeOnly
  )
    return false;
  if (file.includes("/http/routes/") && name === "database" && !typeOnly) return false;
  const publicNames = manifests.get("@ygdria/" + name)?.exports ?? {};
  const key = entry ? "./" + entry : ".";
  return (
    !parts.includes("..") &&
    Object.keys(publicNames).some(
      (pattern) =>
        pattern === key || (pattern.endsWith("/*") && key.startsWith(pattern.slice(0, -1))),
    )
  );
}

// 工程检查 依赖边界和翻译键检查
test("production imports use public entries and respect module boundaries", () => {
  const failures = [];
  const roots = globSync("{apps,packages}/*/package.json").map((file) =>
    posix.dirname(file.replaceAll("\\", "/")),
  );
  assert.deepEqual(roots.sort(), Object.keys(dependencies).sort());
  for (const area of roots) {
    const files = globSync(area + "/src/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs,css}");
    assert.ok(files.length, area);
    for (const path of files) {
      const file = path.replaceAll("\\", "/");
      if (/\.(test|spec)\.[cm]?[jt]sx?$/.test(file)) continue;
      const source = readFileSync(path, "utf8");
      for (const [target, typeOnly] of imports(file, source)) {
        if (!allowed(file, target, typeOnly)) failures.push(file + " imports " + target);
      }
      if (
        file.includes("/http/routes/") &&
        /\b(?:sqlite|store\.sqlite)\s*\.|\.prepare\s*\(/.test(source)
      )
        failures.push(file + " directly accesses the database");
    }
  }
  assert.deepEqual(failures, []);
});

// 工程检查 依赖边界和翻译键检查
test("rejects private paths, runtime port imports and cross-application styles", () => {
  for (const [file, source] of [
    ["apps/reader/src/ui/App.tsx", 'import("../../../web/src/lib/i18n")'],
    ["apps/web/src/style.css", '@import "../../reader/src/ui/reader.css"'],
    ["apps/mcp/src/index.ts", 'import("@ygdria/database")'],
    ["packages/database/src/sync.ts", 'import { run } from "@ygdria/application/ports"'],
    ["packages/domain/src/notes/index.ts", 'import x from "@ygdria/document/src/markdown"'],
    ["apps/server/src/http/routes/notes.ts", 'import {createDatabase} from "@ygdria/database"'],
  ]) {
    const refs = imports(file, source);
    assert.equal(refs.length, 1);
    assert.equal(allowed(file, ...refs[0]), false);
  }
});

// 工程检查 依赖边界和翻译键检查
test("translations have identical keys and named parameters in each locale", () => {
  const path = "packages/workspace-ui/src/i18n.ts";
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
