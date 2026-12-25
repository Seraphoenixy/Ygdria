import { readFileSync } from "node:fs";
import ts from "typescript";

// 只读取语法树，不加载测试依赖或执行测试。
function collect(path) {
  const source = readFileSync(path, "utf8");
  const file = ts.createSourceFile(path, source, ts.ScriptTarget.Latest, true);
  const lines = source.split(/\r?\n/);
  const names = new Set(["it", "test"]);
  if (path === "scripts/quality/performance.mts") names.add("measure");
  for (const statement of file.statements) {
    if (!ts.isImportDeclaration(statement)) continue;
    if (statement.moduleSpecifier.text === "node:test" && statement.importClause?.name)
      names.add(statement.importClause.name.text);
    const bindings = statement.importClause?.namedBindings;
    if (bindings && ts.isNamedImports(bindings)) {
      for (const item of bindings.elements) {
        if (names.has(item.propertyName?.text)) names.add(item.name.text);
      }
    }
  }
  function isCase(node) {
    if (ts.isIdentifier(node)) return names.has(node.text);
    if (ts.isPropertyAccessExpression(node)) return isCase(node.expression);
    if (ts.isCallExpression(node)) return isCase(node.expression);
    if (ts.isTaggedTemplateExpression(node)) return isCase(node.tag);
    return false;
  }
  const cases = [];
  function visit(node) {
    if (ts.isCallExpression(node) && isCase(node.expression)) {
      const start = file.getLineAndCharacterOfPosition(node.getStart(file)).line;
      const end = file.getLineAndCharacterOfPosition(node.end).line;
      const title = node.arguments[0]?.text ?? node.arguments[0]?.getText(file) ?? "";
      const tag = lines[start - 1]?.trim() ?? "";
      cases.push({ line: start + 1, end: end + 1, title, tag });
      for (const arg of node.arguments) visit(arg);
      return;
    }
    ts.forEachChild(node, visit);
  }
  visit(file);
  return cases;
}

const files = JSON.parse(readFileSync(0, "utf8"));
process.stdout.write(JSON.stringify(Object.fromEntries(files.map((p) => [p, collect(p)]))));
