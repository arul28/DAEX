/**
 * Where a review's scripts run: two copies of the repository, with and without the pull request.
 * They are clones that share the project's objects, not worktrees: git lists no extra worktree for
 * the person, nothing in them can push, and removing one is removing a folder. The agents never
 * work here. They only read the run's lane, and the engine runs what they wrote.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { runGit, runGitOrThrow } from "../git/git";
import { runGitWithGithubAuthFallbackOrThrow } from "../git/gitTransportAuth";
import { probeLocalhostPort } from "../probeLocalhostPort";
import { terminateProcessTreeAsync } from "../shared/processExecution";
import { removeTreeOffProcess } from "../shared/removeTreeOffProcess";
import { runReapedCommand } from "../shared/runReapedCommand";
import { stripHostRuntimeEnv } from "../shared/hostRuntimeEnv";
import { resolvePathWithinRoot } from "../shared/utils";
import type { VerifyBootRecipe, VerifyReproScript, VerifyRun } from "../../../shared/verify/verifyTypes";
import type { ScriptRun } from "./verifyFindings";

const GIT_MS = 120_000;
const OUTPUT_KEPT = 6_000;

/**
 * What a command that runs code under review gets of this computer's environment: where things are, and
 * how to reach the network. A list of what it may have, since a key or an address of a database can have any name.
 */
const SHARED_ENV = new RegExp(`^(?:${[
  "PATH|HOME|USER|LOGNAME|SHELL|TERM|LANG|LANGUAGE|LC_[A-Z]+|TZ|TMPDIR|TMP|TEMP|XDG_(?:CACHE|CONFIG|DATA|STATE)_HOME|XDG_RUNTIME_DIR|__CF_USER_TEXT_ENCODING",
  "PATHEXT|SYSTEMROOT|SYSTEMDRIVE|WINDIR|COMSPEC|OS|USERPROFILE|USERNAME|USERDOMAIN|COMPUTERNAME|HOMEDRIVE|HOMEPATH|APPDATA|LOCALAPPDATA|PROGRAMDATA|ALLUSERSPROFILE|PUBLIC|DRIVERDATA",
  "(?:COMMON)?PROGRAM(?:FILES(?:\\(X86\\))?|W6432)|PROCESSOR_[A-Z0-9]+|NUMBER_OF_PROCESSORS|PSMODULEPATH",
  "(?:ALL|HTTPS?|NO)_PROXY|NODE_EXTRA_CA_CERTS|(?:NIX_)?SSL_CERT_(?:FILE|DIR)|(?:CURL|REQUESTS)_CA_BUNDLE|DOCKER_(?:HOST|CONTEXT|CERT_PATH|TLS_VERIFY)",
  // Where tools are and keep their downloads.
  "GO(?:PATH|ROOT|BIN|CACHE|MODCACHE)|NODE_PATH|VIRTUAL_ENV|NVM_(?:BIN|INC|SYMLINK)|FNM_MULTISHELL_PATH|NIX_(?:PATH|PROFILES)|PKG_CONFIG_PATH|CHROME_PATH|PLAYWRIGHT_BROWSERS_PATH|DEVELOPER_DIR|CONDA_PREFIX",
  "(?:JAVA|JDK|ANDROID(?:_(?:SDK|NDK|USER|AVD))?|GRADLE(?:_USER)?|MAVEN|M2|CARGO|RUSTUP|DOTNET|DENO|BUN|NVM|FNM|VOLTA|ASDF|ASDF_DATA|MISE|MISE_DATA|PNPM|COREPACK|PYENV|POETRY|RBENV|RVM|GEM|BUNDLE|COMPOSER|FLUTTER|PUB|VCPKG|HOMEBREW)_(?:HOME|ROOT|DIR|PATH|INSTALL|PREFIX|CACHE|CACHE_DIR|CELLAR|REPOSITORY)",
].join("|")})$`, "i");
/** An address with a sign-in in it, such as a proxy's. */
const SIGNED_ADDRESS = /:\/\/[^/\s]*@/;

/**
 * The environment of a command that runs code under review: the names above, with git and gh
 * pointed away from the person's sign-ins. Only what `extra` names is added.
 */
export function verifyCommandEnv(extra: Record<string, string> = {}, host: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const env = stripHostRuntimeEnv(Object.fromEntries(Object.entries(host).filter(([name, value]) => SHARED_ENV.test(name) && !SIGNED_ADDRESS.test(value ?? ""))) as NodeJS.ProcessEnv, host);
  const nowhere = process.platform === "win32" ? "NUL" : "/dev/null";
  return {
    ...env, CI: "1", GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never", GIT_CONFIG_GLOBAL: nowhere, GIT_CONFIG_SYSTEM: nowhere,
    GH_CONFIG_DIR: path.join(path.parse(process.cwd()).root, "daex-verify-no-sign-in"), ...extra,
  };
}

const shellOf = (command: string): { file: string; args: string[]; verbatim: boolean } => process.platform === "win32"
  // As Node's own `shell: true` passes it, so quotes in the command survive.
  ? { file: process.env.ComSpec?.trim() || "cmd.exe", args: ["/d", "/s", "/c", `"${command}"`], verbatim: true }
  : { file: "sh", args: ["-c", command], verbatim: false };

/** Runs one command line to its end or its time limit, and ends everything it started. */
export async function runVerifyCommand(command: string, options: { cwd: string; timeoutMs: number; signal?: AbortSignal; env?: Record<string, string> }): Promise<ScriptRun> {
  const shell = shellOf(command);
  const result = await runReapedCommand(shell.file, shell.args, {
    cwd: options.cwd, env: verifyCommandEnv(options.env), timeoutMs: Math.max(1_000, options.timeoutMs), maxBuffer: 20 * 1024 * 1024,
    ...(shell.verbatim ? { windowsVerbatimArguments: true } : {}), ...(options.signal ? { signal: options.signal } : {}),
  });
  const output = [result.stdout, result.stderr && `[stderr]\n${result.stderr}`, result.error?.message].filter(Boolean).join("\n").trim();
  // The end of the output is where a script says what it saw.
  return { output: output.slice(-OUTPUT_KEPT), stdout: result.stdout, exitCode: result.exitCode, timedOut: result.timedOut };
}

/** The commit `ref` names, or null. */
export async function commitOf(projectRoot: string, ref: string): Promise<string | null> {
  const result = await runGit(["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`], { cwd: projectRoot, timeoutMs: 15_000 });
  return result.exitCode === 0 ? result.stdout.trim() : null;
}

/** `base` is where the pull request began, `target` the newest commit of the branch it goes to. */
export type VerifyCommits = { head: string; base: string; target: string; refs: string[] };

/** Brings the pull request's two commits here, under refs of this run that no branch list shows. */
export async function fetchVerifyCommits(projectRoot: string, run: Pick<VerifyRun, "id" | "prNumber" | "headSha" | "baseRef" | "baseSha">, signal?: AbortSignal): Promise<VerifyCommits> {
  const refs = [`refs/daex/verify/${run.id}/head`, `refs/daex/verify/${run.id}/base`];
  const options = { cwd: projectRoot, timeoutMs: GIT_MS, ...(signal ? { signal } : {}) };
  await runGitWithGithubAuthFallbackOrThrow(["fetch", "--no-tags", "--no-write-fetch-head", "origin", `+refs/pull/${run.prNumber}/head:${refs[0]}`, `+refs/heads/${run.baseRef}:${refs[1]}`], options);
  const head = await commitOf(projectRoot, run.headSha);
  if (!head) throw new Error("The pull request moved on and its reviewed commit is gone.");
  // What the branch started from, so a base branch that moved on adds nothing to the diff.
  const merge = await runGit(["merge-base", head, refs[1]!], { cwd: projectRoot, timeoutMs: 30_000 });
  const base = (merge.exitCode === 0 && merge.stdout.trim()) || await commitOf(projectRoot, run.baseSha);
  if (!base) throw new Error("The pull request shares no history with its target branch.");
  return { head, base, target: await commitOf(projectRoot, refs[1]!) ?? base, refs };
}

/** Takes a review's refs away. Names those git would not delete. */
export async function dropVerifyRefs(projectRoot: string, refs: readonly string[]): Promise<string[]> {
  const kept: string[] = [];
  for (const ref of refs) {
    const gone = await runGit(["update-ref", "-d", ref], { cwd: projectRoot, timeoutMs: 15_000 }).catch(() => null);
    if (gone?.exitCode !== 0) kept.push(ref);
  }
  return kept;
}

/** Whether `target` still holds all that `sha` held, so nothing older can have come into the pull request. */
export async function verifyTargetMovedOn(projectRoot: string, sha: string | null, target: string): Promise<boolean> {
  return sha !== null && (await runGit(["merge-base", "--is-ancestor", sha, target], { cwd: projectRoot, timeoutMs: 30_000 })).exitCode === 0;
}

export async function verifyDiffText(projectRoot: string, from: string, to: string): Promise<string> {
  return runGitOrThrow(["-c", "core.quotePath=false", "diff", "--no-color", "--no-ext-diff", "--no-textconv", "-M", from, to], { cwd: projectRoot, timeoutMs: GIT_MS, maxOutputBytes: 40 * 1024 * 1024 });
}

/* ---- Services of Docker Compose ---- */

export const COMPOSE_FILES = ["compose.yaml", "compose.yml", "docker-compose.yml", "docker-compose.yaml"] as const;

/**
 * Takes away what Docker Compose made under `project`: a database that `up -d` started outlives its
 * command, and holds its port against the next copy. Found by Compose's own label, so nothing of the
 * person's is touched, not even a volume both use. False when something stayed.
 */
async function removeComposeProject(project: string): Promise<boolean> {
  const docker = async (args: readonly string[]) => await runReapedCommand("docker", args, { cwd: process.cwd(), env: verifyCommandEnv(), timeoutMs: 30_000, maxBuffer: 1024 * 1024 });
  let gone = true;
  for (const [list, remove] of [[["ps", "-aq"], ["rm", "-f", "-v"]], [["network", "ls", "-q"], ["network", "rm"]], [["volume", "ls", "-q"], ["volume", "rm", "-f"]], [["image", "ls", "-q"], ["image", "rm", "-f"]]] as const) {
    const found = await docker([...list, "--filter", `label=com.docker.compose.project=${project}`]);
    // No Docker here, or it is not running: then nothing of it runs either.
    if (found.exitCode !== 0) return gone;
    const ids = [...new Set(found.stdout.split(/\s+/).filter(Boolean))];
    if (ids.length && (await docker([...remove, ...ids])).exitCode !== 0) gone = false;
  }
  return gone;
}

/** A copy of the repository at one commit, in a folder of its own. */
export type VerifyCheckout = {
  /** Goes to every command that runs in it. */
  env: Record<string, string>;
  /** Whether its commands may start services that two copies can't have at once. */
  hasServices(recipe: VerifyBootRecipe | null): boolean;
  /** Ends the services its commands started. False when Docker kept something. */
  stopServices(): Promise<boolean>;
  dir: string;
  sha: string;
  /** Runs the recipe's install commands. Null when all passed, else what the failed one said. */
  install(commands: readonly string[], options: { timeoutMs: number; signal?: AbortSignal }): Promise<string | null>;
  /**
   * Writes the script, runs it twice, and takes it away again. Null: its path is taken or leaves the checkout.
   * `appRuns`: a running app writes ignored files of its own, so those are left alone.
   */
  runTwice(script: VerifyReproScript, options: { timeoutMs: number; signal?: AbortSignal; env?: Record<string, string>; appRuns?: boolean }): Promise<ScriptRun[] | null>;
  remove(): Promise<void>;
};

export async function createVerifyCheckout(projectRoot: string, dir: string, sha: string): Promise<VerifyCheckout> {
  await fs.promises.mkdir(path.dirname(dir), { recursive: true });
  const project = `daex-verify-${randomUUID().slice(0, 13)}`;
  const env = { COMPOSE_PROJECT_NAME: project };
  const at = { cwd: dir, timeoutMs: GIT_MS };
  // No hook of the person's template or of the code under review runs in it.
  // Git LFS would ask the address the code names for its files, and fails without a remote: pointers are enough.
  const quiet = ["-c", `core.hooksPath=${path.join(dir, ".git", "no-hooks")}`, "-c", "filter.lfs.smudge=", "-c", "filter.lfs.process=", "-c", "filter.lfs.required=false"];
  await runGitOrThrow(["clone", "--shared", "--no-checkout", "--no-tags", "--quiet", "--template=", projectRoot, dir], { cwd: path.dirname(dir), timeoutMs: GIT_MS });
  await runGitOrThrow(["remote", "remove", "origin"], at);
  await runGitOrThrow([...quiet, "checkout", "--quiet", "--detach", "--force", sha], at);

  /** Ignored files and folders that are there before any script ran, the installed dependencies among them. */
  let installed: ReadonlySet<string> | null = null;
  const clean = async (appRuns: boolean, signal?: AbortSignal): Promise<void> => {
    const at = { cwd: dir, timeoutMs: GIT_MS, ...(signal ? { signal } : {}) };
    await runGitOrThrow([...quiet, "reset", "--quiet", "--hard", sha], at);
    // On Windows a file that the running app holds can't go, and that is no reason to prove nothing.
    await runGit([...quiet, "clean", "-fdq"], at);
    if (appRuns) return;
    const listed = await runGitOrThrow([...quiet, "ls-files", "--others", "--ignored", "--exclude-standard", "--directory", "-z"], { ...at, maxOutputBytes: 40 * 1024 * 1024 });
    const ignored = listed.split("\0").filter(Boolean);
    installed ??= new Set(ignored);
    // A cache that the first run left is not there on a fresh checkout.
    for (const entry of ignored) if (!installed.has(entry)) await removeTreeOffProcess(path.join(dir, entry));
  };

  return {
    dir, sha, env,
    hasServices: (recipe) => Boolean(recipe && /\bdocker\b/i.test([...recipe.install, recipe.start ?? "", ...recipe.smoke].join("\n"))) || COMPOSE_FILES.some((file) => fs.existsSync(path.join(dir, file))),
    // Always asked: a script of the project can start Docker without its recipe saying so.
    stopServices: () => removeComposeProject(project),
    async install(commands, options) {
      const until = Date.now() + options.timeoutMs;
      for (const command of commands) {
        const result = await runVerifyCommand(command, { cwd: dir, env, timeoutMs: until - Date.now(), ...(options.signal ? { signal: options.signal } : {}) });
        if (result.exitCode !== 0) return `\`${command}\` ${result.timedOut ? "took too long" : "failed"}.\n${result.output.slice(-800)}`;
      }
      return null;
    },
    async runTwice(script, options) {
      const runs: ScriptRun[] = [];
      for (let turn = 0; turn < 2; turn += 1) {
        options.signal?.throwIfAborted();
        // Before each run: what the first one left behind must not decide the second.
        await clean(options.appRuns === true, options.signal);
        let file: string;
        try {
          file = resolvePathWithinRoot(dir, path.join(dir, script.fileName), { allowMissing: true });
        } catch {
          return null;
        }
        // Where it really lands: a folder of the pull request can be a link to `.git`.
        const inside = path.relative(await fs.promises.realpath(dir), file).split(path.sep);
        if (inside.some((part) => /^(\.git|git~\d+)[. ]*$/i.test(part)) || fs.existsSync(file)) return null;
        await fs.promises.mkdir(path.dirname(file), { recursive: true });
        try {
          await fs.promises.writeFile(file, script.content, { flag: "wx" });
          runs.push(await runVerifyCommand(script.command, { cwd: dir, ...options, env: { ...env, ...options.env } }));
        } finally {
          await fs.promises.rm(file, { force: true }).catch(() => undefined);
        }
      }
      return runs;
    },
    remove: () => removeTreeOffProcess(dir),
  };
}

/* ---- The app under test ---- */

/** `text` without the values of `secrets`, as written or as JSON or an address writes them. */
export function withoutSecrets(text: string, secrets: Readonly<Record<string, string>>): string {
  const spellings = new Set(Object.values(secrets).filter((value) => value.length > 3).flatMap((value) => [value, JSON.stringify(value).slice(1, -1), encodeURIComponent(value)]));
  return [...spellings].sort((a, b) => b.length - a.length).reduce((shown, value) => shown.split(value).join("[secret]"), text);
}

export type VerifyApp = { url: string; output(): string; isAlive?(): boolean; stop(): Promise<void> };

const answers = async (url: string, signal?: AbortSignal): Promise<Response | null> => {
  const timeout = AbortSignal.timeout(5_000);
  try {
    return await fetch(url, { redirect: "manual", signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
  } catch {
    return null;
  }
};

const pause = (ms: number, signal?: AbortSignal): Promise<void> => new Promise((resolve) => {
  if (signal?.aborted) {
    resolve();
    return;
  }
  const done = () => { clearTimeout(timer); signal?.removeEventListener("abort", done); resolve(); };
  const timer = setTimeout(done, ms);
  timer.unref?.();
  signal?.addEventListener("abort", done, { once: true });
});

/** The ports that apps under test have, or are about to have: two reviews must never look at the same one. */
const portsTaken = new Set<number>();

/** Diagnostic helper for tests & leak checks: whether Verify currently holds a port lease. */
export function isVerifyPortReserved(port: number): boolean {
  return portsTaken.has(port);
}

function waitForChildExit(child: ChildProcess, timeoutMs = 2_500): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve();
  return new Promise<void>((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      child.off("exit", finish);
      child.off("close", finish);
      resolve();
    };
    const timer = setTimeout(finish, timeoutMs);
    timer.unref?.();
    child.once("exit", finish);
    child.once("close", finish);
  });
}

async function waitForPortRelease(port: number, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (!(await probeLocalhostPort(port).catch(() => false))) return;
    await pause(100);
  }
}

/**
 * Starts the app and waits until it listens (and, with a ready address, until that says yes). The only
 * place a project's secrets are used: they go to this process and nowhere else. Throws with the app's
 * last output when it does not come up.
 */
export async function startVerifyApp(options: {
  cwd: string; env: Record<string, string>; command: string; port: number; readyUrl: string | null; secrets: Record<string, string>; timeoutMs: number; signal?: AbortSignal;
}): Promise<VerifyApp> {
  if (options.signal?.aborted) throw new Error("Stopped.");
  const until = Date.now() + options.timeoutMs;
  while (portsTaken.has(options.port) && Date.now() < until && !options.signal?.aborted) await pause(500, options.signal);
  if (options.signal?.aborted) throw new Error("Stopped.");
  const taken = `Something else on this computer already uses port ${options.port}.`;
  if (portsTaken.has(options.port)) throw new Error(taken);
  portsTaken.add(options.port);
  let child: ChildProcess;
  try {
    if (await probeLocalhostPort(options.port)) throw new Error(taken);
    if (options.signal?.aborted) throw new Error("Stopped.");
    const shell = shellOf(options.command);
    child = spawn(shell.file, shell.args, {
      cwd: options.cwd, env: verifyCommandEnv({ ...options.secrets, ...options.env, PORT: String(options.port), BROWSER: "none" }), stdio: ["ignore", "pipe", "pipe"],
      detached: process.platform !== "win32", windowsHide: true, windowsVerbatimArguments: shell.verbatim,
    });
  } catch (error) {
    portsTaken.delete(options.port);
    throw error;
  }
  let output = "";
  let ended: string | null = null;
  const keep = (chunk: Buffer) => { output = (output + chunk.toString("utf8")).slice(-OUTPUT_KEPT); };
  child.stdout?.on("data", keep);
  child.stderr?.on("data", keep);
  child.once("error", (error) => { ended = error.message; });
  child.once("exit", (code) => { ended ??= `The app ended with code ${code ?? "none"}.`; });
  // A secret the app prints must not reach a finding.
  const shown = () => withoutSecrets(output, options.secrets);
  let stopped: Promise<void> | null = null;
  // Also when the review is stopped: DAEX may close before the review gets to it, and on macOS and Linux the app would stay.
  const onAbort = () => void stop();
  const stop = () => stopped ??= terminateProcessTreeAsync(child, "SIGKILL")
    .then(() => waitForChildExit(child, 2_500), () => waitForChildExit(child, 2_500))
    .then(() => waitForPortRelease(options.port, 2_000), () => undefined)
    .finally(() => {
      options.signal?.removeEventListener("abort", onAbort);
      portsTaken.delete(options.port);
    });
  options.signal?.addEventListener("abort", onAbort, { once: true });
  if (options.signal?.aborted) {
    await stop();
    throw new Error("Stopped.");
  }
  while (Date.now() < until && ended === null && !options.signal?.aborted) {
    if (await probeLocalhostPort(options.port)) {
      const ready = options.readyUrl ? await answers(options.readyUrl, options.signal) : null;
      if (!options.readyUrl || ready?.ok) {
        return {
          url: `http://localhost:${options.port}`,
          output: shown,
          isAlive: () => ended === null && stopped === null && child.exitCode === null && child.signalCode === null,
          stop,
        };
      }
    }
    await pause(500, options.signal);
  }
  await stop();
  throw new Error(`${ended ?? (options.signal?.aborted ? "Stopped." : "The app did not answer in time.")}${output ? `\n${shown().slice(-800)}` : ""}`);
}

export const readVerifyPage = answers;
