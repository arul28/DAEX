/**
 * What ADE knows about an Antigravity sign-in without starting the agent.
 *
 * The agy CLI (`agy acp` for chats, the TUI for terminals) keeps its state in
 * `<home>/.gemini/antigravity-cli/` whatever GEMINI_HOME says. The CLI writes
 * there; ADE writes one value only, on the person's own Google sign-in
 * (`pointAntigravitySettingsAtGoogle`):
 *
 *   settings.json             the CLI's settings (the recorded sign-in
 *                             method, when it keeps one)
 *   antigravity-oauth-token   the Google sign-in, when the CLI uses its file
 *                             store: no working OS keyring, a slow one, or a
 *                             container or WSL (verified, agy 1.5.6 on Linux)
 *
 * Otherwise the Google sign-in is in the OS keyring (zalando go-keyring):
 * service `gemini`, user `antigravity` (verified on Linux Secret Service). That
 * is the Keychain item `-s gemini -a antigravity` on macOS and the generic
 * credential `gemini:antigravity` in Windows Credential Manager. The status
 * check asks only whether that item exists, never for its secret: `security
 * find-generic-password` without `-w`, `cmdkey /list:<target>`, and Secret
 * Service `SearchItems`. Each answer is cached, and none runs synchronously.
 *
 * The status is a heuristic, like every ACP disk check (`verified: false`).
 * Only opening a session asks agy itself; the ACP auth probe does that once the pin is on disk.
 */

import { execFile } from "node:child_process";
import { execFileOffThread, offThreadSpawnEnabled, spawnOffThread } from "../shared/offThreadSpawn";
import fs from "node:fs";
// Default import (not named destructuring) so vi.spyOn(os, "homedir") intercepts reads.
import os from "node:os";
import path from "node:path";
import {
  ANTIGRAVITY_AUTH_METHODS,
  type AntigravityAuthMethod,
  type AntigravityAgentPlatformConfig,
} from "../../../shared/types/config";
import { getApiCredentialKey } from "./apiKeyStore";
import { resolveDefaultAdeHome } from "../../../shared/adeDirNames";
import { windowsPowerShellCommand } from "../shared/processExecution";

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
export const ANTIGRAVITY_GEMINI_KEY_CREDENTIAL = "antigravity-gemini";
export const ANTIGRAVITY_AGENT_PLATFORM_KEY_CREDENTIAL = "antigravity-agent-platform";

/**
 * The CLI's OS keyring item (go-keyring service and user). One item holds the
 * Google sign-in whichever Google method made it.
 */
export const ANTIGRAVITY_KEYCHAIN_SERVICE = "gemini";
export const ANTIGRAVITY_KEYRING_USER = "antigravity";
/** Kept for the sign-in sync's slot API: both Google methods share the one item. */
export const ANTIGRAVITY_KEYCHAIN_ACCOUNT: Readonly<Partial<Record<AntigravityAuthMethod, string>>> = {
  "oauth-personal": ANTIGRAVITY_KEYRING_USER,
  "oauth-business": ANTIGRAVITY_KEYRING_USER,
};

export function isAntigravityAuthMethod(value: unknown): value is AntigravityAuthMethod {
  return typeof value === "string" && (ANTIGRAVITY_AUTH_METHODS as readonly string[]).includes(value);
}

/** The CLI's own directory. GEMINI_HOME does not move it. */
export function antigravityCliDir(): string {
  return path.join(os.homedir(), ".gemini", "antigravity-cli");
}

/** The CLI's file store for the Google sign-in (used when no OS keyring works). */
export const ANTIGRAVITY_TOKEN_FILE = "antigravity-oauth-token";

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
let settingsCache: { file: string; mtimeMs: number; size: number; value: SettingsRead } | null = null;

/**
 * `auth.type` and the `gcp` block from the agent's settings.json. Synchronous
 * and cached on the file's mtime, because spawn plans read it: one `stat` per
 * call, one read per change.
 */
export function readAntigravitySettings(_env: NodeJS.ProcessEnv = process.env): SettingsRead {
  const file = path.join(antigravityCliDir(), "settings.json");
  const empty: SettingsRead = { method: null, gcpProject: null, gcpLocation: null };
  let stat: fs.Stats;
  try {
    stat = fs.statSync(file);
  } catch {
    return empty;
  }
  if (settingsCache && settingsCache.file === file && settingsCache.mtimeMs === stat.mtimeMs && settingsCache.size === stat.size) {
    return settingsCache.value;
  }
  let value = empty;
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
    value = {
      method: isAntigravityAuthMethod(method) ? method : null,
      gcpProject: typeof parsed?.gcp?.project === "string" && parsed.gcp.project.trim() ? parsed.gcp.project.trim() : null,
      gcpLocation: typeof parsed?.gcp?.location === "string" && parsed.gcp.location.trim() ? parsed.gcp.location.trim() : null,
    };
  } catch {
    value = empty;
  }
  settingsCache = { file, mtimeMs: stat.mtimeMs, size: stat.size, value };
  return value;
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
 * - Gemini API key: GEMINI_API_KEY from ADE's key store, else the machine's.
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
    const key = storedAntigravityGeminiKey() ?? ambient("GEMINI_API_KEY");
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
/** `present: null`: the check itself failed (timeout, missing command), so nobody knows. */
/** `quiet`: agy reads the item without the OS asking the person (an unlocked Linux keyring; always on macOS and Windows). */
let keyringCache: { at: number; ttlMs: number; present: boolean | null; createdAtMs: number | null; quiet: boolean } | null = null;
let keyringInFlight: Promise<boolean> | null = null;
/** Bumped when the cache is dropped: a check started before then must not refill it. */
let keyringGeneration = 0;

/**
 * `notFoundExit`: the exit code that means "no such item" (macOS `security`
 * exits 44, errSecItemNotFound). Any other failure is unknown, never absent:
 * an absent answer can let ADE drop a copied login from the account.
 */
type PresenceProbe = {
  command: string;
  args: string[];
  present: (stdout: string) => boolean;
  notFoundExit?: number;
  /** When the item was created, from the same attribute-only answer (macOS `cdat`); null when it does not say. */
  createdAtMs?: (stdout: string) => number | null;
  /** Whether reading the item would ask the person nothing; left out: it never asks. */
  quiet?: (stdout: string) => boolean;
};

/**
 * Secret Service `SearchItems` answers `(unlocked, locked)`. An item in the
 * first list reads without an unlock prompt; one in the second makes the
 * keyring ask for its password first.
 */
function secretServiceItemUnlocked(stdout: string): boolean {
  const unlocked = /^\s*\(\s*(?:@ao\s*)?\[([^\]]*)\]/.exec(stdout)?.[1] ?? "";
  return unlocked.includes("/org/freedesktop/secrets/");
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
function keyringPresenceProbe(platform: NodeJS.Platform, env: NodeJS.ProcessEnv): PresenceProbe | null {
  const target = `${ANTIGRAVITY_KEYCHAIN_SERVICE}:${ANTIGRAVITY_KEYRING_USER}`;
  if (platform === "darwin") {
    return {
      command: "/usr/bin/security",
      args: ["find-generic-password", "-s", ANTIGRAVITY_KEYCHAIN_SERVICE, "-a", ANTIGRAVITY_KEYRING_USER],
      present: () => true,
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
      present: (stdout) => hasWindowsCmdkeyTarget(stdout, target),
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
        `{'service': '${ANTIGRAVITY_KEYCHAIN_SERVICE}', 'username': '${ANTIGRAVITY_KEYRING_USER}'}`,
      ],
      present: (stdout) => stdout.includes("objectpath"),
      quiet: secretServiceItemUnlocked,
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

/** True when the OS keyring holds the CLI's sign-in item. Attributes only; cached. */
export function antigravityKeyringItemExists(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
  if (keyringCache && Date.now() - keyringCache.at < keyringCache.ttlMs) return Promise.resolve(keyringCache.present === true);
  if (keyringInFlight) return keyringInFlight;
  const probe = keyringPresenceProbe(platform, env);
  if (!probe) {
    // No keyring probe is available here (e.g. headless Linux with neither
    // DBUS_SESSION_BUS_ADDRESS nor $XDG_RUNTIME_DIR/bus). Cache `present: null`
    // (unknown, never absent) so capture never deletes an Allowed keyring copy.
    keyringCache = { at: Date.now(), ttlMs: KEYRING_CACHE_MS, present: null, createdAtMs: null, quiet: false };
    return Promise.resolve(false);
  }
  const generation = keyringGeneration;
  // One answer, from either spawn path: cached unless a sign-in or sign-out started a new generation meanwhile.
  // A failed probe is "absent" only on the store's own not-found exit; else unknown.
  const settle = (stdout: string, failed: boolean, exitCode: number | string | null | undefined, timedOut: boolean): boolean => {
    const present = !failed ? probe.present(stdout)
      : probe.notFoundExit !== undefined && exitCode === probe.notFoundExit ? false
        : null;
    const createdAtMs = present === true ? probe.createdAtMs?.(stdout) ?? null : null;
    const quiet = present === true && (probe.quiet?.(stdout) ?? true);
    if (generation === keyringGeneration) {
      keyringCache = { at: Date.now(), ttlMs: timedOut ? KEYRING_TIMEOUT_CACHE_MS : KEYRING_CACHE_MS, present, createdAtMs, quiet };
      keyringInFlight = null;
    }
    return present === true;
  };
  const asked = offThreadSpawnEnabled()
    ? execFileOffThread(probe.command, probe.args, { timeoutMs: 2_000, maxBuffer: 512 * 1024, env }).then((result) =>
        settle(result.stdout, Boolean(result.error) || (result.exitCode !== null && result.exitCode !== 0), result.exitCode, result.timedOut === true))
    : new Promise<boolean>((resolve) => {
        execFile(probe.command, probe.args, { timeout: 2_000, windowsHide: true, maxBuffer: 512 * 1024, env }, (error, stdout) => {
          resolve(settle(String(stdout ?? ""), Boolean(error), error?.code, Boolean(error?.killed)));
        });
      });
  keyringInFlight = asked;
  return asked;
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
  const run = (args: string[]) => {
    if (offThreadSpawnEnabled()) {
      return execFileOffThread(probe.command, args, { timeoutMs: 10_000, maxBuffer: 64 * 1024 }).then((result) => {
        if (result.error) throw result.error;
        if (result.exitCode !== 0) throw new Error(result.stderr.trim() || `${probe.command} exited ${result.exitCode ?? "null"}`);
        return result.stdout;
      });
    }
    return new Promise<string>((resolve, reject) => {
      execFile(probe.command, args, { timeout: 10_000, windowsHide: true, maxBuffer: 64 * 1024 }, (error, stdout) => (error ? reject(error) : resolve(String(stdout ?? ""))));
    });
  };
  try {
    if (platform === "darwin") await run(["delete-generic-password", ...probe.args.slice(1)]);
    else if (platform === "win32") {
      const target = `${ANTIGRAVITY_KEYCHAIN_SERVICE}:${ANTIGRAVITY_KEYRING_USER}`;
      const deleted = await deleteWindowsGenericCredential(target, platform);
      if (!deleted) {
        // Fallback when PowerShell P/Invoke is blocked: go-keyring writes CRED_TYPE_GENERIC,
        // which cmdkey exposes as `LegacyGeneric:target=<target>`.
        await run([`/delete:LegacyGeneric:target=${target}`]).catch(() => undefined);
        await run([`/delete:${target}`]).catch(() => undefined);
      }
    } else {
      for (const [, item] of (await run(probe.args)).matchAll(/'(\/org\/freedesktop\/secrets\/[^']+)'/g)) {
        await run(["call", "--session", "--dest", "org.freedesktop.secrets", "--object-path", item!, "--method", "org.freedesktop.Secret.Item.Delete"]);
      }
    }
  } finally {
    invalidateAntigravityAuthCache();
  }
  // A command that found nothing to delete can succeed too.
  if (await antigravityKeyringItemExists(env, platform)) throw new Error("Antigravity's sign-in is still in the keyring.");
}

/**
 * When the keyring item was created, from the last attribute-only check
 * (macOS only; null elsewhere, before the first check, and when it failed).
 */
export function peekAntigravityKeyringCreatedAtMs(): number | null {
  return keyringCache?.present === true ? keyringCache.createdAtMs : null;
}

/** Changes whenever the cached answers are dropped (a sign-in or sign-out here): a cache keyed by it starts over. */
export function antigravityAuthGeneration(): number {
  return keyringGeneration;
}

/** The last keyring answer, without asking again: null before the first, and when the check failed. */
export function peekAntigravityKeyringPresent(): boolean | null {
  return keyringCache ? keyringCache.present : null;
}

/**
 * The keyring holds the item, and agy can read it without the OS asking the
 * person anything: macOS and Windows, or a Linux keyring that is unlocked.
 * An answer past its time is checked again first (attributes only, never a
 * prompt): a keyring locked since then must not be read. `fresh`: just before
 * agy reads it, a Linux keyring's lock is checked again even within that time.
 */
export async function antigravityKeyringReadsQuietly({ fresh = false }: { fresh?: boolean } = {}): Promise<boolean> {
  if (fresh && process.platform === "linux" && keyringCache && !keyringInFlight) keyringCache = { ...keyringCache, at: 0 };
  await antigravityKeyringItemExists();
  return keyringCache?.present === true && keyringCache.quiet;
}

/** The settings value of a key method, as agy or a user may have written it. */
const KEY_METHOD_SETTING = /("auth"\s*:\s*\{[^{}]*?"type"\s*:\s*")(gemini-api-key|agent-platform|vertex-ai)(")/;

/**
 * After a Google-account sign-in: when agy's settings still name a key method
 * from an earlier sign-in, agy ignores the new login and answers
 * "Authentication required" (verified 1.5.6; `agy acp --login` leaves the
 * setting as it was). The person's own Google sign-in is the one time ADE
 * writes agy's settings, and it changes only that value to `oauth-personal`;
 * every other byte of the file stays.
 *
 * - "unchanged": no settings file, or it names no key method.
 * - "switched": the value now reads `oauth-personal`.
 * - "failed": it names a key method ADE could not rewrite in place (an
 *   unusual layout, or the file could not be written).
 * - "model-provider": it sets `modelProvider: "gemini"`, which outranks any
 *   sign-in. That is the person's choice of backend, not a leftover, so ADE
 *   leaves it and says so.
 */
export function pointAntigravitySettingsAtGoogle(): "unchanged" | "switched" | "failed" | "model-provider" {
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
  settingsCache = null;
  const method = readAntigravitySettings().method;
  if (method !== "gemini-api-key" && method !== "agent-platform") return "unchanged";
  if (!KEY_METHOD_SETTING.test(raw)) return "failed";
  const next = raw.replace(KEY_METHOD_SETTING, "$1oauth-personal$3");
  const temp = `${file}.ade-${process.pid}.tmp`;
  try {
    const mode = fs.statSync(file).mode & 0o777;
    fs.writeFileSync(temp, next, { mode });
    fs.renameSync(temp, file);
  } catch {
    fs.rmSync(temp, { force: true });
    return "failed";
  }
  settingsCache = null;
  return "switched";
}

/** The email in the CLI's token file, kept per (mtime, size); never the token itself. */
let tokenFileEmailCache: { file: string; mtimeMs: number; size: number; email: string | null } | null = null;

/** The `email` claim of a JWT's payload, without checking its signature (a label, not a credential). */
function jwtEmail(token: unknown): string | null {
  const payload = typeof token === "string" ? token.split(".")[1] : undefined;
  if (!payload) return null;
  try {
    const claims = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")) as { email?: unknown } | null;
    return typeof claims?.email === "string" && claims.email.trim() ? claims.email.trim() : null;
  } catch {
    return null;
  }
}

/**
 * The Google address of the CLI's file-store sign-in (`{ exists, email }`):
 * `id_token_email` (agy on Windows), else the `email` claim of its `id_token`
 * (macOS and Linux). A single plain file stat/read, never the keyring. Only
 * the address is kept, cached on the file's mtime and size; the parsed token
 * goes out of scope here and is never logged.
 */
export function readAntigravityTokenFileEmail(): { exists: boolean; email: string | null } {
  const file = path.join(antigravityCliDir(), ANTIGRAVITY_TOKEN_FILE);
  let stat: fs.Stats;
  try {
    stat = fs.statSync(file);
  } catch {
    tokenFileEmailCache = null;
    return { exists: false, email: null };
  }
  if (tokenFileEmailCache && tokenFileEmailCache.file === file
    && tokenFileEmailCache.mtimeMs === stat.mtimeMs && tokenFileEmailCache.size === stat.size) {
    return { exists: true, email: tokenFileEmailCache.email };
  }
  let email: string | null = null;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8")) as { id_token_email?: unknown; id_token?: unknown } | null;
    const direct = typeof parsed?.id_token_email === "string" ? parsed.id_token_email.trim() : "";
    email = direct || jwtEmail(parsed?.id_token);
  } catch {
    email = null;
  }
  tokenFileEmailCache = { file, mtimeMs: stat.mtimeMs, size: stat.size, email };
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
  settingsCache = null;
  tokenFileEmailCache = null;
}

export type AntigravityCredentialState = {
  authenticated: boolean;
  verified: false;
  /** The method the CLI recorded, or null when it records none. */
  method: AntigravityAuthMethod | null;
};

/**
 * Whether this machine has an Antigravity sign-in, from disk and the OS
 * keyring's item list. Never starts the agent.
 */
export async function inspectAntigravityCredentials(
  env: NodeJS.ProcessEnv = process.env,
): Promise<AntigravityCredentialState> {
  const settings = readAntigravitySettings(env);
  const method = settings.method;
  const result = (authenticated: boolean): AntigravityCredentialState => ({ authenticated, verified: false, method });
  if (method === "gemini-api-key") {
    const ambient = Object.entries(env).some(([key, value]) => key.toUpperCase() === "GEMINI_API_KEY" && Boolean(value?.trim()));
    return result(Boolean(storedAntigravityGeminiKey()) || ambient);
  }
  if (method === "agent-platform") {
    const has = (key: string) => Object.entries(env).some(([name, value]) => name.toUpperCase() === key && Boolean(value?.trim()));
    const saved = readAdeAntigravityAgentPlatformConfig(env);
    const project = has("GOOGLE_CLOUD_PROJECT") || Boolean(saved.project) || Boolean(settings.gcpProject);
    const location = has("GOOGLE_CLOUD_LOCATION") || Boolean(saved.location) || Boolean(settings.gcpLocation);
    return result(Boolean(storedAntigravityAgentPlatformKey()) || has("GOOGLE_API_KEY") || (project && location));
  }
  // A Google-account or Gemini Enterprise sign-in: the CLI's file store, else its keyring item.
  if (fs.existsSync(path.join(antigravityCliDir(), ANTIGRAVITY_TOKEN_FILE))) return result(true);
  return result(await antigravityKeyringItemExists(env));
}
