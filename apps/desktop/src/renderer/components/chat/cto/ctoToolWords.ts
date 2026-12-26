import type { ChatTranscriptGroupedEnvelope, ChatWorkLogEntry } from "../chatTranscriptRows";
import { humanizeProvider } from "../../usage/usageProviderNames";
import { BRAND } from "../../../../shared/brand";
import { toolResultRecord } from "../../../../shared/toolResultRecord";

/**
 * Plain words for what the CTO is doing, read off its tool calls.
 *
 * Pure: the CTO thread's calm rendering (the working line and the quiet
 * chips) and the CTO page's "Now" line read the same words.
 */

const DAEX_MCP_SINGLE_UNDERSCORE_RE = /^(?:mcp_)?(?:daex|ade)[-_](?:cto|apps)_(?!_)(.+)$/i;
const ACP_TOOL_TITLE_SUFFIX_RE = /\s+\((?:(?:daex|ade)[-_](?:cto|apps)(?:\s+MCP(?:\s+Server)?)?|MCP(?:\s+Server)?)\)$/i;
const MCP_TOOL_TITLE_PREFIX_RE = /^MCP\s+Tool\s+/i;

/**
 * The bare tool name, whatever namespace the provider wrapped it in:
 * `mcp__daex-cto__scheduleWork` (Claude), `mcp_daex-cto_scheduleWork`
 * (Antigravity / Droid), `daex-cto_scheduleWork` (OpenCode),
 * `daex-cto:scheduleWork` (Copilot / Cursor), `daex_cto.scheduleWork` (Codex),
 * `daex-cto/scheduleWork`, ACP title suffixes, or plain `scheduleWork`.
 */
export function ctoToolBaseName(toolName: string | null | undefined, mcpTool?: string | null): string {
  const fromMcp = mcpTool?.trim();
  if (fromMcp) return fromMcp;
  const raw = (toolName ?? "").trim();
  if (!raw) return "";
  const cleaned = raw
    .replace(ACP_TOOL_TITLE_SUFFIX_RE, "")
    .replace(MCP_TOOL_TITLE_PREFIX_RE, "")
    .trim();
  const singleUnderscore = DAEX_MCP_SINGLE_UNDERSCORE_RE.exec(cleaned);
  if (singleUnderscore?.[1]) return singleUnderscore[1];
  const parts = cleaned.split(/__|[./:]/).filter(Boolean);
  return parts[parts.length - 1] ?? cleaned;
}

function entryToolName(entry: ChatWorkLogEntry): string {
  return ctoToolBaseName(entry.toolName, entry.mcp?.tool ?? null);
}

function record(value: unknown): Record<string, unknown> | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  return value as Record<string, unknown>;
}

/** A finished call that did not do what it was asked: it errored, was stopped, or said `success: false`. */
function isFailedToolEntry(entry: ChatWorkLogEntry): boolean {
  if (entry.status === "failed" || entry.status === "interrupted") return true;
  const result = toolResultRecord(entry.result);
  return result?.success === false || (typeof result?.error === "string" && result.error.trim().length > 0);
}

function str(value: unknown): string | null {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function firstLine(text: string): string {
  return text.split(/\r?\n/, 1)[0]!.trim();
}

export function clipWords(text: string, max = 48): string {
  const line = firstLine(text).replace(/^[-*]\s+/, "");
  if (line.length <= max) return line;
  const cut = line.slice(0, max - 1);
  const space = cut.lastIndexOf(" ");
  return `${(space > max * 0.6 ? cut.slice(0, space) : cut).trimEnd()}…`;
}

/** The provider id a model id runs on (`anthropic/…` is `claude`), or null. */
function providerIdFromModelId(modelId: unknown): string | null {
  const id = str(modelId);
  if (!id) return null;
  const slash = id.indexOf("/");
  const prefix = slash > 0 ? id.slice(0, slash) : null;
  if (!prefix) return null;
  const known: Record<string, string> = { anthropic: "claude", openai: "codex" };
  return known[prefix] ?? prefix;
}

function providerFromModelId(modelId: unknown): string | null {
  const provider = providerIdFromModelId(modelId);
  return provider ? humanizeProvider(provider) : null;
}

export type CtoChipKind =
  | "scheduled"
  | "cancelled"
  | "paused"
  | "resumed"
  | "waiting"
  | "wait_stopped"
  | "tracking"
  | "done"
  | "started";

export type CtoToolChip = {
  /** The entry it came from; stable key for the row. */
  id: string;
  kind: CtoChipKind;
  /** "Scheduled", "Tracking", "Closed to-do", … */
  verb: string;
  /** Short title or clipped description. Null when the call named nothing readable. */
  text: string | null;
  /** Optional secondary detail (e.g. a closed to-do item's outcome). */
  detail?: string | null;
  /** Full untruncated hover text for the chip. */
  tooltip?: string | null;
  /** The call failed: the chip says it did not happen. */
  failed: boolean;
  /**
   * What the call was for, as keys. Two calls that share one were after the
   * same thing, so a later one that worked recovers one that failed.
   */
  objectives: readonly string[];
  /** `tracking` only: the chat a `trackWork` call linked. */
  tracked?: CtoTrackedChatInfo;
  /**
   * `started` only: a chat `spawnChat` started on another machine or on ADE
   * Cloud. No subagent card lands here for it, so the call draws the
   * "Started a new task" row itself.
   */
  remote?: CtoRemoteSpawn;
};

/** Metadata for a `trackWork` call linked to a chat session, used to merge into a same-turn spawn row. */
export type CtoTrackedChatInfo = {
  sessionId: string;
  title: string | null;
  text: string | null;
};

/** Where a chat `spawnChat` started on another machine or ADE Cloud runs. */
export type CtoRemoteSpawn = {
  sessionId: string | null;
  laneId: string | null;
  machineName: string;
  provider: string | null;
};

/**
 * A successful `spawnChat` that ran on another machine or ADE Cloud, read off
 * its result; null for a local spawn (its subagent card draws the row), a
 * failure, or anything else.
 */
export function ctoRemoteSpawnForEntry(entry: ChatWorkLogEntry): { remote: CtoRemoteSpawn; title: string | null } | null {
  if (entry.entryKind !== "tool" || entryToolName(entry) !== "spawnChat" || entry.status !== "completed") return null;
  const result = toolResultRecord(entry.result);
  if (!result || result.success === false) return null;
  const cloud = result.adeCloud === true;
  // Every ADE Cloud lane has its own computer, but the person sees one machine: ADE Cloud.
  const machineName = cloud ? BRAND.CLOUD_NAME : str(result.machineName);
  if (!machineName) return null;
  const args = record(entry.args) ?? {};
  return {
    remote: {
      sessionId: str(result.sessionId),
      laneId: str(result.laneId),
      machineName,
      // An ADE Cloud launch result names no provider; the model the CTO asked for does.
      provider: str(result.provider) ?? providerIdFromModelId(result.modelId) ?? providerIdFromModelId(args.modelId),
    },
    title: spawnTitle(args, result),
  };
}

function spawnTitle(args: Record<string, unknown>, result: Record<string, unknown> | null): string | null {
  const prompt = str(args.initialPrompt);
  return str(result?.requestedTitle) ?? str(args.title) ?? str(result?.laneName) ?? (prompt ? clipWords(prompt) : null);
}

/**
 * State-changing CTO tools that draw a chip instead of hiding in the tools
 * toggle. Notes, rules and skills draw none: the turn's "Learned" row lists
 * each of those changes with its Undo.
 */
const CHIP_TOOL_NAMES: ReadonlySet<string> = new Set([
  "scheduleWork",
  "cancelScheduledWork",
  "setScheduledWorkPaused",
  "waitForEvent",
  "cancelEventWait",
  "trackWork",
  "finishWork",
  // Only a remote or ADE Cloud spawn (`ctoRemoteSpawnForEntry`) or a failed one draws.
  "spawnChat",
]);

function isCtoChipEntry(entry: ChatWorkLogEntry): boolean {
  return entry.entryKind === "tool" && CHIP_TOOL_NAMES.has(entryToolName(entry));
}

/**
 * If a finished, succeeded `trackWork` call linked a chat session, returns that
 * chat's sessionId and the item's title/description; otherwise null (PR links,
 * unlinked items, running calls, or failed/declined calls stay separate chips).
 */
function ctoTrackedChatForEntry(entry: ChatWorkLogEntry): CtoTrackedChatInfo | null {
  if (entry.entryKind !== "tool" || entryToolName(entry) !== "trackWork" || entry.status === "running") return null;
  if (isFailedToolEntry(entry)) return null;
  const result = toolResultRecord(entry.result);
  if (result?.declined === true || result?.cancelled === true) return null;
  const args = record(entry.args) ?? {};
  const payload = record(result?.result) ?? record(result?.item) ?? result;
  const link = record(payload?.link);
  const linkKind = str(link?.kind);
  if (linkKind && linkKind !== "chat") return null;
  const sessionId = str(link?.sessionId) ?? str(args.chatSessionId);
  if (!sessionId) return null;
  return {
    sessionId,
    title: str(payload?.title) ?? str(args.title),
    text: str(payload?.text) ?? str(args.text),
  };
}

export function ctoRowTurnId(row: ChatTranscriptGroupedEnvelope): string | null {
  const event = row.event;
  if (event.type === "work_log_group") return event.turnId ?? event.entries[0]?.turnId ?? null;
  if (event.type === "subagent_card_grid") {
    for (const member of event.members) {
      if ("turnId" in member.event && typeof member.event.turnId === "string" && member.event.turnId) {
        return member.event.turnId;
      }
    }
    return null;
  }
  return "turnId" in event && typeof event.turnId === "string" && event.turnId ? event.turnId : null;
}

/**
 * Matches `trackWork` calls to chats started in the SAME turn by chat session id
 * (`chatSessionId` / `link.sessionId`), across both local spawns (`subagent_spawn_anchor` /
 * `subagent_result_card` / `subagent_card_grid`) and remote/DAEX Cloud spawns (`spawnChat` entries).
 *
 * Rows are segmented into turns chronologically (delimited by `done` rows and
 * explicit `turnId` changes) because `subagent_spawn_anchor` / `subagent_result_card`
 * rows do not carry `turnId` directly.
 */
export function deriveCtoTurnTrackedSpawns(rows: readonly ChatTranscriptGroupedEnvelope[]): {
  trackedByRowKey: Map<string, Map<string, CtoTrackedChatInfo>>;
  suppressedSessionIdsByRowKey: Map<string, Set<string>>;
} {
  type TurnBucket = {
    startedIds: Set<string>;
    spawnRowKeys: string[];
    trackEntries: Array<{ rowKey: string; info: CtoTrackedChatInfo }>;
  };

  const buckets: TurnBucket[] = [];
  let current: TurnBucket | null = null;
  let currentTurnId: string | null = null;
  const ensureBucket = (): TurnBucket => {
    if (!current) {
      current = { startedIds: new Set(), spawnRowKeys: [], trackEntries: [] };
      buckets.push(current);
    }
    return current;
  };

  for (const row of rows) {
    const tid = ctoRowTurnId(row);
    // Start a new turn bucket when an explicit turnId changes to a different turn.
    if (tid && currentTurnId && tid !== currentTurnId) {
      current = null;
      currentTurnId = null;
    }
    if (tid && !currentTurnId) currentTurnId = tid;

    const event = row.event;
    if (event.type === "subagent_spawn_anchor" || event.type === "subagent_result_card") {
      const sid = event.childSessionId?.trim();
      if (sid) {
        const bucket = ensureBucket();
        bucket.startedIds.add(sid);
        bucket.spawnRowKeys.push(row.key);
      }
    } else if (event.type === "subagent_card_grid") {
      for (const member of event.members) {
        const sid = member.event.childSessionId?.trim();
        if (sid) {
          const bucket = ensureBucket();
          bucket.startedIds.add(sid);
          bucket.spawnRowKeys.push(row.key);
          bucket.spawnRowKeys.push(member.key);
        }
      }
    } else if (event.type === "work_log_group") {
      for (const entry of event.entries) {
        const chip = ctoChipForEntry(entry);
        if (chip?.remote?.sessionId) {
          const bucket = ensureBucket();
          bucket.startedIds.add(chip.remote.sessionId);
          bucket.spawnRowKeys.push(row.key);
        }
        if (chip?.tracked) {
          ensureBucket().trackEntries.push({ rowKey: row.key, info: chip.tracked });
        }
      }
    } else if (event.type === "done") {
      // Turn ends here; subsequent rows belong to the next turn.
      current = null;
      currentTurnId = null;
    }
  }

  const trackedByRowKey = new Map<string, Map<string, CtoTrackedChatInfo>>();
  const suppressedSessionIdsByRowKey = new Map<string, Set<string>>();

  for (const bucket of buckets) {
    if (!bucket.startedIds.size || !bucket.trackEntries.length) continue;
    const matchedInTurn = new Map<string, CtoTrackedChatInfo>();
    for (const { rowKey, info } of bucket.trackEntries) {
      if (!bucket.startedIds.has(info.sessionId)) continue;
      matchedInTurn.set(info.sessionId, info);
      let suppressed = suppressedSessionIdsByRowKey.get(rowKey);
      if (!suppressed) {
        suppressed = new Set<string>();
        suppressedSessionIdsByRowKey.set(rowKey, suppressed);
      }
      suppressed.add(info.sessionId);
    }
    if (!matchedInTurn.size) continue;
    for (const spawnKey of bucket.spawnRowKeys) {
      trackedByRowKey.set(spawnKey, matchedInTurn);
    }
  }
  return { trackedByRowKey, suppressedSessionIdsByRowKey };
}

const STALL_STEER_TOOLS = new Set([
  "messageChat",
  "sendToChat",
  "respondToChat",
  "steerChat",
  "approveChat",
]);

/**
 * Derives a concise quiet-turn outcome label for each `cto_stall_nudge` pill
 * (keyed by that user-message row's `key`).
 *
 * Only completed quiet turns receive a `"Checked · …"` label: running, failed,
 * or interrupted turns return nothing so a pill never falsely claims "Checked".
 */
export function deriveCtoStallNudgeOutcomes(
  rows: readonly ChatTranscriptGroupedEnvelope[],
): Map<string, string> {
  const outcomes = new Map<string, string>();
  for (let i = 0; i < rows.length; i += 1) {
    const start = rows[i]!;
    if (
      start.event.type !== "user_message"
      || start.event.metadata?.hostContinuation?.reason !== "cto_stall_nudge"
    ) {
      continue;
    }
    let completed = false;
    let repliedInWords = false;
    let flaggedForPerson = false;
    let sentFix = false;
    let startedTask = false;
    let checkedSomething = false;
    for (let j = i + 1; j < rows.length; j += 1) {
      const next = rows[j]!;
      const ev = next.event;
      if (ev.type === "user_message") break;
      if (ev.type === "done") {
        completed = ev.status === "completed";
        break;
      }
      if (ev.type === "text" && ev.text.trim().length > 0) {
        repliedInWords = true;
      } else if (ev.type === "subagent_spawn_anchor" || ev.type === "subagent_result_card" || ev.type === "subagent_card_grid" || ev.type === "subagent_started") {
        startedTask = true;
      } else if (ev.type === "work_log_group") {
        for (const entry of ev.entries) {
          if (entry.entryKind !== "tool" || entry.status === "running" || isFailedToolEntry(entry)) continue;
          const name = entryToolName(entry);
          if (name && name !== "noReply") checkedSomething = true;
          if (name === "setNeed") {
            const args = record(entry.args);
            if (typeof args?.line === "string" && args.line.trim().length > 0) flaggedForPerson = true;
          } else if (STALL_STEER_TOOLS.has(name)) {
            sentFix = true;
          } else if (name === "spawnChat") {
            startedTask = true;
          }
        }
      }
    }
    if (!completed || repliedInWords) continue;
    if (flaggedForPerson) outcomes.set(start.key, "Checked · flagged for you");
    else if (sentFix) outcomes.set(start.key, "Checked · sent it a fix");
    else if (startedTask) outcomes.set(start.key, "Checked · started a task");
    else if (checkedSomething) outcomes.set(start.key, "Checked · still working");
  }
  return outcomes;
}

const CHIP_VERB: Record<CtoChipKind, string> = {
  scheduled: "Scheduled",
  cancelled: "Cancelled",
  paused: "Paused",
  resumed: "Resumed",
  waiting: "Waiting",
  wait_stopped: "Stopped waiting",
  tracking: "Tracking",
  done: "Closed to-do",
  started: "Started a new task",
};

const FAILED_VERB: Record<CtoChipKind, string> = {
  scheduled: "Couldn't schedule",
  cancelled: "Couldn't cancel",
  paused: "Couldn't pause",
  resumed: "Couldn't resume",
  waiting: "Couldn't wait",
  wait_stopped: "Couldn't stop waiting",
  tracking: "Couldn't track",
  done: "Couldn't close to-do",
  started: "Couldn't start",
};

/** A tooltip shows more than its chip, but a schedule named by its prompt can run to 4,000 characters. */
const CHIP_TOOLTIP_MAX_CHARS = 280;

function objectiveKeys(tool: string, ...targets: ReadonlyArray<string | null>): string[] {
  return targets.flatMap((target) => (target ? [`${tool}:${target}`] : []));
}

function objectiveText(value: unknown): string | null {
  return str(value)?.replace(/\s+/g, " ").toLowerCase() ?? null;
}

/** Why a call failed: its result's `error`, or the plain text a refused call comes back with. */
function failureText(value: unknown, result: Record<string, unknown> | null): string {
  const named = str(result?.error) ?? (result ? null : str(value));
  if (named) return named;
  const blocks = Array.isArray(value) ? value : record(value)?.content;
  if (!Array.isArray(blocks)) return "";
  return str(record(blocks.find((block) => record(block)?.type === "text"))?.text) ?? "";
}

/** Compare the launch requested by the caller, independent of where its result is drawn. */
function ctoSpawnObjective(title: string | null | undefined, args: Record<string, unknown>): string | null {
  const text = objectiveText(title);
  if (!text) return null;
  return `spawnChat:${JSON.stringify([text, str(args.machine), str(args.project), str(args.laneId),
    str(args.instanceId), str(args.modelId), str(args.initialPrompt)])}`;
}

/** A successful local spawn gets a task card instead of a chip. */
export function ctoLocalSpawnObjective(entry: ChatWorkLogEntry): string | null {
  if (entry.entryKind !== "tool" || entry.status !== "completed" || entryToolName(entry) !== "spawnChat") return null;
  const result = toolResultRecord(entry.result);
  if (!str(result?.sessionId) || result?.success === false) return null;
  const args = record(entry.args) ?? {};
  return ctoSpawnObjective(spawnTitle(args, result), args);
}

/** An error about when a schedule runs. Its retry must name another time. */
const SCHEDULE_TIME_ERROR_RE = /cron|runAt|delaySeconds|recur/i;

/** The host refused a schedule's check command, by its words or the field's name. Its retry changes or drops it. */
const SCHEDULE_CHECK_ERROR_RE = /\bcheck (?:gates|must)\b|"check"/;

/**
 * A one-time job and a repeating job can use the same cron. A corrected
 * retry can change the rejected time or check while keeping the other fields.
 */
function scheduleObjectives(args: Record<string, unknown>, error: string | null): string[] {
  const chat = str(args.sessionId) ?? "";
  const time = String(args.cron ?? args.runAt ?? args.delaySeconds ?? "").trim();
  const reason = objectiveText(args.reason);
  const prompt = objectiveText(args.prompt);
  if (!reason && !prompt) return [];
  const recurring = str(args.cron) != null && args.recurring !== false;
  const check = str(args.check) ?? "";
  const key = (when: string | null, gate: string | null) =>
    `scheduleWork:${JSON.stringify([chat, reason, prompt, recurring, when, gate])}`;
  if (error == null) return [key(time, check), key(time, null), key(null, check)];
  if (SCHEDULE_CHECK_ERROR_RE.test(error)) return [key(time, null)];
  return [key(SCHEDULE_TIME_ERROR_RE.test(error) ? null : time, check)];
}

/** The PR or issue numbers of a `waitForEvent` call, in order. */
function waitNumbers(args: Record<string, unknown>): number[] {
  if (!Array.isArray(args.numbers)) return [];
  return args.numbers.map(Number).filter(Number.isFinite).sort((left, right) => left - right);
}

/** The workflow run, workflow, branch and commit a `waitForEvent` call names, null for each it leaves out. */
const waitRunSelectors = (args: Record<string, unknown>): Array<string | null> =>
  [args.runId, args.workflow, args.branch, args.sha].map((value) => typeof value === "number" ? String(value) : str(value));

/** "PR merged #12, #14" or "workflow run completed ci.yml main", for a wait that named no title and failed before the host gave it one. */
function waitWords(args: Record<string, unknown>): string | null {
  const event = str(args.event);
  if (!event) return null;
  const words = event.slice(event.lastIndexOf(".") + 1).replace(/[_-]+/g, " ").replace(/^pr\b/, "PR");
  const [runId, workflow, branch, sha] = waitRunSelectors(args);
  return [
    words, waitNumbers(args).map((number) => `#${number}`).join(", "),
    runId ? `run #${runId}` : null, workflow, branch, sha?.slice(0, 7),
  ].filter(Boolean).join(" ");
}

/** Accept a retry that corrected a missing provider prefix, never a different event or another thing to do on it. */
function waitObjectives(args: Record<string, unknown>): string[] {
  const event = objectiveText(args.event);
  if (!event) return [];
  const canonical = event.startsWith("pr_") ? `github.${event}` : event;
  const subject = [
    canonical, waitNumbers(args), str(args.issue), str(args.targetBranch), str(args.state), str(args.match) ?? "all",
    ...waitRunSelectors(args),
    objectiveText(args.title), objectiveText(args.prompt),
  ];
  return [`waitForEvent:${JSON.stringify(subject)}`];
}

/**
 * Chips by entry. Entries keep their identity while their call is unchanged,
 * so a streamed event reads each tool result once, and a chip keeps its
 * identity for the rows that draw it.
 */
const chipCache = new WeakMap<ChatWorkLogEntry, CtoToolChip | null>();

/**
 * The chip for one finished state-changing CTO call, or null while it runs
 * (the working line shows it then) and for every other tool.
 */
export function ctoChipForEntry(entry: ChatWorkLogEntry): CtoToolChip | null {
  if (entry.status === "running" || !isCtoChipEntry(entry)) return null;
  let chip = chipCache.get(entry);
  if (chip === undefined) {
    chip = buildCtoChip(entry);
    chipCache.set(entry, chip);
  }
  return chip;
}

function buildCtoChip(entry: ChatWorkLogEntry): CtoToolChip | null {
  const name = entryToolName(entry);
  const args = record(entry.args) ?? {};
  const result = toolResultRecord(entry.result);
  const failed = isFailedToolEntry(entry);
  const error = failed ? failureText(entry.result, result) : null;
  if (name === "spawnChat") {
    const spawn = ctoRemoteSpawnForEntry(entry);
    // A local spawn that started draws its row from its subagent card. One
    // that failed, on any machine, says so in the thread.
    if (!spawn && !failed) return null;
    const title = spawn ? spawn.title : spawnTitle(args, result);
    const objective = ctoSpawnObjective(title, args);
    return {
      id: entry.id,
      kind: "started",
      verb: spawn ? CHIP_VERB.started : FAILED_VERB.started,
      text: title ? clipWords(title) : null,
      ...(spawn ? { remote: spawn.remote } : { tooltip: chipTooltip(FAILED_VERB.started, title, null, error) }),
      failed: !spawn,
      objectives: objective ? [objective] : [],
    };
  }
  const payload = record(result?.result) ?? record(result?.item) ?? result;
  // The schedule tools wrap their job: `{ schedule }` from cancel and pause, `{ item }` from create.
  const job = record(payload?.schedule) ?? record(payload?.item) ?? payload;
  const cancels = name === "cancelScheduledWork" || name === "cancelEventWait";
  // A declined confirm is not a failure of the call, but nothing changed.
  // `cancelled` on a cancel's own result is what it was asked to do.
  if (result?.declined === true || (result?.cancelled === true && !cancels)) return null;

  let kind: CtoChipKind;
  let text: string | null = null;
  let detail: string | null = null;
  let extra: string | null = null;
  let objectives: string[];
  let tracked: CtoTrackedChatInfo | null = null;
  switch (name) {
    case "scheduleWork":
      kind = "scheduled";
      text = str(job?.title) ?? str(args.reason) ?? str(args.prompt);
      objectives = scheduleObjectives(args, error);
      break;
    case "cancelScheduledWork":
      kind = "cancelled";
      text = str(job?.title) ?? str(job?.reason) ?? str(job?.prompt);
      objectives = objectiveKeys(name, str(args.scheduleId));
      break;
    case "setScheduledWorkPaused": {
      kind = args.paused === false ? "resumed" : "paused";
      text = str(job?.title) ?? (args.scheduleId ? null : "every routine on that chat");
      objectives = objectiveKeys(`${name}:${kind}`, str(args.scheduleId) ?? str(args.sessionId));
      break;
    }
    case "waitForEvent":
      kind = "waiting";
      text = str(job?.title) ?? str(args.title) ?? waitWords(args);
      objectives = waitObjectives(args);
      break;
    case "cancelEventWait":
      kind = "wait_stopped";
      text = str(job?.title);
      objectives = objectiveKeys(name, str(args.id));
      break;
    case "trackWork": {
      kind = "tracking";
      const title = str(payload?.title) ?? str(args.title);
      const description = str(args.text) ?? str(payload?.text);
      text = title ?? description;
      extra = title && description !== title ? description : null;
      const target = [str(args.owner) ?? "cto", str(args.machine), str(args.chatSessionId), args.prNumber];
      objectives = objectiveKeys(`${name}:${JSON.stringify(target)}`, objectiveText(args.title) ?? objectiveText(args.text));
      tracked = ctoTrackedChatForEntry(entry);
      break;
    }
    case "finishWork": {
      kind = "done";
      const title = str(payload?.title);
      const description = str(payload?.text);
      const outcome = str(payload?.outcome) ?? str(args.outcome);
      const primary = title ?? description;
      text = primary ?? outcome;
      detail = primary && outcome !== primary ? outcome : null;
      extra = title && description !== title ? description : null;
      objectives = objectiveKeys(name, str(args.id));
      break;
    }
    default:
      return null;
  }
  let verb = failed ? FAILED_VERB[kind] : CHIP_VERB[kind];
  // Nothing named the job (it is gone, or its result was cut): still say what was cancelled.
  if (kind === "cancelled" && !text) verb = `${verb} a schedule`;
  const shown = [text, detail].filter(Boolean).join(" — ") || null;
  return {
    id: entry.id,
    kind,
    verb,
    text: text ? clipWords(text) : null,
    ...(detail ? { detail: clipWords(detail, 64) } : {}),
    tooltip: chipTooltip(verb, shown, extra, error),
    failed,
    objectives,
    ...(tracked ? { tracked } : {}),
  };
}

/** The chip in full: its line uncut, then its description, then why it failed. */
function chipTooltip(verb: string, text: string | null, extra: string | null, error: string | null): string {
  return [text ? `${verb} · ${clipWords(text, CHIP_TOOLTIP_MAX_CHARS)}` : verb, extra, error ? clipWords(error, CHIP_TOOLTIP_MAX_CHARS) : null]
    .filter(Boolean)
    .join("\n");
}

/**
 * One running step in plain words: "Checking PR #12", "Reading a chat",
 * "Starting a chat on Codex". Null for a tool this does not know; the caller
 * falls back to the generic label.
 */
export function ctoStepWords(toolName: string, rawArgs: unknown, mcpTool?: string | null): string | null {
  const name = ctoToolBaseName(toolName, mcpTool);
  const args = record(rawArgs) ?? {};
  const prNumber = typeof args.prNumber === "number" ? args.prNumber : typeof args.number === "number" ? args.number : null;
  const pr = prNumber != null ? `PR #${prNumber}` : "a PR";
  const sessionIds = Array.isArray(args.sessionIds) ? args.sessionIds.length : 0;
  switch (name) {
    case "spawnChat": {
      const provider = providerFromModelId(args.modelId);
      return provider ? `Starting a chat on ${provider}` : "Starting a chat";
    }
    case "listChats":
      return "Looking over the chats";
    case "getChatStatus":
    case "getSessionLifecycle":
      return "Checking on a chat";
    case "getChatTranscript":
      return "Reading a chat";
    case "waitForChats":
      return sessionIds > 1 ? `Waiting on ${sessionIds} chats` : "Waiting on a chat";
    case "sendChatMessage":
    case "steerChat":
      return "Messaging a chat";
    case "interruptChat":
      return "Stopping a chat";
    case "handoffChatToModel":
      return "Handing off a chat";
    case "listLanes":
    case "inspectLane":
      return "Looking at the lanes";
    case "createLane":
      return "Making a lane";
    case "listPullRequests":
      return "Checking the PRs";
    case "getPullRequestStatus":
    case "getPullRequestDiff":
    case "watchPullRequest":
      return `Checking ${pr}`;
    case "commentOnPullRequest":
      return `Commenting on ${pr}`;
    case "createPrFromLane":
      return "Opening a PR";
    case "landPullRequest":
      return `Landing ${pr}`;
    case "approvePullRequest":
      return `Approving ${pr}`;
    case "readWorkspaceFile":
      return "Reading a file";
    case "searchWorkspaceText":
    case "searchCodebase":
    case "searchProject":
      return "Searching the project";
    case "readHistory":
      return "Reading our history";
    case "replyNow":
      // A short visible reply mid-turn; it lands as an ordinary text row, never a chip.
      return "Replying";
    case "replyTo":
      return "Linking reply";
    case "noReply":
      return "Wrapping up";
    case "react":
      // The reaction itself lands on the person's bubble.
      return "Reacting";
    case "remember":
      return "Saving a note";
    case "forget":
      return "Dropping a note";
    case "addRule":
      return "Saving a rule";
    case "removeRule":
      return "Dropping a rule";
    case "saveSkill":
      return "Saving a skill";
    case "readSkill":
      return "Reading a skill";
    case "deleteSkill":
      return "Deleting a skill";
    case "searchMemory":
      return "Searching my archive";
    case "recallNote":
      return "Pinning a note again";
    case "tidyMemory":
      return "Tidying my memory";
    case "trackWork":
      return "Noting open work";
    case "finishWork":
      return "Closing out open work";
    case "scheduleWork":
      return "Scheduling a check-in";
    case "listScheduledWork":
    case "getScheduledWorkState":
      return "Checking the schedule";
    case "cancelScheduledWork":
      return "Cancelling a routine";
    case "setScheduledWorkPaused":
      return args.paused === false ? "Resuming a routine" : "Pausing a routine";
    case "waitForEvent":
      return "Setting up a wait";
    case "cancelEventWait":
      return "Stopping a wait";
    case "runTests":
      return "Running tests";
    case "listLinearIssues":
    case "getLinearIssue":
      return "Reading Linear";
    case "getUsageSnapshot":
    case "getUsageStats":
    case "getBudgetStatus":
      return "Checking usage";
    // Scout tools say `bot` in code; the words say scout (BRAND).
    case "listBots":
      return `Looking at your ${BRAND.BOTS_NOUN}`;
    case "askBot":
      return `Asking a ${BRAND.BOT_NOUN}`;
    case "createBot":
      return `Making a ${BRAND.BOT_NOUN}`;
    case "updateBot":
      return `Updating a ${BRAND.BOT_NOUN}`;
    case "listMachines":
      return "Looking at your machines";
    case "runMachineAction":
      return "Acting on a machine";
    case "listComputerUseArtifacts":
    case "getArtifactPreview":
    case "reviewArtifact":
      return "Looking at proof";
    case "captureProof":
      return "Filing proof";
    case "showMedia":
      return "Adding a picture";
    case "getChatProof":
      return "Getting a chat's proof";
    case "gitStatus":
    case "gitListRecentCommits":
    case "gitListBranches":
      return "Checking git";
    case "getProjectStatus":
      return "Checking the project";
    case "getRecentEvents":
    case "getProjectHealthSummary":
      return "Catching up on the project";
    case "listSubagents":
      return "Checking helpers";
    case "Bash":
    case "PowerShell": {
      // Claude writes a short plain description for each command ("Count
      // Linear issues by state"); it says more than "Running a command".
      const description = typeof args.description === "string" ? args.description.trim() : "";
      return description && description.length <= 80 ? description : "Running a command";
    }
    case "Read":
      return "Reading a file";
    case "Grep":
    case "Glob":
      return "Searching the project";
    case "ToolSearch":
    case "loadCtoTools":
      return "Finding the right tool";
    case "WebSearch":
    case "WebFetch":
      return "Searching the web";
    case "Task":
    case "Agent":
      return "Starting a helper";
    case "TodoWrite":
      return "Planning";
    default:
      return humanizeToolName(name);
  }
}

const TOOL_VERB_WORDS: Record<string, string> = {
  list: "Looking at",
  get: "Checking",
  read: "Reading",
  search: "Searching",
  find: "Finding",
  inspect: "Looking at",
  create: "Making",
  update: "Updating",
  set: "Setting",
  run: "Running",
  start: "Starting",
  send: "Sending",
  open: "Opening",
  check: "Checking",
  review: "Reviewing",
  fetch: "Fetching",
};

/**
 * A tool with no hand-written words still reads as a step: `listAutomationRules`
 * → "Looking at automation rules". Null when the name has no known verb, so
 * the caller falls back to "Working" rather than echoing a raw tool name.
 */
function humanizeToolName(name: string): string | null {
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[_-]+/g, " ")
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);
  if (words.length < 2) return null;
  const verb = TOOL_VERB_WORDS[words[0]!];
  if (!verb) return null;
  return `${verb} ${words.slice(1).join(" ")}`;
}

/** The newest running step of a live turn, in plain words; null when none is running or known. */
export function ctoLatestStepWords(entries: readonly ChatWorkLogEntry[]): string | null {
  for (let index = entries.length - 1; index >= 0; index -= 1) {
    const entry = entries[index]!;
    if (entry.status !== "running" || entry.entryKind !== "tool" || !entry.toolName) continue;
    const words = ctoStepWords(entry.toolName, entry.args, entry.mcp?.tool ?? null);
    if (words) return words;
  }
  return null;
}

/** Every step of a live turn, oldest first, for the working line's expanded list. */
export function ctoStepList(entries: readonly ChatWorkLogEntry[]): Array<{ id: string; words: string; status: ChatWorkLogEntry["status"] }> {
  const steps: Array<{ id: string; words: string; status: ChatWorkLogEntry["status"] }> = [];
  for (const entry of entries) {
    let words: string | null = null;
    if (entry.entryKind === "tool" && entry.toolName) words = ctoStepWords(entry.toolName, entry.args, entry.mcp?.tool ?? null);
    if (!words && entry.entryKind === "command" && entry.command?.trim()) words = "Running a command";
    if (!words && entry.entryKind === "web_search") words = "Searching the web";
    if (!words) words = entry.label?.trim() || "Working";
    steps.push({ id: entry.id, words, status: entry.status });
  }
  return steps;
}
