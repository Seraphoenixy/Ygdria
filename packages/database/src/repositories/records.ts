import type { RecordRepository } from "@ygdria/application/ports";
import type { SqliteDatabase } from "../connection.js";
import { noteRecords } from "./note-records.js";
import { treeRecords } from "./tree-records.js";
import { historyRecords } from "./history-records.js";
import { reconciliationRecords } from "./reconciliation-records.js";
import { externalRecords } from "./external-records.js";
import { attachmentRecords } from "./attachment-records.js";

export function recordRepository(sqlite: SqliteDatabase): RecordRepository {
  return {
    ...noteRecords(sqlite),
    ...treeRecords(sqlite),
    ...historyRecords(sqlite),
    ...reconciliationRecords(sqlite),
    ...externalRecords(sqlite),
    ...attachmentRecords(sqlite),
  };
}
