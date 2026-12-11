import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { terminateProcessTree } from "../shared/processExecution";
import {
  APP_STORE_CONNECT_DEVICE_KEY,
  APP_STORE_CONNECT_VAULT_KEY,
  APP_STORE_CONNECT_VAULT_KIND,
  APP_STORE_CONNECT_VAULT_SCOPE,
  decodeAppStoreConnectVaultBundle,
  resolveAppStoreConnectTeam,
  type AppStoreConnectCheckFailure,
  type AppStoreConnectVaultBundle,
  type AppStoreConnectVaultCredential,
} from "../../../shared/appStoreConnect";
import { BRAND } from "../../../shared/brand";

/**
 * Running DAEX's own `asc` (rorkai/App-Store-Connect-CLI, pinned in the tools
 * manifest) with the account's App Store Connect key, for the brain's Apple
 * check and for `daex asc` (which finds the binary itself, `managedAsc.ts`).
 *
 * Each run gets the key in its environment and an empty config folder of its
 * own, removed when the run ends, so no key file, profile or keychain item is
 * ever written.
 */

export const ASC_TOOL = "asc";

/** Apple answers a warm check in about a second; a cold download is not counted. */
export const ASC_CHECK_TIMEOUT_MS = 25_000;

/**
 * Inherited variables that would pick another key or profile over ours: a
 * profile, a key file or base64 key, a bearer token (or its command), strict
 * auth, or ambient web-session credentials.
 */
const ASC_INHERITED_AUTH_ENV = /^ASC_(?:PROFILE|KEY_ID|KEY_TYPE|ISSUER_ID|PRIVATE_KEY(?:_PATH|_B64)?|BEARER_TOKEN(?:_COMMAND)?|STRICT_AUTH|WEB_(?:APPLE_ID|PASSWORD|SESSION|SESSION_CACHE_DIR|SESSION_CACHE_BACKEND|2FA_CODE_COMMAND|2FA_METHOD|2FA_PHONE_ID|SECURITY_KEY_PIN))$/;

/**
 * What every `asc` run gets, with or without a key: an empty throwaway config
 * and no keychain (no stored profile is read or written), and both telemetry
 * opt-outs. Verified against the real 7.17.0 binary.
 */
export function ascIsolationEnv(configPath: string): Record<string, string> {
  return {
    ASC_CONFIG_PATH: configPath,
    ASC_BYPASS_KEYCHAIN: "1",
    DO_NOT_TRACK: "1",
    ASC_TELEMETRY_DISABLED: "1",
  };
}

/**
 * Isolated environment for ephemeral Apple ID web-session onboarding:
 * never reads or writes the OS keychain or saved passwords, keeps web session
 * files strictly inside `sessionDir` (wiped in `finally`), and disables telemetry.
 */
export function ascWebIsolationEnv(
  base: NodeJS.ProcessEnv,
  sessionDir: string,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  for (const name of Object.keys(env)) {
    if (ASC_INHERITED_AUTH_ENV.test(name)) delete env[name];
  }
  return {
    ...env,
    ...ascIsolationEnv(path.join(sessionDir, "config.json")),
    ASC_WEB_DONT_STORE_PASSWORD: "1",
    ASC_WEB_SESSION_CACHE_BACKEND: "file",
    ASC_WEB_SESSION_CACHE_DIR: path.join(sessionDir, "web-cache"),
    ASC_WEB_NO_AUTO_LOGIN: "1",
    ASC_SPINNER_DISABLED: "1",
  };
}

/**
 * The parent's environment without any other key or profile, plus this key.
 * `ASC_PRIVATE_KEY` takes the PEM text itself (7.17.0 has no
 * `ASC_PRIVATE_KEY_B64`), so nothing reaches the disk.
 */
export function ascChildEnv(
  base: NodeJS.ProcessEnv,
  credential: AppStoreConnectVaultCredential,
  configPath: string,
): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  for (const name of Object.keys(env)) {
    if (ASC_INHERITED_AUTH_ENV.test(name)) delete env[name];
  }
  return {
    ...env,
    ...ascIsolationEnv(configPath),
    ASC_KEY_TYPE: "team",
    ASC_KEY_ID: credential.keyId,
    ASC_ISSUER_ID: credential.issuerId,
    ASC_PRIVATE_KEY: credential.privateKeyPem,
  };
}

/**
 * Subcommands that need the raw `.p8` key material locally (e.g., to hand an
 * ephemeral key to `xcodebuild -allowProvisioningUpdates`, sign builds, or
 * print a fresh token via `asc auth token`), plus web-session / non-REST flows.
 */
const ASC_COMMANDS_REQUIRING_RAW_KEY = new Set([
  "auth",
  "doctor",
  "xcode",
  "signing",
  "distribute",
  "publish",
  "notarization",
  "web",
  "storekit",
  "cloudkit",
  "ads",
  "workflow",
  "status",
]);

/**
 * Whether an `asc` command only performs standard App Store Connect REST API
 * requests and can run safely with a short-lived ES256 bearer token instead of
 * exposing the `.p8` private key in the child process environment.
 */
export function ascArgsSafeForBearerToken(args: readonly string[]): boolean {
  const firstCommand = args.find((arg) => arg && !arg.startsWith("-"))?.toLowerCase();
  if (!firstCommand) return false;
  if (ASC_COMMANDS_REQUIRING_RAW_KEY.has(firstCommand)) return false;
  // Long-running watch/wait commands may outlive a 10-minute JWT; let asc
  // re-sign automatically when polling or watching.
  if (args.some((arg) => arg === "--watch" || arg === "--wait" || arg === "--until")) return false;
  return true;
}

/**
 * Mints a short-lived App Store Connect ES256 JWT (default 10 minutes, max 20
 * minutes per Apple spec) in-process using Node's crypto module.
 */
export function mintAppStoreConnectJwt(
  credential: Pick<AppStoreConnectVaultCredential, "keyId" | "issuerId" | "privateKeyPem">,
  options?: { nowSec?: number; ttlSec?: number },
): string {
  const nowSec = options?.nowSec ?? Math.floor(Date.now() / 1000);
  const ttlSec = Math.max(60, Math.min(1200, options?.ttlSec ?? 600));
  const header = Buffer.from(JSON.stringify({ alg: "ES256", kid: credential.keyId, typ: "JWT" })).toString("base64url");
  const payload = Buffer.from(JSON.stringify({
    iss: credential.issuerId,
    iat: nowSec,
    exp: nowSec + ttlSec,
    aud: "appstoreconnect-v1",
  })).toString("base64url");
  const signingInput = `${header}.${payload}`;
  const signature = crypto
    .sign("sha256", Buffer.from(signingInput, "utf8"), {
      key: credential.privateKeyPem,
      dsaEncoding: "ieee-p1363",
    })
    .toString("base64url");
  return `${signingInput}.${signature}`;
}

/**
 * Quote a filesystem path for `sh -c` (POSIX single quotes) or `cmd.exe /c`
 * (Windows double quotes, rejecting control/quote characters).
 */
export function quotePathForAscShellCommand(filePath: string, platform: NodeJS.Platform = process.platform): string {
  if (platform === "win32") {
    if (/["\r\n%]/.test(filePath)) {
      throw new Error("Unsupported characters in temporary file path for Windows shell command.");
    }
    return `"${filePath}"`;
  }
  return `'${filePath.replace(/'/g, `'\\''`)}'`;
}

/**
 * Child environment using `ASC_BEARER_TOKEN_COMMAND` (a shell command that
 * prints a short-lived JWT minted in the parent and stored only in an
 * ephemeral 0600 file inside `configDir` that is wiped when the run ends).
 * Uses OS-native file printing (`cat` on POSIX, `type` on Windows) so it works
 * identically in Node, Electron, and standalone Node SEA builds without ever
 * exposing the `.p8` private key to the child process.
 */
export async function ascChildEnvWithBearerToken(
  base: NodeJS.ProcessEnv,
  credential: AppStoreConnectVaultCredential,
  configPath: string,
  platform: NodeJS.Platform = process.platform,
): Promise<NodeJS.ProcessEnv> {
  const configDir = path.dirname(configPath);
  const tokenPath = path.join(configDir, "bearer.jwt");
  if (platform === "win32" && /["\r\n%]/.test(tokenPath)) {
    // Rare Windows TEMP path with cmd-unsafe characters: fall back to direct env key.
    return ascChildEnv(base, credential, configPath);
  }
  const env: NodeJS.ProcessEnv = { ...base };
  for (const name of Object.keys(env)) {
    if (ASC_INHERITED_AUTH_ENV.test(name)) delete env[name];
  }
  const jwt = mintAppStoreConnectJwt(credential);
  await fs.promises.writeFile(tokenPath, jwt, { mode: 0o600 });
  const quotedPath = quotePathForAscShellCommand(tokenPath, platform);
  const bearerCommand = platform === "win32" ? `type ${quotedPath}` : `cat ${quotedPath}`;
  return {
    ...env,
    ...ascIsolationEnv(configPath),
    ASC_BEARER_TOKEN_COMMAND: bearerCommand,
  };
}

/** asc commands that read nothing from Apple: its version, and its help anywhere in the words. */
export function ascArgsNeedNoKey(args: readonly string[]): boolean {
  if (args.length === 0) return true;
  const first = args[0]!;
  if (first === "--version" || first === "-v" || first === "version" || first === "help") return true;
  return args.some((arg) => arg === "--help" || arg === "-h");
}

type Warn = (event: string, data?: Record<string, unknown>) => void;

/** An empty config folder for one run, removed after it whatever happens. */
export async function withAscConfigDir<T>(run: (configPath: string) => Promise<T>, warn?: Warn): Promise<T> {
  const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "daex-asc-"));
  try {
    return await run(path.join(dir, "config.json"));
  } finally {
    // It holds no key (the key is only in the run's environment); a folder
    // left behind (a Windows file still locked after a kill) is only noise.
    await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 3 }).catch((error: unknown) => {
      warn?.("app_store_connect.config_dir_cleanup_failed", { message: error instanceof Error ? error.message : String(error) });
    });
  }
}

/** Anything that looks like key, token, or Apple cookie material, out of a line before it is shown or logged. */
export function redactAscOutput(text: string): string {
  return text
    .replace(/-{5}BEGIN [A-Z ]*PRIVATE KEY-{5}[\s\S]*?(?:-{5}END [A-Z ]*PRIVATE KEY-{5}|$)/g, "[private key]")
    .replace(/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, "[jwt]")
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, "$1[redacted]")
    .replace(/\b((?:myacinfo|itctx|dqsid|acn01|DES[a-z0-9]+)=)[^\s;,'"]+/gi, "$1[redacted]")
    .replace(/[A-Za-z0-9+/]{60,}={0,2}/g, "[redacted]");
}

const OUTPUT_CAP = 64 * 1024;

/** Apple's answer to a failed check, in words a person can act on. */
export function describeAscCheckFailure(stderr: string, exitCode: number | null): AppStoreConnectCheckFailure {
  const text = redactAscOutput(stderr);
  if (/Authentication credentials are missing or invalid|NOT_AUTHORIZED|\b401\b|signed bearer token/i.test(text)) {
    return {
      kind: "rejected",
      message: "Apple did not accept this key. Check that the Key ID matches the .p8 file, that the Issuer ID is your team's, and that the key is not revoked.",
    };
  }
  if (/FORBIDDEN|\b403\b/i.test(text) && /agreement|contract|license|program license|terms/i.test(text)) {
    return {
      kind: "forbidden",
      message: "Accept your updated Apple Developer Program agreement in App Store Connect (Account Holder required).",
    };
  }
  if (/FORBIDDEN|\b403\b|does not allow|not allowed|insufficient/i.test(text)) {
    return {
      kind: "forbidden",
      message: "Apple accepted the key but refused the request. Give the key the Admin role in App Store Connect › Users and Access › Integrations, or check that your team membership is active.",
    };
  }
  if (/invalid private key|invalid PEM|ASC_KEY_TYPE must be|private key environment/i.test(text)) {
    return { kind: "invalid", message: "asc could not read this .p8 key. Download the key from App Store Connect again." };
  }
  if (/request failed|dial tcp|no such host|connection refused|connection reset|TLS handshake|proxyconnect|i\/o timeout|deadline exceeded|\b50[234]\b|Service Unavailable|EOF/i.test(text)) {
    return {
      kind: "network",
      message: "Could not reach Apple. Check this computer's internet connection, then try again. If it keeps failing, Apple's servers may be down.",
    };
  }
  const firstLine = text.split("\n").map((line) => line.replace(/^Error:\s*/, "").trim()).find(Boolean);
  return {
    kind: "unavailable",
    message: firstLine
      ? `App Store Connect check failed: ${firstLine.slice(0, 240)}`
      : `App Store Connect check failed (asc exit ${exitCode ?? "unknown"}). Try again.`,
  };
}

export type AscCheckResult = { ok: true; appsCount?: number | null } | { ok: false; failure: AppStoreConnectCheckFailure };

function parseAppsCount(stdout: string): number | null {
  try {
    const parsed = JSON.parse(stdout) as { meta?: { paging?: { total?: unknown } }; data?: unknown[] };
    if (typeof parsed?.meta?.paging?.total === "number" && Number.isFinite(parsed.meta.paging.total)) {
      return parsed.meta.paging.total;
    }
    if (Array.isArray(parsed?.data)) return parsed.data.length;
  } catch {
    // Ignore non-JSON or truncated output; the exit code is the source of truth.
  }
  return null;
}

/**
 * One real request to Apple with the key: list at most one app. `asc auth
 * status --validate` checks only stored profiles, never keys handed in
 * through the environment, so it cannot be the check. A key of any role can
 * list apps; Apple answers 401 for a wrong Key ID, Issuer ID or a revoked key.
 */
export async function checkAscCredential(
  credential: AppStoreConnectVaultCredential,
  options: { binaryPath: string; timeoutMs?: number; env?: NodeJS.ProcessEnv; warn?: Warn },
): Promise<AscCheckResult> {
  const timeoutMs = options.timeoutMs ?? ASC_CHECK_TIMEOUT_MS;
  return await withAscConfigDir(async (configPath) => await new Promise<AscCheckResult>((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (result: AscCheckResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const child = spawn(options.binaryPath, ["apps", "list", "--limit", "1", "--output", "json"], {
      env: {
        ...ascChildEnv(options.env ?? process.env, credential, configPath),
        // asc's own limits stay under ours, so its answer arrives first.
        ASC_TIMEOUT: `${Math.max(5, Math.floor(timeoutMs / 1000) - 5)}s`,
        ASC_MAX_RETRIES: "1",
        ASC_SPINNER_DISABLED: "1",
      },
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    const timer = setTimeout(() => {
      terminateProcessTree(child);
      finish({
        ok: false,
        failure: {
          kind: "timeout",
          message: `Apple did not answer in ${Math.round(timeoutMs / 1000)} seconds. Check this computer's internet connection, then try again.`,
        },
      });
    }, timeoutMs);
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      if (stdout.length < OUTPUT_CAP) stdout += chunk;
    });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      if (stderr.length < OUTPUT_CAP) stderr += chunk;
    });
    child.on("error", (error) => {
      finish({
        ok: false,
        failure: { kind: "unavailable", message: `${BRAND.NAME} could not start asc: ${error.message}` },
      });
    });
    child.on("close", (code) => {
      finish(code === 0 ? { ok: true, appsCount: parseAppsCount(stdout) } : { ok: false, failure: describeAscCheckFailure(stderr, code) });
    });
  }), options.warn);
}

/** A vault row as this module reads it. */
export type AppStoreConnectVaultRow = { kind: string; key: string; withheld?: true; deleted?: boolean; revision?: string };

/** The minimum of the account vault store this module reads. */
export type AppStoreConnectVaultReader = {
  get(scope: string, kind: typeof APP_STORE_CONNECT_VAULT_KIND, key: string): string | null;
  list(scope?: string): ReadonlyArray<AppStoreConnectVaultRow>;
};

/** The minimum of the machine's encrypted credential file this module reads. */
export type AppStoreConnectDeviceReader = { getSync(key: string): string | null };

/** The account's App Store Connect row, unless it was deleted. */
export function findAppStoreConnectVaultRow<Row extends AppStoreConnectVaultRow>(rows: ReadonlyArray<Row>): Row | null {
  return rows.find((item) => item.kind === APP_STORE_CONNECT_VAULT_KIND && item.key === APP_STORE_CONNECT_VAULT_KEY && item.deleted !== true) ?? null;
}

export type AppStoreConnectBundleHere =
  | { state: "ready"; bundle: AppStoreConnectVaultBundle; storage: "account" | "device" }
  | { state: "off_here" }
  | { state: "missing" };

export type AppStoreConnectCredentialHere =
  | { state: "ready"; credential: AppStoreConnectVaultCredential; storage: "account" | "device" }
  | { state: "unknown_team"; selector: string; ambiguous: boolean; available: string[] }
  | { state: "off_here" }
  | { state: "missing" };

/** Reads the full multi-team (or legacy single-key) bundle this computer may use. */
export function readAppStoreConnectBundleHere(args: {
  vault: AppStoreConnectVaultReader | null;
  device: AppStoreConnectDeviceReader | null;
  row?: AppStoreConnectVaultRow | null;
  warn?: Warn;
}): AppStoreConnectBundleHere {
  const vault = args.vault;
  if (vault) {
    const row = args.row !== undefined ? args.row : findAppStoreConnectVaultRow(vault.list(APP_STORE_CONNECT_VAULT_SCOPE));
    if (row?.withheld) return { state: "off_here" };
    const bundle = decodeAppStoreConnectVaultBundle(
      vault.get(APP_STORE_CONNECT_VAULT_SCOPE, APP_STORE_CONNECT_VAULT_KIND, APP_STORE_CONNECT_VAULT_KEY),
    );
    if (bundle) return { state: "ready", bundle, storage: "account" };
    // The account has a key this computer cannot read: never an older copy saved here instead.
    if (row) return { state: "missing" };
  }
  let deviceRaw: string | null = null;
  try {
    deviceRaw = args.device?.getSync(APP_STORE_CONNECT_DEVICE_KEY) ?? null;
  } catch (error) {
    // An unreadable credential file reads as "not connected" here; the warning says why.
    args.warn?.("app_store_connect.device_read_failed", { message: error instanceof Error ? error.message : String(error) });
  }
  const device = decodeAppStoreConnectVaultBundle(deviceRaw);
  return device ? { state: "ready", bundle: device, storage: "device" } : { state: "missing" };
}

/**
 * The key this computer may use: the account's, unless the account keeps it
 * off this computer (then never a copy saved here earlier); else one saved
 * here while signed out. Supports optional `teamSelector` and `projectKeys`
 * when multiple teams are connected.
 */
export function readAppStoreConnectCredentialHere(args: {
  vault: AppStoreConnectVaultReader | null;
  device: AppStoreConnectDeviceReader | null;
  row?: AppStoreConnectVaultRow | null;
  teamSelector?: string | null;
  projectKeys?: readonly string[];
  warn?: Warn;
}): AppStoreConnectCredentialHere {
  const here = readAppStoreConnectBundleHere(args);
  if (here.state !== "ready") return here;
  const resolved = resolveAppStoreConnectTeam(here.bundle, {
    teamSelector: args.teamSelector,
    projectKeys: args.projectKeys,
  });
  if (!resolved.ok) {
    return {
      state: "unknown_team",
      selector: args.teamSelector?.trim() ?? "",
      ambiguous: resolved.reason === "ambiguous",
      available: resolved.matches.map((team) =>
        team.teamName ? `${team.teamName} (${team.keyId})` : `${team.keyId} (${team.issuerId})`),
    };
  }
  return { state: "ready", credential: resolved.team, storage: here.storage };
}
