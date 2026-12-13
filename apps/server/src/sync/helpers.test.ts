import { describe, it, expect, vi, afterEach } from "vitest";
import {
  applyMigrations,
  createDatabase,
  getCoalescedChangesSince,
  recordChange,
} from "@ygdria/database";
import { NoteService, RelationService } from "@ygdria/domain";
import {
  CALENDAR_NOTE_ID,
  CALENDAR_PLACEMENT_ID,
  SYSTEM_ROOT_NOTE_ID,
  SYSTEM_ROOT_PLACEMENT_ID,
  SYSTEM_TRASH_NOTE_ID,
  SYSTEM_TRASH_PLACEMENT_ID,
} from "@ygdria/shared";
import {
  fullSnapshotChanges,
  applySyncChanges,
  attachmentIdsFromStoredContent,
  resolveChangeEntities,
} from "./helpers.js";

function freshDb() {
  const store = createDatabase(":memory:");
  applyMigrations(store.sqlite);
  return store;
}

describe("attachmentIdsFromStoredContent", () => {
  const IMAGE_ID = "11111111-1111-1111-1111-111111111111";
  const TEXT_ID = "22222222-2222-2222-2222-222222222222";
  const CODE_ID = "33333333-3333-3333-3333-333333333333";

  it("only recognizes attachment URLs from image nodes", () => {
    const document = {
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [{ type: "text", text: `Example: /api/v1/attachments/${TEXT_ID}` }],
        },
        { type: "codeBlock", content: [{ type: "text", text: `/api/v1/attachments/${CODE_ID}` }] },
        { type: "image", attrs: { src: `/api/v1/attachments/${IMAGE_ID}?download=1` } },
      ],
    };

    expect(
      attachmentIdsFromStoredContent(Buffer.from(JSON.stringify(document)), "identity"),
    ).toEqual([IMAGE_ID]);
  });
});

/** Drain A's sync change log into B via applySyncChanges, advancing a cursor. */
function sync(
  peerA: ReturnType<typeof freshDb>,
  peerB: ReturnType<typeof freshDb>,
  cursor: { id: number },
) {
  const raw = peerA.sqlite
    .prepare(
      "SELECT id,entity_type entityType,entity_id entityId,change_kind changeKind,created_at createdAt FROM sync_change_log WHERE id>? ORDER BY id",
    )
    .all(cursor.id) as Array<{
    id: number;
    entityType: string;
    entityId: string;
    changeKind: string;
    createdAt: number;
  }>;
  cursor.id = raw.reduce((m, c) => Math.max(m, c.id), cursor.id);
  // Resolve real entity snapshots (note bodies, etc.) the way the sync pull
  // endpoint does, so creations actually materialize on the receiver.
  const resolved = resolveChangeEntities(peerA.sqlite, "", raw, true);
  applySyncChanges(
    peerB.sqlite,
    resolved.map((c) => ({
      changeId: c.changeId,
      entityType: c.entityType,
      entityId: c.entityId,
      changeKind: c.changeKind,
      data: c.data,
      createdAt: c.createdAt,
    })),
    false,
  );
}

describe("cross-device purge propagation", () => {
  it("uses one calendar day when two desktops create it before syncing", () => {
    const peerA = freshDb();
    const peerB = freshDb();
    const dayA = new NoteService(peerA).ensureTodayNote();
    const dayB = new NoteService(peerB).ensureTodayNote();

    // Both peers were offline while creating the hierarchy. Stable calendar
    // IDs make their independently-created year/month/day nodes converge.
    expect(dayA.id).toBe(dayB.id);
    sync(peerA, peerB, { id: 0 });
    sync(peerB, peerA, { id: 0 });

    for (const peer of [peerA, peerB]) {
      const dayPlacements = peer.sqlite
        .prepare(
          "SELECT p.id FROM placements p JOIN notes n ON n.id=p.note_id WHERE p.note_id=? AND n.deleted_at IS NULL",
        )
        .all(dayA.id);
      expect(dayPlacements).toHaveLength(1);
    }
  });

  it("treats a repeated latest note snapshot as an idempotent sync retry", () => {
    const peerA = freshDb();
    const peerB = freshDb();
    const notesA = new NoteService(peerA);
    const note = notesA.create({ title: "Draft" });
    notesA.update(note.id, { title: "Saved", expectedVersion: note.version });

    // The raw log deliberately contains both the create and update rows. They
    // resolve to the same latest snapshot, as can happen with a retry from an
    // older peer or after an interrupted cursor advance.
    const raw = peerA.sqlite
      .prepare(
        "SELECT id,entity_type entityType,entity_id entityId,change_kind changeKind,created_at createdAt FROM sync_change_log WHERE entity_type='note' AND entity_id=? ORDER BY id",
      )
      .all(note.id) as Array<{
      id: number;
      entityType: string;
      entityId: string;
      changeKind: string;
      createdAt: number;
    }>;
    const resolved = resolveChangeEntities(peerA.sqlite, "", raw, true);
    const result = applySyncChanges(peerB.sqlite, resolved, false);

    expect(result.rejected).toEqual([]);
    expect(
      (peerB.sqlite.prepare("SELECT title FROM notes WHERE id=?").get(note.id) as { title: string })
        .title,
    ).toBe("Saved");
  });

  it("only reports older note snapshots that differ in user-visible state", () => {
    const source = freshDb();
    const destination = freshDb();
    const note = new NoteService(source).create({ title: "Shared note" });
    sync(source, destination, { id: 0 });
    destination.sqlite
      .prepare("UPDATE notes SET version=9,updated_at=updated_at+100,properties_json=? WHERE id=?")
      .run('{"tags":["shared"],"codeLanguage":"text"}', note.id);
    source.sqlite.prepare("UPDATE notes SET properties_json=? WHERE id=?")
      .run('{"codeLanguage":"text","tags":["shared"]}', note.id);
    const snapshot = resolveChangeEntities(source.sqlite, "", getCoalescedChangesSince(source.sqlite, 0))
      .find((change) => change.entityId === note.id && change.entityType === "note")!;

    expect(applySyncChanges(destination.sqlite, [snapshot], false)).toEqual({
      applied: 0, rejected: [],
    });
    expect(applySyncChanges(destination.sqlite, [
      { ...snapshot, data: { ...snapshot.data, title: "Different title" } },
    ], false).rejected).toMatchObject([{ entityId: note.id, localVersion: 9 }]);
    expect(applySyncChanges(destination.sqlite, [
      { ...snapshot, data: { ...snapshot.data, propertiesJson: '{"tags":["different"]}' } },
    ], false).rejected).toMatchObject([{ entityId: note.id, localVersion: 9 }]);
  });

  it("hard-deletes a locally-trashed note when the peer purges its trash", () => {
    const peerA = freshDb();
    const peerB = freshDb();
    const notesA = new NoteService(peerA);
    const cursor = { id: 0 };

    // Real incremental sync: A creates -> B gets it, A trashes -> B trashes it.
    const note = notesA.create({ title: "To be purged" });
    sync(peerA, peerB, cursor);
    notesA.remove(note.id);
    sync(peerA, peerB, cursor);

    // Sanity: B has the note in its trash.
    const before = peerB.sqlite
      .prepare("SELECT deleted_at deletedAt FROM notes WHERE id=?")
      .get(note.id) as { deletedAt: number | null };
    expect(before.deletedAt).not.toBeNull();

    // A purges its trash (now records the deletion in the sync log).
    notesA.purgeTrash();

    // B applies the purge and should hard-delete the already-trashed note so
    // the two databases stay consistent.
    sync(peerA, peerB, cursor);

    expect(peerB.sqlite.prepare("SELECT 1 FROM notes WHERE id=?").get(note.id)).toBeUndefined();
    expect(
      peerB.sqlite
        .prepare("SELECT 1 FROM placements WHERE note_id=? AND parent_placement_id=?")
        .get(note.id, SYSTEM_TRASH_PLACEMENT_ID),
    ).toBeUndefined();
  });

  it("keeps an active (restored) note recoverable instead of hard-deleting on a peer deletion", () => {
    const peerA = freshDb();
    const peerB = freshDb();
    const notesA = new NoteService(peerA);
    const notesB = new NoteService(peerB);
    const cursor = { id: 0 };

    const note = notesA.create({ title: "Conflict" });
    sync(peerA, peerB, cursor);
    notesA.remove(note.id);
    sync(peerA, peerB, cursor);

    // B restores the note so it is active locally.
    notesB.restore(note.id);
    // A purges its trash.
    notesA.purgeTrash();
    // B applies A's deletion of an active note: it should soft-delete (trash)
    // to stay recoverable, never silently hard-delete restored content.
    sync(peerA, peerB, cursor);

    const row = peerB.sqlite
      .prepare("SELECT deleted_at deletedAt FROM notes WHERE id=?")
      .get(note.id) as { deletedAt: number | null };
    expect(row).not.toBeUndefined();
    expect(row.deletedAt).not.toBeNull();
  });

  it("removes the trashed note's former tree positions on the peer", () => {
    const peerA = freshDb();
    const peerB = freshDb();
    const notesA = new NoteService(peerA);
    const cursor = { id: 0 };

    const note = notesA.create({ title: "Trashed note" });
    sync(peerA, peerB, cursor);

    // Before trashing, B holds exactly the note's original (root) placement.
    const beforeCount = (
      peerB.sqlite.prepare("SELECT COUNT(*) c FROM placements WHERE note_id=?").get(note.id) as {
        c: number;
      }
    ).c;
    expect(beforeCount).toBe(1);

    // A moves the note to the trash (which deletes its original placements).
    notesA.remove(note.id);
    sync(peerA, peerB, cursor);

    // B must have soft-deleted the note and created a trash placement, while the
    // former non-trash placement is gone so the two databases stay consistent.
    const deletedAt = (
      peerB.sqlite.prepare("SELECT deleted_at deletedAt FROM notes WHERE id=?").get(note.id) as {
        deletedAt: number | null;
      }
    ).deletedAt;
    expect(deletedAt).not.toBeNull();
    expect(
      peerB.sqlite
        .prepare("SELECT 1 FROM placements WHERE note_id=? AND parent_placement_id<>?")
        .get(note.id, SYSTEM_TRASH_PLACEMENT_ID),
    ).toBeUndefined();
    expect(
      peerB.sqlite
        .prepare("SELECT 1 FROM placements WHERE note_id=? AND parent_placement_id=?")
        .get(note.id, SYSTEM_TRASH_PLACEMENT_ID),
    ).toBeDefined();
  });

  it("restores a trashed note on the peer without leaving stale placements", () => {
    const peerA = freshDb();
    const peerB = freshDb();
    const notesA = new NoteService(peerA);
    const cursor = { id: 0 };

    const note = notesA.create({ title: "Restore me" });
    sync(peerA, peerB, cursor);
    notesA.remove(note.id);
    sync(peerA, peerB, cursor);

    // A restores the note locally.
    notesA.restore(note.id);
    sync(peerA, peerB, cursor);

    // B should converge to the restored state: note active (no trash placement)
    // and the original tree placement recreated, with no leftover trash entry.
    const row = peerB.sqlite
      .prepare("SELECT deleted_at deletedAt FROM notes WHERE id=?")
      .get(note.id) as { deletedAt: number | null };
    expect(row.deletedAt).toBeNull();
    expect(
      peerB.sqlite
        .prepare("SELECT 1 FROM placements WHERE note_id=? AND parent_placement_id<>?")
        .get(note.id, SYSTEM_TRASH_PLACEMENT_ID),
    ).toBeDefined();
    expect(
      peerB.sqlite
        .prepare("SELECT 1 FROM placements WHERE note_id=? AND parent_placement_id=?")
        .get(note.id, SYSTEM_TRASH_PLACEMENT_ID),
    ).toBeUndefined();
  });
});

describe("atomic sibling-order sync", () => {
  it("moves placements to a different parent on the peer", () => {
    const peerA = freshDb();
    const peerB = freshDb();
    const notesA = new NoteService(peerA);
    const cursor = { id: 0 };
    const parent = notesA.create({ title: "Parent" });
    const firstChild = notesA.create({ title: "First child" });
    const secondChild = notesA.create({ title: "Second child" });
    sync(peerA, peerB, cursor);
    const [parentPlacement, firstChildPlacement, secondChildPlacement] = [
      parent,
      firstChild,
      secondChild,
    ].map(
      (note) =>
        peerA.sqlite.prepare("SELECT id FROM placements WHERE note_id=?").get(note.id) as {
          id: string;
        },
    );

    notesA.movePlacements([firstChildPlacement.id, secondChildPlacement.id], parentPlacement.id, 0);
    sync(peerA, peerB, cursor);

    const children = peerB.sqlite
      .prepare(
        "SELECT id,parent_placement_id parentPlacementId,position FROM placements WHERE id IN (?,?) ORDER BY position",
      )
      .all(firstChildPlacement.id, secondChildPlacement.id);
    expect(children).toEqual([
      { id: firstChildPlacement.id, parentPlacementId: parentPlacement.id, position: 0 },
      { id: secondChildPlacement.id, parentPlacementId: parentPlacement.id, position: 1 },
    ]);
  });

  it("converges every sibling after a desktop-style reorder", () => {
    const peerA = freshDb();
    const peerB = freshDb();
    const notesA = new NoteService(peerA);
    const cursor = { id: 0 };
    const a = notesA.create({ title: "A" });
    const b = notesA.create({ title: "B" });
    const c = notesA.create({ title: "C" });
    sync(peerA, peerB, cursor);
    const cPlacement = peerA.sqlite
      .prepare("SELECT id FROM placements WHERE note_id=?")
      .get(c.id) as { id: string };

    notesA.movePlacement(cPlacement.id, SYSTEM_ROOT_PLACEMENT_ID, 0);
    sync(peerA, peerB, cursor);

    const order = (store: ReturnType<typeof freshDb>) =>
      store.sqlite
        .prepare(
          "SELECT note_id noteId FROM placements WHERE parent_placement_id=? AND note_id NOT IN (?,?,?) ORDER BY position,id",
        )
        .all(
          SYSTEM_ROOT_PLACEMENT_ID,
          SYSTEM_ROOT_NOTE_ID,
          SYSTEM_TRASH_NOTE_ID,
          CALENDAR_NOTE_ID,
        ) as Array<{ noteId: string }>;
    expect(order(peerB).map((row) => row.noteId)).toEqual(order(peerA).map((row) => row.noteId));
    expect(order(peerB).map((row) => row.noteId)).toEqual([c.id, a.id, b.id]);
  });
});

describe("cross-device attachment deletion", () => {
  const ORPHAN_ID = "22222222-2222-2222-2222-222222222222";
  const KEEP_ID = "11111111-1111-1111-1111-111111111111";

  function insertAttachment(store: ReturnType<typeof freshDb>, id: string, storageKey: string) {
    store.sqlite
      .prepare(
        "INSERT INTO attachments (id,filename,mime_type,size,storage_key,content_hash,created_at) VALUES (?,?,?,?,?,?,?)",
      )
      .run(id, "file.txt", "text/plain", 4, storageKey, `sha256:${id}`, Date.now());
  }

  it("drops an unreferenced attachment on the peer when an explicit deletion is synced", () => {
    const peerB = freshDb();
    insertAttachment(peerB, ORPHAN_ID, "attachments/orphan");

    applySyncChanges(
      peerB.sqlite,
      [
        {
          changeId: 1,
          entityType: "attachment",
          entityId: ORPHAN_ID,
          changeKind: "deleted",
          data: null,
          createdAt: Date.now(),
        },
      ],
      false,
    );

    // The peer reconciles the explicit deletion through reference-aware cleanup
    // and removes the now-orphaned metadata row so the two databases converge.
    expect(
      peerB.sqlite.prepare("SELECT 1 FROM attachments WHERE id=?").get(ORPHAN_ID),
    ).toBeUndefined();
  });

  it("queues attachment cleanup when a snapshot permanently deletes a trashed note", () => {
    const peer = freshDb();
    try {
      insertAttachment(peer, ORPHAN_ID, "attachments/orphan");
      const notes = new NoteService(peer);
      const note = notes.create({ title: "Attachment in trash" });
      notes.remove(note.id);
      const content = JSON.stringify({
        type: "doc",
        content: [{ type: "image", attrs: { src: `/api/v1/attachments/${ORPHAN_ID}` } }],
      });
      peer.sqlite
        .prepare("UPDATE notes SET content_data=?,content_codec='identity' WHERE id=?")
        .run(Buffer.from(content), note.id);
      applySyncChanges(
        peer.sqlite,
        [
          {
            changeId: 1,
            entityType: "note",
            entityId: note.id,
            changeKind: "deleted",
            data: null,
            createdAt: Date.now() + 1_000,
          },
        ],
        false,
      );
      expect(peer.sqlite.prepare("SELECT 1 FROM notes WHERE id=?").get(note.id)).toBeUndefined();
      expect(
        peer.sqlite.prepare("SELECT 1 FROM attachments WHERE id=?").get(ORPHAN_ID),
      ).toBeUndefined();
      expect(
        peer.sqlite
          .prepare("SELECT 1 FROM storage_cleanup_jobs WHERE storage_key=?")
          .get("attachments/orphan"),
      ).toBeDefined();
    } finally {
      peer.sqlite.close();
    }
  });

  it("retains a still-referenced attachment despite a peer deletion change", () => {
    const peerB = freshDb();
    const notesB = new NoteService(peerB);
    const note = notesB.create({ title: "Keeps its attachment" });
    insertAttachment(peerB, KEEP_ID, "attachments/keep");

    // Make the note reference the attachment so the cleanup must keep it.
    const content = JSON.stringify({
      type: "doc",
      content: [{ type: "image", attrs: { src: `/api/v1/attachments/${KEEP_ID}` } }],
    });
    peerB.sqlite
      .prepare("UPDATE notes SET content_data=?,content_codec=?,content_hash=? WHERE id=?")
      .run(Buffer.from(content), "identity", `sha256:${KEEP_ID}`, note.id);

    applySyncChanges(
      peerB.sqlite,
      [
        {
          changeId: 1,
          entityType: "attachment",
          entityId: KEEP_ID,
          changeKind: "deleted",
          data: null,
          createdAt: Date.now(),
        },
      ],
      false,
    );

    // Still referenced locally, so the reference-aware cleanup must not delete it.
    expect(peerB.sqlite.prepare("SELECT 1 FROM attachments WHERE id=?").get(KEEP_ID)).toBeDefined();
  });
});

describe("cross-device relation sync", () => {
  function createNotesOn(store: ReturnType<typeof freshDb>) {
    const notes = new NoteService(store);
    const a = notes.create({ title: "A" }).id;
    const b = notes.create({ title: "B" }).id;
    return { a, b };
  }

  it("propagates a created relation to a peer and backlinks resolve", () => {
    const peerA = freshDb();
    const peerB = freshDb();
    const { a, b } = createNotesOn(peerA);
    createNotesOn(peerB); // same note ids so the edge can land on B
    const relationsA = new RelationService(peerA);
    const cursor = { id: 0 };

    relationsA.createRelation(a, b, "uses");
    sync(peerA, peerB, cursor);

    const edge = peerB.sqlite
      .prepare(
        "SELECT source_note_id,target_note_id,relation_type FROM relations WHERE source_note_id=? AND target_note_id=?",
      )
      .get(a, b) as
      { source_note_id: string; target_note_id: string; relation_type: string } | undefined;
    expect(edge).toBeDefined();
    expect(edge?.relation_type).toBe("uses");
  });

  it("propagates a deleted relation to a peer", () => {
    const peerA = freshDb();
    const peerB = freshDb();
    const { a, b } = createNotesOn(peerA);
    createNotesOn(peerB);
    const relationsA = new RelationService(peerA);
    const cursor = { id: 0 };

    const created = relationsA.createRelation(a, b, "related");
    sync(peerA, peerB, cursor);
    expect(
      peerB.sqlite.prepare("SELECT 1 FROM relations WHERE id=?").get(created!.id),
    ).toBeDefined();

    relationsA.deleteRelation(created!.id);
    sync(peerA, peerB, cursor);
    expect(
      peerB.sqlite.prepare("SELECT 1 FROM relations WHERE id=?").get(created!.id),
    ).toBeUndefined();
  });

  it("refuses to resurrect a relation the peer deleted after its creation", () => {
    const peerA = freshDb();
    const peerB = freshDb();
    const { a, b } = createNotesOn(peerA);
    createNotesOn(peerB);

    // Seed an edge with an explicitly old creation timestamp directly so the
    // anti-resurrection guard has a deterministic comparison point.
    const R = "99999999-9999-9999-9999-999999999999";
    const OLD = 1000;
    peerA.sqlite
      .prepare(
        "INSERT INTO relations (id,source_note_id,target_note_id,relation_type,created_at) VALUES (?,?,?,?,?)",
      )
      .run(R, a, b, "related", OLD);
    peerA.sqlite
      .prepare(
        "INSERT INTO sync_change_log (entity_type,entity_id,change_kind,created_at) VALUES ('relation',?,?,?)",
      )
      .run(R, "created", OLD);

    // B receives the creation.
    sync(peerA, peerB, { id: 0 });
    expect(peerB.sqlite.prepare("SELECT 1 FROM relations WHERE id=?").get(R)).toBeDefined();

    // B deletes the edge. The change-log row is the only deletion receipt.
    peerB.sqlite.prepare("DELETE FROM relations WHERE id=?").run(R);
    recordChange(peerB.sqlite, "relation", R, "deleted", OLD + 1);
    expect(peerB.sqlite.prepare("SELECT COUNT(*) c FROM sync_tombstones").get()).toEqual({ c: 0 });

    // A replays the old creation change. The guard must reject resurrection.
    applySyncChanges(
      peerB.sqlite,
      [
        {
          changeId: 999,
          entityType: "relation",
          entityId: R,
          changeKind: "created",
          data: {
            id: R,
            sourceNoteId: a,
            targetNoteId: b,
            relationType: "related",
            createdAt: OLD,
          },
          createdAt: OLD,
        },
      ],
      false,
    );
    expect(peerB.sqlite.prepare("SELECT 1 FROM relations WHERE id=?").get(R)).toBeUndefined();
  });
});

describe("soft-deleted note sync", () => {
  const read = (peer: ReturnType<typeof freshDb>, id: string) =>
    peer.sqlite
      .prepare("SELECT title,deleted_at deletedAt,updated_at updatedAt FROM notes WHERE id=?")
      .get(id);
  const assertTrash = (peer: ReturnType<typeof freshDb>, id: string) => {
    expect(
      peer.sqlite
        .prepare("SELECT id FROM placements WHERE note_id=? AND parent_placement_id=?")
        .all(id, SYSTEM_TRASH_PLACEMENT_ID),
    ).toHaveLength(1);
    expect(
      peer.sqlite
        .prepare(
          "SELECT id FROM placements WHERE note_id=? AND (parent_placement_id IS NULL OR parent_placement_id != ?)",
        )
        .all(id, SYSTEM_TRASH_PLACEMENT_ID),
    ).toHaveLength(0);
    expect(
      peer.sqlite.prepare("SELECT rowid FROM notes_fts WHERE notes_fts MATCH 'Recoverable'").all(),
    ).toHaveLength(0);
  };

  it("transfers a note first seen in trash and keeps repeated delivery recoverable", () => {
    const a = freshDb();
    const b = freshDb();
    const service = new NoteService(a);
    const note = service.create({ title: "Recoverable" });
    service.remove(note.id);
    sync(a, b, { id: 0 });
    expect(read(b, note.id)).toEqual(read(a, note.id));
    assertTrash(b, note.id);
    sync(a, b, { id: 0 });
    expect(read(b, note.id)).toEqual(read(a, note.id));
    assertTrash(b, note.id);
  });

  it("includes trash in a pruned-log snapshot and reconciles an existing active copy", () => {
    const a = freshDb();
    const b = freshDb();
    const empty = freshDb();
    const service = new NoteService(a);
    const note = service.create({ title: "Recoverable" });
    sync(a, b, { id: 0 });
    service.remove(note.id);
    a.sqlite.prepare("DELETE FROM sync_change_log").run();
    const changes = resolveChangeEntities(a.sqlite, "", fullSnapshotChanges(a.sqlite), true);
    expect(changes.find((c) => c.entityId === note.id)?.data?.deletedAt).toBeTypeOf("number");
    for (const target of [b, empty]) {
      applySyncChanges(target.sqlite, changes, false);
      expect(read(target, note.id)).toEqual(read(a, note.id));
      assertTrash(target, note.id);
    }
  });

  it("does not replace a newer local restore with an older trash state", () => {
    const a = freshDb();
    const b = freshDb();
    const service = new NoteService(a);
    const note = service.create({ title: "Recoverable" });
    sync(a, b, { id: 0 });
    service.remove(note.id);
    const changes = resolveChangeEntities(a.sqlite, "", fullSnapshotChanges(a.sqlite), true);
    b.sqlite
      .prepare("UPDATE notes SET updated_at=?,deleted_at=NULL WHERE id=?")
      .run(Date.now() + 10000, note.id);
    applySyncChanges(b.sqlite, changes, false);
    expect((read(b, note.id) as { deletedAt: number | null }).deletedAt).toBeNull();
  });
});

describe("LWW clock arbitration", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("never merges system notes or reports them as conflicts", () => {
    const source = freshDb();
    const target = freshDb();
    // Give the source system notes a newer timestamp than the receiver's
    // locally provisioned copies, which is exactly the state a full snapshot
    // produces when the two databases were initialized at different times.
    source.sqlite
      .prepare("UPDATE notes SET updated_at=updated_at+60000 WHERE id IN (?,?,?)")
      .run(SYSTEM_ROOT_NOTE_ID, SYSTEM_TRASH_NOTE_ID, CALENDAR_NOTE_ID);
    source.sqlite
      .prepare("UPDATE notes SET title='Remote root' WHERE id=?")
      .run(SYSTEM_ROOT_NOTE_ID);
    const changes = resolveChangeEntities(source.sqlite, "", fullSnapshotChanges(source.sqlite), true)
      .filter((change) =>
        [SYSTEM_ROOT_NOTE_ID, SYSTEM_TRASH_NOTE_ID, CALENDAR_NOTE_ID].includes(change.entityId),
      );
    expect(changes).toHaveLength(3);
    const result = applySyncChanges(target.sqlite, changes, false);
    expect(result.rejected).toEqual([]);
    expect(
      target.sqlite
        .prepare("SELECT title FROM notes WHERE id=?")
        .get(SYSTEM_ROOT_NOTE_ID),
    ).toEqual({ title: "Root" });
  });

  it("caps incoming records that claim to be from the future", () => {
    const a = freshDb();
    const b = freshDb();
    const service = new NoteService(a);
    const note = service.create({ title: "Time traveller" });
    // The sending device's clock runs a year ahead.
    const future = Date.now() + 365 * 24 * 60 * 60 * 1000;
    a.sqlite
      .prepare("UPDATE notes SET created_at=?,updated_at=? WHERE id=?")
      .run(future, future, note.id);

    const [change] = resolveChangeEntities(
      a.sqlite,
      "",
      [{ id: 1, entityType: "note", entityId: note.id, changeKind: "updated", createdAt: future }],
      true,
    );
    applySyncChanges(b.sqlite, [change], false);

    const stored = b.sqlite.prepare("SELECT updated_at FROM notes WHERE id=?").get(note.id) as {
      updated_at: number;
    };
    expect(stored.updated_at).toBeLessThanOrEqual(Date.now() + 6 * 60 * 1000);
    expect(stored.updated_at).toBeGreaterThan(Date.now());

    // Once the receiver's clock passes the cap, an honest edit outranks the
    // capped record (before arbitration, the future record won forever).
    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + 6 * 60 * 1000);
    service.update(note.id, { title: "Honest edit", expectedVersion: 1 });
    const [later] = resolveChangeEntities(
      a.sqlite,
      "",
      [
        {
          id: 2,
          entityType: "note",
          entityId: note.id,
          changeKind: "updated",
          createdAt: Date.now(),
        },
      ],
      true,
    );
    applySyncChanges(b.sqlite, [later], false);
    const title = b.sqlite.prepare("SELECT title FROM notes WHERE id=?").get(note.id) as {
      title: string;
    };
    expect(title.title).toBe("Honest edit");
  });
});

describe("incremental tree dependencies", () => {
  it("syncs a child moved into a new folder whose latest change was reordered later", () => {
    const source = freshDb(),
      target = freshDb();
    const notes = new NoteService(source);
    try {
      const child = notes.create({ title: "existing child" });
      const childPlacement = notes.tree().find((p) => p.noteId === child.id)!.placementId;
      const cursor = { id: 0 };
      sync(source, target, cursor);
      const folder = notes.create({ title: "new folder" });
      const folderPlacement = notes.tree().find((p) => p.noteId === folder.id)!.placementId;
      notes.movePlacement(childPlacement, folderPlacement, 0);
      notes.movePlacement(folderPlacement, SYSTEM_ROOT_PLACEMENT_ID, 0);
      const changes = resolveChangeEntities(
        source.sqlite,
        "",
        getCoalescedChangesSince(source.sqlite, cursor.id, 500),
      );
      expect(changes.findIndex((c) => c.entityId === childPlacement)).toBeLessThan(
        changes.findIndex((c) => c.entityId === folderPlacement),
      );
      expect(() => applySyncChanges(target.sqlite, changes, false)).not.toThrow();
      expect(
        target.sqlite
          .prepare("SELECT parent_placement_id parent FROM placements WHERE id=?")
          .get(childPlacement),
      ).toEqual({ parent: folderPlacement });
      expect(target.sqlite.pragma("foreign_key_check")).toEqual([]);
    } finally {
      source.sqlite.close();
      target.sqlite.close();
    }
  });

  it("applies a newer server snapshot onto an existing client without triggering system-placement move aborts", () => {
    const server = freshDb();
    const client = freshDb();
    try {
      const serverNotes = new NoteService(server);
      const created = serverNotes.create({ title: "From server" });
      // Exercise the update of both system placements and unindexed system notes.
      const newerAt = Date.now() + 10_000;
      server.sqlite
        .prepare("UPDATE notes SET updated_at=? WHERE id IN (?,?,?)")
        .run(newerAt, SYSTEM_ROOT_NOTE_ID, SYSTEM_TRASH_NOTE_ID, CALENDAR_NOTE_ID);
      server.sqlite
        .prepare("UPDATE placements SET updated_at=? WHERE id IN (?,?,?)")
        .run(newerAt, SYSTEM_ROOT_PLACEMENT_ID, SYSTEM_TRASH_PLACEMENT_ID, CALENDAR_PLACEMENT_ID);
      const snapshot = resolveChangeEntities(
        server.sqlite,
        "",
        fullSnapshotChanges(server.sqlite),
        true,
      );
      expect(() => applySyncChanges(client.sqlite, snapshot, false)).not.toThrow();
      const noteRow = client.sqlite
        .prepare("SELECT title FROM notes WHERE id=?")
        .get(created.id) as { title: string } | undefined;
      expect(noteRow?.title).toBe("From server");
    } finally {
      server.sqlite.close();
      client.sqlite.close();
    }
  });
});
