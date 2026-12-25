import assert from "node:assert/strict";
import { globSync } from "node:fs";
import { posix } from "node:path";
import ts from "typescript";

const sourceFiles = globSync("{apps,packages}/*/src/**/*.{ts,tsx,mts,cts}")
  .map((file) => file.replaceAll("\\", "/"))
  .filter((file) => !/\.d\.[cm]?tsx?$/.test(file));
const sources = sourceFiles.filter((file) => !/\.(?:test|spec)\.[cm]?tsx?$/.test(file));

// 仅解析项目源码。通过符号定位常量，避免把其他作用域的同名变量当作存储键。
const program = ts.createProgram(sources, {
  noLib: true,
  noResolve: true,
  types: [],
  jsx: ts.JsxEmit.Preserve,
});
const checker = program.getTypeChecker();

// 带动态后缀的键按固定前缀登记，完整常量按原值匹配。
function literal(node, seen = new Set()) {
  if (!node || seen.has(node)) return;
  seen.add(node);
  if (ts.isStringLiteralLike(node)) return node.text;
  if (ts.isTemplateExpression(node)) return node.head.text;
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = literal(node.left, seen);
    return left && left + (literal(node.right, seen) ?? "");
  }
  if (ts.isIdentifier(node)) {
    const decl = checker.getSymbolAtLocation(node)?.valueDeclaration;
    if (decl && ts.isVariableDeclaration(decl)) return literal(decl.initializer, seen);
  }
}

export function entries(file) {
  const found = new Map();
  const path = file.fileName.replaceAll("\\", "/");
  const host = /^apps\/(reader|desktop)\/src\//.test(path);
  function add(node, key) {
    const line = file.getLineAndCharacterOfPosition(node.getStart(file)).line + 1;
    assert.ok(key, path + ":" + line + " 无法识别配置键，需核对存储入口和提取规则");
    if (!found.has(key)) found.set(key, { path, line, key });
  }
  function visit(node) {
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      const call = node.expression.getText(file).replaceAll("?.", ".");
      const args = node.arguments ?? [];
      const first = args[0];
      if (
        /^(?:(?:window|globalThis)\.)?(?:localStorage|sessionStorage)\.(?:getItem|setItem|removeItem)$/.test(
          call,
        )
      ) {
        // 共享分栏只接收调用方传入的键，下方检查 widthKeys 的值。
        if (
          path !== "packages/workspace-ui/src/WorkspaceFrame.tsx" ||
          first.getText(file) !== "key"
        )
          add(node, literal(first));
      } else if (/^(?:Preferences|SecureStoragePlugin)\.(?:get|set|remove)$/.test(call)) {
        const prop = first.properties?.find((p) => p.name?.getText(file) === "key");
        add(node, literal(prop?.initializer));
      } else if (call === "ini.get") {
        add(node, literal(first));
      } else if (
        /^(?:path\.)?(?:join|resolve)$/.test(call) ||
        call === "URL" ||
        (host && /^(?:fs\.)?(?:read|write)File(?:Sync)?$/.test(call))
      ) {
        const compose = /(?:join|resolve)$/.test(call);
        const name = literal(compose ? args.at(-1) : first);
        const profile =
          compose &&
          /^(?:profile|userData|app\.getPath\(["']userData["']\))$/.test(first?.getText(file));
        if (
          name &&
          (/\.ini$/i.test(name) ||
            (host &&
              (profile
                ? !!posix.extname(name)
                : /\.(?:jsonc?|dat|txt|conf|cfg|toml|ya?ml|bin)$/i.test(name))))
        )
          add(node, posix.basename(name));
      }
    }
    if (
      ts.isVariableDeclaration(node) &&
      node.name.getText(file) === "widthKeys" &&
      node.initializer &&
      ts.isObjectLiteralExpression(node.initializer)
    ) {
      for (const prop of node.initializer.properties) add(prop, literal(prop.initializer));
    }
    if (
      ts.isTypeAliasDeclaration(node) &&
      ts.isTypeLiteralNode(node.type) &&
      ((path === "apps/reader/src/ui/Settings.tsx" && node.name.text === "Preferences") ||
        (path === "apps/web/src/settings/settingsStore.ts" && node.name.text === "StoredSettings"))
    ) {
      for (const prop of node.type.members) add(prop, prop.name?.text);
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  return [...found.values()];
}

export function collectSettings() {
  return program.getSourceFiles().flatMap(entries);
}

if (import.meta.main) process.stdout.write(JSON.stringify({ settings: collectSettings() }));
