import fs from "node:fs";
import path from "node:path";
import { writeFileAtomic } from "../../desktop/src/main/services/state/durableFile";
import { resolveMachineAdeDir } from "./services/projects/machineLayout";
import { terminatorIndex } from "./cliHelpFlag";
import { FREE_TEXT_VALUE_FLAGS } from "./cliMachineTargeting";
import {
  CHAT_FALLBACK_VERBS,
  CLI_COMMAND_ALIASES,
  CliUsageError,
  VALUE_CARRIER_FLAGS,
  asString,
  connectMachineRuntimeDaemon,
  firstPositional,
  firstStandalonePositional,
  isRecord,
  readValue,
  renderTable,
  takeArgsAfterTerminator,
  type GlobalOptions,
  type JsonObject,
  type ParsedCli,
  type SocketJsonRpcClient,
} from "./cli";
import { BRAND } from "../../desktop/src/shared/brand";
import { readChatLocateScope, unwrapChatLocateAnswer, type ChatLocationScope } from "../../desktop/src/shared/chatLocateAnswer";
import { parseForeignCallerSessionId } from "../../desktop/src/shared/runtimeClientNames";
import type { DeeplinkOwnership } from "../../desktop/src/shared/deeplinks";
import type { DeeplinkOwnershipHint } from "./commands/deeplinks";

/* ──────────────────────────────────────────────────────────────────────────
   WHERE A CHAT LIVES — a chat id given without `--machine`.

   A chat id is unique across the account, but a chat runs on one machine.
   When a chat command finds no such chat here, this machine's brain is asked
   whether it has the chat anywhere (`chats.locate`: booted scopes, then
   transcripts on disk). If not, every online machine on the account is asked
   the same, once, with a short timeout. Exactly one match: the command runs there, one hop, and the
   target applies its own rules to the caller. No match: the command runs
   here and fails as before, naming the machines that could not be asked.

   The command runs here first; only a "no such chat" here starts the lookup.
   A match is remembered (chatId → machine) so the next lookup asks only
   that machine. The lookup is read-only. Through ADE MCP the CLI does not
   look anywhere else: the MCP layer forwards the call itself, so the target
   checks the app's own token (remoteMcpProtocol.ts).
   ────────────────────────────────────────────────────────────────────────── */

/** Chat subcommands whose session id comes as the first positional or `--session`. */
const CHAT_ID_SUBCOMMANDS: ReadonlySet<string> = new Set([
  "read", "transcript", "messages", "show", "status", "wait", "watch",
  "send", "message", "tell", "steer", "interrupt", "stop", "respond", "answer",
  "pending", "pending-inputs", "resume", "resume-now", "subagents", "list-subagents", "children", "events", "notify",
]);

/** How long one machine gets to answer "do you have it?". */
const LOCATE_TIMEOUT_MS = 5_000;
const CACHE_FILE = "chat-machines.json";
const CACHE_MAX_ENTRIES = 200;
const CACHE_TTL_MS = 24 * 60 * 60_000;

export type { ChatLocationScope };

export type ChatLocation = {
  machineKey: string | null;
  machineName: string;
  isThisMachine: boolean;
  scope: ChatLocationScope;
};

export type ChatLocateReport = {
  sessionId: string;
  matches: ChatLocation[];
  /** Machines that are offline: not asked, never waited on. */
  offline: string[];
  /**
   * Of `offline`, the ADE Cloud computers that are asleep. A lookup never
   * wakes one (a wake uses credits); the person or agent wakes it, then asks again.
   */
  /** `free`: a size that uses no credits (Small). */
  restingCloud?: Array<{ machine: string; machineKey?: string; instanceId: string; free?: boolean }>;
  /**
   * When `saved_chat_machine` confirmed this chat is saved on an asleep Cloud
   * computer: its transcript can be read for free with `daex cloud chats read`.
   */
  savedCloudChat?: { machine: string; machineKey?: string; instanceId?: string; free?: boolean } | null;
  /** Machines that were asked and did not answer (older ADE, timeout, error). */
  unreachable: Array<{ machine: string; error: string }>;
  /** Why other machines were not asked at all (signed out, no brain). */
  note: string | null;
  /** In Recently deleted on a machine that answered, when no machine has it live. */
  deleted: ChatDeletedInfo | null;
};

export type ChatDeletedInfo = {
  deletedAt: string;
  title: string | null;
  /** Null when its project isn't open here, so ADE hasn't checked. */
  reopenable: boolean | null;
  machineName: string;
  projectId: string | null;
  projectName: string | null;
};

/** The chat id a command names, when it is one that a lookup can route. */
export function chatIdForLookup(parsed: ParsedCli): string | null {
  const typed = parsed.command[0]?.toLowerCase() ?? "";
  if ((CLI_COMMAND_ALIASES[typed] ?? typed) !== "chat") return null;
  const options = parsed.options;
  if (options.machine || options.allMachines || options.headless) return null;
  // Through ADE MCP the MCP layer routes, with the app's own token.
  if (process.env.ADE_REMOTE_MCP_CONNECTION_ID?.trim()) return null;
  // `parsed` comes from machine targeting, which hands on the argv
  // `buildChatPlan` reads, so both agree on the subcommand and the id.
  const args = parsed.command.slice(1);
  const sub = firstPositional(args)?.toLowerCase() ?? "";
  // For a verb that sends text, words after `--` are the message: a `--session` there names no chat.
  takeArgsAfterTerminator(args);
  let id: string | null;
  if (sub === "fallback" || sub === "fallback-chain") {
    // `fallback show|set|clear [session]`: the verb, then the session (as `buildChatFallbackPlan` reads it).
    id = readValue(args, ["--session", "--session-id"]);
    const first = id ? null : firstStandalonePositional(args);
    id ??= first && CHAT_FALLBACK_VERBS.has(first.toLowerCase()) ? firstStandalonePositional(args) : first;
  } else {
    if (!CHAT_ID_SUBCOMMANDS.has(sub)) return null;
    id = readValue(args, ["--session", "--session-id"]) ?? firstStandalonePositional(args);
  }
  return id && /^[A-Za-z0-9_-]{8,128}$/.test(id) ? id : null;
}

/**
 * A chat command given another machine's chat as this machine names it,
 * `remote:<device>:<chat>` (what `$ADE_PARENT_CHAT_SESSION_ID` holds in a
 * subagent started from another computer): the bare chat id, sent to that
 * machine with `--machine`, the same as typing both. Left as it was, no chat
 * here has that id and the report went nowhere. A `remote:<device>:terminal`
 * caller is a terminal, which takes no message: refused, naming why.
 *
 * `<device>` is the id the caller paired with, often a per-pairing sync id
 * the account directory never lists. The chat is sent to the account machine
 * key this brain recorded for that exact caller id when it called here
 * (`chats.foreignMachine`), or to `<device>` when there is no record (an id
 * built from a machine key, or an older brain). An explicit `--machine` must
 * name that machine, by the recorded key, by `<device>`, or by a name that
 * resolves to one of them: a name never re-routes the chat, it can only agree.
 */
export async function routedFromForeignChatId(parsed: ParsedCli): Promise<ParsedCli> {
  const target = chatTargetArgument(parsed);
  if (!target) return parsed;
  // A parent may be pasted as just its chat UUID. Only the inherited
  // qualified parent can supply a device for that exact session.
  const parent = process.env.ADE_PARENT_CHAT_SESSION_ID?.trim();
  const raw = parent && parseForeignCallerSessionId(parent)?.chatSessionId === target.value
    ? parent : target.value;
  if (!raw.startsWith("remote:")) return parsed;
  const foreign = parseForeignCallerSessionId(raw);
  if (!foreign) {
    throw new CliUsageError(`"${raw}" is not a chat id. A chat on another machine is remote:<machine>:<chat id>, or pass the chat id with --machine <name>.`);
  }
  if (!foreign.chatSessionId) {
    throw new CliUsageError(`${raw} is a terminal on machine ${foreign.peerDeviceId}, not a chat, so it can't take a message.`);
  }
  if (parsed.options.allMachines) throw new CliUsageError(`${raw} names its machine; drop --all-machines.`);
  const machine = parsed.options.machine?.trim();
  const lower = (value: unknown) => asString(value)?.trim().toLowerCase() ?? "";
  // No brain to ask leaves `<device>` as the pin, as before.
  const client = await connectMachineRuntimeDaemon(parsed.options, parsed.options.socketPath?.trim() || null, { allowSpawn: false })
    .catch(() => null);
  try {
    const recorded = client
      ? await client.request("chats.foreignMachine", { sessionId: raw }).catch(() => null)
      : null;
    const pin = (isRecord(recorded) ? asString(recorded.machineKey)?.trim() : null) || foreign.peerDeviceId;
    const agrees = new Set([lower(foreign.peerDeviceId), lower(pin)]);
    if (machine && !agrees.has(lower(machine))) {
      // Resolve the explicit selector with the brain's own ambiguity rules.
      // Unverifiable (no brain) is refused, never trusted.
      if (!client) {
        throw new CliUsageError(`${raw} is on machine ${pin}, and ${BRAND.NAME} couldn't check that --machine ${machine} is that machine. Drop --machine.`);
      }
      const reply = await client.request("account.call", { action: "showMachine", args: { machine } });
      const snapshot = isRecord(reply) && isRecord(reply.result) ? reply.result.machine : null;
      const ids = isRecord(snapshot) ? [snapshot.deviceId, snapshot.machineKey] : [];
      if (!ids.some((id) => agrees.has(lower(id)))) {
        throw new CliUsageError(`${raw} is on machine ${pin}. Drop --machine ${machine}.`);
      }
    }
    // Only the argument that names the chat: a message text equal to the id
    // stays the message. The chat always travels by its pin, never a name.
    const command = [...parsed.command];
    command[target.index] = `${target.prefix}${foreign.chatSessionId}`;
    return { command, options: { ...parsed.options, machine: pin } };
  } finally {
    client?.close();
  }
}

/**
 * Where a chat command's session id is in `parsed.command`, found the way
 * `buildChatPlan` reads it (the subcommand, then `--session`/`--session-id`,
 * else the first standalone positional) but by index: `prefix` is
 * `--session=` for that form, else empty.
 */
function chatTargetArgument(parsed: ParsedCli): { index: number; value: string; prefix: string } | null {
  const typed = parsed.command[0]?.toLowerCase() ?? "";
  if ((CLI_COMMAND_ALIASES[typed] ?? typed) !== "chat") return null;
  const rest = parsed.command.slice(1).map((token, at) => ({ token, index: at + 1 }));
  // `firstPositional`: the subcommand.
  const subAt = rest.findIndex(({ token }) => token !== "--" && !token.startsWith("-"));
  if (subAt < 0 || !CHAT_ID_SUBCOMMANDS.has(rest[subAt]!.token.toLowerCase())) return null;
  rest.splice(subAt, 1);
  // For a verb that sends text, words after `--` are the message: a `--session` there names no chat.
  const end = terminatorIndex(rest.map(({ token }) => token), VALUE_CARRIER_FLAGS);
  if (end >= 0) rest.splice(end);
  // `readValue(["--session", "--session-id"])`.
  const names = ["--session", "--session-id"];
  const flagAt = rest.findIndex(({ token }) => names.some((name) => token === name || token.startsWith(`${name}=`)));
  if (flagAt >= 0) {
    const flag = rest[flagAt]!;
    if (flag.token.includes("=")) {
      const eq = flag.token.indexOf("=");
      return { index: flag.index, value: flag.token.slice(eq + 1), prefix: flag.token.slice(0, eq + 1) };
    }
    const value = rest[flagAt + 1];
    return value ? { index: value.index, value: value.token, prefix: "" } : null;
  }
  // `firstStandalonePositional`.
  let skipValue = false;
  for (const entry of rest) {
    if (skipValue) {
      skipValue = false;
      continue;
    }
    if (entry.token.startsWith("-")) {
      const flagName = entry.token.includes("=") ? entry.token.slice(0, entry.token.indexOf("=")) : entry.token;
      skipValue = !entry.token.includes("=") && VALUE_CARRIER_FLAGS.has(flagName);
      continue;
    }
    return { index: entry.index, value: entry.token, prefix: "" };
  }
  return null;
}

type CacheEntry = { machineKey: string; machineName: string; at: number };

function cachePath(): string {
  return path.join(resolveMachineAdeDir(), "cache", CACHE_FILE);
}

function readCache(): Record<string, CacheEntry> {
  try {
    const value: unknown = JSON.parse(fs.readFileSync(cachePath(), "utf8"));
    return isRecord(value) ? (value as Record<string, CacheEntry>) : {};
  } catch {
    return {};
  }
}

function writeCache(update: (entries: Record<string, CacheEntry>) => void): void {
  const entries = readCache();
  update(entries);
  const now = Date.now();
  const kept = Object.entries(entries)
    .filter(([, entry]) => isRecord(entry) && typeof entry.at === "number" && now - entry.at < CACHE_TTL_MS)
    .sort(([, a], [, b]) => b.at - a.at)
    .slice(0, CACHE_MAX_ENTRIES);
  try {
    fs.mkdirSync(path.dirname(cachePath()), { recursive: true, mode: 0o700 });
    writeFileAtomic(cachePath(), JSON.stringify(Object.fromEntries(kept)), { mode: 0o600 });
  } catch {
    // A cache that can't be written only costs the next lookup a fan-out.
  }
}

function readDeleted(value: unknown, machineName: string): ChatDeletedInfo | null {
  const deleted = isRecord(value) && isRecord(value.deleted) ? value.deleted : null;
  const deletedAt = deleted ? asString(deleted.deletedAt) : null;
  if (!deleted || !deletedAt) return null;
  return {
    deletedAt,
    title: asString(deleted.title),
    reopenable: typeof deleted.reopenable === "boolean" ? deleted.reopenable : null,
    machineName,
    projectId: asString(deleted.projectId),
    projectName: asString(deleted.projectName),
  };
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    promise,
    new Promise<T>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} did not answer within ${ms / 1000}s`)), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function askMachine(client: SocketJsonRpcClient, machineKey: string, name: string, sessionId: string) {
  const answer = await withTimeout(client.request("machines.call", {
    machine: machineKey,
    scope: { kind: "machine" },
    request: { method: "chats.locate", params: { sessionId } },
    timeoutMs: LOCATE_TIMEOUT_MS,
  }), LOCATE_TIMEOUT_MS + 1_000, name);
  const value = unwrapChatLocateAnswer(answer);
  return { scope: readChatLocateScope(value), deleted: readDeleted(value, name) };
}

/**
 * Where `sessionId` lives: this machine first, then the remembered machine,
 * then every other online machine at once. With `includeThisMachine: false`
 * this machine is not asked (the caller already knows it is not here).
 */
export async function locateChatOnAccount(
  options: GlobalOptions,
  sessionId: string,
  settings: { includeThisMachine?: boolean; onlyThisMachine?: boolean } = {},
): Promise<ChatLocateReport> {
  const report: ChatLocateReport = { sessionId, matches: [], offline: [], unreachable: [], restingCloud: [], note: null, deleted: null };
  let client: SocketJsonRpcClient;
  try {
    client = await connectMachineRuntimeDaemon(options, options.socketPath?.trim() || null, { allowSpawn: false });
  } catch (error) {
    report.note = `Couldn't reach this machine's ${BRAND.NAME} brain, so no other machine was asked (${errorText(error)}).`;
    return report;
  }
  try {
    if (settings.includeThisMachine !== false) {
      const answer = await client.request("chats.locate", { sessionId }).catch(() => null);
      const here = readChatLocateScope(answer);
      if (here) {
        report.matches.push({ machineKey: null, machineName: "this machine", isThisMachine: true, scope: here });
        return report;
      }
      report.deleted = readDeleted(answer, "this machine");
    }
    if (settings.onlyThisMachine) return report;
    const roster = await client.request("machines.list", {}).catch((error: unknown) => ({ state: "unavailable", message: errorText(error) }));
    if (!isRecord(roster) || roster.state !== "ok") {
      report.note = asString(isRecord(roster) ? roster.message : null) ?? "Other machines are unavailable.";
      return report;
    }
    const others = (Array.isArray(roster.machines) ? roster.machines.filter(isRecord) : [])
      .filter((machine) => machine.isThisMachine !== true)
      .map((machine) => ({
        key: asString(machine.machineKey),
        name: asString(machine.name) ?? asString(machine.machineKey) ?? "machine",
        online: machine.online === true,
      }))
      .filter((machine): machine is { key: string; name: string; online: boolean } => machine.key !== null);
    for (const machine of others) if (!machine.online) report.offline.push(machine.name);
    const online = others.filter((machine) => machine.online);

    // The remembered machine first: one question instead of all of them.
    const cached = readCache()[sessionId];
    const remembered = cached ? online.find((machine) => machine.key === cached.machineKey) : undefined;
    let asked: string | null = null;
    if (remembered) {
      let scope: ChatLocationScope | null = null;
      try {
        const answer = await askMachine(client, remembered.key, remembered.name, sessionId);
        scope = answer.scope;
        report.deleted ??= answer.deleted;
      } catch (error) {
        // No answer is not "not there": say so, and do not wait on it twice.
        report.unreachable.push({ machine: remembered.name, error: errorText(error) });
        asked = remembered.key;
      }
      if (scope) {
        report.matches.push({ machineKey: remembered.key, machineName: remembered.name, isThisMachine: false, scope });
        writeCache((entries) => { entries[sessionId] = { machineKey: remembered.key, machineName: remembered.name, at: Date.now() }; });
        return report;
      }
      // It answered, and the chat is no longer there.
      if (!asked) writeCache((entries) => { delete entries[sessionId]; });
    }

    const answers = await Promise.all(online.filter((machine) => machine.key !== asked).map(async (machine) => {
      try {
        return { machine, ...await askMachine(client, machine.key, machine.name, sessionId), error: null };
      } catch (error) {
        return { machine, scope: null, deleted: null, error: errorText(error) };
      }
    }));
    for (const answer of answers) {
      report.deleted ??= answer.deleted;
      if (answer.scope) {
        report.matches.push({ machineKey: answer.machine.key, machineName: answer.machine.name, isThisMachine: false, scope: answer.scope });
      } else if (answer.error) {
        report.unreachable.push({ machine: answer.machine.name, error: answer.error });
      }
    }
    const only = report.matches.length === 1 ? report.matches[0]! : null;
    if (only?.machineKey) {
      const key = only.machineKey;
      writeCache((entries) => { entries[sessionId] = { machineKey: key, machineName: only.machineName, at: Date.now() }; });
    }
    if (!report.matches.length && report.offline.length) {
      report.restingCloud = await restingCloudComputers(client, others.filter((machine) => !machine.online));
    }
    return report;
  } finally {
    client.close();
  }
}

/**
 * Which of the offline machines are ADE Cloud computers at rest, from the
 * account's computer list (a read: it wakes nothing). Empty when that list
 * can't be read; the plain "offline" line then stands.
 */
async function restingCloudComputers(
  client: SocketJsonRpcClient,
  offline: ReadonlyArray<{ key: string; name: string }>,
): Promise<Array<{ machine: string; machineKey: string; instanceId: string; free: boolean }>> {
  const answer = await Promise.race([
    client.request("cloud.call", { action: "list", args: {} }).catch(() => null),
    new Promise<null>((resolve) => { setTimeout(() => resolve(null), 8_000).unref?.(); }),
  ]);
  const body = isRecord(answer) && isRecord(answer.result) ? answer.result : answer;
  const machines = isRecord(body) && Array.isArray(body.machines) ? body.machines.filter(isRecord) : [];
  const resting: Array<{ machine: string; machineKey: string; instanceId: string; free: boolean }> = [];
  for (const machine of offline) {
    const box = machines.find((entry) => asString(entry.machineKey) === machine.key);
    const instanceId = box ? asString(box.instanceId) : null;
    const state = box ? asString(box.state) : null;
    // Only a computer that sleeps: one that is starting (an update, a restart) answers soon by itself.
    if (instanceId && (state === "asleep" || state === "stopped")) resting.push({ machine: machine.name, machineKey: machine.key, instanceId, free: box?.hoursRate === 0 });
  }
  return resting;
}

/**
 * The asleep ADE Cloud computer that saved the report's chat, as a location a
 * `--machine` call can reach (that call wakes it). Read from the account's
 * copy: it wakes nothing. Null when none of them saved it or it can't be read.
 */
export async function restingCloudChatLocation(options: GlobalOptions, report: ChatLocateReport): Promise<(ChatLocation & { free: boolean }) | null> {
  const resting = (report.restingCloud ?? []).filter((entry): entry is { machine: string; machineKey: string; instanceId: string; free?: boolean } => Boolean(entry.machineKey));
  if (!resting.length) return null;
  let client: SocketJsonRpcClient;
  try {
    client = await connectMachineRuntimeDaemon(options, options.socketPath?.trim() || null, { allowSpawn: false });
  } catch {
    return null;
  }
  try {
    const answer = await Promise.race([
      client.request("cloud.call", { action: "saved_chat_machine", args: { chatId: report.sessionId, machineKeys: resting.map((entry) => entry.machineKey) } }).catch(() => null),
      new Promise<null>((resolve) => { setTimeout(() => resolve(null), LOCATE_TIMEOUT_MS).unref?.(); }),
    ]);
    const body = isRecord(answer) && "result" in answer ? answer.result : answer;
    const machineKey = isRecord(body) ? asString(body.machineKey) : null;
    const projectId = isRecord(body) ? asString(body.projectId) : null;
    const entry = machineKey ? resting.find((candidate) => candidate.machineKey === machineKey) : undefined;
    if (!entry) return null;
    return {
      machineKey: entry.machineKey,
      machineName: entry.machine,
      free: entry.free === true,
      isThisMachine: false,
      // A saved chat with no project id is a personal chat on that computer.
      scope: projectId
        ? { kind: "project", projectId, name: null, rootPath: isRecord(body) ? asString(body.projectRoot) : null }
        : { kind: "personal" },
    };
  } finally {
    client.close();
  }
}

function restingCloudSentence(
  resting: ReadonlyArray<{ machine: string; instanceId: string; free?: boolean }>,
  sessionId?: string | null,
  savedCloudChat?: { machine: string; instanceId?: string; free?: boolean } | null,
): string | null {
  if (savedCloudChat) {
    const readCmd = sessionId ? `\`daex cloud chats read ${sessionId} --text\`` : "`daex cloud chats read <id> --text`";
    const wakeNote = savedCloudChat.instanceId
      ? ` To send new work, wake it with \`daex cloud wake ${savedCloudChat.instanceId}\`${savedCloudChat.free ? "" : " (uses credits)"}.`
      : "";
    return `saved on asleep ${BRAND.CLOUD_NAME} computer ${savedCloudChat.machine}. `
      + `Read its saved transcript for free without waking it: ${readCmd}.${wakeNote}`;
  }
  if (!resting.length) return null;
  const readCmd = sessionId ? `\`daex cloud chats read ${sessionId} --text\`` : "`daex cloud chats read <id> --text`";
  const wakes = resting.map((entry) => `\`daex cloud wake ${entry.instanceId}\` (${entry.machine})`).join(", ");
  const cost = resting.every((entry) => entry.free) ? "" : resting.length === 1 ? " (a wake uses credits)" : " (a wake can use credits)";
  return `asleep on ${BRAND.CLOUD_NAME}, not asked: ${resting.map((entry) => entry.machine).join(", ")}. `
    + `To read a saved transcript without waking it (free), try ${readCmd}; `
    + `to run live commands there, wake its computer with ${wakes}${cost}, then run this again`;
}

/** What the lookup could not cover, for a "not found" message. */
export function describeUnasked(report: ChatLocateReport): string | null {
  const parts: string[] = [];
  if (report.note) parts.push(report.note);
  const resting = report.restingCloud ?? [];
  const plainOffline = report.offline.filter((name) => !resting.some((entry) => entry.machine === name));
  if (plainOffline.length) parts.push(`offline, not asked: ${plainOffline.join(", ")}`);
  const restingLine = restingCloudSentence(resting, report.sessionId, report.savedCloudChat);
  if (restingLine) parts.push(restingLine);
  if (report.unreachable.length) {
    parts.push(`no answer from: ${report.unreachable.map((entry) => `${entry.machine} (${entry.error})`).join(", ")}`);
  }
  return parts.length ? parts.join("; ") : null;
}

/**
 * Where `--personal` stands as a flag in `command` (never as the value of
 * `--text` and the like), and where flags end (`--` or the end).
 */
function personalFlagPositions(command: readonly string[]): { at: number[]; end: number } {
  const at: number[] = [];
  for (let index = 0; index < command.length; index += 1) {
    const token = command[index]!;
    if (token === "--") return { at, end: index };
    if (token === "--personal") at.push(index);
    else if (!token.includes("=") && (FREE_TEXT_VALUE_FLAGS.has(token) || VALUE_CARRIER_FLAGS.has(token))) index += 1;
  }
  return { at, end: command.length };
}

/** The parsed command, sent to where the chat is: its machine, its project, personal or not. */
export function routedToLocation(parsed: ParsedCli, location: ChatLocation): ParsedCli {
  const personal = location.scope.kind === "personal";
  const { at, end } = personalFlagPositions(parsed.command);
  const command = personal && !at.length
    ? [...parsed.command.slice(0, end), "--personal", ...parsed.command.slice(end)]
    : !personal && at.length ? parsed.command.filter((_, index) => !at.includes(index)) : parsed.command;
  return {
    command,
    options: {
      ...parsed.options,
      machine: location.machineKey,
      machineProject: location.scope.kind === "project" ? location.scope.projectId : null,
    },
  };
}

/**
 * A chat command for a scout's chat, as `daex scouts chat <scout> <verb> …`:
 * the scout's chat lives in no project, and the brain's router sends the call
 * to the scout's home, wherever that is (`bots.route`), so the command runs
 * on this machine with no `--machine`. The session id is dropped: the scout
 * names its own chat.
 */
export function routedToScout(parsed: ParsedCli, botId: string, sessionId: string): ParsedCli {
  const args = parsed.command.slice(1);
  const sub = firstPositional(args) ?? "";
  const rest: string[] = [];
  let droppedSub = false;
  let droppedId = false;
  for (let index = 0; index < args.length; index += 1) {
    const token = args[index]!;
    if (!droppedSub && token === sub) { droppedSub = true; continue; }
    if (!droppedId && (token === "--session" || token === "--session-id") && args[index + 1] === sessionId) {
      droppedId = true;
      index += 1;
      continue;
    }
    if (!droppedId && (token === sessionId || token === `--session=${sessionId}` || token === `--session-id=${sessionId}`)) {
      droppedId = true;
      continue;
    }
    rest.push(token);
  }
  return {
    command: ["scouts", "chat", botId, sub, ...rest.filter((token) => token !== "--personal")],
    options: { ...parsed.options, machine: null, machineProject: null },
  };
}

/** The `ade chat read` that reaches the chat where it is: its machine, and its project or personal scope. */
function readCommandFor(sessionId: string, location: ChatLocation): string {
  if (location.scope.kind === "bots") {
    return location.scope.botId ? `daex scouts chat ${location.scope.botId} read` : "daex scouts list";
  }
  const words = ["ade", "chat", "read", sessionId];
  if (!location.isThisMachine) words.push("--machine", JSON.stringify(location.machineName));
  if (location.scope.kind === "personal") words.push("--personal");
  else if (!location.isThisMachine) words.push("--project", location.scope.projectId);
  else if (location.scope.rootPath) words.push("--project-root", JSON.stringify(location.scope.rootPath));
  return words.join(" ");
}

/** `ade chat locate <session>`: where a chat lives on the account. */
export function chatLocateValue(report: ChatLocateReport): JsonObject {
  const only = report.matches.length === 1 ? report.matches[0]! : null;
  return {
    sessionId: report.sessionId,
    found: report.matches.length > 0,
    machine: only ? { key: only.machineKey, name: only.machineName, isThisMachine: only.isThisMachine } : null,
    project: only?.scope.kind === "project" ? { projectId: only.scope.projectId, name: only.scope.name } : null,
    deleted: report.matches.length ? null : report.deleted,
    personal: only?.scope.kind === "personal",
    scout: only?.scope.kind === "bots" ? { botId: only.scope.botId } : null,
    matches: report.matches.map((match) => ({
      machine: match.machineName,
      key: match.machineKey,
      scope: match.scope as unknown as JsonObject,
    })),
    offline: report.offline,
    restingCloud: report.restingCloud ?? [],
    unreachable: report.unreachable,
    note: report.note,
    read: only ? readCommandFor(report.sessionId, only) : null,
  };
}

/** What to tell someone who named a chat that was deleted. */
export function chatDeletedSentence(sessionId: string, deleted: { deletedAt?: unknown; reopenable?: unknown }): string {
  return `Chat ${sessionId} was deleted at ${String(deleted.deletedAt)}. `
    + (deleted.reopenable === false
      ? "Its conversation is gone, so it can't be reopened."
      : `Reopen it with \`daex chat deleted reopen ${sessionId}\`${deleted.reopenable === true ? "" : " (in its project)"}.`);
}

export function formatChatLocate(value: unknown): string {
  const record = isRecord(value) ? value : {};
  const matches = Array.isArray(record.matches) ? record.matches.filter(isRecord) : [];
  const resting = Array.isArray(record.restingCloud)
    ? record.restingCloud.filter(isRecord).flatMap((entry) => {
      const machine = asString(entry.machine);
      const instanceId = asString(entry.instanceId);
      return machine && instanceId ? [{ machine, instanceId, free: entry.free === true }] : [];
    })
    : [];
  const plainOffline = Array.isArray(record.offline)
    ? record.offline.filter((name) => !resting.some((entry) => entry.machine === name))
    : [];
  const unasked = [
    asString(record.note),
    plainOffline.length ? `offline, not asked: ${plainOffline.join(", ")}` : null,
    restingCloudSentence(resting, asString(record.sessionId)),
    Array.isArray(record.unreachable) && record.unreachable.length
      ? `no answer from: ${record.unreachable.filter(isRecord).map((entry) => entry.machine).join(", ")}`
      : null,
  ].filter(Boolean).join("\n");
  const deleted = isRecord(record.deleted) ? record.deleted : null;
  if (!matches.length && deleted) {
    return `${chatDeletedSentence(String(record.sessionId ?? ""), deleted)}\n`;
  }
  if (!matches.length) {
    return `Chat ${String(record.sessionId ?? "")} was not found on any machine that answered.${unasked ? `\n${unasked}` : ""}\n`;
  }
  const table = renderTable(
    ["machine", "project", "next"],
    matches.map((match) => {
      const scope = isRecord(match.scope) ? match.scope : {};
      const where = scope.kind === "personal"
        ? "(personal)"
        : scope.kind === "bots" ? `(${BRAND.BOT_NOUN}${scope.botId ? ` ${String(scope.botId)}` : ""})` : scope.name ?? scope.projectId ?? "";
      return [match.machine, where, record.read ?? ""];
    }),
    `${BRAND.NAME} chat location`,
    { fullColumns: ["next"] },
  );
  return `${table}\n${matches.length > 1 ? "\nThis id is on more than one machine; pass --machine <name>.\n" : ""}${unasked ? `${unasked}\n` : ""}`;
}

/** One place a chat lives, as a link tells places apart: its computer and its scope there. */
function linkPlaceKey(match: ChatLocation, machineKey: string | null): string {
  const where = machineKey ?? (match.isThisMachine ? "here" : match.machineName);
  if (match.scope.kind === "project") return `${where}|project:${match.scope.projectId}`;
  if (match.scope.kind === "bots") return `${where}|bots:${match.scope.botId ?? ""}`;
  return `${where}|personal`;
}

/**
 * Where a link to a chat the account found opens:
 * - one place in a project: that computer and project (and its account project);
 * - one place outside any project (a personal or scout chat): its computer
 *   alone, which the app routes to;
 * - copies in one account project on several computers: that account project,
 *   whose copy the app picks;
 * - else (not found, or really in two places) nothing, and the link opens
 *   wherever it is clicked.
 * The same place answered twice (this brain and a remembered copy) is one place.
 */
export function linkOwnershipForMatches(
  matches: readonly ChatLocation[],
  deps: {
    localMachineKey: () => string | null;
    accountProjectIdForCopy: (machineKey: string, projectId: string) => string | null;
    localLinkOwnership: (projectRoot: string) => DeeplinkOwnership | null;
  },
): DeeplinkOwnership | DeeplinkOwnershipHint | null {
  const machineKeyOf = (match: ChatLocation): string | null => (match.isThisMachine ? deps.localMachineKey() : match.machineKey);
  const places = new Map<string, ChatLocation>();
  for (const match of matches) {
    const key = linkPlaceKey(match, machineKeyOf(match));
    if (!places.has(key)) places.set(key, match);
  }
  const unique = [...places.values()];
  if (unique.length === 1) {
    const match = unique[0]!;
    if (match.scope.kind !== "project") {
      const accountMachineKey = machineKeyOf(match);
      return accountMachineKey ? { kind: "machine", accountMachineKey } : null;
    }
    if (match.isThisMachine) return match.scope.rootPath ? deps.localLinkOwnership(match.scope.rootPath) : null;
    if (!match.machineKey) return null;
    const accountProjectId = deps.accountProjectIdForCopy(match.machineKey, match.scope.projectId);
    return { accountMachineKey: match.machineKey, projectId: match.scope.projectId, ...(accountProjectId ? { accountProjectId } : {}) };
  }
  // Copies on several computers: one account project names them all.
  const accountProjects = new Set(unique.map((match) => {
    const machineKey = machineKeyOf(match);
    return match.scope.kind === "project" && machineKey ? deps.accountProjectIdForCopy(machineKey, match.scope.projectId) : null;
  }));
  const [only] = [...accountProjects];
  return accountProjects.size === 1 && only ? { kind: "account-project", accountProjectId: only } : null;
}
