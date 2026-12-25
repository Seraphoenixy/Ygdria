import { Capacitor } from "@capacitor/core";
import type { YgdriaClient } from "@ygdria/api-client";
import { changeSubtreeProtection } from "@ygdria/client-core/protection";
import {
  DEFAULT_PROTECTED_SESSION_TIMEOUT_MS,
  MIN_PROTECTED_SESSION_TIMEOUT_MS,
  ProtectedClientSession,
  assertAuthConfigSupported,
  deriveAccessSecret,
  generateSaltB64,
  srpBeginLogin,
  srpDeriveClientSession,
  srpRegister,
  srpVerifyServer,
  type ProtectedPayload,
} from "@ygdria/client-core/protection/client-crypto";
import type { Locale } from "@ygdria/workspace-ui/i18n";
import { t } from "@ygdria/workspace-ui/i18n";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { clearRemoteCredential } from "../platform/credentialStorage";
import { treeIndex } from "@ygdria/client-core/tree";
import type { TreePlacement } from "../types/workspace";

const SESSION_DEVICE_TOKEN_KEY = "ygdria.device-token";

/** Drop every cached copy of the device token (see App.persistDeviceToken for
 *  the symmetric write). Used after protected-session setup/change because the
 *  server issues a brand-new SRP verifier, which invalidates the previously
 *  issued device token — failing to clear it would leave a stale token in
 *  storage that 401s on the very next request. */
function discardDeviceToken(client: YgdriaClient) {
  client.setDeviceToken(undefined);
  window.sessionStorage.removeItem(SESSION_DEVICE_TOKEN_KEY);
  if (Capacitor.isNativePlatform()) {
    void clearRemoteCredential();
  }
}

export type PasswordDialogMode = "setup" | "unlock" | "change" | null;

/** Collect every note id in the subtree rooted at `rootNoteId` (including the
 *  root itself) by walking `treeData` placements. System notes are excluded as
 *  roots so the vault/trash/calendar anchors are never traversed. */
function collectSubtreeNoteIds(tree: TreePlacement[], rootNoteId: string): string[] {
  const { childrenByParent: byParent, byNoteId } = treeIndex(tree);
  const visited = new Set<string>();
  const seenPlacements = new Set<string>();
  const queue = (byNoteId.get(rootNoteId) ?? []).filter((placement) => !placement.isSystem);
  for (const current of queue) {
    if (seenPlacements.has(current.placementId)) continue;
    seenPlacements.add(current.placementId);
    visited.add(current.noteId);
    for (const child of byParent.get(current.placementId) ?? []) queue.push(child);
  }
  return [...visited];
}

type UseProtectedSessionOptions = {
  client: YgdriaClient;
  requiresDeviceAuth: boolean;
  deviceAccess: "checking" | "ready" | "initialize" | "login";
  refreshTree: () => void;
  publishExternalNoteUpdate: (note: unknown) => Promise<void>;
  setDeviceAccess: (access: "checking" | "ready" | "initialize" | "login") => void;
  treeData: TreePlacement[] | undefined;
  locale: Locale;
  showToast: (message: string) => void;
};

export function useProtectedSession({
  client,
  requiresDeviceAuth,
  deviceAccess,
  refreshTree,
  publishExternalNoteUpdate,
  setDeviceAccess,
  treeData,
  locale,
  showToast,
}: UseProtectedSessionOptions) {
  const [session] = useState(() => new ProtectedClientSession());
  const [protectedSession, setProtectedSession] = useState<{
    configured: boolean;
    unlocked: boolean;
    timeoutMs: number;
  }>({ configured: false, unlocked: false, timeoutMs: DEFAULT_PROTECTED_SESSION_TIMEOUT_MS });
  const titleCache = useRef(new Map<string, { version: number; title: string }>());
  const server = client.getServerUrl?.();
  const [decryptedTitles, setDecryptedTitles] = useState<Map<string, string>>(new Map());
  const [passwordDialog, setPasswordDialog] = useState<PasswordDialogMode>(null);
  const pendingProtectRef = useRef<{ rootNoteId: string; protect: boolean } | null>(null);

  useEffect(() => {
    if (protectedSession.timeoutMs !== session.timeoutMs)
      session.setTimeoutMs(protectedSession.timeoutMs);
  }, [protectedSession.timeoutMs, session]);

  // Fetch server session config on mount to initialise client-side session state
  useEffect(() => {
    if (deviceAccess !== "ready") return;
    let cancelled = false;
    void client
      .protectedSession()
      .then((state) => {
        if (cancelled) return;
        setProtectedSession((prev) => ({
          ...prev,
          configured: state.configured,
          timeoutMs: state.timeoutMs,
        }));
      })
      .catch(() => undefined);
    return () => { cancelled = true; };
  }, [client, deviceAccess]);

  // Auto-lock callback: when the client session locks, update UI state
  useEffect(() => {
    session.setOnLock(() => {
      titleCache.current.clear();
      setProtectedSession((prev) => {
        if (prev.unlocked) return { ...prev, unlocked: false };
        return prev;
      });
      setDecryptedTitles(new Map());
      refreshTree();
    });
    return () => session.setOnLock(null);
  }, [session, refreshTree]);

  useLayoutEffect(() => {
    titleCache.current.clear();
    setDecryptedTitles((previous) => (previous.size ? new Map() : previous));
  }, [client, server]);

  useEffect(() => {
    const cache = titleCache.current;
    if (!protectedSession.unlocked || deviceAccess !== "ready") {
      cache.clear();
      setDecryptedTitles((previous) => (previous.size ? new Map() : previous));
      return;
    }
    let cancelled = false;
    const pending = new Map<string, TreePlacement>();
    const titles = new Map<string, string>();
    for (const item of treeData ?? []) {
      if (!item.isProtected) continue;
      const hit = cache.get(item.noteId);
      if (hit && hit.version === item.protectedVersion) titles.set(item.noteId, hit.title);
      else pending.set(item.noteId, item);
    }
    for (const id of cache.keys()) if (!titles.has(id)) cache.delete(id);
    const publish = () =>
      setDecryptedTitles((previous) =>
        previous.size === titles.size &&
        [...titles].every(([id, title]) => previous.get(id) === title)
          ? previous
          : new Map(titles),
      );
    publish();
    const work = pending.values();
    const read = async () => {
      for (const item of work) {
        if (cancelled || !session.isUnlocked) return;
        try {
          const note = item.contentJson
            ? undefined
            : await (item.isTrashed
                ? client.getTrashedNote(item.noteId)
                : client.getNote(item.noteId));
          const ciphertext = item.contentJson ?? note?.contentCiphertext;
          if (cancelled || !session.isUnlocked || !ciphertext) continue;
          const payload = await session.decrypt<ProtectedPayload>(ciphertext);
          if (cancelled || !session.isUnlocked) return;
          if (payload.title) {
            titles.set(item.noteId, payload.title);
            if (note?.version !== undefined && note.version === item.protectedVersion)
              cache.set(item.noteId, { version: note.version, title: payload.title });
          }
        } catch {
          // 获取或解密失败时保留占位标题，下一次目录刷新时重试。
        }
      }
    };
    void Promise.all(Array.from({ length: Math.min(4, pending.size) }, read)).then(() => {
      if (!cancelled && session.isUnlocked) publish();
    });
    return () => {
      cancelled = true;
    };
  }, [protectedSession.unlocked, deviceAccess, treeData, session, client, server]);

  const handleProtectedSessionToggle = useCallback(() => {
    if (protectedSession.unlocked) {
      session.lock();
      return;
    }
    setPasswordDialog(protectedSession.configured ? "unlock" : "setup");
  }, [protectedSession.configured, protectedSession.unlocked, session]);

  const handleProtectedSessionTimeoutChange = useCallback(
    (minutes: number) => {
      const timeoutMs = minutes * 60_000;
      if (!Number.isSafeInteger(minutes) || !Number.isSafeInteger(timeoutMs) ||
          timeoutMs < MIN_PROTECTED_SESSION_TIMEOUT_MS) return;
      void client
        .setProtectedSessionTimeout(timeoutMs)
        .then((result) =>
          setProtectedSession((current) => ({ ...current, timeoutMs: result.timeoutMs })),
        ).catch((error: unknown) => showToast(String(error)));
    },
    [client, showToast],
  );

  const handlePasswordSubmit = useCallback(
    async (password: string, currentPassword?: string) => {
      try {
        if (passwordDialog === "change") {
          if (window.ygdria?.remote && (await window.ygdria.remote.status()).serverUrl)
            throw new Error(t(locale, "changePasswordOnSite"));
          const config = await client.protectedSession();
          if (!currentPassword || !config.salt || !config.verifier)
            throw new Error("Session not configured on server");
          const currentSession = new ProtectedClientSession();
          await currentSession.unlock(currentPassword, config.salt, config.verifier);
          const protectedNotes = new Map<
            string,
            { payload: ProtectedPayload; expectedVersion: number }
          >();
          for (const placement of treeData ?? []) {
            if (!placement.isProtected || protectedNotes.has(placement.noteId)) continue;
            const protectedNote = placement.isTrashed
              ? await client.getTrashedNote(placement.noteId)
              : await client.getNote(placement.noteId);
            if (!protectedNote.contentCiphertext) continue;
            protectedNotes.set(placement.noteId, {
              payload: await currentSession.decrypt<ProtectedPayload>(
                protectedNote.contentCiphertext,
              ),
              expectedVersion: protectedNote.version,
            });
          }
          const nextSession = new ProtectedClientSession();
          await nextSession.setup(password);
          const notes = await Promise.all(
            [...protectedNotes].map(async ([id, note]) => ({
              id,
              contentCiphertext: await nextSession.encrypt(note.payload),
              expectedVersion: note.expectedVersion,
            })),
          );
          const newAccessSalt = generateSaltB64();
          const newAccessSecret = await deriveAccessSecret(password, newAccessSalt);
          const newRegistration = srpRegister(newAccessSecret);
          let reauthToken: string | undefined;
          if (requiresDeviceAuth) {
            // Step-up: re-verify the *current* master password via SRP to obtain
            // a short-lived reauth token, required by the server in device-auth
            // mode before migrating the SRP verifier (account-takeover defense).
            const config = await client.authConfig();
            assertAuthConfigSupported(config);
            if (!config.accessSalt || !config.srpSalt)
              throw new Error(t(locale, "protectedNoMasterPassword"));
            const accessSecret = await deriveAccessSecret(currentPassword!, config.accessSalt);
            const clientEphemeral = srpBeginLogin();
            const challenge = await client.srpLoginChallenge(clientEphemeral.public);
            const clientSession = srpDeriveClientSession(
              clientEphemeral,
              challenge.serverPublicEphemeral,
              challenge.srpSalt,
              accessSecret,
            );
            const credential = await client.srpLoginVerify(
              challenge.challengeId,
              clientEphemeral.public,
              clientSession.proof,
              t(locale, "deviceLabelDesktop"),
            );
            srpVerifyServer(clientEphemeral, clientSession, credential.serverSessionProof);
            reauthToken = credential.reauthToken;
          }
          await client.changeProtectedPassword(
            nextSession.salt!,
            nextSession.verifier!,
            protectedSession.timeoutMs,
            notes,
            {
              accessSalt: newAccessSalt,
              srpSalt: newRegistration.srpSalt,
              verifier: newRegistration.verifier,
            },
            reauthToken,
          );
          session.lock();
          if (requiresDeviceAuth) discardDeviceToken(client);
          setProtectedSession((current) => ({
            ...current,
            configured: true,
            unlocked: false,
          }));
          setPasswordDialog(requiresDeviceAuth ? null : "unlock");
          if (requiresDeviceAuth) setDeviceAccess("login");
          refreshTree();
          return;
        } else if (passwordDialog === "setup") {
          await session.setup(password);
          if (requiresDeviceAuth) {
            const config = await client.authConfig();
            assertAuthConfigSupported(config);
            if (!config.accessSalt) throw new Error(t(locale, "protectedSetupNoMasterPassword"));
            const accessSecret = await deriveAccessSecret(password, config.accessSalt);
            const registration = srpRegister(accessSecret);
            await client.setupProtectedSession(
              session.salt!,
              session.verifier!,
              protectedSession.timeoutMs,
              {
                accessSalt: config.accessSalt,
                srpSalt: registration.srpSalt,
                verifier: registration.verifier,
              },
            );
            session.lock();
            discardDeviceToken(client);
            setProtectedSession((current) => ({
              ...current,
              configured: true,
              unlocked: false,
            }));
            setPasswordDialog(null);
            setDeviceAccess("login");
            refreshTree();
            return;
          } else {
            await client.setupProtectedSession(
              session.salt!,
              session.verifier!,
              protectedSession.timeoutMs,
            );
          }
        } else {
          const config = await client.protectedSession();
          if (!config.salt || !config.verifier) throw new Error("Session not configured on server");
          session.setTimeoutMs(config.timeoutMs);
          await session.unlock(password, config.salt, config.verifier);
        }
        setProtectedSession((current) => ({
          ...current,
          configured: true,
          unlocked: true,
        }));
        refreshTree();
        setPasswordDialog(null);
      } catch (error) {
        console.error("Unable to handle protected session", error);
        throw error;
      }
    },
    [
      client,
      passwordDialog,
      protectedSession.timeoutMs,
      refreshTree,
      requiresDeviceAuth,
      session,
      setDeviceAccess,
      treeData,
    ],
  );

  const runProtectSubtree = useCallback(
    async (rootNoteId: string, protect: boolean) => {
      const ids = collectSubtreeNoteIds(treeData ?? [], rootNoteId);
      const { changed, failed } = await changeSubtreeProtection(
        ids,
        protect,
        client,
        session,
        publishExternalNoteUpdate,
      );
      refreshTree();
      showToast(
        t(locale, protect ? "protectedSubtreeDone" : "unprotectedSubtreeDone", {
          count: String(changed),
          failed: String(failed),
        }),
      );
    },
    [client, session, treeData, locale, refreshTree, showToast, publishExternalNoteUpdate],
  );

  const protectSubtree = useCallback(
    (rootNoteId: string, protect: boolean) => {
      if (!protectedSession.configured) {
        setPasswordDialog("setup");
        pendingProtectRef.current = { rootNoteId, protect };
        return;
      }
      if (!protectedSession.unlocked) {
        setPasswordDialog("unlock");
        pendingProtectRef.current = { rootNoteId, protect };
        return;
      }
      void runProtectSubtree(rootNoteId, protect);
    },
    [protectedSession.configured, protectedSession.unlocked, runProtectSubtree],
  );

  useEffect(() => {
    if (protectedSession.unlocked && pendingProtectRef.current) {
      const pending = pendingProtectRef.current;
      pendingProtectRef.current = null;
      void runProtectSubtree(pending.rootNoteId, pending.protect);
    }
  }, [protectedSession.unlocked, runProtectSubtree]);

  return {
    session,
    protectedSession,
    setProtectedSession,
    decryptedTitles,
    passwordDialog,
    setPasswordDialog,
    handleProtectedSessionToggle,
    handleProtectedSessionTimeoutChange,
    handlePasswordSubmit,
    protectSubtree,
  };
}
