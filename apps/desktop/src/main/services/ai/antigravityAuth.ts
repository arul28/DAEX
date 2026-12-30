/**
 * What DAEX knows about an Antigravity sign-in without starting the agent.
 *
 * The agy CLI (`agy acp` for chats, the TUI for terminals) keeps its state in
 * `<home>/.gemini/antigravity-cli/` whatever GEMINI_HOME says. The CLI writes
 * there. DAEX can change auth.type for a Cloud key or Google sign-in.
 *
 *   settings.json             the CLI's settings (the recorded sign-in
 *                             method, when it keeps one)
 *   antigravity-oauth-token   the Google sign-in, when the CLI uses its file
 *                             store: no working OS keyring, a slow one, or a
 *                             container or WSL (verified, agy 1.5.6 on Linux)
 *
 * Otherwise the Google sign-in is in the OS keyring (zalando go-keyring):
 * service `gemini`, user `antigravity-unified` or `antigravity`. Both names
 * exist in the wild, just like the two file stores. The status
 * check asks only whether that item exists, never for its secret: `security
 * find-generic-password` without `-w`, `cmdkey /list`, and Secret
 * Service `SearchItems`. Each answer is cached, and none runs synchronously.
 *
 * The status is a heuristic, like every ACP disk check (`verified: false`).
 * Only opening a session asks agy itself; the ACP auth probe does that once the pin is on disk.
 */

import { execFile } from "node:child_process";
import { execFileAuto, offThreadSpawnEnabled, spawnOffThread } from "../shared/offThreadSpawn";
import fs from "node:fs";
// Default import (not named destructuring) so vi.spyOn(os, "homedir") intercepts reads.
import os from "node:os";
import path from "node:path";
import {
  ANTIGRAVITY_AUTH_METHODS,
  type AntigravityAuthMethod,
  type AntigravityAgentPlatformConfig,
} from "../../../shared/types/config";
import { AdeExpectedError } from "../../../shared/expectedError";
import { isAdeCloudComputer } from "../adeCloud/cloudComputerRules";
import { getApiCredentialKey, getApiKeyStoreStatus, peekDefaultApiCredentialPresent } from "./apiKeyStore";
import { ANTIGRAVITY_AGENT_PLATFORM_KEY_CREDENTIAL, ANTIGRAVITY_GEMINI_KEY_CREDENTIAL } from "../../../shared/types/apiCredentials";
import { resolveDefaultAdeHome } from "../../../shared/adeDirNames";
import { windowsPowerShellCommand } from "../shared/processExecution";
import { writeFileAtomic } from "../state/durableFile";

/**
 * Credential and routing variables the agent reads. ADE removes all of them
 * from the agent's environment and adds back only what the chosen method
 * needs, so an ambient `GEMINI_API_KEY` or ADC project cannot quietly decide
 * which account a chat bills. (No private-profile keys: ADE keeps the default
 * GEMINI_HOME.)
 */
export const ANTIGRAVITY_CREDENTIAL_ENV_KEYS = [
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_CLOUD_PROJECT",
  "GOOGLE_CLOUD_LOCATION",
  "GOOGLE_CLOUD_QUOTA_PROJECT",
  "GOOGLE_GENAI_USE_VERTEXAI",
  "GCLOUD_PROJECT",
  "CLOUDSDK_CORE_PROJECT",
  "AGY_ACP_CCPA_PROJECT",
  "AGY_ACP_ENABLE_OAUTH",
  "AGY_LLM_GATEWAY_URL",
  // Turns on Application Default Credentials (documented for the CLI).
  "AGY_ADC_AUTH",
] as const;

/** Variables an Agent Platform login may take from the machine (ADC users set these). */
const AGENT_PLATFORM_AMBIENT_KEYS = [
  "GOOGLE_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_CLOUD_PROJECT",
  "GOOGLE_CLOUD_LOCATION",
  "GOOGLE_CLOUD_QUOTA_PROJECT",
  "AGY_ADC_AUTH",
] as const;

/** ADE key-store slots. The Gemini key is the one the provider page's key sheet saves. */
export { ANTIGRAVITY_AGENT_PLATFORM_KEY_CREDENTIAL, ANTIGRAVITY_GEMINI_KEY_CREDENTIAL };

/** The CLI's OS keyring accounts. A new login can leave only the unified entry. */
export const ANTIGRAVITY_KEYCHAIN_SERVICE = "gemini";
export const ANTIGRAVITY_KEYRING_USER = "antigravity";
const KEYRING_USERS = ["antigravity-unified", ANTIGRAVITY_KEYRING_USER] as const;

export function isAntigravityAuthMethod(value: unknown): value is AntigravityAuthMethod {
  return typeof value === "string" && (ANTIGRAVITY_AUTH_METHODS as readonly string[]).includes(value);
}

/** The CLI's own directory. GEMINI_HOME does not move it. */
export function antigravityCliDir(homeDir = os.homedir()): string {
  return path.join(homeDir, ".gemini", "antigravity-cli");
}

/** The CLI's file store for the Google sign-in (used when no OS keyring works). */
export const ANTIGRAVITY_TOKEN_FILE = "antigravity-oauth-token";
export const ANTIGRAVITY_TOKEN_FILES = [ANTIGRAVITY_TOKEN_FILE, "antigravity-oauth-token-unified"] as const;

/**
 * agy reads settings.json as strict JSON: a comment or a trailing comma makes
 * it ignore the whole file, auth method included (verified 1.5.6). ADE reads it
 * the same way, so a file agy ignores names no method here either.
 */
/** Whether agy's settings set `modelProvider: "gemini"`, which outranks any sign-in. */
function settingsUseGeminiProvider(parsed: unknown): boolean {
  const value = (parsed as { modelProvider?: unknown } | null)?.modelProvider;
  return typeof value === "string" && value.trim() === "gemini";
}

function parseSettingsJson(raw: string): unknown {
  return JSON.parse(raw);
}

type SettingsRead = { method: AntigravityAuthMethod | null; gcpProject: string | null; gcpLocation: string | null };

/** Read the current bytes even when an editor preserved the size and timestamp. */
export function readAntigravitySettings(_env: NodeJS.ProcessEnv = process.env, homeDir?: string): SettingsRead {
  const file = path.join(antigravityCliDir(homeDir), "settings.json");
  const empty: SettingsRead = { method: null, gcpProject: null, gcpLocation: null };
  try {
    const parsed = parseSettingsJson(fs.readFileSync(file, "utf8")) as {
      auth?: { type?: unknown };
      modelProvider?: unknown;
      gcp?: { project?: unknown; location?: unknown };
    };
    const rawType = typeof parsed?.auth?.type === "string" ? parsed.auth.type.trim() : "";
    // `modelProvider: "gemini"` runs agy on a Gemini API key whatever
    // `auth.type` says (verified 1.5.6). The agent still accepts the legacy
    // `vertex-ai` spelling of Agent Platform.
    const method = settingsUseGeminiProvider(parsed) ? "gemini-api-key" : rawType === "vertex-ai" ? "agent-platform" : rawType;
    return {
      method: isAntigravityAuthMethod(method) ? method : null,
      gcpProject: typeof parsed?.gcp?.project === "string" && parsed.gcp.project.trim() ? parsed.gcp.project.trim() : null,
      gcpLocation: typeof parsed?.gcp?.location === "string" && parsed.gcp.location.trim() ? parsed.gcp.location.trim() : null,
    };
  } catch {
    return empty;
  }
}

/**
 * A machine selector left by an older Cloud image does not authorize billing
 * a new chat, a resume or a terminal. A bound Gemini chat has its own private
 * selector, and the sign-in flow supplies its method directly.
 */
export function antigravityMachineLaunchMethod(
  env: NodeJS.ProcessEnv,
  selection: "machine" | "google" | "gemini-api-key" = "machine",
): AntigravityAuthMethod | null {
  const { method } = readAntigravitySettings(env);
  if (method === "gemini-api-key" && (isAdeCloudComputer() || isAdeCloudComputer(env))) {
    throw new AdeExpectedError(
      "Antigravity on this Cloud computer is set to use a Gemini API key. Sign in with Google here or select a Gemini API key for a chat.",
      "user",
    );
  }
  // Never let a local CLI setting turn a Google chat or an unbound
  // terminal into a paid key launch. Bound chats use a private selector.
  if (method === "gemini-api-key" && selection !== "gemini-api-key") {
    throw new AdeExpectedError("Select the Gemini API key or switch to Google in Antigravity settings.", "user");
  }
  if (method === "agent-platform" && selection === "google") {
    throw new AdeExpectedError("Antigravity uses Agent Platform here. Switch to Google in Antigravity settings.", "user");
  }
  return method;
}

// ── ADE-owned settings (never the agent's file) ─────────────────────────────

/**
 * ADE's own record of the Agent Platform project and location, for users
 * whose machine does not export GOOGLE_CLOUD_PROJECT / GOOGLE_CLOUD_LOCATION.
 * Lives under ADE's home on the machine that runs the agent.
 */
function adeAntigravityConfigPath(env: NodeJS.ProcessEnv = process.env): string {
  const adeHome = env.ADE_HOME?.trim() ? path.resolve(env.ADE_HOME.trim()) : resolveDefaultAdeHome(null, os.homedir());
  return path.join(adeHome, "providers", "antigravity.json");
}

export function readAdeAntigravityAgentPlatformConfig(env: NodeJS.ProcessEnv = process.env): AntigravityAgentPlatformConfig {
  try {
    const parsed = JSON.parse(fs.readFileSync(adeAntigravityConfigPath(env), "utf8")) as {
      agentPlatform?: { project?: unknown; location?: unknown };
    };
    const project = typeof parsed?.agentPlatform?.project === "string" ? parsed.agentPlatform.project.trim() : "";
    const location = typeof parsed?.agentPlatform?.location === "string" ? parsed.agentPlatform.location.trim() : "";
    return { project: project || null, location: location || null };
  } catch {
    return { project: null, location: null };
  }
}

export function writeAdeAntigravityAgentPlatformConfig(
  config: AntigravityAgentPlatformConfig,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const file = adeAntigravityConfigPath(env);
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const body = {
    agentPlatform: {
      ...(config.project?.trim() ? { project: config.project.trim() } : {}),
      ...(config.location?.trim() ? { location: config.location.trim() } : {}),
    },
  };
  fs.writeFileSync(file, `${JSON.stringify(body, null, 2)}\n`, { mode: 0o600 });
}

// ── Stored keys ─────────────────────────────────────────────────────────────

function storedKey(credentialProvider: string): string | null {
  try {
    return getApiCredentialKey(credentialProvider)?.trim() || null;
  } catch {
    // The key store is scoped to a process that initialized it; elsewhere
    // only the environment can carry a key.
    return null;
  }
}

export function storedAntigravityGeminiKey(): string | null {
  return storedKey(ANTIGRAVITY_GEMINI_KEY_CREDENTIAL);
}

export function storedAntigravityAgentPlatformKey(): string | null {
  return storedKey(ANTIGRAVITY_AGENT_PLATFORM_KEY_CREDENTIAL);
}

// ── Spawn environment ───────────────────────────────────────────────────────

/**
 * The agent's credential environment for one method: every Google credential
 * variable removed, then only the chosen method's put back. `null` method
 * (nothing recorded yet) passes no credential at all.
 *
 * - Gemini API key: use the selected store credential. A stale machine variable
 *   must never override the key the person chose for a Cloud chat.
 * - Agent Platform: GOOGLE_API_KEY from ADE's key store, else the machine's
 *   ADC variables, then ADE's saved project/location for whatever is unset.
 * - Google account / Gemini Enterprise: nothing; the agent uses its own token.
 *
 * Windows environment keys are case-insensitive, so aliases go too.
 */
export function antigravityCredentialEnv(
  baseEnv: NodeJS.ProcessEnv,
  method: AntigravityAuthMethod | null,
): NodeJS.ProcessEnv {
  const removed = new Set<string>(ANTIGRAVITY_CREDENTIAL_ENV_KEYS);
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (!removed.has(key.toUpperCase())) env[key] = value;
  }
  const ambient = (key: string): string | null => {
    for (const [name, value] of Object.entries(baseEnv)) {
      if (name.toUpperCase() === key && typeof value === "string" && value.trim()) return value;
    }
    return null;
  };
  if (method === "gemini-api-key") {
    const selected = ambient("GEMINI_API_KEY");
    const key = storedAntigravityGeminiKey() ?? (isAdeCloudComputer(baseEnv) ? null : selected);
    if (key) env.GEMINI_API_KEY = key;
  } else if (method === "agent-platform") {
    const key = storedAntigravityAgentPlatformKey();
    if (key) {
      env.GOOGLE_API_KEY = key;
    } else {
      for (const name of AGENT_PLATFORM_AMBIENT_KEYS) {
        const value = ambient(name);
        if (value) env[name] = value;
      }
      const saved = readAdeAntigravityAgentPlatformConfig(baseEnv);
      if (!env.GOOGLE_CLOUD_PROJECT && saved.project) env.GOOGLE_CLOUD_PROJECT = saved.project;
      if (!env.GOOGLE_CLOUD_LOCATION && saved.location) env.GOOGLE_CLOUD_LOCATION = saved.location;
    }
  }
  return env;
}

// ── Signed-in check ─────────────────────────────────────────────────────────

const KEYRING_CACHE_MS = 30_000;
/**
 * A read that timed out is a keyring waiting on an unlock dialog. Asking again
 * every 30 s only queues more dialogs, so that answer is kept for longer.
 */
const KEYRING_TIMEOUT_CACHE_MS = 10 * 60_000;
export const ANTIGRAVITY_KEYRING_UNREADABLE = "Antigravity’s keyring is locked or unreadable. Unlock it and try again.";
export type AntigravityKeyringStatus = "present" | "absent" | "unavailable" | "unreadable";
type KeyringAnswer = { status: AntigravityKeyringStatus; createdAtMs: number | null };
let keyringCache: (KeyringAnswer & { key: string; until: number }) | null = null;
let keyringInFlight: { key: string; result: Promise<AntigravityKeyringStatus> } | null = null;
/** Bumped when the cache is dropped: a check started before then must not refill it. */
let keyringGeneration = 0;

type PresenceProbe = {
  command: string;
  args: string[];
  status: (stdout: string) => AntigravityKeyringStatus;
  notFoundExit?: number;
  createdAtMs?: (stdout: string) => number | null;
};

/** SearchItems lists unlocked and locked paths separately. Never request Unlock or GetSecret. */
function secretServiceStatus(stdout: string): AntigravityKeyringStatus {
  const lists = /^\s*\(\s*(?:@ao\s*)?\[([^\]]*)\]\s*,\s*(?:@ao\s*)?\[([^\]]*)\]\s*\)\s*$/.exec(stdout);
  if (!lists || lists[2]!.trim()) return "unreadable";
  if (!lists[1]!.trim()) return "absent";
  return lists[1]!.includes("/org/freedesktop/secrets/") ? "present" : "unreadable";
}

/**
 * The `cdat` attribute of a `security find-generic-password` answer (no `-w`,
 * so attributes only and no prompt): `"cdat"<timedate>=0x… "20261212093350Z\000"`.
 * UTC; null when absent or malformed.
 *
 * Uses `cdat` (creation time) rather than `mdat` (modification time): agy's
 * go-keyring saves refreshed hourly access tokens via `security add-generic-password -U`,
 * which moves `mdat` every hour on the same account while preserving `cdat`.
 * Signing out and signing in again deletes and recreates the item, advancing `cdat`.
 */
export function parseKeychainCreatedAtMs(stdout: string): number | null {
  const match = /"cdat"<timedate>=(?:0x[0-9A-Fa-f]+\s+)?"(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})Z/.exec(stdout);
  if (!match) return null;
  const [, y, mo, d, h, mi, sec] = match.map(Number) as [number, number, number, number, number, number, number];
  const at = Date.UTC(y, mo - 1, d, h, mi, sec);
  return Number.isFinite(at) ? at : null;
}

/**
 * Parse `cmdkey /list` output for a specific target name.
 *
 * `cmdkey /list:<target>` echoes `<target>` in its header even when `* NONE *`
 * is returned, so we query `/list` without a filter and match actual credential
 * target lines (both `LegacyGeneric:target=<target>` from go-keyring and plain
 * `<target>` across any Windows UI language).
 */
export function hasWindowsCmdkeyTarget(stdout: string, target: string): boolean {
  const escaped = target.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const linePattern = new RegExp(`^\\s*[^:]+:\\s*(?:LegacyGeneric:target=)?${escaped}\\s*$`, "i");
  return stdout.split(/\r?\n/).some((line) => linePattern.test(line));
}

/** How to ask this OS whether the item exists, without reading its secret. */
function keyringPresenceProbe(
  platform: NodeJS.Platform, env: NodeJS.ProcessEnv, user: typeof KEYRING_USERS[number] = KEYRING_USERS[0],
): PresenceProbe | null {
  if (platform === "darwin") {
    return {
      command: "/usr/bin/security",
      args: ["find-generic-password", "-s", ANTIGRAVITY_KEYCHAIN_SERVICE, "-a", user],
      status: () => "present",
      notFoundExit: 44,
      createdAtMs: parseKeychainCreatedAtMs,
    };
  }
  if (platform === "win32") {
    const systemRoot = env.SystemRoot ?? env.SYSTEMROOT ?? "C:\\Windows";
    // `cmdkey /list` lists credential targets without reading secrets. Never
    // pass `/list:<target>`: cmdkey echoes `<target>` in its header even when
    // `* NONE *` is returned.
    return {
      command: path.join(systemRoot, "System32", "cmdkey.exe"),
      args: ["/list"],
      status: (stdout) => KEYRING_USERS.some(name => hasWindowsCmdkeyTarget(stdout, `${ANTIGRAVITY_KEYCHAIN_SERVICE}:${name}`))
        ? "present" : "absent",
    };
  }
  if (platform === "linux") {
    const hasSessionBus = Boolean(env.DBUS_SESSION_BUS_ADDRESS?.trim())
      || Boolean(env.XDG_RUNTIME_DIR?.trim() && fs.existsSync(path.join(env.XDG_RUNTIME_DIR.trim(), "bus")));
    if (!hasSessionBus) return null;
    // Secret Service `SearchItems` returns the unlocked and locked item paths
    // that match; it neither unlocks a collection nor reads a secret.
    return {
      command: "gdbus",
      args: [
        "call", "--session", "--dest", "org.freedesktop.secrets",
        "--object-path", "/org/freedesktop/secrets",
        "--method", "org.freedesktop.Secret.Service.SearchItems",
        `{'service': '${ANTIGRAVITY_KEYCHAIN_SERVICE}', 'username': '${user}'}`,
      ],
      status: secretServiceStatus,
    };
  }
  return null;
}

/** True when this OS/environment has a usable keyring presence probe (macOS, Windows, or Linux with a session bus). */
export function hasAntigravityKeyringProbe(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): boolean {
  return keyringPresenceProbe(platform, env) !== null;
}

/** Only an explicit not-found answer counts as absence. Scope the cache to the store probed. */
export function probeAntigravityKeyringStatus(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
  { freshAbsence = false, fresh = false }: { freshAbsence?: boolean; fresh?: boolean } = {},
): Promise<AntigravityKeyringStatus> {
  const probe = keyringPresenceProbe(platform, env);
  const key = platform === "linux" ? `linux:${env.DBUS_SESSION_BUS_ADDRESS?.trim() || env.XDG_RUNTIME_DIR}` : platform;
  if (!probe) {
    keyringCache = null;
    return Promise.resolve("unavailable");
  }
  if (!fresh && keyringCache?.key === key && Date.now() < keyringCache.until && !(freshAbsence && keyringCache.status === "absent")) return Promise.resolve(keyringCache.status);
  if (keyringInFlight?.key === key) return keyringInFlight.result;
  const generation = keyringGeneration;
  const check = async (item: PresenceProbe): Promise<KeyringAnswer & { timedOut: boolean }> => {
    const { stdout, stderr, exitCode, timedOut, error } = await execFileAuto(item.command, item.args, {
      timeoutMs: 2_000, maxBuffer: 512 * 1024, env,
    });
    // agy uses D-Bus directly. Only the bus can confirm Secret Service is absent.
    const unavailable = platform === "linux" && !timedOut && !error && exitCode !== 0
      && /\b(?:org\.freedesktop\.DBus\.Error\.ServiceUnknown|NameHasNoOwner)\b/.test(stderr);
    const status = unavailable ? "unavailable" : timedOut || error ? "unreadable"
      : exitCode === 0 ? item.status(stdout)
      : item.notFoundExit != null && exitCode === item.notFoundExit ? "absent" : "unreadable";
    return { status, createdAtMs: status === "present" ? item.createdAtMs?.(stdout) ?? null : null, timedOut: Boolean(timedOut) };
  };
  const result: Promise<AntigravityKeyringStatus> = check(probe)
    .then(answer => {
      // cmdkey lists both. Never retry a locked or unreadable keyring under another name.
      if (answer.status !== "absent" || platform === "win32") return answer;
      const legacy = keyringPresenceProbe(platform, env, ANTIGRAVITY_KEYRING_USER);
      return legacy ? check(legacy) : answer;
    })
    .then(({ status, createdAtMs, timedOut }) => {
      if (generation === keyringGeneration && keyringInFlight?.result === result) {
        const until = Date.now() + (timedOut ? KEYRING_TIMEOUT_CACHE_MS : KEYRING_CACHE_MS);
        keyringCache = { key, until, status, createdAtMs };
      }
      return status;
    })
    .catch((): AntigravityKeyringStatus => "unreadable")
    .finally(() => {
      if (generation === keyringGeneration && keyringInFlight?.result === result) keyringInFlight = null;
    });
  keyringInFlight = { key, result };
  return result;
}

/** A positive answer only. Callers that need to establish absence use the status above. */
export async function antigravityKeyringItemExists(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
  return (await probeAntigravityKeyringStatus(env, platform)) === "present";
}

/**
 * Delete one generic credential (`CRED_TYPE_GENERIC = 1`) from Windows
 * Credential Manager via Win32 `CredDeleteW`. `cmdkey /delete:<target>` does
 * not match `LegacyGeneric:target=<target>` entries created by go-keyring.
 * Exits 0 on delete or ERROR_NOT_FOUND (1168), 5 when PowerShell P/Invoke is
 * unavailable, 4 on any other Win32 failure.
 */
const WINDOWS_CRED_DELETE_SCRIPT = [
  "$ErrorActionPreference = 'Stop'",
  "$ProgressPreference = 'SilentlyContinue'",
  "$source = 'using System; using System.Runtime.InteropServices; public static class AdeCredDelete { [DllImport(\"advapi32.dll\", EntryPoint = \"CredDeleteW\", CharSet = CharSet.Unicode, SetLastError = true)] private static extern bool CredDelete(string target, int type, int flags); public static int Delete(string target) { if (CredDelete(target, 1, 0)) return 0; int code = Marshal.GetLastWin32Error(); return code == 0 ? -1 : code; } }'",
  "try { Add-Type -TypeDefinition $source -Language CSharp } catch { exit 5 }",
  "try { $code = [AdeCredDelete]::Delete('__TARGET__') } catch { exit 4 }",
  "if ($code -eq 0 -or $code -eq 1168) { exit 0 }",
  "exit 4",
  "",
].join("\n");

function deleteWindowsGenericCredential(target: string, platform: NodeJS.Platform): Promise<boolean> {
  const powershell = windowsPowerShellCommand(platform);
  const script = WINDOWS_CRED_DELETE_SCRIPT.replace("__TARGET__", () => target.replace(/'/g, "''"));
  const psArgs = ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", "-"];
  if (offThreadSpawnEnabled()) {
    return new Promise((resolve) => {
      const child = spawnOffThread(powershell, psArgs);
      let settled = false;
      const finish = (ok: boolean) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(ok);
      };
      const timer = setTimeout(() => {
        child.killTree("SIGTERM");
        finish(false);
      }, 30_000);
      timer.unref?.();
      child.stdout.resume();
      child.stderr.resume();
      child.on("error", () => finish(false));
      child.on("close", (code) => finish(code === 0));
      child.stdin.end(script);
    });
  }
  return new Promise((resolve) => {
    const child = execFile(
      powershell,
      psArgs,
      { timeout: 30_000, windowsHide: true, maxBuffer: 64 * 1024 },
      (error) => resolve(!error),
    );
    child.stdin?.on("error", () => undefined);
    child.stdin?.end(script, "utf8");
  });
}

/** Take the CLI's sign-in out of this computer's OS keyring. Its Google login stays valid for other computers. */
export async function removeAntigravityKeyringItem(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): Promise<void> {
  const probe = keyringPresenceProbe(platform, env);
  if (!probe) return;
  const run = async (args: string[], notFound?: number) => {
    const result = await execFileAuto(probe.command, args, { timeoutMs: 10_000, maxBuffer: 64 * 1024, env });
    if (result.error) throw result.error;
    if (result.exitCode !== 0 && result.exitCode !== notFound) throw new Error("Could not remove the Antigravity keyring item.");
    return result.stdout;
  };
  try {
    // An explicit sign-out must not bring back an older account on the next check.
    const paths = new Set<string>();
    for (const user of KEYRING_USERS) {
      if (platform === "darwin") {
        await run(["delete-generic-password", "-s", ANTIGRAVITY_KEYCHAIN_SERVICE, "-a", user], probe.notFoundExit);
      } else if (platform === "win32") {
        const target = `${ANTIGRAVITY_KEYCHAIN_SERVICE}:${user}`;
        if (!await deleteWindowsGenericCredential(target, platform)) {
          // Fallback when PowerShell P/Invoke is blocked.
          await run([`/delete:LegacyGeneric:target=${target}`]).catch(() => undefined);
          await run([`/delete:${target}`]).catch(() => undefined);
        }
      } else {
        const item = keyringPresenceProbe(platform, env, user);
        if (!item) throw new AdeExpectedError(ANTIGRAVITY_KEYRING_UNREADABLE, "user");
        const items = await run(item.args);
        if (secretServiceStatus(items) === "unreadable") throw new AdeExpectedError(ANTIGRAVITY_KEYRING_UNREADABLE, "user");
        for (const [, path] of items.matchAll(/'(\/org\/freedesktop\/secrets\/[^']+)'/g)) paths.add(path!);
      }
    }
    for (const item of paths) {
      await run(["call", "--session", "--dest", "org.freedesktop.secrets", "--object-path", item, "--method", "org.freedesktop.Secret.Item.Delete"]);
    }
  } finally {
    invalidateAntigravityAuthCache();
  }
  // A command that found nothing to delete can succeed too.
  if (await probeAntigravityKeyringStatus(env, platform) !== "absent") {
    throw new Error("Could not confirm removal of Antigravity’s keyring sign-in.");
  }
}

/**
 * When the keyring item was created, from the last attribute-only check
 * (macOS only; null elsewhere, before the first check, and when it failed).
 */
export function peekAntigravityKeyringCreatedAtMs(): number | null {
  return keyringCache?.status === "present" ? keyringCache.createdAtMs : null;
}

/** Changes whenever the cached answers are dropped (a sign-in or sign-out here): a cache keyed by it starts over. */
export function antigravityAuthGeneration(): number {
  return keyringGeneration;
}

/** The last keyring answer, without asking again: null before the first, and when the check failed. */
export function peekAntigravityKeyringPresent(): boolean | null {
  return keyringCache?.status === "present" ? true : keyringCache?.status === "absent" ? false : null;
}

/** Presence only. macOS callers must also check the login keychain lock before starting agy. */
export async function antigravityKeyringReadsQuietly({ fresh = false }: { fresh?: boolean } = {}): Promise<boolean> {
  return (await probeAntigravityKeyringStatus(process.env, process.platform, { fresh })) === "present";
}

/** The settings value of a key method, as agy or a user may have written it. */
const KEY_METHOD_SETTING = /("auth"\s*:\s*\{[^{}]*?"type"\s*:\s*")(gemini-api-key|agent-platform|vertex-ai)(")/;

/**
 * After a Google-account sign-in: when agy's settings still name a key method
 * from an earlier sign-in, agy ignores the new login and answers
 * "Authentication required" (verified 1.5.6; `agy acp --login` leaves the
 * setting as it was). DAEX changes only that value to `oauth-personal`
 * on Google sign-in. Every other byte of the file stays.
 *
 * - "unchanged": no settings file, or it names no key method.
 * - "switched": the value now reads `oauth-personal`.
 * - "failed": it names a key method ADE could not rewrite in place (an
 *   unusual layout, or the file could not be written).
 * - "model-provider": it sets `modelProvider: "gemini"`, which outranks any
 *   sign-in. That is the person's choice of backend, not a leftover, so ADE
 *   leaves it and says so.
 */
export function pointAntigravitySettingsAtGoogle(
  onSwitch?: (restore: () => void) => void,
): "unchanged" | "switched" | "failed" | "model-provider" {
  const file = path.join(antigravityCliDir(), "settings.json");
  let raw: string;
  try {
    raw = fs.readFileSync(file, "utf8");
  } catch {
    return "unchanged";
  }
  try {
    if (settingsUseGeminiProvider(parseSettingsJson(raw))) return "model-provider";
  } catch {
    // agy ignores a file it cannot parse, and so does this check.
  }
  const method = readAntigravitySettings().method;
  if (method !== "gemini-api-key" && method !== "agent-platform") return "unchanged";
  if (!KEY_METHOD_SETTING.test(raw)) return "failed";
  const next = raw.replace(KEY_METHOD_SETTING, "$1oauth-personal$3");
  const temp = `${file}.ade-${process.pid}.tmp`;
  try {
    const mode = fs.statSync(file).mode & 0o777;
    fs.writeFileSync(temp, next, { mode });
    const written = fs.statSync(temp, { bigint: true });
    fs.renameSync(temp, file);
    // Undo our exact edit only. A new file or a later save belongs to the user.
    onSwitch?.(() => {
      const current = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
      if (!current?.isFile() || current.ino !== written.ino || current.mtimeNs !== written.mtimeNs
        || fs.readFileSync(file, "utf8") !== next) return;
      writeFileAtomic(file, raw, { mode, renameOnly: true });
    });
  } catch {
    fs.rmSync(temp, { force: true });
    return "failed";
  }
  return "switched";
}

const MAX_TOKEN_BYTES = 256 * 1024;
let tokenFileEmailCache: { fingerprint: string; email: string | null } | null = null;

const EMAIL = /^[a-z0-9!#$%&'*+/=?^_{}|~-]+(?:\.[a-z0-9!#$%&'*+/=?^_{}|~-]+)*@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;

/** These are untrusted display labels, never evidence of account ownership. */
export function normalizeAntigravityEmail(value: unknown): string | null {
  const email = typeof value === "string" ? value.trim() : "";
  return email.length <= 254 && email.indexOf("@") <= 64 && EMAIL.test(email) ? email : null;
}

function jwtEmail(token: unknown): string | null {
  const payload = typeof token === "string" ? token.split(".")[1] : undefined;
  if (!payload) return null;
  const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { email?: unknown } | null;
  return normalizeAntigravityEmail(claims?.email);
}

/** agy can leave the old file behind when moving to the unified store. */
function currentTokenFile(homeDir?: string) {
  const files = ANTIGRAVITY_TOKEN_FILES.flatMap((name) => {
    const file = path.join(antigravityCliDir(homeDir), name);
    try {
      const stat = fs.statSync(file, { bigint: true });
      return stat.isFile() ? [{ file, stat }] : [];
    } catch {
      return [];
    }
  });
  const latest = files.sort((a, b) => Number(b.stat.mtimeNs - a.stat.mtimeNs))[0];
  if (!latest) return null;
  const { file, stat } = latest;
  return { file, size: stat.size, fingerprint: [file, stat.ino, stat.mtimeNs, stat.ctimeNs, stat.size].join(":") };
}

export function antigravityTokenFileFingerprint(): string | null {
  return currentTokenFile()?.fingerprint ?? null;
}

/** Read only a bounded file, retaining just the account label. */
export function readAntigravityTokenFileEmail(homeDir?: string): { exists: boolean; email: string | null } {
  const token = currentTokenFile(homeDir);
  if (!token) {
    tokenFileEmailCache = null;
    return { exists: false, email: null };
  }
  const { file, fingerprint, size } = token;
  if (tokenFileEmailCache?.fingerprint === fingerprint) return { exists: true, email: tokenFileEmailCache.email };
  if (size > MAX_TOKEN_BYTES) return { exists: true, email: null };
  let email: string | null = null;
  try {
    const fd = fs.openSync(file, "r");
    try {
      const buffer = Buffer.alloc(Number(size));
      const count = fs.readSync(fd, buffer, 0, buffer.length, 0);
      const parsed = JSON.parse(buffer.toString("utf8", 0, count)) as { id_token_email?: unknown; id_token?: unknown } | null;
      email = normalizeAntigravityEmail(parsed?.id_token_email) ?? jwtEmail(parsed?.id_token);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return { exists: true, email: null };
  }
  tokenFileEmailCache = { fingerprint, email };
  return { exists: true, email };
}

/** Drop the cached token-file address (an account switch: the next read parses the file again). */
export function clearAntigravityTokenFileEmailCache(): void {
  tokenFileEmailCache = null;
}

/** Forget the cached answers so the next status read after a sign-in is fresh. */
export function invalidateAntigravityAuthCache(): void {
  keyringCache = null;
  keyringInFlight = null;
  keyringGeneration += 1;
  tokenFileEmailCache = null;
}

export type AntigravityCredentialState = {
  authenticated: boolean;
  authUnknown?: boolean;
  verified: false;
  /** The method the CLI recorded, or null when it records none. */
  method: AntigravityAuthMethod | null;
  effectiveMethod: AntigravityAuthMethod | null;
};

export function effectiveAntigravityMethod(state: Pick<AntigravityCredentialState, "method" | "authenticated">): AntigravityAuthMethod | null {
  return state.method ?? (state.authenticated ? "oauth-personal" : null);
}

/**
 * Whether this machine has an Antigravity sign-in, from disk and the OS
 * keyring's item list. Never starts the agent.
 */
export async function inspectAntigravityCredentials(
  env: NodeJS.ProcessEnv = process.env,
  { cachedKeysOnly = false, homeDir, platform }: { cachedKeysOnly?: boolean; homeDir?: string; platform?: NodeJS.Platform } = {},
): Promise<AntigravityCredentialState> {
  const settings = readAntigravitySettings(env, homeDir);
  const method = settings.method;
  const result = (authenticated: boolean): AntigravityCredentialState => ({
    authenticated, verified: false, method, effectiveMethod: effectiveAntigravityMethod({ method, authenticated }),
  });
  const unknown = () => ({ ...result(false), authUnknown: true });
  const keyStatus = (provider: string) => {
    try {
      if (cachedKeysOnly) {
        const present = peekDefaultApiCredentialPresent(provider);
        return present === null ? unknown() : result(present);
      }
      if (getApiCredentialKey(provider)?.trim()) return result(true);
      const status = getApiKeyStoreStatus();
      return status.decryptionFailed || status.macosKeychainError || status.secureStorageChecking ? unknown() : result(false);
    } catch {
      return unknown();
    }
  };
  if (method === "gemini-api-key") {
    const ambient = Object.entries(env).some(([key, value]) => key.toUpperCase() === "GEMINI_API_KEY" && Boolean(value?.trim()));
    return ambient ? result(true) : keyStatus(ANTIGRAVITY_GEMINI_KEY_CREDENTIAL);
  }
  if (method === "agent-platform") {
    const has = (key: string) => Object.entries(env).some(([name, value]) => name.toUpperCase() === key && Boolean(value?.trim()));
    const saved = readAdeAntigravityAgentPlatformConfig(env);
    const project = has("GOOGLE_CLOUD_PROJECT") || Boolean(saved.project) || Boolean(settings.gcpProject);
    const location = has("GOOGLE_CLOUD_LOCATION") || Boolean(saved.location) || Boolean(settings.gcpLocation);
    return has("GOOGLE_API_KEY") || (project && location) ? result(true) : keyStatus(ANTIGRAVITY_AGENT_PLATFORM_KEY_CREDENTIAL);
  }
  // A Google-account or Gemini Enterprise sign-in: the CLI's file store, else its keyring item.
  if (currentTokenFile(homeDir)) return result(true);
  const status = await probeAntigravityKeyringStatus(env, platform);
  if (status === "unreadable") return unknown();
  if (status === "present") return result(true);
  if (method === null && !isAdeCloudComputer(env) && (!homeDir || homeDir === os.homedir()) && (cachedKeysOnly
    ? peekDefaultApiCredentialPresent(ANTIGRAVITY_GEMINI_KEY_CREDENTIAL) === true
    : storedAntigravityGeminiKey())) {
    return { ...result(true), effectiveMethod: "gemini-api-key" };
  }
  return result(false);
}
