/**
 * Versioned schema migration system.
 *
 * Each migration is an immutable, ordered step identified by its version.
 * The `schema_migrations` table tracks which versions have been applied and
 * their checksums. The runner applies pending migrations in order within a
 * single transaction, records the result, and verifies that previously
 * applied migrations have not been tampered with.
 *
 * New migrations MUST be appended to the end of the `MIGRATIONS` array.
 * Never modify an existing migration after it has been released.
 */

import type Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { encodeDocumentContent, type ContentCodec } from "../content-codec.js";
import {
  readNoteLinkTargets,
  registerAttachmentExtractor,
  rebuildAttachmentReferences,
} from "../projections/note-links.js";
import { installHanIndex, registerHanTokenizer } from "../projections/han-index.js";
import {
  SYSTEM_ROOT_NOTE_ID,
  SYSTEM_ROOT_PLACEMENT_ID,
  SYSTEM_TRASH_NOTE_ID,
  SYSTEM_TRASH_PLACEMENT_ID,
  CALENDAR_NOTE_ID,
  CALENDAR_PLACEMENT_ID,
} from "@ygdria/contracts";

const emptyDocument = '{"type":"doc","content":[{"type":"paragraph"}]}';

// ---------------------------------------------------------------------------
// Migration definitions
// ---------------------------------------------------------------------------

export type Migration = {
  version: number;
  description: string;
  /**
   * Immutable release fingerprint. Do not derive this from Function#toString:
   * bundlers legitimately rewrite function source between development and
   * packaged Electron builds.
   */
  checksum: string;
  up: (sqlite: Database.Database) => void;
};

// 早期桌面构建已经登记此 v26。保留原始版本记录，由 v27 统一表结构。
const TRASH_CHECK_V26 = {
  description: "记录当前知识库上次完成回收站检查的时间",
  checksum: "be347f4fad731c1c",
};

type MigrationRecord = Pick<Migration, "description" | "checksum">;

function matchesMigration(migration: Migration, record: MigrationRecord) {
  return (
    record.checksum === migration.checksum ||
    (migration.version === 26 &&
      record.checksum === TRASH_CHECK_V26.checksum &&
      record.description === TRASH_CHECK_V26.description)
  );
}

function assertPolicyLayout(sqlite: Database.Database, trashCheck: boolean) {
  const expected = new Set([
    "id",
    "revision_limit",
    "trash_retention_ms",
    ...(trashCheck ? ["last_trash_check_at", "attachment_retention_ms"] : ["last_daily_cleanup_at"]),
  ]);
  const columns = sqlite.pragma("table_info(maintenance_policy)") as Array<{
    name: string;
    type: string;
  }>;
  if (
    columns.length !== expected.size ||
    columns.some((column) => !expected.has(column.name) || column.type.toUpperCase() !== "INTEGER")
  ) {
    throw new Error("Unexpected maintenance_policy layout for recorded migration");
  }
}

const STABLE_CHECKSUMS = {
  11: "d516b6e2f7184560",
  12: "3c7a91be40d2f815",
  13: "f0a1b2c3d4e5f607",
  14: "9a8b7c6d5e4f3210",
  15: "c3f8a91d7e2645b0",
} as const;

/**
 * The change-log id that the *next* logged mutation will receive.
 *
 * `sync_change_log.id` is AUTOINCREMENT, so the next id is one past the
 * high-water mark recorded in `sqlite_sequence` — which, unlike `MAX(id)`,
 * survives pruning of the log itself. The `MAX(id)` term is kept as a floor so
 * the expression stays correct on databases whose sequence row is missing.
 *
 * A tombstone stamped with this value can only be considered acknowledged once
 * a peer's cursor has reached the position where the deletion would have been
 * recorded, which is what makes tombstone pruning safe rather than time-based.
 */
export const NEXT_CHANGE_LOG_ID_SQL =
  "(SELECT MAX(COALESCE((SELECT seq FROM sqlite_sequence WHERE name='sync_change_log'),0),COALESCE((SELECT MAX(id) FROM sync_change_log),0))+1)";

const MIGRATIONS: Migration[] = [
  {
    version: 11,
    description: "Restrict note types to text and code",
    checksum: STABLE_CHECKSUMS[11],
    up(sqlite) {
      // v11 is now the supported baseline; fresh databases are created directly
      // from the current schema instead of replaying retired migrations.
      const hasNotes = Boolean(
        sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='notes'").get(),
      );
      if (!hasNotes) bootstrapV11(sqlite);
      // The original SQLite CHECK constraint cannot be narrowed in place
      // without rebuilding a table referenced by several foreign keys. These
      // triggers are the authoritative write boundary for both fresh and
      // upgraded databases.
      sqlite.exec(`
        DROP TRIGGER IF EXISTS notes_type_valid_on_insert;
        DROP TRIGGER IF EXISTS notes_type_valid_on_update;
        CREATE TRIGGER notes_type_valid_on_insert
        BEFORE INSERT ON notes
        WHEN NEW.type NOT IN ('text', 'code')
        BEGIN SELECT RAISE(ABORT, 'Invalid note type'); END;
        CREATE TRIGGER notes_type_valid_on_update
        BEFORE UPDATE OF type ON notes
        WHEN NEW.type NOT IN ('text', 'code')
        BEGIN SELECT RAISE(ABORT, 'Invalid note type'); END;
      `);
    },
  },
  // Version 12: make replication metadata prunable without weakening any of
  // the guarantees built on top of it.
  //
  //   * sync_cursors.last_active_at distinguishes a peer that is merely idle
  //     between syncs from one that has genuinely stopped participating. Only
  //     the latter stops holding back pruning, and its cursor is dropped so the
  //     next sync restarts from the snapshot baseline instead of resuming from
  //     a position whose log entries no longer exist.
  //   * sync_tombstones.change_log_id records the change-log position that
  //     carried the deletion. A tombstone becomes prunable only after every
  //     still-active peer has advanced past that boundary, so anti-resurrection
  //     is never traded away for disk space.
  {
    version: 12,
    description:
      "Track peer activity and tombstone acknowledgement boundaries for safe sync pruning",
    checksum: STABLE_CHECKSUMS[12],
    up(sqlite) {
      const cursorColumns = new Set(
        (sqlite.prepare("PRAGMA table_info(sync_cursors)").all() as { name: string }[]).map(
          (c) => c.name,
        ),
      );
      if (!cursorColumns.has("last_active_at")) {
        sqlite.exec("ALTER TABLE sync_cursors ADD COLUMN last_active_at integer");
      }
      // Existing peers are credited with their last successful advance so an
      // upgrade never retroactively expires a device that is still in use.
      sqlite.exec(
        "UPDATE sync_cursors SET last_active_at=advanced_at WHERE last_active_at IS NULL",
      );

      const tombstoneColumns = new Set(
        (sqlite.prepare("PRAGMA table_info(sync_tombstones)").all() as { name: string }[]).map(
          (c) => c.name,
        ),
      );
      if (!tombstoneColumns.has("change_log_id")) {
        sqlite.exec("ALTER TABLE sync_tombstones ADD COLUMN change_log_id integer");
      }
      // Prefer the real deletion entry when it is still in the log. Otherwise
      // fall back to the current head, which is deliberately pessimistic: the
      // tombstone then waits for every peer to catch up to "now".
      sqlite.exec(`
        UPDATE sync_tombstones SET change_log_id = COALESCE(
          (SELECT MAX(l.id) FROM sync_change_log l
            WHERE l.entity_type=sync_tombstones.entity_type
              AND l.entity_id=sync_tombstones.entity_id
              AND l.change_kind='deleted'),
          ${NEXT_CHANGE_LOG_ID_SQL}
        ) WHERE change_log_id IS NULL;
        CREATE INDEX IF NOT EXISTS sync_cursors_last_active_idx ON sync_cursors(last_active_at);
        CREATE INDEX IF NOT EXISTS sync_tombstones_boundary_idx ON sync_tombstones(change_log_id,deleted_at);
        CREATE INDEX IF NOT EXISTS storage_cleanup_jobs_completed_idx ON storage_cleanup_jobs(completed_at);
      `);

      installSyncTombstoneBoundaries(sqlite);
    },
  },
  // Version 13: persist the "must re-baseline" state for peers that go silent.
  //
  //   * Peer expiry no longer loses the peer's identity: instead of only
  //     deleting the cursor, the server records the peer in
  //     `sync_rebaseline_required`. The cursor is still dropped so nothing is
  //     pruned on the stale position, but the gate survives and is enforced on
  //     every subsequent incremental pull/push.
  //   * A gated peer may only rebuild from `/api/v1/sync/snapshot`. When it
  //     confirms its cursor via `/api/v1/sync/advance`, the gate row is removed
  //     and a fresh, active cursor is re-established.
  //   * Because a gated peer can never resume incrementally, it cannot
  //     resurrect a permanently deleted entity, so tombstone pruning is safe to
  //     run once every remaining peer is behind the gate.
  {
    version: 13,
    description: "Track peers that must re-baseline from the snapshot after going silent",
    checksum: STABLE_CHECKSUMS[13],
    up(sqlite) {
      sqlite.exec(`
        CREATE TABLE IF NOT EXISTS sync_rebaseline_required (
          peer_id text primary key,
          reason text not null,
          created_at integer not null
        );
        CREATE INDEX IF NOT EXISTS sync_rebaseline_required_created_idx
          ON sync_rebaseline_required(created_at);
      `);
    },
  },
  // Version 14: a gate is only released after the server itself observed the
  // last page of a snapshot. This prevents a stale client from forging an
  // /advance request and immediately resuming incremental writes.
  {
    version: 14,
    description: "Require a completed snapshot before a gated peer can resume sync",
    checksum: STABLE_CHECKSUMS[14],
    up(sqlite) {
      const columns = new Set(
        (
          sqlite.prepare("PRAGMA table_info(sync_rebaseline_required)").all() as { name: string }[]
        ).map((c) => c.name),
      );
      if (!columns.has("snapshot_max_change_id"))
        sqlite.exec(
          "ALTER TABLE sync_rebaseline_required ADD COLUMN snapshot_max_change_id integer",
        );
    },
  },
  // Version 15: project internal body links (noteReference nodes) into a
  // note_links table so graph/backlink reads stop decoding every stored
  // document. Targets have no foreign key: links may dangle, readers join
  // notes when they need only live ones. Rows are backfilled here once; the
  // domain and sync write paths maintain the table transactionally.
  {
    version: 15,
    description: "Project internal note links into a note_links table",
    checksum: STABLE_CHECKSUMS[15],
    up(sqlite) {
      sqlite.exec(`
        CREATE TABLE IF NOT EXISTS note_links (
          note_id text not null references notes(id) on delete cascade,
          target_note_id text not null,
          primary key (note_id, target_note_id)
        );
        CREATE INDEX IF NOT EXISTS note_links_target_idx ON note_links(target_note_id);
      `);
      const rows = sqlite
        .prepare(
          "SELECT id, content_data contentData, content_codec contentCodec FROM notes WHERE is_protected=0 AND type<>'code'",
        )
        .all() as Array<{ id: string; contentData: Buffer; contentCodec: ContentCodec }>;
      const insert = sqlite.prepare(
        "INSERT OR IGNORE INTO note_links (note_id,target_note_id) VALUES (?,?)",
      );
      for (const row of rows)
        for (const target of readNoteLinkTargets(row.contentData, row.contentCodec))
          insert.run(row.id, target);
    },
  },
  {
    version: 16,
    description: "Persist local ETAPI idempotency receipts",
    checksum: "8a371fc20b649de1",
    up(sqlite) {
      sqlite.exec(`CREATE TABLE IF NOT EXISTS etapi_receipts (
        scope text not null, key text not null, request_hash text not null,
        result_json text not null, created_at integer not null,
        primary key (scope,key)
      ); CREATE INDEX IF NOT EXISTS etapi_receipts_created_idx ON etapi_receipts(created_at);`);
    },
  },
  // Version 17 was used by an unreleased provenance-table draft. Keep its number
  // free so databases that tried that draft can still run this migration.
  {
    version: 18,
    description: "Recover permanent note tombstones from retained sync history",
    checksum: "51b8ac5f2947d06e",
    up(sqlite) {
      sqlite.exec(`
        INSERT INTO sync_tombstones (entity_type, entity_id, deleted_at, change_log_id)
        SELECT 'note', l.entity_id, l.created_at, l.id
        FROM sync_change_log l
        JOIN (
          SELECT entity_id, MAX(id) id FROM sync_change_log
          WHERE entity_type='note' GROUP BY entity_id
        ) latest ON latest.id=l.id
        WHERE l.change_kind='deleted'
          AND NOT EXISTS (SELECT 1 FROM notes WHERE id=l.entity_id)
        ON CONFLICT (entity_type, entity_id) DO UPDATE SET
          deleted_at=MAX(sync_tombstones.deleted_at, excluded.deleted_at),
          change_log_id=excluded.change_log_id;
      `);
    },
  },
  {
    version: 19,
    description: "Persist server retention policy and actual peer progress",
    checksum: "f6b7a91ce245d803",
    up(sqlite) {
      sqlite.exec(`
        CREATE TABLE IF NOT EXISTS maintenance_policy (
          id integer primary key CHECK(id=1),
          revision_limit integer not null DEFAULT 3 CHECK(revision_limit>=-1),
          trash_retention_ms integer not null DEFAULT 604800000 CHECK(trash_retention_ms>=0),
          attachment_retention_ms integer not null DEFAULT 0 CHECK(attachment_retention_ms>=0)
        );
        INSERT OR IGNORE INTO maintenance_policy(id,revision_limit,trash_retention_ms)
        SELECT 1,
          CASE WHEN EXISTS(SELECT 1 FROM revisions) OR EXISTS(SELECT 1 FROM notes WHERE id NOT IN ('${SYSTEM_ROOT_NOTE_ID}','${SYSTEM_TRASH_NOTE_ID}','${CALENDAR_NOTE_ID}')) THEN -1 ELSE 3 END,
          CASE WHEN EXISTS(SELECT 1 FROM notes WHERE deleted_at IS NOT NULL) THEN 0 ELSE 604800000 END;
        CREATE TABLE IF NOT EXISTS sync_peer_objects (
          peer_id text not null, entity_id text not null,
          primary key(peer_id,entity_id)
        );
        CREATE TABLE IF NOT EXISTS sync_metadata_state (
          id integer primary key CHECK(id=1), tombstones_pruned integer not null DEFAULT 0
        );
        INSERT OR IGNORE INTO sync_metadata_state(id) VALUES(1);
        INSERT OR IGNORE INTO sync_peer_objects(peer_id,entity_id)
        SELECT substr(c.peer_id,4),n.id FROM sync_cursors c CROSS JOIN notes n
        WHERE c.peer_id LIKE 'in:%' AND NOT EXISTS (
          SELECT 1 FROM sync_change_log l
          WHERE l.entity_type='note' AND l.entity_id=n.id AND l.change_kind='created'
            AND l.id>COALESCE((SELECT last_advance_id FROM sync_cursors WHERE peer_id='out:'||substr(c.peer_id,4)),0)
        );
      `);
      const columns = new Set(
        (sqlite.prepare("PRAGMA table_info(sync_cursors)").all() as { name: string }[]).map(
          (c) => c.name,
        ),
      );
      if (!columns.has("last_progress_at"))
        sqlite.exec("ALTER TABLE sync_cursors ADD COLUMN last_progress_at integer");
      sqlite.exec(
        "UPDATE sync_cursors SET last_progress_at=advanced_at WHERE last_progress_at IS NULL",
      );
    },
  },
  {
    version: 20,
    description: "Track compaction generations and unacknowledged recovery identities",
    checksum: "e4d23c1879a60fb5",
    up(sqlite) {
      const peerColumns = new Set(
        (sqlite.prepare("PRAGMA table_info(sync_peer_objects)").all() as { name: string }[]).map(
          (column) => column.name,
        ),
      );
      if (!peerColumns.has("pending_generation"))
        sqlite.exec("ALTER TABLE sync_peer_objects ADD COLUMN pending_generation integer");
      const stateColumns = new Set(
        (sqlite.prepare("PRAGMA table_info(sync_metadata_state)").all() as { name: string }[]).map(
          (column) => column.name,
        ),
      );
      if (!stateColumns.has("generation"))
        sqlite.exec(
          "ALTER TABLE sync_metadata_state ADD COLUMN generation integer not null DEFAULT 0",
        );
      sqlite.exec(
        "UPDATE sync_metadata_state SET generation=1 WHERE tombstones_pruned=1 AND generation=0",
      );
    },
  },
  {
    version: 21,
    description: "Delete permanent-deletion tombstones immediately",
    checksum: "8e93c4a6d21f0b57",
    up(sqlite) {
      sqlite.exec(`
        DROP TRIGGER IF EXISTS sync_tombstone_placement_delete;
        DROP TRIGGER IF EXISTS sync_tombstone_note_delete;
        DROP TRIGGER IF EXISTS sync_tombstone_relation_delete;
        DROP TRIGGER IF EXISTS sync_tombstone_attachment_delete;
        DROP TRIGGER IF EXISTS sync_tombstone_setting_delete;
        UPDATE sync_metadata_state SET tombstones_pruned=1,generation=generation+1
          WHERE id=1 AND EXISTS(SELECT 1 FROM sync_tombstones);
        DELETE FROM sync_tombstones;
      `);
    },
  },
  {
    version: 22,
    description: "Persist a database-specific key for sync cursor receipts",
    checksum: "20628a4b9e19be3d",
    up(sqlite) {
      const columns = sqlite.prepare("PRAGMA table_info(sync_metadata_state)").all() as {
        name: string;
      }[];
      if (!columns.some((column) => column.name === "receipt_key"))
        sqlite.exec("ALTER TABLE sync_metadata_state ADD COLUMN receipt_key BLOB");
      sqlite.exec("UPDATE sync_metadata_state SET receipt_key=randomblob(32) WHERE receipt_key IS NULL");
    },
  },
  {
    version: 23,
    description: "Retire custom relations and keep body links as the association index",
    checksum: "b7e08c35ad09f4a2",
    up(sqlite) {
      // Archive legacy rows without foreign keys so future note deletions cannot alter them.
      const legacy = sqlite.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='relations'").get();
      if (legacy && sqlite.prepare("SELECT 1 FROM relations LIMIT 1").get()) {
        sqlite.exec("CREATE TABLE legacy_relations_v22 AS SELECT * FROM relations");
      }
      sqlite.exec(`
        DROP TABLE IF EXISTS relations;
        DELETE FROM sync_change_log WHERE entity_type='relation';
      `);
    },
  },
  {
    version: 24,
    description: "Track push origin key on sync change log entries to skip self-echo pulls",
    checksum: "d4f1a8c2e9037b51",
    up(sqlite) {
      const columns = sqlite.prepare("PRAGMA table_info(sync_change_log)").all() as {
        name: string;
      }[];
      if (!columns.some((column) => column.name === "source_key"))
        sqlite.exec("ALTER TABLE sync_change_log ADD COLUMN source_key text");
    },
  },
  {
    version: 25,
    description: "Index adjacent Han pairs for substring search",
    checksum: "fd823108cae67d29",
    up: installHanIndex,
  },
  {
    version: 26,
    description: "按库记录每日清理时间，移除未引用附件保留期限",
    checksum: "6c55668e24ea33f1",
    up(sqlite) {
      sqlite.exec(`
        ALTER TABLE maintenance_policy DROP COLUMN attachment_retention_ms;
        ALTER TABLE maintenance_policy ADD COLUMN last_daily_cleanup_at integer;
      `);
    },
  },
  {
    version: 27,
    description: "统一两种 v26 的每日清理记录并保留维护策略",
    checksum: "4e13f1c7957d10fb",
    up(sqlite) {
      const trashCheck =
        sqlite.prepare("SELECT checksum FROM schema_migrations WHERE version=26").pluck().get() ===
        TRASH_CHECK_V26.checksum;
      assertPolicyLayout(sqlite, trashCheck);
      if (!trashCheck) return;
      sqlite.exec(`
        ALTER TABLE maintenance_policy RENAME COLUMN last_trash_check_at TO last_daily_cleanup_at;
        ALTER TABLE maintenance_policy DROP COLUMN attachment_retention_ms;
      `);
    },
  },
  {
    version: 28,
    description: "记录修订格式与回收站原位置，清除受保护笔记的普通修订",
    checksum: "ee609e9d94181a47",
    up(sqlite) {
      const columns = sqlite.pragma("table_info(revisions)") as Array<{ name: string }>;
      if (!columns.some((column) => column.name === "note_type"))
        sqlite.exec(
          "ALTER TABLE revisions ADD COLUMN note_type TEXT CHECK(note_type IN ('text','code'))",
        );
      if (!columns.some((column) => column.name === "code_language"))
        sqlite.exec("ALTER TABLE revisions ADD COLUMN code_language TEXT");
      sqlite.exec(`
        INSERT INTO sync_change_log(entity_type,entity_id,change_kind,created_at)
        SELECT 'revision',id,'deleted',CAST(unixepoch('subsec')*1000 AS INTEGER)
        FROM revisions WHERE note_id IN (SELECT id FROM notes WHERE is_protected=1);
        DELETE FROM revisions WHERE note_id IN (SELECT id FROM notes WHERE is_protected=1);
        CREATE TABLE IF NOT EXISTS trash_origins (
          note_id TEXT PRIMARY KEY REFERENCES notes(id) ON DELETE CASCADE,
          placements_json TEXT NOT NULL
        );
        CREATE TRIGGER IF NOT EXISTS clear_restored_origins AFTER UPDATE OF deleted_at ON notes
          WHEN OLD.deleted_at IS NOT NULL AND NEW.deleted_at IS NULL
          BEGIN DELETE FROM trash_origins WHERE note_id=NEW.id; END;
        INSERT OR IGNORE INTO trash_origins(note_id,placements_json)
        SELECT n.id, (SELECT json_group_array(json(p.value))
          FROM json_each(d.snapshot_json,'$.placements') p WHERE json_extract(p.value,'$.noteId')=n.id)
        FROM placement_deletions d JOIN json_each(
          CASE WHEN json_valid(d.snapshot_json) THEN d.snapshot_json ELSE '{}' END,
          '$.autoTrashedNoteIds') a JOIN notes n ON n.id=a.value
        WHERE d.undone_at IS NULL AND n.deleted_at IS NOT NULL
        ORDER BY d.created_at DESC,d.rowid DESC;
      `);
    },
  },
  {
    version: 29,
    description: "按当前富文本正文维护附件引用反向索引",
    checksum: "a81fc3ad00cec720",
    up(sqlite) {
      sqlite.exec(`
        CREATE TABLE IF NOT EXISTS note_attachments (
          note_id TEXT NOT NULL REFERENCES notes(id) ON DELETE CASCADE,
          attachment_id TEXT NOT NULL,
          PRIMARY KEY(note_id,attachment_id)
        ) WITHOUT ROWID;
        CREATE INDEX IF NOT EXISTS note_attachments_reverse ON note_attachments(attachment_id,note_id);
        CREATE TRIGGER IF NOT EXISTS note_attachments_insert AFTER INSERT ON notes
        WHEN NEW.type='text' AND NEW.is_protected=0
        BEGIN
          INSERT INTO note_attachments SELECT NEW.id,value
          FROM json_each(ygdria_attachment_ids(NEW.content_data,NEW.content_codec));
        END;
        CREATE TRIGGER IF NOT EXISTS note_attachments_update AFTER UPDATE OF content_data,content_codec,type,is_protected ON notes
        BEGIN
          DELETE FROM note_attachments WHERE note_id=NEW.id;
          INSERT INTO note_attachments SELECT NEW.id,value
          FROM json_each(ygdria_attachment_ids(NEW.content_data,NEW.content_codec))
          WHERE NEW.type='text' AND NEW.is_protected=0;
        END;
      `);
      rebuildAttachmentReferences(sqlite);
    },
  },
];

/** The supported migration history begins at v11. Older migration records are
 * intentionally ignored because the product no longer supports databases
 * older than that baseline. */

// ---------------------------------------------------------------------------
// Migration runner
// ---------------------------------------------------------------------------

/**
 * Apply all pending migrations. Safe to call on every startup.
 * Idempotent: previously applied migrations are skipped.
 * Throws if a previously applied migration's checksum has changed (tamper detection).
 */
export function applyMigrations(sqlite: Database.Database): void {
  registerHanTokenizer(sqlite);
  registerAttachmentExtractor(sqlite);
  // Ensure the migration tracking table exists first.
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version integer primary key,
      description text not null,
      checksum text not null,
      applied_at integer not null
    )
  `);
  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS migration_integrity_metadata (
      key text primary key,
      value text not null
    )
  `);
  // Verify already-applied migrations before applying pending work.
  for (const migration of MIGRATIONS) {
    const checksum = migration.checksum;

    const existing = sqlite
      .prepare("SELECT description, checksum FROM schema_migrations WHERE version=?")
      .get(migration.version) as MigrationRecord | undefined;

    if (existing) {
      if (!matchesMigration(migration, existing)) {
        throw new Error(
          `Migration v${migration.version} ("${migration.description}") checksum mismatch: ` +
            `expected ${checksum}, got ${existing.checksum}. The migration has been modified.`,
        );
      }
      continue; // Already applied and verified.
    }

    // Apply the migration in a transaction so it's atomic.
    sqlite.transaction(() => {
      migration.up(sqlite);
      sqlite
        .prepare(
          "INSERT INTO schema_migrations (version, description, checksum, applied_at) VALUES (?,?,?,?)",
        )
        .run(migration.version, migration.description, checksum, Date.now());
    })();
  }
  sqlite
    .prepare(
      "INSERT INTO migration_integrity_metadata (key,value) VALUES ('checksum_format','stable-v1') ON CONFLICT(key) DO UPDATE SET value=excluded.value",
    )
    .run();
}

// ---------------------------------------------------------------------------
// Migration helpers
// ---------------------------------------------------------------------------

/** Current schema for a new database. v11 is the oldest supported baseline. */
function bootstrapV11(sqlite: Database.Database) {
  sqlite.pragma("secure_delete=ON");
  sqlite.exec(`
    CREATE TABLE notes (id text primary key, title text not null, type text not null default 'text' check (type in ('text','code')), content_data blob not null, content_codec text not null check (content_codec in ('identity','zstd-v1','ciphertext-v1')), content_size integer not null, content_hash text not null, plain_text text not null, is_protected integer not null default 0, properties_json text not null default '{}', version integer not null default 1, deleted_at integer, archived_at integer, created_at integer not null, updated_at integer not null);
    CREATE TABLE settings (key text primary key, value text not null, updated_at integer not null);
    CREATE TABLE placements (id text primary key, note_id text not null references notes(id) on delete cascade, parent_placement_id text references placements(id) on delete cascade, position integer not null, created_at integer not null, updated_at integer not null, check (parent_placement_id is null or parent_placement_id <> id));
    CREATE TABLE relations (id text primary key, source_note_id text not null references notes(id) on delete cascade, relation_type text not null, target_note_id text not null references notes(id) on delete cascade, created_at integer not null);
    CREATE TABLE revisions (id text primary key, note_id text not null references notes(id) on delete cascade, content_data blob not null, content_codec text not null check (content_codec in ('identity','zstd-v1')), content_hash text not null, created_at integer not null);
    CREATE TABLE attachments (id text primary key, filename text not null, mime_type text not null, size integer not null, storage_key text not null unique, content_hash text not null, created_at integer not null);
    CREATE TABLE storage_cleanup_jobs (id text primary key, storage_key text not null unique, reason text not null, attempts integer not null default 0, last_error text, created_at integer not null, completed_at integer);
    CREATE TABLE placement_deletions (id text primary key, snapshot_json text not null, created_at integer not null, undone_at integer);
    CREATE TABLE sync_cursors (peer_id text primary key, last_advance_id integer not null default 0, advanced_at integer not null, last_active_at integer);
    CREATE TABLE sync_change_log (id integer primary key autoincrement, entity_type text not null, entity_id text not null, change_kind text not null check (change_kind in ('created','updated','deleted')), created_at integer not null);
    CREATE TABLE sync_tombstones (entity_type text not null, entity_id text not null, deleted_at integer not null, change_log_id integer, primary key(entity_type,entity_id));
    CREATE TABLE placement_order_versions (parent_placement_id text primary key references placements(id) on delete cascade, updated_at integer not null);
    CREATE VIRTUAL TABLE notes_fts USING fts5(title, plain_text, properties_json, content='notes', content_rowid='rowid');
    CREATE INDEX placements_parent_idx ON placements(parent_placement_id,position);
    CREATE INDEX placements_note_idx ON placements(note_id);
    CREATE INDEX notes_protected_updated_idx ON notes(is_protected,updated_at DESC);
    CREATE INDEX notes_protected_archived_idx ON notes(is_protected,archived_at);
    CREATE INDEX notes_deleted_at_idx ON notes(deleted_at);
    CREATE TABLE note_links (note_id text not null references notes(id) on delete cascade, target_note_id text not null, primary key (note_id, target_note_id));
    CREATE INDEX relations_target_idx ON relations(target_note_id);
    CREATE UNIQUE INDEX relations_unique ON relations(source_note_id,relation_type,target_note_id);
    CREATE INDEX note_links_target_idx ON note_links(target_note_id);
    CREATE INDEX revisions_note_idx ON revisions(note_id,created_at);
    CREATE INDEX attachments_content_hash_idx ON attachments(content_hash);
    CREATE INDEX storage_cleanup_jobs_pending_idx ON storage_cleanup_jobs(completed_at,created_at);
    CREATE INDEX storage_cleanup_jobs_completed_idx ON storage_cleanup_jobs(completed_at);
    CREATE INDEX placement_deletions_active_idx ON placement_deletions(undone_at,created_at);
    CREATE INDEX sync_change_log_order_idx ON sync_change_log(id);
    CREATE INDEX sync_change_log_entity_idx ON sync_change_log(entity_type,entity_id);
    CREATE INDEX sync_cursors_last_active_idx ON sync_cursors(last_active_at);
    CREATE INDEX sync_tombstones_boundary_idx ON sync_tombstones(change_log_id,deleted_at);
  `);
  installSystemTree(sqlite);
  installSyncTombstoneBoundaries(sqlite);
  const timestamp = Date.now();
  sqlite
    .prepare("INSERT INTO settings (key,value,updated_at) VALUES (?,?,?)")
    .run("content_schema_version", "1", timestamp);
  sqlite
    .prepare(
      "INSERT INTO sync_change_log (entity_type,entity_id,change_kind,created_at) VALUES ('setting','content_schema_version','updated',?)",
    )
    .run(timestamp);
}

/**
 * Re-create the tombstone-writing triggers so each tombstone also records the
 * change-log position that carries its deletion.
 *
 * v12 replaces the baseline definitions in place, so a freshly created
 * database and an upgraded one converge on the same trigger definitions.
 *
 * The recorded boundary is the id the deletion's own change-log row will take.
 * A peer whose cursor has reached it has necessarily consumed the deletion, so
 * the tombstone is no longer needed to stop that peer from resurrecting the
 * entity. Deleting and re-creating an entity resets the boundary, because the
 * insert trigger clears the tombstone and the next delete writes a fresh one.
 */
function installSyncTombstoneBoundaries(sqlite: Database.Database) {
  const deleteTrigger = (name: string, table: string, entityType: string, idColumn: string) => `
    DROP TRIGGER IF EXISTS ${name};
    CREATE TRIGGER ${name} AFTER DELETE ON ${table} BEGIN
      INSERT INTO sync_tombstones(entity_type,entity_id,deleted_at,change_log_id)
      VALUES ('${entityType}',OLD.${idColumn},CAST(strftime('%s','now') AS INTEGER)*1000,${NEXT_CHANGE_LOG_ID_SQL})
      ON CONFLICT(entity_type,entity_id) DO UPDATE SET deleted_at=excluded.deleted_at,change_log_id=excluded.change_log_id;
    END;
  `;
  sqlite.exec(
    [
      deleteTrigger("sync_tombstone_placement_delete", "placements", "placement", "id"),
      deleteTrigger("sync_tombstone_note_delete", "notes", "note", "id"),
      deleteTrigger("sync_tombstone_relation_delete", "relations", "relation", "id"),
      deleteTrigger("sync_tombstone_attachment_delete", "attachments", "attachment", "id"),
      deleteTrigger("sync_tombstone_setting_delete", "settings", "setting", "key"),
    ].join("\n"),
  );
}

function installSystemTree(sqlite: Database.Database) {
  sqlite.exec(`
    DROP TRIGGER IF EXISTS placements_require_parent_on_insert;
    DROP TRIGGER IF EXISTS placements_require_parent_on_update;
    DROP TRIGGER IF EXISTS placements_root_must_be_root_on_update;
    DROP TRIGGER IF EXISTS placements_prevent_cycle_on_update;
    DROP TRIGGER IF EXISTS placements_system_cannot_be_deleted;
    DROP TRIGGER IF EXISTS placements_system_cannot_be_moved;
    DROP TRIGGER IF EXISTS placements_system_notes_cannot_be_cloned;
  `);
  const t = Date.now();
  const rootContent = emptyDocument;
  sqlite
    .prepare(
      "INSERT OR IGNORE INTO notes (id,title,type,content_data,content_codec,content_size,content_hash,plain_text,properties_json,version,deleted_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
    )
    .run(
      SYSTEM_ROOT_NOTE_ID,
      "Root",
      "text",
      encodeDocumentContent(rootContent).data,
      "identity",
      Buffer.byteLength(rootContent),
      contentHash(rootContent),
      "",
      "{}",
      1,
      null,
      t,
      t,
    );
  sqlite.prepare("UPDATE notes SET deleted_at=NULL WHERE id=?").run(SYSTEM_ROOT_NOTE_ID);
  sqlite.prepare("UPDATE notes SET title=? WHERE id=?").run("Root", SYSTEM_ROOT_NOTE_ID);
  sqlite
    .prepare(
      "INSERT OR IGNORE INTO placements (id,note_id,parent_placement_id,position,created_at,updated_at) VALUES (?,?,?,?,?,?)",
    )
    .run(SYSTEM_ROOT_PLACEMENT_ID, SYSTEM_ROOT_NOTE_ID, null, 0, t, t);
  sqlite
    .prepare(
      "INSERT OR IGNORE INTO notes (id,title,type,content_data,content_codec,content_size,content_hash,plain_text,properties_json,version,deleted_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
    )
    .run(
      SYSTEM_TRASH_NOTE_ID,
      "回收站",
      "text",
      encodeDocumentContent(rootContent).data,
      "identity",
      Buffer.byteLength(rootContent),
      contentHash(rootContent),
      "",
      "{}",
      1,
      null,
      t,
      t,
    );
  sqlite
    .prepare(
      "INSERT OR IGNORE INTO placements (id,note_id,parent_placement_id,position,created_at,updated_at) VALUES (?,?,?,?,?,?)",
    )
    .run(SYSTEM_TRASH_PLACEMENT_ID, SYSTEM_TRASH_NOTE_ID, SYSTEM_ROOT_PLACEMENT_ID, -1, t, t);
  sqlite
    .prepare(
      "INSERT OR IGNORE INTO notes (id,title,type,content_data,content_codec,content_size,content_hash,plain_text,properties_json,version,deleted_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)",
    )
    .run(
      CALENDAR_NOTE_ID,
      "日历",
      "text",
      encodeDocumentContent(rootContent).data,
      "identity",
      Buffer.byteLength(rootContent),
      contentHash(rootContent),
      "",
      "{}",
      1,
      null,
      t,
      t,
    );
  sqlite
    .prepare(
      "INSERT OR IGNORE INTO placements (id,note_id,parent_placement_id,position,created_at,updated_at) VALUES (?,?,?,?,?,?)",
    )
    .run(CALENDAR_PLACEMENT_ID, CALENDAR_NOTE_ID, SYSTEM_ROOT_PLACEMENT_ID, -2, t, t);
  sqlite
    .prepare(
      "UPDATE placements SET parent_placement_id=NULL WHERE id=? AND parent_placement_id IS NOT NULL",
    )
    .run(SYSTEM_ROOT_PLACEMENT_ID);
  sqlite
    .prepare(
      "UPDATE placements SET parent_placement_id=? WHERE parent_placement_id IS NULL AND id<>?",
    )
    .run(SYSTEM_ROOT_PLACEMENT_ID, SYSTEM_ROOT_PLACEMENT_ID);
  sqlite.exec(`
    DROP TRIGGER IF EXISTS notes_type_valid_on_insert;
    DROP TRIGGER IF EXISTS notes_type_valid_on_update;
    CREATE TRIGGER IF NOT EXISTS notes_type_valid_on_insert
    BEFORE INSERT ON notes
    WHEN NEW.type NOT IN ('text', 'code')
    BEGIN SELECT RAISE(ABORT, 'Invalid note type'); END;
    CREATE TRIGGER IF NOT EXISTS notes_type_valid_on_update
    BEFORE UPDATE OF type ON notes
    WHEN NEW.type NOT IN ('text', 'code')
    BEGIN SELECT RAISE(ABORT, 'Invalid note type'); END;
    CREATE TRIGGER IF NOT EXISTS attachments_storage_key_valid_on_insert
    BEFORE INSERT ON attachments
    WHEN NEW.storage_key = ''
      OR NEW.storage_key NOT LIKE 'attachments/%'
      OR NEW.storage_key LIKE '/%'
      OR NEW.storage_key LIKE '%\\%'
      OR NEW.storage_key LIKE '%..%'
      OR NEW.storage_key GLOB '*[^a-z0-9/_-]*'
    BEGIN SELECT RAISE(ABORT, 'Invalid attachment storage key'); END;
    CREATE TRIGGER IF NOT EXISTS attachments_storage_key_valid_on_update
    BEFORE UPDATE OF storage_key ON attachments
    WHEN NEW.storage_key = ''
      OR NEW.storage_key NOT LIKE 'attachments/%'
      OR NEW.storage_key LIKE '/%'
      OR NEW.storage_key LIKE '%\\%'
      OR NEW.storage_key LIKE '%..%'
      OR NEW.storage_key GLOB '*[^a-z0-9/_-]*'
    BEGIN SELECT RAISE(ABORT, 'Invalid attachment storage key'); END;
    CREATE TRIGGER IF NOT EXISTS placements_require_parent_on_insert
    BEFORE INSERT ON placements
    WHEN NEW.id <> '${SYSTEM_ROOT_PLACEMENT_ID}' AND NEW.parent_placement_id IS NULL
    BEGIN SELECT RAISE(ABORT, 'Only the system root placement may have no parent'); END;
    CREATE TRIGGER IF NOT EXISTS placements_require_parent_on_update
    BEFORE UPDATE OF parent_placement_id ON placements
    WHEN NEW.id <> '${SYSTEM_ROOT_PLACEMENT_ID}' AND NEW.parent_placement_id IS NULL
    BEGIN SELECT RAISE(ABORT, 'Only the system root placement may have no parent'); END;
    CREATE TRIGGER IF NOT EXISTS placements_root_must_be_root_on_update
    BEFORE UPDATE OF parent_placement_id ON placements
    WHEN NEW.id = '${SYSTEM_ROOT_PLACEMENT_ID}' AND NEW.parent_placement_id IS NOT NULL
    BEGIN SELECT RAISE(ABORT, 'The system root placement cannot be moved'); END;
    CREATE TRIGGER IF NOT EXISTS placements_prevent_cycle_on_update
    BEFORE UPDATE OF parent_placement_id ON placements
    WHEN NEW.parent_placement_id IS NOT NULL
    BEGIN
      WITH RECURSIVE ancestors(id) AS (
        SELECT NEW.parent_placement_id
        UNION
        SELECT p.parent_placement_id FROM placements p JOIN ancestors a ON p.id=a.id
        WHERE p.parent_placement_id IS NOT NULL
      )
      SELECT CASE WHEN EXISTS (SELECT 1 FROM ancestors WHERE id=NEW.id)
        THEN RAISE(ABORT, 'A placement cannot be its own ancestor') END;
    END;
    CREATE TRIGGER IF NOT EXISTS placements_system_cannot_be_deleted
    BEFORE DELETE ON placements
    WHEN OLD.id IN ('${SYSTEM_ROOT_PLACEMENT_ID}', '${SYSTEM_TRASH_PLACEMENT_ID}', '${CALENDAR_PLACEMENT_ID}')
    BEGIN SELECT RAISE(ABORT, 'System placements cannot be deleted'); END;
    CREATE TRIGGER IF NOT EXISTS placements_system_cannot_be_moved
    BEFORE UPDATE OF note_id,parent_placement_id ON placements
    WHEN OLD.id IN ('${SYSTEM_ROOT_PLACEMENT_ID}', '${SYSTEM_TRASH_PLACEMENT_ID}', '${CALENDAR_PLACEMENT_ID}')
    BEGIN SELECT RAISE(ABORT, 'System placements cannot be moved'); END;
    CREATE TRIGGER IF NOT EXISTS placements_system_notes_cannot_be_cloned
    BEFORE INSERT ON placements
    WHEN (NEW.note_id = '${SYSTEM_ROOT_NOTE_ID}' AND NEW.id <> '${SYSTEM_ROOT_PLACEMENT_ID}')
      OR (NEW.note_id = '${SYSTEM_TRASH_NOTE_ID}' AND NEW.id <> '${SYSTEM_TRASH_PLACEMENT_ID}')
      OR (NEW.note_id = '${CALENDAR_NOTE_ID}' AND NEW.id <> '${CALENDAR_PLACEMENT_ID}')
    BEGIN SELECT RAISE(ABORT, 'System notes cannot be cloned'); END;
  `);
  sqlite.exec(`
    CREATE TRIGGER IF NOT EXISTS notes_fts_delete_on_note_delete
    BEFORE DELETE ON notes
    WHEN OLD.is_protected=0 AND OLD.deleted_at IS NULL
    BEGIN
      INSERT INTO notes_fts(notes_fts,rowid,title,plain_text,properties_json)
      VALUES ('delete',OLD.rowid,OLD.title,OLD.plain_text,OLD.properties_json);
    END;
  `);
}

function contentHash(contentJson: string) {
  try {
    return createHash("sha256")
      .update(stableJson(JSON.parse(contentJson)))
      .digest("hex");
  } catch {
    return createHash("sha256").update(contentJson).digest("hex");
  }
}

function stableJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(stableJson).join(",")}]`;
  if (value && typeof value === "object")
    return `{${Object.keys(value as Record<string, unknown>)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${stableJson((value as Record<string, unknown>)[key])}`)
      .join(",")}}`;
  return JSON.stringify(value);
}

export function verifySchema(sqlite: Database.Database) {
  const applied = sqlite.prepare(
    "SELECT description, checksum FROM schema_migrations WHERE version=?",
  );
  for (const migration of MIGRATIONS) {
    const record = applied.get(migration.version) as MigrationRecord | undefined;
    if (!record || !matchesMigration(migration, record))
      throw new Error(`Schema mismatch at migration v${migration.version}`);
  }
  const latest = sqlite.prepare("SELECT MAX(version) FROM schema_migrations").pluck().get();
  if (latest !== MIGRATIONS.at(-1)?.version) throw new Error("Unsupported database version");
}
