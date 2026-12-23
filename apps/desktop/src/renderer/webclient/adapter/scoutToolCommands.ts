/**
 * A scout's tools on the web client: the lane commands, sent to the scout.
 *
 * An adapter bound to a home's bots scope (`BOTS_SCOPE_PROJECT_ID`) has no
 * project whose `macDesktop.*` and `workTools.*` it could call. The home takes
 * them through one runtime command instead, `bots.toolCall { botId, action,
 * args }`, and runs the lane's own handlers on the scout's screen, tabs and
 * take-overs (`BOT_TOOL_ACTIONS`). This stands in for the command caller there,
 * so a namespace is written once and never asks whose tool it is.
 *
 * The pane names a scout by passing its id as the `laneId`. A call that names
 * only a tab or a chat goes to the scout that tab or chat was last seen with,
 * and one about the computer itself (a screen's one-time setup) to any scout
 * who lives there.
 */
import { BOTS_SCOPE_PROJECT_ID, isBotToolAction } from "../../../shared/botScreen";
import { isBotId } from "../../../shared/types/bots";
import { UnsupportedRemoteCommandError, type CommandCaller } from "./infra/commandCaller";
import type { AdapterInfra } from "./types";

export const BOT_TOOL_CALL = "bots.toolCall";

export type ToolCommands = Pick<CommandCaller, "call" | "hasAction">;

export function inBotsScope(infra: Pick<AdapterInfra, "state">): boolean {
  return infra.state.getProjectId() === BOTS_SCOPE_PROJECT_ID;
}

const text = (value: unknown): string | null => (typeof value === "string" && value.trim() ? value.trim() : null);

export function scoutAwareToolCommands(infra: Pick<AdapterInfra, "commands" | "state">): ToolCommands {
  const { commands } = infra;
  /** The scout each tab and chat belongs to, from the calls that named both. */
  const scoutOf = new Map<string, string>();
  let lastScout: string | null = null;

  const scoutFor = (args: Record<string, unknown>): string | null => {
    const named = text(args.laneId);
    if (named && isBotId(named)) {
      const chat = text(args.chatSessionId);
      if (chat) scoutOf.set(chat, named);
      lastScout = named;
      return named;
    }
    const tabId = text(args.tabId);
    const chat = text(args.chatSessionId);
    if (tabId) return scoutOf.get(tabId) ?? null;
    return chat ? scoutOf.get(chat) ?? null : lastScout;
  };

  const rememberTabs = (botId: string, answer: unknown): void => {
    const tabs = (answer as { browser?: { tabs?: Array<{ id?: unknown }> } | null } | null)?.browser?.tabs;
    if (!Array.isArray(tabs)) return;
    for (const tab of tabs) {
      const id = text(tab?.id);
      if (id) scoutOf.set(id, botId);
    }
  };

  const call = (async (action: string, args: Record<string, unknown> | undefined, options: Parameters<CommandCaller["call"]>[2]) => {
    if (!inBotsScope(infra) || !isBotToolAction(action)) return await commands.call(action, args, options as never);
    const botId = scoutFor(args ?? {});
    if (!botId) {
      if (!("fallback" in options) || options.authoritative) throw new UnsupportedRemoteCommandError(action);
      return typeof options.fallback === "function" ? await options.fallback() : options.fallback;
    }
    const answer = await commands.call(BOT_TOOL_CALL, { botId, action, args: args ?? {} }, options as never);
    if (action === "workTools.getLaneState") rememberTabs(botId, answer);
    return answer;
  }) as CommandCaller["call"];

  return {
    call,
    hasAction: (action) => (inBotsScope(infra) && isBotToolAction(action)
      ? commands.hasAction(BOT_TOOL_CALL)
      : commands.hasAction(action)),
  };
}
