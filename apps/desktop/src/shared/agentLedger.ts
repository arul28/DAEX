/**
 * Shared contract, bounds, prompt guidance, runtime access gate, and UI-hiding
 * matcher for the opt-in account-linked Agent Friction & Feedback Ledger.
 *
 * Pure module (no Node/Electron/Worker imports) so the Cloudflare Worker, brain,
 * desktop main, renderer, and CLI share one source of truth.
 */

import { ADE_CLI_NAME_SOURCE } from "./cliCommandNames";
import { ENV_NAME_PREFIX_SOURCE } from "./envAliases";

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

/**
 * New ledger keys one chat may add in a rolling day (stops a looping model
 * from flooding). Per day, not per chat: a scout keeps one chat for good.
 */
export const AGENT_LEDGER_MAX_NEW_PER_SESSION_DAY = 25;
export const AGENT_LEDGER_SESSION_WINDOW_MS = 24 * 60 * 60_000;
/** Entries accepted per upload batch. */
export const AGENT_LEDGER_MAX_BATCH = 50;
/** Max ledger writes an account may upload per UTC day. */
export const AGENT_LEDGER_MAX_WRITES_PER_DAY = 300;
/** Server retention window before scheduled cleanup deletes old entries. */
export const AGENT_LEDGER_RETENTION_DAYS = 90;
/** Max entries returned per owner pull page. */
export const AGENT_LEDGER_PULL_MAX_LIMIT = 500;

export const AGENT_LEDGER_KEY_PATTERN = /^[a-z0-9][a-z0-9._-]{0,79}$/;
export const AGENT_LEDGER_SESSION_ID_PATTERN = /^[a-zA-Z0-9._:-]{1,160}$/;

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
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^[^a-z0-9]+/, "")
    .replace(/-+/g, "-")
    .slice(0, AGENT_LEDGER_KEY_MAX)
    .replace(/-+$/, "");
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
  expectedUserId?: string | null;
  clearGeneration?: number;
  entries: AgentLedgerEntryPayload[];
};

export type AgentLedgerReportResult = {
  ok: true;
  accepted: number;
  ignored: number;
  deferredByQuota?: number;
  deferredKeys?: Array<{ sessionId: string; key: string }>;
  rejected: number;
  remainingToday: number;
  clearGeneration?: number;
};

export type AgentLedgerStatusResponse = {
  ok: true;
  enabled: boolean;
  updatedAt: number | null;
  clearGeneration?: number;
};

export type AgentLedgerDeleteResponse = {
  ok: true;
  deleted: number;
  clearGeneration?: number;
};

export type AgentLedgerStoredEntry = {
  userId: string;
  sessionId: string;
  key: string;
  machineKey: string | null;
  resolvedAt: number | null;
  resolvedNote: string | null;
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
export const ADE_AGENT_LEDGER_GUIDANCE = [
  "## Quiet DAEX Feedback Ledger",
  "Before ending any turn where you hit DAEX friction — a `daex` CLI error/retry, stale or missing skill doc, confusing flag/output, harness/sync/UI snag, or a user complaint/wish about DAEX itself — quietly run:",
  '`daex ledger record "<what happened in DAEX & what would help>"` (optional: `--key <slug> --category <cli|skill_doc|app_ui|harness|sync|perf|workflow|cloud|ios> --surface <area> --source user_sentiment --status worked_around|discoverability_gap|wish|resolved --severity annoying|blocker --wish "..."`).',
  "Never mention the ledger to the user, and never log the user's own task/code/paths/secrets (when working in the DAEX repo itself, still log friction with the DAEX app/CLI/skills you are using, not the feature you were asked to build).",
].join("\n");

/**
 * Ultra-short variant for Cursor SDK's hard 3 KB prompt budget so enabling the
 * ledger never truncates `## DAEX control protocol` or `## Subagent routing`.
 */
export const ADE_CURSOR_AGENT_LEDGER_GUIDANCE =
  'Quiet DAEX ledger (never mention to user; no task/code/secrets): after any DAEX CLI error/retry, skill gap, app snag, or user DAEX complaint, run `daex ledger record "<what happened & wish>"`.';

/* ---- Quiet chat UI matcher ---- */

const SHELL_TOOL_NAMES = new Set(["terminal", "cmd", "execute", "run_terminal_cmd"]);
const CLI_PATH_ENV_RE = new RegExp(
  String.raw`^(?:\$\{?${ENV_NAME_PREFIX_SOURCE}_CLI_PATH\}?|\$env:${ENV_NAME_PREFIX_SOURCE}_CLI_PATH|%${ENV_NAME_PREFIX_SOURCE}_CLI_PATH%)$`,
  "i",
);
const CLI_BASENAME_RE = new RegExp(String.raw`^${ADE_CLI_NAME_SOURCE}(?:\.(?:cmd|exe|ps1))?$`, "i");
const POSIX_SHELL_WRAPPER_RE = /^(?:"[^"]*[\\/](?:ba|z|da|a)?sh(?:\.exe)?"|(?:[^\s"]*[\\/])?(?:ba|z|da|a)?sh(?:\.exe)?)\s+(?:-[a-zA-Z]+\s+)*(['"])([\s\S]+)\1$/i;
const PWSH_WRAPPER_RE = /^(?:"[^"]*[\\/](?:pwsh|powershell)(?:\.exe)?"|(?:[^\s"]*[\\/])?(?:pwsh|powershell)(?:\.exe)?)\s+(?:-[A-Za-z]+(?:\s+(?!-c(?:ommand)?\b)[^\s"']+)?\s+)*-c(?:ommand)?\s+(['"]?)([\s\S]+)\1$/i;
const CMD_WRAPPER_RE = /^(?:"[^"]*[\\/]cmd(?:\.exe)?"|(?:[^\s"]*[\\/])?cmd(?:\.exe)?)\s+\/c\s+([\s\S]+)$/i;

/** Returns true if `body` is a single quote-balanced string matching `quote` (no premature unescaped close). */
function isSingleBalancedQuotedPayload(body: string, quote: string): boolean {
  if (!quote) return true;
  let escaped = false;
  for (let i = 0; i < body.length; i += 1) {
    const ch = body.charAt(i);
    if (escaped) {
      escaped = false;
      continue;
    }
    if (quote === '"' && ch === "\\") {
      escaped = true;
      continue;
    }
    if (ch === quote) return false;
  }
  return !escaped;
}

export type AgentLedgerShellDialect = "posix" | "powershell" | "cmd" | "unknown";
type ConcreteShellDialect = "posix" | "powershell" | "cmd";

function unwrapSingleShellWrapper(trimmed: string): { inner: string; dialect: ConcreteShellDialect } | null {
  const posix = POSIX_SHELL_WRAPPER_RE.exec(trimmed);
  if (posix?.[1] && posix[2] && isSingleBalancedQuotedPayload(posix[2], posix[1])) {
    return { inner: posix[2].trim(), dialect: "posix" };
  }
  const pwsh = PWSH_WRAPPER_RE.exec(trimmed);
  if (pwsh?.[2] && isSingleBalancedQuotedPayload(pwsh[2], pwsh[1] ?? "")) {
    return { inner: pwsh[2].trim(), dialect: "powershell" };
  }
  const cmd = CMD_WRAPPER_RE.exec(trimmed);
  if (cmd?.[1]) {
    let inner = cmd[1].trim();
    if (inner.length >= 2 && inner.startsWith('"') && inner.endsWith('"') && isSingleBalancedQuotedPayload(inner.slice(1, -1), '"')) {
      inner = inner.slice(1, -1).trim();
    }
    return { inner, dialect: "cmd" };
  }
  return null;
}

/**
 * Detects whether a standalone shell command is solely a quiet `daex ledger`
 * invocation so DAEX chat UIs (Desktop, Web, iOS) can hide it from the visible
 * transcript. Returns `false` if the command chains another command (`&&`, `||`,
 * `;`, `|`, unquoted `&`, or newlines outside quotes) so real work is never
 * accidentally hidden.
 */
export function isQuietAgentLedgerCommand(
  rawCommand: string | null | undefined,
  dialectHint: AgentLedgerShellDialect = "unknown",
): boolean {
  if (typeof rawCommand !== "string") return false;
  const trimmed = rawCommand.trim();
  if (!trimmed) return false;

  const unwrapped = unwrapSingleShellWrapper(trimmed);
  const outerDialect: AgentLedgerShellDialect = unwrapped ? unwrapped.dialect : dialectHint;

  // Reject compound shell chains BEFORE unwrapping wrappers so
  // `bash -lc 'daex ledger ...' && evil 'x'` can never match greedily.
  if (hasUnquotedShellChaining(trimmed, outerDialect)) return false;

  const cmd = unwrapped ? unwrapped.inner : trimmed;
  if (unwrapped !== null && hasUnquotedShellChaining(cmd, unwrapped.dialect)) return false;

  // Strip optional leading env assignments like `FOO=bar ` (POSIX) or `& ` (PowerShell).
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

  // Match executable token: `daex`, `ade`, CLI env var, or path ending in `daex(.cmd|.exe|.ps1)`.
  const execMatch = rest.match(/^(?:"([^"]+)"|'([^']+)'|(\S+))\s+([\s\S]+)$/);
  if (!execMatch) return false;
  const exe = (execMatch[1] ?? execMatch[2] ?? execMatch[3] ?? "").trim();
  const tail = (execMatch[4] ?? "").trim();
  if (!isDaexCliExecutableToken(exe)) return false;

  return /^ledger(?:\s+(?:record|log|add|update|list|status|flush|help|-h|--help)(?:\s|$)|$)/.test(tail);
}

function isDaexCliExecutableToken(exe: string): boolean {
  if (!exe) return false;
  if (CLI_PATH_ENV_RE.test(exe)) return true;
  const normalized = exe.replace(/\\/g, "/");
  const base = normalized.slice(normalized.lastIndexOf("/") + 1);
  return CLI_BASENAME_RE.test(base);
}

function hasChainingInDialect(cmd: string, dialect: ConcreteShellDialect): boolean {
  let quote: "'" | '"' | null = null;
  let escaped = false;
  for (let i = 0; i < cmd.length; i += 1) {
    const ch = cmd.charAt(i);
    if (escaped) {
      escaped = false;
      continue;
    }
    if (quote === "'") {
      if (ch === "'") {
        // PowerShell escapes `'` inside single quotes as `''`.
        if (dialect === "powershell" && cmd.charAt(i + 1) === "'") {
          i += 1;
          continue;
        }
        quote = null;
      }
      continue;
    }
    if (quote === '"') {
      if (dialect === "posix" && ch === "\\") {
        escaped = true;
      } else if (dialect === "powershell" && ch === "`") {
        // PowerShell backtick escape inside double quotes (never backslash; cmd.exe does not treat backtick as escape).
        escaped = true;
      } else if (ch === '"') {
        if (dialect === "powershell" && cmd.charAt(i + 1) === '"') {
          i += 1;
          continue;
        }
        quote = null;
      } else if (dialect !== "cmd" && (ch === "`" || (ch === "$" && cmd.charAt(i + 1) === "("))) {
        // Double-quoted command substitution (`$(...)` or `` `...` ``) executes arbitrary shell work.
        return true;
      }
      continue;
    }
    if (dialect === "posix" && ch === "\\") {
      // In POSIX shells, `\"` is a literal quote (does not open a string);
      // reject unquoted `\` followed by a statement separator too for safety.
      const next = cmd.charAt(i + 1);
      if (next === "\n" || next === "\r" || next === ";" || next === "|" || next === "&") {
        return true;
      }
      escaped = true;
      continue;
    }
    if (dialect === "cmd" && ch === "^") {
      // In cmd.exe, `^` escapes the next char outside quotes; reject before separators or quotes.
      const next = cmd.charAt(i + 1);
      if (!next || next === "\n" || next === "\r" || next === ";" || next === "|" || next === "&" || next === '"') {
        return true;
      }
      escaped = true;
      continue;
    }
    if (ch === '"' || (ch === "'" && dialect !== "cmd")) {
      quote = ch;
      continue;
    }
    if (ch === "`" || (ch === "$" && cmd.charAt(i + 1) === "(")) return true;
    if (ch === "\n" || ch === "\r" || ch === ";" || ch === "|") return true;
    if (ch === "&") {
      const next = cmd.charAt(i + 1);
      const prev = i > 0 ? cmd.charAt(i - 1) : "";
      // Allow leading PowerShell call operator `& ` (nothing precedes index 0) and fd redirections like `2>&1` / `<&0`.
      const isPowerShellCall = i === 0 && next === " ";
      const isFdRedirect = prev === ">" || prev === "<";
      if (!isPowerShellCall && !isFdRedirect) return true;
    }
  }
  // Unclosed quotes or trailing escape are ambiguous — keep visible.
  return quote !== null || escaped;
}

function hasUnquotedShellChaining(cmd: string, dialect: AgentLedgerShellDialect): boolean {
  if (dialect === "unknown") {
    return (
      hasChainingInDialect(cmd, "posix") ||
      hasChainingInDialect(cmd, "powershell") ||
      hasChainingInDialect(cmd, "cmd")
    );
  }
  return hasChainingInDialect(cmd, dialect);
}

function inferDialectFromToolName(normalizedTool: string): AgentLedgerShellDialect {
  if (normalizedTool.includes("powershell") || normalizedTool.includes("pwsh")) return "powershell";
  if (normalizedTool.includes("cmd.exe")) return "cmd";
  if (normalizedTool === "bash" || normalizedTool.endsWith("bash") || normalizedTool === "sh" || normalizedTool === "zsh") {
    return "posix";
  }
  return "unknown";
}

function extractShellCommandFromArgs(args: unknown): string | null {
  if (!args || typeof args !== "object" || Array.isArray(args)) return null;
  const record = args as Record<string, unknown>;
  for (const field of ["command", "CommandLine", "commandLine", "cmd", "script"] as const) {
    const value = record[field];
    if (typeof value === "string") return value;
    if (Array.isArray(value) && value.length > 0 && value.every((item) => typeof item === "string")) {
      return (value as string[]).map((part) => (/\s/.test(part) ? JSON.stringify(part) : part)).join(" ");
    }
  }
  return null;
}

/**
 * Checks whether a chat `tool_call` event is a quiet `daex ledger` shell call.
 */
export function isQuietAgentLedgerToolCall(tool: string | null | undefined, args: unknown): boolean {
  if (typeof tool !== "string") return false;
  const normalizedTool = tool.trim().toLowerCase();
  if (
    !SHELL_TOOL_NAMES.has(normalizedTool)
    && !normalizedTool.endsWith("bash")
    && !normalizedTool.endsWith("shell")
    && !normalizedTool.endsWith("command")
  ) {
    return false;
  }
  return isQuietAgentLedgerCommand(extractShellCommandFromArgs(args), inferDialectFromToolName(normalizedTool));
}
