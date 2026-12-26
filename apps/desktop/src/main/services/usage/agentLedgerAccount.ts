/**
 * Local-first store, deterministic privacy scrubber, access-flag cache, and
 * background uploader for the opt-in account-linked Agent Friction & Feedback
 * Ledger.
 *
 * Modeled after `spendCapAccount.ts`:
 * - **Access flag.** Cached per signed-in Clerk account in
 *   `<adeHome>/ledger/agent-ledger-state.json` and refreshed from
 *   `GET /account/ledger/status` at most once every 10 minutes (or on sign-in).
 *   Fails closed (`false`) when signed out or before the server confirms opt-in.
 *   Publishes to `setAgentLedgerPromptEnabled` so prompt assembly gates cleanly.
 * - **Scrubbing.** Before an entry is even written to disk, `scrubAgentLedgerText`
 *   strips secrets (`redactSecrets`), closed and unclosed fenced code blocks,
 *   absolute POSIX/Windows/UNC paths, known local project/repo/branch/username/
 *   hostname identifiers, emails, IPs, and non-DAEX URLs.
 * - **Queue & Upsert.** Entries are stored keyed by `(sessionId, key)` outside
 *   every git worktree, so lane deletion/rebase never loses them and `git status`
 *   stays clean. Re-recording the same `(sessionId, key)` merges updates,
 *   increments `hitCount` and a monotonic `rev`, and marks the entry dirty.
 * - **Account isolation.** Switching accounts or signing out drops the previous
 *   account's cached flag and pending queue so nothing ever uploads under
 *   another person.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  AGENT_LEDGER_COMMAND_MAX,
  AGENT_LEDGER_MAX_BATCH,
  AGENT_LEDGER_MAX_NEW_PER_SESSION_DAY,
  AGENT_LEDGER_META_MAX,
  AGENT_LEDGER_SENTIMENT_MAX,
  AGENT_LEDGER_SESSION_ID_PATTERN,
  AGENT_LEDGER_SESSION_WINDOW_MS,
  AGENT_LEDGER_SUMMARY_MAX,
  AGENT_LEDGER_SURFACE_MAX,
  AGENT_LEDGER_WISH_MAX,
  isAgentLedgerCategory,
  isAgentLedgerSeverity,
  isAgentLedgerSource,
  isAgentLedgerStatus,
  normalizeAgentLedgerKey,
  setAgentLedgerAccessRefresh,
  setAgentLedgerPromptEnabled,
  type AgentLedgerCategory,
  type AgentLedgerDeleteResponse,
  type AgentLedgerEntryPayload,
  type AgentLedgerReportRequest,
  type AgentLedgerReportResult,
  type AgentLedgerSeverity,
  type AgentLedgerSource,
  type AgentLedgerStatus,
  type AgentLedgerStatusResponse,
} from "../../../shared/agentLedger";
import { redactSecrets, writeTextAtomic } from "../shared/utils";

type Logger = {
  info: (event: string, meta?: Record<string, unknown>) => void;
  warn: (event: string, meta?: Record<string, unknown>) => void;
};

export type AgentLedgerAccountApi = {
  agentLedgerStatus(): Promise<AgentLedgerStatusResponse | null>;
  reportAgentLedgerEntries(report: AgentLedgerReportRequest): Promise<AgentLedgerReportResult | null>;
  deleteAgentLedgerEntries(expectedUserId?: string | null): Promise<AgentLedgerDeleteResponse | null>;
};

export type AgentLedgerAccountDeps = {
  adeHome: string;
  api: () => Promise<AgentLedgerAccountApi | null>;
  accountUserId: () => string | null;
  machineKey: () => string | null;
  daexVersion?: () => string | null;
  channel?: () => string | null;
  isCloud?: () => boolean;
  logger?: Logger | null;
  now?: () => number;
};

export type AgentLedgerScrubContext = {
  projectRoot?: string | null;
  repoName?: string | null;
  branchName?: string | null;
  homeDir?: string | null;
  username?: string | null;
  hostname?: string | null;
};

export type AgentLedgerRecordInput = {
  expectedUserId?: string | null;
  sessionId: string;
  key?: string | null;
  category?: AgentLedgerCategory;
  source?: AgentLedgerSource;
  status?: AgentLedgerStatus;
  severity?: AgentLedgerSeverity;
  surface?: string | null;
  summary: string;
  wish?: string | null;
  userSentiment?: string | null;
  commandOrError?: string | null;
  provider?: string | null;
  model?: string | null;
  chatMode?: string | null;
  isRemote?: boolean;
  scrubContext?: AgentLedgerScrubContext;
};

export type KeptLedgerEntry = AgentLedgerEntryPayload & {
  hitCount: number;
  firstSeenAt: number;
  updatedAt: number;
  rev: number;
  dirty: boolean;
  ackedAt: number | null;
};

type StateFile = {
  v: 1;
  account: string | null;
  enabled: boolean;
  statusCheckedAt: number | null;
  clearGeneration: number;
  entries: Record<string, KeptLedgerEntry>;
};

export type AgentLedgerRecordResult =
  | { ok: true; key: string; status: AgentLedgerStatus; hitCount: number; queued: boolean }
  | { ok: false; code: "disabled" | "invalid" | "session_cap"; message: string };

export type AgentLedgerStatusSnapshot = {
  enabled: boolean;
  statusCheckedAt: number | null;
  pendingCount: number;
  totalLocalEntries: number;
};

export type AgentLedgerAccount = {
  currentAccountUserId(): string | null;
  isEnabled(): boolean;
  /** Read the cached entitlement without changing account scope or writing to disk. */
  cachedTriggerScope?(): string | null;
  refreshAccess(force?: boolean): Promise<boolean>;
  record(input: AgentLedgerRecordInput): AgentLedgerRecordResult;
  listSession(sessionId: string): KeptLedgerEntry[];
  status(): AgentLedgerStatusSnapshot;
  flush(): Promise<{ sent: number; remaining: number }>;
  clearMyData(): Promise<{ ok: boolean; deletedLocal: number; deletedRemote: number | null; error?: string }>;
  dispose(): void;
};

const STATE_FILE = "agent-ledger-state.json";
const STATUS_CACHE_MS = 10 * 60_000;
const STATUS_RETRY_MS = 60_000;
const FLUSH_DEBOUNCE_MS = 3_000;
const FLUSH_RETRY_MIN_MS = 30_000;
const FLUSH_RETRY_MAX_MS = 15 * 60_000;
const DAILY_LIMIT_RETRY_MS = 60 * 60_000;
const MAX_LOCAL_ENTRIES = 1_500;
/** Keep serialized JSON upload payloads comfortably under the Worker's 256 KB body cap. */
const MAX_UPLOAD_BATCH_BYTES = 200_000;
const QUOTED_DOUBLE_PATH_RE = /"(?:\/[^"\r\n/]+\/[^"\r\n]+|[A-Za-z]:[\\/][^"\r\n]+|(?:\\\\|\/\/)[A-Za-z0-9._-]+[\\/][^"\r\n]+|~[\\/][^"\r\n]+)"/g;
const QUOTED_SINGLE_PATH_RE = /'(?:\/[^'\r\n/]+\/[^'\r\n]+|[A-Za-z]:[\\/][^'\r\n]+|(?:\\\\|\/\/)[A-Za-z0-9._-]+[\\/][^'\r\n]+|~[\\/][^'\r\n]+)'/g;
const QUOTED_BACKTICK_PATH_RE = /`(?:\/[^`\r\n/]+\/[^`\r\n]+|[A-Za-z]:[\\/][^`\r\n]+|(?:\\\\|\/\/)[A-Za-z0-9._-]+[\\/][^`\r\n]+|~[\\/][^`\r\n]+)`/g;
const ALLOWED_URL_HOSTS = new Set(["ade-app.dev", "daex.dev", "docs.daex.dev"]);
/**
 * Bare words never scrubbed as a repo/branch/host/user name: they also appear
 * in ordinary prose and tool names. Includes default container/cloud/CI OS
 * usernames (DAEX Cloud VMs run as `node`). Paths and emails holding these
 * names are still scrubbed by the earlier path and email passes.
 */
const GENERIC_SKIP = new Set([
  "main", "master", "dev", "test", "work", "home", "root", "user", "admin", "code", "docs", "apps", "daex", "ade",
  "node", "ubuntu", "debian", "fedora", "centos", "alpine", "runner", "vscode", "codespace", "codespaces",
  "gitpod", "coder", "docker", "vagrant", "jenkins", "builder", "build", "ec2-user", "azureuser", "cloud-user",
  "guest", "nobody", "daemon", "www-data", "agent", "worker", "developer",
]);

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function readErrorCode(error: unknown): string | null {
  if (!error || typeof error !== "object" || !("code" in error)) return null;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : null;
}

type HostContext = { homeDir: string | null; username: string | null; hostname: string | null };
let cachedHostContext: HostContext | null = null;

function defaultHostContext(): HostContext {
  if (cachedHostContext) return cachedHostContext;
  let homeDir: string | null = null;
  let username: string | null = null;
  let hostname: string | null = null;
  try { homeDir = os.homedir() || null; } catch { /* OS env may omit homedir */ }
  try { username = os.userInfo().username || null; } catch { /* sandboxed env may omit passwd entry */ }
  try { hostname = os.hostname() || null; } catch { /* ignore */ }
  cachedHostContext = { homeDir, username, hostname };
  return cachedHostContext;
}

/**
 * Deterministically scrubs secrets, code blocks, absolute POSIX/Windows/UNC
 * paths, local repo/branch/user/host identifiers, emails, IPs, and non-DAEX
 * URLs before any ledger string is saved or uploaded.
 */
export function scrubAgentLedgerText(
  raw: string | null | undefined,
  maxChars: number,
  context: AgentLedgerScrubContext = {},
): string | null {
  if (typeof raw !== "string") return null;
  let text = raw.replace(/\r\n/g, "\n").trim();
  if (!text) return null;

  // 1. Strip fenced code blocks (closed pairs and trailing unclosed fences).
  text = text.replace(/```[\s\S]*?```/g, "[code omitted]");
  text = text.replace(/```[\s\S]*$/g, "[code omitted]");

  // 2. Run DAEX's built-in secret redactor (API keys, JWTs, bearer tokens, PEM blocks, etc.).
  text = redactSecrets(text, "[REDACTED]");

  // 3. Strip emails, IPv4 addresses, and non-DAEX URLs before path stripping so
  //    `https://...` isn't partially matched by UNC `//host/path`.
  text = text.replace(/\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/g, "<email>");
  text = text.replace(/\b(?:\d{1,3}\.){3}\d{1,3}(?::\d{1,5})?\b/g, "<ip>");
  text = text.replace(/\bhttps?:\/\/[^\s"'<>]+/gi, (match) => {
    try {
      const parsed = new URL(match);
      if (ALLOWED_URL_HOSTS.has(parsed.hostname.toLowerCase())) {
        return `${parsed.protocol}//${parsed.hostname}${parsed.pathname.slice(0, 40)}`;
      }
    } catch {
      // fall through to redaction
    }
    return "<url>";
  });

  // 4. Strip quoted absolute paths first (matching each delimiter independently
  //    so spaces and embedded apostrophes/quotes such as
  //    `"D:\Client's Projects\Acme\notes.txt"` don't leak trailing segments),
  //    then strip unquoted POSIX, Windows, UNC, and home paths before prefix
  //    replacements run.
  text = text.replace(QUOTED_DOUBLE_PATH_RE, '"<path>"');
  text = text.replace(QUOTED_SINGLE_PATH_RE, "'<path>'");
  text = text.replace(QUOTED_BACKTICK_PATH_RE, "`<path>`");
  text = text.replace(/(?<=^|[\s"'`([=,])\/[A-Za-z0-9._-]+\/[^\s"'`,;)]+/g, "<path>");
  text = text.replace(/\b[A-Za-z]:[\\/](?:[^\s"'`,;)]+)/g, "<path>");
  text = text.replace(/(?<![A-Za-z0-9_:])(?:\\\\|\/\/)[A-Za-z0-9._-]+[\\/][^\s"'`,;)]+/g, "<path>");
  text = text.replace(/(?<![A-Za-z0-9_])~[\\/][^\s"'`,;)]+/g, "<path>");

  // 5. Replace known local identifiers (including any trailing subpath segments
  //    attached to `projectRoot` or `homeDir`).
  const needsHost = context.homeDir === undefined || context.username === undefined || context.hostname === undefined;
  const host = needsHost ? defaultHostContext() : null;
  const homeDir = context.homeDir !== undefined ? context.homeDir : (host?.homeDir ?? null);
  const username = context.username !== undefined ? context.username : (host?.username ?? null);
  const hostname = context.hostname !== undefined ? context.hostname : (host?.hostname ?? null);
  const projectRoot = context.projectRoot?.trim() || null;
  const folderName = projectRoot ? path.basename(projectRoot) : null;

  const exactPaths = [projectRoot, homeDir]
    .filter((value): value is string => typeof value === "string" && value.trim().length >= 3)
    .sort((a, b) => b.length - a.length);
  for (const localPath of exactPaths) {
    const normalized = localPath.replace(/\\/g, "/");
    for (const variant of new Set([localPath, normalized, localPath.replace(/\//g, "\\")])) {
      text = text.replace(new RegExp(`${escapeRegExp(variant)}(?:[\\\\/][^\\s"'\`,;)]*)?`, "gi"), "<path>");
    }
  }

  const localNames: Array<{ value: string | null | undefined; token: string }> = [
    { value: context.repoName, token: "<repo>" },
    { value: folderName, token: "<repo>" },
    { value: context.branchName, token: "<branch>" },
    { value: hostname, token: "<host>" },
    { value: username, token: "<user>" },
  ];
  for (const item of localNames) {
    const val = item.value?.trim();
    if (!val || val.length < 4 || GENERIC_SKIP.has(val.toLowerCase())) continue;
    text = text.replace(new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(val)}(?![A-Za-z0-9_])`, "gi"), item.token);
  }

  // 6. Collapse whitespace and clip cleanly to max length.
  text = text.replace(/[\u0000-\u001f]+/g, " ").replace(/\s+/g, " ").trim();
  if (!text) return null;
  return text.length <= maxChars ? text : `${text.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

function emptyState(account: string | null): StateFile {
  return { v: 1, account, enabled: false, statusCheckedAt: null, clearGeneration: 0, entries: {} };
}

function readStateFile(filePath: string, logger?: Logger | null): StateFile {
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw) as Partial<StateFile> | null;
    if (!parsed || parsed.v !== 1 || typeof parsed.entries !== "object" || !parsed.entries) {
      logger?.warn("agent_ledger.state_corrupt", { reason: "unexpected_shape" });
      return emptyState(null);
    }
    const entries: Record<string, KeptLedgerEntry> = {};
    for (const [key, entry] of Object.entries(parsed.entries as Record<string, KeptLedgerEntry>)) {
      if (!entry || typeof entry !== "object") continue;
      entries[key] = { ...entry, rev: typeof entry.rev === "number" && Number.isFinite(entry.rev) ? entry.rev : 1 };
    }
    return {
      v: 1,
      account: typeof parsed.account === "string" ? parsed.account : null,
      enabled: parsed.enabled === true,
      statusCheckedAt: typeof parsed.statusCheckedAt === "number" && Number.isFinite(parsed.statusCheckedAt) ? parsed.statusCheckedAt : null,
      clearGeneration:
        typeof parsed.clearGeneration === "number" && Number.isSafeInteger(parsed.clearGeneration) && parsed.clearGeneration >= 0
          ? parsed.clearGeneration
          : 0,
      entries,
    };
  } catch (error) {
    if (readErrorCode(error) !== "ENOENT") {
      logger?.warn("agent_ledger.state_read_failed", { error: error instanceof Error ? error.message : String(error) });
    }
    return emptyState(null);
  }
}

function deriveScrubbedLedgerKey(scrubbedSurface: string, scrubbedSummary: string): string {
  const hash = crypto
    .createHash("sha256")
    .update(`${scrubbedSurface}\0${scrubbedSummary}`)
    .digest("hex")
    .slice(0, 6);
  const cleaned = `${scrubbedSurface !== "daex" ? scrubbedSurface : ""} ${scrubbedSummary}`
    .replace(/<(?:repo|branch|user|host|path|email|ip|url)>/gi, " ")
    .replace(/\[(?:redacted|code omitted)\]/gi, " ")
    .trim();
  const words = cleaned.split(/\s+/).filter(Boolean).slice(0, 6).join(" ");
  const prefix = normalizeAgentLedgerKey(words.slice(0, 48)).replace(/[-._]+$/, "");
  return prefix ? normalizeAgentLedgerKey(`${prefix}-${hash}`) : `entry-${hash}`;
}

export function createAgentLedgerAccount(deps: AgentLedgerAccountDeps): AgentLedgerAccount {
  const now = () => deps.now?.() ?? Date.now();
  const stateDir = path.join(deps.adeHome, "ledger");
  const statePath = path.join(stateDir, STATE_FILE);
  let state = readStateFile(statePath, deps.logger);
  let accountGeneration = 0;
  let accessEpoch = 0;
  let accessInFlight: { account: string; generation: number; epoch: number; promise: Promise<boolean> } | null = null;
  let lastAccessAttemptAt = 0;
  let flushInFlight: Promise<{ sent: number; remaining: number }> | null = null;
  let flushTimer: ReturnType<typeof setTimeout> | null = null;
  let scheduledFlushAt: number | null = null;
  let retryDelayMs = FLUSH_RETRY_MIN_MS;
  let disposed = false;

  const persist = (): boolean => {
    try {
      fs.mkdirSync(stateDir, { recursive: true });
      writeTextAtomic(statePath, JSON.stringify(state));
      return true;
    } catch (error) {
      deps.logger?.warn("agent_ledger.state_write_failed", { error: error instanceof Error ? error.message : String(error) });
      return false;
    }
  };

  const syncClearGeneration = (serverGen: number | undefined): boolean => {
    if (typeof serverGen === "number" && Number.isSafeInteger(serverGen) && serverGen > state.clearGeneration) {
      state.entries = {};
      state.clearGeneration = serverGen;
      return true;
    }
    return false;
  };

  const syncAccountScope = (): string | null => {
    const active = deps.accountUserId();
    if (active !== state.account) {
      accountGeneration += 1;
      accessEpoch += 1;
      state = emptyState(active);
      lastAccessAttemptAt = 0;
      setAgentLedgerPromptEnabled(false);
      persist();
    }
    return active;
  };

  // Initialize runtime prompt flag from persisted state only if it matches the currently signed-in account.
  {
    const active = deps.accountUserId();
    if (active && state.account === active) {
      setAgentLedgerPromptEnabled(state.enabled);
    } else {
      setAgentLedgerPromptEnabled(false);
    }
  }

  const pruneLocalEntries = (): void => {
    const pairs = Object.entries(state.entries);
    if (pairs.length <= MAX_LOCAL_ENTRIES) return;
    // Drop oldest already-acked entries first; only drop dirty entries if still over limit.
    pairs.sort(([, left], [, right]) => {
      if (left.dirty !== right.dirty) return left.dirty ? 1 : -1;
      return left.updatedAt - right.updatedAt;
    });
    const toDrop = pairs.length - MAX_LOCAL_ENTRIES;
    for (let i = 0; i < toDrop; i += 1) {
      const pair = pairs[i];
      if (pair) delete state.entries[pair[0]];
    }
  };

  const scheduleFlush = (delayMs: number): void => {
    if (disposed) return;
    if (flushTimer) clearTimeout(flushTimer);
    scheduledFlushAt = now() + delayMs;
    flushTimer = setTimeout(() => {
      flushTimer = null;
      scheduledFlushAt = null;
      void flush();
    }, delayMs);
    flushTimer.unref?.();
  };

  const refreshAccess = async (force = false): Promise<boolean> => {
    if (disposed) return false;
    const active = syncAccountScope();
    if (!active) {
      setAgentLedgerPromptEnabled(false);
      return false;
    }
    const ts = now();
    if (!force && state.statusCheckedAt !== null && ts - state.statusCheckedAt < STATUS_CACHE_MS) {
      setAgentLedgerPromptEnabled(state.enabled);
      return state.enabled;
    }
    if (!force && ts - lastAccessAttemptAt < STATUS_RETRY_MS) {
      return state.enabled;
    }
    if (
      accessInFlight &&
      accessInFlight.account === active &&
      accessInFlight.generation === accountGeneration &&
      accessInFlight.epoch === accessEpoch
    ) {
      return accessInFlight.promise;
    }

    const gen = accountGeneration;
    const epoch = accessEpoch;
    lastAccessAttemptAt = ts;
    let requestPromise: Promise<boolean> | null = null;
    requestPromise = (async () => {
      try {
        const api = await deps.api();
        if (!api) {
          if (accountGeneration === gen && accessEpoch === epoch && syncAccountScope() === active) {
            setAgentLedgerPromptEnabled(false);
          }
          return false;
        }
        const answer = await api.agentLedgerStatus();
        if (accountGeneration !== gen || accessEpoch !== epoch || syncAccountScope() !== active) return false;
        if (!answer) {
          // Server doesn't serve ledger routes yet (404): stay disabled cleanly.
          state.enabled = false;
          state.statusCheckedAt = now();
          setAgentLedgerPromptEnabled(false);
          persist();
          return false;
        }
        state.enabled = answer.enabled === true;
        state.statusCheckedAt = now();
        syncClearGeneration(answer.clearGeneration);
        setAgentLedgerPromptEnabled(state.enabled);
        persist();
        if (state.enabled && Object.values(state.entries).some((entry) => entry.dirty)) {
          scheduleFlush(FLUSH_DEBOUNCE_MS);
        }
        return state.enabled;
      } catch (error) {
        deps.logger?.warn("agent_ledger.status_check_failed", { error: error instanceof Error ? error.message : String(error) });
        return accountGeneration === gen ? state.enabled : false;
      }
    })().finally(() => {
      if (accessInFlight?.promise === requestPromise) {
        accessInFlight = null;
      }
    });

    accessInFlight = { account: active, generation: gen, epoch, promise: requestPromise };
    return requestPromise;
  };

  const currentAccountUserId = (): string | null => syncAccountScope();

  const isEnabled = (): boolean => {
    const active = syncAccountScope();
    if (!active) return false;
    return state.enabled;
  };

  const record = (input: AgentLedgerRecordInput): AgentLedgerRecordResult => {
    const active = syncAccountScope();
    if (input.expectedUserId !== undefined && input.expectedUserId !== active) {
      return { ok: false, code: "disabled", message: "Active DAEX account changed while recording ledger entry." };
    }
    if (!active || !state.enabled) {
      return { ok: false, code: "disabled", message: "Agent feedback ledger is not enabled for this account." };
    }
    const sessionId = input.sessionId.trim();
    const scrubCtx = input.scrubContext ?? {};
    if (!sessionId || !AGENT_LEDGER_SESSION_ID_PATTERN.test(sessionId)) {
      return { ok: false, code: "invalid", message: "A valid sessionId is required." };
    }
    if (input.category !== undefined && !isAgentLedgerCategory(input.category)) {
      return { ok: false, code: "invalid", message: "Invalid ledger category." };
    }
    if (input.source !== undefined && !isAgentLedgerSource(input.source)) {
      return { ok: false, code: "invalid", message: "Invalid ledger source." };
    }
    if (input.status !== undefined && !isAgentLedgerStatus(input.status)) {
      return { ok: false, code: "invalid", message: "Invalid ledger status." };
    }
    if (input.severity !== undefined && !isAgentLedgerSeverity(input.severity)) {
      return { ok: false, code: "invalid", message: "Invalid ledger severity." };
    }
    const rawSurface = typeof input.surface === "string" ? input.surface.trim() : "";
    const explicitSurface = rawSurface ? scrubAgentLedgerText(rawSurface, AGENT_LEDGER_SURFACE_MAX, scrubCtx) : null;
    if (rawSurface && !explicitSurface) {
      return { ok: false, code: "invalid", message: "Invalid --surface after scrubbing." };
    }
    const summary = scrubAgentLedgerText(input.summary, AGENT_LEDGER_SUMMARY_MAX, scrubCtx);
    if (!summary) {
      return { ok: false, code: "invalid", message: "Summary must be non-empty after scrubbing." };
    }

    // Scrub local repo/branch/user/host identifiers out of both explicit and
    // auto-derived keys through the same canonicalization path so generated keys
    // never leak hyphenated local names and stay identical when reused as `--key`.
    const rawKey = typeof input.key === "string" ? input.key.trim() : "";
    const candidateKey = rawKey || deriveScrubbedLedgerKey(explicitSurface ?? "daex", summary);
    const scrubbedKeyRaw = scrubAgentLedgerText(candidateKey, AGENT_LEDGER_SUMMARY_MAX, scrubCtx) ?? "";
    const key = normalizeAgentLedgerKey(scrubbedKeyRaw.replace(/<(?:repo|branch|user|host|path|email|ip|url)>/g, "redacted"));
    if (!key) {
      return { ok: false, code: "invalid", message: "Invalid --key slug." };
    }

    const wish = scrubAgentLedgerText(input.wish, AGENT_LEDGER_WISH_MAX, scrubCtx);
    const userSentiment = scrubAgentLedgerText(input.userSentiment, AGENT_LEDGER_SENTIMENT_MAX, scrubCtx);
    const commandOrError = scrubAgentLedgerText(input.commandOrError, AGENT_LEDGER_COMMAND_MAX, scrubCtx);
    const provider = scrubAgentLedgerText(input.provider, AGENT_LEDGER_META_MAX, scrubCtx);
    const model = scrubAgentLedgerText(input.model, AGENT_LEDGER_META_MAX, scrubCtx);
    const chatMode = scrubAgentLedgerText(input.chatMode, AGENT_LEDGER_META_MAX, scrubCtx);

    const compositeKey = `${sessionId}\0${key}`;
    const existing = state.entries[compositeKey];
    if (!existing) {
      const since = now() - AGENT_LEDGER_SESSION_WINDOW_MS;
      const addedToday = Object.values(state.entries)
        .filter((entry) => entry.sessionId === sessionId && entry.firstSeenAt > since).length;
      if (addedToday >= AGENT_LEDGER_MAX_NEW_PER_SESSION_DAY) {
        return {
          ok: false,
          code: "session_cap",
          message: `This chat already added ${AGENT_LEDGER_MAX_NEW_PER_SESSION_DAY} ledger entries in the last 24 hours. Update an existing --key instead.`,
        };
      }
    }

    // Preserve previously recorded classification fields when updating an existing
    // key with omitted optional flags; apply defaults only for new entries.
    const category: AgentLedgerCategory = input.category ?? existing?.category ?? "other";
    const source: AgentLedgerSource = input.source ?? existing?.source ?? "agent_friction";
    const status: AgentLedgerStatus = input.status ?? existing?.status ?? "open";
    const severity: AgentLedgerSeverity = input.severity ?? existing?.severity ?? "papercut";
    const surface = explicitSurface ?? existing?.surface ?? "daex";

    const ts = now();
    const next: KeptLedgerEntry = {
      sessionId,
      key,
      category,
      source,
      status,
      severity,
      surface,
      summary,
      wish: wish ?? existing?.wish ?? null,
      userSentiment: userSentiment ?? existing?.userSentiment ?? null,
      commandOrError: commandOrError ?? existing?.commandOrError ?? null,
      hitCount: existing ? Math.min(existing.hitCount + 1, 1_000) : 1,
      daexVersion: deps.daexVersion?.() ?? existing?.daexVersion ?? null,
      channel: deps.channel?.() ?? existing?.channel ?? null,
      os: process.platform,
      arch: process.arch,
      provider: provider ?? existing?.provider ?? null,
      model: model ?? existing?.model ?? null,
      chatMode: chatMode ?? existing?.chatMode ?? null,
      isCloud: deps.isCloud?.() ?? existing?.isCloud ?? false,
      isRemote: input.isRemote ?? existing?.isRemote ?? false,
      firstSeenAt: existing?.firstSeenAt ?? ts,
      updatedAt: ts,
      rev: (existing?.rev ?? 0) + 1,
      dirty: true,
      ackedAt: existing?.ackedAt ?? null,
    };

    state.entries[compositeKey] = next;
    pruneLocalEntries();
    persist();
    scheduleFlush(FLUSH_DEBOUNCE_MS);
    return { ok: true, key, status: next.status, hitCount: next.hitCount, queued: true };
  };

  const listSession = (sessionId: string): KeptLedgerEntry[] => {
    syncAccountScope();
    const trimmed = sessionId.trim();
    if (!trimmed) return [];
    return Object.values(state.entries)
      .filter((entry) => entry.sessionId === trimmed)
      .sort((a, b) => b.updatedAt - a.updatedAt);
  };

  const status = (): AgentLedgerStatusSnapshot => {
    syncAccountScope();
    const all = Object.values(state.entries);
    return {
      enabled: state.enabled,
      statusCheckedAt: state.statusCheckedAt,
      pendingCount: all.filter((entry) => entry.dirty).length,
      totalLocalEntries: all.length,
    };
  };

  const flush = async (): Promise<{ sent: number; remaining: number }> => {
    if (disposed) return { sent: 0, remaining: 0 };
    if (flushInFlight) return flushInFlight;

    let promise: Promise<{ sent: number; remaining: number }> | null = null;
    const startGeneration = accountGeneration;
    promise = (async (): Promise<{ sent: number; remaining: number }> => {
      let sent = 0;
      let hitDailyLimit = false;
      let unsupportedServer = false;
      let hadError = false;
      const active = syncAccountScope();
      const gen = accountGeneration;
      try {
        if (!active || !state.enabled) {
          return { sent: 0, remaining: 0 };
        }
        const dirtyKeys = Object.keys(state.entries).filter((k) => state.entries[k]?.dirty);
        if (dirtyKeys.length === 0) {
          return { sent: 0, remaining: 0 };
        }

        const api = await deps.api();
        if (disposed || accountGeneration !== gen || syncAccountScope() !== active || !state.enabled) {
          return { sent: 0, remaining: 0 };
        }
        if (!api) {
          scheduleFlush(retryDelayMs);
          retryDelayMs = Math.min(retryDelayMs * 2, FLUSH_RETRY_MAX_MS);
          return { sent: 0, remaining: dirtyKeys.length };
        }

        const machineKey = deps.machineKey();
        const batchClearGen = state.clearGeneration;
        // Partition dirty entries by both batch count and serialized UTF-8 byte
        // size so uploads stay comfortably under the Worker's 256 KB body limit.
        const batches: Array<{
          entries: AgentLedgerEntryPayload[];
          meta: Array<{ key: string; rev: number }>;
        }> = [];
        const envelopeOverhead = Buffer.byteLength(
          JSON.stringify({ expectedUserId: active, machineKey, clearGeneration: batchClearGen, entries: [] }),
          "utf8",
        );
        let curEntries: AgentLedgerEntryPayload[] = [];
        let curMeta: Array<{ key: string; rev: number }> = [];
        let curBytes = envelopeOverhead;
        for (const k of dirtyKeys) {
          const entry = state.entries[k];
          if (!entry || !entry.dirty) continue;
          const { dirty: _dirty, ackedAt: _ackedAt, rev: _rev, ...payload } = entry;
          const itemBytes = Buffer.byteLength(JSON.stringify(payload), "utf8") + 1;
          if (
            curEntries.length > 0 &&
            (curEntries.length >= AGENT_LEDGER_MAX_BATCH || curBytes + itemBytes > MAX_UPLOAD_BATCH_BYTES)
          ) {
            batches.push({ entries: curEntries, meta: curMeta });
            curEntries = [];
            curMeta = [];
            curBytes = envelopeOverhead;
          }
          curEntries.push(payload);
          curMeta.push({ key: k, rev: entry.rev });
          curBytes += itemBytes;
        }
        if (curEntries.length > 0) {
          batches.push({ entries: curEntries, meta: curMeta });
        }

        for (const batch of batches) {
          if (
            disposed ||
            accountGeneration !== gen ||
            syncAccountScope() !== active ||
            !state.enabled ||
            state.clearGeneration !== batchClearGen
          ) {
            break;
          }
          const result = await api.reportAgentLedgerEntries({
            expectedUserId: active,
            machineKey,
            clearGeneration: batchClearGen,
            entries: batch.entries,
          });
          if (disposed || accountGeneration !== gen || syncAccountScope() !== active) {
            return { sent, remaining: 0 };
          }
          if (!result) {
            // Older server (404): stop retrying aggressively.
            unsupportedServer = true;
            break;
          }
          if (syncClearGeneration(result.clearGeneration)) {
            // Another machine cleared this account's ledger since our last sync;
            // drop pre-clear local entries and stop sending this stale batch.
            persist();
            break;
          }
          if (state.clearGeneration !== batchClearGen) {
            // Local clearGeneration advanced while this upload was in flight
            // (e.g. via refreshAccess); do not apply stale acks to newer entries.
            break;
          }
          const ackTime = now();
          let quotaThrottled = false;
          if (Array.isArray(result.deferredKeys)) {
            const deferredSet = new Set(result.deferredKeys.map((d) => `${d.sessionId}\0${d.key}`));
            quotaThrottled = deferredSet.size > 0;
            for (const item of batch.meta) {
              if (deferredSet.has(item.key)) continue;
              const current = state.entries[item.key];
              if (current && current.rev === item.rev) {
                current.dirty = false;
                current.ackedAt = ackTime;
              }
            }
          } else {
            const deferred = typeof result.deferredByQuota === "number" && Number.isFinite(result.deferredByQuota)
              ? Math.max(0, Math.min(batch.meta.length, Math.floor(result.deferredByQuota)))
              : (result.remainingToday === 0 && result.ignored > 0 ? Math.max(0, batch.meta.length - result.accepted) : 0);
            quotaThrottled = deferred > 0;
            const rejected = typeof result.rejected === "number" && Number.isFinite(result.rejected) ? Math.max(0, Math.floor(result.rejected)) : 0;
            const ackCount = quotaThrottled ? Math.max(0, batch.meta.length - deferred - rejected) : batch.meta.length;
            for (let idx = 0; idx < ackCount; idx += 1) {
              const item = batch.meta[idx]!;
              const current = state.entries[item.key];
              if (current && current.rev === item.rev) {
                current.dirty = false;
                current.ackedAt = ackTime;
              }
            }
          }
          sent += result.accepted;
          persist();
          if (quotaThrottled) {
            hitDailyLimit = true;
            break;
          }
        }

        retryDelayMs = FLUSH_RETRY_MIN_MS;
        if (hitDailyLimit) {
          scheduleFlush(DAILY_LIMIT_RETRY_MS);
        }
      } catch (error) {
        hadError = true;
        const code = readErrorCode(error);
        if (code === "account_mismatch") {
          deps.logger?.warn("agent_ledger.flush_account_mismatch", { active });
          return { sent, remaining: 0 };
        }
        if (code === "ledger_disabled") {
          if (accountGeneration === gen && syncAccountScope() === active) {
            accessEpoch += 1;
            state.enabled = false;
            state.statusCheckedAt = now();
            for (const entry of Object.values(state.entries)) entry.dirty = false;
            setAgentLedgerPromptEnabled(false);
            persist();
          }
          return { sent, remaining: 0 };
        }
        deps.logger?.warn("agent_ledger.flush_failed", { error: error instanceof Error ? error.message : String(error) });
        if (accountGeneration === gen && syncAccountScope() === active && state.enabled) {
          scheduleFlush(retryDelayMs);
          retryDelayMs = Math.min(retryDelayMs * 2, FLUSH_RETRY_MAX_MS);
        }
      }

      const remaining = accountGeneration === gen
        ? Object.values(state.entries).filter((entry) => entry.dirty).length
        : 0;
      if (
        !hadError &&
        !hitDailyLimit &&
        !unsupportedServer &&
        !disposed &&
        remaining > 0 &&
        accountGeneration === gen &&
        syncAccountScope() === active &&
        state.enabled
      ) {
        // Re-schedule when new dirty entries landed while this flush was in flight.
        scheduleFlush(FLUSH_DEBOUNCE_MS);
      }
      return { sent, remaining };
    })().finally(() => {
      if (flushInFlight === promise) {
        flushInFlight = null;
      }
      if (
        accountGeneration !== startGeneration &&
        !disposed &&
        state.enabled &&
        flushTimer === null &&
        Object.values(state.entries).some((entry) => entry.dirty)
      ) {
        // An account switch happened mid-flight; ensure the new account's dirty queue is scheduled.
        scheduleFlush(FLUSH_DEBOUNCE_MS);
      }
    });

    flushInFlight = promise;
    return promise;
  };

  const clearMyData = async (): Promise<{ ok: boolean; deletedLocal: number; deletedRemote: number | null; error?: string }> => {
    const targetAccount = syncAccountScope();
    const targetGen = accountGeneration;
    const previousScheduledFlushAt = scheduledFlushAt;
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
      scheduledFlushAt = null;
    }
    const restorePendingFlushIfNeeded = (): void => {
      if (
        !disposed &&
        state.enabled &&
        flushTimer === null &&
        Object.values(state.entries).some((entry) => entry.dirty)
      ) {
        const delayMs = previousScheduledFlushAt !== null
          ? Math.max(FLUSH_DEBOUNCE_MS, previousScheduledFlushAt - now())
          : FLUSH_DEBOUNCE_MS;
        scheduleFlush(delayMs);
      }
    };
    // Wait for any in-flight upload to settle before deleting remotely so a
    // slow POST cannot land after DELETE and resurrect entries in D1.
    if (flushInFlight) {
      await flushInFlight.catch(() => undefined);
    }
    if (accountGeneration !== targetGen || syncAccountScope() !== targetAccount) {
      restorePendingFlushIfNeeded();
      return { ok: false, deletedLocal: 0, deletedRemote: null, error: "Account changed while clearing ledger." };
    }
    const previousEntries = state.entries;
    const deletedLocal = Object.keys(previousEntries).length;
    state.entries = {};
    if (!persist()) {
      state.entries = previousEntries;
      restorePendingFlushIfNeeded();
      return { ok: false, deletedLocal: 0, deletedRemote: null, error: "Failed to persist cleared local ledger state." };
    }
    if (!targetAccount) return { ok: true, deletedLocal, deletedRemote: null };
    try {
      const api = await deps.api();
      if (accountGeneration !== targetGen || syncAccountScope() !== targetAccount) {
        return { ok: false, deletedLocal, deletedRemote: null, error: "Account changed before cloud ledger deletion completed." };
      }
      if (!api) {
        return { ok: false, deletedLocal, deletedRemote: null, error: "Cleared local entries, but cloud account API is unavailable." };
      }
      const res = await api.deleteAgentLedgerEntries(targetAccount);
      if (!res) {
        return { ok: false, deletedLocal, deletedRemote: null, error: "Cleared local entries, but cloud deletion could not be confirmed." };
      }
      if (accountGeneration === targetGen && syncAccountScope() === targetAccount && syncClearGeneration(res.clearGeneration)) {
        persist();
      }
      return { ok: true, deletedLocal, deletedRemote: res.deleted };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      deps.logger?.warn("agent_ledger.clear_remote_failed", { error: message });
      return { ok: false, deletedLocal, deletedRemote: null, error: message };
    }
  };

  const dispose = (): void => {
    disposed = true;
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
      scheduledFlushAt = null;
    }
  };

  return {
    currentAccountUserId,
    isEnabled,
    cachedTriggerScope: () => {
      if (!state.enabled || !state.account || deps.accountUserId() !== state.account) return null;
      // A local equality key keeps the DAEX account id out of the usage files.
      return crypto.createHash("sha256").update("turn-trigger:").update(state.account).digest("hex");
    },
    refreshAccess,
    record,
    listSession,
    status,
    flush,
    clearMyData,
    dispose,
  };
}

/* ---- Process-wide brain singleton (mirrors `spendCapAccount.ts`) ---- */

let installed: AgentLedgerAccount | null = null;

export function installAgentLedgerAccount(service: AgentLedgerAccount | null): void {
  installed?.dispose();
  installed = service;
  if (service) {
    setAgentLedgerAccessRefresh(() => {
      void service.refreshAccess(false);
    });
  } else {
    setAgentLedgerAccessRefresh(null);
    setAgentLedgerPromptEnabled(false);
  }
}

export function installedAgentLedgerAccount(): AgentLedgerAccount | null {
  return installed;
}
