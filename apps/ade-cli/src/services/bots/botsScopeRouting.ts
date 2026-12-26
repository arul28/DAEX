/**
 * DAEX Scouts: how a scout's own `daex` commands find the bots scope.
 *
 * A scout's chat runs with the bots scope's state folder as its project root
 * (`ADE_PROJECT_ROOT`), and the CLI's first step is `projects.add(<root>)`.
 * That folder is no project: the brain answers `BOTS_SCOPE_PROJECT_ID` for it
 * and registers nothing, and calls with that id go to the bots scope's runtime
 * (`multiProjectRpcServer.ts`, `routeBotsScopeCall`). Pure helpers, kept apart
 * so the routing reads the same everywhere.
 */
import fs from "node:fs";
import path from "node:path";
import { BRAND } from "../../../../desktop/src/shared/brand";
import { samePathOnPlatform } from "../../../../desktop/src/shared/pathContainment";
import { MAC_DESKTOP_LANE_FREE_ACTIONS } from "../../../../desktop/src/shared/types/macDesktop";
import { WORK_TOOL_SHOW_REQUEST_EVENT } from "../../../../desktop/src/shared/types/workToolShow";

// The bots scope's id lives with the screen pin that addresses it (`shared/botScreen.ts`).
export { BOTS_SCOPE_PROJECT_ID } from "../../../../desktop/src/shared/botScreen";

function realOrResolved(candidate: string): string {
  const resolved = path.resolve(candidate);
  try {
    return fs.realpathSync.native(resolved);
  } catch {
    return resolved;
  }
}

/**
 * True when `rootPath` is the bots scope's state folder: compared after
 * resolving it (a trailing slash, `..`) and following links on both sides, so
 * `~/.daex/bots/state` and `~/.ade/bots/state` linked to it are the same
 * folder, and a different folder never matches.
 */
export function isBotsScopeRoot(rootPath: string, stateRoot: string): boolean {
  const asked = rootPath.trim();
  const own = stateRoot.trim();
  if (!asked || !own) return false;
  if (samePathOnPlatform(path.resolve(asked), path.resolve(own))) return true;
  return samePathOnPlatform(realOrResolved(asked), realOrResolved(own));
}

/** `run_ade_action` domains that act on a project's lanes, Git, pull requests or tests. */
const PROJECT_ONLY_DOMAINS = new Set(["lane", "lane_share", "git", "diff", "conflicts", "pr", "tests", "remote_work"]);

/** Dedicated tools that do the same. */
const PROJECT_ONLY_TOOLS = new Set([
  "create_lane",
  "merge_lane",
  "import_lane",
  "rebase_lane",
  "get_lane_status",
  "list_lanes",
  "get_lane_conflict_state",
  "rebase_continue",
  "rebase_abort",
  "run_tests",
  "commit_changes",
  "create_pr_from_lane",
  "get_pr_health",
  "prs_list_open",
  "link_computer_use_artifacts_to_pr",
]);

function isProjectOnlyTool(name: string): boolean {
  return PROJECT_ONLY_TOOLS.has(name) || name.startsWith("git_") || name.startsWith("pr_");
}

/**
 * The refusal for a command that needs a project, made in the bots scope; null
 * for everything else. A scout has no repository of its own: it starts a lane
 * in a project (its createLane tool), and that lane's chat does the Git and PR
 * work.
 */
export function botsScopeProjectCommandRefusal(method: string, params: Record<string, unknown>): string | null {
  if (method !== "ade/actions/call") return null;
  const name = typeof params.name === "string" ? params.name : "";
  const envelope = params.arguments && typeof params.arguments === "object" && !Array.isArray(params.arguments)
    ? params.arguments as Record<string, unknown>
    : null;
  const domain = name === "run_ade_action" && typeof envelope?.domain === "string" ? envelope.domain : null;
  const what = domain ? `${domain}.${typeof envelope?.action === "string" ? envelope.action : "?"}` : name;
  if (domain ? !PROJECT_ONLY_DOMAINS.has(domain) : !isProjectOnlyTool(name)) return null;
  return `${what} needs a project, and a ${BRAND.BOT_NOUN} has no repository of its own. `
    + `Start a lane in the project instead (your createLane tool); that lane's chat does the lane, Git, PR and test work.`;
}

/**
 * Whose screen and browser tabs a chat acts on: its lane's on a project
 * runtime; in the bots scope its scout's (`seatOwnerOfChat`), never the one
 * lane every scout's chat shares there.
 */
export function chatSeatOwnerId(
  runtime: {
    seatOwnerOfChat?: ((chatSessionId: string) => string | null) | null;
    sessionService: { get(sessionId: string): { laneId?: string | null } | null | undefined };
  },
  chatSessionId: string,
): string | null {
  if (runtime.seatOwnerOfChat) return runtime.seatOwnerOfChat(chatSessionId);
  return runtime.sessionService.get(chatSessionId)?.laneId?.trim() || null;
}

/**
 * What the person's own client (no chat, the trusted role; this computer's
 * DAEX or another of their computers over its paired link) may do in the bots
 * scope: use a scout's tools as it uses a project chat's. That is the scout's
 * screen (`mac_desktop`: watch, start, take over, drive, stop) and its browser
 * tabs and take-overs (these `work_tools` actions), answer its request to
 * be shown one (`acknowledgeShow`), and finish a card in its chat
 * (`PERSON_CARD_ACTIONS`). What each action may do is the scope
 * handler's to check, as for a lane's screen; here only the owner is. Its
 * chats, files and settings go through `bots.call`.
 */
/** Of `work_tools`, the ones that name a tab or a show request, not a scout. */
const PERSON_TAB_TOOL_ACTIONS = new Set(["readBrowserTabFrame", "sendBrowserTabInput", "acknowledgeShow"]);
/** Of `work_tools`, live video and its control: of a tab, as those are. A lane's app is no scout's. */
const PERSON_TAB_VIDEO_ACTIONS = new Set(["surfaceStreamTicket", "surfaceControlGrant"]);
/** Of `work_tools`, the ones that name a chat: it must be one of this scope's. */
const PERSON_CHAT_TOOL_ACTIONS = new Set(["takeOver", "handBack", "listHolds"]);
/** The `mac_desktop` actions about the computer, which need no scout named. */
const PERSON_SCREEN_OWNER_FREE = new Set<string>([
  ...MAC_DESKTOP_LANE_FREE_ACTIONS,
  "recheckPermissions",
  "requestPermission",
  "setupWindows",
]);

/**
 * What the person's own cards in a scout's chat run on its home, as the same
 * card in a project chat does: a sign-in (Linear, GitHub) and the list of
 * saved values it offers.
 */
const PERSON_CARD_ACTIONS = new Set([
  "linear_oauth.startSession",
  "linear_oauth.getSession",
  "linear_oauth.cancelSession",
  "github.startAppUserDeviceAuth",
  "github.pollAppUserDeviceAuth",
  "passwords.list",
]);
/** The card answers that name their chat, by the argument that names it: it must be one of this scope's. */
const PERSON_CARD_ANSWERS: ReadonlyMap<string, string> = new Map([
  ["passwords.answerLoginWithSaved", "sessionId"],
  ["project_secret.answerWithSaved", "sessionId"],
  ["cloud.tier_request_answer", "chatSessionId"],
]);

/** The runtime events of a scout's tools that the person's client may hear. */
export const PERSON_TOOL_EVENT_TYPES: ReadonlySet<unknown> = new Set(["mac_desktop_event", "tool_hold_changed", WORK_TOOL_SHOW_REQUEST_EVENT]);

/**
 * Why the person's client may not run this `run_ade_action` in the bots
 * scope, or null when it may. The screen a call names must be a scout's who
 * lives here, and the chat one of this scope's.
 */
export function botsScopePersonToolRefusal(
  envelope: Record<string, unknown> | null,
  here: { hostsScout(botId: string): boolean; hasChat(sessionId: string): boolean },
): string | null {
  const domain = typeof envelope?.domain === "string" ? envelope.domain : "";
  const action = typeof envelope?.action === "string" ? envelope.action : "";
  const args = envelope?.args && typeof envelope.args === "object" && !Array.isArray(envelope.args)
    ? envelope.args as Record<string, unknown>
    : {};
  const named = (key: string): string => (typeof args[key] === "string" ? (args[key] as string).trim() : "");
  if (domain === "mac_desktop" || (domain === "work_tools" && action === "getLaneState")) {
    const owner = named("laneId");
    if (!owner) return domain === "mac_desktop" && PERSON_SCREEN_OWNER_FREE.has(action) ? null : `${domain}.${action} needs the ${BRAND.BOT_NOUN}'s id as its laneId.`;
    return here.hostsScout(owner) ? null : `No ${BRAND.BOT_NOUN} with that id lives on this computer.`;
  }
  if (domain === "work_tools" && PERSON_TAB_TOOL_ACTIONS.has(action)) return null;
  if (domain === "work_tools" && PERSON_TAB_VIDEO_ACTIONS.has(action) && named("surface") === "browser") return null;
  if (domain === "work_tools" && PERSON_CHAT_TOOL_ACTIONS.has(action)) {
    return here.hasChat(named("chatSessionId")) ? null : `No ${BRAND.BOT_NOUN} on this computer has that chat.`;
  }
  if (PERSON_CARD_ACTIONS.has(`${domain}.${action}`)) return null;
  const cardChat = PERSON_CARD_ANSWERS.get(`${domain}.${action}`);
  if (cardChat) return here.hasChat(named(cardChat)) ? null : `No ${BRAND.BOT_NOUN} on this computer has that chat.`;
  return `In the ${BRAND.BOTS_NAME} scope you can use a ${BRAND.BOT_NOUN}'s screen and browser; `
    + `${domain || "that"}${action ? `.${action}` : ""} is the ${BRAND.BOT_NOUN}'s own to do.`;
}

/**
 * A scout as the owner of its own screen (`daex screen`), for the bots scope's
 * seat service. A scout's id (`bot_…`, `cto_…`) stands where a lane id stands
 * for a project's screens: one display, one browser profile and one stream per
 * scout, so two scouts on one computer never see or drive each other's.
 */
export type BotSeatOwners = {
  /** The scout a chat acts for: its own chat, its child chats; null for any other chat. */
  ownerOfChat(chatSessionId: string): string | null;
  /** The scout whose own chat this is (not a child's): its turn's end may stop the screen. */
  scoutOfMainChat(chatSessionId: string): string | null;
  /** The scout's working folder (where a screenshot's relative `--out` lands). */
  workspace(botId: string): string | null;
  /** The scout's name, for its display's name and its recordings' captions. */
  name(botId: string): string | null;
};
