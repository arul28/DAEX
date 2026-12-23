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
 * The pane names a scout by passing its id as the `laneId`; a call that names
 * only a chat is that scout's own chat. One about the computer itself (a
 * screen's one-time setup, "someone watches") goes to any scout who lives there.
 */
import { BOTS_SCOPE_PROJECT_ID, isBotToolAction } from "../../../shared/botScreen";
import { isBotId } from "../../../shared/types/bots";
import { scoutOfChat } from "../../state/botsStore";
import { UnsupportedRemoteCommandError, type CommandCaller } from "./infra/commandCaller";
import type { AdapterInfra } from "./types";

const BOT_TOOL_CALL = "bots.toolCall";

type ToolCommands = Pick<CommandCaller, "call" | "hasAction">;

export function inBotsScope(infra: Pick<AdapterInfra, "state">): boolean {
  return infra.state.getProjectId() === BOTS_SCOPE_PROJECT_ID;
}

const text = (value: unknown): string | null => (typeof value === "string" && value.trim() ? value.trim() : null);

export function scoutAwareToolCommands(infra: Pick<AdapterInfra, "commands" | "state">): ToolCommands {
  const { commands } = infra;
  let lastScout: string | null = null;

  const scoutFor = (args: Record<string, unknown>): string | null => {
    const lane = text(args.laneId);
    const chat = text(args.chatSessionId);
    const scout = lane && isBotId(lane) ? lane : chat ? scoutOfChat(chat) : null;
    if (scout) lastScout = scout;
    return scout ?? (lane || chat || text(args.tabId) ? null : lastScout);
  };

  const call = (async (action: string, args: Record<string, unknown> | undefined, options: Parameters<CommandCaller["call"]>[2]) => {
    if (!inBotsScope(infra) || !isBotToolAction(action)) return await commands.call(action, args, options as never);
    const botId = scoutFor(args ?? {});
    if (!botId) {
      if (!("fallback" in options) || options.authoritative) throw new UnsupportedRemoteCommandError(action);
      return typeof options.fallback === "function" ? await options.fallback() : options.fallback;
    }
    return await commands.call(BOT_TOOL_CALL, { botId, action, args: args ?? {} }, options as never);
  }) as CommandCaller["call"];

  return {
    call,
    hasAction: (action) => (inBotsScope(infra) && isBotToolAction(action)
      ? commands.hasAction(BOT_TOOL_CALL)
      : commands.hasAction(action)),
  };
}
