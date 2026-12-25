import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";

export function standaloneConfigPath() {
  return resolve(homedir(), ".config", "ygdria", "ygdria.ini");
}

export function parseIni(raw: string) {
  const result = new Map<string, string>();
  let section = "";
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith(";") || line.startsWith("#")) continue;
    const heading = /^\[([^\]]+)]$/.exec(line);
    if (heading) {
      section = heading[1]!.trim().toLowerCase();
      continue;
    }
    const separator = line.indexOf("=");
    if (separator < 1) continue;
    result.set(
      `${section}.${line.slice(0, separator).trim().toLowerCase()}`,
      line.slice(separator + 1).trim(),
    );
  }
  return result;
}

export function standaloneDatabasePath(ini?: Map<string, string>): string {
  return (
    ini?.get("storage.database_url") || resolve(homedir(), ".local", "share", "ygdria", "ygdria.db")
  );
}

/** 备份命令不创建配置。显式指定路径时可选择桌面知识库。 */
export function backupDatabasePath(override?: string, config = standaloneConfigPath()): string {
  const filename =
    override?.trim() ||
    standaloneDatabasePath(parseIni(existsSync(config) ? readFileSync(config, "utf8") : ""));
  if (filename === ":memory:") throw new Error("Backup requires a database file");
  return resolve(filename);
}
