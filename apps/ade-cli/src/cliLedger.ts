/**
 * `daex ledger` CLI help, flag-carrier table, subcommand parser, and output
 * formatters for the opt-in Agent Friction & Feedback Ledger.
 */

import {
  AGENT_LEDGER_CATEGORIES,
  AGENT_LEDGER_MAX_NEW_PER_SESSION_DAY,
  AGENT_LEDGER_SEVERITIES,
  AGENT_LEDGER_SOURCES,
  AGENT_LEDGER_STATUSES,
  isAgentLedgerCategory,
  isAgentLedgerSeverity,
  isAgentLedgerSource,
  isAgentLedgerStatus,
} from "../../desktop/src/shared/agentLedger";

export const LEDGER_HELP = [
  "daex ledger — Opt-in per-chat DAEX friction & user-sentiment ledger",
  "",
  "Usage:",
  "  daex ledger record \"<summary>\" [--key <slug>] [--category <cat>] [--surface <area>]",
  "                     [--source agent_friction|user_sentiment]",
  "                     [--status open|worked_around|discoverability_gap|wish|resolved]",
  "                     [--severity papercut|annoying|blocker]",
  "                     [--wish \"<text>\"] [--sentiment \"<text>\"] [--error \"<text>\"] [--session <id>]",
  "  daex ledger log|add|update ...  (aliases of record — upserts by --key in this chat)",
  "  daex ledger list [--session <id>]",
  "  Only operators can select another chat. Agents use their own chat.",
  `  Limit: ${AGENT_LEDGER_MAX_NEW_PER_SESSION_DAY} new entries per chat a day. Use ledger list, then update an existing --key.`,
  "  daex ledger status [--refresh]",
  "  daex ledger flush",
  "  daex ledger clear               (operator only: delete your local + cloud ledger entries)",
  "",
  `Categories: ${AGENT_LEDGER_CATEGORIES.join(", ")}`,
].join("\n");

/** Value-carrying flags scoped to `daex ledger` so global boolean `--status` flags elsewhere stay untouched. */
export const LEDGER_VALUE_CARRIER_FLAGS: ReadonlySet<string> = new Set([
  "--key",
  "-k",
  "--category",
  "-c",
  "--source",
  "--status",
  "--severity",
  "--surface",
  "--summary",
  "--message",
  "-m",
  "--wish",
  "--sentiment",
  "--user-sentiment",
  "--error",
  "--command",
  "--cmd",
  "--session",
  "--session-id",
]);

export type LedgerPlanHelpers = {
  firstStandalonePositional: (args: string[], carriers: ReadonlySet<string>) => string | null;
  readValue: (args: string[], flags: readonly string[]) => string | null | undefined;
  readFlag: (args: string[], flags: readonly string[]) => boolean;
  projectRoot: string;
  usageError: (message: string) => Error;
};

export type LedgerCliPlanResult =
  | { kind: "help"; text: string }
  | {
    kind: "execute";
    label: string;
    formatter: "ledger-record" | "ledger-list" | "ledger-status" | "ledger-flush" | "ledger-clear";
    needsLiveRuntime: string;
    connectRole?: "cto";
    steps: Array<{ key: string; method: string; params: Record<string, unknown> }>;
  };

function findOptionTerminatorIndex(args: string[]): number {
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i]!;
    if (token === "--") return i;
    if (token.startsWith("-") && !token.includes("=") && LEDGER_VALUE_CARRIER_FLAGS.has(token)) {
      // Skip this value-carrying flag's argument even if its literal value is "--".
      i += 1;
    }
  }
  return -1;
}

export function buildLedgerCliPlan(args: string[], helpers: LedgerPlanHelpers): LedgerCliPlanResult {
  const subRaw = (helpers.firstStandalonePositional(args, LEDGER_VALUE_CARRIER_FLAGS) ?? "").toLowerCase();
  if (!subRaw || subRaw === "help") {
    return { kind: "help", text: LEDGER_HELP };
  }
  if (subRaw === "status") {
    const refresh = helpers.readFlag(args, ["--refresh"]);
    return {
      kind: "execute",
      label: "ledger status",
      formatter: "ledger-status",
      needsLiveRuntime: "Agent feedback ledger",
      steps: [{ key: "result", method: "ledger.status", params: { args: { refresh } } }],
    };
  }
  if (subRaw === "flush") {
    return {
      kind: "execute",
      label: "ledger flush",
      formatter: "ledger-flush",
      needsLiveRuntime: "Agent feedback ledger",
      steps: [{ key: "result", method: "ledger.flush", params: { args: {} } }],
    };
  }
  if (subRaw === "clear") {
    return {
      kind: "execute",
      label: "ledger clear",
      formatter: "ledger-clear",
      needsLiveRuntime: "Agent feedback ledger",
      connectRole: "cto",
      steps: [{ key: "result", method: "ledger.clear", params: { args: {} } }],
    };
  }
  if (subRaw === "list") {
    const sessionId = helpers.readValue(args, ["--session", "--session-id"]) ?? (process.env.ADE_CHAT_SESSION_ID?.trim() || null);
    return {
      kind: "execute",
      label: "ledger list",
      formatter: "ledger-list",
      needsLiveRuntime: "Agent feedback ledger",
      steps: [{
        key: "result",
        method: "ledger.list",
        params: { args: { ...(sessionId ? { sessionId } : {}) } },
      }],
    };
  }
  if (subRaw === "record" || subRaw === "log" || subRaw === "add" || subRaw === "update") {
    const sepIdx = findOptionTerminatorIndex(args);
    const flagArgs = sepIdx >= 0 ? args.slice(0, sepIdx) : [...args];
    const literalRest = sepIdx >= 0 ? args.slice(sepIdx + 1) : [];

    if (helpers.readFlag(flagArgs, ["--help", "-h"])) {
      return { kind: "help", text: LEDGER_HELP };
    }
    const key = helpers.readValue(flagArgs, ["--key", "-k"])?.trim() || undefined;
    const categoryRaw = helpers.readValue(flagArgs, ["--category", "-c"])?.trim().toLowerCase();
    const sourceRaw = helpers.readValue(flagArgs, ["--source"])?.trim().toLowerCase();
    const statusRaw = helpers.readValue(flagArgs, ["--status"])?.trim().toLowerCase();
    const severityRaw = helpers.readValue(flagArgs, ["--severity"])?.trim().toLowerCase();
    const surface = helpers.readValue(flagArgs, ["--surface"])?.trim() || undefined;
    const summaryFlag = helpers.readValue(flagArgs, ["--summary", "--message", "-m"])?.trim() ?? "";
    const wish = helpers.readValue(flagArgs, ["--wish"])?.trim() || undefined;
    const userSentiment = helpers.readValue(flagArgs, ["--sentiment", "--user-sentiment"])?.trim() || undefined;
    const commandOrError = helpers.readValue(flagArgs, ["--error", "--command", "--cmd"])?.trim() || undefined;
    const sessionId = helpers.readValue(flagArgs, ["--session", "--session-id"]) ?? (process.env.ADE_CHAT_SESSION_ID?.trim() || null);

    // Allow effortless 1-arg usage (`daex ledger record "what happened"`) when
    // `--summary` is omitted; after `--` all tokens are literal summary text.
    const unknownFlag = flagArgs.find((token) => token.startsWith("-"));
    if (unknownFlag) {
      throw helpers.usageError(
        `Unknown option '${unknownFlag}'. Pass '--' before summary text starting with '-'. Run \`daex ledger --help\`.`,
      );
    }
    const remainingPositionals = [...flagArgs, ...literalRest];
    const summary = summaryFlag || remainingPositionals.join(" ").trim();

    if (!summary) {
      throw helpers.usageError(
        'daex ledger record requires a summary (positional "<text>" or --summary "<text>"). Run `daex ledger --help`.',
      );
    }
    if (categoryRaw !== undefined && !isAgentLedgerCategory(categoryRaw)) {
      throw helpers.usageError(`Invalid --category '${categoryRaw}'. Expected one of: ${AGENT_LEDGER_CATEGORIES.join(", ")}.`);
    }
    if (sourceRaw !== undefined && !isAgentLedgerSource(sourceRaw)) {
      throw helpers.usageError(`Invalid --source '${sourceRaw}'. Expected one of: ${AGENT_LEDGER_SOURCES.join(", ")}.`);
    }
    if (statusRaw !== undefined && !isAgentLedgerStatus(statusRaw)) {
      throw helpers.usageError(`Invalid --status '${statusRaw}'. Expected one of: ${AGENT_LEDGER_STATUSES.join(", ")}.`);
    }
    if (severityRaw !== undefined && !isAgentLedgerSeverity(severityRaw)) {
      throw helpers.usageError(`Invalid --severity '${severityRaw}'. Expected one of: ${AGENT_LEDGER_SEVERITIES.join(", ")}.`);
    }

    return {
      kind: "execute",
      label: "ledger record",
      formatter: "ledger-record",
      needsLiveRuntime: "Agent feedback ledger",
      steps: [{
        key: "result",
        method: "ledger.record",
        params: {
          args: {
            ...(key ? { key } : {}),
            ...(categoryRaw ? { category: categoryRaw } : {}),
            ...(sourceRaw ? { source: sourceRaw } : {}),
            ...(statusRaw ? { status: statusRaw } : {}),
            ...(severityRaw ? { severity: severityRaw } : {}),
            ...(surface ? { surface } : {}),
            summary,
            ...(wish ? { wish } : {}),
            ...(userSentiment ? { userSentiment } : {}),
            ...(commandOrError ? { commandOrError } : {}),
            ...(sessionId ? { sessionId } : {}),
          },
          projectRoot: helpers.projectRoot,
        },
      }],
    };
  }
  throw helpers.usageError(`Unknown ledger subcommand '${subRaw}'. Run \`daex ledger --help\`.`);
}

function isRec(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

export function formatLedgerCliOutput(
  formatter: "ledger-record" | "ledger-list" | "ledger-status" | "ledger-flush" | "ledger-clear",
  value: unknown,
): string {
  const result = isRec(value) && isRec(value.result) ? value.result : value;
  if (formatter === "ledger-record") {
    if (!isRec(result)) return "Recorded.";
    if (result.code === "session_cap") {
      return `Chat limit reached (${AGENT_LEDGER_MAX_NEW_PER_SESSION_DAY} new entries a day). Run daex ledger list and update an existing --key.`;
    }
    const key = typeof result.key === "string" ? result.key : "entry";
    const status = typeof result.status === "string" ? result.status : "open";
    const hitCount = typeof result.hitCount === "number" ? result.hitCount : 1;
    return `Recorded ${key} (${status}, x${hitCount}).`;
  }
  if (formatter === "ledger-list") {
    const entries = isRec(result) && Array.isArray(result.entries) ? result.entries : [];
    if (entries.length === 0) return "No ledger entries for this session.";
    return entries
      .filter(isRec)
      .map((entry) => `${String(entry.key ?? "")} [${String(entry.category ?? "")}/${String(entry.severity ?? "")}/${String(entry.status ?? "")}] ${String(entry.surface ?? "")}: ${String(entry.summary ?? "")}`)
      .join("\n");
  }
  if (formatter === "ledger-clear") {
    if (!isRec(result)) return "Cleared.";
    const local = typeof result.deletedLocal === "number" ? result.deletedLocal : 0;
    const remote = typeof result.deletedRemote === "number" ? ` and ${result.deletedRemote} cloud entries` : "";
    return `Cleared ${local} local entries${remote}.`;
  }
  if (formatter === "ledger-flush") {
    if (!isRec(result)) return "Flushed.";
    const sent = typeof result.sent === "number" ? result.sent : 0;
    const remaining = typeof result.remaining === "number" ? result.remaining : 0;
    return `Flushed ${sent} entries (${remaining} pending).`;
  }
  if (!isRec(result)) return JSON.stringify(value, null, 2);
  return `Ledger ${result.enabled === true ? "enabled" : "disabled"} · pending=${String(result.pendingCount ?? 0)} · local=${String(result.totalLocalEntries ?? 0)}`;
}
