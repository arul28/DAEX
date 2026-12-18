import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { handleLaneShareRequest, type LaneShareEnv } from "../src/laneShares/routes";
import type { LaneShareGiverView, LaneShareHostResponse } from "../src/laneShares/contract";
import type {
  LaneShareLinkCreateResponse,
  LaneShareLinkJoinResponse,
  LaneShareLinkVisitResponse,
  LaneShareRequestDecision,
  LaneShareRequestsResponse,
  LaneShareWakeResponse,
} from "../src/laneShares/linksContract";
import { ISSUER, jwksEndpoint, mintToken, OAUTH_CLIENT_ID } from "./jwks";
import { sqliteD1 } from "./sqliteD1";

/**
 * Share links, join requests, GitHub-bound invites and guest wakes, through
 * the real route handler on the real migrations. Only Clerk is faked. These
 * are the rules that keep a link from opening a lane by itself and a guest
 * from spending the owner's cloud hours.
 */

const NOW = Date.UTC(2026, 11, 9, 12, 0, 0);
const GIVER = "user_giver";
const KNOCKER = "user_knocker";
const SECOND = "user_second";
const GITHUB_GUEST = "user_github";
const MACHINE = "machine-studio-0001";
const LAPTOP = "machine-laptop-0002";
const LANE = "lane-1111";
const CLERK = "https://api.clerk.com/v1/users/";

type FakeUser = { email: string; name: string; github?: { id: string; login: string; verified: boolean } };
const USERS: Record<string, FakeUser> = {
  [GIVER]: { email: "giver@example.com", name: "Gia" },
  [KNOCKER]: { email: "knocker@example.com", name: "Kim", github: { id: "555", login: "kimk", verified: true } },
  [SECOND]: { email: "second@example.com", name: "Sam" },
  [GITHUB_GUEST]: { email: "gh@example.com", name: "Hub", github: { id: "777", login: "hubby", verified: false } },
};

let clock = NOW;
let tokens: Record<string, string> = {};
let data: ReturnType<typeof sqliteD1>;
let env: LaneShareEnv;
let wakes: string[] = [];
let pendingBackground: Promise<unknown>[] = [];

async function flushBackground(): Promise<void> {
  while (pendingBackground.length > 0) {
    const batch = pendingBackground.splice(0);
    await Promise.all(batch);
  }
}

function send(caller: string, method: string, url: string, body?: unknown): Promise<Response> {
  return handleLaneShareRequest(new Request(`https://directory.test${url}`, {
    method,
    headers: { authorization: `Bearer ${tokens[caller]}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  }), env, {
    wakeComputer: async (_giver, instanceId) => {
      wakes.push(instanceId);
      data.exec("update cloud_computers set status = 'running' where instance_id = ?", instanceId);
      return "woken";
    },
    waitUntil: (promise) => {
      pendingBackground.push(promise);
    },
  });
}

const LINK_BASE = { repoKey: "repo:github.com/acme/widgets", machineKey: MACHINE, laneId: LANE, laneLabel: "Fix login" };

async function makeLink(kind: "knock" | "once", extra: Record<string, unknown> = {}): Promise<LaneShareLinkCreateResponse> {
  const response = await send(GIVER, "POST", "/lane-shares/links", { kind, preset: "comment", risk: "low", ...LINK_BASE, ...extra });
  expect([200, 201]).toContain(response.status);
  return response.json() as Promise<LaneShareLinkCreateResponse>;
}

const tokenOf = (url: string): string => new URL(url).searchParams.get("id")!;

const hostRead = async (): Promise<LaneShareHostResponse> =>
  (await send(GIVER, "POST", "/lane-shares/host", { machineKey: MACHINE })).json() as Promise<LaneShareHostResponse>;

beforeEach(async () => {
  clock = NOW;
  wakes = [];
  pendingBackground = [];
  tokens = Object.fromEntries(await Promise.all(Object.keys(USERS).map(async (sub) => [sub, await mintToken({ sub })])));
  vi.spyOn(Date, "now").mockImplementation(() => clock);
  data = sqliteD1();
  const realFetch = globalThis.fetch;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input instanceof Request ? input.url : input);
    if (url.startsWith("https://api.clerk.com/v1/users?")) {
      const wanted = new URL(url).searchParams.get("email_address")?.trim().toLowerCase() ?? "";
      const matched = Object.entries(USERS)
        .filter(([, user]) => user.email.toLowerCase() === wanted)
        .map(([id, user]) => ({
          id,
          first_name: user.name,
          email_addresses: [{ id: "idn_0", email_address: user.email, verification: { status: "verified" } }],
        }));
      return new Response(JSON.stringify(matched), { status: 200 });
    }
    if (!url.startsWith(CLERK)) return realFetch(input as RequestInfo, init);
    const id = decodeURIComponent(url.slice(CLERK.length));
    const user = USERS[id];
    if (!user) return new Response("{}", { status: 404 });
    return new Response(JSON.stringify({
      id,
      first_name: user.name,
      primary_email_address_id: "idn_0",
      email_addresses: [{ id: "idn_0", email_address: user.email, verification: { status: "verified" } }],
      external_accounts: user.github
        ? [{ provider: "oauth_github", provider_user_id: user.github.id, username: user.github.login, verification: { status: user.github.verified ? "verified" : "unverified" } }]
        : [],
    }), { status: 200 });
  });
  for (const machineKey of [MACHINE, LAPTOP]) {
    data.exec("insert into machines (user_id, machine_key, created_at) values (?, ?, ?)", GIVER, machineKey, NOW);
  }
  env = { DB: data.DB, CLERK_JWKS_URL: jwksEndpoint(), CLERK_ISSUER: ISSUER, CLERK_OAUTH_CLIENT_ID: OAUTH_CLIENT_ID, CLERK_SECRET_KEY: "sk_test" };
});

afterEach(async () => {
  await flushBackground();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("knock links", () => {
  it("never gives access without the owner's approve, and only the lane's machine may approve", async () => {
    const link = await makeLink("knock");
    const joined = await send(KNOCKER, "POST", `/lane-shares/links/${tokenOf(link.url)}/join`, { note: "From the design review" });
    const join = await joined.json() as LaneShareLinkJoinResponse;
    expect([joined.status, join.outcome]).toEqual([201, "requested"]);
    // A knock is not a grant: the host lists nothing for the knocker.
    expect((await hostRead()).grants).toEqual([]);

    const listed = await (await send(GIVER, "GET", `/lane-shares/requests?machineKey=${MACHINE}`)).json() as LaneShareRequestsResponse;
    expect(listed.requests.map((request) => [request.requesterLabel, request.requesterEmail, request.requesterGithubLogin, request.note]))
      .toEqual([["Kim", "knocker@example.com", "kimk", "From the design review"]]);
    const requestId = listed.requests[0]!.id;

    // Only the owner, and only from the machine that holds the lane (where the rights live).
    expect((await send(KNOCKER, "POST", `/lane-shares/requests/${requestId}/approve`, { machineKey: MACHINE })).status).toBe(404);
    expect((await send(GIVER, "POST", `/lane-shares/requests/${requestId}/approve`, { machineKey: LAPTOP })).status).toBe(400);
    const approved = await send(GIVER, "POST", `/lane-shares/requests/${requestId}/approve`, { machineKey: MACHINE, preset: "collaborate", risk: "medium" });
    const decision = await approved.json() as LaneShareRequestDecision;
    expect([approved.status, decision.grant?.state, decision.grant?.preset, decision.grant?.origin]).toEqual([200, "active", "collaborate", "request"]);
    // Answered once: a second approve makes no second grant.
    expect((await send(GIVER, "POST", `/lane-shares/requests/${requestId}/approve`, { machineKey: MACHINE })).status).toBe(410);
    expect((await hostRead()).grants.map((grant) => [grant.receiverUserId, grant.state])).toEqual([[KNOCKER, "active"]]);
  });

  it("stops old copies on reset, and makes a denied person wait a day to ask again", async () => {
    const first = await makeLink("knock");
    const reset = await makeLink("knock", { reset: true });
    expect(tokenOf(reset.url)).not.toBe(tokenOf(first.url));
    expect((await send(KNOCKER, "POST", `/lane-shares/links/${tokenOf(first.url)}/join`, {})).status).toBe(410);

    const asked = await (await send(KNOCKER, "POST", `/lane-shares/links/${tokenOf(reset.url)}/join`, {})).json() as Extract<LaneShareLinkJoinResponse, { outcome: "requested" }>;
    expect((await send(GIVER, "POST", `/lane-shares/requests/${asked.request.id}/deny`)).status).toBe(200);
    expect((await send(KNOCKER, "POST", `/lane-shares/links/${tokenOf(reset.url)}/join`, {})).status).toBe(429);
    clock += 25 * 60 * 60_000;
    expect((await send(KNOCKER, "POST", `/lane-shares/links/${tokenOf(reset.url)}/join`, {})).status).toBe(201);
  });
});

describe("one-time links", () => {
  it("gives the link's access to the first account only, keeps only a hash of its secret, and expires in a day", async () => {
    const link = await makeLink("once", { preset: "watch" });
    const token = tokenOf(link.url);
    expect(JSON.stringify(data.rows("select * from lane_share_links where id = ?", link.link.id))).not.toContain(token);

    const [a, b] = await Promise.all([KNOCKER, SECOND].map((caller) => send(caller, "POST", `/lane-shares/links/${token}/join`, {})));
    expect([a!.status, b!.status].sort()).toEqual([201, 410]);
    const host = await hostRead();
    expect(host.grants.map((grant) => [grant.state, grant.preset, grant.origin, grant.linkId])).toEqual([["active", "watch", "link", link.link.id]]);

    // A share that already ended can't be claimed, though the link itself still has hours left.
    const ending = await makeLink("once", { endsAt: clock + 2 * 60 * 60_000 });
    clock += 3 * 60 * 60_000;
    expect((await send(SECOND, "POST", `/lane-shares/links/${tokenOf(ending.url)}/join`, {})).status).toBe(410);

    // Asking for another role makes a new request: an Approve on a push that named the old role can't give the new one.
    const guest = host.grants[0]!.receiverUserId!;
    const asked = async (wantedPreset: string) =>
      ((await (await send(guest, "POST", `/lane-shares/${host.grants[0]!.id}/knock`, { wantedPreset })).json()) as { request: { id: string } }).request.id;
    const first = await asked("comment");
    const second = await asked("collaborate");
    expect(second).not.toBe(first);
    expect((await send(GIVER, "POST", `/lane-shares/requests/${first}/approve`, { machineKey: MACHINE })).status).toBe(410);
    const open = await (await send(GIVER, "GET", `/lane-shares/requests?machineKey=${MACHINE}`)).json() as LaneShareRequestsResponse;
    expect(open.requests.map((request) => [request.id, request.wantedPreset])).toEqual([[second, "collaborate"]]);

    const late = await makeLink("once");
    clock += 24 * 60 * 60_000 + 1;
    expect((await send(SECOND, "POST", `/lane-shares/links/${tokenOf(late.url)}/join`, {})).status).toBe(410);
  });
});

describe("GitHub-bound invites", () => {
  it("opens only for an account Clerk verified for that GitHub id, and never emails anyone", async () => {
    const invited = await send(GIVER, "POST", "/lane-shares", {
      receiverGithub: { id: "555", login: "kimk" },
      ...LINK_BASE,
      preset: "comment",
      risk: "low",
    });
    const body = await invited.json() as { grant: LaneShareGiverView; emailSent: boolean; emailNotSentReason: string };
    expect([invited.status, body.grant.receiverEmail, body.grant.receiverGithubLogin, body.emailSent, body.emailNotSentReason])
      .toEqual([201, "", "kimk", false, "no_address"]);
    const id = body.grant.id;

    // An unverified link to the same id, or another account, sees the same 404 as a missing grant.
    USERS[GITHUB_GUEST]!.github = { id: "555", login: "kimk", verified: false };
    for (const caller of [GITHUB_GUEST, SECOND]) {
      expect((await send(caller, "GET", `/lane-shares/${id}`)).status).toBe(404);
      expect((await send(caller, "POST", `/lane-shares/${id}/accept`)).status).toBe(404);
    }
    const received = await (await send(KNOCKER, "GET", "/lane-shares/received")).json() as { grants: Array<{ id: string }> };
    expect(received.grants.map((grant) => grant.id)).toEqual([id]);
    expect((await send(KNOCKER, "POST", `/lane-shares/${id}/accept`)).status).toBe(200);
  });
});

describe("guest wakes", () => {
  async function cloudShare(): Promise<string> {
    data.exec(`insert into cloud_computers (instance_id, user_id, type, cpu, memory_gb, disk_gb, multiplier_milli, machine_key, status,
      status_changed_at, created_at) values ('ins_1', ?, 'standard', 2, 4, 40, 1000, ?, 'sleeping', ?, ?)`, GIVER, MACHINE, NOW, NOW);
    const link = await makeLink("once");
    const joined = await (await send(KNOCKER, "POST", `/lane-shares/links/${tokenOf(link.url)}/join`, {})).json() as Extract<LaneShareLinkJoinResponse, { outcome: "joined" }>;
    return joined.grant.id;
  }

  it("never wakes the owner's computer unless the owner allowed it, and stops at the owner's daily cap", async () => {
    const grantId = await cloudShare();
    const asked = await (await send(KNOCKER, "POST", `/lane-shares/${grantId}/wake`)).json() as LaneShareWakeResponse;
    expect([asked.outcome, wakes]).toEqual(["asked", []]);
    const requests = await (await send(GIVER, "GET", "/lane-shares/requests")).json() as LaneShareRequestsResponse;
    expect(requests.requests.map((request) => request.kind)).toEqual(["wake"]);

    expect((await send(GIVER, "PUT", `/lane-shares/lanes/${LANE}/settings`, { guestWake: true, guestWakeMinutes: 30 })).status).toBe(200);
    const woken = await (await send(KNOCKER, "POST", `/lane-shares/${grantId}/wake`)).json() as LaneShareWakeResponse;
    expect([woken.outcome, wakes]).toEqual(["woken", ["ins_1"]]);

    // It ran 40 minutes on the guest's wake, then slept: today's 30 minutes are spent.
    data.exec("insert into cloud_power_log (instance_id, user_id, action, reason, created_at) values ('ins_1', ?, 'sleep', 'idle', ?)", GIVER, NOW + 40 * 60_000);
    data.exec("update cloud_computers set status = 'sleeping' where instance_id = 'ins_1'");
    clock = NOW + 60 * 60_000;
    const capped = await (await send(KNOCKER, "POST", `/lane-shares/${grantId}/wake`)).json() as LaneShareWakeResponse;
    expect([capped.outcome, capped.minutesLeftToday, wakes]).toEqual(["asked", 0, ["ins_1"]]);

    // The lane's computer is the one asleep: the owner's laptop lists the ask and wakes it; a stranger machine can't.
    const onLaptop = await (await send(GIVER, "GET", `/lane-shares/requests?machineKey=${LAPTOP}`)).json() as LaneShareRequestsResponse;
    const wakeAsk = onLaptop.requests.find((request) => request.kind === "wake")!;
    expect(wakeAsk.machineKey).toBe(MACHINE);
    const stranger = await send(GIVER, "POST", `/lane-shares/requests/${wakeAsk.id}/approve`, { machineKey: "f".repeat(32) });
    expect([stranger.status, wakes]).toEqual([400, ["ins_1"]]);
    const approved = await (await send(GIVER, "POST", `/lane-shares/requests/${wakeAsk.id}/approve`, { machineKey: LAPTOP })).json() as { wake: string };
    expect([approved.wake, wakes]).toEqual(["woken", ["ins_1", "ins_1"]]);
  });
});

describe("one person, one state per lane", () => {
  const invite = async (receiverEmail: string) => {
    const response = await send(GIVER, "POST", "/lane-shares", { receiverEmail, ...LINK_BASE, preset: "comment", risk: "low" });
    return { status: response.status, body: await response.json() as { grant: LaneShareGiverView; emailSent: boolean } };
  };
  const openRequests = async () =>
    ((await (await send(GIVER, "GET", `/lane-shares/requests?machineKey=${MACHINE}`)).json()) as LaneShareRequestsResponse).requests;

  it("turns an invite active for someone who already knocked, and approves their knock with it", async () => {
    const link = await makeLink("knock");
    expect((await send(KNOCKER, "POST", `/lane-shares/links/${tokenOf(link.url)}/join`, {})).status).toBe(201);
    const invited = await invite("knocker@example.com");
    expect([invited.status, invited.body.grant.state, invited.body.grant.receiverUserId, invited.body.emailSent])
      .toEqual([201, "active", KNOCKER, false]);
    expect(await openRequests()).toEqual([]);
    expect(data.rows("select state, result_grant_id from lane_share_requests where requester_user_id = ?", KNOCKER))
      .toEqual([{ state: "approved", result_grant_id: invited.body.grant.id }]);
    expect((await hostRead()).grants.map((grant) => [grant.id, grant.receiverUserId, grant.state]))
      .toEqual([[invited.body.grant.id, KNOCKER, "active"]]);
  });

  it("accepts a pending invite when its invitee knocks, instead of opening a second ask", async () => {
    const link = await makeLink("knock");
    const invited = await invite("knocker@example.com");
    expect(invited.body.grant.state).toBe("pending");
    const joined = await send(KNOCKER, "POST", `/lane-shares/links/${tokenOf(link.url)}/join`, {});
    const join = await joined.json() as LaneShareLinkJoinResponse;
    expect([joined.status, join.outcome, join.outcome === "joined" ? join.grant.id : null]).toEqual([201, "joined", invited.body.grant.id]);
    expect(await openRequests()).toEqual([]);
    // Someone the invite doesn't name still only asks.
    const other = await (await send(SECOND, "POST", `/lane-shares/links/${tokenOf(link.url)}/join`, {})).json() as LaneShareLinkJoinResponse;
    expect(other.outcome).toBe("requested");
  });

  it("closes the person's open knock when the owner removes their invite", async () => {
    const invited = await invite("knocker@example.com");
    // A knock left over from before invites and knocks met (the live duplicate).
    data.exec(`insert into lane_share_requests (id, kind, giver_user_id, machine_key, repo_key, lane_id, requester_user_id,
      requester_email, state, created_at, updated_at) values (?, 'join', ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
    `lr_${"a".repeat(32)}`, GIVER, MACHINE, LINK_BASE.repoKey, LANE, KNOCKER, "knocker@example.com", NOW, NOW);
    data.exec(`insert into lane_share_requests (id, kind, giver_user_id, machine_key, repo_key, lane_id, requester_user_id,
      requester_email, state, created_at, updated_at) values (?, 'join', ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
    `lr_${"b".repeat(32)}`, GIVER, MACHINE, LINK_BASE.repoKey, LANE, SECOND, "second@example.com", NOW, NOW);
    expect((await send(GIVER, "POST", `/lane-shares/${invited.body.grant.id}/revoke`)).status).toBe(200);
    expect((await openRequests()).map((request) => request.requesterUserId)).toEqual([SECOND]);
  });

  it("tells only the owner which lane and computer a link opens", async () => {
    const link = await makeLink("knock");
    const visit = async (caller: string) =>
      (await (await send(caller, "GET", `/lane-shares/links/${tokenOf(link.url)}`)).json()) as LaneShareLinkVisitResponse;
    const owner = await visit(GIVER);
    expect([owner.isOwner, owner.ownerLaneId, owner.ownerMachineKey]).toEqual([true, LANE, MACHINE]);
    const visitor = await visit(KNOCKER);
    expect([visitor.isOwner, visitor.ownerLaneId ?? null, visitor.ownerMachineKey ?? null]).toEqual([false, null, null]);
  });

  it("refuses to fulfill a knock with a removed email or probe a cached secondary email", async () => {
    const link = await makeLink("knock");
    expect((await send(KNOCKER, "POST", `/lane-shares/links/${tokenOf(link.url)}/join`, {})).status).toBe(201);
    // Secondary address in cache must not be probed by the owner to activate or close the knock.
    data.exec(
      "insert into lane_share_clerk_cache (user_id, verified_emails_json, display_name, updated_at) values (?, ?, ?, ?)",
      KNOCKER, JSON.stringify(["knocker@example.com", "private-alt@example.com"]), "Kim", NOW,
    );
    const secondary = await invite("private-alt@example.com");
    expect([secondary.status, secondary.body.grant.state, secondary.body.grant.receiverUserId]).toEqual([201, "pending", null]);
    expect((await openRequests()).map((request) => request.requesterUserId)).toEqual([KNOCKER]);

    // If the knocker later removes their recorded email from Clerk, inviting that email stays pending (fail closed).
    const original = USERS[KNOCKER]!.email;
    USERS[KNOCKER]!.email = "moved@example.com";
    clock = NOW + 2 * 60_000;
    try {
      const stale = await invite(original);
      expect([stale.status, stale.body.grant.state, stale.body.grant.receiverUserId]).toEqual([201, "pending", null]);
    } finally {
      USERS[KNOCKER]!.email = original;
    }
  });

  it("verifies GitHub numeric id before closing a knock on GitHub invite revoke", async () => {
    const invited = await (await send(GIVER, "POST", "/lane-shares", {
      receiverGithub: { id: "999", login: "kimk" }, ...LINK_BASE, preset: "comment", risk: "low",
    })).json() as { grant: LaneShareGiverView };
    expect(invited.grant.state).toBe("pending");
    // KNOCKER currently has GitHub id 555 with login "kimk" — different numeric id than the invited 999.
    data.exec(`insert into lane_share_requests (id, kind, giver_user_id, machine_key, repo_key, lane_id, requester_user_id,
      requester_github_login, state, created_at, updated_at) values (?, 'join', ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
    `lr_${"c".repeat(32)}`, GIVER, MACHINE, LINK_BASE.repoKey, LANE, KNOCKER, "kimk", NOW, NOW);
    expect((await send(GIVER, "POST", `/lane-shares/${invited.grant.id}/revoke`)).status).toBe(200);
    // Different GitHub user must NOT be denied or put on 24h cooldown.
    expect((await openRequests()).map((request) => request.requesterUserId)).toEqual([KNOCKER]);
  });

  it("notifies the guest account asynchronously via waitUntil on direct invite, knock approval, and degrades silently on relay failure", async () => {
    const pushed: Array<{ url: string; auth: string | null; body: Record<string, unknown> }> = [];
    let failPush = false;
    let releasePush: (() => void) | null = null;
    let pushGate: Promise<void> | null = null;
    const armPushGate = () => {
      pushGate = new Promise<void>((resolve) => {
        releasePush = resolve;
      });
    };
    const openPushGate = () => {
      const release = releasePush;
      releasePush = null;
      pushGate = null;
      release?.();
    };
    Object.assign(env, {
      PUSH_RELAY_URL: "https://relay.test",
      DIRECTORY_AUTH_SECRET: "dir-secret",
      ACTIVITY_RELAY: {
        fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
          if (pushGate) await pushGate;
          if (failPush) throw new Error("relay down");
          const headers = new Headers(init?.headers);
          pushed.push({
            url: String(input),
            auth: headers.get("x-ade-directory-auth"),
            body: JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>,
          });
          return new Response(JSON.stringify({ ok: true, delivered: 1 }), { status: 200 });
        },
      },
    });

    // 1. Direct invite to an existing verified DAEX account returns without waiting on Clerk/push-relay.
    armPushGate();
    const directRes = await send(GIVER, "POST", "/lane-shares", {
      receiverEmail: USERS[SECOND]!.email,
      ...LINK_BASE,
      preset: "watch",
      risk: "low",
    });
    expect(directRes.status).toBe(201);
    const directGrant = ((await directRes.json()) as { grant: LaneShareGiverView }).grant;
    expect(pendingBackground).toHaveLength(1);
    expect(pushed).toHaveLength(0);
    openPushGate();
    await flushBackground();
    expect(pushed).toHaveLength(1);
    expect(pushed[0]).toEqual({
      url: `https://relay.test/directory/accounts/${encodeURIComponent(SECOND)}/notify`,
      auth: "dir-secret",
      body: {
        title: "Shared lane invite",
        body: "Someone shared a lane with you. Open DAEX to view.",
        deepLink: `daex://lane-share/${directGrant.id}`,
        kind: "needs_you",
      },
    });
    expect(JSON.stringify(pushed[0]!.body)).not.toContain(LINK_BASE.laneLabel);

    // 2. Approving a guest's knock request returns before push-relay completes.
    const link = await makeLink("knock");
    const joinRes = await send(KNOCKER, "POST", `/lane-shares/links/${tokenOf(link.url)}/join`, {});
    expect(joinRes.status).toBe(201);
    const joined = (await joinRes.json()) as Extract<LaneShareLinkJoinResponse, { outcome: "requested" }>;
    armPushGate();
    const approveRes = await send(GIVER, "POST", `/lane-shares/requests/${joined.request.id}/approve`, { machineKey: MACHINE });
    expect(approveRes.status).toBe(200);
    const approved = (await approveRes.json()) as LaneShareRequestDecision;
    expect(pendingBackground).toHaveLength(1);
    expect(pushed).toHaveLength(1);
    openPushGate();
    await flushBackground();
    expect(pushed).toHaveLength(2);
    expect(pushed[1]).toEqual({
      url: `https://relay.test/directory/accounts/${encodeURIComponent(KNOCKER)}/notify`,
      auth: "dir-secret",
      body: {
        title: "Lane access approved",
        body: "Open DAEX to view this shared lane.",
        deepLink: `daex://lane-share/${approved.grant!.id}`,
        kind: "needs_you",
      },
    });
    expect(JSON.stringify(pushed[1]!.body)).not.toContain(LINK_BASE.laneLabel);

    // 3. Push relay failure never breaks invite creation or leaks rejections into waitUntil.
    failPush = true;
    const degraded = await send(GIVER, "POST", "/lane-shares", {
      receiverEmail: USERS[GITHUB_GUEST]!.email,
      ...LINK_BASE,
      preset: "watch",
      risk: "low",
    });
    expect(degraded.status).toBe(201);
    await expect(flushBackground()).resolves.toBeUndefined();
  });
});
