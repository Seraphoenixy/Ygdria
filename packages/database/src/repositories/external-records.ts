import type { ExternalRecords } from "@ygdria/application/ports";
import type { SqliteDatabase } from "../connection.js";

export function externalRecords(sqlite: SqliteDatabase): ExternalRecords {
  return {
    pruneReceipts: (before) =>
      sqlite.prepare("DELETE FROM etapi_receipts WHERE created_at<?").run(before),
    receipt: (scope, key) =>
      sqlite
        .prepare("SELECT request_hash,result_json FROM etapi_receipts WHERE scope=? AND key=?")
        .get(scope, key) as { request_hash: string; result_json: string } | undefined,
    saveReceipt: ({ scope, key, hash, result, createdAt }) =>
      sqlite
        .prepare("INSERT INTO etapi_receipts VALUES (?,?,?,?,?)")
        .run(scope, key, hash, result, createdAt),
  };
}
