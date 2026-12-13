import { spawn, type ChildProcess } from "node:child_process";
import crypto, { randomBytes } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { isEmbeddedAdeRuntime, terminateProcessTreeAsync, windowsPowerShellCommand } from "../shared/processExecution";
import {
  APP_STORE_CONNECT_DEVICE_KEY,
  APP_STORE_CONNECT_TEAMS_DEVICE_KEY,
  APP_STORE_CONNECT_TEAMS_VAULT_KEY,
  APP_STORE_CONNECT_VAULT_KEY,
  APP_STORE_CONNECT_VAULT_KIND,
  APP_STORE_CONNECT_VAULT_SCOPE,
  decodeAppStoreConnectTeamsAddon,
  decodeAppStoreConnectVaultBundle,
  mergeAppStoreConnectVaultParts,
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
 * Inherited variables that would pick another key, profile, broker, or web
 * session over ours (including all `ASC_WEB_*` variables such as
 * `ASC_WEB_BROKER_URL`, `ASC_WEB_BROKER_TOKEN`, and `ASC_WEB_SESSION_CACHE`).
 * Matched case-insensitively because Windows env vars are case-insensitive,
 * while preserving non-auth convenience vars like `ASC_APP_ID`.
 */
const ASC_INHERITED_AUTH_ENV = /^ASC_(?:PROFILE|KEY_ID|KEY_TYPE|ISSUER_ID|PRIVATE_KEY(?:_PATH|_B64)?|BEARER_TOKEN(?:_COMMAND)?|STRICT_AUTH|CONFIG_PATH|BYPASS_KEYCHAIN|TELEMETRY_DISABLED|WEB_.*)$/i;

/**
 * Strip inherited ASC auth/config variables case-insensitively along with any
 * casing variant of keys in `overrides`, then apply `overrides`.
 */
export function stripAscEnvVars(
  base: NodeJS.ProcessEnv,
  overrides: Record<string, string | undefined>,
): NodeJS.ProcessEnv {
  const overrideUpper = new Set(Object.keys(overrides).map((k) => k.toUpperCase()));
  const env: NodeJS.ProcessEnv = {};
  for (const [name, value] of Object.entries(base)) {
    const upper = name.toUpperCase();
    if (ASC_INHERITED_AUTH_ENV.test(upper)) continue;
    if (overrideUpper.has(upper)) continue;
    env[name] = value;
  }
  for (const [name, value] of Object.entries(overrides)) {
    if (value !== undefined) env[name] = value;
  }
  return env;
}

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
  return stripAscEnvVars(base, {
    ...ascIsolationEnv(path.join(sessionDir, "config.json")),
    ASC_WEB_DONT_STORE_PASSWORD: "1",
    ASC_WEB_SESSION_CACHE_BACKEND: "file",
    ASC_WEB_SESSION_CACHE_DIR: path.join(sessionDir, "web-cache"),
    ASC_WEB_NO_AUTO_LOGIN: "1",
    ASC_SPINNER_DISABLED: "1",
  });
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
  return stripAscEnvVars(base, {
    ...ascIsolationEnv(configPath),
    ASC_KEY_TYPE: "team",
    ASC_KEY_ID: credential.keyId,
    ASC_ISSUER_ID: credential.issuerId,
    ASC_PRIVATE_KEY: credential.privateKeyPem,
  });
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
  const jwt = mintAppStoreConnectJwt(credential);
  await fs.promises.writeFile(tokenPath, jwt, { mode: 0o600 });
  const quotedPath = quotePathForAscShellCommand(tokenPath, platform);
  const bearerCommand = platform === "win32" ? `type ${quotedPath}` : `cat ${quotedPath}`;
  return stripAscEnvVars(base, {
    ...ascIsolationEnv(configPath),
    ASC_BEARER_TOKEN_COMMAND: bearerCommand,
  });
}

/**
 * Build a cross-platform command + env pair for `asc` shell hooks
 * (`ASC_BEARER_TOKEN_COMMAND` and `--two-factor-code-command`).
 *
 * On POSIX, `asc 7.17.0` executes `/bin/sh -c <command>` so single-quoted
 * paths work directly.
 *
 * On Windows, `asc 7.17.0` executes `cmd /d /s /c <command>` via Go's
 * `exec.CommandContext`, which applies `syscall.EscapeArg` (turning inner `"`
 * into `\"`, which `cmd.exe` does NOT unescape). To stay 100% immune to spaces,
 * `&`, `%`, and quoting under Go's launcher, the Windows command uses
 * `powershell.exe -NoProfile -NonInteractive -EncodedCommand <utf16le-base64>`
 * containing ZERO quotes or paths, while the actual paths ride safely in
 * dedicated `DAEX_ASC_HELPER_*` environment variables and the loopback token
 * stays inside the `0o600` helper/config file (never in argv).
 */
export function buildAscLoopbackHelperCommand(options: {
  helperPath: string;
  embedded: boolean;
  envPrefix: string;
  platform?: NodeJS.Platform;
  nodeExecPath?: string;
}): { command: string; env: Record<string, string> } {
  const platform = options.platform ?? process.platform;
  const nodeExecPath = options.nodeExecPath ?? process.execPath;
  if (platform === "win32") {
    const binEnv = `${options.envPrefix}_BIN`;
    const argEnv = `${options.envPrefix}_ARG`;
    const psScript = options.embedded
      ? `& curl.exe -fsS --noproxy 127.0.0.1 -K $env:${argEnv}`
      : `& $env:${binEnv} $env:${argEnv}`;
    const encoded = Buffer.from(psScript, "utf16le").toString("base64");
    let powershellExe = "powershell.exe";
    if (process.platform === "win32") {
      try {
        const trusted = windowsPowerShellCommand("win32");
        // Keep the shell hook strictly quote-free (immune to Go `cmd /c` escaping).
        if (trusted && !/[\s"&|<>^%]/.test(trusted)) {
          powershellExe = trusted;
        }
      } catch {
        // Fall back to standard powershell.exe when SystemRoot resolution is unavailable.
      }
    }
    return {
      command: `${powershellExe} -NoProfile -NonInteractive -EncodedCommand ${encoded}`,
      env: options.embedded
        ? { [argEnv]: options.helperPath }
        : { [binEnv]: nodeExecPath, [argEnv]: options.helperPath },
    };
  }
  const quotedHelper = quotePathForAscShellCommand(options.helperPath, platform);
  if (options.embedded) {
    return {
      command: `curl -fsS --noproxy 127.0.0.1 -K ${quotedHelper}`,
      env: {},
    };
  }
  const quotedNode = quotePathForAscShellCommand(nodeExecPath, platform);
  return {
    command: `${quotedNode} ${quotedHelper}`,
    env: {},
  };
}

/**
 * Runs `run(env)` with an authenticated loopback HTTP token minter behind
 * `ASC_BEARER_TOKEN_COMMAND`. Every renewal request from `asc` (including past
 * the ~9-minute renewal window) mints a fresh ES256 JWT on demand, and neither
 * the `.p8` private key nor a plaintext JWT is ever written to disk.
 */
export async function withAscBearerTokenEnv<T>(
  base: NodeJS.ProcessEnv,
  credential: AppStoreConnectVaultCredential,
  configPath: string,
  run: (env: NodeJS.ProcessEnv) => Promise<T>,
  platform: NodeJS.Platform = process.platform,
): Promise<T> {
  const configDir = path.dirname(configPath);
  const token = randomBytes(24).toString("hex");
  const server = http.createServer((req, res) => {
    const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
    if (reqUrl.pathname !== "/token" || reqUrl.searchParams.get("token") !== token) {
      res.writeHead(403);
      res.end();
      return;
    }
    try {
      const jwt = mintAppStoreConnectJwt(credential);
      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
      res.end(`${jwt}\n`);
    } catch {
      res.writeHead(500);
      res.end();
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => resolve());
  });
  try {
    const addr = server.address();
    if (!addr || typeof addr === "string") {
      throw new Error("Could not bind local App Store Connect token minter.");
    }
    const loopbackUrl = `http://127.0.0.1:${addr.port}/token?token=${token}`;
    const embedded = isEmbeddedAdeRuntime();
    let helperPath: string;
    if (embedded) {
      helperPath = path.join(configDir, "get-bearer.curl");
      await fs.promises.writeFile(
        helperPath,
        `url = ${JSON.stringify(loopbackUrl)}\nnoproxy = "127.0.0.1"\n`,
        { mode: 0o600 },
      );
    } else {
      helperPath = path.join(configDir, "get-bearer.cjs");
      const helperSource = [
        'for (const k of ["HTTP_PROXY","http_proxy","ALL_PROXY","all_proxy","NODE_USE_ENV_PROXY"]) delete process.env[k];',
        'const http = require("node:http");',
        `const url = ${JSON.stringify(loopbackUrl)};`,
        "const req = http.get(url, (res) => {",
        '  if (res.statusCode !== 200) { process.exit(1); }',
        '  let body = "";',
        '  res.setEncoding("utf8");',
        '  res.on("data", (chunk) => { body += chunk; });',
        '  res.on("end", () => { process.stdout.write(body.trim()); process.exit(body.trim() ? 0 : 1); });',
        "});",
        'req.on("error", () => process.exit(1));',
        "",
      ].join("\n");
      await fs.promises.writeFile(helperPath, helperSource, { mode: 0o700 });
    }
    const built = buildAscLoopbackHelperCommand({
      helperPath,
      embedded,
      envPrefix: "DAEX_ASC_BEARER",
      platform,
    });
    const env = stripAscEnvVars(base, {
      ...ascIsolationEnv(configPath),
      ...built.env,
      ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: "1" } : {}),
      ASC_BEARER_TOKEN_COMMAND: built.command,
    });
    return await run(env);
  } finally {
    await new Promise<void>((resolve) => {
      try {
        server.close(() => resolve());
      } catch {
        resolve();
      }
    });
  }
}

/** asc commands that read nothing from Apple: its version, and its help anywhere in the words. */
export function ascArgsNeedNoKey(args: readonly string[]): boolean {
  if (args.length === 0) return true;
  const first = args[0]!;
  if (first === "--version" || first === "-v" || first === "version" || first === "help") return true;
  return args.some((arg) => arg === "--help" || arg === "-h");
}

type Warn = (event: string, data?: Record<string, unknown>) => void;

export const ASC_TEMP_OWNER_PID_FILE = ".daex-owner.pid";
const ASC_TEMP_DIR_PREFIX_RE = /^daex-asc-(?:signin-)?/;
const STALE_ASC_TEMP_MAX_AGE_MS = 30 * 60_000;

function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: unknown) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    return code === "EPERM";
  }
}

/**
 * Terminate a child process tree and await both tree kill and child close so
 * temp files and handles (especially on Windows) are released before `rm`.
 * Escalates to SIGKILL/forced kill if graceful termination does not close the child.
 * Returns `true` when the child closed cleanly, `false` if termination timed out.
 */
export async function terminateAndWaitChild(
  child: ChildProcess,
  options?: { signal?: NodeJS.Signals; waitMs?: number; skipInitialSignal?: boolean },
): Promise<boolean> {
  const waitMs = options?.waitMs ?? 5_000;
  const alreadyExited = child.exitCode !== null || child.signalCode !== null;
  if (alreadyExited) return true;
  let closedCleanly = false;
  const closed = new Promise<boolean>((resolve) => {
    let done = false;
    let postExitTimer: ReturnType<typeof setTimeout> | null = null;
    let escalateTimer: ReturnType<typeof setTimeout> | null = null;
    const finish = (ok: boolean) => {
      if (done) return;
      done = true;
      closedCleanly = ok;
      clearTimeout(timer);
      if (postExitTimer) clearTimeout(postExitTimer);
      if (escalateTimer) clearTimeout(escalateTimer);
      child.off("close", onClose);
      child.off("exit", onExit);
      resolve(ok);
    };
    const onClose = () => finish(true);
    // Prefer `close` so stdio descriptors/handles are guaranteed released before
    // temp-dir cleanup; only fall back after a brief post-exit grace if a
    // grandchild kept an inherited pipe open.
    const onExit = () => {
      if (done || postExitTimer) return;
      postExitTimer = setTimeout(() => finish(true), Math.min(1_000, waitMs));
      postExitTimer.unref?.();
    };
    const initialSignal = options?.signal ?? "SIGTERM";
    if (initialSignal !== "SIGKILL") {
      escalateTimer = setTimeout(() => {
        if (done || child.exitCode !== null || child.signalCode !== null) return;
        void terminateProcessTreeAsync(child, "SIGKILL").catch(() => false);
      }, Math.max(250, Math.floor(waitMs / 2)));
      escalateTimer.unref?.();
    }
    const timer = setTimeout(() => finish(false), waitMs);
    timer.unref?.();
    child.once("close", onClose);
    child.once("exit", onExit);
  });
  const initialKilled = options?.skipInitialSignal
    ? true
    : await terminateProcessTreeAsync(child, options?.signal ?? "SIGTERM").catch(() => false);
  if (!initialKilled && !closedCleanly && child.exitCode === null && child.signalCode === null) {
    await terminateProcessTreeAsync(child, "SIGKILL").catch(() => false);
  }
  return await closed;
}

/**
 * Reclaim abandoned DAEX `asc` temporary directories (`daex-asc-*` and
 * `daex-asc-signin-*`) that carry our `.daex-owner.pid` marker and whose
 * owning PID is no longer alive (or whose marker is corrupt and older than
 * `maxAgeMs`). Never removes unmarked directories, active live-PID directories
 * (even when older than `maxAgeMs`), or symlinks.
 */
export async function reclaimStaleAscTempDirs(options?: {
  tempRoot?: string;
  maxAgeMs?: number;
  warn?: Warn;
}): Promise<number> {
  const root = options?.tempRoot ?? os.tmpdir();
  const maxAgeMs = options?.maxAgeMs ?? STALE_ASC_TEMP_MAX_AGE_MS;
  let entries: fs.Dirent[];
  try {
    entries = await fs.promises.readdir(root, { withFileTypes: true });
  } catch {
    return 0;
  }
  const nowMs = Date.now();
  let removed = 0;
  for (const entry of entries) {
    if (!ASC_TEMP_DIR_PREFIX_RE.test(entry.name)) continue;
    if (!entry.isDirectory() || entry.isSymbolicLink()) continue;
    const dirPath = path.join(root, entry.name);
    try {
      const stat = await fs.promises.lstat(dirPath);
      if (!stat.isDirectory() || stat.isSymbolicLink()) continue;
      const markerPath = path.join(dirPath, ASC_TEMP_OWNER_PID_FILE);
      const markerStat = await fs.promises.lstat(markerPath).catch(() => null);
      if (!markerStat || !markerStat.isFile() || markerStat.isSymbolicLink()) continue;
      let rawPid: string;
      try {
        rawPid = await fs.promises.readFile(markerPath, "utf8");
      } catch {
        // Fail closed on transient read errors (EMFILE, EACCES, EBUSY): never delete an unreadable active dir.
        continue;
      }
      const ownerPid = Number.parseInt(rawPid.trim(), 10);
      let shouldRemove = false;
      if (Number.isInteger(ownerPid) && ownerPid > 0) {
        // Never touch a directory owned by this process or another still-live process,
        // regardless of directory age (long-running uploads/waits can exceed 30 minutes).
        shouldRemove = ownerPid !== process.pid && !isPidAlive(ownerPid);
      } else if (nowMs - stat.mtimeMs >= maxAgeMs) {
        shouldRemove = true;
      }
      if (!shouldRemove) continue;
      await fs.promises.rm(dirPath, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      removed += 1;
    } catch (error: unknown) {
      options?.warn?.("app_store_connect.stale_temp_reclaim_failed", {
        dir: entry.name,
        message: error instanceof Error ? error.message : String(error),
      });
    }
  }
  return removed;
}

/** An empty config folder for one run, removed after it whatever happens. */
export async function withAscConfigDir<T>(
  run: (configPath: string) => Promise<T>,
  warn?: Warn,
  options?: { tempRoot?: string },
): Promise<T> {
  const base = options?.tempRoot ?? os.tmpdir();
  const dir = await fs.promises.mkdtemp(path.join(base, "daex-asc-"));
  await fs.promises.chmod(dir, 0o700).catch(() => undefined);
  await fs.promises.writeFile(path.join(dir, ASC_TEMP_OWNER_PID_FILE), `${process.pid}\n`, { mode: 0o600 }).catch(() => undefined);
  let removed = false;
  const syncFallback = () => {
    if (removed) return;
    try {
      fs.rmSync(dir, { recursive: true, force: true });
      removed = true;
    } catch {
      // Best-effort sync exit fallback; startup reclamation handles locked Windows files.
    }
  };
  process.once("exit", syncFallback);
  try {
    return await run(path.join(dir, "config.json"));
  } finally {
    try {
      await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      removed = true;
      process.off("exit", syncFallback);
    } catch (error: unknown) {
      warn?.("app_store_connect.config_dir_cleanup_failed", { message: error instanceof Error ? error.message : String(error) });
    }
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
  options: { binaryPath: string; timeoutMs?: number; env?: NodeJS.ProcessEnv; warn?: Warn; signal?: AbortSignal },
): Promise<AscCheckResult> {
  if (options.signal?.aborted) {
    return { ok: false, failure: { kind: "unavailable", message: "Sign-in was cancelled." } };
  }
  const timeoutMs = options.timeoutMs ?? ASC_CHECK_TIMEOUT_MS;
  return await withAscConfigDir(async (configPath) => {
    // Re-check abort after async temp-dir creation so a cancelled verification never spawns `asc`.
    if (options.signal?.aborted) {
      return { ok: false, failure: { kind: "unavailable", message: "Sign-in was cancelled." } };
    }
    return await new Promise<AscCheckResult>((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    let terminating: Promise<unknown> | null = null;
    const finish = (result: AscCheckResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      const finalize = () => resolve(result);
      if (terminating) void terminating.finally(finalize);
      else finalize();
    };
    const child = spawn(options.binaryPath, ["apps", "list", "--limit", "1", "--output", "json"], {
      env: stripAscEnvVars(options.env ?? process.env, {
        ...ascIsolationEnv(configPath),
        ASC_KEY_TYPE: "team",
        ASC_KEY_ID: credential.keyId,
        ASC_ISSUER_ID: credential.issuerId,
        ASC_PRIVATE_KEY: credential.privateKeyPem,
        // asc's own limits stay under ours, so its answer arrives first.
        ASC_TIMEOUT: `${Math.max(5, Math.floor(timeoutMs / 1000) - 5)}s`,
        ASC_MAX_RETRIES: "1",
        ASC_SPINNER_DISABLED: "1",
      }),
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    const onAbort = () => {
      terminating = terminateAndWaitChild(child);
      finish({
        ok: false,
        failure: { kind: "unavailable", message: "Sign-in was cancelled." },
      });
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => {
      terminating = terminateAndWaitChild(child);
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
    });
  }, options.warn);
}

const READ_OUTPUT_CAP = 2 * 1024 * 1024;

export type AscReadResult = { ok: true; stdout: string } | { ok: false; failure: AppStoreConnectCheckFailure };

/**
 * One read-only `asc` command with the key, for the App Store Connect home
 * (`apps list`, `status`, `builds list`). `ASC_READ_ONLY=1` makes asc refuse
 * any write before it is sent, so a wrong argument can never change Apple's
 * side. Same isolation as the check: the key only in this child's
 * environment, an empty config folder removed when the run ends.
 */
export async function runAscReadJson(
  credential: AppStoreConnectVaultCredential,
  args: readonly string[],
  options: { binaryPath: string; timeoutMs?: number; env?: NodeJS.ProcessEnv; warn?: Warn },
): Promise<AscReadResult> {
  const timeoutMs = options.timeoutMs ?? ASC_CHECK_TIMEOUT_MS;
  return await withAscConfigDir(async (configPath) => await new Promise<AscReadResult>((resolve) => {
    let stdout = "";
    let stderr = "";
    let truncated = false;
    let settled = false;
    let terminating: Promise<unknown> | null = null;
    const finish = (result: AscReadResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (terminating) void terminating.finally(() => resolve(result));
      else resolve(result);
    };
    const child = spawn(options.binaryPath, [...args, "--output", "json"], {
      env: stripAscEnvVars(options.env ?? process.env, {
        ...ascIsolationEnv(configPath),
        ASC_KEY_TYPE: "team",
        ASC_KEY_ID: credential.keyId,
        ASC_ISSUER_ID: credential.issuerId,
        ASC_PRIVATE_KEY: credential.privateKeyPem,
        ASC_READ_ONLY: "1",
        ASC_TIMEOUT: `${Math.max(5, Math.floor(timeoutMs / 1000) - 5)}s`,
        ASC_MAX_RETRIES: "1",
        ASC_SPINNER_DISABLED: "1",
      }),
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    const timer = setTimeout(() => {
      terminating = terminateAndWaitChild(child);
      finish({
        ok: false,
        failure: { kind: "timeout", message: `Apple did not answer in ${Math.round(timeoutMs / 1000)} seconds.` },
      });
    }, timeoutMs);
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      if (stdout.length + chunk.length <= READ_OUTPUT_CAP) stdout += chunk;
      else truncated = true;
    });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      if (stderr.length < OUTPUT_CAP) stderr += chunk;
    });
    child.on("error", (error) => {
      finish({ ok: false, failure: { kind: "unavailable", message: `${BRAND.NAME} could not start asc: ${error.message}` } });
    });
    child.on("close", (code) => {
      if (code !== 0) {
        finish({ ok: false, failure: describeAscCheckFailure(stderr, code) });
        return;
      }
      if (truncated) {
        finish({ ok: false, failure: { kind: "unavailable", message: "Apple's answer was too large to read." } });
        return;
      }
      // asc prints one JSON document; anything before it (a stray warning) is skipped.
      const start = stdout.search(/[[{]/);
      finish({ ok: true, stdout: start > 0 ? stdout.slice(start) : stdout });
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

/** The account's App Store Connect row (active only, excluding tombstones). */
export function findAppStoreConnectVaultRow<Row extends AppStoreConnectVaultRow>(
  rows: ReadonlyArray<Row>,
  key: string = APP_STORE_CONNECT_VAULT_KEY,
): Row | null {
  return rows.find((item) => item.kind === APP_STORE_CONNECT_VAULT_KIND && item.key === key && item.deleted !== true) ?? null;
}

/** The account's App Store Connect row including tombstones (preserves tombstone revision for CAS writes). */
export function findAppStoreConnectRawVaultRow<Row extends AppStoreConnectVaultRow>(
  rows: ReadonlyArray<Row>,
  key: string = APP_STORE_CONNECT_VAULT_KEY,
): Row | null {
  return rows.find((item) => item.kind === APP_STORE_CONNECT_VAULT_KIND && item.key === key) ?? null;
}

export type AppStoreConnectBundleHere =
  | { state: "ready"; bundle: AppStoreConnectVaultBundle; storage: "account" | "device" }
  | { state: "off_here" }
  | { state: "unreadable" }
  | { state: "missing" };

export type AppStoreConnectCredentialHere =
  | { state: "ready"; credential: AppStoreConnectVaultCredential; storage: "account" | "device" }
  | { state: "unknown_team"; selector: string; ambiguous: boolean; available: string[] }
  | { state: "off_here" }
  | { state: "unreadable" }
  | { state: "missing" };

/**
 * Strictly reads the device-only multi-team bundle (combining primary + companion keys).
 * Fails closed as `"unreadable"` if a present primary or companion entry cannot be decoded
 * so device writes/verifications never silently drop an unreadable/newer-schema companion.
 */
export function readDeviceAppStoreConnectBundleStrict(
  device: AppStoreConnectDeviceReader | null,
  warn?: Warn,
): { state: "ready"; bundle: AppStoreConnectVaultBundle } | { state: "unreadable" } | { state: "missing" } {
  let deviceRaw: string | null = null;
  let deviceTeamsRaw: string | null = null;
  try {
    deviceRaw = device?.getSync(APP_STORE_CONNECT_DEVICE_KEY) ?? null;
    deviceTeamsRaw = device?.getSync(APP_STORE_CONNECT_TEAMS_DEVICE_KEY) ?? null;
  } catch (error) {
    // An unreadable credential file reads as "not connected" here; the warning says why.
    warn?.("app_store_connect.device_read_failed", { message: error instanceof Error ? error.message : String(error) });
    return { state: "missing" };
  }
  if (deviceRaw == null && deviceTeamsRaw == null) return { state: "missing" };
  if (deviceTeamsRaw != null && !decodeAppStoreConnectTeamsAddon(deviceTeamsRaw)) {
    return { state: "unreadable" };
  }
  if (deviceRaw == null) {
    // Companion exists without primary on device: cannot safely overwrite.
    return { state: "unreadable" };
  }
  const merged = mergeAppStoreConnectVaultParts(deviceRaw, deviceTeamsRaw);
  return merged ? { state: "ready", bundle: merged } : { state: "unreadable" };
}

/** Reads the device-only multi-team bundle (combining primary + companion keys). */
export function readDeviceAppStoreConnectBundle(
  device: AppStoreConnectDeviceReader | null,
  warn?: Warn,
): AppStoreConnectVaultBundle | null {
  const strict = readDeviceAppStoreConnectBundleStrict(device, warn);
  return strict.state === "ready" ? strict.bundle : null;
}

/** Reads the full multi-team (or legacy single-key) bundle this computer may use. */
export function readAppStoreConnectBundleHere(args: {
  vault: AppStoreConnectVaultReader | null;
  device: AppStoreConnectDeviceReader | null;
  row?: AppStoreConnectVaultRow | null;
  rawRow?: AppStoreConnectVaultRow | null;
  teamsRow?: AppStoreConnectVaultRow | null;
  warn?: Warn;
}): AppStoreConnectBundleHere {
  const vault = args.vault;
  if (vault) {
    const needsList = args.row === undefined || args.teamsRow === undefined || args.rawRow === undefined;
    const rows = needsList ? vault.list(APP_STORE_CONNECT_VAULT_SCOPE) : null;
    const row = args.row !== undefined ? args.row : findAppStoreConnectVaultRow(rows!, APP_STORE_CONNECT_VAULT_KEY);
    const rawRow = args.rawRow !== undefined ? args.rawRow : findAppStoreConnectRawVaultRow(rows!, APP_STORE_CONNECT_VAULT_KEY);
    const teamsRow = args.teamsRow !== undefined ? args.teamsRow : findAppStoreConnectVaultRow(rows!, APP_STORE_CONNECT_TEAMS_VAULT_KEY);
    // A withheld primary OR companion row always blocks this computer, even if the primary row is missing/tombstoned.
    if (row?.withheld || teamsRow?.withheld) return { state: "off_here" };
    if (row) {
      const primaryRaw = vault.get(APP_STORE_CONNECT_VAULT_SCOPE, APP_STORE_CONNECT_VAULT_KIND, APP_STORE_CONNECT_VAULT_KEY);
      const teamsRaw = teamsRow
        ? vault.get(APP_STORE_CONNECT_VAULT_SCOPE, APP_STORE_CONNECT_VAULT_KIND, APP_STORE_CONNECT_TEAMS_VAULT_KEY)
        : null;
      // If an active companion row exists but cannot be decoded strictly, fail closed as unreadable
      // so a write never drops additional teams or project bindings.
      if (teamsRow && !decodeAppStoreConnectTeamsAddon(teamsRaw)) {
        return { state: "unreadable" };
      }
      const primaryBundle = decodeAppStoreConnectVaultBundle(primaryRaw);
      if (primaryBundle) {
        const merged = mergeAppStoreConnectVaultParts(primaryRaw, teamsRaw);
        if (merged) return { state: "ready", bundle: merged, storage: "account" };
      }
      // The account has a key this computer cannot read: never an older copy saved here instead.
      return { state: "unreadable" };
    }
    // Companion row exists without an active primary row:
    // - Always validate the companion row first so a malformed or newer-schema
    //   companion fails closed as unreadable even when primary is tombstoned.
    // - If primary has no tombstone, sync may be partial -> fail closed as unreadable.
    // - If primary was explicitly tombstoned (e.g. legacy disconnect) and companion
    //   is a valid v1 orphan, treat as missing so reconnect works cleanly.
    if (teamsRow) {
      const teamsRaw = vault.get(APP_STORE_CONNECT_VAULT_SCOPE, APP_STORE_CONNECT_VAULT_KIND, APP_STORE_CONNECT_TEAMS_VAULT_KEY);
      if (!decodeAppStoreConnectTeamsAddon(teamsRaw) || rawRow?.deleted !== true) {
        return { state: "unreadable" };
      }
    }
  }
  const device = readDeviceAppStoreConnectBundleStrict(args.device, args.warn);
  if (device.state === "ready") return { state: "ready", bundle: device.bundle, storage: "device" };
  return device;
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
