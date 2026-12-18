import { laneSharePresetRights, laneShareRiskLevel, type LaneSharePresetName, type LaneShareRights } from "../shared/laneShareRights";
import type {
  LaneShareGivenEntry,
  LaneShareGiverRequestView,
  LaneShareLinkView,
  LaneShareLinksResult,
} from "../shared/types/laneShare";
import { ADE_NAVIGATE_TARGET_EVENT } from "./lib/openExternal";

/**
 * Lane sharing in the browser preview with `?mockLaneShare=1`: the first
 * worktree lane (or the first lane whose name contains the flag's
 * value, `?mockLaneShare=phase 2`) is shared with three people (one connected now, one invite by
 * GitHub still pending), someone asks to join through the link, and the lane
 * has a knock link. Every action changes this in-memory state, so the Share
 * panel can be clicked through. Without the flag the preview shares nothing.
 */

/** The flag's value, kept for the tab so in-app navigation (which drops the query) keeps the scenario. */
function mockLaneShareFlag(): string {
  try {
    const fromUrl = new URLSearchParams(window.location.search).get("mockLaneShare");
    if (fromUrl) window.sessionStorage.setItem("ade.mockLaneShare", fromUrl);
    return fromUrl ?? window.sessionStorage.getItem("ade.mockLaneShare") ?? "";
  } catch {
    return "";
  }
}

export function browserMockLaneShareEnabled(): boolean {
  return Boolean(mockLaneShareFlag());
}

function mockLaneShareLaneQuery(): string {
  const value = mockLaneShareFlag();
  return value === "1" ? "" : value.trim().toLowerCase();
}

const HOUR = 3_600_000;
const hex = (n: number) => Array.from({ length: n }, () => Math.floor(Math.random() * 16).toString(16)).join("");

/**
 * `?mockLaneShareLink=<token>`: a moment after load, open that share link the
 * way a `daex://lane-share-link/<token>` click inside the app does, so the
 * preview shows the link dialog over the workspace (`lo_…` is a one-time link).
 */
function scheduleMockLaneShareLinkOpen(): void {
  let token: string | null = null;
  try {
    token = new URLSearchParams(window.location.search).get("mockLaneShareLink");
  } catch {
    token = null;
  }
  if (!token) return;
  const route = `/shared?link=${encodeURIComponent(token)}`;
  // The app's listener mounts late in a cold Vite load: ask again until the dialog shows.
  let tries = 0;
  const timer = window.setInterval(() => {
    tries += 1;
    if (document.querySelector('[data-testid="lane-share-link-landing"]') || tries > 30) {
      window.clearInterval(timer);
      return;
    }
    window.dispatchEvent(new CustomEvent(ADE_NAVIGATE_TARGET_EVENT, { detail: { target: { kind: "route", route } } }));
  }, 2_000);
}

export function createBrowserMockLaneShare(lanes: ReadonlyArray<{ id: string; name?: string; laneType?: string }>) {
  const query = mockLaneShareLaneQuery();
  const lane = (query ? lanes.find((entry) => entry.laneType !== "primary" && (entry.name ?? "").toLowerCase().includes(query)) : null)
    ?? lanes.find((entry) => entry.laneType !== "primary")
    ?? lanes[0];
  const laneId = lane?.id ?? "mock-lane";
  const laneLabel = lane?.name ?? "checkout-redesign";
  const now = Date.now();
  const rightsOf = (preset: LaneSharePresetName): LaneShareRights => laneSharePresetRights(preset);
  const entry = (patch: Partial<LaneShareGivenEntry> & { preset: LaneSharePresetName }): LaneShareGivenEntry => {
    const rights = rightsOf(patch.preset);
    return {
      grantId: `ls_${hex(32)}`,
      laneId,
      receiverEmail: null,
      state: "active",
      endsAt: null,
      createdAt: now - 3 * 24 * HOUR,
      acceptedAt: now - 3 * 24 * HOUR,
      inviteExpiresAt: null,
      link: null,
      repoKey: "github.com/acme/storefront",
      projectLabel: "storefront",
      laneLabel,
      directoryRisk: laneShareRiskLevel(rights).level,
      machineKey: "mock-machine",
      local: true,
      rights,
      needsRights: false,
      risk: laneShareRiskLevel(rights),
      usage: { total: 14, today: 3, messagesLeftToday: rights.limits.messagesPerDay != null ? rights.limits.messagesPerDay - 3 : null, messagesLeftTotal: null, dailyResetAt: null },
      connectedDevices: 0,
      laneState: "active",
      createdBy: "person",
      receiverLabel: null,
      receiverGithubLogin: null,
      origin: "email",
      lastSeenAt: null,
      endsWhenPrMerges: false,
      ...patch,
    };
  };
  let shares: LaneShareGivenEntry[] = [
    entry({ preset: "collaborate", receiverEmail: "maya@orbit.dev", receiverLabel: "Maya Okafor", connectedDevices: 1, lastSeenAt: now - 2 * 60_000 }),
    entry({ preset: "suggest", receiverEmail: "theo@lindqvist.io", receiverLabel: "Theo Lindqvist", lastSeenAt: now - 3 * HOUR }),
    entry({ preset: "watch", state: "pending", receiverGithubLogin: "priya-r", origin: "github", acceptedAt: null, inviteExpiresAt: now + 19 * HOUR, createdAt: now - 5 * HOUR, usage: null }),
  ];
  const link = (kind: "knock" | "once", preset: LaneSharePresetName): LaneShareLinkView => {
    const id = `lk_${hex(32)}`;
    return {
      id,
      kind,
      state: "open",
      laneId,
      machineKey: "mock-machine",
      preset,
      risk: laneShareRiskLevel(rightsOf(preset)).level,
      endsAt: null,
      expiresAt: kind === "once" ? Date.now() + 24 * HOUR : null,
      createdAt: Date.now(),
      claimedAt: null,
      grantId: null,
      url: kind === "knock" ? `https://ade-app.dev/open?type=lane-share-link&id=${id}` : null,
    };
  };
  let links: LaneShareLinksResult = { knock: link("knock", "suggest"), once: [] };
  let requests: LaneShareGiverRequestView[] = [{
    id: `lr_${hex(32)}`,
    kind: "join",
    state: "pending",
    laneId,
    repoKey: "github.com/acme/storefront",
    projectLabel: "storefront",
    laneLabel,
    giverLabel: "You",
    grantId: null,
    linkId: links.knock?.id ?? null,
    wantedPreset: "suggest",
    createdAt: now - 6 * 60_000,
    decidedAt: null,
    resultGrantId: null,
    machineKey: "mock-machine",
    requesterUserId: "user_jordan",
    requesterLabel: "Jordan Avery",
    requesterEmail: "jordan@avery.studio",
    requesterGithubLogin: "javery",
    note: "Reviewing the checkout flow before Friday's demo.",
  }];
  let guestWake = { laneId, guestWake: true, guestWakeMinutes: 120, usedMinutesToday: 35 };
  const listeners = new Set<(event: { type: string; grantId?: string | null; laneId?: string | null; requestIds?: string[] }) => void>();
  const emit = (event: { type: string; grantId?: string | null; laneId?: string | null; requestIds?: string[] }) => {
    for (const listener of listeners) setTimeout(() => listener(event), 50);
  };
  const find = (grantId: unknown) => shares.find((share) => share.grantId === grantId);

  const laneShare = {
    list: async () => ({ shares, cliTyping: { available: true } as const }),
    create: async (args: { laneId: string; receiverEmail?: string; receiverGithub?: { id: string; login: string }; rights: LaneShareRights }) => {
      const created = entry({
        preset: "watch",
        laneId: args.laneId,
        rights: args.rights,
        risk: laneShareRiskLevel(args.rights),
        state: "pending",
        acceptedAt: null,
        createdAt: Date.now(),
        inviteExpiresAt: Date.now() + 24 * HOUR,
        receiverEmail: args.receiverEmail ?? null,
        receiverGithubLogin: args.receiverGithub?.login ?? null,
        origin: args.receiverGithub ? "github" : "email",
        link: `https://ade-app.dev/open?type=lane-share&id=${hex(8)}`,
      });
      shares = [...shares, created];
      emit({ type: "lane_share_changed", grantId: created.grantId, laneId: created.laneId });
      return { grantId: created.grantId, rights: args.rights, risk: laneShareRiskLevel(args.rights), directory: { emailSent: true, link: created.link ?? undefined } };
    },
    updateRights: async (args: { grantId: string; rights: LaneShareRights; endsAt?: number | null; endsWhenPrMerges?: boolean }) => {
      shares = shares.map((share) => share.grantId === args.grantId
        ? { ...share, rights: args.rights, risk: laneShareRiskLevel(args.rights), endsAt: args.endsAt !== undefined ? args.endsAt : share.endsAt, endsWhenPrMerges: args.endsWhenPrMerges ?? share.endsWhenPrMerges }
        : share);
      return { grantId: args.grantId, rights: args.rights, risk: laneShareRiskLevel(args.rights), appliedConnections: find(args.grantId)?.connectedDevices ?? 0, directorySynced: true, directoryMessage: null };
    },
    revoke: async (args: { grantId: string }) => {
      shares = shares.filter((share) => share.grantId !== args.grantId);
      return { grantId: args.grantId, closedConnections: 0, removedQueuedMessages: 0, runningTurnSessionIds: [], directoryRevoked: true, directoryMessage: null };
    },
    resendInvite: async (args: { grantId: string }) => ({ grantId: args.grantId, directory: { emailSent: true } }),
    listReceived: async () => ({ shares: [], pendingInvitesUnavailable: false }),
    leave: async (args: { grantId: string }) => ({ grantId: args.grantId, state: "left" }),
    // Listing moves is empty here; starting one is not part of the preview.
    move: async (action: string) => {
      if (action === "moveList") return { moves: [] };
      throw new Error("Moving chats isn't available in the browser preview.");
    },
    links: async () => links,
    createLink: async (args: { laneId: string; kind: "knock" | "once"; preset?: string; reset?: boolean }) => {
      const preset = (args.preset ?? "suggest") as LaneSharePresetName;
      const made = link(args.kind, preset);
      if (args.kind === "knock") links = { ...links, knock: made };
      else links = { ...links, once: [...links.once, made] };
      const url = made.url ?? `https://ade-app.dev/open?type=lane-share-link&id=lo_${hex(43)}`;
      return { link: made, url };
    },
    revokeLink: async (args: { linkId: string }) => {
      if (links.knock?.id === args.linkId) links = { ...links, knock: null };
      links = { ...links, once: links.once.filter((entry) => entry.id !== args.linkId) };
      return { link: null };
    },
    listRequests: async () => ({ requests }),
    approveRequest: async (args: { requestId: string; preset?: string }) => {
      const request = requests.find((entry) => entry.id === args.requestId);
      requests = requests.filter((entry) => entry.id !== args.requestId);
      if (!request) throw new Error("That request was already answered.");
      const preset = (args.preset ?? request.wantedPreset ?? "suggest") as LaneSharePresetName;
      const joined = entry({ preset, receiverEmail: request.requesterEmail, receiverLabel: request.requesterLabel, origin: "request", createdAt: Date.now(), acceptedAt: Date.now() });
      shares = [...shares, joined];
      emit({ type: "lane_share_changed", grantId: joined.grantId, laneId: joined.laneId });
      return { request: { ...request, state: "approved" as const }, grantId: joined.grantId, risk: joined.risk, wake: null };
    },
    denyRequest: async (args: { requestId: string }) => {
      requests = requests.filter((entry) => entry.id !== args.requestId);
      return { requestId: args.requestId };
    },
    laneSettings: async () => guestWake,
    setLaneSettings: async (args: { laneId: string; guestWake: boolean; guestWakeMinutes?: number }) => {
      guestWake = { ...guestWake, guestWake: args.guestWake, guestWakeMinutes: args.guestWakeMinutes ?? guestWake.guestWakeMinutes };
      return guestWake;
    },
    onEvent: (cb: (event: never) => void) => {
      const listener = cb as unknown as (event: { type: string }) => void;
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  };

  // A lane shared with this account: Sam's, on a computer that is off, so the
  // guest view shows its welcome, "Ask for more access" and Wake.
  const received = {
    grantId: `ls_${hex(32)}`,
    state: "active",
    laneId: "sam-pricing-lane",
    repoKey: "github.com/northwind/pricing",
    projectLabel: "pricing",
    laneLabel: "Pricing page redesign",
    preset: "suggest",
    risk: "low" as const,
    giverLabel: "Sam Rivera",
    receiverEmail: "you@example.com",
    endsAt: null,
    inviteExpiresAt: null,
    createdAt: now - 2 * HOUR,
    acceptedAt: now - 2 * HOUR,
  };
  let upgradeAsked = false;
  // My own asks through a share link (`/shared?link=`), so the dialog's
  // Request sent state, Settings › Sharing and the `/shared` rail show Waiting.
  let myJoins: LaneShareGiverRequestView[] = [];

  const laneShareGuest = {
    listReceived: async () => ({ shares: [received], pendingInvitesUnavailable: false }),
    listGiven: async () => [
      ...shares.map((share) => ({ ...share, local: false })),
      entry({ preset: "watch", laneId: "other-lane", receiverEmail: "sam@northwind.co", receiverLabel: "Sam Rivera", state: "ended", local: false }),
    ],
    revokeGiven: async (args: { grantId: string }) => ({ grantId: args.grantId, state: "revoked" }),
    open: async () => ({ role: "none" as const, grant: null }),
    accept: async () => { throw new Error("Lane sharing isn't available in the browser preview."); },
    leave: async (args: { grantId: string }) => ({ grantId: args.grantId, state: "left" }),
    // No ticket: the owner's computer is offline.
    connect: async () => ({ laneId: received.laneId, ticket: null, relayUrl: null }) as never,
    // A one-use token (`lo_…`) is a one-time link; any other is a knock link.
    // `?mockLaneShare=collab` makes the link give Collaborate.
    openLink: async (args: { token: string }) => ({
      kind: args.token.startsWith("lo_") ? "once" as const : "knock" as const,
      state: "open" as const,
      isOwner: false,
      giverLabel: "Harris Khan",
      projectLabel: "finance",
      laneLabel,
      preset: mockLaneShareLaneQuery().includes("collab") ? "collaborate" as const : "suggest" as const,
      request: myJoins[0] ?? null,
      grantId: null,
    }),
    joinLink: async () => {
      const asked: LaneShareGiverRequestView = {
        ...requests[0]!,
        id: `lr_${hex(32)}`,
        kind: "join",
        state: "pending",
        laneLabel,
        projectLabel: "finance",
        giverLabel: "Harris Khan",
        wantedPreset: mockLaneShareLaneQuery().includes("collab") ? "collaborate" : "suggest",
        createdAt: Date.now(),
      };
      myJoins = [asked, ...myJoins];
      return { outcome: "requested" as const, request: asked };
    },
    knock: async () => {
      upgradeAsked = true;
      return { request: { ...requests[0]!, kind: "upgrade" as const, grantId: received.grantId, wantedPreset: "collaborate" as const } };
    },
    myRequests: async () => [
      ...myJoins,
      ...(upgradeAsked ? [{ ...requests[0]!, kind: "upgrade" as const, grantId: received.grantId, wantedPreset: "collaborate" as const }] : []),
    ],
    withdrawRequest: async (args: { requestId: string }) => {
      const mine = myJoins.find((request) => request.id === args.requestId);
      myJoins = myJoins.filter((request) => request.id !== args.requestId);
      return { request: { ...(mine ?? requests[0]!), state: "withdrawn" as const } };
    },
    givenRequests: async () => requests,
    wake: async () => ({ outcome: "asked" as const, request: null, message: "Sam gets a note to wake it.", minutesLeftToday: null }),
  };
  scheduleMockLaneShareLinkOpen();
  return { laneShare, laneShareGuest };
}
