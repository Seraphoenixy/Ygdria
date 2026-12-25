const { execFileSync, execSync } = require("node:child_process");
const { copyFileSync, mkdtempSync, rmSync, writeFileSync } = require("node:fs");
const { tmpdir } = require("node:os");
const { join } = require("node:path");

// Compile before electron-builder signs the executables and creates the NSIS archive.
exports.afterPack = ({ appOutDir, packager }) => {
  const vswhere = join(
    process.env["ProgramFiles(x86)"],
    "Microsoft Visual Studio/Installer/vswhere.exe",
  );
  const installation = execFileSync(
    vswhere,
    [
      "-latest",
      "-products",
      "*",
      "-requires",
      "Microsoft.VisualStudio.Component.VC.Tools.x86.x64",
      "-property",
      "installationPath",
      "-utf8",
    ],
    { encoding: "utf8" },
  ).trim();
  if (!installation) throw new Error("MSVC C++ build tools are required for YgdriaReader.exe");

  const { version } = packager.appInfo;
  const numeric = packager.appInfo.getVersionInWeirdWindowsForm(false).replaceAll(".", ",");
  const cwd = mkdtempSync(join(tmpdir(), "ygdria-reader-"));
  try {
    writeFileSync(
      join(cwd, "reader-version.h"),
      "#define READER_VERSION " +
        numeric +
        "\n#define READER_VERSION_TEXT " +
        JSON.stringify(version) +
        "\n",
    );
    execSync(
      [
        'call "%VS_DEV_CMD%" -no_logo -arch=%READER_ARCH%',
        'rc /nologo /i . /i "%READER_SRC%\\..\\..\\..\\assets\\icons" /fo reader.res "%READER_SRC%\\reader-launcher.rc"',
        'cl /nologo /W4 /O1 /MT /utf-8 /Fe:YgdriaReader.exe "%READER_SRC%\\reader-launcher.cpp" reader.res /link /SUBSYSTEM:WINDOWS',
      ].join(" && "),
      {
        cwd,
        stdio: "inherit",
        windowsHide: true,
        env: {
          ...process.env,
          VS_DEV_CMD: join(installation, "Common7/Tools/VsDevCmd.bat"),
          READER_ARCH: process.arch === "ia32" ? "x86" : process.arch,
          READER_SRC: __dirname,
        },
      },
    );
    copyFileSync(join(cwd, "YgdriaReader.exe"), join(appOutDir, "YgdriaReader.exe"));
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
};
