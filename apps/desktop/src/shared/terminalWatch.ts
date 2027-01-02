import type { AdeCardPayload, AdeCardRow } from "./adeCard";
import { BRAND } from "./brand";
import { INHERITED_PROVIDER_HOME_ENV_KEYS } from "./parentAgentEnv";
/**
 * Terminal watch: a chat asks ADE to wake it when an ADE terminal prints
 * something new, instead of polling `ade terminal read`.
 *
 * This module is the all-client half: the wire types every surface reads, and
 * the pure parsers the brain and the CLI share. The watch itself runs in
 * `main/services/pty/terminalWatchService.ts`, on the brain that owns the chat
 * and the terminal.
 */

/** Why a watch ended. */
export type TerminalWatchStopReason =
  /** `ade terminal unwatch`, the Stop button, or the agent's own tool. */
  | "unwatched"
  /** The terminal's process exited. */
  | "terminal_exited"
  /** The watch outlived its lifetime. */
  | "expired"
  /** It woke the chat too often in an hour. */
  | "wake_limit"
  /** Wakes could not be delivered several times in a row. */
  | "delivery_failed"
  /** The chat was archived or deleted. */
  | "chat_gone"
  /** A newer watch on the same terminal from the same chat replaced it. */
  | "replaced"
  /** The local brain restarted or shut down its DAEX runtime. */
  | "brain_restarted"
  /** The target machine restarted or shut down its DAEX runtime. */
  | "machine_restarted"
  /** The caller's deadline grace passed without receiving a final wake from the target. */
  | "watch_lost"
  /** The watching chat moved to another machine. */
  | "chat_moved";

/** What a chat shows about one of its terminal watches. */
export type TerminalWatchSummary = {
  watchId: string;
  /** The chat that is woken. */
  chatSessionId: string;
  /** The watched terminal's session id. */
  terminalId: string;
  terminalTitle: string;
  /** The filter as the caller gave it (`error`, `ready|listening`), or null for any output. */
  match: string | null;
  armedBy: "agent" | "user";
  status: "active" | "stopped";
  startedAt: string;
  expiresAt: string;
  stoppedAt: string | null;
  stopReason: TerminalWatchStopReason | null;
  wakeCount: number;
  lastWokeAt: string | null;
  /** New output seen since the watch started (UTF-8 bytes). */
  bytesSeen: number;
  /** True while output is held for a busy or settled chat. */
  holding: boolean;
  /** Present when this watch observes a terminal on another machine. */
  machine?: string | null;
  machineKey?: string | null;
};

/**
 * Verified remote watcher metadata stamped ONLY by the target's
 * `multiProjectRpcServer` from the authenticated peer claim — NEVER read from
 * untrusted client arguments (`readTerminalWatchArgs` always ignores it).
 */
export type RemoteTerminalWatcher = {
  foreignId: string;
  callerChatSessionId: string;
  machineKey: string;
  machineName: string;
  wakeToken: string;
  grantId: string;
};

/**
 * Private non-serializable symbol slot carrying a target-verified
 * `RemoteTerminalWatcher` from `multiProjectRpcServer` through `adeRpcServer`
 * to `adeActions/registry`. JSON-RPC and Electron IPC cannot carry JS symbols,
 * making client spoofing structurally impossible.
 */
const VERIFIED_REMOTE_WATCHER_SYMBOL = Symbol("daex.verifiedRemoteTerminalWatcher");

export function attachVerifiedRemoteTerminalWatcher<T extends Record<string, unknown>>(
  args: T,
  watcher: RemoteTerminalWatcher,
): T {
  const { remoteWatcher: _untrusted, ...clean } = args;
  return Object.defineProperty({ ...clean }, VERIFIED_REMOTE_WATCHER_SYMBOL, {
    value: watcher,
    enumerable: true,
    configurable: true,
    writable: false,
  }) as unknown as T;
}

export function stripVerifiedRemoteTerminalWatcher<T extends Record<string, unknown>>(args: T): T {
  const { remoteWatcher: _untrusted, ...clean } = args;
  const copy = { ...clean } as Record<PropertyKey, unknown>;
  delete copy[VERIFIED_REMOTE_WATCHER_SYMBOL];
  return copy as T;
}

export function readVerifiedRemoteTerminalWatcher(args: unknown): RemoteTerminalWatcher | null {
  if (!args || typeof args !== "object") return null;
  const watcher = (args as Record<PropertyKey, unknown>)[VERIFIED_REMOTE_WATCHER_SYMBOL];
  if (!watcher || typeof watcher !== "object") return null;
  const record = watcher as Record<string, unknown>;
  if (
    typeof record.foreignId !== "string"
    || typeof record.callerChatSessionId !== "string"
    || typeof record.machineKey !== "string"
    || typeof record.machineName !== "string"
    || typeof record.wakeToken !== "string"
    || typeof record.grantId !== "string"
  ) {
    return null;
  }
  return watcher as RemoteTerminalWatcher;
}

/** Structured remote watch wake sent from target to caller over `machines.deliverWake`. */
export type RemoteTerminalWatchWakePayload = {
  version: 1;
  grantId: string;
  watchId: string;
  seq: number;
  terminalId: string;
  terminalTitle: string;
  match: string | null;
  excerpt: string | null;
  excerptIsTail?: boolean;
  omittedLines: number;
  matchedLines: number;
  bytesSinceWake: number;
  droppedChars: number;
  wakeCount: number;
  finalReason: TerminalWatchStopReason | null;
  exitCode: number | null;
  /** Only final wakes and `--match` wakes may start a sleeping DAEX Cloud caller. */
  mayWakeCloud: boolean;
};

export type TerminalWatchArgs = {
  /** The chat to wake. Agents pass their own (`ADE_CHAT_SESSION_ID`). */
  chatSessionId: string;
  /** Terminal session id (or a PTY id). Omit to watch the chat's active shell, or with `command`. */
  terminalId?: string | null;
  ptyId?: string | null;
  /**
   * Start this command in a new ADE shell in the chat's lane and watch it from
   * its first byte. Mutually exclusive with `terminalId` / `ptyId`.
   */
  command?: string | null;
  /** Lane for `command`; defaults to the chat's lane. */
  laneId?: string | null;
  /** For `command`: the provider account homes of the shell that asked. Any other variable is dropped. */
  env?: Record<string, string> | null;
  /** Wake only on lines containing this text (case-insensitive); `|` separates alternatives. */
  match?: string | null;
  /** How long the watch lives: minutes as a number, or `30m`, `2h`, `1d`. */
  lifetime?: string | number | null;
  armedBy?: "agent" | "user";
  /** Verified target-side remote watcher info; never read from untrusted args. */
  remoteWatcher?: RemoteTerminalWatcher | null;
};

export type TerminalWatchResult = {
  watch: TerminalWatchSummary;
  /** A watch on this terminal from this chat was already on; it was replaced. */
  replaced: boolean;
  /** Present when a remote terminal already exited before the watch could arm. */
  exited?: {
    exitCode: number | null;
    tail: string | null;
  };
  /** Optional current screen tail captured at arm time for remote watches. */
  initialTail?: string | null;
};

export type TerminalUnwatchArgs = {
  watchId?: string | null;
  /** Provisional grant id for cleaning up a timed-out remote arm call. */
  grantId?: string | null;
  /** Snapshotted grant ids for caller-scoped unwatch so newly armed watches in flight stay alive. */
  grantIds?: readonly string[] | null;
  /** With `chatSessionId`: stop that chat's watch on this terminal. */
  terminalId?: string | null;
  /** Alone: stop every watch this chat has. */
  chatSessionId?: string | null;
};

export type TerminalUnwatchResult = {
  stopped: TerminalWatchSummary[];
};

export type TerminalListWatchesArgs = {
  chatSessionId?: string | null;
  terminalId?: string | null;
};

/**
 * Read watch arguments from an untyped caller (IPC, a runtime action). Each
 * text field must be a string or absent; anything else is refused by name
 * instead of failing later inside the service.
 */
function optionalText(record: Record<string, unknown>, key: string): string | null {
  const value = record[key];
  if (value == null) return null;
  if (typeof value !== "string") throw new Error(`Terminal watch '${key}' must be text.`);
  return value;
}

function argsRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function providerHomeEnv(value: unknown): Record<string, string> | null {
  const record = argsRecord(value);
  const entries = INHERITED_PROVIDER_HOME_ENV_KEYS.flatMap((key): Array<[string, string]> => {
    const home = record[key];
    return typeof home === "string" && home.trim() ? [[key, home.trim()]] : [];
  });
  return entries.length ? Object.fromEntries(entries) : null;
}

export function readTerminalWatchArgs(value: unknown): TerminalWatchArgs {
  const record = argsRecord(value);
  const env = providerHomeEnv(record.env);
  const lifetime = record.lifetime;
  if (lifetime != null && typeof lifetime !== "string" && typeof lifetime !== "number") {
    throw new Error("Terminal watch 'lifetime' must be minutes or a duration such as 30m.");
  }
  const armedBy = record.armedBy;
  return {
    chatSessionId: optionalText(record, "chatSessionId") ?? "",
    terminalId: optionalText(record, "terminalId"),
    ptyId: optionalText(record, "ptyId"),
    command: optionalText(record, "command"),
    laneId: optionalText(record, "laneId"),
    ...(env ? { env } : {}),
    match: optionalText(record, "match"),
    lifetime: lifetime ?? null,
    ...(armedBy === "agent" || armedBy === "user" ? { armedBy } : {}),
  };
}

function optionalTextArray(record: Record<string, unknown>, key: string, maxItems = 64): string[] | null {
  const value = record[key];
  if (value == null) return null;
  if (!Array.isArray(value)) throw new Error(`Terminal watch '${key}' must be a list of strings.`);
  const out: string[] = [];
  for (const item of value.slice(0, maxItems)) {
    if (typeof item !== "string") throw new Error(`Terminal watch '${key}' entries must be text.`);
    const trimmed = item.trim();
    if (trimmed) out.push(trimmed);
  }
  return out;
}

export function readTerminalUnwatchArgs(value: unknown): TerminalUnwatchArgs {
  const record = argsRecord(value);
  const grantIds = optionalTextArray(record, "grantIds");
  return {
    watchId: optionalText(record, "watchId"),
    grantId: optionalText(record, "grantId"),
    ...(grantIds ? { grantIds } : {}),
    terminalId: optionalText(record, "terminalId"),
    chatSessionId: optionalText(record, "chatSessionId"),
  };
}

export function readTerminalListWatchesArgs(value: unknown): TerminalListWatchesArgs {
  const record = argsRecord(value);
  return {
    chatSessionId: optionalText(record, "chatSessionId"),
    terminalId: optionalText(record, "terminalId"),
  };
}

export const TERMINAL_WATCH_DEFAULT_LIFETIME_MS = 2 * 60 * 60_000;
export const TERMINAL_WATCH_MAX_LIFETIME_MS = 24 * 60 * 60_000;
export const TERMINAL_WATCH_MIN_LIFETIME_MS = 60_000;
/** Longest `match` pattern accepted. */
export const TERMINAL_WATCH_MATCH_MAX_CHARS = 200;

const LIFETIME_UNIT_MS = { s: 1_000, m: 60_000, h: 3_600_000, d: 86_400_000 } as const;

/**
 * Parse a lifetime: a bare number is minutes; `90s`, `30m`, `2h`, `1d` carry a
 * unit. Clamped to [1 minute, 24 hours]. Null/empty means the default.
 */
export function parseTerminalWatchLifetimeMs(value: unknown): number {
  if (value == null || value === "") return TERMINAL_WATCH_DEFAULT_LIFETIME_MS;
  let ms: number;
  if (typeof value === "number") {
    ms = value * 60_000;
  } else {
    const text = String(value).trim().toLowerCase();
    const parsed = /^(\d+(?:\.\d+)?)\s*(s|sec|secs|seconds?|m|min|mins|minutes?|h|hr|hrs|hours?|d|days?)?$/.exec(text);
    if (!parsed) {
      throw new Error(`Couldn't read lifetime "${String(value)}". Use minutes (90) or a unit: 30m, 2h, 1d.`);
    }
    const amount = Number(parsed[1]);
    // The regex admits only these units, so the first letter names each one.
    const unit = (parsed[2] ?? "m")[0] as keyof typeof LIFETIME_UNIT_MS;
    ms = amount * LIFETIME_UNIT_MS[unit];
  }
  if (!Number.isFinite(ms) || ms <= 0) {
    throw new Error("Lifetime must be a positive duration, such as 30m or 2h.");
  }
  return Math.min(TERMINAL_WATCH_MAX_LIFETIME_MS, Math.max(TERMINAL_WATCH_MIN_LIFETIME_MS, Math.round(ms)));
}

export type TerminalWatchMatcher = {
  /** As given, for display. */
  label: string;
  test: (line: string) => boolean;
};

/**
 * Compile a `match` filter: case-insensitive text, with `|` between
 * alternatives (`error|failed`). Null/empty means "any output".
 *
 * Plain text on purpose, not regular expressions: the brain tests every line a
 * busy process prints on its main thread, and no up-front check reliably
 * refuses a pattern that backtracks for seconds (`^(a|a)*$`). Substring tests
 * are linear in the line.
 */
export function compileTerminalWatchMatch(value: unknown): TerminalWatchMatcher | null {
  if (value == null) return null;
  const raw = String(value);
  if (!raw.trim()) return null;
  if (raw.length > TERMINAL_WATCH_MATCH_MAX_CHARS) {
    throw new Error(`The match filter is too long (max ${TERMINAL_WATCH_MATCH_MAX_CHARS} characters).`);
  }
  const trimmed = raw.trim();
  if (/^\/.+\/[a-z]*$/s.test(trimmed)) {
    throw new Error("Match takes plain text, not a regular expression. Separate alternatives with |, as in error|failed.");
  }
  const parts = trimmed.split("|").map((part) => part.trim()).filter(Boolean);
  if (parts.some((part) => part.startsWith("^") || (part.length > 1 && part.endsWith("$")))) {
    throw new Error(
      "Match uses literal substring matching, not regex anchors (^ or $). Drop ^ and $ and pass plain text (separate alternatives with |, as in error|failed).",
    );
  }
  const needles = parts.map((part) => part.toLowerCase());
  if (needles.length === 0) return null;
  return {
    label: trimmed,
    test: (line) => {
      const lower = line.toLowerCase();
      return needles.some((needle) => lower.includes(needle));
    },
  };
}

export function describeTerminalWatchStop(reason: TerminalWatchStopReason, exitCode?: number | null): string {
  switch (reason) {
    case "terminal_exited":
      return exitCode == null ? "the terminal exited" : `the terminal exited with code ${exitCode}`;
    case "expired":
      return "the watch reached the end of its lifetime";
    case "wake_limit":
      return "the watch woke you too many times in an hour";
    case "delivery_failed":
      return `${BRAND.NAME} could not deliver its wakes`;
    case "chat_gone":
      return "the chat was archived or deleted";
    case "replaced":
      return "a newer watch on this terminal replaced it";
    case "brain_restarted":
      return `${BRAND.NAME}'s runtime restarted`;
    case "machine_restarted":
      return "the target machine's DAEX runtime restarted";
    case "watch_lost":
      return "the target machine did not send a final update before the deadline";
    case "chat_moved":
      return "this chat moved to another machine";
    default:
      return "the watch was stopped";
  }
}

const VALID_STOP_REASONS: ReadonlySet<TerminalWatchStopReason> = new Set([
  "unwatched",
  "terminal_exited",
  "expired",
  "wake_limit",
  "delivery_failed",
  "chat_gone",
  "replaced",
  "brain_restarted",
  "machine_restarted",
  "watch_lost",
  "chat_moved",
]);

const SAFE_TERMINAL_WATCH_ID_RE = /^[A-Za-z0-9_:@][A-Za-z0-9._:@-]{0,127}$/;

export function isSafeTerminalWatchId(value: unknown): value is string {
  return typeof value === "string" && SAFE_TERMINAL_WATCH_ID_RE.test(value);
}

export function sanitizeTerminalWatchTitle(value: unknown): string {
  if (typeof value !== "string") return "Terminal";
  return stripControlChars(value).slice(0, 120) || "Terminal";
}

function stripControlChars(text: string): string {
  // Keep printable characters and spaces; drop newlines/tabs/control chars from single-line labels.
  let out = "";
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code >= 0x20 && code !== 0x7f && (code < 0x80 || code > 0x9f)) out += text[i];
    else out += " ";
  }
  return out.replace(/\s+/g, " ").trim();
}

function stripExcerptControlChars(text: string): string {
  // Preserve printable chars, newlines, and tabs; drop NUL, CSI/ESC, CR, DEL, and other C0/C1 controls.
  let out = "";
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code === 0x0a || code === 0x09 || (code >= 0x20 && code !== 0x7f && (code < 0x80 || code > 0x9f))) {
      out += text[i];
    }
  }
  return out;
}

function capUtf8Bytes(text: string, maxBytes: number): string {
  if (Buffer.byteLength(text, "utf8") <= maxBytes) return text;
  const buf = Buffer.from(text, "utf8");
  let end = maxBytes;
  // Back up past UTF-8 continuation bytes (10xxxxxx) so we never split a multi-byte char.
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end -= 1;
  return buf.subarray(0, end).toString("utf8");
}

function codeFenceFor(text: string): string {
  const longest = Math.max(0, ...(text.match(/`+/g) ?? []).map((run) => run.length));
  return "`".repeat(Math.max(3, longest + 1));
}

function formatWatchBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function nonNegInt(value: unknown, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return 0;
  return Math.min(max, Math.floor(value));
}

/**
 * Parse and bound an untrusted remote terminal watch wake payload received over
 * `machines.deliverWake`. Returns null if required fields are missing or invalid.
 */
export function readRemoteTerminalWatchWakePayload(value: unknown): RemoteTerminalWatchWakePayload | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  if (record.version !== 1) return null;
  const grantId = typeof record.grantId === "string" ? record.grantId.trim() : "";
  const watchId = typeof record.watchId === "string" ? record.watchId.trim() : "";
  const terminalId = typeof record.terminalId === "string" ? record.terminalId.trim() : "";
  const seq = typeof record.seq === "number" && Number.isSafeInteger(record.seq) && record.seq > 0 ? record.seq : 0;
  if (
    !isSafeTerminalWatchId(grantId)
    || !isSafeTerminalWatchId(watchId)
    || !isSafeTerminalWatchId(terminalId)
    || !seq
  ) {
    return null;
  }
  const rawTitle = sanitizeTerminalWatchTitle(record.terminalTitle);
  const rawMatch = typeof record.match === "string" ? stripControlChars(record.match).slice(0, TERMINAL_WATCH_MATCH_MAX_CHARS) : null;
  const rawExcerpt = typeof record.excerpt === "string" ? capUtf8Bytes(stripExcerptControlChars(record.excerpt), 4_096) : null;
  const rawFinal = typeof record.finalReason === "string" && VALID_STOP_REASONS.has(record.finalReason as TerminalWatchStopReason)
    ? (record.finalReason as TerminalWatchStopReason)
    : null;
  const exitCode = typeof record.exitCode === "number" && Number.isSafeInteger(record.exitCode) ? record.exitCode : null;
  return {
    version: 1,
    grantId,
    watchId,
    seq,
    terminalId,
    terminalTitle: rawTitle || "Terminal",
    match: rawMatch || null,
    excerpt: rawExcerpt,
    ...(record.excerptIsTail === true ? { excerptIsTail: true } : {}),
    omittedLines: nonNegInt(record.omittedLines, 1_000_000),
    matchedLines: nonNegInt(record.matchedLines, 1_000_000),
    bytesSinceWake: nonNegInt(record.bytesSinceWake, Number.MAX_SAFE_INTEGER),
    droppedChars: nonNegInt(record.droppedChars, Number.MAX_SAFE_INTEGER),
    wakeCount: nonNegInt(record.wakeCount, 1_000_000),
    finalReason: rawFinal,
    exitCode,
    mayWakeCloud: record.mayWakeCloud === true,
  };
}

/**
 * Build the wake message text and `terminal_watch_wake` card from structured
 * fields. Used both locally by `terminalWatchService` and on the caller brain
 * when accepting a remote terminal watch wake (with authoritative `machineName`,
 * never trusting target-formatted prose).
 */
export function buildTerminalWatchWakeMessage(input: {
  watchId: string;
  terminalId: string;
  terminalTitle: string;
  match: string | null;
  wakeCount: number;
  bytesSinceWake: number;
  droppedChars: number;
  excerpt: { text: string; omittedLines: number; matchedLines: number } | null;
  excerptIsTail?: boolean;
  finalReason: TerminalWatchStopReason | null;
  exitCode: number | null;
  nowMs: number;
  /** Authoritative target machine name when waking from a remote machine. */
  machineName?: string | null;
}): { text: string; card: AdeCardPayload; summary: string } {
  const safeWatchId = isSafeTerminalWatchId(input.watchId) ? input.watchId : stripControlChars(input.watchId).replace(/[`\s"']/g, "").slice(0, 128);
  const safeTerminalId = isSafeTerminalWatchId(input.terminalId) ? input.terminalId : stripControlChars(input.terminalId).replace(/[`\s"']/g, "").slice(0, 128);
  const title = stripControlChars(input.terminalTitle).slice(0, 120) || "Terminal";
  const safeMatch = input.match ? stripControlChars(input.match).slice(0, TERMINAL_WATCH_MATCH_MAX_CHARS) : null;
  const safeMachine = input.machineName ? stripControlChars(input.machineName).slice(0, 120) : null;
  const whereSuffix = safeMachine ? ` on ${safeMachine}` : "";
  const machineFlag = safeMachine ? ` --machine ${JSON.stringify(safeMachine)}` : "";
  const sinceWhat = input.wakeCount === 0 ? "the watch started" : "your last wake";
  const lines: string[] = [];
  let summary: string;
  if (input.finalReason === "terminal_exited") {
    summary = input.exitCode == null ? "exited" : `exited with code ${input.exitCode}`;
    lines.push(`Terminal watch: "${title}" (terminal ${safeTerminalId}${whereSuffix}) ${summary}. This watch has ended.`);
  } else if (input.finalReason) {
    summary = `watch ended: ${describeTerminalWatchStop(input.finalReason)}`;
    lines.push(`Terminal watch on "${title}" (terminal ${safeTerminalId}${whereSuffix}) has ended: ${describeTerminalWatchStop(input.finalReason)}.`);
  } else {
    summary = safeMatch ? `matched ${safeMatch}` : "new output";
    lines.push(`Terminal watch: new output in "${title}" (terminal ${safeTerminalId}${whereSuffix}).`);
  }
  const boundedExcerpt = input.excerpt
    ? { ...input.excerpt, text: capUtf8Bytes(stripExcerptControlChars(input.excerpt.text), 4_096) }
    : null;
  if (boundedExcerpt && input.excerptIsTail) {
    const fence = codeFenceFor(boundedExcerpt.text);
    lines.push("No new output since your last wake. The last lines on screen:", "", `${fence}text`, boundedExcerpt.text, fence);
  } else if (boundedExcerpt) {
    const omitted = boundedExcerpt.omittedLines > 0
      ? ` ${boundedExcerpt.omittedLines} earlier line${boundedExcerpt.omittedLines === 1 ? "" : "s"} left out.`
      : "";
    const dropped = input.droppedChars > 0
      ? ` About ${formatWatchBytes(input.droppedChars)} of older output was not kept.`
      : "";
    const filter = safeMatch
      ? ` ${boundedExcerpt.matchedLines} line${boundedExcerpt.matchedLines === 1 ? "" : "s"} matched ${safeMatch}; shown with a little context.`
      : "";
    const fence = codeFenceFor(boundedExcerpt.text);
    lines.push(
      `${formatWatchBytes(input.bytesSinceWake)} of new output since ${sinceWhat}. Colors and redraws are removed.${filter}${omitted}${dropped}`,
      "",
      `${fence}text`,
      boundedExcerpt.text,
      fence,
    );
  } else if (input.finalReason) {
    lines.push("No new output to show.");
  }
  lines.push("", `Read more: \`daex terminal read --terminal ${safeTerminalId}${machineFlag} --text\``);
  if (!input.finalReason) lines.push(`Stop watching: \`daex terminal unwatch ${safeWatchId}${machineFlag}\``);
  if (
    input.finalReason === "wake_limit"
    || input.finalReason === "expired"
    || input.finalReason === "brain_restarted"
    || input.finalReason === "machine_restarted"
    || input.finalReason === "watch_lost"
    || input.finalReason === "chat_moved"
  ) {
    lines.push(
      `Watch again if you still need it: \`daex terminal watch ${safeTerminalId}${machineFlag}${safeMatch ? ` --match ${JSON.stringify(safeMatch)}` : ""}\``,
    );
  }

  const excerptLines = boundedExcerpt ? boundedExcerpt.text.split("\n").filter((line) => line && line !== "…") : [];
  const shown = excerptLines.slice(-3);
  const rows: AdeCardRow[] = shown.map((line) => ({ icon: "info", text: line.length > 160 ? `${line.slice(0, 160)}…` : line }));
  const deliveredAt = new Date(input.nowMs).toISOString();
  const card: AdeCardPayload = {
    cardId: `terminal-watch:${safeWatchId}:${deliveredAt}`,
    variant: "terminal_watch_wake",
    state: "terminal",
    title: `${title}${whereSuffix} · ${summary}`,
    subtitle: input.finalReason ? "Agent notified · watch ended" : "Agent notified · watching",
    rows,
    ...(excerptLines.length > shown.length ? { rowsTruncated: excerptLines.length - shown.length } : {}),
    fallbackText: `Terminal "${title}"${whereSuffix}: ${summary}. Agent notified.`,
    createdAt: deliveredAt,
  };
  return { text: lines.join("\n"), card, summary };
}
