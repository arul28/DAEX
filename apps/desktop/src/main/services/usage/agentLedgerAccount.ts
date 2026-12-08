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
 *   strips secrets (`redactSecrets`), fenced code blocks, known local project/repo/
 *   branch/username/hostname strings, file paths, emails, IPs, and non-DAEX URLs.
 * - **Queue & Upsert.** Entries are stored keyed by `(sessionId, key)` outside
 *   every git worktree, so lane deletion/rebase never loses them and `git status`
 *   stays clean. Re-recording the same `(sessionId, key)` merges updates,
 *   increments `hitCount`, and marks the entry dirty for upload.
 * - **Account isolation.** Switching accounts or signing out drops the previous
 *   account's cached flag and pending queue so nothing ever uploads under
 *   another person.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  AGENT_LEDGER_COMMAND_MAX,
  AGENT_LEDGER_MAX_BATCH,
  AGENT_LEDGER_MAX_ENTRIES_PER_SESSION,
  AGENT_LEDGER_SENTIMENT_MAX,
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
  deleteAgentLedgerEntries(): Promise<AgentLedgerDeleteResponse | null>;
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
  sessionId: string;
  key: string;
  category: AgentLedgerCategory;
  source?: AgentLedgerSource;
  status?: AgentLedgerStatus;
  severity?: AgentLedgerSeverity;
  surface: string;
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
  dirty: boolean;
  ackedAt: number | null;
};

type StateFile = {
  v: 1;
  account: string | null;
  enabled: boolean;
  statusCheckedAt: number | null;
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
  isEnabled(): boolean;
  refreshAccess(force?: boolean): Promise<boolean>;
  record(input: AgentLedgerRecordInput): AgentLedgerRecordResult;
  listSession(sessionId: string): KeptLedgerEntry[];
  status(): AgentLedgerStatusSnapshot;
  flush(): Promise<{ sent: number; remaining: number }>;
  clearMyData(): Promise<{ ok: boolean; deletedLocal: number; deletedRemote: number | null }>;
  dispose(): void;
};

const STATE_FILE = "agent-ledger-state.json";
const STATUS_CACHE_MS = 10 * 60_000;
const STATUS_RETRY_MS = 60_000;
const FLUSH_DEBOUNCE_MS = 3_000;
const FLUSH_RETRY_MIN_MS = 30_000;
const FLUSH_RETRY_MAX_MS = 15 * 60_000;
const MAX_LOCAL_ENTRIES = 1_500;
const ALLOWED_URL_HOSTS = new Set(["ade-app.dev", "daex.dev", "docs.daex.dev", "github.com"]);

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function defaultHostContext(): { homeDir: string | null; username: string | null; hostname: string | null } {
  let homeDir: string | null = null;
  let username: string | null = null;
  let hostname: string | null = null;
  try { homeDir = os.homedir() || null; } catch { /* ignore */ }
  try { username = os.userInfo().username || null; } catch { /* ignore */ }
  try { hostname = os.hostname() || null; } catch { /* ignore */ }
  return { homeDir, username, hostname };
}

/**
 * Deterministically scrubs secrets, code blocks, local repo/branch/user/host
 * identifiers, absolute filesystem paths, emails, IPs, and non-DAEX URLs
 * before any ledger string is saved or uploaded.
 */
export function scrubAgentLedgerText(
  raw: string | null | undefined,
  maxChars: number,
  context: AgentLedgerScrubContext = {},
): string | null {
  if (typeof raw !== "string") return null;
  let text = raw.replace(/\r\n/g, "\n").trim();
  if (!text) return null;

  // 1. Strip fenced code blocks (never upload source code).
  text = text.replace(/```[\s\S]*?```/g, "[code omitted]");

  // 2. Run DAEX's built-in secret redactor (API keys, JWTs, bearer tokens, PEM blocks, etc.).
  text = redactSecrets(text, "[REDACTED]");

  // 3. Replace known local identifiers (home dir, project root, repo name, branch, username, hostname).
  const host = defaultHostContext();
  const homeDir = context.homeDir !== undefined ? context.homeDir : host.homeDir;
  const username = context.username !== undefined ? context.username : host.username;
  const hostname = context.hostname !== undefined ? context.hostname : host.hostname;
  const projectRoot = context.projectRoot?.trim() || null;
  const folderName = projectRoot ? path.basename(projectRoot) : null;

  const exactPaths = [projectRoot, homeDir]
    .filter((value): value is string => typeof value === "string" && value.trim().length >= 3)
    .sort((a, b) => b.length - a.length);
  for (const localPath of exactPaths) {
    const normalized = localPath.replace(/\\/g, "/");
    for (const variant of new Set([localPath, normalized, localPath.replace(/\//g, "\\")])) {
      text = text.replace(new RegExp(escapeRegExp(variant), "gi"), "<path>");
    }
  }

  const localNames: Array<{ value: string | null | undefined; token: string }> = [
    { value: context.repoName, token: "<repo>" },
    { value: folderName, token: "<repo>" },
    { value: context.branchName, token: "<branch>" },
    { value: hostname, token: "<host>" },
    { value: username, token: "<user>" },
  ];
  // Never strip generic short words like "main", "dev", "src", "app", "admin" unless >= 4 chars and non-generic.
  const GENERIC_SKIP = new Set(["main", "master", "dev", "test", "work", "home", "root", "user", "admin", "code", "docs", "apps", "daex", "ade"]);
  for (const item of localNames) {
    const val = item.value?.trim();
    if (!val || val.length < 4 || GENERIC_SKIP.has(val.toLowerCase())) continue;
    text = text.replace(new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(val)}(?![A-Za-z0-9_])`, "gi"), item.token);
  }

  // 4. Strip emails, IPv4 addresses, and non-allowlisted URLs.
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

  // 5. Strip absolute POSIX & Windows filesystem paths (preserving CLI flags like `--foo`).
  text = text.replace(/(?<![A-Za-z0-9_])(?:\/(?:Users|home|Volumes|private|var|tmp|opt|etc|mnt|srv)\/[^\s"'`,;)]+)/g, "<path>");
  text = text.replace(/\b[A-Za-z]:\\(?:[^\s"'`,;)]+)/g, "<path>");
  text = text.replace(/(?<![A-Za-z0-9_])~\/[^\s"'`,;)]+/g, "<path>");

  // 6. Collapse whitespace and clip cleanly to max length.
  text = text.replace(/[\u0000-\u001f]+/g, " ").replace(/\s+/g, " ").trim();
  if (!text) return null;
  return text.length <= maxChars ? text : `${text.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

function emptyState(account: string | null): StateFile {
  return { v: 1, account, enabled: false, statusCheckedAt: null, entries: {} };
}

function readStateFile(filePath: string): StateFile {
  try {
    const raw = fs.readFileSync(filePath, "utf8");
    const parsed = JSON.parse(raw) as Partial<StateFile> | null;
    if (!parsed || parsed.v !== 1 || typeof parsed.entries !== "object" || !parsed.entries) {
      return emptyState(null);
    }
    return {
      v: 1,
      account: typeof parsed.account === "string" ? parsed.account : null,
      enabled: parsed.enabled === true,
      statusCheckedAt: typeof parsed.statusCheckedAt === "number" && Number.isFinite(parsed.statusCheckedAt) ? parsed.statusCheckedAt : null,
      entries: parsed.entries as Record<string, KeptLedgerEntry>,
    };
  } catch {
    return emptyState(null);
  }
}

export function createAgentLedgerAccount(deps: AgentLedgerAccountDeps): AgentLedgerAccount {
  const now = () => deps.now?.() ?? Date.now();
  const stateDir = path.join(deps.adeHome, "ledger");
  const statePath = path.join(stateDir, STATE_FILE);
  let state = readStateFile(statePath);
  let accessInFlight: Promise<boolean> | null = null;
  let lastAccessAttemptAt = 0;
  let flushInFlight: Promise<{ sent: number; remaining: number }> | null = null;
  let flushTimer: ReturnType<typeof setTimeout> | null = null;
  let retryDelayMs = FLUSH_RETRY_MIN_MS;
  let disposed = false;

  const persist = (): void => {
    try {
      fs.mkdirSync(stateDir, { recursive: true });
      writeTextAtomic(statePath, JSON.stringify(state));
    } catch (error) {
      deps.logger?.warn("agent_ledger.state_write_failed", { error: error instanceof Error ? error.message : String(error) });
    }
  };

  const syncAccountScope = (): string | null => {
    const active = deps.accountUserId();
    if (active !== state.account) {
      state = emptyState(active);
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
    const keys = Object.keys(state.entries);
    if (keys.length <= MAX_LOCAL_ENTRIES) return;
    // Drop oldest already-acked entries first; only drop dirty entries if still over limit.
    const sorted = keys.sort((a, b) => {
      const left = state.entries[a]!;
      const right = state.entries[b]!;
      if (left.dirty !== right.dirty) return left.dirty ? 1 : -1;
      return left.updatedAt - right.updatedAt;
    });
    const toDrop = sorted.length - MAX_LOCAL_ENTRIES;
    for (let i = 0; i < toDrop; i += 1) {
      delete state.entries[sorted[i]!];
    }
  };

  const scheduleFlush = (delayMs: number): void => {
    if (disposed) return;
    if (flushTimer) clearTimeout(flushTimer);
    flushTimer = setTimeout(() => {
      flushTimer = null;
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
    if (accessInFlight) return accessInFlight;

    lastAccessAttemptAt = ts;
    accessInFlight = (async () => {
      try {
        const api = await deps.api();
        if (!api) {
          setAgentLedgerPromptEnabled(false);
          return false;
        }
        const answer = await api.agentLedgerStatus();
        if (syncAccountScope() !== active) return false;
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
        setAgentLedgerPromptEnabled(state.enabled);
        persist();
        if (state.enabled && Object.values(state.entries).some((entry) => entry.dirty)) {
          scheduleFlush(FLUSH_DEBOUNCE_MS);
        }
        return state.enabled;
      } catch (error) {
        deps.logger?.warn("agent_ledger.status_check_failed", { error: error instanceof Error ? error.message : String(error) });
        return state.enabled;
      } finally {
        accessInFlight = null;
      }
    })();

    return accessInFlight;
  };

  const isEnabled = (): boolean => {
    const active = syncAccountScope();
    if (!active) return false;
    return state.enabled;
  };

  const record = (input: AgentLedgerRecordInput): AgentLedgerRecordResult => {
    const active = syncAccountScope();
    if (!active || !state.enabled) {
      return { ok: false, code: "disabled", message: "Agent feedback ledger is not enabled for this account." };
    }
    const sessionId = input.sessionId.trim();
    const key = normalizeAgentLedgerKey(input.key);
    if (!sessionId || !key) {
      return { ok: false, code: "invalid", message: "Both sessionId and a valid --key slug are required." };
    }
    if (!isAgentLedgerCategory(input.category)) {
      return { ok: false, code: "invalid", message: "Invalid ledger category." };
    }
    const source: AgentLedgerSource = input.source && isAgentLedgerSource(input.source) ? input.source : "agent_friction";
    const status: AgentLedgerStatus = input.status && isAgentLedgerStatus(input.status) ? input.status : "open";
    const severity: AgentLedgerSeverity = input.severity && isAgentLedgerSeverity(input.severity) ? input.severity : "papercut";

    const scrubCtx = input.scrubContext ?? {};
    const surface = scrubAgentLedgerText(input.surface, AGENT_LEDGER_SURFACE_MAX, scrubCtx);
    const summary = scrubAgentLedgerText(input.summary, AGENT_LEDGER_SUMMARY_MAX, scrubCtx);
    if (!surface || !summary) {
      return { ok: false, code: "invalid", message: "Both --surface and --summary must be non-empty after scrubbing." };
    }

    const wish = scrubAgentLedgerText(input.wish, AGENT_LEDGER_WISH_MAX, scrubCtx);
    const userSentiment = scrubAgentLedgerText(input.userSentiment, AGENT_LEDGER_SENTIMENT_MAX, scrubCtx);
    const commandOrError = scrubAgentLedgerText(input.commandOrError, AGENT_LEDGER_COMMAND_MAX, scrubCtx);

    const compositeKey = `${sessionId}\0${key}`;
    const existing = state.entries[compositeKey];
    if (!existing) {
      const sessionCount = Object.values(state.entries).filter((entry) => entry.sessionId === sessionId).length;
      if (sessionCount >= AGENT_LEDGER_MAX_ENTRIES_PER_SESSION) {
        return {
          ok: false,
          code: "session_cap",
          message: `This chat already has ${AGENT_LEDGER_MAX_ENTRIES_PER_SESSION} ledger entries. Update an existing --key instead.`,
        };
      }
    }

    const ts = now();
    const next: KeptLedgerEntry = {
      sessionId,
      key,
      category: input.category,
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
      provider: input.provider ?? existing?.provider ?? null,
      model: input.model ?? existing?.model ?? null,
      chatMode: input.chatMode ?? existing?.chatMode ?? null,
      isCloud: deps.isCloud?.() ?? existing?.isCloud ?? false,
      isRemote: input.isRemote ?? existing?.isRemote ?? false,
      firstSeenAt: existing?.firstSeenAt ?? ts,
      updatedAt: ts,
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

    flushInFlight = (async () => {
      const active = syncAccountScope();
      if (!active || !state.enabled) {
        return { sent: 0, remaining: 0 };
      }
      const dirtyKeys = Object.keys(state.entries).filter((k) => state.entries[k]?.dirty);
      if (dirtyKeys.length === 0) {
        return { sent: 0, remaining: 0 };
      }

      let sent = 0;
      try {
        const api = await deps.api();
        if (!api) {
          scheduleFlush(retryDelayMs);
          retryDelayMs = Math.min(retryDelayMs * 2, FLUSH_RETRY_MAX_MS);
          return { sent: 0, remaining: dirtyKeys.length };
        }

        const machineKey = deps.machineKey();
        for (let i = 0; i < dirtyKeys.length; i += AGENT_LEDGER_MAX_BATCH) {
          if (disposed || syncAccountScope() !== active || !state.enabled) break;
          const batchKeys = dirtyKeys.slice(i, i + AGENT_LEDGER_MAX_BATCH);
          const batchEntries: AgentLedgerEntryPayload[] = [];
          const snapshotUpdatedAt = new Map<string, number>();
          for (const k of batchKeys) {
            const entry = state.entries[k];
            if (!entry || !entry.dirty) continue;
            snapshotUpdatedAt.set(k, entry.updatedAt);
            const { dirty: _dirty, ackedAt: _ackedAt, ...payload } = entry;
            batchEntries.push(payload);
          }
          if (batchEntries.length === 0) continue;

          const result = await api.reportAgentLedgerEntries({ machineKey, entries: batchEntries });
          if (!result) {
            // Older server (404): stop retrying aggressively.
            break;
          }
          const ackTime = now();
          for (const [k, snapTs] of snapshotUpdatedAt.entries()) {
            const current = state.entries[k];
            if (current && current.updatedAt === snapTs) {
              current.dirty = false;
              current.ackedAt = ackTime;
            }
          }
          sent += result.accepted;
          persist();
        }

        retryDelayMs = FLUSH_RETRY_MIN_MS;
      } catch (error) {
        const code = (error as { code?: unknown } | null)?.code;
        if (code === "ledger_disabled") {
          state.enabled = false;
          state.statusCheckedAt = now();
          for (const entry of Object.values(state.entries)) entry.dirty = false;
          setAgentLedgerPromptEnabled(false);
          persist();
          return { sent, remaining: 0 };
        }
        deps.logger?.warn("agent_ledger.flush_failed", { error: error instanceof Error ? error.message : String(error) });
        scheduleFlush(retryDelayMs);
        retryDelayMs = Math.min(retryDelayMs * 2, FLUSH_RETRY_MAX_MS);
      } finally {
        flushInFlight = null;
      }

      const remaining = Object.values(state.entries).filter((entry) => entry.dirty).length;
      return { sent, remaining };
    })();

    return flushInFlight;
  };

  const clearMyData = async (): Promise<{ ok: boolean; deletedLocal: number; deletedRemote: number | null }> => {
    const active = syncAccountScope();
    const deletedLocal = Object.keys(state.entries).length;
    state.entries = {};
    persist();
    if (!active) return { ok: true, deletedLocal, deletedRemote: null };
    try {
      const api = await deps.api();
      if (!api) return { ok: true, deletedLocal, deletedRemote: null };
      const res = await api.deleteAgentLedgerEntries();
      return { ok: true, deletedLocal, deletedRemote: res?.deleted ?? null };
    } catch (error) {
      deps.logger?.warn("agent_ledger.clear_remote_failed", { error: error instanceof Error ? error.message : String(error) });
      return { ok: false, deletedLocal, deletedRemote: null };
    }
  };

  const dispose = (): void => {
    disposed = true;
    if (flushTimer) {
      clearTimeout(flushTimer);
      flushTimer = null;
    }
  };

  return {
    isEnabled,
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
