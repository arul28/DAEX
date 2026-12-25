#!/usr/bin/env node

const cp = require("node:child_process");
const { createHash } = require("node:crypto");
const fs = require("node:fs");
const net = require("node:net");
const path = require("node:path");

const projectRoot = path.resolve(__dirname, "..");
const distMainFile = path.join(projectRoot, "dist", "main", "main.cjs");
const mainReadyMarker = path.join(
  projectRoot,
  "dist",
  `.ade-dev-main-ready-${process.pid}`,
);
const viteCliPath = path.join(projectRoot, "node_modules", "vite", "bin", "vite.js");
const tsupCliPath = path.join(projectRoot, "node_modules", "tsup", "dist", "cli-default.js");
const electronCommand = require("electron");

// ADE chat shells export ELECTRON_RUN_AS_NODE=1 so the `ade` shim can run
// cli.cjs through the bundled Electron binary as Node. If that leaks into
// `npm run dev:desktop`, npx-launched Electron starts in Node mode:
// Chromium flags become "bad option" errors and `require("electron")` returns
// a string (so `app.isPackaged` crashes in main.ts). Strip it once so every
// child inherits a clean env.
delete process.env.ELECTRON_RUN_AS_NODE;
// A rebuild restarts Electron, which ends whatever an agent was testing in it.
// An App Control launch gets the code as it was at launch; `ADE_DEV_NO_WATCH=0`
// asks for the rebuilds there too.
const watchMain = process.env.ADE_DEV_NO_WATCH
  ? process.env.ADE_DEV_NO_WATCH !== "1"
  : !process.env.ADE_APP_CONTROL_CDP_PORT;
const isHarness = process.env.ADE_DEV_HARNESS === "1";
/** Browsers refuse some ports (6000, 6665 and others); none is this close above 5173 or 9222. */
const HARNESS_PORT_SPREAD = 512;
/** How much later than a child this process can hear of the same Ctrl+C. */
const SIGNAL_LAG_MS = 250;
const forceViteOptimize =
  process.argv.includes("--force-vite") || process.env.ADE_VITE_FORCE_OPTIMIZE === "1";

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function canListenOnHost(port, host) {
  return new Promise((resolve) => {
    const server = net.createServer();
    server.unref();
    server.once("error", (error) => {
      const code = error && typeof error === "object" && "code" in error ? error.code : "";
      if (code === "EADDRNOTAVAIL") {
        resolve(true);
        return;
      }
      resolve(false);
    });
    server.listen(port, host, () => {
      server.close(() => resolve(true));
    });
  });
}

function somethingIsListening(port, host) {
  return new Promise((resolve) => {
    const socket = net.createConnection({ port, host });
    socket.setTimeout(150);
    const settle = (busy) => {
      socket.destroy();
      resolve(busy);
    };
    socket.once("connect", () => settle(true));
    socket.once("timeout", () => settle(false));
    socket.once("error", () => settle(false));
  });
}

async function isPortFree(port) {
  if (await somethingIsListening(port, "127.0.0.1")) return false;
  if (await somethingIsListening(port, "::1")) return false;
  const ipv4Free = await canListenOnHost(port, "127.0.0.1");
  if (!ipv4Free) return false;
  const ipv6Free = await canListenOnHost(port, "::1");
  return ipv6Free;
}

async function choosePort(start = 5173, attempts = 32) {
  for (let offset = 0; offset < attempts; offset += 1) {
    const port = start + offset;
    // eslint-disable-next-line no-await-in-loop
    if (await isPortFree(port)) return port;
  }
  throw new Error(`No free dev port found in range ${start}-${start + attempts - 1}`);
}

/**
 * Where to look for a free port from. Two harnesses that start together would
 * both see the first one free and then fight over it, so each starts at a place
 * of its own, taken from its scratch home. Every other launch starts at `base`.
 */
function firstPortToTry(base) {
  if (!isHarness) return base;
  const hash = createHash("sha256").update(process.env.ADE_HOME || "").digest();
  return base + (hash.readUInt32BE(0) % HARNESS_PORT_SPREAD);
}

function waitForPort(port, timeoutMs) {
  const startedAt = Date.now();
  return new Promise((resolve, reject) => {
    const tryConnect = () => {
      const socket = net.createConnection({ host: "localhost", port });
      socket.once("connect", () => {
        socket.destroy();
        resolve();
      });
      socket.once("error", () => {
        socket.destroy();
        if (Date.now() - startedAt > timeoutMs) {
          reject(new Error(`Timed out waiting for Vite port ${port}`));
          return;
        }
        setTimeout(tryConnect, 150);
      });
    };
    tryConnect();
  });
}

async function waitForFile(filePath, timeoutMs) {
  const startedAt = Date.now();
  while (!fs.existsSync(filePath)) {
    if (Date.now() - startedAt > timeoutMs) {
      throw new Error(`Timed out waiting for file: ${filePath}`);
    }
    // eslint-disable-next-line no-await-in-loop
    await sleep(150);
  }
  return fs.statSync(filePath);
}

function quoteWindowsCmdArg(value) {
  let quoted = "\"";
  let backslashes = 0;
  for (const char of String(value).replace(/%/g, "%%")) {
    if (char === "\\") {
      backslashes += 1;
      continue;
    }
    if (char === "\"") {
      quoted += "\\".repeat(backslashes * 2);
      quoted += "\"\"";
    } else {
      quoted += "\\".repeat(backslashes);
      quoted += char;
    }
    backslashes = 0;
  }
  quoted += "\\".repeat(backslashes * 2);
  quoted += "\"";
  return quoted;
}

function shouldUseWindowsCmdWrapper(cmd) {
  if (process.platform !== "win32") return false;
  const ext = path.win32.extname(cmd).toLowerCase();
  return ext === "" || ext === ".cmd" || ext === ".bat";
}

function resolveSpawnInvocation(cmd, args, env) {
  if (!shouldUseWindowsCmdWrapper(cmd)) {
    return { command: cmd, args, windowsVerbatimArguments: false };
  }
  return {
    command: env.ComSpec && env.ComSpec.trim() ? env.ComSpec.trim() : "cmd.exe",
    args: ["/d", "/s", "/c", `"${[cmd, ...args].map(quoteWindowsCmdArg).join(" ")}"`],
    windowsVerbatimArguments: true,
  };
}

function spawnProcess(name, cmd, args, extraEnv = {}) {
  const env = { ...process.env, ...extraEnv };
  const invocation = resolveSpawnInvocation(cmd, args, env);
  const child = cp.spawn(invocation.command, invocation.args, {
    cwd: projectRoot,
    env,
    stdio: "inherit",
    windowsVerbatimArguments: invocation.windowsVerbatimArguments,
  });
  child.__adeName = name;
  return child;
}

function terminateChild(child, signal) {
  if (child.killed) return;
  if (process.platform === "win32" && typeof child.pid === "number") {
    const result = cp.spawnSync("taskkill.exe", ["/T", "/F", "/PID", String(child.pid)], {
      stdio: "ignore",
      windowsHide: true,
    });
    if (!result.error && result.status === 0) return;
  }
  try {
    child.kill(signal);
  } catch {
    // ignore
  }
}

async function ensureDevIcon() {
  const generator = path.join(__dirname, "generate-dev-icon.cjs");
  if (!fs.existsSync(generator)) return;
  const result = cp.spawnSync(process.execPath, [generator], {
    cwd: projectRoot,
    stdio: "inherit",
  });
  if (result.status !== 0) {
    process.stderr.write("[ade] dev icon generation failed; falling back to default icon\n");
  }
}

function ensureDevElectronSigned() {
  const signer = path.join(__dirname, "sign-dev-electron.cjs");
  if (!fs.existsSync(signer)) return;
  cp.spawnSync(process.execPath, [signer], { cwd: projectRoot, stdio: "inherit" });
}

async function ensureAdeCliBuild() {
  const builder = path.join(__dirname, "ensure-ade-cli-build.cjs");
  if (!fs.existsSync(builder)) return;
  const result = cp.spawnSync(process.execPath, [builder], {
    cwd: projectRoot,
    stdio: "inherit",
  });
  if (result.error) {
    throw result.error;
  }
  if (result.status !== 0) {
    throw new Error(`ADE CLI build check failed with exit code ${result.status ?? "unknown"}`);
  }
}

async function main() {
  await ensureAdeCliBuild();
  await ensureDevIcon();
  ensureDevElectronSigned();
  const devPort = await choosePort(firstPortToTry(5173), 32);
  const devServerUrl = `http://localhost:${devPort}`;
  const remoteDebugPortRaw =
    process.env.ADE_APP_CONTROL_CDP_PORT
    || process.env.ADE_APP_CONTROL_REMOTE_DEBUGGING_PORT
    || process.env.ADE_ELECTRON_REMOTE_DEBUGGING_PORT
    || "9222";
  // A harness runs beside other dev apps, so with no port named it takes a free
  // one. It is chosen just before Electron starts: the build takes long enough
  // for another app to take a port that was free now.
  const choosesDebugPort = isHarness
    && !process.env.ADE_APP_CONTROL_CDP_PORT
    && !process.env.ADE_APP_CONTROL_REMOTE_DEBUGGING_PORT
    && !process.env.ADE_ELECTRON_REMOTE_DEBUGGING_PORT;
  if (!/^\d+$/.test(String(remoteDebugPortRaw).trim())) {
    throw new Error(`Invalid Electron remote debugging port: ${remoteDebugPortRaw}`);
  }
  let remoteDebugPort = Number.parseInt(remoteDebugPortRaw, 10);
  if (!Number.isFinite(remoteDebugPort) || remoteDebugPort <= 0 || remoteDebugPort > 65535) {
    throw new Error(`Invalid Electron remote debugging port: ${remoteDebugPortRaw}`);
  }
  if (!choosesDebugPort && !(await isPortFree(remoteDebugPort))) {
    throw new Error(`Electron remote debugging port ${remoteDebugPort} is already in use.`);
  }
  const announceDebugPort = () => {
    process.stdout.write(`[ade] electron CDP endpoint: http://127.0.0.1:${remoteDebugPort}/json/version\n`);
  };
  if (process.env.ADE_APP_CONTROL_CDP_PORT) {
    process.stdout.write(`[ade] honoring ADE App Control CDP port ${remoteDebugPort}\n`);
  }
  process.stdout.write(`[ade] dev launcher using ${devServerUrl}\n`);
  if (!choosesDebugPort) announceDebugPort();

  const children = new Set();
  let shuttingDown = false;
  let electron = null;
  let electronRestartPending = false;
  fs.rmSync(mainReadyMarker, { force: true });

  const teardown = (signal = "SIGTERM") => {
    if (shuttingDown) return;
    shuttingDown = true;
    fs.unwatchFile(mainReadyMarker);
    fs.rmSync(mainReadyMarker, { force: true });
    for (const child of children) {
      terminateChild(child, signal);
    }
  };

  process.on("SIGINT", () => teardown("SIGINT"));
  process.on("SIGTERM", () => teardown("SIGTERM"));
  process.on("exit", () => teardown("SIGTERM"));

  const viteArgs = [viteCliPath, "--port", String(devPort), "--strictPort"];
  if (forceViteOptimize) viteArgs.push("--force");
  const vite = spawnProcess("renderer", process.execPath, viteArgs);
  const main = spawnProcess(
    "main",
    process.execPath,
    watchMain ? [tsupCliPath, "--watch"] : [tsupCliPath],
    { ADE_DEV_MAIN_READY_MARKER: mainReadyMarker },
  );
  children.add(vite);
  children.add(main);
  if (!watchMain) process.stdout.write("[ade] main process is built once; run this again to pick up changes\n");

  const onUnexpectedExit = (child) => (code, signal) => {
    // One Ctrl+C reaches every process here, and a child can be gone before this one is told.
    setTimeout(() => {
      if (shuttingDown) return;
      process.stderr.write(
        `[ade] ${child.__adeName ?? "process"} exited unexpectedly (code=${code ?? "null"}, signal=${signal ?? "null"})\n`
      );
      teardown("SIGTERM");
      process.exit(code ?? 1);
    }, SIGNAL_LAG_MS);
  };

  vite.on("exit", onUnexpectedExit(vite));
  main.on("exit", (code, signal) => {
    // Built once: a clean end is the build being done, not a crash.
    if (!watchMain && code === 0) children.delete(main);
    else onUnexpectedExit(main)(code, signal);
  });

  const [, initialReadyMarkerStat] = await Promise.all([
    waitForPort(devPort, 30_000),
    waitForFile(mainReadyMarker, 30_000),
  ]);
  if (!fs.existsSync(distMainFile)) {
    throw new Error(`Main build completed without producing ${distMainFile}`);
  }

  const electronEnv = {
    VITE_DEV_SERVER_URL: devServerUrl,
  };
  // App Control's render flags (an occluded or background window must keep
  // painting). The CDP port and address are handled above; anything else in
  // the App Control flag list rides on the Electron argv verbatim.
  const extraDebugFlags = String(process.env.ADE_APP_CONTROL_DEBUG_FLAGS || "")
    .split(/\s+/)
    .map((flag) => flag.trim())
    .filter((flag) => flag
      && !flag.startsWith("--remote-debugging-port")
      && !flag.startsWith("--remote-debugging-address"));
  const launchElectron = () => {
    const electronArgs = [`--remote-debugging-port=${remoteDebugPort}`, ...extraDebugFlags];
    if (process.env.ADE_DISABLE_HARDWARE_ACCEL === "1") {
      electronArgs.push("--disable-gpu");
    }
    // Dev-only: a synthetic microphone and camera, and no OS permission prompt.
    // An Electron launched from an agent or CI shell has no TCC identity on
    // macOS, so a real microphone is never granted there; this is how the voice
    // call path is exercised from such a shell.
    if (process.env.ADE_DEV_FAKE_MEDIA === "1") {
      electronArgs.push("--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream");
    }
    // Electron treats the first non-switch argument as the app path. Use the
    // absolute app root so macOS launches do not fall back to default_app.asar.
    electronArgs.push(projectRoot);
    if (process.platform === "darwin") {
      electronArgs.push("-ApplePersistenceIgnoreState", "YES");
    }
    const child = spawnProcess("electron", electronCommand, electronArgs, electronEnv);
    electron = child;
    children.add(child);
    child.on("exit", (code, signal) => {
      children.delete(child);
      if (shuttingDown) return;
      if (electron !== child) return;
      electron = null;
      if (electronRestartPending) {
        electronRestartPending = false;
        process.stdout.write("[ade] electron restarted after successful main build\n");
        launchElectron();
        return;
      }
      process.stdout.write(
        `[ade] electron exited (code=${code ?? "null"}, signal=${signal ?? "null"}); stopping dev launcher.\n`
      );
      teardown("SIGTERM");
      process.exit(code ?? 0);
    });
  };

  const requestElectronRestart = (reason) => {
    if (shuttingDown || !electron) return;
    if (electronRestartPending) return;
    electronRestartPending = true;
    process.stdout.write(`[ade] restarting electron (${reason})\n`);
    terminateChild(electron, "SIGTERM");
  };

  if (watchMain) {
    let lastReadyMarkerMtimeMs = initialReadyMarkerStat.mtimeMs;
    fs.watchFile(mainReadyMarker, { interval: 250 }, (curr) => {
      if (shuttingDown) return;
      if (!curr || curr.nlink === 0) return;
      if (curr.mtimeMs <= lastReadyMarkerMtimeMs) return;
      lastReadyMarkerMtimeMs = curr.mtimeMs;
      requestElectronRestart("main build completed");
    });
  }

  if (choosesDebugPort) {
    // Kept for every restart after a rebuild, so whoever drives the app can connect again.
    remoteDebugPort = await choosePort(firstPortToTry(9222), 64);
    announceDebugPort();
  }
  if (shuttingDown) return;
  launchElectron();
}

main().catch((error) => {
  process.stderr.write(`[ade] dev launcher failed: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(1);
});
