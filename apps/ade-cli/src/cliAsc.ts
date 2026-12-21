import { execFileSync, spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  APP_STORE_CONNECT_OFF_HERE,
  normalizeAppStoreConnectProjectKey,
} from "../../desktop/src/shared/appStoreConnect";
import { accountRepoScopeKey } from "../../desktop/src/shared/accountSettingsScope";
import {
  APP_STORE_CONNECT_ACTIVITY_FILE,
  APP_STORE_CONNECT_ACTIVITY_KEEP,
  classifyAscActivity,
} from "../../desktop/src/shared/appStoreConnectOverview";
import { normalizeLocalProjectKey } from "../../desktop/src/shared/whereScope";
import { BRAND } from "../../desktop/src/shared/brand";
import {
  ascArgsNeedNoKey,
  ascArgsSafeForBearerToken,
  ascArgsUseWebSession,
  ascChildEnv,
  ascChildEnvWithLocalLogin,
  ascIsolationEnv,
  ascLocalLoginEnv,
  ascWebSessionFailureHelp,
  readAllowLocalAscLogin,
  readAppStoreConnectCredentialHere,
  readLocalAscWebSessionStatus,
  reclaimStaleAscTempDirs,
  stripAscEnvVars,
  terminateAndWaitChild,
  withAscBearerTokenEnv,
  withAscConfigDir,
  type AppStoreConnectCredentialHere,
  type AppStoreConnectDeviceReader,
  type AppStoreConnectVaultReader,
} from "../../desktop/src/main/services/appStoreConnect/ascProcess";
import { syncAscProjectSkills } from "../../desktop/src/main/services/appStoreConnect/ascProjectSkills";
import { ensureManagedAsc } from "./services/appStoreConnect/managedAsc";
import { getMachineAccountStores } from "./services/account/machineAccountStores";
import { EncryptedFileCredentialStore } from "./services/credentials/credentialStore";
import { accountProjectsOnThisComputer } from "./services/projects/accountProjectAliases";
import { parseAccountProjectSelector } from "./services/projects/accountProjectSelector";
import { resolveMachineAdeLayout } from "./services/projects/machineLayout";

/**
 * `daex asc [--team <name|issuerId>] <args…>`: DAEX's own App Store Connect
 * CLI (`asc`, pinned) with the account's key, on this computer.
 *
 * - Supports multiple connected teams: `--team` / `DAEX_ASC_TEAM` wins, then
 *   this project's bound team (from Settings › App Store Connect), then the
 *   account default team.
 * - For standard REST API subcommands, mints fresh ES256 JWTs on demand via
 *   a loopback `ASC_BEARER_TOKEN_COMMAND` so the raw `.p8` key never enters
 *   the child process environment and long-running commands renew cleanly.
 *   Commands that need the raw key (`xcode`, `signing`, `publish`,
 *   `distribute`, `auth`, `web`, `--watch`/`--wait`) receive it ephemerally
 *   inside an isolated config directory that is wiped on exit.
 */

type StoreLogger = Parameters<typeof getMachineAccountStores>[0];
const QUIET_LOGGER: StoreLogger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
const warnToStderr = (event: string, data?: Record<string, unknown>) => {
  process.stderr.write(`${BRAND.NAME}: ${event}${data ? ` ${JSON.stringify(data)}` : ""}\n`);
};

function parseLeadingTeamFlag(args: readonly string[]): { teamSelector: string | null; forwardedArgs: string[] } {
  let teamSelector: string | null = process.env.DAEX_ASC_TEAM?.trim() || null;
  let i = 0;
  while (i < args.length) {
    const arg = args[i]!;
    if (arg === "--team" && i + 1 < args.length) {
      teamSelector = args[i + 1]!.trim() || null;
      i += 2;
      continue;
    }
    if (arg.startsWith("--team=")) {
      teamSelector = arg.slice("--team=".length).trim() || null;
      i += 1;
      continue;
    }
    break;
  }
  return { teamSelector, forwardedArgs: args.slice(i) };
}

export function resolveAscProjectKeys(options: {
  cwd: string;
  projectRoot?: string | null;
  projectSelector?: string | null;
  accountUserId?: string | null;
}): { projectRoot: string | null; keys: string[]; selectorError?: string } {
  const keys: string[] = [];
  const addKey = (raw: string | null | undefined) => {
    if (!raw) return;
    const normalized = normalizeAppStoreConnectProjectKey(raw);
    if (normalized && !keys.includes(normalized)) keys.push(normalized);
  };

  const allAccountProjects = options.accountUserId
    ? accountProjectsOnThisComputer(options.accountUserId)
    : null;
  // Exclude removed or merged historical project records so stale aliases never hijack active team selection.
  const accountProjects = allAccountProjects
    ? allAccountProjects.filter((proj) => !proj.removedAt && !proj.mergedInto)
    : null;

  // If an explicit `--project-root <selector>` named an account project (e.g. `owner/repo` or `ap_...`),
  // include its canonical repo key and aliases directly without falling back to `cwd`.
  if (options.projectSelector && !options.projectRoot) {
    const selector = parseAccountProjectSelector(options.projectSelector);
    if (selector && accountProjects) {
      const matched = accountProjects.find((proj) =>
        selector.kind === "id"
          ? proj.id === selector.id
          : proj.repoKey.toLowerCase() === selector.repoKey.toLowerCase()
            || proj.aliases.some((alias) => alias.toLowerCase() === selector.repoKey.toLowerCase()),
      );
      if (matched) {
        addKey(matched.repoKey);
        for (const alias of matched.aliases) addKey(alias);
        return { projectRoot: null, keys };
      }
      if (selector.kind === "repo") {
        addKey(selector.repoKey);
        return { projectRoot: null, keys };
      }
      return {
        projectRoot: null,
        keys: [],
        selectorError: `Project "${options.projectSelector}" was not found on this computer; pass --team <name|issuer|keyId> or a local path.`,
      };
    }
    if (selector?.kind === "repo") {
      addKey(selector.repoKey);
      return { projectRoot: null, keys };
    }
    return {
      projectRoot: null,
      keys: [],
      selectorError: `Project "${options.projectSelector}" could not be resolved on this computer; pass --team <name|issuer|keyId> or a local path.`,
    };
  }

  const explicitRoot = options.projectRoot ? path.resolve(options.projectRoot) : null;
  const baseDir = explicitRoot ?? path.resolve(options.cwd);
  let gitTopLevel: string | null = null;
  try {
    const topLevel = execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd: baseDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 2_000,
      windowsHide: true,
    }).trim();
    if (topLevel) gitTopLevel = path.resolve(topLevel);
    const origin = execFileSync("git", ["remote", "get-url", "origin"], {
      cwd: gitTopLevel ?? baseDir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 2_000,
      windowsHide: true,
    }).trim();
    const repoKey = accountRepoScopeKey(origin)?.toLowerCase() ?? null;
    if (repoKey) {
      if (accountProjects) {
        const matched = accountProjects.find((proj) =>
          proj.repoKey.toLowerCase() === repoKey
          || proj.aliases.some((alias) => alias.toLowerCase() === repoKey),
        );
        if (matched) {
          addKey(matched.repoKey);
          for (const alias of matched.aliases) addKey(alias);
        }
      }
      addKey(repoKey);
    }
  } catch {
    // Not inside a git repo or no origin remote — fall back to local path key.
  }
  // Preserve an explicitly passed nested `--project-root` ahead of the Git top-level.
  if (explicitRoot) {
    addKey(normalizeLocalProjectKey(explicitRoot));
  }
  const effectiveRoot = explicitRoot ?? gitTopLevel ?? baseDir;
  if (gitTopLevel && gitTopLevel !== explicitRoot) {
    addKey(normalizeLocalProjectKey(gitTopLevel));
  }
  if (!explicitRoot && !gitTopLevel) {
    addKey(normalizeLocalProjectKey(baseDir));
  }
  return { projectRoot: explicitRoot ?? gitTopLevel, keys };
}

/**
 * The App Store Connect key on this computer for `teamSelector` (a team
 * name, key ID or issuer), else this project's bound team, else the default:
 * the same key `daex asc` would use. For read-only checks (a release dry run).
 */
export function readAscCredentialForCheck(options: { teamSelector: string | null; projectRoot: string | null }): AppStoreConnectCredentialHere {
  const stores = getMachineAccountStores(QUIET_LOGGER);
  const project = resolveAscProjectKeys({ cwd: process.cwd(), projectRoot: options.projectRoot, accountUserId: stores.accountUserId() ?? null });
  return readCredentialHere({ teamSelector: options.teamSelector, projectKeys: project.keys, stores });
}

function createDeviceReader(): AppStoreConnectDeviceReader {
  const store = new EncryptedFileCredentialStore({
    secretsDir: resolveMachineAdeLayout().secretsDir,
    credentialChangePollIntervalMs: null,
  });
  return { getSync: (key: string) => store.getSync(key) };
}

function readCredentialHere(options: {
  teamSelector: string | null;
  projectKeys: readonly string[];
  stores: ReturnType<typeof getMachineAccountStores>;
  device?: AppStoreConnectDeviceReader;
}): AppStoreConnectCredentialHere {
  const vault: AppStoreConnectVaultReader | null = options.stores.accountUserId() ? options.stores.vault : null;
  const device = options.device ?? createDeviceReader();
  return readAppStoreConnectCredentialHere({
    vault,
    device,
    teamSelector: options.teamSelector,
    projectKeys: options.projectKeys,
    warn: warnToStderr,
  });
}

const NOT_CONNECTED = [
  "App Store Connect is not connected.",
  `In a ${BRAND.NAME} chat, ask the person to connect it:`,
  "  daex integrations connect appstore --reason \"<why you need it>\"",
  `Or connect it in ${BRAND.NAME} Settings › Integrations › App Store Connect.`,
].join("\n");

/**
 * One line in this computer's App Store Connect activity file for a command
 * that shipped something (an upload, a TestFlight send, a review submission,
 * a release), so Settings › App Store Connect can show what agents did.
 * Only what kind of thing, the `--app` the agent named and the team's issuer
 * ID (not a secret): never a path, a key or other arguments. Best effort: a failed write never fails the run.
 */
function recordAscActivity(args: readonly string[], issuerId: string): void {
  const activity = classifyAscActivity(args);
  if (!activity) return;
  try {
    const dir = resolveMachineAdeLayout().adeDir;
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, APP_STORE_CONNECT_ACTIVITY_FILE);
    const line = `${JSON.stringify({ at: new Date().toISOString(), ...activity, team: issuerId.toLowerCase() })}\n`;
    fs.appendFileSync(file, line, { mode: 0o600 });
    // Keep it small without ever rewriting it: past the cap the file is renamed
    // to `.1` (replacing the older one) and a new one starts. A rename never
    // loses a line another `daex asc` is appending, and the page reads both.
    const lines = fs.readFileSync(file, "utf8").split("\n").filter(Boolean).length;
    if (lines >= APP_STORE_CONNECT_ACTIVITY_KEEP) fs.renameSync(file, `${file}.1`);
  } catch (error) {
    // The run already succeeded; the home simply misses this line. One quiet
    // stderr line, never the arguments.
    warnToStderr("app_store_connect.activity_write_failed", { message: error instanceof Error ? error.message : String(error) });
  }
}

function signalExitCode(signal: NodeJS.Signals | null): number {
  return 128 + (signal ? os.constants.signals[signal] ?? 1 : 1);
}

function handledSignals(): NodeJS.Signals[] {
  if (process.platform === "win32") return ["SIGINT", "SIGBREAK"];
  return ["SIGINT", "SIGTERM", "SIGHUP"];
}

export async function runAscCli(
  args: readonly string[],
  options?: { projectRoot?: string | null; projectSelector?: string | null },
): Promise<{ output: string; exitCode: number }> {
  void reclaimStaleAscTempDirs({ warn: warnToStderr });
  const { teamSelector, forwardedArgs } = parseLeadingTeamFlag(args);
  const keyless = ascArgsNeedNoKey(forwardedArgs);
  const stores = keyless ? null : getMachineAccountStores(QUIET_LOGGER);
  const project = keyless
    ? { projectRoot: null, keys: [], selectorError: undefined }
    : resolveAscProjectKeys({
        cwd: process.cwd(),
        projectRoot: options?.projectRoot,
        projectSelector: options?.projectSelector,
        accountUserId: stores?.accountUserId() ?? null,
      });
  if (!keyless && project.selectorError && !teamSelector) {
    process.stderr.write(`${project.selectorError}\n`);
    return { output: "", exitCode: 2 };
  }
  const device = keyless ? null : createDeviceReader();
  const allowLocalAscLogin = !keyless && readAllowLocalAscLogin(device, warnToStderr);
  let here: AppStoreConnectCredentialHere | null = null;
  if (!keyless && stores) {
    try {
      here = readCredentialHere({ teamSelector, projectKeys: project.keys, stores, device: device ?? undefined });
    } catch (error) {
      process.stderr.write(`${BRAND.NAME} could not read this computer's account items: ${error instanceof Error ? error.message : String(error)}\n`);
      return { output: "", exitCode: 1 };
    }
  }
  if (here?.state === "missing") {
    if (!allowLocalAscLogin) {
      process.stderr.write(`${NOT_CONNECTED}\n`);
      return { output: "", exitCode: 2 };
    }
    if (teamSelector) {
      process.stderr.write(
        `No ${BRAND.NAME} App Store Connect team is connected on this computer. Omit --team to use this computer's local asc login, or connect a team in ${BRAND.NAME} Settings › Integrations › App Store Connect.\n`,
      );
      return { output: "", exitCode: 2 };
    }
  }
  if (here?.state === "off_here") {
    process.stderr.write(`${APP_STORE_CONNECT_OFF_HERE}\nOr run this on a computer that has it.\n`);
    return { output: "", exitCode: 2 };
  }
  if (here?.state === "unreadable") {
    process.stderr.write(`Your account's App Store Connect entry could not be read on this computer. Refresh or update ${BRAND.NAME}.\n`);
    return { output: "", exitCode: 2 };
  }
  if (here?.state === "unknown_team") {
    const label = here.ambiguous
      ? `App Store Connect team "${here.selector}" matches multiple teams: ${here.available.join(", ")}. Pass the exact team name, Key ID, or Issuer ID.`
      : `App Store Connect team "${here.selector}" is not connected. Connected teams: ${here.available.join(", ")}.`;
    process.stderr.write(`${label}\n`);
    return { output: "", exitCode: 2 };
  }

  // Overlap upstream asc skills sync with `asc` execution. On normal exit let
  // a cold download finish cleanly (signal handlers stay active so Ctrl-C
  // still aborts immediately); on interrupt or prep/runtime error, abort at once.
  const skillsAbort = new AbortController();
  const skillsSync = project.projectRoot && here?.state === "ready"
    ? syncAscProjectSkills(project.projectRoot, { logger: QUIET_LOGGER, signal: skillsAbort.signal }).catch(() => undefined)
    : null;

  const signals = handledSignals();
  let activeChild: ReturnType<typeof spawn> | null = null;
  let interrupted = false;
  let interruptedSignal: NodeJS.Signals | null = null;
  let pendingTermination: Promise<boolean> | null = null;
  const onSignal = (signal: NodeJS.Signals) => {
    interrupted = true;
    interruptedSignal = signal;
    skillsAbort.abort();
    const child = activeChild;
    if (!child || pendingTermination) return;
    // Always arm bounded termination + SIGKILL escalation on both Windows and
    // POSIX so a child that traps or ignores SIGTERM/SIGINT can never hang
    // cleanup indefinitely. In an interactive POSIX TTY, the terminal already
    // delivers SIGINT to the foreground process group, so skip the duplicate
    // initial signal while still escalating to SIGKILL if the child does not exit.
    const skipInitialSignal = process.platform !== "win32" && signal === "SIGINT" && Boolean(process.stdin.isTTY);
    pendingTermination = terminateAndWaitChild(child, {
      signal: process.platform === "win32" ? "SIGTERM" : signal,
      skipInitialSignal,
    });
  };
  for (const signal of signals) process.on(signal, onSignal);

  let normalExit = false;
  try {
    let lastPercent = -1;
    const binaryPath = await ensureManagedAsc({
      onProgress: (progress) => {
        const total = progress.totalBytes ?? null;
        const received = progress.receivedBytes ?? null;
        if (!total || received == null) return;
        const percent = Math.floor((received / total) * 10) * 10;
        if (percent === lastPercent) return;
        lastPercent = percent;
        process.stderr.write(`Downloading asc for ${BRAND.NAME}… ${percent}%\n`);
      },
    });
    if (interrupted) {
      return { output: "", exitCode: signalExitCode(interruptedSignal) };
    }

    const runChild = async (env: NodeJS.ProcessEnv): Promise<{ output: string; exitCode: number }> => {
      if (interrupted) {
        return { output: "", exitCode: signalExitCode(interruptedSignal) };
      }
      const child = spawn(binaryPath, [...forwardedArgs], { stdio: "inherit", env, windowsHide: true });
      activeChild = child;
      try {
        const exitCode = await new Promise<number>((resolve) => {
          child.on("error", (error) => {
            process.stderr.write(`${BRAND.NAME} could not start asc: ${error.message}\n`);
            resolve(1);
          });
          child.on("close", (code, signal) => {
            resolve(code ?? signalExitCode(signal ?? interruptedSignal));
          });
        });
        if (pendingTermination) await pendingTermination;
        await terminateAndWaitChild(child);
        return { output: "", exitCode };
      } finally {
        activeChild = null;
      }
    };

    const explicitLocalProfile = !teamSelector
      && forwardedArgs.some((arg) => arg === "--profile" || arg.startsWith("--profile="));
    const ranWithLocalProfileOnly = !keyless && allowLocalAscLogin && (here?.state !== "ready" || explicitLocalProfile);
    const runWithEnv = async (): Promise<{ output: string; exitCode: number }> => {
      if (ranWithLocalProfileOnly) {
        // User explicitly opted into this computer's local `asc` login / Keychain / web session.
        return await runChild(ascLocalLoginEnv(process.env));
      }
      if (!keyless && allowLocalAscLogin && here?.state === "ready" && (ascArgsUseWebSession(forwardedArgs) || !ascArgsSafeForBearerToken(forwardedArgs))) {
        return await runChild(ascChildEnvWithLocalLogin(process.env, here.credential));
      }
      return await withAscConfigDir(async (configPath) => {
        if (interrupted) {
          return { output: "", exitCode: signalExitCode(interruptedSignal) };
        }
        if (here?.state === "ready" && ascArgsSafeForBearerToken(forwardedArgs)) {
          return await withAscBearerTokenEnv(process.env, here.credential, configPath, runChild);
        }
        const env = here?.state === "ready"
          ? ascChildEnv(process.env, here.credential, configPath)
          // A keyless run still strips ambient auth vars and never reads a profile or keychain item.
          : stripAscEnvVars(process.env, ascIsolationEnv(configPath));
        return await runChild(env);
      }, warnToStderr);
    };
    const result = await runWithEnv();
    normalExit = true;
    if (result.exitCode === 0 && here?.state === "ready" && !ranWithLocalProfileOnly) {
      recordAscActivity(forwardedArgs, here.credential.issuerId);
    }
    if (!keyless && !allowLocalAscLogin && ascArgsUseWebSession(forwardedArgs) && result.exitCode !== 0) {
      const hostWord = process.platform === "darwin" ? "Mac's" : "computer's";
      process.stderr.write(
        `${BRAND.NAME}: Local asc login is turned off on this computer (strict isolation). To let \`${BRAND.CLI} asc web\` use your ${hostWord} local asc login / Apple web session, enable "Use this ${hostWord} local asc login" in ${BRAND.NAME} Settings › Integrations › App Store Connect.\n`,
      );
    }
    // `asc web auth …` reports on its own sign-in; every other `web` command needs one.
    const [, webSubcommand] = forwardedArgs.filter((arg) => !arg.startsWith("-"));
    const needsWebSession = ascArgsUseWebSession(forwardedArgs) && webSubcommand !== "auth";
    if (needsWebSession && allowLocalAscLogin && result.exitCode !== 0 && !interrupted) {
      const status = await readLocalAscWebSessionStatus({ binaryPath, signal: skillsAbort.signal });
      const help = ascWebSessionFailureHelp(status, { hasApiKey: here?.state === "ready" });
      if (help) process.stderr.write(`${BRAND.NAME}: ${help}\n`);
    }
    return result;
  } finally {
    try {
      if (skillsSync) {
        if (interrupted || !normalExit) {
          skillsAbort.abort();
        }
        await skillsSync;
      }
    } finally {
      // Keep signal handlers installed until BOTH temp-dir cleanup and skills sync finish.
      for (const signal of signals) process.off(signal, onSignal);
    }
  }
}
