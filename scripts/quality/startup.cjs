// Exercise the production chunk graph, which differs from the screenshot fixture bundle.
const { spawnSync } = require("node:child_process");
const { createRequire } = require("node:module");
const { createServer } = require("node:http");
const { join, resolve, extname } = require("node:path");
const { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } = require("node:fs");
const { strict: assert } = require("node:assert");
const { setTimeout: wait } = require("node:timers/promises");

const output = resolve("artifacts/quality");
if (!process.versions.electron) {
  const electron = createRequire(resolve("apps/desktop/package.json"))("electron");
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  mkdirSync(output, { recursive: true });
  const profile = mkdtempSync(join(output, "startup-"));
  try {
    const child = spawnSync(electron, [__filename, profile], {
      env,
      stdio: "inherit",
      windowsHide: true,
      timeout: 60000,
    });
    if (child.error) throw child.error;
    process.exitCode = child.status ?? 1;
  } finally {
    rmSync(profile, { recursive: true, force: true, maxRetries: 3 });
  }
} else {
  const { app, BrowserWindow } = require("electron");
  app.setPath("userData", process.argv[2]);
  app.disableHardwareAcceleration();
  app
    .whenReady()
    .then(() => run(BrowserWindow))
    .then(() => app.exit(0))
    .catch((error) => {
      console.error(error);
      app.exit(1);
    });
}

async function run(BrowserWindow) {
  const dist = resolve("apps/web/dist");
  const items = [
    {
      noteId: "root",
      placementId: "root",
      parentPlacementId: null,
      position: 0,
      title: "Root",
      isSystem: true,
    },
    {
      noteId: "note",
      placementId: "p",
      parentPlacementId: "root",
      position: 0,
      title: "Example",
      type: "text",
    },
  ];
  const api = {
    health: { status: "ok", requiresDeviceAuth: false, authInitialized: true, bootstrapped: true },
    "tree/version": { version: 1 },
    "notes/note": {
      id: "note",
      version: 1,
      type: "text",
      title: "Example",
      content: {
        type: "doc",
        content: [{ type: "paragraph", content: [{ type: "text", text: "Find needle here" }] }],
      },
    },
    search: {
      items: [
        {
          noteId: "note",
          title: "Example",
          snippet: "Find <mark>needle</mark> here",
          matchedField: "content",
          updatedAt: "2026-01-01T00:00:00Z",
        },
      ],
      total: 1,
      hasMore: false,
    },
    tags: [],
    relations: { outgoingLinks: [], backlinks: [] },
    "protected-session": { configured: false },
  };
  const assets = new Map();
  let treeRequests = 0;
  const server = createServer((req, res) => {
    const { pathname, searchParams } = new URL(req.url, "http://127.0.0.1");
    if (pathname.startsWith("/api/v1/")) {
      const key = pathname.slice("/api/v1/".length);
      res.setHeader("Content-Type", "application/json");
      if (key === "tree") {
        treeRequests++;
        res.end(
          JSON.stringify(searchParams.get("withVersion") === "1" ? { version: 1, items } : items),
        );
      } else res.end(JSON.stringify(api[key] ?? {}));
      return;
    }
    if (pathname !== "/" && !/^\/assets\/[\w.-]+\.[\w]+$/.test(pathname)) {
      res.writeHead(404).end();
      return;
    }
    const file = join(dist, pathname === "/" ? "index.html" : pathname);
    let bytes;
    try {
      bytes = readFileSync(file);
    } catch {
      res.writeHead(404).end();
      return;
    }
    if (file.endsWith(".js")) assets.set(pathname, bytes.length);
    const mime = {
      ".js": "text/javascript",
      ".html": "text/html",
      ".css": "text/css",
      ".woff2": "font/woff2",
    };
    res.setHeader("Content-Type", mime[extname(file)] ?? "application/octet-stream");
    res.end(bytes);
  });
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const win = new BrowserWindow({
    show: false,
    width: 1150,
    height: 750,
    webPreferences: {
      offscreen: true,
      backgroundThrottling: false,
      partition: "startup-check",
      sandbox: true,
    },
  });
  const origin = "http://127.0.0.1:" + server.address().port;
  win.webContents.session.webRequest.onBeforeRequest(
    { urls: ["http://*/*", "https://*/*"] },
    (req, done) => {
      done({ cancel: new URL(req.url).origin !== origin });
    },
  );
  const runScript = (source) => win.webContents.executeJavaScript(source);
  const errors = [];
  win.webContents.on("console-message", (msg) => {
    if (msg.level === "error") errors.push(msg.message);
  });
  const until = async (selector) => {
    for (let i = 0; i < 200; i++) {
      if (await runScript("!!document.querySelector(" + JSON.stringify(selector) + ")")) return;
      await wait(40);
    }
    throw Error("Missing " + selector + " " + errors.join("\n"));
  };
  try {
    const tab = encodeURIComponent(JSON.stringify({ id: "search", kind: "search" }));
    await win.loadURL(origin + "/?ygdria-tab=" + tab);
    await until(".search-page-input input");
    // @case cold-search REQ-114
    const coldBytes = [...assets.values()].reduce((sum, size) => sum + size, 0);
    assert.ok(coldBytes < 1000000, "Initial search JavaScript exceeds 1 MB");
    assert.ok(
      ![...assets.keys()].some((path) => /\/(editor|math|SettingsPage|NoteContent)-/.test(path)),
    );
    await runScript(`(() => {
      const input=document.querySelector('.search-page-input input');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,'needle');
      input.dispatchEvent(new Event('input',{bubbles:true}));
    })()`);
    await runScript('document.querySelector(".search-page-form").requestSubmit()');
    await until(".search-result");
    await runScript('document.querySelector(".search-result").click()');
    // @case search-open REQ-116
    await until(".ygdria-search-current");
    assert.equal(
      await runScript('document.querySelector(".ygdria-search-current").textContent'),
      "needle",
    );
    // @case search-edit REQ-022
    await runScript('document.querySelector(".note-mode-action").click()');
    await until('.ygdria-editor[contenteditable="true"]');
    // @case initial-tree REQ-054
    assert.equal(treeRequests, 1, "Duplicate initial tree download");
    assert.deepEqual(errors, []);
    const report = { coldBytes, treeRequests, highlighted: true, editing: true };
    writeFileSync(join(output, "startup.json"), JSON.stringify(report, null, 2) + "\n");
    console.log(report);
  } finally {
    win.destroy();
    server.close();
  }
}
