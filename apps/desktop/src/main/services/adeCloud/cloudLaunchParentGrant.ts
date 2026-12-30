import type { ChatLaunchArgs, ChatLaunchSnapshot } from "../../../shared/types";
import { withAgentMadeLead, type LeadChildReportMode } from "../../../shared/lead";
import { isPermissionLevel, type PermissionLevel } from "../../../shared/permissionLadder";
import { parseForeignCallerSessionId } from "../../../shared/runtimeClientNames";
import { readLeadChildReportMode } from "../chat/externalChats";

/**
 * A chat that starts another one on DAEX Cloud stays its parent. The computer
 * does not exist yet, so what a machine call hands over when it starts a child
 * (`machines.call`: who the parent is, and the token its reports must carry)
 * goes inside the launch's own app args. The account server keeps those as
 * they are, and a computer on an older build reads past the field: its chat
 * then starts without reporting back.
 */
export type CloudLaunchParentGrant = {
  /** The parent as the new computer names it: `remote:<this machine's device id>:<chat id>`. */
  parentSessionId: string;
  /** This machine's account key: where the reports go. */
  machineKey: string;
  machineName: string;
  /** The most the child may do; null floors it at `ask`. */
  permissionLevel: PermissionLevel | null;
  wakeToken: string;
  spawnKind: "subagent" | "peer";
  /** How the parent, a DAEX Lead, wants this child's reports: the computer can't read its settings. */
  childReportMode?: LeadChildReportMode;
};

const FIELD = "parentGrant";
const TOKEN = /^[A-Za-z0-9_-]{16,128}$/;

/** What the parent's machine did to link a launch to the chat that started it. */
export type CloudLaunchParentLink = {
  grant: CloudLaunchParentGrant;
  /** The launch is on its way: the parent shows its new child. */
  started(launch: ChatLaunchSnapshot): void;
  /** The launch failed before starting: drop any uncommitted pending link immediately. */
  discard?(): void;
  /** Synchronous check for whether the parent chat was deleted while pre-start checks (e.g. gitPreflight) ran. */
  isOrphaned?(): boolean;
};

/** Returned when a subagent's parent chat is already deleted/gone before launch start, so the host aborts instead of provisioning an orphan computer. */
export type CloudLaunchParentOrphaned = {
  readonly orphaned: true;
};

export type CloudLaunchParentLinkResult = CloudLaunchParentLink | CloudLaunchParentOrphaned | null;

export function isCloudLaunchParentOrphaned(result: CloudLaunchParentLinkResult): result is CloudLaunchParentOrphaned {
  return Boolean(result && "orphaned" in result && result.orphaned === true);
}

/** This brain's record of which chat started which launch. Set by `ade serve` beside the transport. */
export type CloudLaneLaunchParents = {
  link(input: {
    launchId: string;
    parentChatSessionId: string;
    permissionLevel: string | null;
    args: ChatLaunchArgs;
    /** Timestamp captured before pre-start async awaits so a graduating Lead rebinds cleanly instead of orphaning. */
    requestedAt?: number;
  }): Promise<CloudLaunchParentLinkResult>;
  /** Learns the computer the child runs on, and tells the parent when a launch ends before its chat could. */
  launchChanged(launch: ChatLaunchSnapshot, stoppedByParent: boolean): void;
};

/** The launch with its lineage as `link` settled it. Without one the chat starts with no parent: a chat there can't name one here. */
export function withCloudParentGrant(args: ChatLaunchArgs, link: CloudLaunchParentLink | null): ChatLaunchArgs {
  // Never the caller's own word for a grant.
  const { [FIELD]: _claimed, ...launch } = args as ChatLaunchArgs & { [FIELD]?: unknown };
  if (launch.kind === "cli" && launch.cli) {
    const { orchestrationParentSessionId: _parent, spawnKind: _kind, childReportMode: _mode, noParent: _noParent, ...cli } = launch.cli;
    return { ...launch, cli, ...(link ? { [FIELD]: link.grant } : {}) };
  }
  if (!launch.chat) return launch;
  const { orchestrationParentSessionId: _parent, spawnKind: _kind, ...restCreate } = launch.chat.create;
  // A chat spawned under a parent grant is agent-started: a Lead it asks for is an agent's.
  const create = link ? withAgentMadeLead(restCreate) : restCreate;
  return {
    ...launch,
    chat: { ...launch.chat, create },
    ...(link ? { [FIELD]: link.grant } : {}),
  };
}

/** The grant a new computer finds in its launch, or null: none, or not one it can use. */
export function readCloudParentGrant(appArgs: unknown): CloudLaunchParentGrant | null {
  const raw = appArgs && typeof appArgs === "object" ? (appArgs as Record<string, unknown>)[FIELD] : null;
  if (!raw || typeof raw !== "object") return null;
  const grant = raw as Record<string, unknown>;
  const text = (key: string): string => (typeof grant[key] === "string" ? (grant[key] as string).trim() : "");
  const parentSessionId = text("parentSessionId");
  const machineKey = text("machineKey");
  const wakeToken = text("wakeToken");
  if (!parseForeignCallerSessionId(parentSessionId)?.chatSessionId || !machineKey || !TOKEN.test(wakeToken)) return null;
  return {
    parentSessionId,
    machineKey,
    machineName: text("machineName") || machineKey,
    permissionLevel: isPermissionLevel(grant.permissionLevel) ? grant.permissionLevel : null,
    wakeToken,
    spawnKind: grant.spawnKind === "peer" ? "peer" : "subagent",
    ...cloudGrantReportMode(grant),
  };
}

/** The report mode a grant carries, to spread into the child's create args; nothing when the parent is no Lead. */
export function cloudGrantReportMode(grant: { childReportMode?: unknown }): Pick<CloudLaunchParentGrant, "childReportMode"> {
  const childReportMode = readLeadChildReportMode(grant.childReportMode);
  return childReportMode ? { childReportMode } : {};
}
