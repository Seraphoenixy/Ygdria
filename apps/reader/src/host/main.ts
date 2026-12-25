import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, shell } from "electron";
import path from "node:path";
import { watchFile, unwatchFile } from "node:fs";
import { writeFile } from "node:fs/promises";
import { pathToFileURL } from "node:url";
import { Library } from "./files";
import { createPicker } from "./picker";
import type { Location } from "../api";

// Only the development bundle receives an origin from the listening Vite server.
declare const READER_DEV_URL: string | undefined;

const name = "Ygdria Reader";
app.setName(name);
if (process.platform === "win32") app.setAppUserModelId("com.ygdria.reader");
const profile = path.join(app.getPath("appData"), name);
app.setPath("userData", profile);
app.setPath("sessionData", path.join(profile, "session"));
const library = new Library();
let win: BrowserWindow | undefined;
let ready = false;
const pending: string[] = [];
function queue(paths: string[]) {
  pending.push(...paths);
  if (!ready || !win) return;
  const multiple = pending.length > 1;
  for (const file of pending.splice(0)) {
    void library.grant(file).then(
      (location) => win?.webContents.send("open", location, multiple),
      () => win?.webContents.send("open", null, multiple),
    );
  }
}

function argumentsFor(argv: string[], cwd: string) {
  return argv
    .slice(app.isPackaged ? 1 : 2)
    .filter((value) => !value.startsWith("-"))
    .map((value) => path.resolve(cwd, value));
}

function start() {
  const page = path.join(__dirname, "ui", "index.html");
  const devUrl = app.isPackaged ? undefined : READER_DEV_URL;
  const url = devUrl ?? pathToFileURL(page).href;
  Menu.setApplicationMenu(null);
  const window = new BrowserWindow({
    width: 1240,
    height: 860,
    minWidth: 720,
    minHeight: 480,
    show: false,
    frame: false,
    title: name,
    icon: app.isPackaged
      ? process.platform === "win32"
        ? path.join(process.resourcesPath, "reader.ico")
        : path.join(__dirname, "icon.png")
      : path.resolve(
          __dirname,
          devUrl ? "../../../../assets/icons" : "../../../assets/icons",
          process.platform === "win32" ? "ygdria-reader.ico" : "ygdria-forest-mark.png",
        ),
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      spellcheck: false,
    },
  });
  win = window;
  const wc = window.webContents;
  wc.setWindowOpenHandler(() => ({ action: "deny" }));
  wc.on("will-navigate", (event) => {
    if (!devUrl || event.url !== devUrl) event.preventDefault();
  });
  wc.session.setPermissionRequestHandler((_contents, _permission, callback) => callback(false));
  wc.session.on("will-download", (event) => event.preventDefault());
  const trusted = (event: Electron.IpcMainEvent | Electron.IpcMainInvokeEvent) =>
    event.sender === wc && event.senderFrame === wc.mainFrame && event.senderFrame.url === url;

  const handle = (channel: string, handler: Parameters<typeof ipcMain.handle>[1]) =>
    ipcMain.handle(channel, (event, ...args) => {
      if (!trusted(event)) throw new Error("Untrusted frame");
      return handler(event, ...args);
    });
  handle("window-control", (_, action: unknown) => {
    switch (action) {
      case "minimize":
        window.minimize();
        break;
      case "toggle-maximize":
        if (window.isMaximized()) window.unmaximize();
        else window.maximize();
        break;
      case "close":
        window.close();
        return false;
      default:
        throw new TypeError("Unknown window action");
    }
    return window.isMaximized();
  });
  const pick = createPicker(profile, library, (options) => dialog.showOpenDialog(window, options));
  handle("pick", (_, folder: boolean) => pick(folder));
  handle("drop", (_, file: string) => library.grant(file));
  handle("list", (_, location: Location) => library.list(location));
  handle("read", (_, location: Location) => library.read(location));
  handle("copy-text", (_, text: unknown) => {
    if (typeof text !== "string") throw new TypeError("Expected plain text");
    clipboard.writeText(text);
  });
  handle("image", (_, location: Location, link: string) => library.image(location, link));
  handle("follow", async (_, location: Location, link: string) => {
    if (/^https?:\/\//i.test(link)) {
      await shell.openExternal(new URL(link).href);
      return null;
    }
    return library.follow(location, link);
  });
  handle("edit", async (_, location: Location) => {
    const file = pathToFileURL(await library.document(location));
    await shell.openExternal("vscode://file" + file.pathname);
  });
  handle("pdf", async (_, file: string) => {
    const result = await dialog.showSaveDialog(window, {
      defaultPath: path.parse(file).name + ".pdf",
      filters: [{ name: "PDF", extensions: ["pdf"] }],
    });
    if (result.canceled || !result.filePath) return;
    if (!/\.pdf$/i.test(result.filePath)) throw new Error("Expected PDF");
    await writeFile(
      result.filePath,
      await wc.printToPDF({ pageSize: "A4", printBackground: true }),
    );
  });

  let watching: string | undefined;
  let generation = 0;
  const changed = () => {
    if (!wc.isDestroyed()) wc.send("changed");
  };
  function stop() {
    generation++;
    if (watching) unwatchFile(watching, changed);
    watching = undefined;
  }
  wc.on("did-start-loading", () => {
    ready = false;
    stop();
  });
  ipcMain.on("watch", async (event, location: Location | null) => {
    if (!trusted(event)) return;
    stop();
    const current = generation;
    if (!location) return;
    const file = await library.document(location).catch(() => undefined);
    if (!file || generation !== current) return;
    watching = file;
    watchFile(file, { interval: 450, persistent: false }, changed);
  });
  ipcMain.on("ready", (event) => {
    if (!trusted(event)) return;
    ready = true;
    queue([]);
  });
  window.once("ready-to-show", () => window.show());
  window.on("closed", () => {
    stop();
    win = undefined;
    app.quit();
  });
  if (devUrl) void window.loadURL(devUrl);
  else void window.loadFile(page);
}

if (!app.requestSingleInstanceLock()) app.quit();
else {
  queue(argumentsFor(process.argv, process.cwd()));
  app.on("second-instance", (_, argv, cwd) => {
    if (win?.isMinimized()) win.restore();
    win?.focus();
    queue(argumentsFor(argv, cwd));
  });
  app.on("open-file", (event, file) => {
    event.preventDefault();
    queue([file]);
  });
  void app.whenReady().then(start);
}
