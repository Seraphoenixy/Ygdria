import { RemoteProxy, remoteOrigin, type RemoteRequest } from "../remote/remote-proxy.js";
import { app, BrowserWindow, dialog, ipcMain, Menu, safeStorage, shell, type IpcMainInvokeEvent } from "electron";
import { copyFileSync, existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import path from "node:path";
import { buildApp } from "@ygdria/server/host";
import { deferQuitOnce, startupFailureDialog } from "./startup";

let window: BrowserWindow | undefined;
let apiUrl = "";
let localApi: ReturnType<typeof buildApp> | undefined;
let localApiToken = "";
const quitState = { quitting: false };
const isQuitting = () => quitState.quitting;
let closeLocalApiPromise: Promise<void> | undefined;
let focusRequestedBeforeWindowExists = false;
const legacyUserDataPath = app.getPath("userData");
const appDataPath = app.getPath("appData");

// This entry is bundled as CommonJS for Electron.  Do not use
// `import.meta.dirname` here: Vite's CJS output does not define it.
const desktopAppPath = app.getAppPath();
const desktopWindowIconPath = app.isPackaged
  ? path.join(process.resourcesPath, "icon.ico")
  : path.resolve(desktopAppPath, "../../assets/icons/ygdria-forest.ico");

async function closeLocalApi() {
  if (closeLocalApiPromise) return closeLocalApiPromise;
  const api = localApi;
  localApi = undefined;
  apiUrl = "";
  const closing = api ? api.close() : Promise.resolve();
  closeLocalApiPromise = closing;
  try {
    await closing;
  } finally {
    if (closeLocalApiPromise === closing) closeLocalApiPromise = undefined;
  }
}

function quitAfterClosingLocalApi(exitCode?: number) {
  deferQuitOnce(
    quitState,
    () =>
      closeLocalApi().catch((error) => {
        console.error("Failed to close Ygdria local API cleanly", error);
      }),
    () => {
      if (exitCode === undefined) app.quit();
      else app.exit(exitCode);
    },
  );
}
const minimumZoomLevel = -5;
const maximumZoomLevel = 5;

function clampZoomLevel(level: number) {
  return Math.max(minimumZoomLevel, Math.min(maximumZoomLevel, level));
}

function zoomPreferencesPath() {
  return path.join(app.getPath("userData"), "window-preferences.json");
}

function readZoomLevel() {
  try {
    const { zoomLevel } = JSON.parse(readFileSync(zoomPreferencesPath(), "utf8")) as { zoomLevel?: unknown };
    return typeof zoomLevel === "number" && Number.isFinite(zoomLevel) ? clampZoomLevel(zoomLevel) : 0;
  } catch {
    return 0;
  }
}

function writeZoomLevel(zoomLevel: number) {
  try {
    mkdirSync(app.getPath("userData"), { recursive: true });
    writeFileSync(zoomPreferencesPath(), JSON.stringify({ zoomLevel: clampZoomLevel(zoomLevel) }));
  } catch {
    // A read-only profile should not prevent the desktop app from working.
  }
}

function openInSystemBrowser(url: string) {
  try {
    const protocol = new URL(url).protocol;
    if (protocol === "http:" || protocol === "https:" || protocol === "mailto:") {
      void shell.openExternal(url);
    }
  } catch {
    // Ignore malformed links rather than letting a renderer navigate away.
  }
}

function isTrustedAppUrl(url: string) {
  try {
    const candidate = new URL(url);
    const appOrigins = [process.env.VITE_DEV_SERVER_URL, apiUrl]
      .filter((value): value is string => Boolean(value))
      .map((value) => new URL(value).origin);
    return appOrigins.includes(candidate.origin);
  } catch {
    return false;
  }
}

/** Reject IPC calls from any page other than the current local/Vite app. */
function assertTrustedIpcSender(event: IpcMainInvokeEvent) {
  const senderUrl = event.senderFrame?.url;
  if (!senderUrl || !isTrustedAppUrl(senderUrl))
    throw new Error("Untrusted renderer attempted to access the remote proxy");
}

app.setName("Ygdria");
if (process.platform === "win32") app.setAppUserModelId("com.ygdria.app");
app.setPath("userData", path.join(appDataPath, "Ygdria"));
// Keep Electron's disposable session cache alongside the app data. This avoids
// creating a second top-level "Ygdria Cache" folder in the user's profile.
app.setPath("sessionData", path.join(appDataPath, "Ygdria", "session-data"));
// Configure the app-specific data path before claiming the process lock, then
// acquire it before any database or local-server work begins.
const hasSingleInstanceLock = app.requestSingleInstanceLock();

if (!hasSingleInstanceLock) {
  app.quit();
} else {
  app.on("second-instance", () => focusMainWindow());
}

function databasePath() {
  const dataPath = path.join(app.getPath("userData"), "data");
  mkdirSync(dataPath, { recursive: true });
  const database = path.join(dataPath, "ygdria.db");
  if (!existsSync(database)) {
    for (const suffix of ["", "-wal", "-shm"]) {
      const source = path.join(legacyUserDataPath, `ygdria.db${suffix}`);
      if (existsSync(source)) copyFileSync(source, path.join(dataPath, `ygdria.db${suffix}`));
    }
  }
  return database;
}

function etapiAccessStorePath() {
  return path.join(app.getPath("userData"), "etapi-access.json");
}

/**
 * The origin the Vite dev server actually serves the renderer from. Vite
 * drifts to the next free port when 5173 is taken (for example by a leftover
 * dev server), and the desktop renderer then runs on a different origin — the
 * local API's CORS allow-list must follow VITE_DEV_SERVER_URL instead of a
 * hardcoded port, or every renderer request fails CORS and the boot screen
 * reports an unreachable service. In production the packaged renderer is
 * served by this same process, so the fallback value is irrelevant there.
 */
function devServerOrigin() {
  const devUrl = process.env.VITE_DEV_SERVER_URL;
  if (!devUrl) return "http://localhost:5173";
  try {
    return new URL(devUrl).origin;
  } catch {
    return "http://localhost:5173";
  }
}

async function startLocalApiWithRetry(remote: RemoteProxy) {
  while (!isQuitting()) {
    try {
      const databaseUrl = databasePath();
      const webDist = app.isPackaged
        ? path.join(process.resourcesPath, "web")
        : path.resolve(desktopAppPath, "../web/dist");
      localApiToken = randomBytes(32).toString("base64url");
      localApi = buildApp({
        databaseUrl,
        webDist,
        origin: devServerOrigin(),
        localToken: localApiToken,
        passwordManagedBySite: () => remote.status().configured,
        enableEtapi: true,
        etapiAccessStorePath: etapiAccessStorePath(),
      });
      apiUrl = await localApi.listen({
        // Keep the loopback endpoint discoverable for local integrations. The
        // per-launch local token, not port obscurity, protects this API.
        port: 4318,
        host: "127.0.0.1",
      });
      return true;
    } catch (error) {
      console.error("Failed to start Ygdria local API", error);
      await closeLocalApi().catch((closeError) => console.error("Failed to close Ygdria local API", closeError));
      const failure = startupFailureDialog(error);
      const response = await dialog.showMessageBox({
        type: "error",
        title: failure.title,
        message: failure.message,
        detail: failure.detail,
        buttons: ["Retry", "Exit"],
        defaultId: 0,
        cancelId: 1,
        noLink: true,
      });
      if (response.response !== 0) return false;
    }
  }
  return false;
}

function focusMainWindow() {
  const mainWindow = window ?? BrowserWindow.getAllWindows().at(0);
  if (!mainWindow) {
    focusRequestedBeforeWindowExists = true;
    return;
  }
  if (mainWindow.isMinimized()) mainWindow.restore();
  mainWindow.show();
  mainWindow.focus();
}

/** Encrypted store for the remote server's deviceToken (form B access). */
function deviceCredentialPath() {
  return path.join(app.getPath("userData"), "device-credential.dat");
}

function readRemoteCredential(): { serverUrl: string; deviceToken: string } | null {
  const file = deviceCredentialPath();
  if (!existsSync(file)) return null;
  if (!safeStorage.isEncryptionAvailable()) return null;
  try {
    const decrypted = safeStorage.decryptString(readFileSync(file));
    const parsed = JSON.parse(decrypted) as { serverUrl?: string; deviceToken?: string };
    if (!parsed.serverUrl) return null;
    // deviceToken may be empty when the server URL was configured but the
    // user has not yet authenticated.
    return { serverUrl: parsed.serverUrl, deviceToken: parsed.deviceToken ?? "" };
  } catch {
    return null;
  }
}

function writeRemoteCredential(credential: { serverUrl: string; deviceToken: string }) {
  if (!safeStorage.isEncryptionAvailable())
    throw new Error("System secure storage is unavailable on this device.");
  mkdirSync(path.dirname(deviceCredentialPath()), { recursive: true });
  const encrypted = safeStorage.encryptString(JSON.stringify(credential));
  writeFileSync(deviceCredentialPath(), encrypted);
}

function clearRemoteCredential() {
  const file = deviceCredentialPath();
  if (existsSync(file)) {
    try { unlinkSync(file); } catch { /* best effort */ }
  }
}

async function createWindow(initialTab?: unknown) {
  window = new BrowserWindow({
    icon: desktopWindowIconPath,
    width: 1280,
    height: 820,
    minWidth: 900,
    minHeight: 600,
    frame: false,
    backgroundColor: "#fbfbfc",
    webPreferences: {
      preload: path.join(desktopAppPath, "out", "preload", "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });
  const target = window;
  let ready = false;
  let waiting = false;
  target.webContents.on("did-start-navigation", (_event, _url, sameDocument, mainFrame) => {
    if (mainFrame && !sameDocument) ready = waiting = false;
  });
  target.webContents.ipc.on("ygdria:flush-ready", (event, value) => {
    if (event.senderFrame === target.webContents.mainFrame) ready = value === true;
  });
  target.webContents.ipc.on("ygdria:flush-result", (event, saved) => {
    if (event.senderFrame !== target.webContents.mainFrame || !waiting) return;
    waiting = false;
    if (saved === true) {
      ready = false;
      target.close();
    }
  });
  target.on("close", (event) => {
    if (!ready || target.webContents.isCrashed() || isQuitting()) return;
    event.preventDefault();
    if (waiting) return;
    waiting = true;
    target.webContents.send("ygdria:flush");
  });
  // A note is rendered in the app's own origin.  Its hyperlinks must never
  // replace that renderer or create an untrusted Electron window.
  window.webContents.setWindowOpenHandler(({ url }) => {
    openInSystemBrowser(url);
    return { action: "deny" };
  });
  window.webContents.on("will-navigate", (event, url) => {
    // `loadURL` can also emit this event.  Keep navigation within the active
    // Vite/local-app origin inside Electron; only hand off genuine external links.
    if (isTrustedAppUrl(url)) return;
    event.preventDefault();
    openInSystemBrowser(url);
  });
  const targetUrl = new URL(process.env.VITE_DEV_SERVER_URL ?? apiUrl);
  if (initialTab) targetUrl.searchParams.set("ygdria-tab", JSON.stringify(initialTab));
  window.webContents.setZoomLevel(readZoomLevel());
  await window.loadURL(targetUrl.toString());
}

app
  .whenReady()
  .then(async () => {
    if (!hasSingleInstanceLock) return;
    Menu.setApplicationMenu(null);
    const remote = new RemoteProxy(readRemoteCredential(), writeRemoteCredential);
    if (!(await startLocalApiWithRetry(remote))) {
      quitAfterClosingLocalApi(1);
      return;
    }
    ipcMain.handle("ygdria:connection", () => ({
      baseUrl: apiUrl,
      token: localApiToken,
    }));
    ipcMain.handle("ygdria:remote:status", (event) => {
      assertTrustedIpcSender(event);
      return remote.status();
    });
    ipcMain.handle("ygdria:remote:configure", (event, serverUrl: string) => {
      assertTrustedIpcSender(event);
      remote.configure(serverUrl);
      return true;
    });
    ipcMain.handle("ygdria:remote:disconnect", (event) => {
      assertTrustedIpcSender(event);
      remote.disconnect();
      clearRemoteCredential();
      return true;
    });
    // One-off health check — does NOT persist the URL or clear existing state.
    // Used by the settings "test connection" button before the user commits.
    ipcMain.handle("ygdria:remote:test", async (event, serverUrl: string, timeoutSeconds: number) => {
      assertTrustedIpcSender(event);
      const fullUrl = remoteOrigin(serverUrl) + "/api/v1/health";
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), Math.max(1, timeoutSeconds) * 1000);
      try {
        const response = await fetch(fullUrl, { signal: controller.signal, redirect: "error" });
        if (!response.ok) throw new Error(`Server returned HTTP ${response.status}`);
        await response.json();
        return true;
      } catch (error) {
        if (error instanceof Error && error.name === "AbortError") throw new Error("Connection timed out");
        throw error;
      } finally {
        clearTimeout(timeout);
      }
    });
    ipcMain.handle(
      "ygdria:remote:request",
      (event, init: RemoteRequest, sessionKey?: string) => {
        assertTrustedIpcSender(event);
        return remote.request(init, sessionKey);
      },
    );
    ipcMain.handle(
      "ygdria:window-control",
      (event, action: "minimize" | "toggle-maximize" | "close") => {
        const target = BrowserWindow.fromWebContents(event.sender);
        if (!target) return;
        if (action === "minimize") target.minimize();
        if (action === "toggle-maximize") {
          if (target.isMaximized()) target.unmaximize();
          else target.maximize();
        }
        if (action === "close") target.close();
        return target.isMaximized();
      },
    );
    ipcMain.handle("ygdria:open-tab-window", async (_event, tab: unknown) => {
      await createWindow(tab);
    });
    ipcMain.handle("ygdria:zoom", (event, direction: number) => {
      const target = BrowserWindow.fromWebContents(event.sender);
      if (!target || !Number.isFinite(direction) || direction === 0) return;
      const nextLevel = clampZoomLevel(target.webContents.getZoomLevel() + Math.sign(direction));
      target.webContents.setZoomLevel(nextLevel);
      writeZoomLevel(nextLevel);
      return target.webContents.getZoomFactor();
    });
    ipcMain.handle("ygdria:open-devtools", (event) => {
      assertTrustedIpcSender(event);
      event.sender.openDevTools({ mode: "detach" });
    });
    await createWindow();
    if (focusRequestedBeforeWindowExists) {
      focusRequestedBeforeWindowExists = false;
      focusMainWindow();
    }
    app.on("activate", () => {
      if (!BrowserWindow.getAllWindows().length) void createWindow();
    });
  })
  .catch((error) => {
    console.error("Failed to start Ygdria desktop", error);
    quitAfterClosingLocalApi(1);
  });
app.on("before-quit", (event) => {
  if (isQuitting()) return;
  const windows = BrowserWindow.getAllWindows();
  if (windows.length) {
    event.preventDefault();
    for (const target of windows) target.close();
    return;
  }
  // Keep Electron alive until Fastify closes its sole SQLite connection. The
  // close hook checkpoints and truncates the WAL before releasing the database.
  event.preventDefault();
  // quitAfterClosingLocalApi raises the quitting flag itself and re-issues
  // app.quit() once the API has closed; that second before-quit then passes
  // through the guard above.
  quitAfterClosingLocalApi();
});
app.on("window-all-closed", () => {
  if (process.platform !== "darwin") app.quit();
});
