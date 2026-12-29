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
 * lockfiles, `package.json` and the app's config. Null means "not known": only
 * the exact same source is then used again.
 */

const CLI_TIMEOUT_MS = 60_000;
const MAX_PARENT_LOOKUPS = 12;
const HASH = /^[0-9a-f]{32,128}$/;

/** The project's own `@expo/fingerprint` CLI: beside its `expo` (pnpm keeps it there), else from the app's folder up. */
async function fingerprintCli(appDir: string): Promise<string | null> {
  const expo = resolveExpoCliScript(appDir);
  if (!expo) return null;
  const from = [await fs.promises.realpath(path.dirname(expo)).catch(() => path.dirname(expo)), appDir];
  for (const start of from) {
    let dir = path.resolve(start);
    for (let depth = 0; depth <= MAX_PARENT_LOOKUPS; depth += 1) {
      const script = path.join(dir, "node_modules", "@expo", "fingerprint", "bin", "cli.js");
      if (fs.existsSync(script)) return script;
      const parent = path.dirname(dir);
      if (parent === dir) break;
      dir = parent;
    }
  }
  return null;
}

/** The last line of `text` that is a fingerprint, as its hash. */
function hashOf(text: string): string | null {
  try {
    const parsed = JSON.parse(text.trim().split("\n").at(-1) ?? "") as { hash?: unknown };
    return typeof parsed.hash === "string" && HASH.test(parsed.hash) ? parsed.hash : null;
  } catch {
    return null;
  }
}

/** The CLI's hash. Its preset skips parts of the config that a new binary needs, so all of them are read where it knows the flag. */
async function readHash(script: string, appDir: string, signal?: AbortSignal): Promise<string | null> {
  const node = await resolveExpoNodeRuntime();
  const run = (args: string[]): Promise<string | null> => new Promise((resolve) => {
    execFile(node.nodePath, [script, "fingerprint:generate", "--platform", "ios", ...args], {
      cwd: appDir, env: expoChildEnv(node), encoding: "utf8", timeout: CLI_TIMEOUT_MS, killSignal: "SIGKILL", maxBuffer: 64 * 1024 * 1024, windowsHide: true, ...(signal ? { signal } : {}),
    }, (error, stdout) => resolve(error ? null : hashOf(stdout)));
  });
  const hash = await run(["--source-skips", "0"]);
  signal?.throwIfAborted();
  return hash ?? run([]);
}

/** `kind`: a Debug and a Release build never share a hash. `lockfiles`: paths from `root`, as they go up. */
export async function expoNativeFingerprint(input: {
  root: string; appDir: string; kind: "debug" | "release"; lockfiles: readonly string[]; logger?: Pick<Logger, "warn">; signal?: AbortSignal;
}): Promise<string | null> {
  try {
    const script = await fingerprintCli(input.appDir);
    const native = script ? await readHash(script, input.appDir, input.signal) : null;
    if (!native) return null;
    const hash = createHash("sha256").update(`${input.kind}\0${native}\0`);
    const files = [
      ...input.lockfiles.map((file) => path.resolve(input.root, file)).sort(),
      ...["package.json", "app.json", ...EXPO_DYNAMIC_CONFIG_FILES].map((file) => path.join(input.appDir, file)),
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
