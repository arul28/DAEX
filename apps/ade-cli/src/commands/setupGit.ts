/**
 * `daex setup`'s git step: installs git when the machine has none. A project
 * is a git clone, and a fresh Windows or server image often ships without it.
 *
 * Windows installs Git for Windows with winget; Linux uses the package manager
 * table the lane screen's setup uses (`installLinuxPackages`); macOS's git
 * comes with Apple's Command Line Tools, which only a person can accept.
 */
import { spawnSync, type SpawnSyncReturns } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { resolveExecutableFromKnownLocations } from "../../../desktop/src/main/services/ai/cliExecutableResolver";
import { installLinuxPackages } from "../../../desktop/src/main/services/linuxDesktop/linuxDesktopSetup";
import { BRAND } from "../../../desktop/src/shared/brand";
import { primeSudo } from "./setupSudo";
import type { SetupStepResult } from "./setup";
import type { SetupProgress } from "./setupRender";

/** winget can sit on a slow download; past this the step says so and moves on. */
const WINGET_TIMEOUT_MS = 10 * 60_000;

/**
 * `--source winget`: a fresh Windows also lists the Store source, whose
 * agreement prompt stops a silent install. Git for Windows installs per
 * machine; winget asks for elevation itself.
 */
const WINGET_GIT_ARGS = ["install", "--id", "Git.Git", "-e", "--source", "winget", "--silent", "--accept-package-agreements", "--accept-source-agreements"];

function probe(command: string, args: string[]): SpawnSyncReturns<Buffer> {
  return spawnSync(command, args, { stdio: "ignore", windowsHide: true });
}

function errorCode(result: SpawnSyncReturns<Buffer>): string | null {
  return (result.error as NodeJS.ErrnoException | undefined)?.code ?? null;
}

/**
 * The git probe's verdict: present, absent (ENOENT: install it), or present
 * but not runnable (EACCES, EPERM, a crash), which an install would not fix.
 */
function probeGit(command = "git"): { present: true } | { present: false; problem: string | null } {
  const result = probe(command, ["--version"]);
  if (result.status === 0) return { present: true };
  const code = errorCode(result);
  if (code === "ENOENT") return { present: false, problem: null };
  return { present: false, problem: code ? `git is on this machine but cannot run (${code})` : `git --version exited ${result.status ?? result.signal ?? "abnormally"}` };
}

/** The first `git` on PATH that is not Apple's `/usr/bin/git` shim, or null. */
function nonAppleGitOnPath(): string | null {
  for (const dir of (process.env.PATH ?? "").split(path.delimiter)) {
    if (!dir || path.resolve(dir) === "/usr/bin") continue;
    const candidate = path.join(dir, "git");
    try {
      fs.accessSync(candidate, fs.constants.X_OK);
      return candidate;
    } catch {
      // Not here.
    }
  }
  return null;
}

/**
 * macOS: `/usr/bin/git` is a shim that opens Apple's "install the Command Line
 * Tools" dialog when they are missing, so it is never probed blind;
 * `xcode-select -p` says whether they are there. A git installed elsewhere
 * (Homebrew) is probed directly.
 */
function ensureGitMac(interactive: boolean): SetupStepResult {
  if (probe("xcode-select", ["-p"]).status === 0) return { ok: true, detail: "installed" };
  const other = nonAppleGitOnPath();
  if (other) {
    const found = probeGit(other);
    if (found.present) return { ok: true, detail: "installed" };
    if (found.problem) return { ok: false, detail: found.problem, nextAction: "xcode-select --install" };
  }
  // A person at this terminal gets macOS's own dialog now.
  if (interactive) probe("xcode-select", ["--install"]);
  return {
    ok: false,
    detail: interactive ? "accept Apple's Command Line Tools in the dialog macOS opened" : "needs Apple's Command Line Tools",
    nextAction: "xcode-select --install",
  };
}

function installGitWindows(): SetupStepResult {
  const manualAction = "Install Git for Windows: https://git-scm.com/download/win";
  if (errorCode(probe("winget", ["--version"])) === "ENOENT") {
    return { ok: false, detail: "not installed (no winget here)", nextAction: manualAction };
  }
  const result = spawnSync("winget", WINGET_GIT_ARGS, { stdio: "ignore", windowsHide: true, timeout: WINGET_TIMEOUT_MS });
  if (result.status === 0) return { ok: true, detail: "installed (open a new terminal to use it)" };
  const timedOut = errorCode(result) === "ETIMEDOUT";
  return {
    ok: false,
    detail: timedOut ? "winget did not finish in 10 minutes" : `winget did not finish (exit ${result.status ?? "none"})`,
    nextAction: `winget ${WINGET_GIT_ARGS.join(" ")}`,
  };
}

async function installGitLinux(interactive: boolean, line: (text: string) => void): Promise<SetupStepResult> {
  primeSudo(interactive, line, `  ${BRAND.NAME} installs git with sudo, once:`);
  const result = await installLinuxPackages(["git"]);
  if (result.ok) return { ok: true, detail: "installed" };
  return {
    ok: false,
    detail: result.needsUser ? "needs sudo to install" : "install did not finish",
    nextAction: result.command ?? "Install git with your distribution's package manager",
  };
}

export async function ensureGit(args: {
  interactive: boolean;
  onProgress: (progress: SetupProgress) => void;
  line: (text: string) => void;
}): Promise<SetupStepResult> {
  if (process.platform === "darwin") return ensureGitMac(args.interactive);
  const found = probeGit();
  if (found.present) return { ok: true, detail: "installed" };
  // Windows: Git installed after this terminal opened is not on its PATH yet.
  if (process.platform === "win32" && !found.problem) {
    const known = resolveExecutableFromKnownLocations("git");
    if (known && probeGit(known.path).present) return { ok: true, detail: "installed (open a new terminal to use it)" };
  }
  // Present but not runnable: an install would not fix it, so say why.
  if (found.problem) {
    const where = process.platform === "win32" ? "where git" : "command -v git";
    return { ok: false, detail: found.problem, nextAction: `Check the git that \`${where}\` finds: fix its permissions or reinstall git` };
  }
  args.onProgress({ fraction: null, item: "git" });
  return process.platform === "win32" ? installGitWindows() : await installGitLinux(args.interactive, args.line);
}
