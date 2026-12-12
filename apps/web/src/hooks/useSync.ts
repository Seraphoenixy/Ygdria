import { useCallback, useEffect, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { Capacitor } from "@capacitor/core";
import type { YgdriaClient, RejectedSyncChange } from "@ygdria/api-client";
import { YgdriaClient as YgdriaClientClass } from "@ygdria/api-client";
import { RemoteProxyClient } from "../app/RemoteProxyClient";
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
export type SyncConflict = {
  noteId: string;
  peerId: string;
  direction: SyncConflictDirection;
  detectedAt: number;
  title: string;
  noteType: "text" | "code";
  isProtected: boolean;
  mineContent: unknown;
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

/** Notes provisioned by every database; they are never mergeable content. */
const SYSTEM_NOTE_IDS = new Set([SYSTEM_ROOT_NOTE_ID, SYSTEM_TRASH_NOTE_ID, CALENDAR_NOTE_ID]);

/** Map in input order while keeping remote sync hydration within a small,
 * bounded connection pool. A snapshot may contain 500 note metadata records;
 * fetching all bodies at once can reset sockets in Electron or a reverse proxy. */
export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  mapper: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let nextIndex = 0;
  const workerCount = Math.min(Math.max(1, limit), items.length);
  let failure: { error: unknown } | undefined;
  await Promise.all(
    Array.from({ length: workerCount }, async () => {
      while (!failure && nextIndex < items.length) {
        const index = nextIndex;
        nextIndex += 1;
        try {
          results[index] = await mapper(items[index], index);
        } catch (error) {
          failure ??= { error };
        }
      }
    }),
  );
  if (failure) throw failure.error;
  return results;
}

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
  dirty = false, isBlocked, hasDrafts, draftBase,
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
  const overlappingEdits = useRef(new Map<string, Map<string, RejectedSyncChange>>());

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

  const computeSyncState = useCallback(
    async (peer: string): Promise<"synced" | "pending"> => {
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
      const [outgoing, incoming] = await Promise.all([
        client.syncChanges(outgoingCursor.lastAdvanceId, 1, undefined, true),
        remoteClient
          .syncChanges(incomingCursor.lastAdvanceId, 1, undefined, true, localSyncPeerId())
          .catch((error: unknown) => {
            // Being gated is pending work, not a broken status check: report it
            // as "pending" so the next sync run performs the re-baseline.
            if (isRebaselineRequiredError(error, SYNC_REBASELINE_REQUIRED)) return null;
            throw error;
          }),
      ]);
      return !incoming || outgoing.changes.length || incoming.changes.length ? "pending" : "synced";
    },
    [client, remoteClient],
  );

  const checkSyncState = useCallback(async (): Promise<"unconfigured" | "synced" | "pending"> => {
    if (deviceAccess !== "ready" || !remoteClient) {
      setSyncState("unconfigured");
      return "unconfigured";
    }
    const epoch = syncEpochRef.current;
    const state = await computeSyncState(remoteClient.peerId());
    if (epoch === syncEpochRef.current) setSyncState(state);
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
      const canTransfer = (change: Change) => {
        if (change.entityType === "note") return !blocked(change.entityId);
        const row = change.data;
        return ![row?.noteId, row?.sourceNoteId, row?.targetNoteId].some(
          (id) => typeof id === "string" && blocked(id),
        );
      };
      let deferred = false;
      const BATCH_CONTENT_CHUNK_SIZE = 80;
      const hydrateNoteContents = async <
        T extends { entityType: string; changeKind: string; data: Record<string, unknown> | null },
      >(
        changes: T[],
        source: AttachmentTransferClient,
        snapshotSession?: string,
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
          const chunk = pending.slice(offset, offset + BATCH_CONTENT_CHUNK_SIZE);
          const ids = chunk.map((p) => p.id);
          const hashes = chunk.map((p) => p.hash);
          const batch = await source.syncNoteContentBatch(ids, hashes, snapshotSession);
          await mapWithConcurrency(chunk, 3, async (entry) => {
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
      ) => {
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
            const held = hydrated.length !== page.changes.length;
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
            return { ...page, hydrated, held };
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

        // Serialize IDs for the same bytes so the first transfer can supply
        // later references without downloading the file again.
        const byHash = new Map<string, typeof entries>();
        for (const ref of entries) {
          const group = byHash.get(ref.contentHash);
          if (group) group.push(ref);
          else byHash.set(ref.contentHash, [ref]);
        }
        await mapWithConcurrency([...byHash.values()], ATTACHMENT_TRANSFER_CONCURRENCY, async (group) => {
          for (const ref of group) {
            try {
              const existing = await destination.hasAttachmentByHash(ref.contentHash, ref.id);
              if (existing.id === ref.id) continue;
              const upload = (data: Blob | null) => destination.uploadAttachmentByHash(
                ref.contentHash, ref.noteId, ref.filename, data, destinationOrigin, ref.id,
              );
              if (existing.canReuse) {
                try {
                  await upload(null);
                  continue;
                } catch (error) {
                  // The reusable file can disappear between the check and copy.
                  if ((error as { statusCode?: number } | null)?.statusCode !== 404 ||
                      !(error instanceof Error) || !/attachment.*not found/i.test(error.message)) throw error;
                }
              }
              await upload((await source.downloadAttachmentByHash(ref.contentHash)).blob);
            } catch (error) {
              // A permanently deleted note may have rejected the change.
              if ((error as { statusCode?: number } | null)?.statusCode !== 404 ||
                  !(error instanceof Error) || !/note not found/i.test(error.message)) throw error;
            } finally {
              updateProgress();
            }
          }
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
          if (
            onlyIfDifferent &&
            (conflict.isProtected ||
              conflict.theirsContent === undefined ||
              !conflict.mineVersion ||
              (conflict.title === conflict.theirsTitle &&
                JSON.stringify(conflict.mineContent) === JSON.stringify(conflict.theirsContent)))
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
        let theirsTitle: string | undefined;
        let theirsContent: unknown;
        try {
          const remoteNote = await remoteClient.getNote(rejected.entityId);
          if (remoteNote) {
            theirsTitle = typeof remoteNote.title === "string" ? remoteNote.title : undefined;
            theirsContent = remoteNote.content ?? null;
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
        }
        return {
          ...base,
          title: "",
          noteType: "text",
          isProtected: false,
          mineContent: null,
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
      /**
       * Rebuild the local mirror from the remote's full snapshot, then confirm
       * the resulting cursor back to the remote.
       *
       * This serves both the first-run baseline and the recovery path for a
       * peer the server has gated with SYNC_REBASELINE_REQUIRED. The closing
       * cursor confirmation is what lifts that gate and re-registers this
       * device, so it must run even when the snapshot came back empty.
       */
      const snapshotBlocked = () => hasDrafts?.() || syncConflictsByPeerRef.current[peer]?.length;
      const rebaselineFromSnapshotAttempt = async () => {
        if (snapshotBlocked()) { deferred = true; return; }
        const sessionId = crypto.randomUUID();
        const presentIds: string[] = [];
        let snapshot = await remoteClient.syncSnapshot(0, 500, true, selfPeer, sessionId);
        while (snapshot.changes.length) {
          setSyncProgress(`${t(locale, "syncDownloadBaseline")} · ${snapshot.changes.length}`);
          const hydrated = await hydrateNoteContents(snapshot.changes, remoteClient, sessionId);
          if (snapshotBlocked()) { deferred = true; return; }
          for (const change of snapshot.changes)
            if (change.entityType === "note" && change.changeKind !== "deleted") presentIds.push(change.entityId);
          const pushResult = await client.pushSyncChanges(hydrated, "remote", undefined,
            (rejected) => persistConflict(rejected, "download"), peer);
          const rejectedNotes = new Set(
            pushResult.rejected.filter((r) => r.entityType === "note").map((r) => r.entityId),
          );
          await copyAttachments(snapshot.changes, remoteClient, client, "remote", rejectedNotes);
          if (!snapshot.hasMore) break;
          snapshot = await remoteClient.syncSnapshot(snapshot.cursor, 500, true, selfPeer, sessionId);
        }
        if (snapshotBlocked()) { deferred = true; return; }
        if (snapshot.authoritative) {
          const result = await client.reconcileSnapshot(peer, presentIds, t(locale, "syncRecoverySuffix"), snapshot.generation ?? 0);
          if (result.recovered.length) showToast(t(locale, "syncRecoveredNotes", { count: String(result.recovered.length) }));
        }
        await client.advanceSyncCursor(`in:${peer}`, snapshot.maxChangeId);
        await confirmRemoteCursor(remoteClient, selfPeer, snapshot.maxChangeId, sessionId);
      };
      const rebaselineFromSnapshot = async () => {
        for (let attempt = 0; ; attempt++) {
          try {
            await rebaselineFromSnapshotAttempt();
            return;
          } catch (error) {
            if ((error as { code?: string } | null)?.code !== SYNC_SNAPSHOT_EXPIRED || attempt >= 2) throw error;
          }
        }
      };
      const runSyncPass = async () => {
        for (const [id, change] of overlaps) {
          if (blocked(id)) continue;
          await persistConflict([change], "download", true);
          overlaps.delete(id);
        }
        let incomingCursor = await client.getSyncCursor(`in:${peer}`);
        if (incomingCursor.advancedAt === null) {
          await rebaselineFromSnapshot();
          if (deferred) return;
          incomingCursor = await client.getSyncCursor(`in:${peer}`);
        }
        // Repair an interrupted remote acknowledgement, even on an empty pull.
        await confirmRemoteCursor(remoteClient, selfPeer, incomingCursor.lastAdvanceId);
        const outgoingCursor = await client.getSyncCursor(`out:${peer}`);
        const readOutgoing = (cursor: number) =>
          readIncrementalPage(
            client,
            () => client.syncChanges(cursor, 500, undefined, true),
            "out",
          );
        let outgoing = await readOutgoing(outgoingCursor.lastAdvanceId);
        let holdUpload = false;
        while (outgoing.changes.length) {
          holdUpload ||= outgoing.held;
          if (outgoing.hydrated.length) {
            const pushResult = await remoteClient.pushSyncChanges(
              outgoing.hydrated,
              undefined,
              selfPeer,
              (rejected) => persistConflict(rejected, "upload"),
            );
            const rejectedNotes = new Set(
              pushResult.rejected.filter((r) => r.entityType === "note").map((r) => r.entityId),
            );
            await copyAttachments(
              outgoing.hydrated,
              client,
              remoteClient,
              undefined,
              rejectedNotes,
            );
          }
          if (!holdUpload) await client.advanceSyncCursor(`out:${peer}`, outgoing.cursor);
          if (!outgoing.hasMore) break;
          outgoing = await readOutgoing(outgoing.cursor);
        }
        const readIncoming = (cursor: number) =>
          readIncrementalPage(
            remoteClient,
            () => remoteClient.syncChanges(cursor, 500, undefined, true, selfPeer),
            "in",
          );
        let incoming = await readIncoming(incomingCursor.lastAdvanceId);
        let holdDownload = false;
        while (incoming.changes.length) {
          holdDownload ||= incoming.held;
          if (incoming.hydrated.length) {
            // The local database also applies last-write-wins: a newer local note
            // rejects the incoming remote change. Surface that divergence too —
            // the next upload would otherwise overwrite the remote edit silently.
            const pushResult = await client.pushSyncChanges(
              incoming.hydrated,
              "remote",
              undefined,
              (rejected) => persistConflict(rejected, "download"),
              peer,
            );
            const rejectedNotes = new Set(
              pushResult.rejected.filter((r) => r.entityType === "note").map((r) => r.entityId),
            );
            await copyAttachments(incoming.hydrated, remoteClient, client, "remote", rejectedNotes);
          }
          if (!holdDownload) {
            await client.advanceSyncCursor(`in:${peer}`, incoming.cursor);
            // Mirror the position back to the remote. Without this the server
            // never learns that anyone consumed the batch, so its change log and
            // the tombstones behind it could never be pruned.
            await confirmRemoteCursor(remoteClient, selfPeer, incoming.cursor);
          }
          if (!incoming.hasMore) break;
          incoming = await readIncoming(incoming.cursor);
        }
      };
      try {
        await runSyncPass();
      } catch (error) {
        if (!isRebaselineRequiredError(error, SYNC_REBASELINE_REQUIRED)) throw error;
        if (!snapshotBlocked()) setSyncProgress(t(locale, "syncRebaselining"));
        await rebaselineFromSnapshot();
        if (!deferred) await runSyncPass();
      }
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
      if (syncEpoch === syncEpochRef.current) setSyncState(finalState);
      if (syncEpoch === syncEpochRef.current) {
        setLastSyncedAtByPeer((current) => ({ ...current, [peer]: Date.now() }));
        setLastSyncError(undefined);
        setSyncItemCount({ out: 0, in: 0 });
      }
      showSyncComplete();
    })()
      .catch((error) => {
        console.error("Immediate sync failed", error);
        const message = error instanceof Error ? error.message : String(error);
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
        // A transient transport failure is already retried for idempotent GETs
        // and the 15 s scheduler will retry the sync pass. Opening settings
        // here makes a momentary network drop look like a configuration error.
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
    isDesktopApp,
    openSettings,
    refreshTree,
    queryClient,
    remoteClient,
    showSyncComplete,
    isBlocked, hasDrafts, draftBase,
    showToast,
  ]);

  // Poll independently of view mode. Each batch checks draft and conflict state.
  const checkAfterWrite = useRef<(() => void) | undefined>(undefined);
  useEffect(() => {
    let cancelled = false;
    const refreshSyncState = () => {
      const authEpoch = remoteAuthEpochRef.current;
      void checkSyncState()
        .then((state) => {
          if (cancelled) return;
          if (
            !shouldAutoSync({
              state,
              syncing: syncingRef.current,
              remoteReauthRequired: remoteReauthRequiredRef.current,
              remoteClientAvailable: Boolean(remoteClientRef.current),
              isDesktop: isDesktopApp,
              syncLocked: syncLockRef.current,
            })
          )
            return;
          syncNow();
        })
        .catch((error) => {
          if (!cancelled) {
            console.error("Unable to check sync status", error);
            setSyncState("pending");
            if (
              isDesktopApp &&
              isInvalidDeviceToken(error) &&
              authEpoch === remoteAuthEpochRef.current &&
              !remoteReauthInProgressRef.current
            )
              setRemoteReauthRequired(true);
          }
        });
    };
    refreshSyncState();
    const interval = window.setInterval(refreshSyncState, 15_000);
    window.addEventListener("focus", refreshSyncState);
    checkAfterWrite.current = refreshSyncState;
    return () => {
      cancelled = true;
      window.clearInterval(interval);
      window.removeEventListener("focus", refreshSyncState);
      checkAfterWrite.current = undefined;
    };
  }, [checkSyncState, isDesktopApp]);

  // Check immediately when the last local write or conflict has settled.
  const busy = dirty || syncConflicts.length > 0;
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
      await window.ygdria!.remote!.configure(target.origin);
      const remote = new RemoteProxyClient(target.origin, locale);
      const health = await remote.health();
      if (health.authInitialized || health.bootstrapped)
        throw new Error(t(locale, "targetAlreadyInitialized"));

      await client.advanceSyncCursor(`out:${target.origin}`, 0);
      await client.advanceSyncCursor(`in:${target.origin}`, 0);
      await client.rebuildSyncBaseline();

      const accessSalt = generateSaltB64();
      const accessSecret = await deriveAccessSecret(password, accessSalt);
      const registration = srpRegister(accessSecret);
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
    [client, isDesktopApp, session, setProtectedSession, locale],
  );

  const removeSyncConflict = useCallback((noteId: string) => {
    const peer = remoteClient?.peerId();
    if (!peer) return;
    setSyncConflictsByPeer((current) => ({
      ...current,
      [peer]: (current[peer] ?? []).filter((conflict) => conflict.noteId !== noteId),
    }));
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
    lastSyncError,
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
