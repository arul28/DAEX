/**
 * DAEX Verify on the relay: what it posts at GitHub with the App's key, and what it passes on.
 * A review that is posted twice, on the wrong commit, or over somebody else's comment can't be taken
 * back, so those are the contracts, and that a missing "Checks: write" does not stop it.
 */
import { generateKeyPairSync } from "node:crypto";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { handleRequest, type RelayEnv } from "../src/relay";
import { forgetQuietVerifyReposForTests, forwardVerifyEvent, verifyEventOf } from "../src/verifyGithub";
import { formatVerifyMarker } from "../../desktop/src/shared/verify/verifyGithubFormat";
import { defaultVerifyRepoConfig, pendingVerifySteps, type VerifyFinding, type VerifyPublishResult, type VerifyRun } from "../../desktop/src/shared/verify/verifyTypes";
import { sqliteD1 } from "./sqliteD1";

const HEAD = "a".repeat(40);
const KEY = generateKeyPairSync("rsa", { modulusLength: 2048 }).privateKey.export({ type: "pkcs8", format: "pem" }) as string;
const run: VerifyRun = {
  id: "run-2", repo: "Kite/App", prNumber: 7, prTitle: "Change", prUrl: "", author: "ada", isFork: false, headSha: HEAD, baseSha: "0".repeat(40), headRef: "feature", baseRef: "main",
  trigger: "push", status: "running", steps: pendingVerifySteps(), chats: [], target: { kind: "own_machine", machineKey: "m" }, machineKey: "m", laneId: null,
  rechecks: [{ findingId: "old", status: "fixed" }], publish: null, creditsMilli: 0, error: null, supersededBy: null, createdAt: 0, startedAt: 0, endedAt: null, updatedAt: 0,
};
const finding = (id: string, line: number): VerifyFinding => ({ id, tier: "PROVEN", severity: "high", file: "src/a.ts", line, inDiff: true, title: `Bug ${id}`, explanation: "Why." });
const marked = (id: string) => `${formatVerifyMarker({ kind: "finding", runId: "run-1", sha: HEAD, findingId: id, tier: "PROVEN", severity: "high" })}\n\ntext`;
const summaryMark = formatVerifyMarker({ kind: "summary", runId: "run-1", sha: HEAD });
const APP = { __typename: "Bot", login: "daex-for-github" };

let env: RelayEnv;
let checks: string;
let head: string;
let threads: Array<{ id: string; isResolved: boolean; body: string; author: { __typename: string; login: string } }>;
let comments: object[];
let sent: Array<{ method: string; path: string; body: Record<string, any> }>;
const posts = (path: RegExp) => sent.filter((entry) => entry.method !== "GET" && path.test(entry.path));

beforeEach(() => {
  forgetQuietVerifyReposForTests();
  const sql = sqliteD1();
  sql.exec(`insert into github_app_repositories (repository_key, repository_full_name, owner, name, installation_id, installed, last_seen_at, source_event) values ('kite/app', 'Kite/App', 'Kite', 'App', 5, 1, '', '')`);
  env = { DB: sql.DB, GITHUB_APP_ID: "1", GITHUB_APP_PRIVATE_KEY: KEY, CLOUD_EVENT_WAKE_SECRET: "s" } as unknown as RelayEnv;
  [checks, head, sent, comments] = ["write", HEAD, [], []];
  threads = [{ id: "T-old", isResolved: false, body: marked("old"), author: APP }];
  vi.stubGlobal("fetch", async (input: string, init: RequestInit) => {
    const { pathname } = new URL(input);
    const method = init.method ?? "GET";
    const body = init.body ? JSON.parse(String(init.body)) as Record<string, any> : {};
    sent.push({ method, path: pathname, body });
    if (pathname.endsWith("/access_tokens")) return Response.json({ token: "t", permissions: { checks } });
    if (pathname === "/graphql") {
      if (String(body.query).startsWith("mutation")) return Response.json({ data: { resolveReviewThread: { thread: { id: body.variables.id } } } });
      const nodes = threads.map(({ body: text, author, ...thread }) => ({ ...thread, resolvedBy: null, comments: { nodes: [{ body: text, author }] } }));
      return Response.json({ data: { repository: { pullRequest: { reviewThreads: { pageInfo: { hasNextPage: false, endCursor: null }, nodes } } } } });
    }
    if (pathname.endsWith("/pulls/7")) return Response.json({ state: "open", head: { sha: head, ref: "feature", repo: { full_name: "Kite/App" } }, base: { sha: "0".repeat(40), ref: "main", repo: { full_name: "Kite/App" } } });
    if (pathname.endsWith("/files")) return Response.json([{ filename: "src/a.ts", patch: "@@ -1,2 +1,3 @@\n one\n+two\n three" }]);
    if (pathname.endsWith("/reviews")) {
      threads.push(...(body.comments as Array<{ body: string }>).map((comment, at) => ({ id: `T-new-${at}`, isResolved: false, body: comment.body, author: APP })));
      return Response.json({ id: 1 });
    }
    if (pathname.endsWith("/issues/7/comments") && method === "GET") return Response.json(comments);
    if (pathname.endsWith("/permission")) return Response.json({ permission: pathname.includes("/reader/") ? "read" : "write" });
    if (pathname.endsWith("/check-runs") && method === "GET") return Response.json({ check_runs: [] });
    if (pathname.endsWith("/check-runs")) return checks === "gone" ? new Response("{}", { status: 403 }) : Response.json({ id: 9 });
    return Response.json({ id: 44 });
  });
});
afterEach(() => { vi.unstubAllGlobals(); });

const publish = async (findings: VerifyFinding[], secret = "s") => await handleRequest(new Request("https://relay.test/github/verify/publish", {
  method: "POST", headers: { "x-ade-event-wake-secret": secret }, body: JSON.stringify({ run, findings, fixedEarlier: ["older", "new"], config: defaultVerifyRepoConfig(), runLink: "https://daex.test/open?type=verify&run=run-2" }),
}), env);

it("posts for a directory with the shared secret only", async () => {
  expect((await publish([], "wrong")).status).toBe(404);
  expect(sent).toEqual([]);
});

it("writes nothing more once the directory may have let the next review be posted", async () => {
  const answer = globalThis.fetch;
  const startedAt = Date.now();
  vi.stubGlobal("fetch", async (input: string, init: RequestInit) => {
    if (input.endsWith("/graphql")) vi.spyOn(Date, "now").mockReturnValue(startedAt + 101_000);
    return await answer(input, init);
  });
  try {
    expect((await publish([finding("new", 2)])).status).toBe(502);
  } finally {
    vi.restoreAllMocks();
  }
  expect(posts(/reviews|comments|check-runs/)).toEqual([]);
});

it("puts a bug on its line, the rest in the one summary, and resolves what is fixed", async () => {
  comments = [
    { id: 30, body: summaryMark, user: { login: "daex-for-github[bot]", type: "Bot" } },
    // Somebody copied the marker into a comment of their own: it is never written over.
    { id: 31, body: summaryMark, user: { login: "mallory", type: "User" } },
  ];
  // Fixed in an earlier review that never got to GitHub.
  threads.push({ id: "T-older", isResolved: false, body: marked("older"), author: APP });
  threads.push({ id: "T-fake", isResolved: false, body: marked("old"), author: { __typename: "User", login: "mallory" } });
  const { outcome, threads: known } = await (await publish([finding("new", 2), finding("far", 90)])).json() as VerifyPublishResult;
  expect(outcome).toMatchObject({ checkRunId: 9, checksPermissionMissing: false, summaryCommentId: 44, inlineCount: 1, resolvedThreadCount: 2 });
  expect(posts(/\/reviews$/)[0]!.body).toMatchObject({ commit_id: HEAD, event: "COMMENT", comments: [{ path: "src/a.ts", line: 2, side: "RIGHT" }] });
  expect(posts(/\/issues\/comments\/30$/)[0]!.body.body).toContain("Bug far");
  expect(posts(/^\/graphql$/).filter((entry) => String(entry.body.query).startsWith("mutation")).map((entry) => entry.body.variables.id)).toEqual(["T-old", "T-older"]);
  expect(known).toContainEqual({ findingId: "new", threadId: "T-new-0" });
  // Asked again, as after a lost answer: the bug has its thread already.
  sent = [];
  expect((await publish([finding("new", 2)])).status).toBe(200);
  expect(posts(/\/reviews$/)).toEqual([]);
});

it.each(["read", "gone"])("posts the review without the check when the App may not write checks (%s)", async (permission) => {
  checks = permission;
  const { outcome } = await (await publish([finding("new", 2)])).json() as VerifyPublishResult;
  expect(outcome).toMatchObject({ checksPermissionMissing: true, checkRunId: null, inlineCount: 1 });
});

it("posts nothing when the pull request has moved on", async () => {
  head = "b".repeat(40);
  const { outcome } = await (await publish([finding("new", 2)])).json() as VerifyPublishResult;
  expect(outcome.stale).toBe(true);
  expect(posts(/reviews|comments|check-runs/)).toEqual([]);
});

const comment = (body: string, login = "ada", association = "MEMBER") => ({
  action: "created", repository: { full_name: "Kite/App" }, issue: { number: 7, state: "open", pull_request: {} }, comment: { body, author_association: association, user: { login, type: "User" } },
});

it("starts a review by comment only for someone who can push", async () => {
  expect(verifyEventOf("issue_comment", "d", comment("> @daex verify"))).toBeNull();
  expect(verifyEventOf("issue_comment", "d", comment("@daex verify", "eve", "NONE"))).toBeNull();
  const told: Array<{ headSha: string; isFork: boolean }> = [];
  env.ACCOUNT_DIRECTORY = { fetch: (async (_url: string, init: RequestInit) => {
    const event = JSON.parse(String(init.body)) as { headSha: string; isFork: boolean };
    told.push(event);
    return Response.json(event.headSha ? { enabled: true, runId: "r" } : { enabled: true, needsPull: true });
  }) as unknown as typeof fetch };
  await forwardVerifyEvent(env, "issue_comment", "d", comment("please\n@daex verify", "reader"));
  // The first question carries no commit, and says "fork" until GitHub has answered.
  expect(told).toMatchObject([{ headSha: "", isFork: true }]);
  await forwardVerifyEvent(env, "issue_comment", "d", comment("@daex verify"));
  expect(told.at(-1)).toMatchObject({ headSha: HEAD, isFork: false });
});

it("mints single-repo contents:read tokens only with the shared secret, revokes over-privileged tokens fail-closed, and revokes on demand", async () => {
  // Unauthorized caller cannot mint or revoke.
  const unauth = await handleRequest(new Request("https://relay.test/github/verify/read-token", {
    method: "POST", headers: { "x-ade-event-wake-secret": "wrong" }, body: JSON.stringify({ repo: "Kite/App" }),
  }), env);
  expect(unauth.status).toBe(404);
  expect(sent).toEqual([]);

  // Authorized mint requests strictly single-repo contents: read and returns Cache-Control: no-store.
  const origFetch = globalThis.fetch;
  let returnedPermissions: Record<string, string> = { contents: "read", metadata: "read" };
  let revokedHeaders: string[] = [];
  const fakeReadTok = ["ghs", "scoped", "read", "only", "1234567890"].join("_");
  const fakeRevokeTok = ["ghs", "explicit", "revoke", "9876543210"].join("_");
  vi.stubGlobal("fetch", async (input: string, init: RequestInit) => {
    const { pathname } = new URL(input);
    const method = init.method ?? "GET";
    if (pathname.endsWith("/access_tokens")) {
      sent.push({ method, path: pathname, body: JSON.parse(String(init.body ?? "{}")) as Record<string, any> });
      return Response.json({ token: fakeReadTok, expires_at: "2027-01-02T13:00:00Z", permissions: returnedPermissions });
    }
    if (pathname === "/installation/token" && method === "DELETE") {
      revokedHeaders.push(new Headers(init.headers).get("authorization") ?? "");
      return new Response(null, { status: 204 });
    }
    return await origFetch(input, init);
  });

  const minted = await handleRequest(new Request("https://relay.test/github/verify/read-token", {
    method: "POST", headers: { "x-ade-event-wake-secret": "s" }, body: JSON.stringify({ repo: "Kite/App" }),
  }), env);
  expect(minted.status).toBe(200);
  expect(minted.headers.get("cache-control")).toBe("no-store");
  expect(await minted.json()).toMatchObject({
    token: fakeReadTok,
    permissions: { contents: "read" },
  });
  expect(sent.at(-1)?.body).toEqual({ repositories: ["App"], permissions: { contents: "read" } });

  // Fail-closed: if GitHub returns any unexpected/write permission, relay immediately revokes the token and answers 502.
  returnedPermissions = { contents: "write" };
  const overPriv = await handleRequest(new Request("https://relay.test/github/verify/read-token", {
    method: "POST", headers: { "x-ade-event-wake-secret": "s" }, body: JSON.stringify({ repo: "Kite/App" }),
  }), env);
  expect(overPriv.status).toBe(502);
  expect(revokedHeaders).toEqual([`Bearer ${fakeReadTok}`]);

  // Explicit revoke endpoint deletes the installation token on GitHub.
  const revoked = await handleRequest(new Request("https://relay.test/github/verify/revoke-token", {
    method: "POST", headers: { "x-ade-event-wake-secret": "s" }, body: JSON.stringify({ token: fakeRevokeTok }),
  }), env);
  expect(revoked.status).toBe(200);
  expect(await revoked.json()).toEqual({ ok: true, revoked: true });
  expect(revokedHeaders).toContain(`Bearer ${fakeRevokeTok}`);
});
