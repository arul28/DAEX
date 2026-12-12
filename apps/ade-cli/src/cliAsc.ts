import { execFileSync, spawn } from "node:child_process";
import os from "node:os";
import path from "node:path";
import { APP_STORE_CONNECT_OFF_HERE } from "../../desktop/src/shared/appStoreConnect";
import { accountRepoScopeKey } from "../../desktop/src/shared/accountSettingsScope";
import { BRAND } from "../../desktop/src/shared/brand";
import {
  ascArgsNeedNoKey,
  ascArgsSafeForBearerToken,
  ascChildEnv,
  ascChildEnvWithBearerToken,
  ascIsolationEnv,
  readAppStoreConnectCredentialHere,
  withAscConfigDir,
  type AppStoreConnectCredentialHere,
  type AppStoreConnectVaultReader,
} from "../../desktop/src/main/services/appStoreConnect/ascProcess";
import { syncAscProjectSkills } from "../../desktop/src/main/services/appStoreConnect/ascProjectSkills";
import { ensureManagedAsc } from "./services/appStoreConnect/managedAsc";
import { getMachineAccountStores } from "./services/account/machineAccountStores";
import { EncryptedFileCredentialStore } from "./services/credentials/credentialStore";
import { resolveMachineAdeLayout } from "./services/projects/machineLayout";

/**
 * `daex asc [--team <name|issuerId>] <args…>`: DAEX's own App Store Connect
 * CLI (`asc`, pinned) with the account's key, on this computer.
 *
 * - Supports multiple connected teams: `--team` / `DAEX_ASC_TEAM` wins, then
 *   this project's bound team (from Settings › App Store Connect), then the
 *   account default team.
 * - For standard REST API subcommands, mints a short-lived ES256 JWT via
 *   `ASC_BEARER_TOKEN_COMMAND` so the raw `.p8` key never enters the child
 *   process environment. Commands that need the raw key (`xcode`, `signing`,
 *   `publish`, `distribute`, `auth`, `web`, `--watch`/`--wait`) receive it
 *   ephemerally inside an isolated config directory that is wiped on exit.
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

function resolveCurrentProjectKeys(cwd: string): { projectRoot: string | null; keys: string[] } {
  const keys: string[] = [];
  let projectRoot: string | null = null;
  try {
    const topLevel = execFileSync("git", ["rev-parse", "--show-toplevel"], {
      cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 2_000,
      windowsHide: true,
    }).trim();
    if (topLevel) projectRoot = topLevel;
    const origin = execFileSync("git", ["remote", "get-url", "origin"], {
      cwd: projectRoot ?? cwd,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
      timeout: 2_000,
      windowsHide: true,
    }).trim();
    const repoKey = accountRepoScopeKey(origin)?.toLowerCase();
    if (repoKey) keys.push(repoKey);
  } catch {
    // Not inside a git repo or no origin remote — fall back to local path key.
  }
  const normalizedPath = path.resolve(projectRoot ?? cwd).replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
  if (normalizedPath) keys.push(`local:${normalizedPath}`);
  return { projectRoot, keys };
}

function readCredentialHere(options: { teamSelector: string | null; projectKeys: readonly string[] }): AppStoreConnectCredentialHere {
  const stores = getMachineAccountStores(QUIET_LOGGER);
  const vault: AppStoreConnectVaultReader | null = stores.accountUserId() ? stores.vault : null;
  const device = {
    getSync: (key: string) => new EncryptedFileCredentialStore({
      secretsDir: resolveMachineAdeLayout().secretsDir,
      credentialChangePollIntervalMs: null,
    }).getSync(key),
  };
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

function signalExitCode(signal: NodeJS.Signals | null): number {
  return 128 + (signal ? os.constants.signals[signal] ?? 1 : 1);
}

function forwardedSignals(): NodeJS.Signals[] {
  if (process.platform === "win32") return [];
  return process.stdin.isTTY ? ["SIGTERM", "SIGHUP"] : ["SIGINT", "SIGTERM", "SIGHUP"];
}

export async function runAscCli(args: readonly string[]): Promise<{ output: string; exitCode: number }> {
  const { teamSelector, forwardedArgs } = parseLeadingTeamFlag(args);
  const keyless = ascArgsNeedNoKey(forwardedArgs);
  const project = keyless ? { projectRoot: null, keys: [] } : resolveCurrentProjectKeys(process.cwd());
  let here: AppStoreConnectCredentialHere | null = null;
  if (!keyless) {
    try {
      here = readCredentialHere({ teamSelector, projectKeys: project.keys });
    } catch (error) {
      process.stderr.write(`${BRAND.NAME} could not read this computer's account items: ${error instanceof Error ? error.message : String(error)}\n`);
      return { output: "", exitCode: 1 };
    }
  }
  if (here?.state === "missing") {
    process.stderr.write(`${NOT_CONNECTED}\n`);
    return { output: "", exitCode: 2 };
  }
  if (here?.state === "off_here") {
    process.stderr.write(`${APP_STORE_CONNECT_OFF_HERE}\nOr run this on a computer that has it.\n`);
    return { output: "", exitCode: 2 };
  }
  if (here?.state === "unknown_team") {
    const label = here.ambiguous
      ? `App Store Connect team "${here.selector}" matches multiple teams: ${here.available.join(", ")}. Pass the exact team name, Key ID, or Issuer ID.`
      : `App Store Connect team "${here.selector}" is not connected. Connected teams: ${here.available.join(", ")}.`;
    process.stderr.write(`${label}\n`);
    return { output: "", exitCode: 2 };
  }

  // Overlap allowlisted upstream asc skills sync with `asc` execution, then
  // give it a short grace window to finish cleanly before `cli.ts` exits so
  // quick commands do not leave orphaned staging directories behind.
  const skillsSync = project.projectRoot && here?.state === "ready"
    ? syncAscProjectSkills(project.projectRoot, { logger: QUIET_LOGGER }).catch(() => undefined)
    : null;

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
  return await withAscConfigDir(async (configPath) => {
    const env = here?.state === "ready"
      ? ascArgsSafeForBearerToken(forwardedArgs)
        ? await ascChildEnvWithBearerToken(process.env, here.credential, configPath)
        : ascChildEnv(process.env, here.credential, configPath)
      // A keyless run still never reads a profile or keychain item of its own.
      : { ...process.env, ...ascIsolationEnv(configPath) };
    const child = spawn(binaryPath, [...forwardedArgs], { stdio: "inherit", env });
    const signals = forwardedSignals();
    const forward = (signal: NodeJS.Signals) => {
      if (child.exitCode === null && child.signalCode === null) child.kill(signal);
    };
    for (const signal of signals) process.on(signal, forward);
    try {
      const exitCode = await new Promise<number>((resolve) => {
        child.on("error", (error) => {
          process.stderr.write(`${BRAND.NAME} could not start asc: ${error.message}\n`);
          resolve(1);
        });
        child.on("close", (code, signal) => resolve(code ?? signalExitCode(signal)));
      });
      return { output: "", exitCode };
    } finally {
      for (const signal of signals) process.off(signal, forward);
      if (skillsSync) {
        await Promise.race([
          skillsSync,
          new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 4_000);
            timer.unref?.();
          }),
        ]);
      }
    }
  }, warnToStderr);
}
