import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import {
  normalizeAppStoreConnectIssuerId,
  normalizeAppStoreConnectKeyId,
  normalizeAppStoreConnectPem,
  type AppStoreConnectStatus,
  type AppStoreConnectVaultCredential,
  type AppleIdExistingKeyInfo,
  type AppleIdPhoneOption,
  type AppleIdSignInErrorKind,
  type AppleIdSignInPhase,
  type AppleIdSignInSnapshot,
  type AppleIdSignInStartArgs,
  type AppleIdTeamOption,
  type AppleIdTwoFactorMethod,
} from "../../../shared/appStoreConnect";
import {
  ascWebIsolationEnv,
  quotePathForAscShellCommand,
  redactAscOutput,
} from "./ascProcess";
import { isEmbeddedAdeRuntime, terminateProcessTree } from "../shared/processExecution";

/**
 * Local-only 1-click Apple ID onboarding over DAEX's pinned `asc` v7.17.0.
 *
 * Security invariants:
 * - Runs strictly on the user's local computer (never exposed via remote sync).
 * - Uses an ephemeral `0o700` temp directory for `ASC_CONFIG_PATH`,
 *   `ASC_WEB_SESSION_CACHE_DIR` (`ASC_WEB_SESSION_CACHE_BACKEND=file`),
 *   the 2FA IPC bridge script, and the one-time generated `.p8` file.
 * - Sets `ASC_BYPASS_KEYCHAIN=1`, `ASC_WEB_DONT_STORE_PASSWORD=1`,
 *   `ASC_WEB_NO_AUTO_LOGIN=1`, `DO_NOT_TRACK=1`, `ASC_TELEMETRY_DISABLED=1`.
 * - Passes the Apple ID password only through `ASC_WEB_PASSWORD` on the
 *   `asc web auth login` child process, never in argv or logs, and clears it
 *   from memory immediately after login settles.
 * - Wipes the ephemeral temp directory in `finally` on completion, error,
 *   cancellation, or timeout.
 */

const SESSION_TTL_MS = 5 * 60_000;
const SESSION_MAX_LIFETIME_MS = 15 * 60_000;
const COMMAND_TIMEOUT_MS = 45_000;
const LOGIN_TIMEOUT_MS = 4 * 60_000;
const OUTPUT_CAP = 128 * 1024;
const START_SETTLE_WAIT_MS = 1_500;
const DEFAULT_KEY_NAME = "DAEX";

export type AscWebRunResult = {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
};

export type AscWebRunner = (options: {
  binaryPath: string;
  args: readonly string[];
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  onSpawn?: (child: ChildProcess) => void;
}) => Promise<AscWebRunResult>;

type Logger = {
  info(event: string, data?: Record<string, unknown>): void;
  warn(event: string, data?: Record<string, unknown>): void;
};

export type AppleIdSignInManagerDeps = {
  resolveBinaryPath: () => Promise<string>;
  /** Verify with Apple and persist the newly minted team key into the vault. */
  saveMintedCredential: (
    credential: AppStoreConnectVaultCredential,
    options: { addTeam: boolean; projectKey?: string | null },
  ) => Promise<AppStoreConnectStatus>;
  runner?: AscWebRunner;
  logger?: Logger;
  /** Override temp root in tests to verify cleanup deterministically. */
  tempRoot?: string;
};

type ParsedLoginResult = {
  publicProviderId: string | null;
  providerId: number | null;
  teamName: string | null;
  availableProviders: AppleIdTeamOption[];
};

type InternalSession = {
  id: string;
  appleId: string;
  /** Cleared to `null` as soon as login finishes or fails. */
  password: string | null;
  method: AppleIdTwoFactorMethod;
  phoneId?: number;
  projectKey: string | null;
  sessionDir: string;
  helperScriptPath: string;
  server: http.Server | null;
  serverPort: number | null;
  serverToken: string;
  pendingCodeRes: http.ServerResponse | null;
  activeChild: ChildProcess | null;
  createdAt: number;
  ttlTimer: ReturnType<typeof setTimeout> | null;
  cleanedUp: boolean;
  phase: AppleIdSignInPhase;
  phoneHint: string | null;
  phones: AppleIdPhoneOption[];
  teams: AppleIdTeamOption[];
  selectedTeam: AppleIdTeamOption | null;
  existingKey: AppleIdExistingKeyInfo | null;
  issuerId: string | null;
  error: string | null;
  errorKind: AppleIdSignInErrorKind | null;
  suggestManualP8: boolean;
  status: AppStoreConnectStatus | null;
  binaryPath: string | null;
  /** Resolvers notified whenever `phase` changes (used by `start` to return fast). */
  waiters: Set<() => void>;
};

function defaultAscWebRunner(options: {
  binaryPath: string;
  args: readonly string[];
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  onSpawn?: (child: ChildProcess) => void;
}): Promise<AscWebRunResult> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let settled = false;
    const finish = (result: AscWebRunResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(result);
    };
    const child = spawn(options.binaryPath, [...options.args], {
      env: options.env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    options.onSpawn?.(child);
    const timer = setTimeout(() => {
      terminateProcessTree(child);
      finish({ exitCode: null, stdout, stderr, timedOut: true });
    }, options.timeoutMs);
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      if (stdout.length < OUTPUT_CAP) stdout += chunk;
    });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      if (stderr.length < OUTPUT_CAP) stderr += chunk;
    });
    child.on("error", (err) => {
      finish({ exitCode: 1, stdout, stderr: err.message });
    });
    child.on("close", (code) => {
      finish({ exitCode: code, stdout, stderr });
    });
  });
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
}

function str(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function num(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "string" && /^\d+$/.test(value.trim())) return Number.parseInt(value.trim(), 10);
  return null;
}

/** Extract JSON object/array even if `asc` printed warnings before/after it. */
function parseLooseJson(raw: string): unknown {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    const firstBrace = trimmed.indexOf("{");
    const firstBracket = trimmed.indexOf("[");
    const start = firstBrace >= 0 && (firstBracket < 0 || firstBrace < firstBracket) ? firstBrace : firstBracket;
    if (start < 0) return null;
    const end = trimmed[start] === "{" ? trimmed.lastIndexOf("}") : trimmed.lastIndexOf("]");
    if (end <= start) return null;
    try {
      return JSON.parse(trimmed.slice(start, end + 1));
    } catch {
      return null;
    }
  }
}

export function parseAppleIdLoginJson(stdout: string): ParsedLoginResult {
  const root = asRecord(parseLooseJson(stdout));
  if (!root) return { publicProviderId: null, providerId: null, teamName: null, availableProviders: [] };
  const publicProviderId = str(root.publicProviderId) ?? str(root.public_provider_id) ?? str(root.issuerId) ?? str(root.issuer_id);
  const providerId = num(root.providerId ?? root.provider_id);
  const teamName = str(root.teamName) ?? str(root.team_name) ?? str(root.providerName) ?? str(root.name);
  const rawProviders = Array.isArray(root.availableProviders)
    ? root.availableProviders
    : Array.isArray(root.providers)
      ? root.providers
      : Array.isArray(root.teams)
        ? root.teams
        : [];
  const providers: AppleIdTeamOption[] = [];
  const seen = new Set<string>();
  for (const item of rawProviders) {
    const rec = asRecord(item);
    if (!rec) continue;
    const pub = str(rec.publicProviderId) ?? str(rec.public_provider_id) ?? str(rec.publicId) ?? str(rec.issuerId);
    const pid = num(rec.providerId ?? rec.provider_id ?? rec.id);
    const name = str(rec.name) ?? str(rec.teamName) ?? str(rec.team_name) ?? pub ?? (pid != null ? `Team ${pid}` : null);
    if (!pub || !name) continue;
    const dedupeKey = pub.toLowerCase();
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    providers.push({ publicProviderId: pub, providerId: pid, name });
  }
  return { publicProviderId, providerId, teamName, availableProviders: providers };
}

/**
 * Parse `asc web auth login --two-factor-method sms` phone-selection errors
 * when an Apple Account has multiple trusted phone numbers.
 */
export function parseTrustedPhoneOptions(text: string): AppleIdPhoneOption[] {
  const phones: AppleIdPhoneOption[] = [];
  const seen = new Set<number>();
  // Matches formats such as:
  //   id=1 (+1 (•••) •••-••89)
  //   1: +1 •••• ••89
  //   --two-factor-phone-id 2  +44 •••• ••12
  const patterns = [
    /(?:id\s*[=:]\s*|--two-factor-phone-id\s+)(\d+)\s*[:\-–(]*\s*([+\d•*•xX()\-\s]{5,})/gi,
    /^\s*[-*]?\s*(\d+)\s*[:.)]\s*([+•*xX(\d][+\d•*xX()\-\s]{4,})$/gm,
  ];
  for (const pattern of patterns) {
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(text)) !== null) {
      const id = Number.parseInt(match[1]!, 10);
      const number = match[2]!.replace(/\)+$/, "").trim();
      if (!Number.isFinite(id) || id <= 0 || !number || seen.has(id)) continue;
      seen.add(id);
      phones.push({ id, number });
    }
  }
  return phones;
}

export function findExistingDaexKey(stdout: string): AppleIdExistingKeyInfo | null {
  const parsed = parseLooseJson(stdout);
  const root = asRecord(parsed);
  const list = Array.isArray(parsed)
    ? parsed
    : Array.isArray(root?.keys)
      ? root.keys
      : Array.isArray(root?.data)
        ? root.data
        : [];
  for (const item of list) {
    const rec = asRecord(item);
    if (!rec) continue;
    const active = rec.active !== false;
    if (!active) continue;
    const kind = (str(rec.kind) ?? str(rec.keyType) ?? "team").toLowerCase();
    if (kind === "individual") continue;
    const name = str(rec.name) ?? "";
    if (name.toLowerCase() !== DEFAULT_KEY_NAME.toLowerCase()) continue;
    const keyId = str(rec.keyId) ?? str(rec.key_id) ?? str(rec.id);
    if (!keyId) continue;
    const roles = Array.isArray(rec.roles)
      ? rec.roles.filter((r): r is string => typeof r === "string")
      : [];
    return { keyId: keyId.toUpperCase(), name, roles };
  }
  return null;
}

export function classifyAppleIdError(
  rawText: string,
  stage: "login" | "list_keys" | "create_key" | "verify",
): { kind: AppleIdSignInErrorKind; message: string; suggestManualP8: boolean } {
  const text = redactAscOutput(rawText);
  if (/-20209|locked for security reasons|iforgot\.apple\.com/i.test(text)) {
    return {
      kind: "locked",
      message: "Apple temporarily locked web sign-in for this account. Unlock it at iforgot.apple.com, or connect with a .p8 key instead.",
      suggestManualP8: true,
    };
  }
  if (/FORBIDDEN|\b403\b/i.test(text) && /agreement|contract|license|program license|terms/i.test(text)) {
    return {
      kind: "agreement_expired",
      message: "Accept your updated Apple Developer Program agreement in App Store Connect (Account Holder required).",
      suggestManualP8: false,
    };
  }
  if (
    stage !== "login"
    && (/FORBIDDEN|\b403\b|not authorized|insufficient|account holder|admin.*required|does not have permission|permission denied|not allowed/i.test(text))
  ) {
    return {
      kind: "not_admin",
      message: "Only an Account Holder or Admin can create a team key. Ask your team admin or connect an existing .p8 key.",
      suggestManualP8: true,
    };
  }
  if (/security key required|fido2|security-key/i.test(text)) {
    return {
      kind: "security_key_required",
      message: "This Apple ID requires a hardware security key. Plug in your USB security key (macOS) or connect with a .p8 key.",
      suggestManualP8: true,
    };
  }
  if (/-20101|incorrect apple|invalid.*credential|wrong password|authentication_rejected|bad credentials|apple id or password/i.test(text)) {
    return {
      kind: "bad_credentials",
      message: "Apple didn't recognize that Apple ID or password. Check both and try again.",
      suggestManualP8: false,
    };
  }
  if (/2fa|two-factor|verification code|already consumed|incorrect code|invalid code/i.test(text)) {
    return {
      kind: "bad_2fa",
      message: "That 6-digit code wasn't accepted. Check the latest code on your Apple device, or switch to a .p8 key.",
      suggestManualP8: true,
    };
  }
  if (/no.*provider|no.*team|not enrolled|membership.*not found/i.test(text)) {
    return {
      kind: "no_team",
      message: "This Apple ID isn't on an Apple Developer team yet. Enroll in the Apple Developer Program or connect a .p8 key.",
      suggestManualP8: true,
    };
  }
  if (/request failed|dial tcp|no such host|connection refused|connection reset|TLS handshake|proxyconnect|i\/o timeout|deadline exceeded|\b50[234]\b|Service Unavailable/i.test(text)) {
    return {
      kind: "network",
      message: "Could not reach Apple. Check your internet connection and try again.",
      suggestManualP8: false,
    };
  }
  const firstLine = text.split("\n").map((line) => line.replace(/^Error:\s*/i, "").trim()).find(Boolean);
  return {
    kind: "unknown",
    message: firstLine
      ? `${firstLine.slice(0, 220)}`
      : "Apple sign-in didn't finish. Try again, or connect with a .p8 key.",
    suggestManualP8: true,
  };
}

function buildSnapshot(session: InternalSession): AppleIdSignInSnapshot {
  return {
    sessionId: session.id,
    phase: session.phase,
    method: session.method,
    phoneHint: session.phoneHint,
    ...(session.phones.length > 0 ? { phones: session.phones } : {}),
    ...(session.teams.length > 0 ? { teams: session.teams } : {}),
    teamName: session.selectedTeam?.name ?? null,
    existingKey: session.existingKey,
    issuerId: session.issuerId,
    error: session.error,
    errorKind: session.errorKind,
    suggestManualP8: session.suggestManualP8,
    status: session.status,
  };
}

export function createAppleIdSignInManager(deps: AppleIdSignInManagerDeps) {
  const runner = deps.runner ?? defaultAscWebRunner;
  const sessions = new Map<string, InternalSession>();

  const isStopped = (session: InternalSession): boolean => session.cleanedUp || session.phase === "cancelled";

  const notify = (session: InternalSession) => {
    for (const wake of [...session.waiters]) wake();
  };

  const bumpSessionTtl = (session: InternalSession) => {
    if (session.cleanedUp) return;
    if (session.ttlTimer) {
      clearTimeout(session.ttlTimer);
      session.ttlTimer = null;
    }
    const remaining = Math.max(0, SESSION_MAX_LIFETIME_MS - (Date.now() - session.createdAt));
    const delay = Math.min(SESSION_TTL_MS, remaining);
    session.ttlTimer = setTimeout(() => {
      if (!session.cleanedUp && session.phase !== "completed" && session.phase !== "cancelled") {
        void failSession(session, "timeout", "Sign-in session expired. Start again or connect with a .p8 key.", true);
      }
    }, delay);
    session.ttlTimer.unref?.();
  };

  const setPhase = (session: InternalSession, phase: AppleIdSignInPhase) => {
    session.phase = phase;
    if (phase === "needs_2fa" || phase === "needs_team" || phase === "existing_key") {
      bumpSessionTtl(session);
    }
    notify(session);
  };

  const failSession = async (
    session: InternalSession,
    kind: AppleIdSignInErrorKind,
    message: string,
    suggestManualP8 = true,
  ) => {
    session.password = null;
    session.error = message;
    session.errorKind = kind;
    session.suggestManualP8 = suggestManualP8;
    await cleanupSession(session);
    setPhase(session, "error");
  };

  const cleanupSession = async (session: InternalSession) => {
    if (session.cleanedUp) return;
    session.cleanedUp = true;
    session.password = null;
    if (session.ttlTimer) {
      clearTimeout(session.ttlTimer);
      session.ttlTimer = null;
    }
    if (session.pendingCodeRes && !session.pendingCodeRes.writableEnded) {
      try {
        session.pendingCodeRes.writeHead(410);
        session.pendingCodeRes.end();
      } catch {
        // Ignore closed response.
      }
      session.pendingCodeRes = null;
    }
    if (session.activeChild && session.activeChild.exitCode === null) {
      terminateProcessTree(session.activeChild);
      session.activeChild = null;
    }
    if (session.server) {
      const server = session.server;
      session.server = null;
      await new Promise<void>((resolve) => {
        try {
          server.close(() => resolve());
        } catch {
          resolve();
        }
      });
    }
    await fs.promises.rm(session.sessionDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch((err: unknown) => {
      deps.logger?.warn("app_store_connect.signin_temp_cleanup_failed", {
        message: err instanceof Error ? err.message : String(err),
      });
    });
  };

  const startLoopback2faServer = async (session: InternalSession): Promise<void> => {
    const server = http.createServer((req, res) => {
      const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      if (reqUrl.pathname !== "/code" || reqUrl.searchParams.get("token") !== session.serverToken) {
        res.writeHead(403);
        res.end();
        return;
      }
      if (session.cleanedUp || session.phase === "cancelled") {
        res.writeHead(410);
        res.end();
        return;
      }
      // Replace any previous stale waiter if Apple re-triggered the code command (e.g., SMS fallback).
      if (session.pendingCodeRes && !session.pendingCodeRes.writableEnded) {
        session.pendingCodeRes.writeHead(410);
        session.pendingCodeRes.end();
      }
      session.pendingCodeRes = res;
      req.on("close", () => {
        if (session.pendingCodeRes === res) session.pendingCodeRes = null;
      });
      setPhase(session, "needs_2fa");
    });

    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(0, "127.0.0.1", () => resolve());
    });
    const addr = server.address();
    if (!addr || typeof addr === "string") {
      server.close();
      throw new Error("Could not bind local 2FA bridge.");
    }
    session.server = server;
    session.serverPort = addr.port;
    const loopbackUrl = `http://127.0.0.1:${addr.port}/code?token=${session.serverToken}`;
    if (isEmbeddedAdeRuntime()) {
      // Packaged SEA binary cannot execute a `.cjs` script via `process.execPath`;
      // use OS-bundled curl (`curl` on macOS/Linux, System32 `curl.exe` on Windows)
      // with a 0600 config file so the loopback token never appears in argv or `ps`.
      const curlConfigPath = path.join(session.sessionDir, "get-2fa.curl");
      await fs.promises.writeFile(
        curlConfigPath,
        `url = ${JSON.stringify(loopbackUrl)}\nnoproxy = "127.0.0.1"\n`,
        { mode: 0o600 },
      );
      session.helperScriptPath = curlConfigPath;
    } else {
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
      await fs.promises.writeFile(session.helperScriptPath, helperSource, { mode: 0o700 });
    }
  };

  const formatTwoFactorCodeCommand = (session: InternalSession): string => {
    const quotedHelper = quotePathForAscShellCommand(session.helperScriptPath, process.platform);
    if (isEmbeddedAdeRuntime()) {
      return process.platform === "win32"
        ? `curl.exe -fsS --noproxy 127.0.0.1 -K ${quotedHelper}`
        : `curl -fsS --noproxy 127.0.0.1 -K ${quotedHelper}`;
    }
    const quotedNode = quotePathForAscShellCommand(process.execPath, process.platform);
    // Windows `cmd.exe /c` strips the first and last quote when a command line
    // contains more than one quoted token; wrapping in an outer pair preserves both.
    return process.platform === "win32"
      ? `"${quotedNode} ${quotedHelper}"`
      : `${quotedNode} ${quotedHelper}`;
  };

  const buildBaseEnv = (session: InternalSession): NodeJS.ProcessEnv => ({
    ...ascWebIsolationEnv(process.env, session.sessionDir),
    ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: "1" } : {}),
  });

  const providerArgsFor = (team: AppleIdTeamOption | null): string[] => {
    if (!team) return [];
    const args: string[] = [];
    if (team.publicProviderId) args.push("--public-provider-id", team.publicProviderId);
    else if (team.providerId != null) args.push("--provider-id", String(team.providerId));
    return args;
  };

  const mintAndVerifyKey = async (session: InternalSession, keyName: string): Promise<void> => {
    if (session.cleanedUp || session.phase === "cancelled") return;
    const binaryPath = session.binaryPath;
    if (!binaryPath) {
      await failSession(session, "unknown", "App Store Connect CLI is unavailable.", true);
      return;
    }
    setPhase(session, "creating_key");
    const keysDir = path.join(session.sessionDir, "keys");
    await fs.promises.mkdir(keysDir, { recursive: true, mode: 0o700 });
    const createArgs = [
      "web",
      "api-keys",
      "create",
      "--apple-id",
      session.appleId,
      "--name",
      keyName,
      "--role",
      "ADMIN",
      "--output-dir",
      keysDir,
      "--output",
      "json",
      ...providerArgsFor(session.selectedTeam),
    ];
    const created = await runner({
      binaryPath,
      args: createArgs,
      env: buildBaseEnv(session),
      timeoutMs: COMMAND_TIMEOUT_MS,
      onSpawn: (child) => { session.activeChild = child; },
    });
    session.activeChild = null;
    if (isStopped(session)) return;
    if (created.timedOut) {
      await failSession(session, "timeout", "Apple took too long to create the API key. Try again or connect a .p8 key.", true);
      return;
    }
    if (created.exitCode !== 0) {
      const classified = classifyAppleIdError(`${created.stderr}\n${created.stdout}`, "create_key");
      await failSession(session, classified.kind, classified.message, classified.suggestManualP8);
      return;
    }
    const parsed = asRecord(parseLooseJson(created.stdout));
    const rawKeyId = str(parsed?.keyId) ?? str(parsed?.key_id) ?? str(parsed?.id) ?? "";
    const rawIssuerId =
      str(parsed?.issuerId)
      ?? str(parsed?.issuer_id)
      ?? str(parsed?.publicProviderId)
      ?? session.issuerId
      ?? session.selectedTeam?.publicProviderId
      ?? "";
    const rawP8Path = str(parsed?.p8Path) ?? str(parsed?.privateKeyPath) ?? str(parsed?.outputPath);
    let p8Path = rawP8Path;
    if (!p8Path || !fs.existsSync(p8Path)) {
      const files = await fs.promises.readdir(keysDir).catch(() => []);
      const match = files.find((f) => f.toLowerCase().endsWith(".p8"));
      if (match) p8Path = path.join(keysDir, match);
    }
    if (!p8Path || !fs.existsSync(p8Path)) {
      await failSession(session, "unknown", "Apple created the key, but the .p8 file could not be read. Connect it manually in the .p8 tab.", true);
      return;
    }
    let pemText: string;
    try {
      pemText = await fs.promises.readFile(p8Path, "utf8");
    } finally {
      // Remove the one-time .p8 from disk immediately after reading it into memory.
      await fs.promises.rm(p8Path, { force: true }).catch(() => undefined);
    }
    const derivedKeyId = rawKeyId || (/AuthKey_([A-Za-z0-9]{10})/i.exec(path.basename(p8Path))?.[1] ?? "");
    const keyIdCheck = normalizeAppStoreConnectKeyId(derivedKeyId);
    const issuerCheck = normalizeAppStoreConnectIssuerId(rawIssuerId);
    const pemCheck = normalizeAppStoreConnectPem(pemText);
    if (!keyIdCheck.ok || !issuerCheck.ok || !pemCheck.ok) {
      const detail = !keyIdCheck.ok
        ? keyIdCheck.error
        : !issuerCheck.ok
          ? issuerCheck.error
          : !pemCheck.ok
            ? pemCheck.error
            : "invalid key";
      await failSession(session, "unknown", `Created key could not be validated: ${detail}`, true);
      return;
    }

    setPhase(session, "verifying_key");
    try {
      const savedStatus = await deps.saveMintedCredential(
        {
          keyId: keyIdCheck.value,
          issuerId: issuerCheck.value,
          privateKeyPem: pemCheck.value,
          keyName,
          teamName: session.selectedTeam?.name ?? null,
        },
        { addTeam: true, projectKey: session.projectKey },
      );
      session.status = savedStatus;
      deps.logger?.info("app_store_connect.apple_id_connected", {
        keyId: keyIdCheck.value,
        hasTeamName: Boolean(session.selectedTeam?.name),
      });
      await cleanupSession(session);
      setPhase(session, "completed");
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const classified = classifyAppleIdError(message, "verify");
      await failSession(session, classified.kind, message || classified.message, true);
      return;
    } finally {
      await cleanupSession(session);
    }
  };

  const inspectKeysThenMint = async (session: InternalSession): Promise<void> => {
    if (session.cleanedUp || session.phase === "cancelled") return;
    const binaryPath = session.binaryPath;
    if (!binaryPath) {
      await failSession(session, "unknown", "App Store Connect CLI is unavailable.", true);
      return;
    }
    setPhase(session, "checking_keys");
    const listArgs = [
      "web",
      "api-keys",
      "list",
      "--apple-id",
      session.appleId,
      "--output",
      "json",
      ...providerArgsFor(session.selectedTeam),
    ];
    const listed = await runner({
      binaryPath,
      args: listArgs,
      env: buildBaseEnv(session),
      timeoutMs: COMMAND_TIMEOUT_MS,
      onSpawn: (child) => { session.activeChild = child; },
    });
    session.activeChild = null;
    if (isStopped(session)) return;
    if (listed.timedOut) {
      await failSession(session, "timeout", "Apple took too long to list API keys. Try again or connect a .p8 key.", true);
      return;
    }
    if (listed.exitCode !== 0) {
      const classified = classifyAppleIdError(`${listed.stderr}\n${listed.stdout}`, "list_keys");
      await failSession(session, classified.kind, classified.message, classified.suggestManualP8);
      return;
    }
    const existing = findExistingDaexKey(listed.stdout);
    if (existing) {
      session.existingKey = existing;
      setPhase(session, "existing_key");
      return;
    }
    await mintAndVerifyKey(session, DEFAULT_KEY_NAME);
  };

  const runLogin = async (session: InternalSession, securityKeyPin?: string): Promise<void> => {
    try {
      const binaryPath = await deps.resolveBinaryPath();
      session.binaryPath = binaryPath;
      if (session.cleanedUp || session.phase === "cancelled") return;

      const args = [
        "web",
        "auth",
        "login",
        "--apple-id",
        session.appleId,
        "--no-prompt",
        "--output",
        "json",
      ];
      if (session.method === "security-key") {
        args.push("--two-factor-method", "security-key");
        setPhase(session, "waiting_security_key");
      } else {
        await startLoopback2faServer(session);
        const codeCommand = formatTwoFactorCodeCommand(session);
        args.push("--two-factor-code-command", codeCommand);
        if (session.method === "sms") {
          args.push("--two-factor-method", "sms");
          if (session.phoneId != null && session.phoneId > 0) {
            args.push("--two-factor-phone-id", String(session.phoneId));
          }
        }
      }

      const env: NodeJS.ProcessEnv = {
        ...buildBaseEnv(session),
        ASC_WEB_PASSWORD: session.password ?? "",
        ...(securityKeyPin ? { ASC_WEB_SECURITY_KEY_PIN: securityKeyPin } : {}),
      };

      const result = await runner({
        binaryPath,
        args,
        env,
        timeoutMs: LOGIN_TIMEOUT_MS,
        onSpawn: (child) => { session.activeChild = child; },
      });
      // Immediately clear password from memory regardless of outcome.
      session.password = null;
      session.activeChild = null;
      if (isStopped(session)) return;

      if (result.timedOut) {
        await failSession(session, "timeout", "Sign-in timed out waiting for Apple. Try again or connect a .p8 key.", true);
        return;
      }
      if (result.exitCode !== 0) {
        const combined = `${result.stderr}\n${result.stdout}`;
        if (session.method === "sms" && !session.phoneId) {
          const phones = parseTrustedPhoneOptions(combined);
          if (phones.length > 0) {
            session.phones = phones;
            await cleanupSession(session);
            setPhase(session, "needs_phone");
            return;
          }
        }
        const classified = classifyAppleIdError(combined, "login");
        await failSession(session, classified.kind, classified.message, classified.suggestManualP8);
        return;
      }

      const loginInfo = parseAppleIdLoginJson(result.stdout);
      session.issuerId = loginInfo.publicProviderId;
      if (loginInfo.availableProviders.length > 1) {
        session.teams = loginInfo.availableProviders;
        setPhase(session, "needs_team");
        return;
      }
      if (loginInfo.availableProviders.length === 1) {
        session.selectedTeam = loginInfo.availableProviders[0]!;
        session.issuerId = session.selectedTeam.publicProviderId;
      } else if (loginInfo.publicProviderId) {
        session.selectedTeam = {
          publicProviderId: loginInfo.publicProviderId,
          providerId: loginInfo.providerId,
          name: loginInfo.teamName ?? "Apple Developer Team",
        };
      }
      await inspectKeysThenMint(session);
    } catch (error) {
      session.password = null;
      if (!session.cleanedUp && session.phase !== "cancelled") {
        const msg = error instanceof Error ? error.message : String(error);
        const classified = classifyAppleIdError(msg, "login");
        await failSession(session, classified.kind, classified.message, classified.suggestManualP8);
      }
    }
  };

  const runDetachedStep = (
    session: InternalSession,
    stage: "list_keys" | "create_key",
    step: () => Promise<void>,
  ) => {
    void step().catch(async (error: unknown) => {
      session.password = null;
      if (!isStopped(session)) {
        const msg = error instanceof Error ? error.message : String(error);
        const classified = classifyAppleIdError(msg, stage);
        await failSession(session, classified.kind, classified.message, classified.suggestManualP8);
      }
    });
  };

  const INTERMEDIATE_PHASES = new Set<AppleIdSignInPhase>([
    "authenticating",
    "verifying_code",
    "checking_keys",
    "creating_key",
    "verifying_key",
  ]);

  const waitBrieflyForActionablePhase = (session: InternalSession, ms: number): Promise<void> => {
    if (!INTERMEDIATE_PHASES.has(session.phase)) return Promise.resolve();
    return new Promise((resolve) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        session.waiters.delete(onChange);
        resolve();
      };
      const onChange = () => {
        if (!INTERMEDIATE_PHASES.has(session.phase)) finish();
      };
      const timer = setTimeout(finish, ms);
      session.waiters.add(onChange);
    });
  };

  const pruneStaleSessions = () => {
    for (const [id, s] of sessions) {
      if (s.cleanedUp && (s.phase === "completed" || s.phase === "cancelled" || s.phase === "error")) {
        // Keep recently settled snapshots briefly for any trailing poll, then evict when > 10 sessions.
        if (sessions.size > 10) sessions.delete(id);
      }
    }
  };

  return {
    async start(rawArgs: AppleIdSignInStartArgs): Promise<AppleIdSignInSnapshot> {
      const appleId = (rawArgs.appleId ?? "").trim();
      const password = rawArgs.password ?? "";
      const method: AppleIdTwoFactorMethod =
        rawArgs.method === "sms" || rawArgs.method === "security-key" ? rawArgs.method : "auto";
      if (!appleId || !appleId.includes("@")) {
        throw new Error("Enter your Apple ID email address.");
      }
      if (!password) {
        throw new Error("Enter your Apple ID password.");
      }
      if (method === "security-key" && process.platform !== "darwin") {
        throw new Error("USB security key sign-in is only available on macOS. Use a 6-digit code or a .p8 key.");
      }
      pruneStaleSessions();

      const tempBase = deps.tempRoot ?? os.tmpdir();
      await fs.promises.mkdir(tempBase, { recursive: true });
      const sessionDir = await fs.promises.mkdtemp(path.join(tempBase, "daex-asc-signin-"));
      await fs.promises.chmod(sessionDir, 0o700).catch(() => undefined);

      const session: InternalSession = {
        id: randomUUID(),
        appleId,
        password,
        method,
        phoneId: rawArgs.phoneId,
        projectKey: rawArgs.projectKey?.trim() || null,
        sessionDir,
        helperScriptPath: path.join(sessionDir, "get-2fa.cjs"),
        server: null,
        serverPort: null,
        serverToken: randomBytes(24).toString("hex"),
        pendingCodeRes: null,
        activeChild: null,
        createdAt: Date.now(),
        ttlTimer: null,
        cleanedUp: false,
        phase: "authenticating",
        phoneHint: null,
        phones: [],
        teams: [],
        selectedTeam: null,
        existingKey: null,
        issuerId: null,
        error: null,
        errorKind: null,
        suggestManualP8: false,
        status: null,
        binaryPath: null,
        waiters: new Set(),
      };
      bumpSessionTtl(session);
      sessions.set(session.id, session);

      void runLogin(session, rawArgs.securityKeyPin);
      await waitBrieflyForActionablePhase(session, START_SETTLE_WAIT_MS);
      return buildSnapshot(session);
    },

    getStatus(sessionId: string): AppleIdSignInSnapshot {
      const session = sessions.get(sessionId);
      if (!session) throw new Error("Sign-in session expired. Start again.");
      return buildSnapshot(session);
    },

    async submitCode(sessionId: string, rawCode: string): Promise<AppleIdSignInSnapshot> {
      const session = sessions.get(sessionId);
      if (!session) throw new Error("Sign-in session expired. Start again.");
      const code = rawCode.replace(/\s+/g, "").trim();
      if (!/^\d{6}$/.test(code)) {
        throw new Error("Enter the 6-digit verification code from your Apple device.");
      }
      if (!session.pendingCodeRes || session.pendingCodeRes.writableEnded) {
        throw new Error("Apple is not waiting for a code right now. Try signing in again.");
      }
      const res = session.pendingCodeRes;
      session.pendingCodeRes = null;
      bumpSessionTtl(session);
      setPhase(session, "verifying_code");
      res.writeHead(200, { "Content-Type": "text/plain; charset=utf-8" });
      res.end(`${code}\n`);
      await waitBrieflyForActionablePhase(session, START_SETTLE_WAIT_MS);
      return buildSnapshot(session);
    },

    async selectTeam(sessionId: string, publicProviderId: string): Promise<AppleIdSignInSnapshot> {
      const session = sessions.get(sessionId);
      if (!session) throw new Error("Sign-in session expired. Start again.");
      if (session.phase !== "needs_team") return buildSnapshot(session);
      const picked = session.teams.find((t) => t.publicProviderId.toLowerCase() === publicProviderId.trim().toLowerCase());
      if (!picked) throw new Error("Pick one of the listed Apple Developer teams.");
      session.selectedTeam = picked;
      session.issuerId = picked.publicProviderId;
      bumpSessionTtl(session);
      runDetachedStep(session, "list_keys", () => inspectKeysThenMint(session));
      await waitBrieflyForActionablePhase(session, START_SETTLE_WAIT_MS);
      return buildSnapshot(session);
    },

    async confirmCreateKey(sessionId: string, customName?: string): Promise<AppleIdSignInSnapshot> {
      const session = sessions.get(sessionId);
      if (!session) throw new Error("Sign-in session expired. Start again.");
      if (session.phase !== "existing_key") return buildSnapshot(session);
      const safeName = (customName?.trim() || `${DEFAULT_KEY_NAME} ${new Date().toISOString().slice(0, 10)}`).slice(0, 60);
      session.existingKey = null;
      bumpSessionTtl(session);
      runDetachedStep(session, "create_key", () => mintAndVerifyKey(session, safeName));
      await waitBrieflyForActionablePhase(session, START_SETTLE_WAIT_MS);
      return buildSnapshot(session);
    },

    async cancel(sessionId: string): Promise<void> {
      const session = sessions.get(sessionId);
      if (!session) return;
      if (session.phase !== "completed" && session.phase !== "error") {
        setPhase(session, "cancelled");
      }
      await cleanupSession(session);
      sessions.delete(sessionId);
    },

    async disposeAll(): Promise<void> {
      await Promise.all([...sessions.values()].map((s) => cleanupSession(s)));
      sessions.clear();
    },
  };
}

export type AppleIdSignInManager = ReturnType<typeof createAppleIdSignInManager>;
