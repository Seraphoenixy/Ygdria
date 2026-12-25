import type { RejectedSyncChange, YgdriaClient } from "@ygdria/api-client";
import {
  CALENDAR_NOTE_ID,
  SYNC_REBASELINE_REQUIRED,
  SYNC_SNAPSHOT_EXPIRED,
  SYSTEM_ROOT_NOTE_ID,
  SYSTEM_TRASH_NOTE_ID,
  orderSyncChanges,
} from "@ygdria/contracts";

import {
  attachmentTransfer,
  hydrateNoteContents,
  type AttachmentTransferClient,
} from "./transfer.js";
export { migrateLibrary } from "./migration.js";
/** Which push direction produced the rejection: "upload" means the remote kept
 * a newer version and our edit lost there; "download" means our newer local
 * version rejected the peer's incoming change (which the next upload will
 * overwrite on the remote). */
export type SyncConflictDirection = "upload" | "download";

/** A note whose edit lost to last-write-wins during sync. Captured so the user
 * can consciously choose which side to keep instead of silently losing the
 * losing edit. Both sides are snapshotted at detection time so the dialog
 * always diffs the versions that actually diverged. */
export type SnapshotProperties = {
  tags: string[];
  codeLanguage?: string;
  customProperties?: Record<string, string>;
};

export type SyncConflict = {
  noteId: string;
  peerId: string;
  direction: SyncConflictDirection;
  detectedAt: number;
  title: string;
  noteType: "text" | "code";
  isProtected: boolean;
  /** The local original no longer exists, so a download rejection represents
   * an already-completed local deletion rather than an unresolved edit. */
  localMissing?: boolean;
  mineContent: unknown;
  mineProperties?: SnapshotProperties;
  theirsProperties?: SnapshotProperties;
  mineVersion: number;
  mineUpdatedAt: number;
  theirsUpdatedAt: number;
  theirsVersion: number;
  /** Remote side snapshot taken when the conflict was detected. Optional so
   * records persisted by older builds fall back to a live remote fetch. */
  theirsTitle?: string;
  theirsContent?: unknown;
};

export type AutoSyncOptions = {
  state: "unconfigured" | "synced" | "pending";
  syncing: boolean;
  remoteReauthRequired: boolean;
  remoteClientAvailable: boolean;
  isDesktop: boolean;
  syncLocked: boolean;
};

export type ProtectedSessionConfig = {
  configured: boolean;
  salt: string | null;
  verifier: string | null;
  timeoutMs: number;
};

/** Decide how a desktop reconciles its local file-key record with its sync
 * server. The first configured device seeds an empty server; afterwards the
 * server is canonical so every later device uses the same key material. */
export function protectedSessionSyncAction(
  local: ProtectedSessionConfig,
  remote: ProtectedSessionConfig,
): "publish-local" | "adopt-remote" | "aligned" | "unconfigured" {
  const hasLocal = Boolean(local.salt && local.verifier);
  const hasRemote = Boolean(remote.salt && remote.verifier);
  if (!hasRemote) return hasLocal ? "publish-local" : "unconfigured";
  return local.salt === remote.salt && local.verifier === remote.verifier
    ? "aligned"
    : "adopt-remote";
}

/** Returns whether a completed state check may start a desktop auto-sync. */
export function shouldAutoSync(opts: AutoSyncOptions): boolean {
  return (
    opts.state === "pending" &&
    opts.isDesktop &&
    !opts.syncing &&
    !opts.syncLocked &&
    !opts.remoteReauthRequired &&
    opts.remoteClientAvailable
  );
}

/** Notes provisioned by every database; they are never mergeable content. */
export const SYSTEM_NOTE_IDS = new Set([
  SYSTEM_ROOT_NOTE_ID,
  SYSTEM_TRASH_NOTE_ID,
  CALENDAR_NOTE_ID,
]);

function formatSyncBytes(bytes: number) {
  return bytes < 1024 * 1024
    ? `${Math.ceil(bytes / 1024)} KiB`
    : `${(bytes / 1024 / 1024).toFixed(1)} MiB`;
}

type Held = { base: number; cursor: number; ids: Set<string> };
type ConflictList = Record<string, SyncConflict[]>;
type Progress =
  | "syncUploadMeta"
  | "syncDownloadMeta"
  | "syncAttachments"
  | "syncRebaselining"
  | "syncDownloadBaseline"
  | "syncRecoverySuffix"
  | "syncRecoveredNotes";
type ProtectionState = { configured: boolean; unlocked: boolean; timeoutMs: number };
type SharedTransport = AttachmentTransferClient &
  Pick<
    YgdriaClient,
    "getNote" | "syncChanges" | "protectedSession" | "pushSyncChanges" | "setupProtectedSession"
  >;
export type SyncRound = {
  client: SharedTransport &
    Pick<YgdriaClient, "advanceSyncCursor" | "getSyncCursor" | "reconcileSnapshot">;
  remoteClient: SharedTransport & Pick<YgdriaClient, "syncSnapshot" | "peerId">;
  session: { salt: string | null; verifier: string | null; lock(): void };
  isDesktopApp: boolean;
  setProtectedSession: (update: (state: ProtectionState) => ProtectionState) => void;
  isBlocked?: (id: string) => boolean;
  isEditing?: () => boolean;
  hasDrafts?: () => boolean;
  draftBase?: (id: string) => { version: number; updatedAt: string } | undefined;
  overlappingEdits: Map<string, Map<string, RejectedSyncChange>>;
  resolvedConflictNotes: Set<string>;
  heldPages: Map<string, Held>;
  heldPosition: (key: string, base: number, peer: string) => Held | undefined;
  conflicts: () => ConflictList;
  setSyncConflictsByPeer: (next: ConflictList) => void;
  text: (key: Progress, params?: Record<string, string>) => string;
  setSyncProgress: (value: string) => void;
  reportCount: (direction: "in" | "out", count: number) => void;
  setPendingBaseline: (peer: string) => void;
  setApplyingSnapshot?: (active: boolean) => void;
  onIncoming?: (changes: readonly { entityType: string; entityId: string }[]) => void;
  invalidateNotes: () => Promise<unknown>;
  showToast: (message: string) => void;
  localSyncPeerId: () => string;
  confirmRemoteCursor: (peer: string, cursor: number, session?: string) => Promise<unknown>;
  isRebaselineRequiredError: (error: unknown) => boolean;
  assertActive: () => void;
};

export async function runSyncRound({
  client,
  remoteClient,
  session,
  isDesktopApp,
  setProtectedSession,
  isBlocked,
  isEditing,
  hasDrafts,
  draftBase,
  overlappingEdits,
  resolvedConflictNotes,
  heldPages,
  heldPosition,
  conflicts,
  setSyncConflictsByPeer,
  text,
  setSyncProgress,
  reportCount,
  setPendingBaseline,
  setApplyingSnapshot,
  onIncoming,
  invalidateNotes,
  showToast,
  localSyncPeerId,
  confirmRemoteCursor,
  isRebaselineRequiredError,
  assertActive,
}: SyncRound) {
  const copyAttachments = attachmentTransfer(assertActive, (completed, total) =>
    setSyncProgress(`${text("syncAttachments")} ${completed}/${total}`),
  );
  assertActive();
  // A desktop mirror is a separate SQLite library. Sync deliberately does
  // not replicate protected_session_* settings. The first configured
  // device seeds an empty server; once present, the server record is
  // canonical and is adopted by every device before ciphertext sync.
  if (isDesktopApp) {
    const remoteProtected = await remoteClient.protectedSession();
    const localProtected = await client.protectedSession();
    const action = protectedSessionSyncAction(localProtected, remoteProtected);
    if (action === "publish-local") {
      assertActive();
      await remoteClient.setupProtectedSession(
        localProtected.salt!,
        localProtected.verifier!,
        localProtected.timeoutMs,
      );
    } else if (action === "adopt-remote") {
      const differsFromActiveSession =
        session.salt !== remoteProtected.salt || session.verifier !== remoteProtected.verifier;
      if (session.salt !== null && differsFromActiveSession) session.lock();
      assertActive();
      await client.setupProtectedSession(
        remoteProtected.salt!,
        remoteProtected.verifier!,
        remoteProtected.timeoutMs,
      );
      setProtectedSession((current) => ({
        configured: true,
        unlocked: differsFromActiveSession ? false : current.unlocked,
        timeoutMs: remoteProtected.timeoutMs,
      }));
    } else if (action === "aligned") {
      // Keep the timeout in sync without changing the active key.
      assertActive();
      await client.setupProtectedSession(
        remoteProtected.salt!,
        remoteProtected.verifier!,
        remoteProtected.timeoutMs,
      );
      setProtectedSession((current) => ({
        ...current,
        configured: true,
        timeoutMs: remoteProtected.timeoutMs,
      }));
    }
  }
  const peer = remoteClient.peerId();
  const overlaps = overlappingEdits.get(peer) ?? new Map<string, RejectedSyncChange>();
  overlappingEdits.set(peer, overlaps);
  const blocked = (id: string) =>
    Boolean(
      isBlocked?.(id) || conflicts()[remoteClient.peerId()]?.some((item) => item.noteId === id),
    );
  type Change = Awaited<ReturnType<YgdriaClient["syncChanges"]>>["changes"][number];
  const resume = (direction: "in" | "out", base: number) => {
    const key = direction + ":" + peer;
    const saved = heldPosition(key, base, peer);
    if (saved) {
      deferred = true;
      return { ...saved, ids: new Set(saved.ids), key };
    }
    heldPages.delete(key);
    return { key, base, cursor: base, ids: new Set<string>() };
  };
  let deferred = false;
  const readIncrementalPage = async (
    source: AttachmentTransferClient,
    read: () => ReturnType<YgdriaClient["syncChanges"]>,
    direction: "out" | "in",
    ids: Set<string>,
  ) => {
    const resolvedNotes = new Set<string>();
    let hasHeldChange = false;
    const canTransfer = (change: Change) => {
      if (
        direction === "in" &&
        change.entityType === "note" &&
        resolvedConflictNotes.has(change.entityId)
      ) {
        resolvedNotes.add(change.entityId);
        ids.delete(change.entityId);
        return false;
      }
      const row = change.data;
      const id = change.entityType === "note" ? change.entityId : row?.noteId;
      if (typeof id !== "string" || !blocked(id)) return true;
      hasHeldChange = true;
      ids.add(id);
      return false;
    };
    for (let attempt = 0; ; attempt++) {
      const page = await read();
      if (page.changes.length) {
        const label = text(direction === "out" ? "syncUploadMeta" : "syncDownloadMeta");
        setSyncProgress(
          `${label} · ${page.changes.length} · ${formatSyncBytes(page.stats?.serializedBytes ?? 0)}`,
        );
        reportCount(direction, page.changes.length);
      }
      try {
        const ready = page.changes.filter(canTransfer);
        const hydrated = (await hydrateNoteContents(ready, source)).filter(canTransfer);
        // Each direction has a single durable cursor. Process independent rows
        // but never acknowledge a page containing a deferred change.
        const held = hasHeldChange;
        if (held && direction === "in") {
          // Preserve the remote revision seen during typing before a later
          // upload of the just-saved draft can win by timestamp alone.
          for (const change of page.changes) {
            if (change.entityType !== "note" || !change.data) continue;
            const base = draftBase?.(change.entityId);
            const version = Number(change.data.version);
            const updated = Number(change.data.updatedAt);
            if (
              base &&
              Number.isFinite(version) &&
              Number.isFinite(updated) &&
              (version > base.version || updated > Date.parse(base.updatedAt))
            ) {
              overlaps.set(change.entityId, {
                entityId: change.entityId,
                entityType: "note",
                localVersion: version,
                localUpdatedAt: updated,
              });
            }
          }
        }
        if (held) deferred = true;
        return { ...page, hydrated, resolvedNotes };
      } catch (error) {
        // A concurrent save or deletion can invalidate a hash between
        // reading metadata and fetching the body. Refresh the same page.
        if ((error as { statusCode?: number } | null)?.statusCode !== 404 || attempt >= 2)
          throw error;
      }
    }
  };
  // Edits rejected by last-write-wins during this sync, in either push
  // direction. Captured here (upload rejections before the download phase
  // can overwrite the losing local edit; download rejections before the
  // next upload can overwrite the losing remote edit) so the panel can
  // show exactly what was discarded.
  const persistConflict = async (
    rejected: RejectedSyncChange[],
    direction: SyncConflictDirection,
    onlyIfDifferent = false,
  ) => {
    for (const change of rejected) {
      if (change.entityType !== "note") continue;
      // A server that has not been upgraded yet can still report system
      // notes as rejected; they are provisioned locally and cannot be
      // resolved through the note API, so they are not user conflicts.
      if (SYSTEM_NOTE_IDS.has(change.entityId)) continue;
      const conflict = await buildConflict(change, peer, direction, onlyIfDifferent);
      if (direction === "download" && conflict.localMissing) {
        resolvedConflictNotes.add(conflict.noteId);
        continue;
      }
      if (
        onlyIfDifferent &&
        (conflict.isProtected ||
          conflict.theirsContent === undefined ||
          !conflict.mineVersion ||
          (conflict.title === conflict.theirsTitle &&
            JSON.stringify(conflict.mineContent) === JSON.stringify(conflict.theirsContent) &&
            JSON.stringify(conflict.mineProperties) === JSON.stringify(conflict.theirsProperties)))
      )
        continue;
      const current = conflicts();
      const byId = new Map((current[peer] ?? []).map((item) => [item.noteId, item]));
      byId.set(conflict.noteId, conflict);
      const next = { ...current, [peer]: Array.from(byId.values()) };
      // Persist before cursor advancement or any operation that can fail.
      assertActive();
      setSyncConflictsByPeer(next);
    }
  };
  const buildConflict = async (
    rejected: RejectedSyncChange,
    peerId: string,
    direction: SyncConflictDirection,
    requireSnapshots = false,
  ): Promise<SyncConflict> => {
    const base = {
      noteId: rejected.entityId,
      peerId,
      direction,
      detectedAt: Date.now(),
      theirsUpdatedAt: rejected.localUpdatedAt,
      theirsVersion: rejected.localVersion,
    };
    // Snapshot the remote copy at detection time: it is the version that
    // won (upload) or is about to be overwritten on the remote (download).
    // Diffing against a live fetch at dialog-render time would silently
    // re-base onto whatever the remote holds by then. A failed snapshot
    // falls back to the dialog's live fetch.
    const properties = (note: Awaited<ReturnType<YgdriaClient["getNote"]>>) =>
      note.isProtected
        ? undefined
        : {
            tags: note.tags ?? [],
            customProperties: note.customProperties ?? {},
            codeLanguage: note.type === "code" ? (note.codeLanguage ?? "plaintext") : undefined,
          };
    let theirsProperties: SnapshotProperties | undefined;
    let theirsTitle: string | undefined;
    let theirsContent: unknown;
    let localMissing = false;
    try {
      const remoteNote = await remoteClient.getNote(rejected.entityId);
      if (remoteNote) {
        theirsTitle = typeof remoteNote.title === "string" ? remoteNote.title : undefined;
        theirsContent = remoteNote.content ?? null;
        theirsProperties = properties(remoteNote);
      }
    } catch (error) {
      if (requireSnapshots && (error as { statusCode?: number })?.statusCode !== 404) throw error;
      /* the dialog falls back to a live remote fetch */
    }
    try {
      const note = await client.getNote(rejected.entityId);
      if (note) {
        const rawUpdatedAt = note.updatedAt;
        const mineUpdatedAt =
          typeof rawUpdatedAt === "string"
            ? new Date(rawUpdatedAt).getTime()
            : Number(rawUpdatedAt) || 0;
        return {
          ...base,
          title: typeof note.title === "string" ? note.title : "",
          noteType: note.type === "code" ? "code" : "text",
          isProtected: Boolean(note.isProtected),
          mineProperties: properties(note),
          theirsProperties,
          mineContent: note.isProtected ? null : note.content,
          mineVersion: typeof note.version === "number" ? note.version : 0,
          mineUpdatedAt,
          ...(theirsTitle !== undefined ? { theirsTitle } : {}),
          ...(theirsContent !== undefined ? { theirsContent } : {}),
        };
      }
    } catch (error) {
      if (requireSnapshots && (error as { statusCode?: number })?.statusCode !== 404) throw error;
      /* fall through to a metadata-only conflict record */
      localMissing = (error as { statusCode?: number })?.statusCode === 404;
    }
    return {
      ...base,
      title: "",
      noteType: "text",
      isProtected: false,
      localMissing,
      mineContent: null,
      theirsProperties,
      mineVersion: 0,
      mineUpdatedAt: 0,
      ...(theirsTitle !== undefined ? { theirsTitle } : {}),
      ...(theirsContent !== undefined ? { theirsContent } : {}),
    };
  };
  // Identity this device reports to the remote. The remote's own key for us
  // is `device token + this id`, which is what lets the server distinguish
  // an active peer from an abandoned one.
  const selfPeer = localSyncPeerId();
  let stage = "read-local-cursor";
  let cursor: number | undefined;
  let reason = "missing-incoming-cursor";
  let snapshotPaused = false;
  const postponeSnapshot = () => {
    if (snapshotPaused) return true;
    const blockedBy = isEditing?.()
      ? "editing"
      : hasDrafts?.()
        ? "drafts"
        : conflicts()[peer]?.length
          ? "conflicts"
          : undefined;
    if (!blockedBy) return false;
    snapshotPaused = true;
    deferred = true;
    setPendingBaseline(peer);
    console.info("Sync baseline deferred", { reason, stage, cursor, blockedBy });
    return true;
  };
  /**
   * Rebuild the local mirror from the remote's full snapshot, then confirm
   * the resulting cursor back to the remote.
   *
   * This serves both the first-run baseline and the recovery path for a
   * peer the server has gated with SYNC_REBASELINE_REQUIRED. The closing
   * cursor confirmation is what lifts that gate and re-registers this
   * device, so it must run even when the snapshot came back empty.
   */
  let snapshotWritten = false;
  const beginSnapshotWrite = () => {
    if (!snapshotWritten) setApplyingSnapshot?.(true);
    snapshotWritten = true;
  };
  const rebaselineFromSnapshotAttempt = async () => {
    if (postponeSnapshot()) return;
    heldPages.delete("in:" + peer);
    heldPages.delete("out:" + peer);
    console.info("Sync baseline started", { reason, stage, cursor });
    const label = text(
      reason === SYNC_REBASELINE_REQUIRED ? "syncRebaselining" : "syncDownloadBaseline",
    );
    setSyncProgress(label);
    const sessionId = crypto.randomUUID();
    const presentIds: string[] = [];
    const resolvedSnapshotNotes = new Set<string>();
    let snapshot = await remoteClient.syncSnapshot(0, 500, true, selfPeer, sessionId);
    while (snapshot.changes.length) {
      if (postponeSnapshot()) return;
      setSyncProgress(`${label} · ${snapshot.cursor}`);
      for (const change of snapshot.changes) {
        if (change.entityType === "note" && resolvedConflictNotes.has(change.entityId))
          resolvedSnapshotNotes.add(change.entityId);
      }
      const pendingChanges = snapshot.changes.filter(
        (change) => !(change.entityType === "note" && resolvedSnapshotNotes.has(change.entityId)),
      );
      const hydrated = await hydrateNoteContents(
        pendingChanges,
        remoteClient,
        sessionId,
        postponeSnapshot,
      );
      if (postponeSnapshot()) return;
      for (const change of snapshot.changes)
        if (change.entityType === "note" && change.changeKind !== "deleted")
          presentIds.push(change.entityId);
      beginSnapshotWrite();
      assertActive();
      const pushResult = await client.pushSyncChanges(
        hydrated,
        "remote",
        undefined,
        (rejected) => persistConflict(rejected, "download"),
        peer,
      );
      if (postponeSnapshot()) return;
      const rejectedNotes = new Set(
        pushResult.rejected.filter((r) => r.entityType === "note").map((r) => r.entityId),
      );
      for (const id of rejectedNotes) {
        if (resolvedConflictNotes.has(id)) {
          rejectedNotes.delete(id);
          resolvedSnapshotNotes.add(id);
        }
      }
      await copyAttachments(
        pendingChanges,
        remoteClient,
        client,
        "remote",
        rejectedNotes,
        postponeSnapshot,
      );
      if (!snapshot.hasMore) break;
      if (postponeSnapshot()) return;
      snapshot = await remoteClient.syncSnapshot(snapshot.cursor, 500, true, selfPeer, sessionId);
    }
    if (postponeSnapshot()) return;
    if (snapshot.authoritative) {
      beginSnapshotWrite();
      assertActive();
      const result = await client.reconcileSnapshot(
        peer,
        presentIds,
        text("syncRecoverySuffix"),
        snapshot.generation ?? 0,
      );
      if (result.recovered.length)
        showToast(text("syncRecoveredNotes", { count: String(result.recovered.length) }));
      if (postponeSnapshot()) return;
    }
    assertActive();
    await client.advanceSyncCursor(`in:${peer}`, snapshot.maxChangeId);
    assertActive();
    await confirmRemoteCursor(selfPeer, snapshot.maxChangeId, sessionId);
    for (const id of resolvedSnapshotNotes) resolvedConflictNotes.delete(id);
  };
  const rebaselineFromSnapshot = async () => {
    try {
      for (let attempt = 0; ; attempt++) {
        try {
          await rebaselineFromSnapshotAttempt();
          return;
        } catch (error) {
          if ((error as { code?: string } | null)?.code !== SYNC_SNAPSHOT_EXPIRED || attempt >= 2)
            throw error;
        }
      }
    } finally {
      // A request to edit may arrive after a page was sent to SQLite.
      if (snapshotWritten) {
        try {
          await invalidateNotes();
        } finally {
          setApplyingSnapshot?.(false);
          snapshotWritten = false;
        }
      }
    }
  };
  // Only a remote refusal of the durable incoming position can require
  // recovery. A failed edit, body fetch or batch write leaves its page pending.
  const prepareIncoming = async () => {
    const readCursor = () => client.getSyncCursor(`in:${peer}`);
    let incoming = await readCursor();
    if (incoming.advancedAt === null) {
      // Another window may have initialized the shared database meanwhile.
      incoming = await readCursor();
    }
    if (incoming.advancedAt !== null) {
      stage = "confirm-cursor";
      for (let attempt = 0; attempt < 2; attempt++) {
        cursor = incoming.lastAdvanceId;
        try {
          assertActive();
          await confirmRemoteCursor(selfPeer, cursor);
          return incoming;
        } catch (error) {
          if (!isRebaselineRequiredError(error)) throw error;
          reason = SYNC_REBASELINE_REQUIRED;
          if (postponeSnapshot()) return;
          if (attempt === 0) {
            // A concurrent sync may have acknowledged and pruned the old page.
            incoming = await readCursor();
            if (incoming.advancedAt === null) throw error;
          }
        }
      }
    }
    cursor = incoming.lastAdvanceId;
    await rebaselineFromSnapshot();
    if (deferred) return;
    // The snapshot session already confirmed its exact high-water mark.
    return readCursor();
  };
  const runSyncPass = async () => {
    for (const [id, change] of overlaps) {
      if (blocked(id)) continue;
      await persistConflict([change], "download", true);
      overlaps.delete(id);
    }
    const incomingCursor = await prepareIncoming();
    if (!incomingCursor) return;
    const isTreeOrRevisionChange = (entityType: string) =>
      entityType === "placement" || entityType === "placement-order" || entityType === "revision";
    const pushInBatches = async <T extends { entityType: string }>(
      items: readonly T[],
      push: (batch: T[]) => Promise<void>,
    ) => {
      const ordered = orderSyncChanges(items);
      for (let offset = 0; offset < ordered.length; offset += 500) {
        await push(ordered.slice(offset, offset + 500));
      }
    };

    const outgoingCursor = await client.getSyncCursor(`out:${peer}`);
    const upload = resume("out", outgoingCursor.lastAdvanceId);
    const readOutgoing = (cursor: number) =>
      readIncrementalPage(
        client,
        () => client.syncChanges(cursor, 500, undefined, true),
        "out",
        upload.ids,
      );
    let outgoing = await readOutgoing(upload.cursor);
    type OutgoingHydrated = (typeof outgoing.hydrated)[number];
    const deferredOutgoing: OutgoingHydrated[] = [];
    let lastOutgoingCursor = upload.cursor;
    const pushOutgoingBatch = async (batch: OutgoingHydrated[]) => {
      if (!batch.length) return;
      stage = "push";
      cursor = lastOutgoingCursor;
      assertActive();
      const pushResult = await remoteClient.pushSyncChanges(
        batch,
        undefined,
        selfPeer,
        (rejected) => persistConflict(rejected, "upload"),
      );
      const rejectedNotes = new Set(
        pushResult.rejected.filter((r) => r.entityType === "note").map((r) => r.entityId),
      );
      await copyAttachments(batch, client, remoteClient, undefined, rejectedNotes);
    };
    while (outgoing.changes.length) {
      lastOutgoingCursor = outgoing.cursor;
      const shouldDefer = outgoing.hasMore || deferredOutgoing.length > 0;
      if (!shouldDefer) {
        await pushOutgoingBatch(outgoing.hydrated);
      } else {
        const immediate: OutgoingHydrated[] = [];
        for (const item of outgoing.hydrated) {
          if (isTreeOrRevisionChange(item.entityType)) deferredOutgoing.push(item);
          else immediate.push(item);
        }
        await pushOutgoingBatch(immediate);
        if (!outgoing.hasMore && deferredOutgoing.length > 0) {
          await pushInBatches(deferredOutgoing.splice(0), pushOutgoingBatch);
        }
      }
      if (upload.ids.size) {
        heldPages.set(upload.key, { ...upload, cursor: outgoing.cursor });
      } else if (deferredOutgoing.length === 0) {
        assertActive();
        await client.advanceSyncCursor(upload.key, outgoing.cursor);
        upload.base = outgoing.cursor;
      }
      if (!outgoing.hasMore) break;
      outgoing = await readOutgoing(outgoing.cursor);
    }
    if (deferredOutgoing.length > 0) {
      await pushInBatches(deferredOutgoing.splice(0), pushOutgoingBatch);
      if (upload.ids.size) {
        heldPages.set(upload.key, { ...upload, cursor: lastOutgoingCursor });
      } else {
        assertActive();
        await client.advanceSyncCursor(upload.key, lastOutgoingCursor);
        upload.base = lastOutgoingCursor;
      }
    }
    const download = resume("in", incomingCursor.lastAdvanceId);
    const readIncoming = (start: number) => {
      stage = "pull";
      cursor = start;
      return readIncrementalPage(
        remoteClient,
        () => remoteClient.syncChanges(start, 500, undefined, true, selfPeer),
        "in",
        download.ids,
      );
    };
    let incoming = await readIncoming(download.cursor);
    type IncomingHydrated = (typeof incoming.hydrated)[number];
    const deferredIncoming: IncomingHydrated[] = [];
    let lastIncomingCursor = download.cursor;
    const pushIncomingBatch = async (batch: IncomingHydrated[]) => {
      if (!batch.length) return;
      // The local database also applies last-write-wins: a newer local note
      // rejects the incoming remote change. Surface that divergence too —
      // the next upload would otherwise overwrite the remote edit silently.
      assertActive();
      const pushResult = await client.pushSyncChanges(
        batch,
        "remote",
        undefined,
        (rejected) => persistConflict(rejected, "download"),
        peer,
      );
      if (pushResult.applied > 0) onIncoming?.(batch);
      const rejectedNotes = new Set(
        pushResult.rejected.filter((r) => r.entityType === "note").map((r) => r.entityId),
      );
      for (const id of rejectedNotes) {
        if (resolvedConflictNotes.has(id)) {
          rejectedNotes.delete(id);
          incoming.resolvedNotes.add(id);
        } else download.ids.add(id);
      }
      await copyAttachments(batch, remoteClient, client, "remote", rejectedNotes);
    };
    const commitIncomingCursor = async (committedCursor: number) => {
      assertActive();
      await client.advanceSyncCursor(download.key, committedCursor);
      for (const id of incoming.resolvedNotes) resolvedConflictNotes.delete(id);
      download.base = committedCursor;
      // Mirror the position back to the remote. Without this the server
      // never learns that anyone consumed the batch, so its change log and
      // the tombstones behind it could never be pruned.
      stage = "confirm-download";
      cursor = committedCursor;
      assertActive();
      await confirmRemoteCursor(selfPeer, committedCursor);
    };
    while (incoming.changes.length) {
      lastIncomingCursor = incoming.cursor;
      const shouldDefer = incoming.hasMore || deferredIncoming.length > 0;
      if (!shouldDefer) {
        await pushIncomingBatch(incoming.hydrated);
      } else {
        const immediate: IncomingHydrated[] = [];
        for (const item of incoming.hydrated) {
          if (isTreeOrRevisionChange(item.entityType)) deferredIncoming.push(item);
          else immediate.push(item);
        }
        await pushIncomingBatch(immediate);
        if (!incoming.hasMore && deferredIncoming.length > 0) {
          await pushInBatches(deferredIncoming.splice(0), pushIncomingBatch);
        }
      }
      if (download.ids.size) {
        heldPages.set(download.key, { ...download, cursor: incoming.cursor });
      } else if (deferredIncoming.length === 0) {
        await commitIncomingCursor(incoming.cursor);
      }
      if (!incoming.hasMore) break;
      incoming = await readIncoming(incoming.cursor);
    }
    if (deferredIncoming.length > 0) {
      await pushInBatches(deferredIncoming.splice(0), pushIncomingBatch);
      if (download.ids.size) {
        heldPages.set(download.key, { ...download, cursor: lastIncomingCursor });
      } else {
        await commitIncomingCursor(lastIncomingCursor);
      }
    }
  };
  await runSyncPass();
  assertActive();
  return { peer, deferred };
}
