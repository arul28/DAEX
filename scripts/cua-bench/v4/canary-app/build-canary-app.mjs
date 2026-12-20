#!/usr/bin/env node
// Compiles CanaryChat.swift into a standalone native macOS .app bundle
// (`CanaryChat.app`, bundle ID `com.daex.chaos.canarychat`) in < 2s using /usr/bin/swiftc,
// and also supports launching an Electron-backed CanaryChat when Electron is installed on the host.
//
// Usage:
//   node scripts/cua-bench/v4/canary-app/build-canary-app.mjs [--out /Volumes/Dev/scratch/cua-bench/v4/CanaryChat.app] [--typecheck-only]

import { execFileSync, spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const CANARY_SWIFT_SRC = path.join(HERE, "CanaryChat.swift");
export const CANARY_ELECTRON_MAIN = path.join(HERE, "canary-electron-main.mjs");
export const DEFAULT_CANARY_APP_OUT = "/Volumes/Dev/scratch/cua-bench/v4/CanaryChat.app";
export const CANARY_BUNDLE_ID = "com.daex.chaos.canarychat";
export const DEFAULT_CANARY_PORT = 18599;

function buildInfoPlist() {
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>CFBundleDevelopmentRegion</key>
  <string>en</string>
  <key>CFBundleExecutable</key>
  <string>CanaryChat</string>
  <key>CFBundleIdentifier</key>
  <string>${CANARY_BUNDLE_ID}</string>
  <key>CFBundleInfoDictionaryVersion</key>
  <string>6.0</string>
  <key>CFBundleName</key>
  <string>CanaryChat</string>
  <key>CFBundleDisplayName</key>
  <string>CanaryChat</string>
  <key>CFBundlePackageType</key>
  <string>APPL</string>
  <key>CFBundleShortVersionString</key>
  <string>4.0.0</string>
  <key>CFBundleVersion</key>
  <string>400</string>
  <key>LSMinimumSystemVersion</key>
  <string>13.0</string>
  <key>LSUIElement</key>
  <false/>
  <key>NSHighResolutionCapable</key>
  <true/>
  <key>NSPrincipalClass</key>
  <string>NSApplication</string>
</dict>
</plist>
`;
}

export function sha256File(filePath) {
  const hash = crypto.createHash("sha256");
  hash.update(fs.readFileSync(filePath));
  return hash.digest("hex");
}

/**
 * Compiles CanaryChat.swift into `<outAppPath>/Contents/MacOS/CanaryChat` with a complete Info.plist.
 * Skips recompilation if the source SHA-256 matches the cached build stamp (unless `force: true`).
 */
export function buildCanaryApp({
  outAppPath = DEFAULT_CANARY_APP_OUT,
  force = false,
  typecheckOnly = false,
} = {}) {
  if (process.platform !== "darwin") {
    throw new Error("CanaryChat.app native build requires macOS (darwin)");
  }
  if (!fs.existsSync(CANARY_SWIFT_SRC)) {
    throw new Error(`Missing CanaryChat.swift at ${CANARY_SWIFT_SRC}`);
  }

  const t0 = Date.now();
  if (typecheckOnly) {
    execFileSync("/usr/bin/swiftc", ["-typecheck", "-framework", "AppKit", CANARY_SWIFT_SRC], {
      stdio: "pipe",
    });
    return {
      ok: true,
      mode: "typecheck",
      elapsedMs: Date.now() - t0,
      sourcePath: CANARY_SWIFT_SRC,
    };
  }

  const srcSha = sha256File(CANARY_SWIFT_SRC);
  const contentsDir = path.join(outAppPath, "Contents");
  const macosDir = path.join(contentsDir, "MacOS");
  const binPath = path.join(macosDir, "CanaryChat");
  const plistPath = path.join(contentsDir, "Info.plist");
  const stampPath = path.join(contentsDir, ".source-sha256");

  if (!force && fs.existsSync(binPath) && fs.existsSync(stampPath)) {
    const prevSha = fs.readFileSync(stampPath, "utf8").trim();
    if (prevSha === srcSha) {
      return {
        ok: true,
        cached: true,
        elapsedMs: Date.now() - t0,
        appPath: outAppPath,
        binaryPath: binPath,
        bundleId: CANARY_BUNDLE_ID,
        sourceSha256: srcSha,
        binarySha256: sha256File(binPath),
      };
    }
  }

  fs.mkdirSync(macosDir, { recursive: true });
  fs.writeFileSync(plistPath, buildInfoPlist(), "utf8");

  execFileSync(
    "/usr/bin/swiftc",
    [
      "-O",
      "-framework",
      "AppKit",
      "-framework",
      "Foundation",
      "-o",
      binPath,
      CANARY_SWIFT_SRC,
    ],
    { stdio: "pipe" },
  );
  fs.chmodSync(binPath, 0o755);
  fs.writeFileSync(stampPath, `${srcSha}\n`, "utf8");

  return {
    ok: true,
    cached: false,
    elapsedMs: Date.now() - t0,
    appPath: outAppPath,
    binaryPath: binPath,
    bundleId: CANARY_BUNDLE_ID,
    sourceSha256: srcSha,
    binarySha256: sha256File(binPath),
  };
}

/**
 * Detects an Electron binary on the host (repo node_modules or global) if available.
 */
export function findElectronBinary(repoRoot = path.resolve(HERE, "../../../..")) {
  const candidates = [
    path.join(repoRoot, "apps/desktop/node_modules/electron/dist/Electron.app/Contents/MacOS/Electron"),
    path.join(repoRoot, "node_modules/electron/dist/Electron.app/Contents/MacOS/Electron"),
    "/Applications/Electron.app/Contents/MacOS/Electron",
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return null;
}

/**
 * Launches CanaryChat either as the native AppKit `.app` (default) or as an Electron
 * process (`runtime: "electron"`) when Electron is available, and waits for `/health`.
 */
export async function launchCanaryChat({
  runtime = "native",
  outAppPath = DEFAULT_CANARY_APP_OUT,
  port = DEFAULT_CANARY_PORT,
  title = "CanaryChat — #general-canary",
  waitHealthTimeoutMs = 8_000,
} = {}) {
  let child;
  let actualRuntime = runtime;
  if (runtime === "electron") {
    const electronBin = findElectronBinary();
    if (!electronBin) {
      actualRuntime = "native";
    } else {
      child = spawn(electronBin, [CANARY_ELECTRON_MAIN, "--port", String(port), "--title", title], {
        stdio: ["ignore", "pipe", "pipe"],
        env: { ...process.env, CANARY_CHAT_PORT: String(port) },
      });
    }
  }

  if (!child) {
    const built = buildCanaryApp({ outAppPath });
    child = spawn(built.binaryPath, ["--port", String(port), "--title", title], {
      stdio: ["ignore", "pipe", "pipe"],
      env: { ...process.env, CANARY_CHAT_PORT: String(port) },
    });
  }

  const baseUrl = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + waitHealthTimeoutMs;
  let lastHealth = null;
  while (Date.now() < deadline) {
    try {
      const res = await fetch(`${baseUrl}/health`, { signal: AbortSignal.timeout(800) });
      if (res.ok) {
        lastHealth = await res.json();
        if (lastHealth?.ok) break;
      }
    } catch {
      // retry until healthy
    }
    await new Promise((r) => setTimeout(r, 120));
  }
  if (!lastHealth?.ok) {
    try { child.kill("SIGTERM"); } catch {}
    throw new Error(`CanaryChat (${actualRuntime}) failed to become healthy on ${baseUrl} within ${waitHealthTimeoutMs}ms`);
  }

  return {
    runtime: actualRuntime,
    port,
    baseUrl,
    pid: lastHealth.pid || child.pid,
    health: lastHealth,
    stop() {
      try { child.kill("SIGTERM"); } catch {}
      setTimeout(() => {
        if (child.exitCode == null && child.signalCode == null) {
          try { child.kill("SIGKILL"); } catch {}
        }
      }, 800).unref();
    },
  };
}

// CLI entrypoint
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  let outAppPath = DEFAULT_CANARY_APP_OUT;
  let force = false;
  let typecheckOnly = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--out" && args[i + 1]) outAppPath = args[++i];
    else if (args[i] === "--force") force = true;
    else if (args[i] === "--typecheck-only") typecheckOnly = true;
  }
  const result = buildCanaryApp({ outAppPath, force, typecheckOnly });
  console.log(JSON.stringify(result, null, 2));
}
