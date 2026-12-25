// Electron entrypoint for `electron .`
// We point Electron at the compiled main process output.

// Boot marks for `startup.main_boot` (main.ts): when this file starts (the time
// before it is Electron's own start) and when the main bundle starts to load.
globalThis.__adeBootMarks = { entryMs: Math.round(process.uptime() * 1000) };

const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");

// The main bundle is ~17 MB, and Node compiles all of it on every launch before
// the first window can open. Node's compile cache keeps the compiled code from
// the last launch on disk, so a warm launch skips most of that. Entries are
// checked against the file's content, so an update recompiles rather than
// reusing stale code. The directory is outside app.asar. NODE_DISABLE_COMPILE_CACHE
// turns it off, and a directory that cannot be used only costs the speed-up.
// A dev harness launch must leave the user's own cache alone, and the boot shim,
// which checks its folders, has not run yet: without a folder named for it, it
// has no cache.
function enableMainCompileCache() {
  if (typeof Module.enableCompileCache !== "function") return;
  const isDevHarness = process.env.ADE_DEV_HARNESS === "1" || process.env.DAEX_DEV_HARNESS === "1";
  if (isDevHarness && !compileCacheOverride()) return;
  try {
    Module.enableCompileCache(compileCacheDir());
  } catch {
    // Starting without the cache is correct, just slower.
  }
}

// `DAEX_*` wins, as everywhere; the names are folded together only once the main bundle loads.
function compileCacheOverride() {
  return process.env.DAEX_COMPILE_CACHE_DIR?.trim() || process.env.ADE_COMPILE_CACHE_DIR?.trim() || null;
}

// This runs before Electron's app is ready, so the per-user cache root is computed here
// rather than taken from app.getPath(). Twin: `daexCacheFolder` in src/main/harnessIsolation.ts.
function compileCacheDir() {
  const override = compileCacheOverride();
  if (override) return override;
  if (process.platform === "win32") {
    return path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), "AppData", "Local"), "ADE", "compile-cache");
  }
  if (process.platform === "darwin") {
    return path.join(os.homedir(), "Library", "Caches", "ADE", "compile-cache");
  }
  return path.join(process.env.XDG_CACHE_HOME || path.join(os.homedir(), ".cache"), "ade", "compile-cache");
}

enableMainCompileCache();
globalThis.__adeBootMarks.mainRequireMs = Math.round(process.uptime() * 1000);

// Boot through the immutable signed-layer boot shim inside app.asar.
// When no layer signing keys are configured (or no valid layer is active),
// `bootDesktop` loads `dist/main/main.cjs` directly.
const { bootDesktop } = require(path.join(__dirname, "dist", "main", "bootShim.cjs"));
bootDesktop({
  appDir: __dirname,
  builtinMainPath: path.join(__dirname, "dist", "main", "main.cjs"),
});

