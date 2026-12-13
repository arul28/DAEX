import type { LaneShareCliTyping, LaneShareCreatedBy, LaneShareRights, LaneShareRiskLevel } from "../laneShareRights";
import type {
  LaneShareGiverRequestView,
  LaneShareLaneSettings,
  LaneShareLinkKind,
  LaneShareLinkView,
  LaneShareLinkVisitResponse,
  LaneShareRequestView,
  LaneShareWakeResponse,
} from "../../../../account-directory/src/laneShares/linksContract";

export type {
  LaneShareGiverRequestView,
  LaneShareLaneSettings,
  LaneShareLinkKind,
  LaneShareLinkView,
  LaneShareLinkVisitResponse,
  LaneShareRequestView,
  LaneShareWakeResponse,
};

/**
 * The owner's lane sharing contract between the renderer and the machine that
 * holds the lane (`lane_share` action domain). A person in the ADE app may
 * call every action; an agent or the `ade` CLI only `list`, `create` (a Watch
 * share) and `revoke` (see "Shares made by an agent" in
 * docs/features/lanes/lane-sharing.md). The host service is
 * `apps/ade-cli/src/services/sync/laneShareHostService.ts`; these are the
 * shapes it answers with, so the renderer and the host read one definition.
 */

export type LaneShareAction =
  | "list"
  | "create"
  | "updateRights"
  | "revoke"
  | "resendInvite"
  | "listReceived"
  | "leave"
  | "links"
  | "createLink"
  | "revokeLink"
  | "listRequests"
  | "approveRequest"
  | "denyRequest"
  | "laneSettings"
  | "setLaneSettings";

/** Usage counters of one share, on the host's clock. */
export type LaneShareUsageView = {
  total: number;
  today: number;
  messagesLeftToday: number | null;
  messagesLeftTotal: number | null;
  dailyResetAt: number | null;
};

/** `missing`: the lane is gone (the share ends). `archived`: the share is paused. `unknown`: not a lane of this project. */
export type LaneShareLaneState = "active" | "archived" | "missing" | "unknown";

/** One share as the owner's list shows it. */
export type LaneShareGivenEntry = {
  grantId: string;
  laneId: string;
  receiverEmail: string | null;
  /** Display name captured by the directory when the guest accepts (or null while pending). */
  receiverLabel?: string | null;
  /** `pending`, `active`, `revoked`, `left`, `expired`, `ended` (directory states). */
  state: string;
  endsAt: number | null;
  createdAt: number | null;
  acceptedAt: number | null;
  /** When a pending invite stops working. */
  inviteExpiresAt: number | null;
  /** The invite link (an address only). */
  link: string | null;
  repoKey: string | null;
  projectLabel: string | null;
  laneLabel: string | null;
  /** The directory's display label of the rights. */
  preset: string | null;
  /** The directory's risk label. */
  directoryRisk: LaneShareRiskLevel | null;
  machineKey: string | null;
  /**
   * True when the share belongs to the machine and project that answered:
   * its rights, usage and connections below are real, and it can be edited
   * there. False rows come only from an account-wide list.
   */
  local: boolean;
  /**
   * Null for a share this runtime holds no rights for (made on another
   * machine, the store was lost, or a revoke that did not reach the
   * directory). Such a guest gets nothing; see `needsRights`.
   */
  rights: LaneShareRights | null;
  /** A live grant of this runtime with no rights here: the guest is refused until rights are set. */
  needsRights: boolean;
  risk: { level: LaneShareRiskLevel; reasons: string[] } | null;
  usage: LaneShareUsageView | null;
  connectedDevices: number;
  /** The shared lane on this runtime. Null for a row of another machine or project. */
  laneState: LaneShareLaneState | null;
  /**
   * Who made the share on the machine that holds it: a person in the ADE
   * app, or an agent (always a Watch share when made). Null for a row this
   * runtime holds no rights for. Absent from an older host.
   */
  createdBy?: LaneShareCreatedBy | null;
  /** A GitHub-bound invite: the login the owner picked. */
  receiverGithubLogin?: string | null;
  /** How the share was made: `email`, `github`, `link` (a one-use link) or `request` (an approved ask). */
  origin?: string | null;
  /** When a device of the guest last connected to or left this machine (host clock). Null: never here. */
  lastSeenAt?: number | null;
  /** The share ends once the lane's pull request merges (checked by this machine). */
  endsWhenPrMerges?: boolean;
};

export type LaneShareListArgs = {
  /** `account`: every share the account gave, on any machine; `local` rows are enriched. */
  scope?: "machine" | "account";
};

export type LaneShareListResult = {
  shares: LaneShareGivenEntry[];
  /**
   * Whether the machine that answered lets a guest type into a CLI. Its local
   * rows already show `run.typeInCliSessions` as that machine enforces it.
   * Absent from an older host: read as available.
   */
  cliTyping?: LaneShareCliTyping;
};

export type LaneShareCreateArgs = {
  laneId: string;
  /** An address, or leave it empty and name `receiverGithub`. */
  receiverEmail?: string;
  /** An invite bound to a GitHub account (a repository collaborator): its numeric id and login. */
  receiverGithub?: { id: string; login: string };
  rights: LaneShareRights;
  endsAt?: number | null;
  confirmHighRisk?: boolean;
};

/** The directory's invite answer, as far as the renderer reads it. */
export type LaneShareInviteDirectoryBody = {
  refreshed?: boolean;
  emailSent?: boolean;
  emailNotSentReason?: "not_configured" | "rate_limited" | "failed" | null;
  link?: string;
  grant?: { state?: string };
};

export type LaneShareCreateResult = {
  grantId: string;
  rights: LaneShareRights;
  risk: { level: LaneShareRiskLevel; reasons: string[] };
  directory: LaneShareInviteDirectoryBody | null;
};

export type LaneShareUpdateRightsArgs = {
  grantId: string;
  rights: LaneShareRights;
  endsAt?: number | null;
  /** Ends the share when the lane's pull request merges. Absent: unchanged. */
  endsWhenPrMerges?: boolean;
  confirmHighRisk?: boolean;
};

export type LaneShareUpdateRightsResult = {
  grantId: string;
  rights: LaneShareRights;
  risk: { level: LaneShareRiskLevel; reasons: string[] };
  appliedConnections: number;
  directorySynced: boolean;
  directoryMessage: string | null;
};

export type LaneShareRevokeResult = {
  grantId: string;
  closedConnections: number;
  removedQueuedMessages: number;
  runningTurnSessionIds: string[];
  /** False: closed on this machine, but the directory did not record it. Revoke again to finish. */
  directoryRevoked: boolean;
  directoryMessage: string | null;
};

export type LaneShareResendResult = {
  grantId: string;
  directory: LaneShareInviteDirectoryBody | null;
};

/** One share another account gave this account (`GET /lane-shares/received`). */
export type LaneShareReceivedEntry = {
  grantId: string;
  state: string;
  laneId: string;
  repoKey: string | null;
  projectLabel: string | null;
  laneLabel: string | null;
  preset: string | null;
  risk: LaneShareRiskLevel | null;
  giverLabel: string | null;
  receiverEmail: string | null;
  endsAt: number | null;
  inviteExpiresAt: number | null;
  createdAt: number | null;
  acceptedAt: number | null;
};

export type LaneShareReceivedResult = {
  shares: LaneShareReceivedEntry[];
  /** Pending invites could not be read right now; accepted shares are listed. */
  pendingInvitesUnavailable: boolean;
};

export type LaneShareLeaveResult = { grantId: string; state: string };
/** A giver's revoke at the account directory: the grant and its state after. */
export type LaneShareRevokeGivenResult = { grantId: string; state: string };

/**
 * Moving a chat to or from the other person of a share
 * (`shared/laneShareMove.ts`, `laneShareMoveService.ts`). `move*` without
 * Receive or Pack runs on the machine of the shared lane; `moveReceive*`
 * and `movePack*` run on the guest's own machine. Pass that machine's pin.
 */
export type LaneShareMoveAction =
  | "moveStart"
  | "moveRespond"
  | "moveCancel"
  | "moveList"
  | "moveReceivePrepare"
  | "moveReceiveBegin"
  | "moveReceiveChunk"
  | "moveReceiveLand"
  | "moveReceiveStatus"
  | "moveReceiveCancel"
  | "movePackStart"
  | "movePackStatus"
  | "movePackChunk"
  | "movePackRelease";

// ---------------------------------------------------------------------------
// The account's direct bridge (`window.ade.laneShareGuest`): the guest's calls
// and the giver's account-only ones (the list of shares given, a revoke).
// They go from THIS device to the account directory with this device's own
// account token (desktop: the main process; web: the page's account session).
// No machine is involved, so there is no pin. A shared lane's machine is
// reached only through the guest connection, with a one-use ticket.

/** How this account relates to one grant (`GET /lane-shares/:id`). `none`: not this account's grant (or no such grant). */
export type LaneShareOpenRole = "giver" | "receiver" | "invitee" | "none";

export type LaneShareOpenResult = {
  role: LaneShareOpenRole;
  /** The grant as this account may see it. Null for `none` and for `giver` (the owner opens its own Sharing list). */
  grant: LaneShareReceivedEntry | null;
};

export type LaneShareAcceptResult = { grant: LaneShareReceivedEntry };

/**
 * How to reach the shared lane's machine, once (`POST /lane-shares/:id/connect`).
 * The ticket is shown once, lives 2 minutes and is never stored or logged.
 * `relayUrl` was checked against ADE's trusted relays.
 */
export type LaneShareConnectTicket = {
  grantId: string;
  laneId: string;
  repoKey: string | null;
  relayUrl: string | null;
  hostOnline: boolean;
  ticket: string | null;
  ticketExpiresAt: number | null;
};

/**
 * This device's own account calls for lane sharing: the guest's (received,
 * accept, leave, connect) and the giver's account-only ones (the list of
 * shares given and a revoke). None needs a computer of the account online.
 */
export type LaneShareGuestBridge = {
  listReceived: () => Promise<LaneShareReceivedResult>;
  /** Every share this account gave, on any computer, as the directory has them (`local: false` rows). */
  listGiven: () => Promise<LaneShareGivenEntry[]>;
  /** Stops a share at the directory. The lane's computer drops a connected guest on its next grant read. */
  revokeGiven: (args: { grantId: string }) => Promise<LaneShareRevokeGivenResult>;
  open: (args: { grantId: string }) => Promise<LaneShareOpenResult>;
  accept: (args: { grantId: string }) => Promise<LaneShareAcceptResult>;
  leave: (args: { grantId: string }) => Promise<LaneShareLeaveResult>;
  connect: (args: { grantId: string; dpopThumbprint: string }) => Promise<LaneShareConnectTicket>;
  /** What a share link is (`GET /lane-shares/links/:token`): no machine, no rights. */
  openLink: (args: { token: string }) => Promise<LaneShareLinkVisitResponse>;
  /** Ask to join through a knock link, or take a one-use link. */
  joinLink: (args: { token: string; note?: string | null }) => Promise<LaneShareJoinLinkResult>;
  /** Ask the owner: to join through an invite opened by another account, or (the guest) for more access. */
  knock: (args: { grantId: string; wantedPreset?: string | null; note?: string | null }) => Promise<{ request: LaneShareRequestView }>;
  /** This account's own asks, newest first. */
  myRequests: () => Promise<LaneShareRequestView[]>;
  withdrawRequest: (args: { requestId: string }) => Promise<{ request: LaneShareRequestView }>;
  /** The owner's open requests on every computer (no computer needs to be online). */
  givenRequests: () => Promise<LaneShareGiverRequestView[]>;
  /** The guest: wake the lane's sleeping cloud computer, or ask the owner to. */
  wake: (args: { grantId: string }) => Promise<LaneShareWakeResponse>;
};

export type LaneShareJoinLinkResult =
  | { outcome: "requested"; request: LaneShareRequestView }
  | { outcome: "joined"; grant: LaneShareReceivedEntry }
  | { outcome: "already_shared"; grantId: string };

/** A lane's share links on its machine (`lane_share.links`). */
export type LaneShareLinksResult = {
  knock: LaneShareLinkView | null;
  once: LaneShareLinkView[];
};

/** `lane_share.createLink`: the link and the address to copy (a one-use link's is shown only here). */
export type LaneShareCreateLinkResult = { link: LaneShareLinkView; url: string };

/** `lane_share.listRequests`: open requests for this machine's lanes of this project. */
export type LaneShareRequestsResult = { requests: LaneShareGiverRequestView[] };

/** `lane_share.approveRequest`. */
export type LaneShareApproveResult = {
  request: LaneShareGiverRequestView;
  /** The grant a join made or an upgrade changed. */
  grantId: string | null;
  risk: { level: LaneShareRiskLevel; reasons: string[] } | null;
  /** A wake request's outcome. */
  wake: string | null;
};

/** What the host pushes on its runtime event stream (`lane_share_event`). */
export type LaneShareEvent =
  | {
      type: "lane_share_guest_turn_running";
      grantId: string;
      sessionId: string;
      guestName: string | null;
      message: string;
    }
  | {
      /** A share of this machine was made, changed, stopped or re-sent. */
      type: "lane_share_changed";
      grantId: string | null;
      laneId: string | null;
    }
  | {
      /** New or answered requests (join, more access, wake) for lanes of this machine. */
      type: "lane_share_requests_changed";
      laneId: string | null;
      requestIds: string[];
    }
  | {
      /** A guest device connected to or left this machine. */
      type: "lane_share_presence_changed";
      grantId: string;
      laneId: string | null;
    }
  | {
      /** A move to or from the other person of a share changed; the owner's card reads `moveList` again. */
      type: "lane_share_move_changed";
      grantId: string;
      laneId: string | null;
      moveId: string;
    };
