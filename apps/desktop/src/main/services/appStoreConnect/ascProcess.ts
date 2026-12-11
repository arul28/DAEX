import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  APP_STORE_CONNECT_DEVICE_KEY,
  APP_STORE_CONNECT_VAULT_KEY,
  APP_STORE_CONNECT_VAULT_KIND,
  APP_STORE_CONNECT_VAULT_SCOPE,
  decodeAppStoreConnectCredential,
  type AppStoreConnectCheckFailure,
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
 * auth.
 */
const ASC_INHERITED_AUTH_ENV = /^ASC_(?:PROFILE|PRIVATE_KEY_(?:PATH|B64)|BEARER_TOKEN(?:_COMMAND)?|STRICT_AUTH)$/;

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

/** Anything that looks like key material, out of a line before it is shown or logged. */
export function redactAscOutput(text: string): string {
  return text
    .replace(/-{5}BEGIN [A-Z ]*PRIVATE KEY-{5}[\s\S]*?(?:-{5}END [A-Z ]*PRIVATE KEY-{5}|$)/g, "[private key]")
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

export type AscCheckResult = { ok: true } | { ok: false; failure: AppStoreConnectCheckFailure };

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
      stdio: ["ignore", "ignore", "pipe"],
      windowsHide: true,
    });
    const timer = setTimeout(() => {
      child.kill();
      finish({
        ok: false,
        failure: {
          kind: "timeout",
          message: `Apple did not answer in ${Math.round(timeoutMs / 1000)} seconds. Check this computer's internet connection, then try again.`,
        },
      });
    }, timeoutMs);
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
      finish(code === 0 ? { ok: true } : { ok: false, failure: describeAscCheckFailure(stderr, code) });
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

export type AppStoreConnectCredentialHere =
  | { state: "ready"; credential: AppStoreConnectVaultCredential; storage: "account" | "device" }
  | { state: "off_here" }
  | { state: "missing" };

/**
 * The key this computer may use: the account's, unless the account keeps it
 * off this computer (then never a copy saved here earlier); else one saved
 * here while signed out. `row` is the vault row when the caller already read it.
 */
export function readAppStoreConnectCredentialHere(args: {
  vault: AppStoreConnectVaultReader | null;
  device: AppStoreConnectDeviceReader | null;
  row?: AppStoreConnectVaultRow | null;
  warn?: Warn;
}): AppStoreConnectCredentialHere {
  const vault = args.vault;
  if (vault) {
    const row = args.row !== undefined ? args.row : findAppStoreConnectVaultRow(vault.list(APP_STORE_CONNECT_VAULT_SCOPE));
    if (row?.withheld) return { state: "off_here" };
    const credential = decodeAppStoreConnectCredential(
      vault.get(APP_STORE_CONNECT_VAULT_SCOPE, APP_STORE_CONNECT_VAULT_KIND, APP_STORE_CONNECT_VAULT_KEY),
    );
    if (credential) return { state: "ready", credential, storage: "account" };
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
  const device = decodeAppStoreConnectCredential(deviceRaw);
  return device ? { state: "ready", credential: device, storage: "device" } : { state: "missing" };
}
