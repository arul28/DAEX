import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { Logger } from "../logging/logger";
import { expoChildEnv, resolveExpoCliScript } from "./expoMetroService";
import { EXPO_DYNAMIC_CONFIG_FILES } from "./expoProjectDetect";
import { resolveExpoNodeRuntime } from "./expoNodeRuntime";

/**
 * An Expo app's native code as one hash: the same hash means that a finished
 * build has the right native code, and only its JavaScript can differ. A cloud
 * iPhone's Debug build is then used again, and a Release build is packed again
 * with new JavaScript (`build.lookup`).
 *
 * Expo's own `@expo/fingerprint` in the project reads the config, the plugins,
 * the native folders and the autolinked packages. The files that go up with
 * the project and decide what the build runner installs are added: the
 * lockfiles, patches, `package.json` and the app's config. Null means "not known": only
 * the exact same source is then used again.
 */

const READ_TIMEOUT_MS = 60_000;
const MAX_PARENT_LOOKUPS = 12;
const HASH = /^[0-9a-f]{32,128}$/;
/** They may point a package at other native code. */
const AUTOLINKING_CONFIG_FILES = ["react-native.config.js", "react-native.config.cjs", "react-native.config.mjs", "react-native.config.ts"];

/** The project's own `@expo/fingerprint`: beside its `expo` (pnpm keeps it there), else from the app's folder up. */
async function fingerprintPackage(appDir: string): Promise<string | null> {
  const expo = resolveExpoCliScript(appDir);
  if (!expo) return null;
  const from = [await fs.promises.realpath(path.dirname(expo)).catch(() => path.dirname(expo)), appDir];
  for (const start of from) {
    let dir = path.resolve(start);
    for (let depth = 0; depth <= MAX_PARENT_LOOKUPS; depth += 1) {
      const found = path.join(dir, "node_modules", "@expo", "fingerprint");
      if (fs.existsSync(path.join(found, "package.json"))) return found;
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  return null;
}

/**
 * Its own command drops `--source-skips 0`, and its default preset names a
 * native package by its version alone: a patched or local package would keep
 * the hash of older native code. So its function is called, with nothing
 * skipped and native code read file by file. Versions without these options
 * read the files anyway.
 */
const READ_HASH = [
  "const [pkg, app] = process.argv.slice(1);",
  "require(pkg).createFingerprintAsync(app, { platforms: ['ios'], silent: true, sourceSkips: 0, nativeModuleSourceType: 'files', configPluginSourceType: 'files' })",
  ".then(({ hash }) => { process.stdout.write('\\n' + JSON.stringify({ hash }) + '\\n', () => process.exit(0)); }, () => process.exit(1));",
].join("");

/** The last line of `text` that is a fingerprint, as its hash. */
function hashOf(text: string): string | null {
  try {
    const parsed = JSON.parse(text.trim().split("\n").at(-1) ?? "") as { hash?: unknown };
    return typeof parsed.hash === "string" && HASH.test(parsed.hash) ? parsed.hash : null;
  } catch {
    return null;
  }
}

async function readHash(fingerprint: string, appDir: string, signal?: AbortSignal): Promise<string | null> {
  const node = await resolveExpoNodeRuntime();
  const hash = await new Promise<string | null>((resolve) => {
    execFile(node.nodePath, ["-e", READ_HASH, fingerprint, appDir], {
      cwd: appDir, env: expoChildEnv(node), encoding: "utf8", timeout: READ_TIMEOUT_MS, killSignal: "SIGKILL", maxBuffer: 64 * 1024 * 1024, windowsHide: true, ...(signal ? { signal } : {}),
    }, (error, stdout) => resolve(error ? null : hashOf(stdout)));
  });
  signal?.throwIfAborted();
  return hash;
}

/** Patches that the package manager puts on installed packages: the runner installs with them, whatever is installed here. */
async function patchFiles(dirs: readonly string[]): Promise<string[]> {
  const found: string[] = [];
  for (const folder of new Set(dirs.flatMap((dir) => [path.join(dir, "patches"), path.join(dir, ".yarn", "patches")]))) {
    const entries = await fs.promises.readdir(folder, { withFileTypes: true, recursive: true }).catch(() => []);
    for (const entry of entries) if (entry.isFile()) found.push(path.join(entry.parentPath, entry.name));
  }
  return found.sort();
}

/** `kind`: a Debug and a Release build never share a hash. `lockfiles`: paths from `root`, as they go up. */
export async function expoNativeFingerprint(input: {
  root: string; appDir: string; kind: "debug" | "release"; lockfiles: readonly string[]; logger?: Pick<Logger, "warn">; signal?: AbortSignal;
}): Promise<string | null> {
  try {
    const fingerprint = await fingerprintPackage(input.appDir);
    const native = fingerprint ? await readHash(fingerprint, input.appDir, input.signal) : null;
    if (!native) return null;
    const hash = createHash("sha256").update(`${input.kind}\0${native}\0`);
    const lockfiles = input.lockfiles.map((file) => path.resolve(input.root, file)).sort();
    const files = [
      ...lockfiles,
      ...["package.json", "app.json", ...EXPO_DYNAMIC_CONFIG_FILES, ...AUTOLINKING_CONFIG_FILES].map((file) => path.join(input.appDir, file)),
      ...await patchFiles([...lockfiles.map((file) => path.dirname(file)), input.appDir]),
    ];
    for (const file of files) {
      const data = await fs.promises.readFile(file).catch(() => null);
      if (data) hash.update(`${path.relative(input.root, file).split(path.sep).join("/")}\0${data.length}\0`).update(data);
    }
    return hash.digest("hex");
  } catch (error) {
    if (input.signal?.aborted) throw error;
    input.logger?.warn("expo.native_fingerprint_failed", { error: error instanceof Error ? error.message : String(error) });
    return null;
  }
}
