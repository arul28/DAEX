import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import {
  APP_STORE_CONNECT_KEYS_URL,
  normalizeAppStoreConnectIssuerId,
  normalizeAppStoreConnectKeyId,
  normalizeAppStoreConnectPem,
  type AppStoreConnectStatus,
  type AppStoreConnectVaultCredential,
  type AppleIdCreatedKeyInfo,
  type AppleIdExistingKeyInfo,
  type AppleIdPhoneOption,
  type AppleIdSignInErrorKind,
  type AppleIdSignInPhase,
  type AppleIdSignInSnapshot,
  type AppleIdSignInStartArgs,
  type AppleIdTeamOption,
  type AppleIdTwoFactorMethod,
  appleIdTeamsLeft,
} from "../../../shared/appStoreConnect";
import {
  ASC_TEMP_OWNER_PID_FILE,
  ascWebIsolationEnv,
  buildAscLoopbackHelperCommand,
  reclaimStaleAscTempDirs,
  redactAscOutput,
  terminateAndWaitChild,
} from "./ascProcess";
import { isEmbeddedAdeRuntime } from "../shared/processExecution";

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
 *   cancellation, or timeout. One exception: when the Apple ID has other
 *   teams not yet connected, a completed session stays signed in ("warm") so
 *   Settings can add another team without a second sign-in. The 2FA bridge
 *   closes at once; the folder (with Apple's web session) is wiped after
 *   `WARM_SESSION_MS`, always `WARM_MINT_BUDGET_MS` before the sign-in's
 *   `SESSION_MAX_LIFETIME_MS` (so a picked team's mint is never cut off), and
 *   at once on cancel, on a DAEX account change, or when the brain exits.
 */

const SESSION_TTL_MS = 5 * 60_000;
const SESSION_MAX_LIFETIME_MS = 15 * 60_000;
/** How long a completed sign-in can still add another team. */
const WARM_SESSION_MS = 10 * 60_000;
/**
 * A team picked from a warm sign-in still has to list keys, mint one and
 * verify it before the sign-in's hard limit, so the warm window ends this long
 * before `SESSION_MAX_LIFETIME_MS`: a mint is never cut off half way.
 */
const WARM_MINT_BUDGET_MS = 4 * 60_000;
/** Less time than this left is not worth offering. */
const WARM_SESSION_MIN_MS = 60_000;
const COMMAND_TIMEOUT_MS = 45_000;
const LOGIN_TIMEOUT_MS = 4 * 60_000;
const OUTPUT_CAP = 512 * 1024;
const START_SETTLE_WAIT_MS = 1_500;
const DEFAULT_KEY_NAME = "DAEX";
const PROVIDER_PROBE_SENTINEL = "__daex_enumerate_providers__";

export type AscWebRunResult = {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
  stdoutTruncated?: boolean;
  stderrTruncated?: boolean;
};

export type AscWebRunner = (options: {
  binaryPath: string;
  args: readonly string[];
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  signal?: AbortSignal;
  onSpawn?: (child: ChildProcess) => void;
}) => Promise<AscWebRunResult>;

type Logger = {
  info(event: string, data?: Record<string, unknown>): void;
  warn(event: string, data?: Record<string, unknown>): void;
};

export type PendingAppleIdKey = AppStoreConnectVaultCredential & {
  createdAt: string;
  projectKey?: string | null;
  /** Originating DAEX account user ID (`null` when minted while signed out). */
  accountUserId?: string | null;
};

export type AppleIdSignInManagerDeps = {
  resolveBinaryPath: () => Promise<string>;
  /** Verify with Apple and persist the newly minted team key into the vault. */
  saveMintedCredential: (
    credential: AppStoreConnectVaultCredential,
    options: {
      addTeam: boolean;
      projectKey?: string | null;
      signal?: AbortSignal;
      capturedDestination?: unknown;
    },
  ) => Promise<AppStoreConnectStatus>;
  /** Capture the initiating DAEX account + storage destination at sign-in start. */
  captureDestination?: () => unknown;
  /** Revalidate that the captured destination is still active and writable before minting/saving. */
  validateDestination?: (captured: unknown) => void;
  /** Persist a newly minted one-time `.p8` key in encrypted storage before wiping the plaintext file. */
  savePendingKey?: (pending: PendingAppleIdKey, capturedDestination?: unknown) => void;
  /** Clear the encrypted pending key once durably persisted or discarded. */
  clearPendingKey?: (keyId: string) => void;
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
  capturedDestination: unknown;
  abortController: AbortController;
  sessionDir: string;
  helperScriptPath: string;
  helperEnv: Record<string, string>;
  server: http.Server | null;
  serverPort: number | null;
  serverToken: string;
  pendingCodeRes: http.ServerResponse | null;
  activeChild: ChildProcess | null;
  createdAt: number;
  ttlTimer: ReturnType<typeof setTimeout> | null;
  stopped: boolean;
  dirRemoved: boolean;
  cleanupPromise?: Promise<void> | null;
  /** Resolves once an in-flight key mint has inspected & preserved any downloaded `.p8` before `sessionDir` is wiped. */
  mintPreservePromise?: Promise<void> | null;
  phase: AppleIdSignInPhase;
  phoneHint: string | null;
  phones: AppleIdPhoneOption[];
  teams: AppleIdTeamOption[];
  selectedTeam: AppleIdTeamOption | null;
  existingKey: AppleIdExistingKeyInfo | null;
  createdKey: AppleIdCreatedKeyInfo | null;
  issuerId: string | null;
  error: string | null;
  errorKind: AppleIdSignInErrorKind | null;
  suggestManualP8: boolean;
  status: AppStoreConnectStatus | null;
  binaryPath: string | null;
  /** Resolvers notified whenever `phase` changes (used by `start` to return fast). */
  waiters: Set<() => void>;
  /** Completed and still signed in, so another of `teams` can be added until `until`; the timer wipes it then. */
  warm: { until: number; timer: ReturnType<typeof setTimeout>; wipeOnExit: () => void } | null;
  /** Issuer IDs this sign-in already connected. */
  connectedTeamIds: Set<string>;
};

function defaultAscWebRunner(options: {
  binaryPath: string;
  args: readonly string[];
  env: NodeJS.ProcessEnv;
  timeoutMs: number;
  signal?: AbortSignal;
  onSpawn?: (child: ChildProcess) => void;
}): Promise<AscWebRunResult> {
  if (options.signal?.aborted) {
    return Promise.resolve({ exitCode: null, stdout: "", stderr: "Sign-in was cancelled." });
  }
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let stdoutTruncated = false;
    let stderrTruncated = false;
    let settled = false;
    let terminating: Promise<unknown> | null = null;
    const finish = (result: AscWebRunResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      options.signal?.removeEventListener("abort", onAbort);
      const finalize = () => resolve(result);
      if (terminating) void terminating.finally(finalize);
      else finalize();
    };
    const child = spawn(options.binaryPath, [...options.args], {
      env: options.env,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
    options.onSpawn?.(child);
    const onAbort = () => {
      terminating = terminateAndWaitChild(child);
      finish({ exitCode: null, stdout, stderr, stdoutTruncated, stderrTruncated });
    };
    options.signal?.addEventListener("abort", onAbort, { once: true });
    const timer = setTimeout(() => {
      terminating = terminateAndWaitChild(child);
      finish({ exitCode: null, stdout, stderr, timedOut: true, stdoutTruncated, stderrTruncated });
    }, options.timeoutMs);
    child.stdout?.setEncoding("utf8");
    child.stdout?.on("data", (chunk: string) => {
      if (stdout.length < OUTPUT_CAP) {
        const remaining = OUTPUT_CAP - stdout.length;
        if (chunk.length > remaining) {
          stdout += chunk.slice(0, remaining);
          stdoutTruncated = true;
        } else {
          stdout += chunk;
        }
      } else {
        stdoutTruncated = true;
      }
    });
    child.stderr?.setEncoding("utf8");
    child.stderr?.on("data", (chunk: string) => {
      if (stderr.length < OUTPUT_CAP) {
        const remaining = OUTPUT_CAP - stderr.length;
        if (chunk.length > remaining) {
          stderr += chunk.slice(0, remaining);
          stderrTruncated = true;
        } else {
          stderr += chunk;
        }
      } else {
        stderrTruncated = true;
      }
    });
    child.on("error", (err) => {
      finish({ exitCode: 1, stdout, stderr: err.message, stdoutTruncated, stderrTruncated });
    });
    child.on("close", (code) => {
      finish({ exitCode: code, stdout, stderr, stdoutTruncated, stderrTruncated });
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
 * Parse available App Store Connect providers from `asc 7.17.0`'s
 * `resolveProviderSelection` output:
 *   `... did not match any available providers (available: 101 / <uuid> / Acme, Inc., 202 / <uuid> / Client Org)`
 */
export function parseAvailableProvidersFromError(text: string): AppleIdTeamOption[] {
  const marker = text.match(/\(available:\s*([^\r\n]+)\)/i);
  if (!marker) return [];
  const rawList = marker[1]!.trim();
  if (!rawList) return [];
  // Each entry from asc's `providerSummary()` starts with `<providerId>` followed by ` / ` (or end).
  const chunks = rawList.split(/,\s*(?=\d+(?:\s+\/|$))/);
  const providers: AppleIdTeamOption[] = [];
  const seen = new Set<string>();
  for (const chunk of chunks) {
    const parts = chunk.split(/\s+\/\s+/).map((p) => p.trim()).filter(Boolean);
    if (parts.length < 2) continue;
    const providerId = num(parts[0]);
    if (providerId == null || providerId <= 0) continue;
    const second = parts[1]!;
    const secondIsUuid = normalizeAppStoreConnectIssuerId(second).ok;
    const secondLooksLikePublicId = secondIsUuid || /^[A-Za-z0-9_-]{6,}$/.test(second);
    const publicProviderId = secondLooksLikePublicId ? (secondIsUuid ? second.toLowerCase() : second) : (parts.length >= 3 ? second : null);
    if (!publicProviderId) continue;
    const name = parts.length >= 3
      ? parts.slice(2).join(" / ").trim()
      : (secondLooksLikePublicId ? `Team ${providerId}` : second);
    const dedupeKey = publicProviderId.toLowerCase();
    if (seen.has(dedupeKey)) continue;
    seen.add(dedupeKey);
    providers.push({ publicProviderId, providerId, name: name || `Team ${providerId}` });
  }
  return providers;
}

/**
 * Parse `asc web auth login --two-factor-method sms` phone-selection errors
 * when an Apple Account has multiple trusted phone numbers.
 */
export function parseTrustedPhoneOptions(text: string): AppleIdPhoneOption[] {
  const phones: AppleIdPhoneOption[] = [];
  const seen = new Set<number>();
  const addPhone = (id: number, rawNumber: string) => {
    const number = rawNumber.trim();
    if (!Number.isFinite(id) || id <= 0 || !number || seen.has(id)) return;
    seen.add(id);
    phones.push({ id, number });
  };

  // Upstream asc 7.17.0 format:
  //   select one by ID: 1 (+1 (•••) •••-••11), 2 (+1 (•••) •••-••22); pass --two-factor-phone-id ...
  const listMatch = text.match(/select one by ID:\s*([^\r\n;]+)/i);
  const listScope = listMatch ? listMatch[1]! : text;
  const parenPairPattern = /\b(\d+)\s*\(((?:[^()]+|\([^()]*\))+)\)/g;
  let match: RegExpExecArray | null;
  while ((match = parenPairPattern.exec(listScope)) !== null) {
    addPhone(Number.parseInt(match[1]!, 10), match[2]!);
  }

  // Fallback formats:
  //   id=1 (+1 (•••) •••-••89)
  //   1: +1 •••• ••89
  //   --two-factor-phone-id 2  +44 •••• ••12
  const patterns = [
    /(?:id\s*[=:]\s*|--two-factor-phone-id\s+)(\d+)\s*[:\-–(]*\s*([+\d•*xX()\-\s]{5,})/gi,
    /^\s*[-*]?\s*(\d+)\s*[:.)]\s*([+•*xX(\d][+\d•*xX()\-\s]{4,})$/gm,
  ];
  for (const pattern of patterns) {
    while ((match = pattern.exec(text)) !== null) {
      addPhone(Number.parseInt(match[1]!, 10), match[2]!.replace(/\)+$/, ""));
    }
  }
  return phones;
}

export type InspectExistingKeyResult =
  | { ok: true; key: AppleIdExistingKeyInfo | null; unverifiedEmpty?: true }
  | { ok: false; reason: "invalid_json" | "unexpected_shape" | "team_keys_unverified" };

/**
 * Parse JSON strictly to the end of stdout: accepts leading non-JSON warning
 * lines before a JSON document, but NEVER truncates trailing unparsed output
 * (so a complete JSON prefix followed by truncated garbage fails closed).
 */
function parseStrictTailJson(raw: string): unknown | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    // Only allow stripping non-JSON lines preceding a JSON document that parses
    // cleanly all the way to the very end of `trimmed`.
    const lines = trimmed.split(/\r?\n/);
    for (let i = 1; i < lines.length; i += 1) {
      const candidate = lines.slice(i).join("\n").trimStart();
      if (!candidate.startsWith("{") && !candidate.startsWith("[")) continue;
      try {
        return JSON.parse(candidate);
      } catch {
        // Keep scanning for a valid tail-aligned JSON start.
      }
    }
    return null;
  }
}

export function inspectExistingDaexKey(stdout: string): InspectExistingKeyResult {
  const parsed = parseStrictTailJson(stdout);
  if (parsed === null) return { ok: false, reason: "invalid_json" };
  const root = asRecord(parsed);
  const list = Array.isArray(parsed)
    ? parsed
    : Array.isArray(root?.keys)
      ? root.keys
      : Array.isArray(root?.data)
        ? root.data
        : null;
  if (!list) return { ok: false, reason: "unexpected_shape" };
  let sawTeamKey = false;
  let sawIndividualKey = false;
  for (const item of list) {
    const rec = asRecord(item);
    if (!rec) return { ok: false, reason: "unexpected_shape" };
    const active = rec.active !== false;
    const kind = (str(rec.kind) ?? str(rec.keyType) ?? "team").toLowerCase();
    if (kind === "individual") {
      sawIndividualKey = true;
      continue;
    }
    sawTeamKey = true;
    if (!active) continue;
    const name = str(rec.name) ?? "";
    if (name.toLowerCase() !== DEFAULT_KEY_NAME.toLowerCase()) continue;
    const keyId = str(rec.keyId) ?? str(rec.key_id) ?? str(rec.id);
    if (!keyId) return { ok: false, reason: "unexpected_shape" };
    const roles = Array.isArray(rec.roles)
      ? rec.roles.filter((r): r is string => typeof r === "string")
      : [];
    return { ok: true, key: { keyId: keyId.toUpperCase(), name, roles } };
  }
  // Upstream `asc 7.17.0` `ListAPIKeys` silently falls back to returning ONLY
  // individual keys when `listTeamKeys` fails with a fallback-eligible error.
  // Refuse automatic creation when only individual keys were returned so we
  // never blindly duplicate an existing unseen team key.
  if (sawIndividualKey && !sawTeamKey) {
    return { ok: false, reason: "team_keys_unverified" };
  }
  // When Apple / `asc 7.17.0` returns an empty list, we cannot distinguish a
  // team with zero API keys from an upstream `listTeamKeys` fallback with zero
  // individual keys; require explicit confirmation before creating a key.
  if (!sawTeamKey && list.length === 0) {
    return { ok: true, key: null, unverifiedEmpty: true };
  }
  return { ok: true, key: null };
}

export function findExistingDaexKey(stdout: string): AppleIdExistingKeyInfo | null {
  const inspected = inspectExistingDaexKey(stdout);
  return inspected.ok ? inspected.key : null;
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
    createdKey: session.createdKey,
    issuerId: session.issuerId,
    error: session.error,
    errorKind: session.errorKind,
    suggestManualP8: session.suggestManualP8,
    status: session.status,
    addTeamUntil: session.warm ? new Date(session.warm.until).toISOString() : null,
    connectedTeamIds: [...session.connectedTeamIds],
  };
}

export function createAppleIdSignInManager(deps: AppleIdSignInManagerDeps) {
  const runner = deps.runner ?? defaultAscWebRunner;
  const sessions = new Map<string, InternalSession>();
  const pendingCleanupDirs = new Set<string>();

  // Best-effort startup reclamation of abandoned temp dirs from crashed runs.
  void reclaimStaleAscTempDirs({
    tempRoot: deps.tempRoot,
    warn: (event, data) => deps.logger?.warn(event, data),
  });

  const retryPendingCleanups = async () => {
    for (const dir of [...pendingCleanupDirs]) {
      try {
        await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
        pendingCleanupDirs.delete(dir);
      } catch {
        // Keep in pendingCleanupDirs so the next lifecycle event or startup retries it.
      }
    }
  };

  const isStopped = (session: InternalSession): boolean =>
    session.stopped || session.phase === "cancelled" || session.abortController.signal.aborted;

  const notify = (session: InternalSession) => {
    for (const wake of [...session.waiters]) wake();
  };

  const bumpSessionTtl = (session: InternalSession) => {
    if (session.stopped) return;
    if (session.ttlTimer) {
      clearTimeout(session.ttlTimer);
      session.ttlTimer = null;
    }
    const remaining = Math.max(0, SESSION_MAX_LIFETIME_MS - (Date.now() - session.createdAt));
    const delay = Math.min(SESSION_TTL_MS, remaining);
    session.ttlTimer = setTimeout(() => {
      if (!session.stopped && session.phase !== "completed" && session.phase !== "cancelled") {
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
    if (session.phase !== "cancelled") {
      setPhase(session, "error");
    }
  };

  /** The 2FA bridge: a code request still open is answered 410; the loopback server closes. */
  const endPendingCode = (session: InternalSession) => {
    if (session.pendingCodeRes && !session.pendingCodeRes.writableEnded) {
      try {
        session.pendingCodeRes.writeHead(410);
        session.pendingCodeRes.end();
      } catch {
        // Ignore closed response.
      }
    }
    session.pendingCodeRes = null;
  };
  const closeCodeServer = async (session: InternalSession) => {
    if (!session.server) return;
    const server = session.server;
    session.server = null;
    await new Promise<void>((resolve) => {
      try {
        server.close(() => resolve());
      } catch {
        resolve();
      }
    });
  };

  const clearWarm = (session: InternalSession) => {
    if (session.warm) {
      clearTimeout(session.warm.timer);
      process.removeListener("exit", session.warm.wipeOnExit);
    }
    session.warm = null;
  };
  const isWarm = (session: InternalSession): session is InternalSession & { warm: NonNullable<InternalSession["warm"]> } =>
    session.warm != null && !session.stopped && Date.now() < session.warm.until;

  const cleanupSession = (session: InternalSession): Promise<void> => {
    if (session.cleanupPromise) return session.cleanupPromise;
    const run = (async () => {
      session.stopped = true;
      clearWarm(session);
      session.password = null;
      if (!session.abortController.signal.aborted) {
        session.abortController.abort();
      }
      if (session.ttlTimer) {
        clearTimeout(session.ttlTimer);
        session.ttlTimer = null;
      }
      endPendingCode(session);
      if (session.activeChild) {
        const child = session.activeChild;
        session.activeChild = null;
        await terminateAndWaitChild(child);
      }
      if (session.mintPreservePromise) {
        // Wait briefly for `mintAndVerifyKey` to inspect `keysDir` and preserve
        // any one-time `.p8` that finished downloading before wiping `sessionDir`.
        await Promise.race([
          session.mintPreservePromise.catch(() => undefined),
          new Promise<void>((resolve) => {
            const t = setTimeout(resolve, 5_000);
            t.unref?.();
          }),
        ]);
      }
      await closeCodeServer(session);
      if (!session.dirRemoved) {
        try {
          await fs.promises.rm(session.sessionDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
          session.dirRemoved = true;
          pendingCleanupDirs.delete(session.sessionDir);
        } catch (err: unknown) {
          pendingCleanupDirs.add(session.sessionDir);
          deps.logger?.warn("app_store_connect.signin_temp_cleanup_failed", {
            message: err instanceof Error ? err.message : String(err),
          });
        }
      }
    })();
    session.cleanupPromise = run;
    return run;
  };

  const startLoopback2faServer = async (session: InternalSession): Promise<void> => {
    const server = http.createServer((req, res) => {
      const reqUrl = new URL(req.url ?? "/", "http://127.0.0.1");
      if (reqUrl.pathname !== "/code" || reqUrl.searchParams.get("token") !== session.serverToken) {
        res.writeHead(403);
        res.end();
        return;
      }
      if (session.stopped || session.phase === "cancelled") {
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
    const built = buildAscLoopbackHelperCommand({
      helperPath: session.helperScriptPath,
      embedded: isEmbeddedAdeRuntime(),
      envPrefix: "DAEX_ASC_2FA",
      platform: process.platform,
    });
    session.helperEnv = built.env;
    return built.command;
  };

  const buildBaseEnv = (session: InternalSession): NodeJS.ProcessEnv => ({
    ...ascWebIsolationEnv(process.env, session.sessionDir),
    ...session.helperEnv,
    ...(process.versions.electron ? { ELECTRON_RUN_AS_NODE: "1" } : {}),
  });

  const providerArgsFor = (team: AppleIdTeamOption | null): string[] => {
    if (!team) return [];
    const args: string[] = [];
    if (team.publicProviderId) args.push("--public-provider-id", team.publicProviderId);
    if (team.providerId != null && team.providerId > 0) args.push("--provider-id", String(team.providerId));
    return args;
  };

  const revalidateDestination = async (session: InternalSession): Promise<boolean> => {
    if (!deps.validateDestination) return true;
    try {
      deps.validateDestination(session.capturedDestination);
      return true;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      await failSession(session, "unknown", message, false);
      return false;
    }
  };

  const findDownloadedP8 = async (keysDir: string, preferredPath?: string | null): Promise<string | null> => {
    if (preferredPath && fs.existsSync(preferredPath)) return preferredPath;
    const files = await fs.promises.readdir(keysDir).catch(() => []);
    const match = files.find((f) => f.toLowerCase().endsWith(".p8"));
    return match ? path.join(keysDir, match) : null;
  };

  const mintAndVerifyKey = async (session: InternalSession, keyName: string): Promise<void> => {
    if (isStopped(session)) return;
    if (!session.selectedTeam?.publicProviderId) {
      await failSession(session, "no_team", "Select and confirm an Apple Developer team before creating an API key.", true);
      return;
    }
    const binaryPath = session.binaryPath;
    if (!binaryPath) {
      await failSession(session, "unknown", "App Store Connect CLI is unavailable.", true);
      return;
    }
    setPhase(session, "creating_key");
    if (!(await revalidateDestination(session))) return;
    const keysDir = path.join(session.sessionDir, "keys");
    await fs.promises.mkdir(keysDir, { recursive: true, mode: 0o700 });
    if (isStopped(session)) return;
    if (!(await revalidateDestination(session))) return;
    let resolveMintPreserve: (() => void) | null = null;
    session.mintPreservePromise = new Promise<void>((resolve) => {
      resolveMintPreserve = resolve;
    });
    const finishMintPreserve = () => {
      if (resolveMintPreserve) {
        const fn = resolveMintPreserve;
        resolveMintPreserve = null;
        session.mintPreservePromise = null;
        fn();
      }
    };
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
    let created: AscWebRunResult;
    let p8Path: string | null = null;
    let pemText = "";
    try {
      created = await runner({
        binaryPath,
        args: createArgs,
        env: buildBaseEnv(session),
        timeoutMs: COMMAND_TIMEOUT_MS,
        signal: session.abortController.signal,
        onSpawn: (child) => { session.activeChild = child; },
      });
      session.activeChild = null;

      // Even if `asc` timed out, was cancelled, or exited non-zero after
      // downloading the one-time `.p8`, inspect `keysDir` BEFORE releasing
      // `mintPreservePromise` so `cleanupSession` never wipes a downloaded key.
      const parsed = created.exitCode === 0 ? asRecord(parseLooseJson(created.stdout)) : null;
      const rawP8Path = str(parsed?.p8Path) ?? str(parsed?.privateKeyPath) ?? str(parsed?.outputPath);
      p8Path = await findDownloadedP8(keysDir, rawP8Path);
      if (p8Path) {
        pemText = await fs.promises.readFile(p8Path, "utf8");
      }
    } catch (error) {
      finishMintPreserve();
      throw error;
    }
    const parsed = created.exitCode === 0 ? asRecord(parseLooseJson(created.stdout)) : null;

    if (!p8Path) {
      finishMintPreserve();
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
      await failSession(session, "unknown", "Apple created the key, but the .p8 file could not be read. Connect it manually in the .p8 tab.", true);
      return;
    }

    const rawKeyId = str(parsed?.keyId) ?? str(parsed?.key_id) ?? str(parsed?.id) ?? "";
    const rawIssuerId =
      str(parsed?.issuerId)
      ?? str(parsed?.issuer_id)
      ?? str(parsed?.publicProviderId)
      ?? session.issuerId
      ?? session.selectedTeam.publicProviderId
      ?? "";
    const derivedKeyId = rawKeyId || (/AuthKey_([A-Za-z0-9]{10})/i.exec(path.basename(p8Path))?.[1] ?? "");
    const keyIdCheck = normalizeAppStoreConnectKeyId(derivedKeyId);
    const issuerCheck = normalizeAppStoreConnectIssuerId(rawIssuerId);
    const pemCheck = normalizeAppStoreConnectPem(pemText);

    const persistRecoveryFallback = async (
      pending: PendingAppleIdKey,
      fallbackFilename: string,
      rawPem: string,
      options?: { allowDiskFallback?: boolean },
    ): Promise<{ encrypted: boolean; recoveryPath: string | null }> => {
      if (deps.savePendingKey) {
        try {
          deps.savePendingKey(pending, session.capturedDestination);
          return { encrypted: true, recoveryPath: null };
        } catch (error) {
          deps.logger?.warn("app_store_connect.pending_key_save_failed", {
            keyId: pending.keyId,
            message: error instanceof Error ? error.message : String(error),
          });
        }
      } else if (!options?.allowDiskFallback) {
        return { encrypted: false, recoveryPath: null };
      }
      // Encrypted device store failed (or fallback explicitly needed on error):
      // preserve the one-time `.p8` in a 0o700/0o600 recovery folder outside
      // `sessionDir` so cleanup never deletes it.
      try {
        const recoveryDir = path.join(path.dirname(session.sessionDir), "daex-asc-recovery");
        await fs.promises.mkdir(recoveryDir, { recursive: true, mode: 0o700 });
        await fs.promises.chmod(recoveryDir, 0o700).catch(() => undefined);
        const safeName = fallbackFilename.replace(/[^A-Za-z0-9._-]/g, "_") || `AuthKey_${pending.keyId}.p8`;
        const recoveryPath = path.join(recoveryDir, `${Date.now()}-${safeName}`);
        await fs.promises.writeFile(recoveryPath, rawPem, { mode: 0o600 });
        return { encrypted: false, recoveryPath };
      } catch {
        return { encrypted: false, recoveryPath: null };
      }
    };

    if (!keyIdCheck.ok || !issuerCheck.ok || !pemCheck.ok) {
      const preserved = await persistRecoveryFallback(
        {
          keyId: keyIdCheck.ok ? keyIdCheck.value : (derivedKeyId || "UNKNOWN").toUpperCase(),
          issuerId: issuerCheck.ok ? issuerCheck.value : (rawIssuerId || session.selectedTeam.publicProviderId),
          privateKeyPem: pemCheck.ok ? pemCheck.value : pemText,
          keyName,
          teamName: session.selectedTeam.name ?? null,
          createdAt: new Date().toISOString(),
          projectKey: session.projectKey,
        },
        path.basename(p8Path),
        pemText,
      );
      if (preserved.encrypted || preserved.recoveryPath) {
        await fs.promises.rm(p8Path, { force: true }).catch(() => undefined);
      }
      finishMintPreserve();
      if (isStopped(session)) return;
      const detail = !keyIdCheck.ok
        ? keyIdCheck.error
        : !issuerCheck.ok
          ? issuerCheck.error
          : !pemCheck.ok
            ? pemCheck.error
            : "invalid key";
      const savedNote = preserved.encrypted
        ? " The downloaded key was preserved encrypted on this computer."
        : preserved.recoveryPath
          ? ` The downloaded key was preserved at ${preserved.recoveryPath}.`
          : "";
      await failSession(session, "unknown", `Created key could not be validated: ${detail}.${savedNote}`, true);
      return;
    }

    const expectedIssuer = normalizeAppStoreConnectIssuerId(session.selectedTeam.publicProviderId);
    if (expectedIssuer.ok && issuerCheck.value !== expectedIssuer.value) {
      // Still preserve the key in encrypted pending storage so it is never lost while refusing misattribution.
      const mismatchedCred: PendingAppleIdKey = {
        keyId: keyIdCheck.value,
        issuerId: issuerCheck.value,
        privateKeyPem: pemCheck.value,
        keyName,
        teamName: null,
        createdAt: new Date().toISOString(),
        projectKey: session.projectKey,
      };
      const preserved = await persistRecoveryFallback(mismatchedCred, path.basename(p8Path), pemCheck.value);
      if (preserved.encrypted || preserved.recoveryPath) {
        await fs.promises.rm(p8Path, { force: true }).catch(() => undefined);
      }
      finishMintPreserve();
      session.createdKey = { keyId: keyIdCheck.value, issuerId: issuerCheck.value, keyName, teamName: null };
      await failSession(
        session,
        "unknown",
        `Apple created key ${keyIdCheck.value} on a different team (${issuerCheck.value}) than selected (${expectedIssuer.value}). Revoke key ${keyIdCheck.value} at ${APP_STORE_CONNECT_KEYS_URL} or connect it explicitly.`,
        true,
      );
      return;
    }

    const mintedCredential: AppStoreConnectVaultCredential = {
      keyId: keyIdCheck.value,
      issuerId: issuerCheck.value,
      privateKeyPem: pemCheck.value,
      keyName,
      teamName: session.selectedTeam.name ?? null,
    };

    // Preserve the one-time `.p8` in encrypted pending storage (or a 0o600
    // recovery file outside `sessionDir`) BEFORE removing the plaintext temp file
    // so a failed verify/save never permanently loses it.
    const preserved = await persistRecoveryFallback(
      {
        ...mintedCredential,
        createdAt: new Date().toISOString(),
        projectKey: session.projectKey,
      },
      path.basename(p8Path),
      mintedCredential.privateKeyPem,
    );
    const pendingSaved = preserved.encrypted;
    if (preserved.encrypted || preserved.recoveryPath) {
      await fs.promises.rm(p8Path, { force: true }).catch(() => undefined);
    }
    finishMintPreserve();

    session.createdKey = {
      keyId: mintedCredential.keyId,
      issuerId: mintedCredential.issuerId,
      keyName,
      teamName: mintedCredential.teamName ?? null,
    };

    if (isStopped(session)) {
      deps.logger?.warn("app_store_connect.cancelled_after_key_mint", {
        keyId: mintedCredential.keyId,
        pendingSaved,
      });
      return;
    }

    setPhase(session, "verifying_key");
    try {
      const savedStatus = await deps.saveMintedCredential(
        mintedCredential,
        {
          addTeam: true,
          projectKey: session.projectKey,
          signal: session.abortController.signal,
          capturedDestination: session.capturedDestination,
        },
      );
      if (isStopped(session)) return;
      // Device storage is durable immediately so both encrypted pending and
      // disk fallback recovery files can be cleared right away. Account storage
      // only queues a `local:<seq>` upload here, so retain BOTH the encrypted
      // pending key AND any 0o600 recovery fallback file until server confirmation
      // so a later CAS conflict/rejection never destroys the only copy.
      if (savedStatus.storage !== "account") {
        deps.clearPendingKey?.(mintedCredential.keyId);
        if (preserved.recoveryPath) {
          await fs.promises.rm(preserved.recoveryPath, { force: true }).catch(() => undefined);
          await fs.promises.rmdir(path.dirname(preserved.recoveryPath)).catch(() => undefined);
        }
      }
      session.createdKey = null;
      session.status = savedStatus;
      if (session.selectedTeam) session.connectedTeamIds.add(session.selectedTeam.publicProviderId.toLowerCase());
      deps.logger?.info("app_store_connect.apple_id_connected", {
        keyId: mintedCredential.keyId,
        hasTeamName: Boolean(session.selectedTeam?.name),
      });
      if (!(await keepWarm(session))) await cleanupSession(session);
      setPhase(session, "completed");
    } catch (error) {
      if (isStopped(session)) return;
      const rawMessage = error instanceof Error ? error.message : String(error);
      const classified = classifyAppleIdError(rawMessage, "verify");
      const recoveryNote = pendingSaved
        ? `Apple created API key ${mintedCredential.keyId}, but verification did not finish (${rawMessage || classified.message}). The key is preserved encrypted on this computer; you can retry or revoke key ${mintedCredential.keyId} at ${APP_STORE_CONNECT_KEYS_URL}.`
        : preserved.recoveryPath
          ? `Apple created API key ${mintedCredential.keyId}, but verification did not finish (${rawMessage || classified.message}). The .p8 file was saved at ${preserved.recoveryPath} so you can connect it manually or revoke key ${mintedCredential.keyId} at ${APP_STORE_CONNECT_KEYS_URL}.`
          : `Apple created API key ${mintedCredential.keyId}, but verification did not finish (${rawMessage || classified.message}). Revoke key ${mintedCredential.keyId} at ${APP_STORE_CONNECT_KEYS_URL} if you do not intend to use it.`;
      await failSession(session, classified.kind, recoveryNote, true);
      return;
    } finally {
      if (!session.warm) await cleanupSession(session);
    }
  };

  /**
   * After a team is connected: when this Apple ID has another team left and
   * the sign-in has time to spare, stay signed in until `warm.until` so the
   * next team needs no second sign-in. Closes the 2FA bridge now; the
   * folder is wiped when the time is up.
   */
  const keepWarm = async (session: InternalSession): Promise<boolean> => {
    const until = Math.min(Date.now() + WARM_SESSION_MS, session.createdAt + SESSION_MAX_LIFETIME_MS - WARM_MINT_BUDGET_MS);
    // Teams this sign-in connected, and teams the account already had.
    const connected = [...session.connectedTeamIds, ...(session.status?.teams ?? []).map((team) => team.issuerId)];
    if (
      appleIdTeamsLeft(session.teams, connected).length === 0
      || until - Date.now() < WARM_SESSION_MIN_MS
      || isStopped(session)
    ) return false;
    session.password = null;
    if (session.ttlTimer) {
      clearTimeout(session.ttlTimer);
      session.ttlTimer = null;
    }
    endPendingCode(session);
    await closeCodeServer(session);
    // A cancel may have run while the server closed.
    if (isStopped(session)) return false;
    clearWarm(session);
    const timer = setTimeout(() => void cleanupSession(session), until - Date.now());
    timer.unref?.();
    // A brain that quits before the timer still wipes Apple's web session.
    const wipeOnExit = () => {
      try {
        fs.rmSync(session.sessionDir, { recursive: true, force: true });
      } catch {
        // Startup reclamation (`reclaimStaleAscTempDirs`) removes it next time.
      }
    };
    process.once("exit", wipeOnExit);
    session.warm = { until, timer, wipeOnExit };
    return true;
  };

  const inspectKeysThenMint = async (session: InternalSession): Promise<void> => {
    if (isStopped(session)) return;
    if (!session.selectedTeam?.publicProviderId) {
      await failSession(session, "no_team", "Select and confirm an Apple Developer team before continuing.", true);
      return;
    }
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
      signal: session.abortController.signal,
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
    if (listed.stdoutTruncated) {
      await failSession(
        session,
        "unknown",
        "The team's API key list was too large to read completely, so DAEX did not create a duplicate key. Connect with a .p8 key instead.",
        true,
      );
      return;
    }
    const inspected = inspectExistingDaexKey(listed.stdout);
    if (!inspected.ok) {
      const message = inspected.reason === "team_keys_unverified"
        ? "Could not verify team API keys for this team (only individual keys were visible), so DAEX did not create a duplicate key. Connect with a .p8 key instead."
        : "Could not read the team's existing API keys completely, so DAEX did not create a new key. Try again or connect with a .p8 key.";
      await failSession(session, "unknown", message, true);
      return;
    }
    if (inspected.key || inspected.unverifiedEmpty) {
      session.existingKey = inspected.key;
      setPhase(session, "existing_key");
      return;
    }
    await mintAndVerifyKey(session, DEFAULT_KEY_NAME);
  };

  const enumerateAvailableProviders = async (
    session: InternalSession,
    binaryPath: string,
    loginInfo: ParsedLoginResult,
  ): Promise<{ ok: true; providers: AppleIdTeamOption[] } | { ok: false; kind: AppleIdSignInErrorKind; message: string }> => {
    if (loginInfo.availableProviders.length > 0) {
      return { ok: true, providers: loginInfo.availableProviders };
    }
    const probe = await runner({
      binaryPath,
      args: [
        "web",
        "api-keys",
        "list",
        "--apple-id",
        session.appleId,
        "--public-provider-id",
        PROVIDER_PROBE_SENTINEL,
        "--output",
        "json",
      ],
      env: {
        ...buildBaseEnv(session),
        ASC_READ_ONLY: "1",
      },
      timeoutMs: COMMAND_TIMEOUT_MS,
      signal: session.abortController.signal,
      onSpawn: (child) => { session.activeChild = child; },
    });
    session.activeChild = null;
    if (isStopped(session)) return { ok: false, kind: "unknown", message: "Sign-in was cancelled." };
    if (probe.timedOut) {
      return { ok: false, kind: "timeout", message: "Apple took too long to load your developer teams. Try again or connect with a .p8 key." };
    }
    if (probe.stdoutTruncated || probe.stderrTruncated) {
      return {
        ok: false,
        kind: "unknown",
        message: "The list of Apple Developer teams was truncated, so DAEX did not create a key. Connect with a .p8 key instead.",
      };
    }
    const providers = parseAvailableProvidersFromError(`${probe.stderr}\n${probe.stdout}`);
    if (providers.length === 0) {
      return {
        ok: false,
        kind: "no_team",
        message: "Could not confirm which Apple Developer team this Apple ID belongs to, so DAEX did not create a key. Try signing in again or connect with a .p8 key.",
      };
    }
    if (loginInfo.publicProviderId) {
      const activeKey = loginInfo.publicProviderId.toLowerCase();
      providers.sort((a, b) => {
        const aMatch = a.publicProviderId.toLowerCase() === activeKey ? 0 : 1;
        const bMatch = b.publicProviderId.toLowerCase() === activeKey ? 0 : 1;
        return aMatch - bMatch;
      });
    }
    return { ok: true, providers };
  };

  const runLogin = async (session: InternalSession, securityKeyPin?: string): Promise<void> => {
    try {
      const binaryPath = await deps.resolveBinaryPath();
      session.binaryPath = binaryPath;
      if (isStopped(session)) return;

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
        if (isStopped(session)) return;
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
        signal: session.abortController.signal,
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
      const enumerated = await enumerateAvailableProviders(session, binaryPath, loginInfo);
      if (isStopped(session)) return;
      if (!enumerated.ok) {
        await failSession(session, enumerated.kind, enumerated.message, true);
        return;
      }
      // Always require explicit user confirmation of the team before listing or minting an Admin key.
      session.teams = enumerated.providers;
      if (!session.issuerId && enumerated.providers.length === 1) {
        session.issuerId = enumerated.providers[0]!.publicProviderId;
      }
      setPhase(session, "needs_team");
    } catch (error) {
      session.password = null;
      if (!isStopped(session)) {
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
      if (s.stopped && s.dirRemoved && (s.phase === "completed" || s.phase === "cancelled" || s.phase === "error")) {
        // Keep recently settled snapshots briefly for any trailing poll, then evict when > 10 sessions.
        if (sessions.size > 10) sessions.delete(id);
      }
    }
    if (pendingCleanupDirs.size > 0) void retryPendingCleanups();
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
      const capturedDestination = deps.captureDestination?.();
      // Validate writable destination immediately so withheld/unreadable accounts fail before Apple sign-in.
      deps.validateDestination?.(capturedDestination);
      pruneStaleSessions();

      const tempBase = deps.tempRoot ?? os.tmpdir();
      await fs.promises.mkdir(tempBase, { recursive: true });
      const sessionDir = await fs.promises.mkdtemp(path.join(tempBase, "daex-asc-signin-"));
      await fs.promises.chmod(sessionDir, 0o700).catch(() => undefined);
      await fs.promises.writeFile(path.join(sessionDir, ASC_TEMP_OWNER_PID_FILE), `${process.pid}\n`, { mode: 0o600 }).catch(() => undefined);

      const session: InternalSession = {
        id: randomUUID(),
        appleId,
        password,
        method,
        phoneId: rawArgs.phoneId,
        projectKey: rawArgs.projectKey?.trim() || null,
        capturedDestination,
        abortController: new AbortController(),
        sessionDir,
        helperScriptPath: path.join(sessionDir, "get-2fa.cjs"),
        helperEnv: {},
        server: null,
        serverPort: null,
        serverToken: randomBytes(24).toString("hex"),
        pendingCodeRes: null,
        activeChild: null,
        createdAt: Date.now(),
        ttlTimer: null,
        stopped: false,
        dirRemoved: false,
        phase: "authenticating",
        phoneHint: null,
        phones: [],
        teams: [],
        selectedTeam: null,
        existingKey: null,
        createdKey: null,
        issuerId: null,
        error: null,
        errorKind: null,
        suggestManualP8: false,
        status: null,
        binaryPath: null,
        waiters: new Set(),
        warm: null,
        connectedTeamIds: new Set(),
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
      const reuse = session.phase === "completed" && isWarm(session);
      if (session.phase !== "needs_team" && !reuse) {
        if (session.phase === "completed") throw new Error("Apple signed you out. Sign in again to add another team.");
        return buildSnapshot(session);
      }
      const picked = session.teams.find((t) => t.publicProviderId.toLowerCase() === publicProviderId.trim().toLowerCase());
      if (!picked) throw new Error("Pick one of the listed Apple Developer teams.");
      if (reuse) {
        if (session.connectedTeamIds.has(picked.publicProviderId.toLowerCase())) throw new Error("That team is already connected.");
        // The same Apple sign-in, a new team: start this team's steps clean,
        // with no `.p8` from the last team left where the next mint looks.
        clearWarm(session);
        await fs.promises.rm(path.join(session.sessionDir, "keys"), { recursive: true, force: true }).catch((error: unknown) => {
          deps.logger?.warn("app_store_connect.signin_keys_reset_failed", { message: error instanceof Error ? error.message : String(error) });
        });
        // Cancelled while the folder was emptied: nothing more for this session.
        if (isStopped(session)) return buildSnapshot(session);
        session.existingKey = null;
        session.createdKey = null;
        session.status = null;
        session.error = null;
        session.errorKind = null;
        session.suggestManualP8 = false;
        setPhase(session, "needs_team");
      }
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

    /**
     * The newest completed sign-in that can still add a team without signing
     * in again, as the team step (`needs_team`), or null. Its `selectTeam`
     * runs the next team's key steps on the same Apple sign-in.
     */
    warmSession(): AppleIdSignInSnapshot | null {
      let newest: InternalSession | null = null;
      for (const session of sessions.values()) {
        if (!isWarm(session)) continue;
        // Started under another DAEX account (or signed out since): never shown, wiped now.
        try {
          deps.validateDestination?.(session.capturedDestination);
        } catch {
          void cleanupSession(session);
          continue;
        }
        if (!newest || session.createdAt > newest.createdAt) newest = session;
      }
      // Ready for the next team: the snapshot says so, the client shows the team step.
      return newest ? { ...buildSnapshot(newest), phase: "needs_team" } : null;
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
      await retryPendingCleanups();
    },
  };
}

export type AppleIdSignInManager = ReturnType<typeof createAppleIdSignInManager>;
