import { useCallback, useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { mapWithConcurrency } from "../lib/map-with-concurrency";
import { Capacitor } from "@capacitor/core";
import type { YgdriaClient, RejectedSyncChange } from "@ygdria/api-client";
import { YgdriaClient as YgdriaClientClass } from "@ygdria/api-client";
import { isRemoteConnectTimeout, RemoteProxyClient } from "../app/RemoteProxyClient";
import type { Locale } from "../lib/i18n";
import { t } from "../lib/i18n";
import { loadRemoteCredential, saveRemoteCredential } from "../lib/credentialStorage";
import { readSettings } from "../features/settings/settingsStore";
import {
  CALENDAR_NOTE_ID,
  SYNC_REBASELINE_REQUIRED,
  SYNC_SNAPSHOT_EXPIRED,
  SYSTEM_ROOT_NOTE_ID,
  SYSTEM_TRASH_NOTE_ID,
  orderSyncChanges,
} from "@ygdria/shared";
import { confirmRemoteCursor, localSyncPeerId, isRebaselineRequiredError } from "../lib/syncIdentity";
import {
  assertAuthConfigSupported,
  deriveAccessSecret,
  generateSaltB64,
  srpBeginLogin,
  srpDeriveClientSession,
  srpRegister,
  srpVerifyServer,
} from "../lib/client-crypto";

/** Subset of YgdriaClient needed for attachment transfer in sync. */
type AttachmentTransferClient = Pick<
  YgdriaClient,
  "hasAttachmentByHash" | "downloadAttachmentByHash" | "uploadAttachmentByHash" | "syncNoteContent" | "syncNoteContentBatch"
>;

/** Which push direction produced the rejection: "upload" means the remote kept
 * a newer version and our edit lost there; "download" means our newer local
 * version rejected the peer's incoming change (which the next upload will
 * overwrite on the remote). */
export type SyncConflictDirection = "upload" | "download";

/** A note whose edit lost to last-write-wins during sync. Captured so the user
 * can consciously choose which side to keep instead of silently losing the
 * losing edit. Both sides are snapshotted at detection time so the dialog
 * always diffs the versions that actually diverged. */
export type SnapshotProperties = { tags: string[]; codeLanguage?: string };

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

const DESKTOP_ONBOARDING_COMPLETE_KEY = "ygdria.desktop-onboarding-complete";
const SYNC_POLL_MS = 15_000;
const SYNC_BACKOFF_MS = [30_000, 60_000, 120_000, 300_000];

/** Notes provisioned by every database; they are never mergeable content. */
const SYSTEM_NOTE_IDS = new Set([SYSTEM_ROOT_NOTE_ID, SYSTEM_TRASH_NOTE_ID, CALENDAR_NOTE_ID]);

export function isInvalidDeviceToken(error: unknown) {
  // Desktop requests are wrapped by RemoteProxyClient with the request method
  // and path (for example: "Invalid device token（GET /api/v1/sync/changes…）").
  // A 403 can be returned by a proxy or WAF and must never be mistaken for a
  // stale device credential.  Preserve the explicit server wording as a
  // backwards-compatible fallback for older IPC transports that did not
  // expose statusCode.
  if (!(error instanceof Error)) return false;
  const statusCode = (error as Error & { statusCode?: unknown }).statusCode;
  return statusCode === 401 || /invalid device token/i.test(error.message);
}

function formatSyncBytes(bytes: number) {
  return bytes < 1024 * 1024
    ? `${Math.ceil(bytes / 1024)} KiB`
    : `${(bytes / 1024 / 1024).toFixed(1)} MiB`;
}

type UseSyncOptions = {
  client: YgdriaClient;
  locale: Locale;
  refreshTree: () => void;
  openSettings: () => void;
  deviceAccess: string;
  session: {
    setup: (password: string) => Promise<void>;
    unlock: (password: string, salt: string, verifier: string) => Promise<void>;
    lock: () => void;
    salt: string | null;
    verifier: string | null;
    timeoutMs: number;
  };
  setProtectedSession: (
    updater: (current: { configured: boolean; unlocked: boolean; timeoutMs: number }) => {
      configured: boolean;
      unlocked: boolean;
      timeoutMs: number;
    },
  ) => void;
  showToast: (message: string) => void;
  isDesktopApp: boolean;
  dirty?: boolean;
  setApplyingSnapshot?: (active: boolean) => void;
  flushDrafts?: () => Promise<boolean>;
  isEditing?: () => boolean;
  isBlocked?: (id: string) => boolean;
  hasDrafts?: () => boolean;
  draftBase?: (id: string) => { version: number; updatedAt: string } | undefined;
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
  return opts.state === "pending" &&
    opts.isDesktop &&
    !opts.syncing &&
    !opts.syncLocked &&
    !opts.remoteReauthRequired &&
    opts.remoteClientAvailable;
}

function isRetryableSyncTransportError(error: unknown) {
  if (error instanceof Error && "statusCode" in error) return false;
  if (isRemoteConnectTimeout(error)) return true;
  const message = error instanceof Error ? error.message : String(error);
  return /remote request failed|remote proxy request failed|fetch failed|failed to fetch|network error|econnreset|econnrefused|eai_again|enotfound|etimedout|connect timeout|timed out|socket hang up/i.test(message);
}

export function useSync({
  client,
  locale,
  refreshTree,
  openSettings,
  deviceAccess,
  session,
  setProtectedSession,
  showToast,
  isDesktopApp,
  dirty = false, setApplyingSnapshot, flushDrafts, isEditing, isBlocked, hasDrafts, draftBase,
}: UseSyncOptions) {
  const queryClient = useQueryClient();
  // --- Remote client state ---
  const [remoteClient, setRemoteClient] = useState<
    RemoteProxyClient | YgdriaClient | null | undefined
  >(undefined);
  const [desktopOnboarding, setDesktopOnboarding] = useState<"checking" | "required" | "complete">(
    isDesktopApp ? "checking" : "complete",
  );
  const [remoteReauthRequired, setRemoteReauthRequired] = useState(false);
  const remoteAuthEpochRef = useRef(0);
  const remoteReauthInProgressRef = useRef(false);
  const [pendingSyncServerUrl, setPendingSyncServerUrl] = useState<string>();

  // --- Sync state ---
  const [syncState, setSyncState] = useState<"unconfigured" | "synced" | "pending">("unconfigured");
  const [syncProgress, setSyncProgress] = useState<string>();
  const [syncing, setSyncing] = useState(false);
  const [lastSyncedAtByPeer, setLastSyncedAtByPeer] = useState<Record<string, number>>(() => {
    try {
      const stored = JSON.parse(window.localStorage.getItem("ygdria.sync.lastSyncedAt") ?? "{}");
      return stored && typeof stored === "object" && !Array.isArray(stored) ? stored as Record<string, number> : {};
    } catch {
      return {};
    }
  });
  const [syncItemCount, setSyncItemCount] = useState<{ out: number; in: number }>({ out: 0, in: 0 });
  const [checkError, setCheckError] = useState<string>();
  const [lastSyncError, setLastSyncError] = useState<string | undefined>();
  const [syncConflictsByPeer, setSyncConflictsByPeer] = useState<Record<string, SyncConflict[]>>(() => {
    try {
      const raw = window.localStorage.getItem("ygdria.sync.conflicts");
      const stored = raw ? JSON.parse(raw) : {};
      if (!stored || typeof stored !== "object" || Array.isArray(stored)) return {};
      // Records written before system notes were excluded from sync can still
      // name them; those conflicts cannot be resolved through the note API.
      return Object.fromEntries(
        Object.entries(stored as Record<string, SyncConflict[]>).map(([peer, list]) => [
          peer,
          Array.isArray(list) ? list.filter((item) => !SYSTEM_NOTE_IDS.has(item?.noteId)) : [],
        ]),
      );
    } catch {
      return {};
    }
  });
  const activeSyncPeer = remoteClient?.peerId();
  const lastSyncedAt = activeSyncPeer ? lastSyncedAtByPeer[activeSyncPeer] : undefined;
  const syncConflicts = activeSyncPeer ? (syncConflictsByPeer[activeSyncPeer] ?? []) : [];

  // Pending conflicts and last-sync status are scoped to their remote peer so
  // switching servers can never surface or resolve another server's conflict.
  useEffect(() => {
    try {
      window.localStorage.setItem("ygdria.sync.conflicts", JSON.stringify(syncConflictsByPeer));
      window.localStorage.setItem("ygdria.sync.lastSyncedAt", JSON.stringify(lastSyncedAtByPeer));
    } catch {
      /* ignore quota / serialization errors */
    }
  }, [syncConflictsByPeer, lastSyncedAtByPeer]);
  const syncEpochRef = useRef(0);
  const [syncAfterBootstrap, setSyncAfterBootstrap] = useState(false);
  const [pendingBaseline, setPendingBaseline] = useState<string>();
  const editing = Boolean(isEditing?.());
  // Refs mirror the corresponding state values so the periodic-check effect
  // can read the latest values without listing them as dependencies (which
  // would re-run the effect and add extra checks beyond the 15 s tick).
  const syncingRef = useRef(syncing);
  syncingRef.current = syncing;
  const syncConflictsByPeerRef = useRef(syncConflictsByPeer);
  syncConflictsByPeerRef.current = syncConflictsByPeer;
  const remoteReauthRequiredRef = useRef(remoteReauthRequired);
  remoteReauthRequiredRef.current = remoteReauthRequired;
  const remoteClientRef = useRef(remoteClient);
  remoteClientRef.current = remoteClient;
  // Synchronous lock shared by every sync entry point, including the manual,
  // bootstrap and auto-sync paths.
  const syncLockRef = useRef(false);
  const pollRetry = useRef({ failures: 0, until: 0 });
  const schedulePoll = useRef<((delay: number) => void) | undefined>(undefined);
  useEffect(() => {
    pollRetry.current = { failures: 0, until: 0 };
  }, [activeSyncPeer]);
  const finishSyncRound = useCallback((error?: unknown) => {
    if (!isDesktopApp || remoteClient !== remoteClientRef.current) return;
    const { failures } = pollRetry.current;
    if (error !== undefined && isRetryableSyncTransportError(error)) {
      const delay = SYNC_BACKOFF_MS[Math.min(failures, SYNC_BACKOFF_MS.length - 1)];
      pollRetry.current = { failures: failures + 1, until: Date.now() + delay };
      schedulePoll.current?.(delay);
    } else if (failures) {
      pollRetry.current = { failures: 0, until: 0 };
      schedulePoll.current?.(SYNC_POLL_MS);
    }
  }, [isDesktopApp, remoteClient]);
  // Temporary read positions never acknowledge skipped rows to either database.
  const heldPages = useRef(new Map<string, { base: number; cursor: number; ids: Set<string> }>());
  const overlappingEdits = useRef(new Map<string, Map<string, RejectedSyncChange>>());
  // A resolved conflict must not be detected again when the unchanged remote
  // row remains ahead of the local cursor. Clear the marker after that row is
  // applied or deliberately skipped and its cursor is durably advanced.
  const resolvedConflictNotes = useRef(new Set<string>());

  // --- Remote client init ---
  useEffect(() => {
    const load = async () => {
      if (isDesktopApp) {
        const status = await window.ygdria?.remote?.status();
        if (status?.configured && status.serverUrl) {
          setRemoteClient(new RemoteProxyClient(status.serverUrl, locale));
          setDesktopOnboarding("complete");
          return;
        }
        setRemoteClient(null);
        setDesktopOnboarding(
          window.localStorage.getItem(DESKTOP_ONBOARDING_COMPLETE_KEY) === "true"
            ? "complete"
            : "required",
        );
        return;
      }
      try {
        const credential = await loadRemoteCredential();
        const isNative = Capacitor.isNativePlatform();
        // On mobile the authoritative server address is the "与 Linux 服务端同步的地址"
        // (syncServerUrl) from settings — not the address auto-saved alongside
        // the device credential. Other platforms keep using the credential's
        // server URL. Fall back to the credential's serverUrl for legacy mobile
        // installs that have not set syncServerUrl yet.
        const targetUrl = isNative
          ? readSettings().syncServerUrl?.trim() || credential?.serverUrl
          : credential?.serverUrl;
        setRemoteClient(
          // A device token is scoped to its issuing server. Never send a
          // credential recovered for one server to a newly configured URL.
          targetUrl && credential?.deviceToken && credential.serverUrl === targetUrl
            ? new YgdriaClientClass(targetUrl, undefined, credential.deviceToken)
            : null,
        );
      } catch {
        setRemoteClient(null);
      }
    };
    void load();
  }, [isDesktopApp]);

  const showSyncComplete = useCallback(() => {
    showToast(t(locale, "syncComplete"));
  }, [locale, showToast]);

  const heldPosition = useCallback((key: string, base: number, peer: string) => {
    const saved = heldPages.current.get(key);
    if (!saved || saved.base !== base) return;
    const conflicts = syncConflictsByPeerRef.current[peer];
    return [...saved.ids].every((id) => isBlocked?.(id) || conflicts?.some((c) => c.noteId === id))
      ? saved : undefined;
  }, [isBlocked]);

  const computeSyncState = useCallback(
    async (peer: string): Promise<"synced" | "pending" | "held"> => {
      if (!remoteClient) return "pending";
      const [outgoingCursor, incomingCursor] = await Promise.all([
        client.getSyncCursor(`out:${peer}`),
        client.getSyncCursor(`in:${peer}`),
      ]);
      if (incomingCursor.advancedAt === null) return "pending";
      // Probing the remote under our own peer id doubles as the liveness ping
      // for a device that only ever pulls: a peer that stays caught up never
      // calls /advance, so without this it would eventually look abandoned and
      // be pushed back onto the snapshot baseline for no reason.
      const upload = heldPosition("out:" + peer, outgoingCursor.lastAdvanceId, peer);
      const download = heldPosition("in:" + peer, incomingCursor.lastAdvanceId, peer);
      const [outgoing, incoming] = await Promise.all([
        client.syncChanges(upload?.cursor ?? outgoingCursor.lastAdvanceId, 1, undefined, true),
        remoteClient
          .syncChanges(download?.cursor ?? incomingCursor.lastAdvanceId, 1, undefined, true, localSyncPeerId())
          .catch((error: unknown) => {
            // Being gated is pending work, not a broken status check: report it
            // as "pending" so the next sync run rechecks the durable cursor.
            if (isRebaselineRequiredError(error)) return null;
            throw error;
          }),
      ]);
      if (!incoming || outgoing.changes.length || incoming.changes.length) return "pending";
      return upload || download ? "held" : "synced";
    },
    [client, remoteClient, heldPosition],
  );

  const checkSyncState = useCallback(async (): Promise<"unconfigured" | "synced" | "pending" | "held"> => {
    if (deviceAccess !== "ready" || !remoteClient) {
      setSyncState("unconfigured");
      return "unconfigured";
    }
    const epoch = syncEpochRef.current;
    const state = await computeSyncState(remoteClient.peerId());
    if (epoch === syncEpochRef.current && remoteClient === remoteClientRef.current) {
      setSyncState(state === "held" ? "pending" : state);
      setCheckError(undefined);
      if (state === "synced") setLastSyncError(undefined);
    }
    return state;
  }, [computeSyncState, deviceAccess, remoteClient]);

  const syncNow = useCallback(() => {
    if (!remoteClient) {
      openSettings();
      return;
    }
    if (syncLockRef.current) return;
    syncLockRef.current = true;
    const authEpoch = remoteAuthEpochRef.current;
    const syncEpoch = ++syncEpochRef.current;
    setSyncing(true);
    setCheckError(undefined);
    setSyncProgress(t(locale, "syncPreparing"));
    return (async () => {
      // A desktop mirror is a separate SQLite library. Sync deliberately does
      // not replicate protected_session_* settings. The first configured
      // device seeds an empty server; once present, the server record is
      // canonical and is adopted by every device before ciphertext sync.
      if (isDesktopApp) {
        const remoteProtected = await remoteClient.protectedSession();
        const localProtected = await client.protectedSession();
        const action = protectedSessionSyncAction(localProtected, remoteProtected);
        if (action === "publish-local") {
          await remoteClient.setupProtectedSession(
            localProtected.salt!,
            localProtected.verifier!,
            localProtected.timeoutMs,
          );
        } else if (action === "adopt-remote") {
          const differsFromActiveSession =
            session.salt !== remoteProtected.salt || session.verifier !== remoteProtected.verifier;
          if (session.salt !== null && differsFromActiveSession) session.lock();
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
      const overlaps = overlappingEdits.current.get(peer) ?? new Map<string, RejectedSyncChange>();
      overlappingEdits.current.set(peer, overlaps);
      const blocked = (id: string) =>
        Boolean(
          isBlocked?.(id) ||
          syncConflictsByPeerRef.current[remoteClient.peerId()]?.some((item) => item.noteId === id),
        );
      type Change = Awaited<ReturnType<YgdriaClient["syncChanges"]>>["changes"][number];
      const resume = (direction: "in" | "out", base: number) => {
        const key = direction + ":" + peer;
        const saved = heldPosition(key, base, peer);
        if (saved) {
          deferred = true;
          return { ...saved, ids: new Set(saved.ids), key };
        }
        heldPages.current.delete(key);
        return { key, base, cursor: base, ids: new Set<string>() };
      };
      let deferred = false;
      const BATCH_CONTENT_CHUNK_SIZE = 80;
      const hydrateNoteContents = async <
        T extends { entityType: string; changeKind: string; data: Record<string, unknown> | null },
      >(
        changes: T[],
        source: AttachmentTransferClient,
        snapshotSession?: string,
        shouldStop?: () => boolean,
      ): Promise<T[]> => {
        // Collect indices of notes that need content hydration
        const pending: Array<{ index: number; id: string; hash: string }> = [];
        for (let i = 0; i < changes.length; i++) {
          const c = changes[i];
          if (
            c.entityType === "note" &&
            c.changeKind !== "deleted" &&
            c.data &&
            typeof c.data.contentHash === "string" &&
            typeof c.data.contentData !== "string"
          )
            pending.push({ index: i, id: String(c.data.id), hash: c.data.contentHash });
        }
        if (pending.length === 0) return changes;

        const result = [...changes] as T[];
        // Process in chunks to stay within server limits and response size bounds
        for (let offset = 0; offset < pending.length; offset += BATCH_CONTENT_CHUNK_SIZE) {
          if (shouldStop?.()) break;
          const chunk = pending.slice(offset, offset + BATCH_CONTENT_CHUNK_SIZE);
          const ids = chunk.map((p) => p.id);
          const hashes = chunk.map((p) => p.hash);
          const batch = await source.syncNoteContentBatch(ids, hashes, snapshotSession);
          await mapWithConcurrency(chunk, 3, async (entry) => {
            if (shouldStop?.()) return;
            const content = batch.contents[entry.id] ??
              await source.syncNoteContent(entry.id, entry.hash, snapshotSession);
            if (content.contentHash !== entry.hash)
              throw new Error("Sync note content hash differs from metadata");
            result[entry.index] = { ...result[entry.index], data: { ...result[entry.index].data!, ...content } } as T;
          });
        }
        return result;
      };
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
            resolvedConflictNotes.current.has(change.entityId)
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
            const label = t(locale, direction === "out" ? "syncUploadMeta" : "syncDownloadMeta");
            setSyncProgress(`${label} · ${page.changes.length} · ${formatSyncBytes(page.stats?.serializedBytes ?? 0)}`);
            setSyncItemCount((current) => ({ ...current, [direction]: page.changes.length }));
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
                if (base && Number.isFinite(version) && Number.isFinite(updated) &&
                    (version > base.version || updated > Date.parse(base.updatedAt))) {
                  overlaps.set(change.entityId, {
                    entityId: change.entityId, entityType: "note",
                    localVersion: version, localUpdatedAt: updated,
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
      const ATTACHMENT_TRANSFER_CONCURRENCY = 6;
      const copyAttachments = async (
        changes: Array<{
          entityType: string;
          changeKind: string;
          data: Record<string, unknown> | null;
        }>,
        source: AttachmentTransferClient,
        destination: AttachmentTransferClient,
        destinationOrigin?: "remote",
        rejectedNoteIds?: ReadonlySet<string>,
        shouldStop?: () => boolean,
      ) => {
        // References use stable IDs even when several IDs share the same bytes.
        const refsById = new Map<string, { id: string; contentHash: string; filename: string; noteId: string }>();
        for (const change of changes) {
          if (change.entityType !== "note" || change.changeKind === "deleted" || !change.data) continue;
          const noteId = typeof change.data.id === "string" ? change.data.id : undefined;
          if (!noteId || rejectedNoteIds?.has(noteId)) continue;
          const refs = Array.isArray(change.data.attachmentRefs)
            ? (change.data.attachmentRefs as Array<{ id?: string; contentHash?: string; filename?: string }>)
            : [];
          for (const ref of refs) {
            if (!ref.id || !ref.contentHash || !ref.filename) continue;
            if (!refsById.has(ref.id)) {
              refsById.set(ref.id, { id: ref.id, contentHash: ref.contentHash, filename: ref.filename, noteId });
            }
          }
        }
        const entries = [...refsById.values()];
        const total = entries.length;
        if (total === 0) return;

        let completed = 0;
        function updateProgress() {
          completed += 1;
          setSyncProgress(`${t(locale, "syncAttachments")} ${completed}/${total}`);
        }

        // Establish a source file per hash before copying missing references.
        const byHash = new Map<string, typeof entries>();
        for (const ref of entries) {
          const group = byHash.get(ref.contentHash);
          if (group) group.push(ref);
          else byHash.set(ref.contentHash, [ref]);
        }
        type Ref = (typeof entries)[number];
        const transfer = async (ref: Ref, reuse: boolean) => {
          try {
            const upload = (data: Blob | null) => destination.uploadAttachmentByHash(
              ref.contentHash, ref.noteId, ref.filename, data, destinationOrigin, ref.id,
            );
            if (reuse) {
              try {
                await upload(null);
                return true;
              } catch (error) {
                // The reusable file can disappear between the check and copy.
                if ((error as { statusCode?: number } | null)?.statusCode !== 404 ||
                    !(error instanceof Error) || !/attachment.*not found/i.test(error.message)) throw error;
              }
            }
            const { blob } = await source.downloadAttachmentByHash(ref.contentHash);
            if (shouldStop?.()) return;
            await upload(blob);
            return true;
          } catch (error) {
            // A permanently deleted note may have rejected the change.
            if ((error as { statusCode?: number } | null)?.statusCode !== 404 ||
                !(error instanceof Error) || !/note not found/i.test(error.message)) throw error;
            return false;
          } finally {
            updateProgress();
          }
        };
        const aliases: Ref[] = [];
        await mapWithConcurrency([...byHash.values()], ATTACHMENT_TRANSFER_CONCURRENCY, async (group) => {
          for (let offset = 0; offset < group.length; offset += 64) {
            if (shouldStop?.()) return;
            const chunk = group.slice(offset, offset + 64);
            const hash = chunk[0].contentHash;
            const batch = chunk.length > 1
              ? await destination.hasAttachmentByHash(hash, undefined, chunk.map((ref) => ref.id))
              : undefined;
            if (batch?.matchedIds) {
              const matched = new Set(batch.matchedIds);
              let reusable = batch.exists;
              for (const ref of chunk) {
                if (shouldStop?.()) return;
                if (matched.has(ref.id)) updateProgress();
                else if (reusable) aliases.push(ref);
                else reusable = !!(await transfer(ref, false));
              }
              continue;
            }
            // Older peers only support a single reference per lookup.
            for (const ref of chunk) {
              if (shouldStop?.()) return;
              const existing = await destination.hasAttachmentByHash(hash, ref.id);
              if (shouldStop?.()) return;
              if (existing.id === ref.id) updateProgress();
              else await transfer(ref, !!existing.canReuse);
            }
          }
        });
        await mapWithConcurrency(aliases, ATTACHMENT_TRANSFER_CONCURRENCY, async (ref) => {
          if (!shouldStop?.()) await transfer(ref, true);
        });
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
            resolvedConflictNotes.current.add(conflict.noteId);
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
          const current = syncConflictsByPeerRef.current;
          const byId = new Map((current[peer] ?? []).map((item) => [item.noteId, item]));
          byId.set(conflict.noteId, conflict);
          const next = { ...current, [peer]: Array.from(byId.values()) };
          // Persist before cursor advancement or any operation that can fail.
          window.localStorage.setItem("ygdria.sync.conflicts", JSON.stringify(next));
          syncConflictsByPeerRef.current = next;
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
          note.isProtected ? undefined : {
            tags: note.tags ?? [],
            codeLanguage: note.type === "code" ? note.codeLanguage ?? "plaintext" : undefined,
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
            : syncConflictsByPeerRef.current[peer]?.length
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
        heldPages.current.delete("in:" + peer);
        heldPages.current.delete("out:" + peer);
        console.info("Sync baseline started", { reason, stage, cursor });
        const label = t(
          locale,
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
            if (
              change.entityType === "note" &&
              resolvedConflictNotes.current.has(change.entityId)
            )
              resolvedSnapshotNotes.add(change.entityId);
          }
          const pendingChanges = snapshot.changes.filter(
            (change) =>
              !(
                change.entityType === "note" &&
                resolvedSnapshotNotes.has(change.entityId)
              ),
          );
          const hydrated = await hydrateNoteContents(
            pendingChanges,
            remoteClient,
            sessionId,
            postponeSnapshot,
          );
          if (postponeSnapshot()) return;
          for (const change of snapshot.changes)
            if (change.entityType === "note" && change.changeKind !== "deleted") presentIds.push(change.entityId);
          beginSnapshotWrite();
          const pushResult = await client.pushSyncChanges(hydrated, "remote", undefined,
            (rejected) => persistConflict(rejected, "download"), peer);
          if (postponeSnapshot()) return;
          const rejectedNotes = new Set(
            pushResult.rejected.filter((r) => r.entityType === "note").map((r) => r.entityId),
          );
          for (const id of rejectedNotes) {
            if (resolvedConflictNotes.current.has(id)) {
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
          const result = await client.reconcileSnapshot(peer, presentIds, t(locale, "syncRecoverySuffix"), snapshot.generation ?? 0);
          if (result.recovered.length) showToast(t(locale, "syncRecoveredNotes", { count: String(result.recovered.length) }));
          if (postponeSnapshot()) return;
        }
        await client.advanceSyncCursor(`in:${peer}`, snapshot.maxChangeId);
        await confirmRemoteCursor(remoteClient, selfPeer, snapshot.maxChangeId, sessionId);
        for (const id of resolvedSnapshotNotes)
          resolvedConflictNotes.current.delete(id);
      };
      const rebaselineFromSnapshot = async () => {
        try {
          for (let attempt = 0; ; attempt++) {
            try {
              await rebaselineFromSnapshotAttempt();
              return;
            } catch (error) {
              if ((error as { code?: string } | null)?.code !== SYNC_SNAPSHOT_EXPIRED || attempt >= 2) throw error;
            }
          }
        } finally {
          // A request to edit may arrive after a page was sent to SQLite.
          if (snapshotWritten) {
            try {
              await queryClient.invalidateQueries({ queryKey: ["note"] });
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
              await confirmRemoteCursor(remoteClient, selfPeer, cursor);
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
          entityType === "placement" ||
          entityType === "placement-order" ||
          entityType === "revision";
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
          const pushResult = await remoteClient.pushSyncChanges(
            batch,
            undefined,
            selfPeer,
            (rejected) => persistConflict(rejected, "upload"),
          );
          const rejectedNotes = new Set(
            pushResult.rejected.filter((r) => r.entityType === "note").map((r) => r.entityId),
          );
          await copyAttachments(
            batch,
            client,
            remoteClient,
            undefined,
            rejectedNotes,
          );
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
            heldPages.current.set(upload.key, { ...upload, cursor: outgoing.cursor });
          } else if (deferredOutgoing.length === 0) {
            await client.advanceSyncCursor(upload.key, outgoing.cursor);
            upload.base = outgoing.cursor;
          }
          if (!outgoing.hasMore) break;
          outgoing = await readOutgoing(outgoing.cursor);
        }
        if (deferredOutgoing.length > 0) {
          await pushInBatches(deferredOutgoing.splice(0), pushOutgoingBatch);
          if (upload.ids.size) {
            heldPages.current.set(upload.key, { ...upload, cursor: lastOutgoingCursor });
          } else {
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
          const pushResult = await client.pushSyncChanges(
            batch,
            "remote",
            undefined,
            (rejected) => persistConflict(rejected, "download"),
            peer,
          );
          const rejectedNotes = new Set(
            pushResult.rejected.filter((r) => r.entityType === "note").map((r) => r.entityId),
          );
          for (const id of rejectedNotes) {
            if (resolvedConflictNotes.current.has(id)) {
              rejectedNotes.delete(id);
              incoming.resolvedNotes.add(id);
            } else download.ids.add(id);
          }
          await copyAttachments(batch, remoteClient, client, "remote", rejectedNotes);
        };
        const commitIncomingCursor = async (committedCursor: number) => {
          await client.advanceSyncCursor(download.key, committedCursor);
          for (const id of incoming.resolvedNotes)
            resolvedConflictNotes.current.delete(id);
          download.base = committedCursor;
          // Mirror the position back to the remote. Without this the server
          // never learns that anyone consumed the batch, so its change log and
          // the tombstones behind it could never be pruned.
          stage = "confirm-download";
          cursor = committedCursor;
          await confirmRemoteCursor(remoteClient, selfPeer, committedCursor);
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
            heldPages.current.set(download.key, { ...download, cursor: incoming.cursor });
          } else if (deferredIncoming.length === 0) {
            await commitIncomingCursor(incoming.cursor);
          }
          if (!incoming.hasMore) break;
          incoming = await readIncoming(incoming.cursor);
        }
        if (deferredIncoming.length > 0) {
          await pushInBatches(deferredIncoming.splice(0), pushIncomingBatch);
          if (download.ids.size) {
            heldPages.current.set(download.key, { ...download, cursor: lastIncomingCursor });
          } else {
            await commitIncomingCursor(lastIncomingCursor);
          }
        }
      };
      await runSyncPass();
      await refreshTree();
      // Sync writes remote changes directly into the local database. Refresh
      // the note queries as well so an already-open note does not keep showing
      // the pre-sync content from React Query's cache.
      await queryClient.invalidateQueries({ queryKey: ["note"] });
      if (deferred) {
        if (syncEpoch === syncEpochRef.current) {
          setSyncState("pending");
          setSyncItemCount({ out: 0, in: 0 });
        }
        return;
      }
      const finalState = await computeSyncState(peer);
      if (syncEpoch === syncEpochRef.current) setSyncState(finalState === "held" ? "pending" : finalState);
      if (syncEpoch === syncEpochRef.current) {
        setLastSyncedAtByPeer((current) => ({ ...current, [peer]: Date.now() }));
        setLastSyncError(undefined);
        setSyncItemCount({ out: 0, in: 0 });
      }
      showSyncComplete();
    })()
      .then(() => {
        if (syncEpoch === syncEpochRef.current && authEpoch === remoteAuthEpochRef.current)
          finishSyncRound();
      })
      .catch((error) => {
        if (syncEpoch === syncEpochRef.current && authEpoch === remoteAuthEpochRef.current)
          finishSyncRound(error);
        console.error("Immediate sync failed", error);
        const message = isRemoteConnectTimeout(error)
          ? t(locale, "syncConnectTimeout")
          : error instanceof Error ? error.message : String(error);
        showToast(`${t(locale, "syncFailed")}${message ? `: ${message}` : ""}`);
        setSyncProgress(`${t(locale, "syncFailedRetry")}: ${message}`);
        if (syncEpoch === syncEpochRef.current) {
          setSyncState("pending");
          setLastSyncError(message);
        }
        if (
          isDesktopApp &&
          isInvalidDeviceToken(error) &&
          authEpoch === remoteAuthEpochRef.current &&
          !remoteReauthInProgressRef.current
        )
          setRemoteReauthRequired(true);
        // Transport failures are retried by the scheduler.
        else if (!isRetryableSyncTransportError(error)) openSettings();
      })
      .finally(() => {
        if (syncEpoch === syncEpochRef.current) {
          setSyncing(false);
          syncLockRef.current = false;
          setSyncProgress(undefined);
        }
      });
  }, [
    client,
    locale,
    computeSyncState,
    finishSyncRound,
    heldPosition,
    isDesktopApp,
    openSettings,
    refreshTree,
    queryClient,
    remoteClient,
    showSyncComplete,
    isEditing, setApplyingSnapshot, isBlocked, hasDrafts, draftBase,
    showToast,
  ]);

  // Poll independently of view mode. Each batch checks draft and conflict state.
  const checkAfterWrite = useRef<(() => void) | undefined>(undefined);
  useEffect(() => {
    let cancelled = false;
    let checking = false;
    const refreshSyncState = (online = false) => {
      if (checking || syncLockRef.current || remoteReauthRequiredRef.current) return;
      if (!online && Date.now() < pollRetry.current.until) return;
      checking = true;
      const epoch = syncEpochRef.current;
      const authEpoch = remoteAuthEpochRef.current;
      const isCurrent = () =>
        !cancelled && epoch === syncEpochRef.current && authEpoch === remoteAuthEpochRef.current;
      void checkSyncState()
        .then((state) => {
          if (!isCurrent()) return;
          // A pending check and its automatic transfer count as one round.
          if (
            state === "held" ||
            !shouldAutoSync({
              state,
              syncing: syncingRef.current,
              remoteReauthRequired: remoteReauthRequiredRef.current,
              remoteClientAvailable: Boolean(remoteClientRef.current),
              isDesktop: isDesktopApp,
              syncLocked: syncLockRef.current,
            })
          ) {
            if (state !== "unconfigured") finishSyncRound();
            return;
          }
          syncNow();
        })
        .catch((error) => {
          if (isCurrent()) {
            finishSyncRound(error);
            console.error("Unable to check sync status", error);
            setCheckError(isRemoteConnectTimeout(error)
              ? t(locale, "syncConnectTimeout")
              : error instanceof Error ? error.message : String(error));
            setSyncState("pending");
            if (
              isDesktopApp &&
              isInvalidDeviceToken(error) &&
              !remoteReauthInProgressRef.current
            )
              setRemoteReauthRequired(true);
          }
        })
        .finally(() => {
          checking = false;
        });
    };
    let timer: number;
    const schedule = (delay: number) => {
      window.clearTimeout(timer);
      timer = window.setTimeout(() => {
        schedule(SYNC_POLL_MS);
        refreshSyncState();
      }, delay);
    };
    schedulePoll.current = schedule;
    const remaining = pollRetry.current.until - Date.now();
    schedule(remaining > 0 ? remaining : SYNC_POLL_MS);
    const refresh = () => refreshSyncState();
    const reconnect = () => refreshSyncState(true);
    refresh();
    window.addEventListener("focus", refresh);
    window.addEventListener("online", reconnect);
    checkAfterWrite.current = refresh;
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      schedulePoll.current = undefined;
      window.removeEventListener("focus", refresh);
      window.removeEventListener("online", reconnect);
      checkAfterWrite.current = undefined;
    };
  }, [checkSyncState, finishSyncRound, isDesktopApp, locale]);

  // Check immediately when the last local write or conflict has settled.
  const busy = dirty || syncConflicts.length > 0;
  // Revalidate the cursor after editing. A transient refusal may have cleared.
  useEffect(() => {
    if (!pendingBaseline || editing || busy || hasDrafts?.() || syncing || syncLockRef.current ||
        deviceAccess !== "ready" || remoteReauthRequired || !remoteClient) return;
    setPendingBaseline(undefined);
    if (pendingBaseline === remoteClient.peerId()) void syncNow();
  }, [pendingBaseline, editing, busy, hasDrafts, syncing, deviceAccess, remoteReauthRequired, remoteClient, syncNow]);
  const previousBusy = useRef(busy);
  useEffect(() => {
    const wasBusy = previousBusy.current;
    previousBusy.current = busy;
    if (wasBusy && !busy && isDesktopApp) checkAfterWrite.current?.();
  }, [busy, isDesktopApp]);

  // --- Sync after bootstrap ---
  useEffect(() => {
    if (!syncAfterBootstrap || deviceAccess !== "ready" || !remoteClient) return;
    setSyncAfterBootstrap(false);
    syncNow();
  }, [deviceAccess, remoteClient, syncAfterBootstrap, syncNow]);

  // --- Reauthenticate ---
  const reauthenticateRemote = useCallback(
    async (password: string) => {
      if (!remoteClient) throw new Error(t(locale, "syncNotConfigured"));
      remoteReauthInProgressRef.current = true;
      remoteAuthEpochRef.current += 1;
      const config = await remoteClient.authConfig();
      assertAuthConfigSupported(config);
      if (!config.initialized || !config.accessSalt || !config.srpSalt)
        throw new Error(t(locale, "syncTargetNotInitialized"));
      const accessSecret = await deriveAccessSecret(password, config.accessSalt);
      const clientEphemeral = srpBeginLogin();
      const challenge = await remoteClient.srpLoginChallenge(clientEphemeral.public);
      const clientSession = srpDeriveClientSession(
        clientEphemeral,
        challenge.serverPublicEphemeral,
        challenge.srpSalt,
        accessSecret,
      );
      const credential = await remoteClient.srpLoginVerify(
        challenge.challengeId,
        clientEphemeral.public,
        clientSession.proof,
        t(locale, "deviceLabelDesktop"),
      );
      srpVerifyServer(clientEphemeral, clientSession, credential.serverSessionProof);
      if (credential.deviceToken) {
        (remoteClient as YgdriaClient).setDeviceToken(credential.deviceToken);
        if (!isDesktopApp && pendingSyncServerUrl)
          void saveRemoteCredential({
            serverUrl: pendingSyncServerUrl,
            deviceToken: credential.deviceToken,
          });
      }
      remoteReauthInProgressRef.current = false;
      setRemoteReauthRequired(false);
      setPendingSyncServerUrl(undefined);
      setSyncState("pending");
      syncNow();
    },
    [isDesktopApp, pendingSyncServerUrl, remoteClient, syncNow, locale],
  );

  // --- Migrate to empty server ---
  const migrateToEmptyServer = useCallback(
    async (serverUrl: string, password: string, label: string) => {
      if (!isDesktopApp) throw new Error(t(locale, "desktopOnlyMigration"));
      const checkMigration = () => {
        if (isEditing?.() || hasDrafts?.()) throw new Error(t(locale, "migrationRequiresSavedNotes"));
      };
      if (!isEditing?.() && hasDrafts?.() && flushDrafts && !(await flushDrafts()))
        throw new Error(t(locale, "migrationRequiresSavedNotes"));
      checkMigration();
      let target: URL;
      try {
        target = new URL(serverUrl);
      } catch {
        throw new Error(t(locale, "invalidServerUrl"));
      }
      if (target.protocol !== "https:") throw new Error(t(locale, "migrateRequiresHttps"));
      const localProtected = await client.protectedSession();
      if (!localProtected.salt || !localProtected.verifier)
        throw new Error(t(locale, "localProtectedNotConfigured"));
      await session.unlock(password, localProtected.salt, localProtected.verifier);
      checkMigration();
      await window.ygdria!.remote!.configure(target.origin);
      const remote = new RemoteProxyClient(target.origin, locale);
      const health = await remote.health();
      if (health.authInitialized || health.bootstrapped)
        throw new Error(t(locale, "targetAlreadyInitialized"));

      checkMigration();
      heldPages.current.clear();
      await client.advanceSyncCursor(`out:${target.origin}`, 0);
      await client.advanceSyncCursor(`in:${target.origin}`, 0);
      checkMigration();
      console.info("Sync baseline started", { reason: "empty-server-migration", cursor: 0 });
      await client.rebuildSyncBaseline();

      const accessSalt = generateSaltB64();
      const accessSecret = await deriveAccessSecret(password, accessSalt);
      const registration = srpRegister(accessSecret);
      checkMigration();
      await remote.initializeMasterPassword(
        accessSalt,
        registration.srpSalt,
        registration.verifier,
        localProtected.salt,
        localProtected.verifier,
        label,
      );
      // Register this peer's initial baseline on the freshly initialized empty
      // server so the subsequent sync pass does not hit `unknown-peer` and
      // run `reconcileSnapshot` against an empty server snapshot.
      const selfPeer = localSyncPeerId();
      const sessionId = crypto.randomUUID();
      checkMigration();
      const snapshot = await remote.syncSnapshot(0, 1, true, selfPeer, sessionId);
      await confirmRemoteCursor(remote, selfPeer, snapshot.maxChangeId, sessionId);
      await client.advanceSyncCursor(`in:${target.origin}`, snapshot.maxChangeId);
      setRemoteClient(remote);
      setPendingSyncServerUrl(target.origin);
      setProtectedSession((current) => ({ ...current, configured: true, unlocked: true }));
      setRemoteReauthRequired(false);
      setSyncState("pending");
      setSyncAfterBootstrap(true);
    },
    [client, isDesktopApp, session, setProtectedSession, locale, isEditing, hasDrafts, flushDrafts],
  );

  const removeSyncConflict = useCallback((
    noteId: string,
    _resolution?: "keepMine" | "takeTheirs" | "deleteRemote",
  ) => {
    const peer = remoteClient?.peerId();
    if (!peer) return;
    resolvedConflictNotes.current.add(noteId);
    const current = syncConflictsByPeerRef.current;
    const next = {
      ...current,
      [peer]: (current[peer] ?? []).filter((conflict) => conflict.noteId !== noteId),
    };
    syncConflictsByPeerRef.current = next;
    setSyncConflictsByPeer(next);
  }, [remoteClient]);

  return {
    // Remote client
    remoteClient,
    setRemoteClient,
    desktopOnboarding,
    setDesktopOnboarding,
    remoteReauthRequired,
    setRemoteReauthRequired,
    remoteAuthEpochRef,
    remoteReauthInProgressRef,
    pendingSyncServerUrl,
    setPendingSyncServerUrl,
    reauthenticateRemote,
    migrateToEmptyServer,
    // Sync
    syncState,
    syncProgress,
    syncing,
    lastSyncedAt,
    syncItemCount,
    lastSyncError: remoteClient ? checkError ?? lastSyncError : undefined,
    syncConflicts,
    removeSyncConflict,
    syncEpochRef,
    syncAfterBootstrap,
    setSyncAfterBootstrap,
    syncNow,
    checkSyncState,
    showSyncComplete,
  };
}
