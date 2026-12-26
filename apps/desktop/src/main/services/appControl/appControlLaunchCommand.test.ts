import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getPathEnvKey } from "../ai/cliExecutableResolver";
import {
  commandForwardsAppControlDebug,
  commandLooksLikeDirectElectronLaunch,
  commandLooksLikePackageScriptLaunch,
  gitBashPath,
  insertDebugFlagsIntoDirectElectronCommand,
  resolveDirectElectronLaunch,
  resolvePackageScriptElectronLaunch,
  rewritePackageScriptElectronLaunch,
  shellQuote,
} from "./appControlLaunchCommand";

const DEBUG_FLAGS = ["--remote-debugging-port=9222"];

describe("appControlLaunchCommand", () => {
  afterEach(() => { vi.unstubAllEnvs(); });

  it("resolves direct Windows Electron commands into argv and env without shell interpolation", () => {
    // npm's own npx.cmd fails when spawned by its bare name, so the launch carries its full path.
    const binDir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-app-control-npx-"));
    const npx = path.join(binDir, "npx.cmd");
    fs.writeFileSync(npx, "", { mode: 0o755 });
    vi.stubEnv(getPathEnvKey(process.env), binDir);
    const value = "C:\\Program Files\\ADE's $lane %TEMP% & café";
    expect(resolveDirectElectronLaunch(
      `ADE_TEST="${value}" npx electron "C:\\Program Files\\My & App café"`,
      DEBUG_FLAGS,
      { platform: "win32" },
    )).toEqual({
      command: npx,
      args: ["electron", ...DEBUG_FLAGS, "C:\\Program Files\\My & App café"],
      env: { ADE_TEST: value },
      commandForDisplay: expect.any(String),
    });
    fs.rmSync(binDir, { recursive: true, force: true });
  });

  it("falls back to the configured shell for single-quoted Windows argv", () => {
    expect(resolveDirectElectronLaunch(
      "electron 'C:\\Program Files\\My App\\main.js'",
      DEBUG_FLAGS,
      { platform: "win32" },
    )).toBeNull();
  });

  it("resolves package scripts into a direct local Electron invocation on Windows", () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ade app control $ % & café-"));
    try {
      fs.writeFileSync(path.join(projectRoot, "package.json"), JSON.stringify({
        scripts: {
          dev: "ADE_TEST=\"quoted $value %TEMP% & café\" electron \"app folder\"",
        },
      }), "utf8");

      const resolved = resolvePackageScriptElectronLaunch(
        "npm run dev",
        DEBUG_FLAGS,
        projectRoot,
        { platform: "win32" },
      );
      expect(resolved).toEqual({
        command: path.join(projectRoot, "node_modules", ".bin", "electron.cmd"),
        args: [...DEBUG_FLAGS, "app folder"],
        cwd: projectRoot,
        env: { ADE_TEST: "quoted $value %TEMP% & café" },
        commandForDisplay: expect.any(String),
      });
      expect(resolved?.commandForDisplay).not.toContain("PATH=");
      expect(resolved?.commandForDisplay).not.toContain("$PATH");
    } finally {
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  it("emits native PowerShell and cmd environment syntax for complex Windows script fallbacks", () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ade app control $ % & café-"));
    try {
      fs.writeFileSync(path.join(projectRoot, "package.json"), JSON.stringify({
        scripts: {
          dev: "electron . && node post-launch.js",
        },
      }), "utf8");

      const powershell = rewritePackageScriptElectronLaunch(
        "npm run dev",
        DEBUG_FLAGS,
        projectRoot,
        { platform: "win32", shell: "powershell" },
      );
      expect(powershell).toContain("Set-Location -LiteralPath '");
      expect(powershell).toContain("$env:PATH = '");
      expect(powershell).toContain("' + $env:PATH;");
      expect(powershell).not.toContain(":$PATH");
      expect(powershell).not.toContain(" && ");

      const cmd = rewritePackageScriptElectronLaunch(
        "npm run dev",
        DEBUG_FLAGS,
        projectRoot,
        { platform: "win32", shell: "cmd" },
      );
      expect(cmd).toContain('cd /d "');
      expect(cmd).toContain('set "PATH=');
      expect(cmd).toContain(';%PATH%" &&');
      expect(cmd).not.toContain(":$PATH");

      const gitBash = rewritePackageScriptElectronLaunch(
        "npm run dev",
        DEBUG_FLAGS,
        projectRoot,
        { platform: "win32", shell: "git-bash" },
      );
      // The fixture's package directory is a host-native temp dir: a drive-letter
      // path on Windows, a plain POSIX path on a Linux runner. Deriving the
      // expected `cd` target from the fixture keeps this assertion exact on every
      // host; the drive-letter -> MSYS rewrite itself is pinned host-independently
      // by the `gitBashPath` case below.
      const expectedCd = `cd -- ${shellQuote(gitBashPath(projectRoot))} && `;
      expect(gitBash?.slice(0, expectedCd.length)).toBe(expectedCd);
      expect(gitBash).not.toContain(String.fromCharCode(92));
      expect(gitBash).toContain("/node_modules/.bin'");
      expect(gitBash).toContain(":$PATH");
      expect(gitBash).toContain(" && ");
      expect(gitBash).not.toContain("Set-Location");
      expect(gitBash).not.toContain('set "PATH=');
    } finally {
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  it("rewrites Windows drive-letter paths into MSYS form for Git Bash", () => {
    // Git Bash receives MSYS paths, not native Windows ones. This runs on every
    // host because the inputs are literals rather than host-native temp dirs, so
    // the conversion stays covered on the Linux unit runner as well as Windows.
    expect(gitBashPath("C:\\Users\\ade\\my app")).toBe("/c/Users/ade/my app");
    expect(gitBashPath("D:/work/app/node_modules/.bin")).toBe("/d/work/app/node_modules/.bin");
    expect(gitBashPath("c:\\ade")).toBe("/c/ade");
    // Rootless and UNC paths have no drive letter to fold; MSYS takes them as-is.
    expect(gitBashPath("/tmp/ade-app-control")).toBe("/tmp/ade-app-control");
    expect(gitBashPath("\\\\server\\share\\app")).toBe("//server/share/app");
  });

  it.each([
    ["node ./node_modules/electron/cli.js .", "node ./node_modules/electron/cli.js <flags> ."],
    ["node.exe --inspect .\\node_modules\\electron\\cli.js .", "node.exe --inspect .\\node_modules\\electron\\cli.js <flags> ."],
    ["& \"C:\\Program Files\\nodejs\\node.exe\" \"C:\\my app\\node_modules\\electron\\cli.js\" .", "& \"C:\\Program Files\\nodejs\\node.exe\" \"C:\\my app\\node_modules\\electron\\cli.js\" <flags> ."],
    ["NODE_OPTIONS=--trace-warnings npx.cmd --yes electron . --flag", "NODE_OPTIONS=--trace-warnings npx.cmd --yes electron <flags> . --flag"],
    ["FOO=bar npx electron .", "FOO=bar npx electron <flags> ."],
    ["\"electron\" .", "\"electron\" <flags> ."],
    ["./node_modules/.bin/electron .", "./node_modules/.bin/electron <flags> ."],
  ])("puts the debug flags before the app path: %s", (command, expected) => {
    expect(commandLooksLikeDirectElectronLaunch(command)).toBe(true);
    expect(insertDebugFlagsIntoDirectElectronCommand(command, DEBUG_FLAGS)).toBe(expected.replace("<flags>", DEBUG_FLAGS[0]!));
  });

  it("spawns Electron's cli.js directly on Windows, and leaves shell syntax to the shell", () => {
    expect(resolveDirectElectronLaunch(
      "\"C:\\Program Files\\nodejs\\node.exe\" \"C:\\my app\\node_modules\\electron\\cli.js\" . --flag",
      DEBUG_FLAGS,
      { platform: "win32" },
    )).toMatchObject({
      command: "C:\\Program Files\\nodejs\\node.exe",
      args: ["C:\\my app\\node_modules\\electron\\cli.js", ...DEBUG_FLAGS, ".", "--flag"],
    });
    for (const command of ["electron .; echo hi", "node node_modules/electron/cli.js \"$env:APPDATA/MyApp\"", "electron %APPDATA%"]) {
      expect(resolveDirectElectronLaunch(command, DEBUG_FLAGS, { platform: "win32" })).toBeNull();
    }
  });

  it.each([
    "node server.js",
    "node build-electron.js",
    "node tools/electron/cli.js",
    "node node_modules/electron/cli.js.bak",
    "node node_modules/electron-builder/cli.js",
    "npx electron-builder",
    "electron-vite dev",
    "npm install electron",
    "npm ci",
    "pnpm add electron",
    "yarn add electron",
    "npm run dev --silent",
  ])("never takes another command for a launch: %s", (command) => {
    expect(commandLooksLikeDirectElectronLaunch(command)).toBe(false);
    expect(commandLooksLikePackageScriptLaunch(command)).toBe(false);
    expect(insertDebugFlagsIntoDirectElectronCommand(command, DEBUG_FLAGS)).toBe(command);
    expect(resolveDirectElectronLaunch(command, DEBUG_FLAGS, { platform: "win32" })).toBeNull();
  });

  it("carries a package script's extra arguments to Electron after the app path", () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ade-app-control-launch-"));
    const F = DEBUG_FLAGS[0]!;
    const binPath = `PATH=${shellQuote(path.join(projectRoot, "node_modules", ".bin"))}:$PATH`;
    const rewrite = (command: string) =>
      rewritePackageScriptElectronLaunch(command, DEBUG_FLAGS, projectRoot, { platform: "linux" });
    try {
      fs.writeFileSync(path.join(projectRoot, "package.json"), JSON.stringify({
        scripts: {
          start: "electron .",
          wrapped: "cross-env X=1 electron .",
          own: "electron . $ADE_APP_CONTROL_DEBUG_FLAGS",
          test: "vitest run",
          prebuilt: "tsc",
          built: "electron .",
          separated: "electron . -- --user-option",
          preseparated: "tsc",
          profile: "node node_modules/electron/cli.js \"%APPDATA%/MyApp\"",
          pinned: "../runtime/node_modules/.bin/electron.cmd .",
        },
      }), "utf8");

      expect(rewrite("npm start -- --flag \"a b\"")).toBe(`${binPath} electron ${F} . --flag "a b"`);
      expect(rewrite("npm start -- \"--q=a && b\"")).toBe(`${binPath} electron ${F} . "--q=a && b"`);
      expect(rewrite("yarn start --flag")).toBe(`${binPath} electron ${F} . --flag`);
      expect(resolvePackageScriptElectronLaunch(
        "npm.cmd start -- --flag \"a b\"",
        DEBUG_FLAGS,
        projectRoot,
        { platform: "win32" },
      )).toMatchObject({
        command: path.join(projectRoot, "node_modules", ".bin", "electron.cmd"),
        args: [F, ".", "--flag", "a b"],
      });

      expect(resolvePackageScriptElectronLaunch("npm start -- \"$env:APPDATA/x\"", DEBUG_FLAGS, projectRoot, { platform: "win32" })).toBeNull();
      expect(resolvePackageScriptElectronLaunch("npm run pinned", DEBUG_FLAGS, projectRoot, { platform: "win32" }))
        .toMatchObject({ command: "../runtime/node_modules/.bin/electron.cmd", args: [F, "."] });

      // Electron reads no switch after a second `--`, so the flags join the arguments that are there.
      expect(rewrite("npm run wrapped -- --flag")).toBe(`npm run wrapped -- ${F} --flag`);
      expect(rewrite("pnpm wrapped --flag")).toBe(`pnpm wrapped ${F} --flag`);
      // A `pre` script is the package manager's to run, so the command stays its own.
      expect(rewrite("npm run built")).toBe(`npm run built -- ${F}`);
      expect(rewrite("pnpm built --flag")).toBe(`pnpm built ${F} --flag`);
      // The script's own `--` would hide flags added to its end, so they go before the app path.
      expect(rewrite("npm run separated")).toBe(`${binPath} electron ${F} . -- --user-option`);
      for (const script of ["built", "profile"]) {
        expect(resolvePackageScriptElectronLaunch(`npm run ${script}`, DEBUG_FLAGS, projectRoot, { platform: "win32" })).toBeNull();
        expect(rewritePackageScriptElectronLaunch(`npm run ${script}`, DEBUG_FLAGS, projectRoot, { platform: "win32" })).toBe(`npm run ${script} -- ${F}`);
      }
      // Never null here: the caller would add its own `-- <flags>` to the command.
      expect(rewrite("npm run own -- --flag")).toBe("npm run own -- --flag");
      expect(rewrite("npm test -- electron")).toBe("npm test -- electron");
    } finally {
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  it("does not rewrite scripts that already forward App Control flags", () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ade-app-control-launch-"));
    try {
      fs.writeFileSync(path.join(projectRoot, "package.json"), JSON.stringify({
        scripts: {
          dev: "electron . {ADE_APP_CONTROL_DEBUG_FLAGS}",
        },
      }), "utf8");

      expect(commandForwardsAppControlDebug("electron . {ADE_APP_CONTROL_DEBUG_FLAGS}")).toBe(true);
      expect(rewritePackageScriptElectronLaunch("npm run dev", DEBUG_FLAGS, projectRoot)).toBeNull();
    } finally {
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  });

  it("resolves the last cd segment before reading package.json", () => {
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ade-app-control-launch-"));
    const appDir = path.join(projectRoot, "apps", "desktop");
    try {
      fs.mkdirSync(appDir, { recursive: true });
      fs.writeFileSync(path.join(appDir, "package.json"), JSON.stringify({
        scripts: {
          dev: "electron .",
        },
      }), "utf8");

      expect(commandLooksLikePackageScriptLaunch("cd apps/desktop && npm run dev")).toBe(true);
      expect(rewritePackageScriptElectronLaunch(
        "cd apps/desktop && npm run dev",
        DEBUG_FLAGS,
        projectRoot,
        { platform: "linux" },
      ))
        .toBe(`cd apps/desktop && PATH=${shellQuote(path.join(appDir, "node_modules", ".bin"))}:$PATH electron --remote-debugging-port=9222 .`);

      // A workspace holds Electron at its root: the app's own tools stay first on PATH.
      const rootBin = path.join(projectRoot, "node_modules", ".bin");
      fs.mkdirSync(rootBin, { recursive: true });
      fs.writeFileSync(path.join(rootBin, "electron"), "");
      expect(rewritePackageScriptElectronLaunch("cd apps/desktop && npm run dev", DEBUG_FLAGS, projectRoot, { platform: "linux" }))
        .toContain(`PATH=${shellQuote(`${path.join(appDir, "node_modules", ".bin")}:${rootBin}`)}:$PATH electron `);
    } finally {
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  });
});
