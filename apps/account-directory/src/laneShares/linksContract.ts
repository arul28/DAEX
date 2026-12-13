import type { LaneSharePreset, LaneShareReceiverView, LaneShareGiverView, LaneShareRisk } from "./contract";

/**
 * Lane sharing without typing an email (migration 0114): share links, join
 * requests, and the owner's guest wake setting. Shapes only, like
 * `contract.ts`; the routes are in `links.ts`.
 *
 *   GET    /lane-shares/links?laneId=          LaneShareLinksResponse          giver: the lane's links
 *   POST   /lane-shares/links                  LaneShareLinkCreateResponse     giver (from the lane's machine): a knock
 *                                                                              link (made once, or reset) or a one-use link
 *   POST   /lane-shares/links/:id/revoke       { link: LaneShareLinkView }     giver
 *   GET    /lane-shares/links/:token           LaneShareLinkVisitResponse      anyone signed in: what the link is
 *   POST   /lane-shares/links/:token/join      LaneShareLinkJoinResponse       anyone signed in: ask to join (knock link)
 *                                                                              or claim (one-use link)
 *   GET    /lane-shares/requests               LaneShareRequestsResponse       giver: open requests (`?machineKey=` for one
 *                                                                              machine, plus every wake ask: its lane's
 *                                                                              computer is asleep); `?mine=1`: the caller's own asks
 *   POST   /lane-shares/requests/:id/approve   LaneShareRequestDecision        giver (from the lane's machine; a wake from any of theirs)
 *   POST   /lane-shares/requests/:id/deny      LaneShareRequestDecision        giver
 *   POST   /lane-shares/requests/:id/withdraw  { request: LaneShareRequestView } the requester
 *   POST   /lane-shares/:grantId/knock         { request: LaneShareRequestView } a join ask through an invite opened by
 *                                                                              another account, or the guest's ask for more
 *   POST   /lane-shares/:grantId/wake          LaneShareWakeResponse           the guest: wake the lane's cloud computer,
 *                                                                              or ask the owner to
 *   GET    /lane-shares/lanes/:laneId/settings LaneShareLaneSettings           giver
 *   PUT    /lane-shares/lanes/:laneId/settings LaneShareLaneSettings           giver (from the lane's machine)
 *
 * Nobody gets a share from a knock link without the owner's approve. A
 * one-use link gives its preset to the first account that opens it. The
 * owner's machine holds the rights of both: an approve goes through it, and a
 * one-use link's rights were stored on it when the link was made.
 */

export const LANE_SHARE_LINK_PATHS = {
  links: "/lane-shares/links",
  requests: "/lane-shares/requests",
  lanes: "/lane-shares/lanes",
} as const;

/** A link's public id (`lk_` + 32 hex). A knock link's address is its id. */
export const LANE_SHARE_LINK_ID_PATTERN = /^lk_[0-9a-f]{32}$/;
/** A one-use link's secret (`lo_` + 43 base64url). Only its SHA-256 is kept. */
export const LANE_SHARE_ONCE_TOKEN_PATTERN = /^lo_[A-Za-z0-9_-]{43}$/;
/** A request id: `lr_` + 32 hex. */
export const LANE_SHARE_REQUEST_ID_PATTERN = /^lr_[0-9a-f]{32}$/;

/** How long a one-use link can be claimed. */
export const LANE_SHARE_ONCE_LINK_TTL_MS = 24 * 60 * 60 * 1000;
/** Live one-use links one lane may have at once. */
export const LANE_SHARE_MAX_ONCE_LINKS_PER_LANE = 5;
/** Open join requests one lane may hold; past it new asks are refused until the owner answers some. */
export const LANE_SHARE_MAX_OPEN_REQUESTS_PER_LANE = 20;
/** Asks (join, more access, wake) one account may make per UTC day, across every lane. */
export const LANE_SHARE_DAILY_REQUESTS_PER_ACCOUNT = 20;
/** After a deny, the same person waits this long before asking the same lane again for the same thing. */
export const LANE_SHARE_REQUEST_COOLDOWN_MS = 24 * 60 * 60 * 1000;
/** An open request nobody answered closes after this long. */
export const LANE_SHARE_REQUEST_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** The longest note a requester may add. */
export const LANE_SHARE_REQUEST_NOTE_MAX = 280;
/** Default and bounds of the guest wake allowance, in minutes of guest-started awake time per UTC day. */
export const LANE_SHARE_GUEST_WAKE_DEFAULT_MINUTES = 120;
export const LANE_SHARE_GUEST_WAKE_MAX_MINUTES = 12 * 60;
/** Wakes guests may start on one lane per UTC day, whatever the minutes left. */
export const LANE_SHARE_GUEST_WAKES_PER_DAY = 12;

/** A link's address: a knock link's id, or a one-use link's secret token. */
export const laneShareLinkUrl = (idOrToken: string): string =>
  `https://ade-app.dev/open?type=lane-share-link&id=${encodeURIComponent(idOrToken)}`;

export type LaneShareLinkKind = "knock" | "once";
export type LaneShareLinkState = "open" | "used" | "expired" | "revoked";

/** What the owner sees of one link. A one-use link's address is never shown again after it was made. */
export type LaneShareLinkView = {
  id: string;
  kind: LaneShareLinkKind;
  state: LaneShareLinkState;
  laneId: string;
  machineKey: string;
  preset: LaneSharePreset;
  risk: LaneShareRisk;
  endsAt: number | null;
  expiresAt: number | null;
  createdAt: number;
  claimedAt: number | null;
  grantId: string | null;
  /** The knock link's address; null for a one-use link. */
  url: string | null;
};

export type LaneShareLinkCreateRequest = {
  kind: LaneShareLinkKind;
  repoKey: string;
  machineKey: string;
  laneId: string;
  projectLabel?: string | null;
  laneLabel?: string | null;
  /** For a knock link: the access a new person starts with (the owner can pick another at approve). */
  preset: LaneSharePreset;
  risk: LaneShareRisk;
  /** A one-use link: the share's end date. */
  endsAt?: number | null;
  /** A knock link: revoke the current one and make another (old copies stop working). */
  reset?: boolean;
};

export type LaneShareLinkCreateResponse = {
  link: LaneShareLinkView;
  /** The address to copy: the knock link's, or the one-use link's secret address (shown only here). */
  url: string;
};

export type LaneShareLinksResponse = {
  knock: LaneShareLinkView | null;
  /** Live one-use links (not used, not expired, not revoked). */
  once: LaneShareLinkView[];
};

/** What anyone signed in sees of a link. No machine, no rights. */
export type LaneShareLinkVisitResponse = {
  kind: LaneShareLinkKind;
  state: LaneShareLinkState;
  isOwner: boolean;
  giverLabel: string | null;
  projectLabel: string | null;
  laneLabel: string | null;
  preset: LaneSharePreset;
  /** The caller's open or last request on this lane through a knock link. */
  request: LaneShareRequestView | null;
  /** The caller's live grant of this lane, when it already has one. */
  grantId: string | null;
  /**
   * Only for the link's owner (`isOwner`): the lane and the computer that holds
   * it, so the owner's own click opens the lane. Null for everyone else, so no
   * lane or machine id ever reaches a visitor.
   */
  ownerLaneId?: string | null;
  ownerMachineKey?: string | null;
};

export type LaneShareLinkJoinRequest = { note?: string | null };

export type LaneShareLinkJoinResponse =
  | { outcome: "requested"; request: LaneShareRequestView }
  | { outcome: "joined"; grant: LaneShareReceiverView }
  | { outcome: "already_shared"; grantId: string };

export type LaneShareRequestKind = "join" | "upgrade" | "wake";
export type LaneShareRequestState = "pending" | "approved" | "denied" | "withdrawn" | "expired";

export type LaneShareRequestView = {
  id: string;
  kind: LaneShareRequestKind;
  state: LaneShareRequestState;
  laneId: string;
  repoKey: string;
  projectLabel: string | null;
  laneLabel: string | null;
  giverLabel: string | null;
  /** The grant an upgrade or wake ask is about, or the invite a join ask came through. */
  grantId: string | null;
  linkId: string | null;
  /** What the person asks for: an upgrade's preset, or a knock link's starting preset. */
  wantedPreset: LaneSharePreset | null;
  createdAt: number;
  decidedAt: number | null;
  resultGrantId: string | null;
};

/** The owner's view of a request: who asks, from Clerk, and which machine holds the lane. */
export type LaneShareGiverRequestView = LaneShareRequestView & {
  machineKey: string;
  requesterUserId: string;
  requesterLabel: string | null;
  requesterEmail: string | null;
  requesterGithubLogin: string | null;
  note: string | null;
};

export type LaneShareRequestsResponse = {
  /** The owner's open requests (newest first). */
  requests: LaneShareGiverRequestView[];
  /**
   * With `?machineKey=`: that machine's lanes with a live link, so it keeps
   * watching for knocks after a restart, before anyone has asked.
   */
  linkLaneIds?: string[];
};

export type LaneShareMyRequestsResponse = { requests: LaneShareRequestView[] };

/**
 * Approve: a join makes an active grant for the requester with `preset`,
 * `risk` and `endsAt`; an upgrade sets the guest's grant to them; a wake
 * wakes the computer. The machine that approves stores the rights first.
 */
export type LaneShareRequestApproveRequest = {
  machineKey: string;
  preset?: LaneSharePreset;
  risk?: LaneShareRisk;
  endsAt?: number | null;
};

export type LaneShareRequestDecision = {
  request: LaneShareGiverRequestView;
  /** The grant a join made or an upgrade changed. */
  grant: LaneShareGiverView | null;
  /** A wake ask's outcome. */
  wake: LaneShareWakeOutcome | null;
};

export type LaneShareKnockRequest = {
  /** The guest's ask for more: the preset it asks for. Absent for a join ask. */
  wantedPreset?: LaneSharePreset;
  note?: string | null;
};

export type LaneShareWakeOutcome = "woken" | "awake" | "asked" | "not_cloud" | "refused";

export type LaneShareWakeResponse = {
  outcome: LaneShareWakeOutcome;
  /** `asked`: the request the owner sees. */
  request: LaneShareRequestView | null;
  /** One plain sentence for the guest. */
  message: string;
  /** Guest-started awake minutes left today when guests may wake it; null otherwise. */
  minutesLeftToday: number | null;
};

export type LaneShareLaneSettings = {
  laneId: string;
  /** Guests may wake the lane's sleeping cloud computer themselves. Off: they can only ask. */
  guestWake: boolean;
  /** Guest-started awake time allowed per UTC day. */
  guestWakeMinutes: number;
  /** Guest-started awake minutes used today. */
  usedMinutesToday: number;
};

export type LaneShareLaneSettingsRequest = {
  guestWake: boolean;
  guestWakeMinutes?: number;
};

/** An invite bound to a GitHub account instead of an address (`POST /lane-shares`). */
export type LaneShareGithubReceiver = {
  /** GitHub's numeric user id, as a string. */
  id: string;
  /** Display only: the login when the owner picked them. */
  login: string;
};
