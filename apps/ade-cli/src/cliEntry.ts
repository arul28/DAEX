#!/usr/bin/env node
// Keep the same prelude as cli.ts, including delegation before any RPC.
import "./lib/nodeWarnings";
import "../../desktop/src/shared/envAliasesInit";
import "../../desktop/src/main/services/git/inheritedGitEnvInit";
import { pendingCliDelegation } from "./lib/cliDelegationEntry";
import "./lib/packagedRuntimeFlag";
import { isCliMainArgv } from "./lib/cliDelegation";
import { isFastPathCandidateArgv, runCliFastPath, type CliFastPathResult } from "./cliFastPath";

const FAST_PATH_ATTEMPTED_KEY = Symbol.for("daex.cliFastPathAttempted");
const EPIPE_GUARD_KEY = Symbol.for("daex.cliStdoutEpipeGuard");

function installStdoutEpipeGuard(): void {
  const g = globalThis as Record<symbol, boolean | undefined>;
  if (g[EPIPE_GUARD_KEY]) return;
  g[EPIPE_GUARD_KEY] = true;
  process.stdout.on("error", (error: NodeJS.ErrnoException) => {
    if (error.code === "EPIPE" || error.code === "ECONNRESET" || error.code === "ENOTCONN" || error.code === "EOF" || error.code === "ERR_STREAM_DESTROYED") {
      process.exit(0);
    }
    throw error;
  });
}

if (isCliMainArgv(process.argv[1])) {
  installStdoutEpipeGuard();
}

// Keep the full implementation in the same ship artifact, lazily evaluated.
function loadCli() {
  module.exports = require("./cli");
}

function finishFastPath(result: CliFastPathResult) {
  if (!result.handled) {
    loadCli();
    return;
  }
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  if (typeof result.exitCode === "number") process.exitCode = result.exitCode;
}

const argv = process.argv.slice(2);
const alreadyAttempted = Boolean((globalThis as Record<symbol, boolean | undefined>)[FAST_PATH_ATTEMPTED_KEY]);

if (!alreadyAttempted && isCliMainArgv(process.argv[1]) && !pendingCliDelegation && isFastPathCandidateArgv(argv)) {
  try {
    const result = runCliFastPath(argv);
    if (result && typeof (result as Promise<CliFastPathResult>).then === "function") {
      void (result as Promise<CliFastPathResult>).then(finishFastPath, loadCli);
    } else {
      finishFastPath(result as CliFastPathResult);
    }
  } catch {
    loadCli();
  }
} else {
  loadCli();
}
