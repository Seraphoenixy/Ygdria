import { SYNC_REBASELINE_REQUIRED } from "@ygdria/shared";

/**
 * The stable identity this installation reports to a sync server.
 *
 * The server keys a sync peer by `device id + peerId`, so it needs a value that
 * survives reloads. Without one, every request would look like a brand new peer
 * and the server could never tell an active device from an abandoned one — the
 * cursor would never advance and the change history would not be bounded.
 *
 * The value is opaque and local-only: it is a random identifier, never derived
 * from user content, and it is never sent anywhere except as the peer key of
 * the server this device already authenticated against.
 */
const LOCAL_SYNC_PEER_ID_KEY = "ygdria.sync.localPeerId";

/** Fallback for private-mode / storage-denied browsers: keep the identity for
 * the lifetime of the page so at least a single session stays coherent. */
let inMemoryPeerId: string | undefined;

function randomPeerId() {
  // crypto.randomUUID is unavailable in insecure contexts (plain-http LAN
  // installs), so fall back to getRandomValues and finally to Math.random.
  if (typeof crypto !== "undefined") {
    if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
    if (typeof crypto.getRandomValues === "function") {
      const bytes = crypto.getRandomValues(new Uint8Array(16));
      return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
    }
  }
  return `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 14)}`;
}

export function localSyncPeerId(): string {
  try {
    const stored = window.localStorage.getItem(LOCAL_SYNC_PEER_ID_KEY);
    if (stored) return stored;
    const generated = inMemoryPeerId ?? randomPeerId();
    window.localStorage.setItem(LOCAL_SYNC_PEER_ID_KEY, generated);
    inMemoryPeerId = generated;
    return generated;
  } catch {
    inMemoryPeerId ??= randomPeerId();
    return inMemoryPeerId;
  }
}

type CursorRemote = Pick<import("@ygdria/api-client").YgdriaClient, "peerId" | "advanceSyncCursor">;

/** A receipt only applies to the last acknowledged cursor on this remote. */
export async function confirmRemoteCursor(
  remote: CursorRemote,
  peerId: string,
  cursor: number,
  session?: string,
) {
  const key = `ygdria.sync.receipt:${remote.peerId()}:${peerId}`;
  let saved: { cursor: number; receipt: string } | undefined;
  try {
    const value = JSON.parse(window.localStorage.getItem(key) ?? "null");
    if (Number.isSafeInteger(value?.cursor) && value.cursor >= 0 && typeof value.receipt === "string")
      saved = value;
  } catch {
    // The server can still confirm the position using the current device or snapshot.
  }
  const receipt = saved?.cursor === cursor ? saved.receipt : undefined;
  const confirm = () => {
    if (session) return remote.advanceSyncCursor(peerId, cursor, session);
    if (receipt) return remote.advanceSyncCursor(peerId, cursor, undefined, receipt);
    return remote.advanceSyncCursor(peerId, cursor);
  };
  const result = await confirm().catch(async (error: unknown) => {
    // Local application may have finished just before a restart interrupted the acknowledgement.
    if (
      session ||
      !saved ||
      saved.cursor >= cursor ||
      !isRebaselineRequiredError(error, SYNC_REBASELINE_REQUIRED)
    )
      throw error;
    await remote.advanceSyncCursor(peerId, saved.cursor, undefined, saved.receipt);
    return confirm();
  });
  if (result.receipt && result.receipt !== receipt) {
    try {
      window.localStorage.setItem(key, JSON.stringify({ cursor, receipt: result.receipt }));
    } catch {
      // Storage failure only affects resumption after a new login or expiry.
    }
  }
}

/** The server requires a snapshot before incremental changes can resume. */
export function isRebaselineRequiredError(error: unknown, code: string): boolean {
  if (typeof error !== "object" || error === null) return false;
  if ((error as { code?: unknown }).code === code) return true;
  // Desktop proxies and older transports may only preserve the message text.
  return error instanceof Error && error.message.includes(code);
}
