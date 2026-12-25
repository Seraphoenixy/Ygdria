import assert from "node:assert/strict";
import { globSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import test from "node:test";
import { pathToFileURL } from "node:url";

const root = "docs/design/";
const read = (path) => readFileSync(path, "utf8").replaceAll("\r\n", "\n");
const architecture = read(root + "01-架构设计/1.1-系统架构.md");
const overview = read(root + "01-架构设计/1.2-模块划分与协作.md");

function diagrams(text) {
  const blocks = [];
  const fence = /^ {0,3}(`{3,}|~{3,})mermaid[ \t]*\n([\s\S]*?)^ {0,3}\1[ \t]*$/gm;
  for (const match of text.matchAll(fence)) {
    blocks.push({ code: match[2], line: text.slice(0, match.index).split("\n").length });
  }
  return blocks;
}

// 工程检查 设计图与职责表一致性
test("架构说明表和依赖图覆盖总体模块分层图中的每个分组", () => {
  const section = architecture.split("## 架构分层与依赖关系\n")[1]?.split("\n## ")[0];
  assert.ok(section, "缺少架构分层说明");
  const chart = diagrams(overview).find(({ code }) => code.includes("%% ariadra:overview"));
  assert.ok(chart, "缺少总体模块分层图");
  const groups = Array.from(chart.code.matchAll(/^\s*subgraph\s+\w+\["([^"]+)"\]/gm), (m) => m[1]);
  const rows = Array.from(section.matchAll(/^\| ([^|]+?) \|/gm), (m) => m[1]).slice(2);
  assert.deepEqual(rows, groups, "说明表的分组和顺序须与总图一致");
  const dependencies = diagrams(section)[0]?.code;
  for (const group of groups) {
    assert.ok(
      dependencies?.includes(`["${group}"]`) || dependencies?.includes(`["${group}<br/>`),
      `依赖图缺少分组 ${group}`,
    );
  }
});

// 工程检查 设计图与职责表一致性
test("分解图随层展开，协作目录的每个场景都有独立的协作图", () => {
  const sections = overview.split("## 模块协作关系\n")[0].split(/^### /m).slice(1);
  const overviewGraph = sections.find((s) => s.startsWith("总体模块分层图\n"));
  const chart = diagrams(overviewGraph ?? "").find(({ code }) =>
    code.includes("%% ariadra:overview"),
  );
  assert.ok(chart, "总体模块分层图缺失");
  assert.match(chart.code, /^flowchart (?:TB|TD)$/m);
  assert.match(chart.code, /^\s*subgraph\s+/m, "总图按所属层包含一级模块");
  assert.doesNotMatch(chart.code, /-->/, "总图通过分组表示归属");
  const layers = sections.slice(1, -1);
  assert.deepEqual(
    layers.map((s) => s.split("\n")[0]),
    ["表现层", "应用层", "领域层", "基础设施层", "入口适配器、公共库与工程支撑"],
    "层内分解小节不完整",
  );
  for (const section of layers) {
    assert.ok(
      section.includes("%% ariadra:decomposition"),
      section.split("\n")[0] + " 缺少层内分解图",
    );
  }
  const scope = overview.split("## 模块协作关系\n")[1]?.split("\n## ")[0];
  assert.ok(scope, "缺少模块协作章节");
  const [intro, ...scenes] = scope.split(/^### /m);
  const links = [...intro.matchAll(/\[([^\]]+)\]\(#\1\)/g)].map((m) => m[1]);
  assert.ok(links.length >= 6, "协作目录缺少业务场景");
  assert.deepEqual(
    scenes.map((s) => s.split("\n")[0]),
    links,
  );
  for (const section of scenes) {
    const marked = diagrams(section).filter(({ code }) =>
      code.includes("%% ariadra:collaboration"),
    );
    assert.ok(marked.length, section.split("\n")[0] + " 缺少协作图");
  }
});

const moduleRows =
  overview
    .split("### 模块职责总表")[1]
    ?.split("</details>")[0]
    .split("\n")
    .filter((line) => line.startsWith("| "))
    .slice(2)
    .map((line) => line.split(" | ").slice(1, 3)) ?? [];

// 工程检查 设计图与职责表一致性
test("一级模块和二级模块在职责表中使用完整名称", () => {
  assert.ok(moduleRows.length, "缺少模块职责表");
  for (const [parent, child] of moduleRows) {
    assert.match(parent, /^.+模块$/);
    if (child !== "—") assert.match(child, /^.+模块$/);
  }
});

// 工程检查 设计图与职责表一致性
test("详细设计按功能分列数据流图与控制流图，总览可直达各图", () => {
  const modules = new Set(moduleRows.map(([parent, child]) => (child === "—" ? parent : child)));
  const index = read(root + "design.md")
    .split("### 数据流图与控制流图\n")[1]
    ?.split("\n## ")[0];
  assert.ok(index, "缺少功能图索引");
  const files = globSync(root + "02-详细设计/*.md");
  assert.ok(files.length, "缺少详细设计分册");
  for (const file of files) {
    const path = file.replaceAll("\\", "/").slice(root.length);
    const [header, ...sections] = read(file).split(/^## /m);
    const group = header.split("\n")[0].slice(2);
    const table = index.split(`<summary>${group}</summary>`)[1]?.split("</details>")[0];
    assert.ok(table, group + " 缺少分册图表索引");
    assert.ok(sections.length, path);
    for (const section of sections) {
      const name = section.split("\n")[0];
      const rows = table.split("\n").filter((line) => line.startsWith("| " + name + " |"));
      const charts = diagrams(section);
      const lines = section.split("\n");
      assert.ok(charts.length > 0 && charts.length % 2 === 0, name + " 缺少配对的功能图");
      assert.equal(rows.length, charts.length / 2, name + " 索引行与图对数量不符");
      for (const [i, { code, line }] of charts.entries()) {
        const columns = rows[Math.floor(i / 2)].split("|");
        const before = lines.slice(0, line - 1);
        const heading = before.findLastIndex((s) => /^#{3,6} /.test(s));
        const title = before[heading]?.match(/^#{3,6} (.+)$/)?.[1];
        const data = i % 2 === 0;
        assert.ok(title?.endsWith(data ? "数据流图" : "控制流图"), name + " 图前缺少类型标题");
        const prose = before
          .slice(heading + 1)
          .join("\n")
          .trim();
        assert.ok(prose && !/^```|^~~~/m.test(prose), title + " 缺少独立的图前说明");
        const owners = [...prose.matchAll(/\*\*([^*\n]+模块)\*\*/g)];
        if (data) assert.ok(owners.length, title + " 未说明负责模块");
        for (const [, owner] of owners) assert.ok(modules.has(owner), owner + " 未列入职责表");
        assert.ok(columns[data ? 2 : 3]?.includes(`(${path}#${title})`), title + " 缺少直达链接");
        if (data) {
          assert.match(code, /^flowchart /, title);
          assert.match(code, /^\s*%% ariadra:dataflow$/m, title + " 未纳入模块引用检查");
          const participants = new Map(
            [...code.matchAll(/(\w+)\["([^"]+)"\]/g)].map(([, id, label]) => [id, label]),
          );
          const labels = new Set(participants.values());
          for (const [, owner] of owners) assert.ok(labels.has(owner), title + " 未画出 " + owner);
          for (const label of labels) assert.ok(modules.has(label), title + " 未定义模块 " + label);
          const transfers = [
            ...code.matchAll(/^\s*(\w+)(?:\["[^"]+"\])?\s*-->\|[^|]+\|\s*(\w+)/gm),
          ];
          assert.ok(
            transfers.some(
              ([, from, to]) => from !== to && participants.has(from) && participants.has(to),
            ),
            title + " 未画出模块间的数据传递",
          );
          assert.doesNotMatch(code, /[{}]/, title + " 包含控制判断");
          const edges = code.split("\n").filter((line) => line.includes("-->"));
          assert.ok(edges.length, title);
          for (const edge of edges) assert.match(edge, /-->\|[^|]+\|/, title + " 缺少数据标注");
        }
      }
    }
  }
});

// 工程检查 设计图与职责表一致性
test("使用编辑器依赖的 Mermaid 逐图解析设计分册", async (t) => {
  const editor = createRequire(new URL("../../../packages/editor/package.json", import.meta.url));
  const load = (name) => import(pathToFileURL(editor.resolve(name)));
  const { Window } = await load("happy-dom");
  const window = new Window({
    settings: {
      disableJavaScriptEvaluation: true,
      disableJavaScriptFileLoading: true,
      disableCSSFileLoading: true,
    },
  });
  globalThis.window = window;
  globalThis.document = window.document;
  try {
    const { default: mermaid } = await load("mermaid");
    mermaid.initialize({ startOnLoad: false, securityLevel: "strict" });
    let count = 0;
    const failures = [];
    for (const path of globSync(root + "**/*.md").sort()) {
      const text = read(path);
      const blocks = diagrams(text);
      assert.equal(
        blocks.length,
        [...text.matchAll(/^ {0,3}(?:`{3,}|~{3,})mermaid\s*$/gm)].length,
        path + " 图形围栏不完整",
      );
      for (const { code, line } of blocks) {
        try {
          await mermaid.parse(code);
          count++;
        } catch (error) {
          failures.push(path + ":" + line + " " + error.message);
        }
      }
    }
    assert.deepEqual(failures, []);
    assert.ok(count > 0, "未发现设计图");
    t.diagnostic("通过语法检查的设计图共 " + count + " 张");
  } finally {
    delete globalThis.window;
    delete globalThis.document;
    await window.happyDOM.close();
  }
});
