// Lightweight packaged CLI fast-path bundle (~25 KB vs ~19 MB `cli-impl.cjs`).
// Loaded by `brainStubEntry.ts` for version and read-only `apple`/`expo plan`
// invocations so Electron-as-node never parses or deserializes `cli-impl.cjs`.
import "./lib/nodeWarnings";
import "../../desktop/src/shared/envAliasesInit";
import { pendingCliDelegation } from "./lib/cliDelegationEntry";
import "./lib/packagedRuntimeFlag";
import { isCliMainArgv } from "./lib/cliDelegation";
import { BUNDLED_VERSION } from "./lib/cliRequest";
import { runCliFastPath, type CliFastPathResult } from "./cliFastPath";

export const BUNDLED_CLI_VERSION = BUNDLED_VERSION;

const FAST_PATH_ATTEMPTED_KEY = Symbol.for("daex.cliFastPathAttempted");

function applyFastPathResult(result: CliFastPathResult): boolean {
  if (!result.handled) return false;
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  if (typeof result.exitCode === "number") process.exitCode = result.exitCode;
  return true;
}

/**
 * Runs the lightweight CLI fast path. Returns `true` when the invocation has
 * been completely answered (or delegated to `ADE_CLI_PATH`), or `false` when
 * the caller should load the full `cli-impl.cjs` bundle.
 */
export function runPackagedFastPath(argv: string[]): boolean | Promise<boolean> {
  (globalThis as Record<symbol, boolean | undefined>)[FAST_PATH_ATTEMPTED_KEY] = true;
  if (!isCliMainArgv(process.argv[1])) return false;
  if (pendingCliDelegation) {
    // If delegation started, it exits the process; it only resolves `false` on spawn failure.
    return pendingCliDelegation.then(() => false);
  }
  try {
    const result = runCliFastPath(argv);
    if (result && typeof (result as Promise<CliFastPathResult>).then === "function") {
      return (result as Promise<CliFastPathResult>).then(applyFastPathResult, () => false);
    }
    return applyFastPathResult(result as CliFastPathResult);
  } catch {
    return false;
  }
}
