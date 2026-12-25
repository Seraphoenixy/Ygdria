// 安装版在加载业务模块和获取单实例锁之前选择入口。
const { app } = require("electron");
const { statSync } = require("node:fs");
const args = process.argv.slice(app.isPackaged ? 1 : 2);
const reader = args.some((arg) => {
  if (arg === "--reader") return true;
  if (arg.startsWith("-")) return false;
  if (/\.(md|markdown)$/i.test(arg)) return true;
  try {
    return statSync(arg, { throwIfNoEntry: false })?.isFile();
  } catch {
    return false;
  }
});

if (reader) require(app.isPackaged ? "./out/reader/main.cjs" : "../reader/out/main.cjs");
else require("./out/main/main.cjs");
