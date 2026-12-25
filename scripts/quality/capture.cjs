const { app, BrowserWindow, nativeImage } = require("electron");
const { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } = require("node:fs");
const { join, dirname, resolve } = require("node:path");
const { comparePixels } = require("./pixels.cjs");

const work = process.argv[2];
const update = process.argv[3] === "update";
const output = dirname(work);
const baseline = resolve("scripts/quality/baselines");
const cases = [
  ["table", 1080, 700],
  ["frozen", 860, 600],
  ["expanded-phone", 390, 780],
  ["search", 960, 720],
  ["search-phone", 390, 820],
  ["health", 800, 480],
  ["home-phone", 388, 797],
  ["tabs-phone", 360, 740],
  ["editing-phone", 388, 503],
  ["graph", 1050, 680],
  ["graph-phone", 390, 730],
  ["graph-tree", 820, 650],
];
app.setPath("userData", work);
app.disableHardwareAcceleration();
app.commandLine.appendSwitch("force-device-scale-factor", "1");
app.commandLine.appendSwitch("disable-lcd-text");
app.commandLine.appendSwitch("lang", "zh-CN");

async function capture(name, width, height) {
  for (const suffix of [".png", ".expected.png", ".diff.png"]) {
    rmSync(join(output, name + suffix), { force: true });
  }
  const win = new BrowserWindow({
    width,
    height,
    useContentSize: true,
    frame: false,
    show: false,
    webPreferences: { offscreen: true, sandbox: true, backgroundThrottling: false },
  });
  // Windows clamps the initial window size to the display work area; resizing after creation
  // restores the requested viewport on machines whose screen is smaller than the scene.
  win.setContentSize(width, height, false);
  const errors = [];
  try {
    win.webContents.on("console-message", (details) => {
      if (details.level === "error") errors.push(details.message);
    });
    await win.loadFile(join(work, "index.html"), { hash: name });
    const layout = await win.webContents.executeJavaScript("window.sceneReady");
    if (!layout) throw new Error("Missing scene");
    if (errors.length) throw new Error("Renderer reported errors");
    const image = await win.webContents.capturePage();
    if (image.isEmpty() || image.getSize().width !== width || image.getSize().height !== height) {
      throw new Error("Unexpected viewport dimensions");
    }
    writeFileSync(join(output, name + ".png"), image.toPNG());
    if (update) return { name, layout, passed: true };
    const path = join(baseline, name + ".png");
    if (!existsSync(path)) throw new Error("Missing baseline: " + name);
    const expected = nativeImage.createFromBuffer(readFileSync(path));
    if (expected.getSize().width !== width || expected.getSize().height !== height) {
      throw new Error("Baseline dimensions differ");
    }
    const { changed, ratio, diff } = comparePixels(expected.toBitmap(), image.toBitmap());
    const passed = ratio <= 0.001;
    if (!passed) {
      writeFileSync(
        join(output, name + ".diff.png"),
        nativeImage.createFromBitmap(diff, { width, height }).toPNG(),
      );
      writeFileSync(join(output, name + ".expected.png"), expected.toPNG());
    }
    return { name, layout, changed, ratio, passed };
  } catch (error) {
    const screenshot = await win.webContents.capturePage();
    if (!screenshot.isEmpty()) writeFileSync(join(output, name + ".png"), screenshot.toPNG());
    if (errors.length) throw new Error([error.message, ...errors].join("\n"), { cause: error });
    throw error;
  } finally {
    win.destroy();
  }
}

app.on("window-all-closed", () => {});
app
  .whenReady()
  .then(async () => {
    const results = [];
    for (const dimensions of cases) {
      try {
        results.push(await capture(...dimensions));
      } catch (error) {
        results.push({ name: dimensions[0], passed: false, error: String(error) });
      }
      console.log(JSON.stringify(results.at(-1)));
    }
    const passed = results.every((result) => result.passed);
    writeFileSync(
      join(output, "report.json"),
      JSON.stringify(
        { electron: process.versions.electron, platform: process.platform, update, results },
        null,
        2,
      ) + "\n",
    );
    if (passed && update) {
      mkdirSync(baseline, { recursive: true });
      for (const [name] of cases) {
        writeFileSync(join(baseline, name + ".png"), readFileSync(join(output, name + ".png")));
      }
    }
    app.exit(passed ? 0 : 1);
  })
  .catch((error) => {
    console.error(error);
    app.exit(1);
  });
