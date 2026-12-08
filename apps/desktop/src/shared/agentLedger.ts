/**
 * Shared contract, bounds, prompt guidance, runtime access gate, and UI-hiding
 * matcher for the opt-in account-linked Agent Friction & Feedback Ledger.
 *
 * Pure module (no Node/Electron/Worker imports) so the Cloudflare Worker, brain,
 * desktop main, renderer, and CLI share one source of truth.
 */

export const AGENT_LEDGER_CATEGORIES = [
  "cli",
  "skill_doc",
  "app_ui",
  "harness",
  "sync",
  "perf",
  "workflow",
  "cloud",
  "ios",
  "other",
] as const;

export type AgentLedgerCategory = (typeof AGENT_LEDGER_CATEGORIES)[number];

export const AGENT_LEDGER_SOURCES = [
  "agent_friction",
  "user_sentiment",
] as const;

export type AgentLedgerSource = (typeof AGENT_LEDGER_SOURCES)[number];

export const AGENT_LEDGER_STATUSES = [
  "open",
  "worked_around",
  "discoverability_gap",
  "wish",
  "resolved",
] as const;

export type AgentLedgerStatus = (typeof AGENT_LEDGER_STATUSES)[number];

export const AGENT_LEDGER_SEVERITIES = [
  "papercut",
  "annoying",
  "blocker",
] as const;

export type AgentLedgerSeverity = (typeof AGENT_LEDGER_SEVERITIES)[number];

export const AGENT_LEDGER_KEY_MAX = 80;
export const AGENT_LEDGER_SESSION_ID_MAX = 160;
export const AGENT_LEDGER_MACHINE_KEY_MAX = 160;
export const AGENT_LEDGER_SURFACE_MAX = 120;
export const AGENT_LEDGER_SUMMARY_MAX = 800;
export const AGENT_LEDGER_WISH_MAX = 600;
export const AGENT_LEDGER_SENTIMENT_MAX = 600;
export const AGENT_LEDGER_COMMAND_MAX = 400;
export const AGENT_LEDGER_META_MAX = 80;
export const AGENT_LEDGER_NOTE_MAX = 200;

/** Distinct ledger keys kept per chat session (prevents a looping model from flooding). */
export const AGENT_LEDGER_MAX_ENTRIES_PER_SESSION = 25;
/** Entries accepted per upload batch. */
export const AGENT_LEDGER_MAX_BATCH = 50;
/** Max ledger writes an account may upload per UTC day. */
export const AGENT_LEDGER_MAX_WRITES_PER_DAY = 300;
/** Server retention window before scheduled cleanup deletes old entries. */
export const AGENT_LEDGER_RETENTION_DAYS = 90;
/** Max entries returned per owner pull page. */
export const AGENT_LEDGER_PULL_MAX_LIMIT = 500;

export const AGENT_LEDGER_KEY_PATTERN = /^[a-z0-9][a-z0-9._-]{0,79}$/;

export function isAgentLedgerCategory(value: unknown): value is AgentLedgerCategory {
  return typeof value === "string" && (AGENT_LEDGER_CATEGORIES as readonly string[]).includes(value);
}

export function isAgentLedgerSource(value: unknown): value is AgentLedgerSource {
  return typeof value === "string" && (AGENT_LEDGER_SOURCES as readonly string[]).includes(value);
}

export function isAgentLedgerStatus(value: unknown): value is AgentLedgerStatus {
  return typeof value === "string" && (AGENT_LEDGER_STATUSES as readonly string[]).includes(value);
}

export function isAgentLedgerSeverity(value: unknown): value is AgentLedgerSeverity {
  return typeof value === "string" && (AGENT_LEDGER_SEVERITIES as readonly string[]).includes(value);
}

/** Normalizes a caller-provided entry key into a safe slug (`a-z0-9._-`). */
export function normalizeAgentLedgerKey(raw: string): string {
  const cleaned = raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .replace(/-+/g, "-")
    .slice(0, AGENT_LEDGER_KEY_MAX)
    .replace(/-+$/, "");
  return cleaned;
}

export type AgentLedgerEntryPayload = {
  sessionId: string;
  key: string;
  category: AgentLedgerCategory;
  source: AgentLedgerSource;
  status: AgentLedgerStatus;
  severity: AgentLedgerSeverity;
  surface: string;
  summary: string;
  wish?: string | null;
  userSentiment?: string | null;
  commandOrError?: string | null;
  hitCount?: number;
  daexVersion?: string | null;
  channel?: string | null;
  os?: string | null;
  arch?: string | null;
  provider?: string | null;
  model?: string | null;
  chatMode?: string | null;
  isCloud?: boolean;
  isRemote?: boolean;
  firstSeenAt?: number;
  updatedAt?: number;
};

export type AgentLedgerReportRequest = {
  machineKey?: string | null;
  entries: AgentLedgerEntryPayload[];
};

export type AgentLedgerReportResult = {
  ok: true;
  accepted: number;
  ignored: number;
  rejected: number;
  remainingToday: number;
};

export type AgentLedgerStatusResponse = {
  ok: true;
  enabled: boolean;
  updatedAt: number | null;
};

export type AgentLedgerDeleteResponse = {
  ok: true;
  deleted: number;
};

export type AgentLedgerStoredEntry = {
  userId: string;
  sessionId: string;
  key: string;
  machineKey: string | null;
  category: AgentLedgerCategory;
  source: AgentLedgerSource;
  status: AgentLedgerStatus;
  severity: AgentLedgerSeverity;
  surface: string;
  summary: string;
  wish: string | null;
  userSentiment: string | null;
  commandOrError: string | null;
  hitCount: number;
  daexVersion: string | null;
  channel: string | null;
  os: string | null;
  arch: string | null;
  provider: string | null;
  model: string | null;
  chatMode: string | null;
  isCloud: boolean;
  isRemote: boolean;
  firstSeenAt: number;
  updatedAt: number;
};

export type AgentLedgerOwnerAccountRecord = {
  userId: string;
  enabled: boolean;
  note: string | null;
  updatedAt: number;
};

export type AgentLedgerPullResponse = {
  ok: true;
  entries: AgentLedgerStoredEntry[];
  nextCursor: string | null;
};

/* ---- Runtime prompt gate (mirrors `adeCloudSkillVisible` in agentSkillRoots.ts) ---- */

let agentLedgerPromptEnabled = false;
let agentLedgerAccessRefresh: (() => void) | null = null;

/**
 * Whether this signed-in account has the background Agent Friction Ledger enabled.
 * Always fails closed (`false`) until the server confirms opt-in for the active account.
 */
export function isAgentLedgerPromptEnabled(): boolean {
  agentLedgerAccessRefresh?.();
  return agentLedgerPromptEnabled;
}

export function setAgentLedgerPromptEnabled(enabled: boolean): void {
  agentLedgerPromptEnabled = enabled;
}

export function setAgentLedgerAccessRefresh(refresh: (() => void) | null): void {
  agentLedgerAccessRefresh = refresh;
}

/**
 * Compact prompt line injected ONLY for accounts with the ledger enabled.
 * Strictly scopes entries to DAEX app/CLI/workflow friction and user sentiment
 * about DAEX — never task-at-hand issues, never code/secrets, never mentioned to the user.
 */
export const ADE_AGENT_LEDGER_GUIDANCE =
  "Internal DAEX ledger (quiet, never mention to the user, never log task-at-hand issues or code/paths/secrets): if you hit DAEX/CLI/skill/harness/app friction or the user expresses frustration/wishes about DAEX itself, quietly upsert with `daex ledger record --key <slug> --category <cli|skill_doc|app_ui|harness|sync|perf|workflow|cloud|ios|other> --source <agent_friction|user_sentiment> --status <open|worked_around|discoverability_gap|wish|resolved> --severity <papercut|annoying|blocker> --surface <area> --summary \"<generic DAEX issue>\" [--wish \"...\"] [--sentiment \"...\"] [--error \"...\"]`. Update the same `--key` if you later figure it out (`discoverability_gap`/`resolved`).";

/* ---- Quiet chat UI matcher ---- */

const SHELL_TOOL_NAMES = new Set([
  "bash",
  "shell",
  "run_command",
  "run_shell_command",
  "execute_command",
  "exec_command",
  "terminal",
  "command",
  "powershell",
  "cmd",
]);

/**
 * Detects whether a standalone shell command is solely a quiet `daex ledger`
 * invocation so DAEX chat UIs (Desktop, Web, iOS) can hide it from the visible
 * transcript. Returns `false` if the command chains another command (`&&`, `||`,
 * `;`, `|`, newlines outside quotes) so real work is never accidentally hidden.
 */
export function isQuietAgentLedgerCommand(rawCommand: string | null | undefined): boolean {
  if (typeof rawCommand !== "string") return false;
  const trimmed = rawCommand.trim();
  if (!trimmed) return false;
  // Unwrap optional shell wrapper prefixes like `bash -lc '...'` or `/bin/zsh -c "..."`.
  let cmd = trimmed;
  const wrapperMatch = cmd.match(/^(?:(?:\/[\w./-]+\/)?(?:ba|z|da|a)?sh|pwsh|powershell(?:\.exe)?)\s+(?:-[a-zA-Z]+\s+)*(["'])([\s\S]+)\1$/);
  if (wrapperMatch?.[2]) {
    cmd = wrapperMatch[2].trim();
  }
  // Never hide compound shell lines that chain another command outside quotes.
  if (hasUnquotedShellChaining(cmd)) return false;

  // Strip optional leading env assignments like `FOO=bar ` or `FOO="bar" ` (POSIX) or `& ` (PowerShell).
  let rest = cmd;
  while (true) {
    const envAssign = rest.match(/^[A-Za-z_][A-Za-z0-9_]*=(?:"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|[^\s]+)\s+/);
    if (envAssign) {
      rest = rest.slice(envAssign[0].length).trimStart();
      continue;
    }
    if (rest.startsWith("& ")) {
      rest = rest.slice(2).trimStart();
      continue;
    }
    break;
  }

  // Match executable token: `daex`, `ade`, `"$DAEX_CLI_PATH"`, `"$ADE_CLI_PATH"`, `$env:DAEX_CLI_PATH`, or path ending in `/daex` / `\daex.cmd` / `ade`.
  const execMatch = rest.match(/^(?:"([^"]+)"|'([^']+)'|(\S+))\s+([\s\S]+)$/);
  if (!execMatch) return false;
  const exe = (execMatch[1] ?? execMatch[2] ?? execMatch[3] ?? "").trim();
  const tail = (execMatch[4] ?? "").trim();
  if (!isDaexCliExecutableToken(exe)) return false;

  // Allow optional global flags before `ledger`? Only match `ledger` directly (with subcommand).
  return /^ledger(?:\s+(?:record|add|update|list|status|flush)\b|$)/.test(tail);
}

function isDaexCliExecutableToken(exe: string): boolean {
  if (!exe) return false;
  if (
    exe === "daex"
    || exe === "ade"
    || exe === "$DAEX_CLI_PATH"
    || exe === "${DAEX_CLI_PATH}"
    || exe === "$ADE_CLI_PATH"
    || exe === "${ADE_CLI_PATH}"
    || exe === "$env:DAEX_CLI_PATH"
    || exe === "$env:ADE_CLI_PATH"
    || exe === "%DAEX_CLI_PATH%"
    || exe === "%ADE_CLI_PATH%"
  ) {
    return true;
  }
  const normalized = exe.replace(/\\/g, "/");
  const base = normalized.slice(normalized.lastIndexOf("/") + 1).toLowerCase();
  return base === "daex" || base === "daex.cmd" || base === "daex.exe" || base === "ade" || base === "ade.cmd" || base === "ade.exe";
}

function hasUnquotedShellChaining(cmd: string): boolean {
  let quote: "'" | '"' | null = null;
  let escaped = false;
  for (let i = 0; i < cmd.length; i += 1) {
    const ch = cmd[i]!;
    if (escaped) {
      escaped = false;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") quote = null;
      continue;
    }
    if (quote === '"') {
      if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        quote = null;
      }
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      continue;
    }
    if (ch === "\n" || ch === "\r" || ch === ";" || ch === "|") return true;
    if (ch === "&" && cmd[i + 1] === "&") return true;
  }
  return false;
}

/**
 * Checks whether a chat `tool_call` event is a quiet `daex ledger` shell call.
 */
export function isQuietAgentLedgerToolCall(tool: string | null | undefined, args: unknown): boolean {
  if (typeof tool !== "string") return false;
  const normalizedTool = tool.trim().toLowerCase();
  if (!SHELL_TOOL_NAMES.has(normalizedTool) && !normalizedTool.endsWith("bash") && !normalizedTool.endsWith("shell") && !normalizedTool.endsWith("command")) {
    return false;
  }
  if (!args || typeof args !== "object" || Array.isArray(args)) return false;
  const record = args as Record<string, unknown>;
  const candidate =
    typeof record.command === "string"
      ? record.command
      : typeof record.CommandLine === "string"
        ? record.CommandLine
        : typeof record.cmd === "string"
          ? record.cmd
          : typeof record.script === "string"
            ? record.script
            : null;
  return isQuietAgentLedgerCommand(candidate);
}
