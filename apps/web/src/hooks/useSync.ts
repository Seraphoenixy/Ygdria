import { Capacitor } from "@capacitor/core";
import { useQueryClient } from "@tanstack/react-query";
import type { RejectedSyncChange, YgdriaClient } from "@ygdria/api-client";
import { YgdriaClient as YgdriaClientClass } from "@ygdria/api-client";
import {
  migrateLibrary,
  runSyncRound,
  shouldAutoSync,
  SYSTEM_NOTE_IDS,
  type SyncConflict,
} from "@ygdria/client-core/sync";
import { mobileEndpoint } from "@ygdria/contracts/mobile-endpoint";
import type { Locale } from "@ygdria/workspace-ui/i18n";
import { t } from "@ygdria/workspace-ui/i18n";
import { useCallback, useEffect, useRef, useState } from "react";
import { isRemoteConnectTimeout, loginToRemote, RemoteProxyClient } from "../platform/RemoteProxyClient";
import { loadRemoteCredential, saveRemoteCredential } from "../platform/credentialStorage";
import {
  confirmRemoteCursor,
  isRebaselineRequiredError,
  localSyncPeerId,
} from "../platform/syncIdentity";
import { readSettings } from "../settings/settingsStore";
export {
  protectedSessionSyncAction,
  shouldAutoSync,
  type AutoSyncOptions,
  type ProtectedSessionConfig,
  type SnapshotProperties,
  type SyncConflict,
  type SyncConflictDirection,
} from "@ygdria/client-core/sync";
const DESKTOP_ONBOARDING_COMPLETE_KEY = "ygdria.desktop-onboarding-complete";
const SYNC_POLL_MS = 15_000;
const SYNC_BACKOFF_MS = [30_000, 60_000, 120_000, 300_000];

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

function isRetryableSyncTransportError(error: unknown) {
  if (error instanceof Error && "statusCode" in error) return false;
  if (isRemoteConnectTimeout(error)) return true;
  const message = error instanceof Error ? error.message : String(error);
  return /remote request failed|remote proxy request failed|fetch failed|failed to fetch|network error|econnreset|econnrefused|eai_again|enotfound|etimedout|connect timeout|timed out|socket hang up/i.test(
    message,
  );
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
  dirty = false,
  setApplyingSnapshot,
  flushDrafts,
  isEditing,
  isBlocked,
  hasDrafts,
  draftBase,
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
      return stored && typeof stored === "object" && !Array.isArray(stored)
        ? (stored as Record<string, number>)
        : {};
    } catch {
      return {};
    }
  });
  const [syncItemCount, setSyncItemCount] = useState<{ out: number; in: number }>({
    out: 0,
    in: 0,
  });
  const [checkError, setCheckError] = useState<string>();
  const [lastSyncError, setLastSyncError] = useState<string | undefined>();
  const [syncConflictsByPeer, setSyncConflictsByPeer] = useState<Record<string, SyncConflict[]>>(
    () => {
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
    },
  );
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
  const finishSyncRound = useCallback(
    (error?: unknown) => {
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
    },
    [isDesktopApp, remoteClient],
  );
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
          ? mobileEndpoint(readSettings().syncServerUrl?.trim() || credential?.serverUrl)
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

  const heldPosition = useCallback(
    (key: string, base: number, peer: string) => {
      const saved = heldPages.current.get(key);
      if (!saved || saved.base !== base) return;
      const conflicts = syncConflictsByPeerRef.current[peer];
      return [...saved.ids].every(
        (id) => isBlocked?.(id) || conflicts?.some((c) => c.noteId === id),
      )
        ? saved
        : undefined;
    },
    [isBlocked],
  );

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
          .syncChanges(
            download?.cursor ?? incomingCursor.lastAdvanceId,
            1,
            undefined,
            true,
            localSyncPeerId(),
          )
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

  const checkSyncState = useCallback(async (): Promise<
    "unconfigured" | "synced" | "pending" | "held"
  > => {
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
      let changed = false;
      const incomingIds = new Set<string>();
      const refreshIncoming = async () => {
        if (
          !changed ||
          syncEpoch !== syncEpochRef.current ||
          authEpoch !== remoteAuthEpochRef.current
        )
          return;
        const pending = [
          Promise.resolve(refreshTree()),
          ...["relations", "graph", "search", "tags", "tag-stats", "attachments", "revisions"].map(
            (key) => queryClient.invalidateQueries({ queryKey: [key] }),
          ),
        ];
        if (incomingIds.size)
          pending.push(
            queryClient.invalidateQueries({
              queryKey: ["note"],
              predicate: (query) =>
                incomingIds.has(String(query.queryKey[1])) &&
                !isBlocked?.(String(query.queryKey[1])),
            }),
          );
        await Promise.all(pending);
      };
      const { peer, deferred } = await runSyncRound({
        client,
        remoteClient,
        session,
        isDesktopApp,
        setProtectedSession,
        isBlocked,
        isEditing,
        hasDrafts,
        draftBase,
        overlappingEdits: overlappingEdits.current,
        resolvedConflictNotes: resolvedConflictNotes.current,
        heldPages: heldPages.current,
        heldPosition,
        conflicts: () => syncConflictsByPeerRef.current,
        setSyncConflictsByPeer: (next) => {
          window.localStorage.setItem("ygdria.sync.conflicts", JSON.stringify(next));
          syncConflictsByPeerRef.current = next;
          setSyncConflictsByPeer(next);
        },
        text: (key, params) => t(locale, key, params),
        setSyncProgress,
        reportCount: (direction, count) =>
          setSyncItemCount((old) => ({ ...old, [direction]: count })),
        setPendingBaseline,
        setApplyingSnapshot,
        onIncoming: (batch) => {
          changed = true;
          for (const row of batch) if (row.entityType === "note") incomingIds.add(row.entityId);
        },
        showToast,
        localSyncPeerId,
        isRebaselineRequiredError,
        invalidateNotes: async () => {
          changed = true;
          incomingIds.clear();
          await queryClient.invalidateQueries({ queryKey: ["note"] });
        },
        confirmRemoteCursor: (id, cursor, sessionId) =>
          confirmRemoteCursor(remoteClient, id, cursor, sessionId),
        assertActive: () => {
          if (
            syncEpochRef.current !== syncEpoch ||
            remoteAuthEpochRef.current !== authEpoch ||
            remoteClientRef.current !== remoteClient
          )
            throw new DOMException("Sync cancelled", "AbortError");
        },
      }).finally(refreshIncoming);
      if (deferred) {
        if (syncEpoch === syncEpochRef.current) {
          setSyncState("pending");
          setSyncItemCount({ out: 0, in: 0 });
        }
        return;
      }
      const finalState = await computeSyncState(peer);
      if (syncEpoch === syncEpochRef.current)
        setSyncState(finalState === "held" ? "pending" : finalState);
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
        if (
          syncEpoch !== syncEpochRef.current ||
          authEpoch !== remoteAuthEpochRef.current ||
          remoteClient !== remoteClientRef.current
        )
          return;
        console.error("Immediate sync failed", error);
        const message = isRemoteConnectTimeout(error)
          ? t(locale, "syncConnectTimeout")
          : error instanceof Error
            ? error.message
            : String(error);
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
    isEditing,
    setApplyingSnapshot,
    isBlocked,
    hasDrafts,
    draftBase,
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
            setCheckError(
              isRemoteConnectTimeout(error)
                ? t(locale, "syncConnectTimeout")
                : error instanceof Error
                  ? error.message
                  : String(error),
            );
            setSyncState("pending");
            if (isDesktopApp && isInvalidDeviceToken(error) && !remoteReauthInProgressRef.current)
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
    if (
      !pendingBaseline ||
      editing ||
      busy ||
      hasDrafts?.() ||
      syncing ||
      syncLockRef.current ||
      deviceAccess !== "ready" ||
      remoteReauthRequired ||
      !remoteClient
    )
      return;
    setPendingBaseline(undefined);
    if (pendingBaseline === remoteClient.peerId()) void syncNow();
  }, [
    pendingBaseline,
    editing,
    busy,
    hasDrafts,
    syncing,
    deviceAccess,
    remoteReauthRequired,
    remoteClient,
    syncNow,
  ]);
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
      try {
        const deviceToken = await loginToRemote(
          remoteClient,
          password,
          t(locale, "deviceLabelDesktop"),
          t(locale, "syncTargetNotInitialized"),
        );
        if (!isDesktopApp && pendingSyncServerUrl && deviceToken)
          void saveRemoteCredential({ serverUrl: pendingSyncServerUrl, deviceToken });
      } finally {
        remoteReauthInProgressRef.current = false;
      }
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
      const { remote, target } = await migrateLibrary(serverUrl, password, label, {
        client,
        session,
        isDesktopApp,
        isEditing,
        hasDrafts,
        flushDrafts,
        clearHeld: () => heldPages.current.clear(),
        confirmRemoteCursor,
        localSyncPeerId,
        text: (key) => t(locale, key),
        async connect(url, origin) {
          await window.ygdria!.remote!.configure(url);
          return new RemoteProxyClient(origin, locale);
        },
      });
      setRemoteClient(remote);
      setPendingSyncServerUrl(target.origin);
      setProtectedSession((current) => ({ ...current, configured: true, unlocked: true }));
      setRemoteReauthRequired(false);
      setSyncState("pending");
      setSyncAfterBootstrap(true);
    },
    [client, isDesktopApp, session, setProtectedSession, locale, isEditing, hasDrafts, flushDrafts],
  );

  const removeSyncConflict = useCallback(
    (noteId: string, _resolution?: "keepMine" | "takeTheirs" | "deleteRemote") => {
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
    },
    [remoteClient],
  );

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
    lastSyncError: remoteClient ? (checkError ?? lastSyncError) : undefined,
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
