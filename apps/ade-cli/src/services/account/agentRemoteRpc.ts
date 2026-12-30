/**
 * The pieces of the multi-project RPC server that serve the account's OTHER
 * machines' agents: which machine-level methods they may call, where a
 * child-creating request carries its parent, and how a `machines.call` names
 * its scope. Pure functions over request JSON; the handler keeps the state.
 * See docs/features/sync-and-multi-device/cross-machine-agents.md.
 */
import { EXPECTED_CHECKOUT_PARAM, EXPECTED_REPOSITORY_PARAM, REMOTE_CALLER_PARAM } from "../../../../desktop/src/shared/runtimeClientNames";
import type { SessionWorkGroup } from "../../../../desktop/src/shared/workGroups";
import type { MachineCallScope } from "./agentMachineBridge";
import { isRecord } from "./machineBridge";


export function omitRemoteCaller(
  params: Record<string, unknown>,
): Record<string, unknown> {
  if (!(REMOTE_CALLER_PARAM in params) && !(EXPECTED_REPOSITORY_PARAM in params) && !(EXPECTED_CHECKOUT_PARAM in params)) return params;
  const { [REMOTE_CALLER_PARAM]: _claim, [EXPECTED_REPOSITORY_PARAM]: _expected, [EXPECTED_CHECKOUT_PARAM]: _checkout, ...rest } = params;
  return rest;
}

export function readMachineCallScope(value: unknown): MachineCallScope | null {
  if (!isRecord(value)) return null;
  const kind = value.kind;
  if (kind === "personal" || kind === "machine") return { kind };
  if (kind === "repo" && typeof value.originUrl === "string" && value.originUrl.trim()) {
    // `orAnyProject`: a machine-wide read that any project there can answer.
    if (value.orAnyProject === true) return { kind: "anyProject", originUrl: value.originUrl.trim() };
    return { kind, originUrl: value.originUrl.trim() };
  }
  if (kind === "project" && typeof value.selector === "string" && value.selector.trim()) {
    return { kind, selector: value.selector.trim() };
  }
  if (kind === "anyProject") {
    const originUrl = typeof value.originUrl === "string" && value.originUrl.trim() ? value.originUrl.trim() : null;
    return { kind, originUrl };
  }
  return null;
}

/** Machine-level methods an `AGENT_REMOTE_CLIENT_NAME` connection may call. */
export const AGENT_REMOTE_MACHINE_METHODS: ReadonlySet<string> = new Set([
  "ade/initialize",
  "ade/initialized",
  "ping",
  "runtime/info",
  // Which brain answers and since when (`daex cloud health`, `doctor --machine`): no paths, no project.
  "machine.bootIdentity",
  // Compact, privacy-safe live resource headroom (CPU, memory stress, disk, battery, build tool counts).
  "machine.health",
  "projects.list",
  "chats.locate",
  "personalChats.call",
  // DAEX Scouts: an ask to a scout hosted here, and its reads. The scouts
  // host refuses everything else from another machine (`botsCallRefusal`).
  "bots.call",
  "machines.deliverWake",
  "machines.cloneForAgent",
  // Day x provider x model aggregates only, for the account-wide usage merge
  // (the calling brain's own fan-out rides its agents' paired connection).
  "usage.getUsageRollup",
  // Live quota windows and accounts only, for the cross-machine limits view.
  "usage.getLiveQuota",
  // Spends one of this machine's own banked resets, for a login the calling
  // machine shows but cannot read itself.
  "usage.consumeResetCredit",
]);

/**
 * Where a request that starts a child chat carries the child's parent:
 * `chat.createSession` / `chat.launchHeadless` args, `chat.startLaunch` under
 * `chat.create`, and the `start_cli_session` tool's own arguments. Null for
 * every other request.
 */
export function childParentSlot(
  method: string,
  params: Record<string, unknown>,
): { read: () => string | null; write: (value: string) => Record<string, unknown> } | null {
  if (method !== "ade/actions/call" || !isRecord(params.arguments)) return null;
  const toolArgs = params.arguments;
  const readFrom = (record: Record<string, unknown> | null): string | null =>
    record && typeof record.orchestrationParentSessionId === "string"
      ? record.orchestrationParentSessionId.trim() || null
      : null;
  if (params.name === "start_cli_session") {
    return {
      read: () => readFrom(toolArgs),
      write: (value) => ({ ...params, arguments: { ...toolArgs, orchestrationParentSessionId: value } }),
    };
  }
  if (params.name !== "run_ade_action" || toolArgs.domain !== "chat" || !isRecord(toolArgs.args)) return null;
  const args = toolArgs.args;
  if (toolArgs.action === "createSession" || toolArgs.action === "launchHeadless") {
    return {
      read: () => readFrom(args),
      write: (value) => ({
        ...params,
        arguments: { ...toolArgs, args: { ...args, orchestrationParentSessionId: value } },
      }),
    };
  }
  if (toolArgs.action === "startLaunch" && isRecord(args.chat) && isRecord(args.chat.create)) {
    const chat = args.chat;
    const create = args.chat.create;
    return {
      read: () => readFrom(create),
      write: (value) => ({
        ...params,
        arguments: {
          ...toolArgs,
          args: { ...args, chat: { ...chat, create: { ...create, orchestrationParentSessionId: value } } },
        },
      }),
    };
  }
  return null;
}

/**
 * Where a remote child-creating request carries its inherited Workstream Group
 * (`chat.createSession`, `chat.launchHeadless`, or `chat.startLaunch` under
 * `chat.create`). Mirrors `childParentSlot` so cross-machine children land in
 * the exact same Workstream Group id as their parent. `asked`: the caller sent
 * its own choice (a group, or `null` for ungrouped), which nothing may replace.
 */
export function childWorkGroupSlot(
  method: string,
  params: Record<string, unknown>,
): { asked: boolean; write: (group: SessionWorkGroup) => Record<string, unknown> } | null {
  if (method !== "ade/actions/call" || !isRecord(params.arguments)) return null;
  const toolArgs = params.arguments;
  if (params.name !== "run_ade_action" || toolArgs.domain !== "chat" || !isRecord(toolArgs.args)) return null;
  const args = toolArgs.args;
  if (toolArgs.action === "createSession" || toolArgs.action === "launchHeadless") {
    return {
      asked: args.workGroup !== undefined,
      write: (group) => ({
        ...params,
        arguments: { ...toolArgs, args: { ...args, workGroup: group } },
      }),
    };
  }
  if (toolArgs.action === "startLaunch" && isRecord(args.chat) && isRecord(args.chat.create)) {
    const chat = args.chat;
    const create = args.chat.create;
    return {
      asked: create.workGroup !== undefined,
      write: (group) => ({
        ...params,
        arguments: {
          ...toolArgs,
          args: { ...args, chat: { ...chat, create: { ...create, workGroup: group } } },
        },
      }),
    };
  }
  return null;
}

/**
 * A forwarded call's own result: `ade/actions/call` answers
 * `{ structuredContent: { result } }` for an action and `{ structuredContent }`
 * for a tool, and older shapes put it at the top.
 */
export function remoteActionResult(answer: unknown): Record<string, unknown> | null {
  const structured = isRecord(answer) && isRecord(answer.structuredContent) ? answer.structuredContent : null;
  for (const candidate of [structured?.result, isRecord(answer) ? answer.result : null, structured, answer]) {
    if (isRecord(candidate) && !("structuredContent" in candidate)) return candidate;
  }
  return null;
}

/** The new chat's id in a create answer, wherever the action put it. */
export function createdChatSessionId(value: unknown): string | null {
  // `ade/actions/call` answers `{ structuredContent: { domain, action, result } }`;
  // older shapes put the envelope or the session at the top.
  const structured = isRecord(value) && isRecord(value.structuredContent) ? value.structuredContent : null;
  const candidates = [
    structured && isRecord(structured.result) ? structured.result : null,
    isRecord(value) && isRecord(value.result) ? value.result : null,
    structured,
    value,
  ];
  for (const candidate of candidates) {
    if (!isRecord(candidate)) continue;
    for (const key of ["sessionId", "chatSessionId", "id"]) {
      const id = candidate[key];
      if (typeof id === "string" && id.trim()) return id.trim();
    }
  }
  return null;
}

/** Metadata describing a remote child chat started by `machines.call`. */
export type RemoteChildSpawnSummary = {
  label: string;
  spawnKind: "subagent" | "peer";
  provider: string;
  model: string | null;
  reasoningEffort: string | null;
  laneId: string | null;
  readOnly: boolean;
};

/**
 * Extracts display metadata for a remote child started via `machines.call`,
 * preferring fields returned by the remote host and falling back to the
 * creation request arguments.
 */
export function extractRemoteChildSpawnSummary(
  method: string,
  params: Record<string, unknown>,
  answer: unknown,
): RemoteChildSpawnSummary {
  let reqArgs: Record<string, unknown> | null = null;
  if (method === "ade/actions/call" && isRecord(params.arguments)) {
    const toolArgs = params.arguments;
    if (params.name === "start_cli_session") {
      reqArgs = toolArgs;
    } else if (params.name === "run_ade_action" && toolArgs.domain === "chat" && isRecord(toolArgs.args)) {
      const args = toolArgs.args;
      if (toolArgs.action === "createSession" || toolArgs.action === "launchHeadless") {
        reqArgs = args;
      } else if (toolArgs.action === "startLaunch" && isRecord(args.chat) && isRecord(args.chat.create)) {
        reqArgs = args.chat.create;
      }
    }
  }
  const result = remoteActionResult(answer);
  const nestedSession = result && isRecord(result.session) ? result.session : null;
  const pickString = (...keys: string[]): string | null => {
    for (const source of [result, nestedSession, reqArgs]) {
      if (!source) continue;
      for (const key of keys) {
        const value = source[key];
        if (typeof value === "string" && value.trim()) return value.trim();
      }
    }
    return null;
  };
  const rawSpawnKind = pickString("spawnKind");
  const spawnKind: "subagent" | "peer" = rawSpawnKind === "peer" ? "peer" : "subagent";
  const provider = pickString("provider", "toolType") ?? "unknown";
  const label = pickString("title", "label", "name") ?? "";
  const model = pickString("model", "modelId");
  const reasoningEffort = pickString("reasoningEffort");
  const laneId = pickString("laneId");
  const readOnly = (result?.readOnly === true) || (nestedSession?.readOnly === true) || (reqArgs?.readOnly === true);
  return { label, spawnKind, provider, model, reasoningEffort, laneId, readOnly };
}

/** Per-connection cap on foreign callers with their own project handler. */
export const MAX_FOREIGN_CALLER_HANDLERS = 64;
