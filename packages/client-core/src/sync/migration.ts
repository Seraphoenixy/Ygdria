import type { YgdriaClient } from "@ygdria/api-client";
import { deriveAccessSecret, generateSaltB64, srpRegister } from "../protection/client-crypto.js";

type Target = Pick<YgdriaClient, "health" | "syncSnapshot" | "peerId" | "advanceSyncCursor"> & {
  initializeMasterPassword(
    ...args: Parameters<YgdriaClient["initializeMasterPassword"]>
  ): Promise<unknown>;
};
type Message =
  | "desktopOnlyMigration"
  | "migrationRequiresSavedNotes"
  | "invalidServerUrl"
  | "migrateRequiresHttps"
  | "localProtectedNotConfigured"
  | "targetAlreadyInitialized";
export async function migrateLibrary<T extends Target>(
  serverUrl: string,
  password: string,
  label: string,
  {
    client,
    session,
    isDesktopApp,
    isEditing,
    hasDrafts,
    flushDrafts,
    connect,
    localSyncPeerId,
    confirmRemoteCursor,
    clearHeld,
    text,
  }: {
    client: Pick<YgdriaClient, "protectedSession" | "advanceSyncCursor" | "rebuildSyncBaseline">;
    session: { unlock: (password: string, salt: string, verifier: string) => Promise<void> };
    isDesktopApp: boolean;
    isEditing?: () => boolean;
    hasDrafts?: () => boolean;
    flushDrafts?: () => Promise<boolean>;
    connect: (url: string, origin: string) => Promise<T>;
    confirmRemoteCursor: (
      remote: T,
      peer: string,
      cursor: number,
      session: string,
    ) => Promise<unknown>;
    localSyncPeerId: () => string;
    clearHeld: () => void;
    text: (key: Message) => string;
  },
) {
  if (!isDesktopApp) throw new Error(text("desktopOnlyMigration"));
  const checkMigration = () => {
    if (isEditing?.() || hasDrafts?.()) throw new Error(text("migrationRequiresSavedNotes"));
  };
  if (!isEditing?.() && hasDrafts?.() && flushDrafts && !(await flushDrafts()))
    throw new Error(text("migrationRequiresSavedNotes"));
  checkMigration();
  let target: URL;
  try {
    target = new URL(serverUrl);
  } catch {
    throw new Error(text("invalidServerUrl"));
  }
  if (target.protocol !== "https:") throw new Error(text("migrateRequiresHttps"));
  const localProtected = await client.protectedSession();
  if (!localProtected.salt || !localProtected.verifier)
    throw new Error(text("localProtectedNotConfigured"));
  await session.unlock(password, localProtected.salt, localProtected.verifier);
  checkMigration();
  const remote = await connect(serverUrl, target.origin);
  const health = await remote.health();
  if (health.authInitialized || health.bootstrapped)
    throw new Error(text("targetAlreadyInitialized"));

  checkMigration();
  clearHeld();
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
  return { remote, target };
}
