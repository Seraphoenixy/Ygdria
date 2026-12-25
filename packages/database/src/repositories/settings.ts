import { type SqliteDatabase } from "../connection.js";
import { recordChange } from "../sync-change-log.js";

export function isAuthInitialized(sqlite: SqliteDatabase): boolean {
  return Boolean(sqlite.prepare("SELECT 1 FROM settings WHERE key='auth_srp_verifier'").get());
}

export function readSetting(sqlite: SqliteDatabase, key: string): string | null {
  const row = sqlite.prepare("SELECT value FROM settings WHERE key=?").get(key) as
    { value?: string } | undefined;
  return row?.value ?? null;
}

export function writeSetting(
  sqlite: SqliteDatabase,
  key: string,
  value: string,
  timestamp: number,
): void {
  const previous = sqlite
    .prepare("SELECT value,updated_at updatedAt FROM settings WHERE key=?")
    .get(key) as { value: string; updatedAt: number } | undefined;
  if (previous?.value === value && previous.updatedAt >= timestamp) return;
  sqlite
    .prepare(
      "INSERT INTO settings (key,value,updated_at) VALUES (?,?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value,updated_at=excluded.updated_at",
    )
    .run(key, value, timestamp);
  // Authentication and protected-session records are local security state,
  // never replication data. Recording them would expose their values through
  // /sync/changes and let a peer later replay an overwrite via /sync/push.
  if (!isSensitiveSettingKey(key)) recordChange(sqlite, "setting", key, "updated");
}

export function deleteSetting(sqlite: SqliteDatabase, key: string): void {
  if (sqlite.prepare("DELETE FROM settings WHERE key=?").run(key).changes) {
    if (!isSensitiveSettingKey(key)) recordChange(sqlite, "setting", key, "deleted");
  }
}

import type { AccessStore } from "@ygdria/application/ports";
import { isSensitiveSettingKey } from "@ygdria/domain";
import { encodeCiphertextContent } from "../content-codec.js";
import { rawContentHash } from "../content-hash.js";

export function accessStore(sqlite: SqliteDatabase): AccessStore {
  return {
    probe: () => sqlite.prepare("SELECT 1").get(),
    initialized: () => isAuthInitialized(sqlite),
    read: (key) => readSetting(sqlite, key),
    write: (key, value, time) => writeSetting(sqlite, key, value, time),
    remove: (key) => deleteSetting(sqlite, key),
    run: (operation) => sqlite.transaction(operation)(),
    protectedIds: () =>
      sqlite.prepare("SELECT id FROM notes WHERE is_protected=1").pluck().all() as string[],
    replaceCiphertext(id, version, ciphertext, time) {
      const { data, codec, size } = encodeCiphertextContent(ciphertext);
      const changed =
        sqlite
          .prepare(
            "UPDATE notes SET content_data=?,content_codec=?,content_size=?,content_hash=?,version=version+1,updated_at=MAX(updated_at+1,?) WHERE id=? AND version=? AND is_protected=1",
          )
          .run(data, codec, size, rawContentHash(ciphertext), time, id, version).changes === 1;
      if (changed) recordChange(sqlite, "note", id, "updated", time);
      return changed;
    },
  };
}
