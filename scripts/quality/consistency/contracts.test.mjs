import assert from "node:assert/strict";
import { channel } from "node:diagnostics_channel";
import { globSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";
import { createRequire } from "node:module";
import test from "node:test";
import { buildApp } from "../../../apps/server/src/host/index.ts";
import { PUBLIC_API_PATHS } from "../../../apps/server/src/http/auth-hook.ts";
import {
  DEFAULT_PROTECTED_SESSION_TIMEOUT_MS,
  MAX_ATTACHMENT_BYTES,
} from "../../../apps/server/src/http/errors.ts";
import { ProtectedClientSession } from "../../../packages/client-core/src/protection/client-crypto.ts";
import { remoteRoute } from "../../../apps/desktop/src/remote/remote-proxy.ts";
import { createServer } from "../../../apps/mcp/src/index.ts";
import { readSettings } from "../../../apps/web/src/settings/settingsStore.ts";
import { noteSearchQuerySchema } from "../../../packages/contracts/src/index.ts";
import {
  createDatabase,
  applyMigrations,
  verifySchema,
  readRetentionPolicy,
} from "../../../packages/database/src/index.ts";
import * as schema from "../../../packages/database/src/schema.ts";

function read(path) {
  return readFileSync(path, "utf8").replaceAll("\r\n", "\n");
}
const windows = read("docs/requirements/01-Windows端.md");
const mobile = read("docs/requirements/02-移动端.md");
const linux = read("docs/requirements/03-Linux端.md");
const design = read("docs/design/03-专项设计/3.1-接口设计.md");
const storage = read("docs/design/03-专项设计/3.2-数据设计.md");
const config = read("docs/design/03-专项设计/3.3-配置设计.md");

function rowSet(label, rows) {
  assert.ok(rows.length, label + " 未提取到条目");
  const values = new Set();
  for (const row of rows) {
    assert.ok(!values.has(row), label + " 重复条目 " + row);
    values.add(row);
  }
  return values;
}

function compare(label, actual, expected) {
  const missing = [...expected].filter((k) => !actual.has(k));
  const extra = [...actual].filter((k) => !expected.has(k));
  assert.deepEqual(
    { missing, extra },
    { missing: [], extra: [] },
    label + " 缺少 " + JSON.stringify(missing) + "，多出 " + JSON.stringify(extra),
  );
}

// 工程检查 工程契约校验
test("各设计分册可从总入口到达并能返回", () => {
  const index = read("docs/design/design.md");
  const chapters = index.split(/^## /m).slice(1);
  assert.deepEqual(
    chapters.map((section) => section.split("\n")[0]),
    ["架构设计", "详细设计", "专项设计"],
  );
  const targets = new Set([...index.matchAll(/\]\(([^)#]+\.md)(?:#[^)]*)?\)/g)].map((m) => m[1]));
  for (const file of globSync("docs/design/**/*.md")) {
    const relative = file.replaceAll("\\", "/").slice("docs/design/".length);
    if (relative === "design.md") continue;
    assert.ok(targets.has(relative), "设计总入口缺少 " + relative);
    const [group, name] = relative.split("/");
    const section = chapters.find((s) => s.startsWith(group.slice(3) + "\n"));
    assert.ok(
      section?.split("<details>")[0].includes("](" + relative + ")"),
      relative + " 未在所属章节直接列出",
    );
    assert.ok(
      read(file).startsWith("# " + name.slice(0, -3).replace("-", " ") + "\n"),
      relative + " 标题与文件名不符",
    );
    const back = "../".repeat(relative.split("/").length - 1) + "design.md";
    assert.ok(read(file).includes("](" + back + ")"), relative + " 缺少总入口链接");
  }
});

// 工程检查 工程契约校验
test("项目结构树逐级列出源码目录，分支编号与文字说明一一对应", () => {
  const section = read("docs/design/01-架构设计/1.3-工程结构与部署.md")
    .split("### 源码目录\n")[1]
    ?.split("\n### ")[0];
  assert.ok(section, "缺少源码目录");
  const trees = [...section.matchAll(/^```text\n([\s\S]*?)\n^```$/gm)];
  assert.equal(trees.length, 1, "源码目录应包含一棵完整的项目结构树");
  const [root, ...lines] = trees[0][1].split("\n");
  assert.match(root, /^Ygdria\/\s{2,}\S/);
  const documented = new Set();
  const branches = [];
  const parents = [""];
  for (const line of lines) {
    const row = /^((?:│  |   )*(?:├─ |└─ ))(\S+)\s{2,}(\S.*)$/.exec(line);
    assert.ok(row, "目录条目缺少名称或职责说明 " + line);
    const [, indent, name, description] = row;
    const depth = indent.length / 3;
    assert.ok(depth <= parents.length, "缺少父目录 " + line);
    parents.length = depth;
    assert.match(name, /^[^/、]+\/?$/, "子目录需逐级单列 " + line);
    assert.doesNotMatch(description, /\/、/, "职责说明中合写了目录 " + line);
    const path = parents.join("") + name;
    assert.equal(statSync(path).isDirectory(), name.endsWith("/"), path);
    if (!name.endsWith("/")) continue;
    assert.ok(!documented.has(path), "目录重复 " + path);
    documented.add(path);
    const parent = parents.join("");
    if (
      parent === "apps/" ||
      parent === "packages/" ||
      (depth === 1 && !["apps/", "packages/"].includes(name))
    ) {
      const id = String(branches.length + 1).padStart(2, "0");
      const prefix = `[${id}] `;
      assert.ok(
        description.startsWith(prefix) && description.slice(prefix.length).trim(),
        "分支缺少编号或职责 " + path,
      );
      branches.push([id, path]);
    }
    parents.push(name);
  }
  const notes = [...section.matchAll(/^\*\*\[(\d+)\] `([^`\n]+\/)`\*\*\s+\S/gm)].map(
    ([, id, path]) => [id, path],
  );
  assert.deepEqual(notes, branches, "分支说明的编号、路径和顺序须与项目结构树一致");
  const entries = globSync(["apps/*/src/**", "packages/*/src/**"], { withFileTypes: true });
  for (const entry of entries.filter((e) => e.isDirectory())) {
    const dir = relative(".", join(entry.parentPath, entry.name)).replaceAll("\\", "/") + "/";
    assert.ok(documented.has(dir), "源码目录未说明 " + dir);
  }
});

function cells(text, column) {
  return text
    .split("\n")
    .filter((line) => line.trimStart().startsWith("|"))
    .map(
      (line) =>
        line
          .trim()
          .slice(1)
          .split(/(?<!\\)\|/)
          [column]?.trim() ?? "",
    );
}
function literals(text) {
  return [...text.matchAll(/\x60([^\x60]+)\x60/g)].map((m) => m[1]);
}
function endpoints(text) {
  return cells(text, 0)
    .flatMap(literals)
    .filter((x) => /^[A-Z]+ \//.test(x));
}
function clause(text, id) {
  const line = text.split("\n").find((l) => l.startsWith("REQ-" + id + "　"));
  assert.ok(line, "缺少 REQ-" + id);
  return line;
}

// 订阅实际注册过程。内存库禁用维护定时器，实例不监听任何端口。
async function registered(site) {
  const rows = [];
  const init = channel("fastify.initialization");
  function watch({ fastify }) {
    fastify.addHook("onRoute", ({ method, url }) => {
      if (method !== "HEAD" && method !== "OPTIONS" && url !== "/" && !url.includes("*"))
        rows.push(method + " " + url);
    });
  }
  init.subscribe(watch);
  let app;
  try {
    app = buildApp({
      databaseUrl: ":memory:",
      enableDeviceAuth: site,
      enableEtapi: !site,
      maintenanceIntervalMs: 0,
      webDist: ".ariadra/no-static-assets",
    });
    await app.ready();
    return rowSet(site ? "独立服务" : "桌面服务", rows);
  } finally {
    init.unsubscribe(watch);
    await app?.close();
  }
}

// REQ-105、REQ-119、REQ-142、REQ-148、REQ-200
test("两个宿主的实际 HTTP 注册与需求、接口设计双向一致", async () => {
  const desktop = await registered(false);
  const standalone = await registered(true);
  const site = rowSet("Linux 端接口", endpoints(linux));
  const inputs = rowSet(
    "ETAPI 请求",
    endpoints(windows.split("REQ-119　")[0]).filter((x) => x.includes(" /etapi/")),
  );
  const outputs = rowSet(
    "ETAPI 响应",
    endpoints(windows.split("REQ-119　")[1]).filter((x) => x.includes(" /etapi/")),
  );
  compare("ETAPI 请求和响应表", outputs, inputs);
  const access = literals(clause(windows, "148")).filter((v) => v.includes(" /api/"));
  const local = [...literals(clause(windows, "142")), ...literals(clause(windows, "200"))].filter(
    (v) => v.startsWith("POST /api/"),
  );
  assert.equal(local.length, 2);
  // 站点也注册两条仅本机可用的路由，以明确返回 403。
  const open = linux
    .split("\n")
    .filter((line) => line.startsWith("| ") && line.includes("公开访问"))
    .flatMap((line) => endpoints(line))
    .map((route) => route.split(" ")[1]);
  compare("公开 API 与 Linux 端需求", PUBLIC_API_PATHS, rowSet("公开访问", open));
  compare("独立服务与 Linux 端需求", standalone, new Set([...site, ...local]));
  compare("桌面服务与本机接口需求", desktop, new Set([...standalone, ...access, ...inputs]));
  assert.equal(value(design, /下列 (\d+) 条业务路由/, "接口设计"), desktop.union(standalone).size);
  compare(
    "接口设计与实际注册",
    rowSet("接口索引", endpoints(design)),
    new Set([...desktop, ...standalone]),
  );
});

// 工程检查 接口设计路由索引
test("路由索引分组与实际注册文件一致", () => {
  const groups = design.split(/^### /m).slice(1);
  const located = [];
  for (const group of groups) {
    const heading = /^\[([a-z-]+\.ts)\]\((?:\.\.\/){3}(apps\/server\/src\/http\/routes\/\1)\)/.exec(
      group,
    );
    if (!heading) continue;
    const file = heading[2];
    const tree = ts.createSourceFile(file, read(file), ts.ScriptTarget.Latest);
    const registrations = [];
    function visit(node) {
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
        const method = node.expression.name.text.toUpperCase();
        const path = node.arguments[0];
        if (
          /^(GET|POST|PATCH|PUT|DELETE)$/.test(method) &&
          path &&
          ts.isStringLiteralLike(path) &&
          /^\/(api|etapi)\//.test(path.text)
        )
          registrations.push(method + " " + path.text);
      }
      ts.forEachChild(node, visit);
    }
    visit(tree);
    compare(file, rowSet(file, registrations), rowSet("接口分组 " + file, endpoints(group)));
    located.push(...registrations);
  }
  compare("接口分组覆盖", rowSet("注册文件", located), new Set(endpoints(design)));
});

// REQ-063、REQ-200、REQ-203、REQ-205
test("桌面远端代理的可用方法、路径和公开范围符合 Windows 需求及同步设计", async () => {
  const requirements = rowSet(
    "Windows 远端接口",
    endpoints(windows).filter((x) => x.includes(" /api/")),
  );
  const publicRoutes = new Set(
    endpoints(windows.split("REQ-204　")[0]).filter((x) => x.includes(" /api/")),
  );
  const sync = read("docs/design/02-详细设计/2.6-远端与同步.md");
  const table = sync.split("| 操作和凭据 | GET | POST |")[1]?.split("\n\n")[0];
  assert.ok(table, "同步设计缺少代理方法表");
  const declared = rowSet(
    "桌面代理设计",
    ["GET", "POST"].flatMap((verb, i) =>
      cells(table, i + 1)
        .flatMap(literals)
        .map((x) => verb + " /api/v1" + x),
    ),
  );
  compare("桌面代理设计与 Windows 端需求", declared, requirements);
  const observed = new Set();
  for (const route of await registered(false)) {
    const [method, path] = route.split(" ");
    let allowed;
    try {
      allowed = remoteRoute(
        "https://site.example",
        method,
        path.replace(/:\w+/g, (s) => (s === ":hash" ? "sha256:" + "a".repeat(64) : "example")),
      );
    } catch (error) {
      assert.match(error.message, /not allowed/);
      continue;
    }
    observed.add(route);
    assert.equal(allowed.publicAccess, publicRoutes.has(route), route + " 公开访问范围");
  }
  compare("桌面代理与 Windows 端需求", observed, requirements);
});

// REQ-094
test("MCP 内存握手返回的工具与需求、设计、接入说明一致", async () => {
  const sdk = createRequire(new URL("../../../apps/mcp/package.json", import.meta.url));
  const { Client } = sdk("@modelcontextprotocol/sdk/client/index.js");
  const { InMemoryTransport } = sdk("@modelcontextprotocol/sdk/inMemory.js");
  const client = new Client({ name: "contract-check", version: "1" });
  const server = createServer({ baseUrl: "http://127.0.0.1:4318" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  try {
    await server.connect(b);
    await client.connect(a);
    const { tools } = await client.listTools();
    const names = rowSet(
      "MCP 实际注册",
      tools.map((t) => t.name),
    );
    const batch = clause(windows, "089");
    const min = value(batch, /接受 (\d+) 至/, "MCP 批次下限");
    const max = value(batch, /至 (\d+) 项/, "MCP 批次上限");
    for (const name of rowSet("MCP 批量约束", literals(batch))) {
      const tool = tools.find((t) => t.name === name);
      assert.ok(tool, "批量工具未注册 " + name);
      const list = Object.values(tool.inputSchema.properties).find((s) => s.type === "array");
      assert.deepEqual([list?.minItems, list?.maxItems], [min, max], name + " 批量上限与下限");
    }
    const toolNames = (text) =>
      cells(text, 0)
        .flatMap(literals)
        .filter((x) => /^[a-z]+_[a-z_]+$/.test(x));
    for (const [label, text] of [
      ["Windows MCP 需求", windows.split("REQ-094　")[1]?.split("REQ-089　")[0]],
      ["外部访问设计", read("docs/design/02-详细设计/2.7-导入导出与外部访问.md")],
      ["MCP 接入说明", read("apps/mcp/README.md")],
    ]) {
      assert.ok(text, label + " 未找到");
      compare(label, rowSet(label, toolNames(text)), names);
    }
  } finally {
    await client.close();
    await server.close();
  }
});

// 工程检查 工程契约校验
test("空库迁移结构、Drizzle 模型与数据设计一致，重复迁移保持版本", () => {
  const { sqlite } = createDatabase(":memory:");
  try {
    applyMigrations(sqlite);
    const history = () =>
      sqlite.prepare("SELECT version,checksum FROM schema_migrations ORDER BY version").all();
    const versions = history();
    applyMigrations(sqlite);
    verifySchema(sqlite);
    assert.deepEqual(history(), versions);
    const documented = [
      ...storage
        .split("## 数据库升级")
        .at(-1)
        .matchAll(/v(\d+)/g),
    ].map((m) => Number(m[1]));
    assert.equal(Math.max(...documented), versions.at(-1).version, "数据设计中的最新迁移版本");
    const actual = sqlite
      .prepare(
        "SELECT name FROM pragma_table_list WHERE schema='main' AND type IN ('table','virtual') AND name NOT LIKE 'sqlite_%'",
      )
      .pluck()
      .all();
    const objects = storage.split("| 权威对象或投影 |")[1]?.split("\n\n")[0];
    assert.ok(objects, "缺少数据对象表");
    compare(
      "数据设计与 SQLite 业务表",
      rowSet("数据设计", cells(objects, 0).flatMap(literals)),
      new Set(actual),
    );
    const orm = createRequire(new URL("../../../packages/database/package.json", import.meta.url));
    const { getTableConfig } = orm("drizzle-orm/sqlite-core");
    for (const table of Object.values(schema)) {
      const { name, columns } = getTableConfig(table);
      const fields = sqlite.prepare("SELECT name,type FROM pragma_table_info(?)").all(name);
      compare(
        name + " 的 Drizzle 与实际列",
        new Set(columns.map((c) => c.name + " " + c.getSQLType().toLowerCase())),
        new Set(fields.map((c) => c.name + " " + c.type.toLowerCase())),
      );
    }
    assert.deepEqual(sqlite.pragma("foreign_key_check"), []);
    assert.equal(sqlite.pragma("quick_check", { simple: true }), "ok");
  } finally {
    sqlite.close();
  }
});

function value(text, pattern, label) {
  const match = pattern.exec(text);
  assert.ok(match, label + " 未找到数值或单位");
  return Number(match[1].replaceAll(",", ""));
}
function configValue(key, unit) {
  const row = config.split("\n").find((l) => l.startsWith("| `" + key + "`"));
  assert.ok(row, "配置设计缺少 " + key);
  return value(row, new RegExp("(?:缺省|默认|默认值) ([0-9,]+)" + (unit ? " " + unit : "")), key);
}
// REQ-014、REQ-034、REQ-115、REQ-127、REQ-130、REQ-133、REQ-160、REQ-165、REQ-180、REQ-184、REQ-194、REQ-196、REQ-197、REQ-210
test("各端设置、配置设计和新库的保留策略及保护期限一致", () => {
  const { sqlite } = createDatabase(":memory:");
  try {
    applyMigrations(sqlite);
    const policy = readRetentionPolicy(sqlite),
      settings = readSettings();
    const days = configValue("trashRetentionDays", "天");
    const limit = configValue("revisionLimit", "");
    const minutes = configValue("revisionIntervalMinutes", "分钟");
    const idle = configValue("protected_session_timeout_ms", "毫秒");
    assert.equal(new ProtectedClientSession().timeoutMs, idle);
    assert.equal(DEFAULT_PROTECTED_SESSION_TIMEOUT_MS, idle);
    assert.equal(value(clause(windows, "127"), /保留 (\d+) 天/, "桌面回收站"), days);
    assert.equal(value(clause(linux, "197"), /保留 (\d+) 天/, "站点回收站"), days);
    for (const [text, id] of [
      [windows, "014"],
      [linux, "196"],
      [mobile, "180"],
    ])
      assert.equal(value(clause(text, id), /默认(?:保留)? (\d+) 条/, "修订条数 " + id), limit);
    assert.equal(value(clause(windows, "130"), /默认 (\d+) 分钟/, "快照间隔"), minutes);
    assert.equal(
      value(windows, /上传使用 .+?上限 (\d+) MiB/, "附件上传") * 1024 * 1024,
      MAX_ATTACHMENT_BYTES,
    );
    assert.equal(policy.trashRetentionMs, days * 86400000);
    assert.equal(policy.revisionLimit, limit);
    assert.equal(settings.trashRetentionDays, days);
    assert.equal(settings.trashRetentionUnit, "days");
    assert.equal(settings.revisionLimit, limit);
    assert.equal(settings.revisionIntervalMinutes, minutes);
    assert.equal(settings.revisionIntervalUnit, "minutes");
    assert.equal(
      settings.syncConnectionTimeoutSeconds,
      configValue("syncConnectionTimeoutSeconds", "秒"),
    );
    for (const [label, text] of [
      ["Windows", windows],
      ["移动", mobile],
      ["Linux", linux],
    ]) {
      const setting = text.split(/^##### [\d.]+ 设置页$/m)[1];
      assert.ok(setting, label + " 未找到设置页约束");
      assert.equal(value(setting, /回收站保留期限（默认 (\d+) 天/, label), days, label);
      assert.equal(value(setting, /修订上限（默认 (\d+)/, label), limit, label);
      assert.equal(value(setting, /快照间隔（默认 (\d+) 分钟/, label), minutes, label);
      assert.equal(
        value(setting, /闲置锁定时间（整数分钟，最小 1，默认 (\d+)/, label) * 60000,
        idle,
        label,
      );
    }
  } finally {
    sqlite.close();
  }
});

// REQ-104
test("检索契约在需求上下界接纳输入并拒绝越界值", () => {
  const search = linux.split("REQ-104　")[1]?.split("下表列出")[0];
  assert.ok(search, "缺少检索参数范围");
  for (const key of ["limit", "offset"]) {
    const row = search.split("\n").find((l) => l.includes("`" + key + "`"));
    assert.ok(row, key);
    const min = value(row, /\| ([\d,]+) 至/, key);
    const max = value(row, /至 ([\d,]+) 的整数/, key);
    for (const v of [min - 1, min, max, max + 1, 1.5])
      assert.equal(
        noteSearchQuerySchema.safeParse({ [key]: v }).success,
        Number.isInteger(v) && v >= min && v <= max,
        key + "=" + v,
      );
  }
  const max = value(search, /关键词 \| 最多 (\d+) 个字符/, "关键词");
  for (const len of [max, max + 1])
    assert.equal(noteSearchQuerySchema.safeParse({ q: "x".repeat(len) }).success, len === max);
});

// 工程检查 工程契约校验
test("检查拒绝丢失、额外、重复和空清单", () => {
  const expected = new Set(["GET /a", "POST /b"]);
  for (const sample of [["GET /a"], [...expected, "POST /c"], ["GET /a", "GET /a"], []])
    assert.throws(() => compare("接口", rowSet("接口", sample), expected), assert.AssertionError);
});
