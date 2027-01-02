/**
 * Contract tests for the Zero-Token Disposable DAEX Cloud Verify Runner + Shared Snapshot Piggyback.
 *
 * Covers the non-negotiable security, isolation, snapshot-hygiene, billing, concurrency, and
 * cleanup invariants via public seams against real SQLite D1 migrations:
 * 1. Zero-token hydration invariant (no personal GitHub token, no vault, no launch join, no AI keys).
 * 2. Short-lived single-repo read-only GitHub token minted per fetch and revoked in `finally` BEFORE scripts run.
 * 3. Fork-PR zero-secret isolation & secret stripping.
 * 4. Clean-`main`-only shared snapshot piggyback (eager CoW fork BEFORE `untrusted_code_seen = 1`, `snapshotHealth` states, never refreshes from PR branch or `POST /cloud/snapshots/refresh`).
 * 5. Minute-cron orphan Verify box reaper (D1-tracked + leaked Agent 37 boxes + leaked NoMac sessions + persistent computer protection).
 * 6. Full non-ad credit metering (Small = 5 cr/hr on EVERY plan, never free, atomic `cloud_accounts.used_milli` settlement with zero double-billing, credit exhaustion refusal).
 * 7. Concurrent cancel + provision & cancel + destroy races (zero leaked boxes).
 * 8. Monthly credit cap, `timeCapMinutes` hard cutoff, offline personal machine Cloud fallback, and Cloud Mac path routing.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { deleteCloudAccount } from "../src/cloud/accountDeletion";
import { forgetNotBlocked } from "../src/cloud/blocks";
import { CLOUD_REPO_SNAPSHOT_METADATA, CLOUD_SNAPSHOT_ENV, type CloudInstance } from "../src/cloud/contract";
import { runCloudMinuteCron } from "../src/cloud/cron";
import { runCloudJobs, type CloudJobDeps } from "../src/cloud/jobs";
import { SMALL_NO_CARDS_RATE_MILLI } from "../src/cloud/plans";
import { CloudProviderError, type CloudCreateInput, type CloudProvider } from "../src/cloud/provider";
import { enqueueRepoSnapshotForComputer, refreshSnapshotFromVerify } from "../src/cloud/repoSnapshots";
import { deleteEphemeralInstance } from "../src/cloud/repoSnapshotJob";
import { blockAccount } from "../src/cloud/safety";
import { applyCloudPlanChange, loadAccount, type CloudEnv } from "../src/cloud/store";
import {
  handleVerifyEvent,
  publishVerifyRunForCaller,
  reportVerifySnapshotForCaller,
  routeVerify,
  updateVerifyRunForCaller,
  type VerifyEnv,
} from "../src/cloud/verify";
import {
  OWN_MACHINE_FALLBACK_GRACE_MS,
  VERIFY_RUNNER_METADATA_KEY,
  VERIFY_RUN_ID_METADATA_KEY,
  VERIFY_ZERO_TOKEN_METADATA_KEY,
  VerifyTokenRevokeError,
  VerifyZeroTokenViolationError,
  assertZeroTokenVerifyEnv,
  buildIsolatedVerifyRunScript,
  buildPrCheckoutScript,
  buildPrFetchScript,
  buildZeroTokenPreludeScript,
  handleVerifyRunnerRequest,
  stripVerifySecrets,
  sweepOrphanVerifyRunners,
  withVerifyReadOnlyToken,
  type VerifyCloudRunnerDeps,
} from "../src/cloud/verifyCloudRunner";
import { verifyCreditsMilli } from "../src/cloud/verifyCredits";
import type { VerifyIngressEvent, VerifyRun, VerifyRunDetail } from "../../desktop/src/shared/verify/verifyTypes";
import { sqliteD1 } from "./sqliteD1";

vi.mock("@sentry/cloudflare", () => ({
  captureMessage: vi.fn(),
  captureException: vi.fn(),
}));

vi.mock("../src/githubApp/grants", async (original) => ({
  ...await original<typeof import("../src/githubApp/grants")>(),
  githubAppRuntime: async () => ({ config: { apiBase: "https://api.github.test" } }),
  serveToken: async (_rt: unknown, userId: string) => ({ kind: "token", token: { accessToken: userId } }),
}));

const NOW = Date.UTC(2027, 0, 2, 12, 0, 0);
const MINUTE = 60_000;
const sha = (digit: string) => digit.repeat(40);

type FakeProviderState = {
  creates: CloudCreateInput[];
  forks: Array<{ sourceId: string; id: string; metadata?: Record<string, string> }>;
  execs: Array<{ id: string; command: string }>;
  deletes: string[];
  instances: Map<string, CloudInstance>;
  nextId: number;
  onCreate?: (input: CloudCreateInput) => Promise<void> | void;
  onExec?: (id: string, command: string) => { exitCode: number; stdout: string; stderr: string } | Promise<{ exitCode: number; stdout: string; stderr: string }>;
  failDeleteOnceIds?: Set<string>;
  failTemplateNotFoundOnce?: string;
};

function makeFakeProvider(state: FakeProviderState): CloudProvider {
  const mkInstance = (id: string, input: Partial<CloudCreateInput>, createdSec: number): CloudInstance => ({
    id,
    name: input.name ?? id,
    status: "running",
    template: input.template ?? "ade@170",
    type: input.type ?? "default",
    region: input.region ?? "iad",
    resources: input.resources ?? { cpu: 2, memory: 4, disk: 4 },
    url: null,
    publicPorts: [],
    metadata: input.metadata ?? {},
    created: createdSec,
    pastDue: false,
    statusReason: null,
    autoSleep: false,
    idleTimeoutSeconds: null,
  });

  return {
    listInstances: async () => [...state.instances.values()],
    getInstance: async (id: string) => {
      const found = state.instances.get(id);
      if (!found) throw new CloudProviderError("Not found", "not_found", 404, "get_instance");
      return found;
    },
    createInstance: async (input: CloudCreateInput) => {
      state.creates.push(input);
      if (state.onCreate) await state.onCreate(input);
      if (state.failTemplateNotFoundOnce && input.template === state.failTemplateNotFoundOnce) {
        state.failTemplateNotFoundOnce = undefined;
        throw new CloudProviderError("Template not found", "not_found", 404, "create_instance");
      }
      const id = `vinst-${++state.nextId}`;
      const inst = mkInstance(id, input, Math.floor(NOW / 1000));
      state.instances.set(id, inst);
      return inst;
    },
    deleteInstance: async (id: string) => {
      if (state.failDeleteOnceIds?.has(id)) {
        state.failDeleteOnceIds.delete(id);
        throw new CloudProviderError("Busy", "try_again", 503);
      }
      state.deletes.push(id);
      state.instances.delete(id);
    },
    exec: async (id: string, command: string) => {
      state.execs.push({ id, command });
      if (state.onExec) return await state.onExec(id, command);
      if (command.includes("DAEX_VERIFY_ZERO_TOKEN_OK=1")) {
        return { exitCode: 0, stdout: "DAEX_VERIFY_ZERO_TOKEN_OK=1\n", stderr: "" };
      }
      if (command.includes("DAEX_VERIFY_CLEAN_HEAD=")) {
        return {
          exitCode: 0,
          stdout: `DAEX_VERIFY_CLEAN_HEAD=${sha("1")}\nDAEX_VERIFY_COMMITS_BEHIND=5\nDAEX_VERIFY_LOCKFILE_HASH=lock-hash-v2\nDAEX_VERIFY_CLEAN_TREE=1\n`,
          stderr: "",
        };
      }
      if (command.includes("DAEX_VERIFY_CLEAN_INSTALL_OK=1")) {
        return { exitCode: 0, stdout: "DAEX_VERIFY_POST_INSTALL_CLEAN=1\nDAEX_VERIFY_CLEAN_INSTALL_OK=1\n", stderr: "" };
      }
      if (command.includes("DAEX_VERIFY_PR_FETCHED=")) {
        const expected = /EXPECTED_SHA='([a-f0-9]{40})'/.exec(command)?.[1] ?? sha("a");
        return { exitCode: 0, stdout: `DAEX_VERIFY_PR_FETCHED=${expected}\n`, stderr: "" };
      }
      if (command.includes("DAEX_VERIFY_PR_CHECKOUT=")) {
        return {
          exitCode: 0,
          stdout: command.includes("fork_skipped") ? "DAEX_VERIFY_PR_CHECKOUT=fork_skipped\n" : "DAEX_VERIFY_PR_CHECKOUT=ok\n",
          stderr: "",
        };
      }
      return { exitCode: 0, stdout: "DAEX_VERIFY_ISOLATED_RUN_OK=1\n", stderr: "" };
    },
    forkInstance: async (sourceId: string, input?: { name?: string; metadata?: Record<string, string> }) => {
      const id = `fork-${++state.nextId}`;
      state.forks.push({ sourceId, id, metadata: input?.metadata });
      const inst = mkInstance(id, { name: input?.name ?? id, metadata: input?.metadata ?? {} }, Math.floor(NOW / 1000));
      state.instances.set(id, inst);
      return inst;
    },
    snapshotInstance: async (_id: string, name: string) => ({
      name,
      status: "ready",
      revision: 2,
      snapshotId: `snap-${name}`,
      sizeBytes: 1024 * 1024 * 500,
      stored: { bytes: 1024 * 1024 * 500, unsized: 0 },
      created: Math.floor(NOW / 1000),
      updated: Math.floor(NOW / 1000),
    }),
    getTemplate: async (name: string) => ({
      name,
      status: "ready",
      revision: 2,
      snapshotId: `snap-${name}`,
      sizeBytes: 1024 * 1024 * 500,
      stored: { bytes: 1024 * 1024 * 500, unsized: 0 },
      created: Math.floor(NOW / 1000),
      updated: Math.floor(NOW / 1000),
    }),
    deleteTemplate: async () => undefined,
  } as unknown as CloudProvider;
}

let sql: ReturnType<typeof sqliteD1>;
let env: VerifyEnv;
let state: FakeProviderState;
let provider: CloudProvider;
let mintedTokens: string[];
let revokedTokens: string[];
let eventTimeline: string[];
let nomacCalls: Array<{ method: string; path: string; body?: unknown }>;
let nomacSessions: Map<string, { id: string; state: string; label: string; created_at: string }>;

function makeJobDeps(clock: () => number = () => NOW): CloudJobDeps {
  return {
    provider,
    clock,
    createComputer: async () => {
      throw new Error("Verify runners MUST NOT call createComputer");
    },
  };
}

function makeCloudDeps(clock: () => number = () => NOW): VerifyCloudRunnerDeps {
  return { provider, jobDeps: makeJobDeps(clock) };
}

const routeCall = async (method: string, path: string, body?: unknown, { user = "user_a", at = NOW, deps }: { user?: string; at?: number; deps?: VerifyCloudRunnerDeps } = {}) =>
  (await routeVerify(
    new Request(`https://account.test${path}`, { method, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }),
    path,
    env,
    user,
    at,
    (snapshotAt, repo, { environmentConfig }, lastRefreshAt) =>
      refreshSnapshotFromVerify(
        env,
        { userId: user, repo, at: snapshotAt, policy: environmentConfig.snapshotRefreshPolicy, lastRefreshAt, now: at },
        { provider, jobDeps: makeJobDeps(() => at), eagerFork: true },
      ),
    deps ?? makeCloudDeps(() => at),
  ))!;

const deliverEvent = async (extra: Partial<VerifyIngressEvent> = {}, at = NOW, deps?: VerifyCloudRunnerDeps) => {
  const payload: VerifyIngressEvent = {
    kind: "push",
    deliveryId: "deliv-1",
    repo: "kite/app",
    prNumber: 7,
    title: "Fix bug",
    author: "ada",
    authorIsBot: false,
    draft: false,
    isFork: false,
    headSha: sha("a"),
    baseSha: sha("0"),
    headRef: "feat",
    baseRef: "main",
    labels: [],
    pullUpdatedAt: at,
    ...extra,
  };
  return await handleVerifyEvent(
    new Request("https://account.test/cloud/internal/verify-event", {
      method: "POST",
      headers: { "x-ade-event-wake-secret": "s" },
      body: JSON.stringify(payload),
    }),
    env,
    at,
    deps ?? makeCloudDeps(() => at),
  );
};

async function driveJobs(maxTicks = 16, clock: () => number = () => NOW): Promise<void> {
  const deps = makeJobDeps(clock);
  for (let i = 0; i < maxTicks; i += 1) {
    // Advance next_at so waiting steps step synchronously in tests without sleeping.
    sql.exec(`update cloud_jobs set next_at = ${clock()} where state not in ('done', 'failed', 'cancelled') or step = 'undo'`);
    const ran = await runCloudJobs(env, deps);
    if (ran === 0) break;
  }
}

beforeEach(async () => {
  sql = sqliteD1();
  mintedTokens = [];
  revokedTokens = [];
  eventTimeline = [];
  nomacCalls = [];
  nomacSessions = new Map();
  state = {
    creates: [],
    forks: [],
    execs: [],
    deletes: [],
    instances: new Map(),
    nextId: 0,
  };
  provider = makeFakeProvider(state);

  sql.exec(`insert into machines (user_id, machine_key, last_seen_at) values ('user_a', 'mac-1', ${NOW})`);
  sql.exec(`insert into cloud_settings (key, value, updated_at) values
    ('template_version_stable', 'ade@170', ${NOW}),
    ('mac_template_drive_stable', 'adem:template:stable', ${NOW}),
    ('mac_computers', 'all', ${NOW})`);

  env = {
    DB: sql.DB,
    CLOUD_EVENT_WAKE_SECRET: "s",
    AGENT37_API_KEY: "test-a37-key",
    NOMAC_API_KEY: "test-nomac-key",
    MAC_COMPUTERS: "all",
    WEBHOOK_RELAY: {
      fetch: async (url: string, init?: RequestInit) => {
        const pathname = new URL(url).pathname;
        const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : {};
        if (pathname === "/github/verify/read-token") {
          const tok = ["ghs", "verify", "ro", String(mintedTokens.length + 1), "x".repeat(20)].join("_");
          mintedTokens.push(tok);
          eventTimeline.push(`mint:${tok}`);
          return Response.json({ token: tok, expiresAt: new Date(NOW + 3600_000).toISOString(), repo: body.repo, permissions: { contents: "read" } });
        }
        if (pathname === "/github/verify/revoke-token") {
          const tok = String(body.token ?? "");
          revokedTokens.push(tok);
          eventTimeline.push(`revoke:${tok}`);
          return Response.json({ revoked: true });
        }
        if (pathname === "/github/verify/publish") {
          return Response.json({
            outcome: { publishedAt: NOW, checkRunId: 1, checksPermissionMissing: false, summaryCommentId: 2, inlineCount: 0, resolvedThreadCount: 0 },
            threads: [],
          });
        }
        return new Response("{}", { status: 404 });
      },
    },
  } as unknown as VerifyEnv;

  vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
    const url = new URL(typeof input === "string" ? input : input.toString());
    const method = init?.method ?? "GET";
    if (url.hostname === "api.github.test") {
      if (/^\/repos\/kite\/app$/i.test(url.pathname)) {
        return Response.json({ full_name: "Kite/App", default_branch: "main", permissions: { push: true } });
      }
      return new Response("{}", { status: 404 });
    }
    if (url.pathname.startsWith("/api/v1/")) {
      const apiPath = url.pathname.slice("/api/v1".length);
      const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined;
      nomacCalls.push({ method, path: apiPath + url.search, body });
      if (method === "POST" && apiPath === "/mac/sessions") {
        const id = `msess-${nomacSessions.size + 1}`;
        const sess = { id, state: "ready", label: String(body?.label ?? ""), created_at: new Date(NOW).toISOString() };
        nomacSessions.set(id, sess);
        return Response.json({ session: sess });
      }
      if (method === "GET" && apiPath === "/mac/sessions") {
        return Response.json({ sessions: [...nomacSessions.values()] });
      }
      const getMatch = /^\/mac\/sessions\/([^/]+)$/.exec(apiPath);
      if (method === "GET" && getMatch) {
        const sess = nomacSessions.get(getMatch[1]!);
        return sess ? Response.json({ session: sess }) : new Response("{}", { status: 404 });
      }
      if (method === "DELETE" && getMatch) {
        nomacSessions.delete(getMatch[1]!);
        return new Response(null, { status: 204 });
      }
      const jobMatch = /^\/mac\/sessions\/([^/]+)\/jobs$/.exec(apiPath);
      if (method === "POST" && jobMatch) {
        const argv = (body?.argv as string[]) ?? [];
        const cmd = argv[2] ?? "";
        const res = await provider.exec(`macverify:${jobMatch[1]!}`, cmd);
        return Response.json({ job: { id: "j1", state: "done", exit_code: res.exitCode, stdout: res.stdout, stderr: res.stderr } });
      }
      return new Response("{}", { status: 404 });
    }
    return new Response("{}", { status: 404 });
  });

  await loadAccount(env, "user_a", NOW);
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Zero-Token Disposable Cloud Verify Runner", () => {
  it("enforces zero-token hydration invariant: never passes personal GitHub token, vault, launch join, or AI keys, and fails closed on leaks", async () => {
    // 1. Direct fail-closed assertions on forbidden env & metadata keys/values.
    const validEnv = { ADE_VERIFY_RUNNER: "1", ADE_VERIFY_ZERO_TOKEN: "1", ADE_VERIFY_RUN_ID: "run-1" };
    const validMeta = {
      [VERIFY_RUNNER_METADATA_KEY]: "1",
      [VERIFY_ZERO_TOKEN_METADATA_KEY]: "1",
      [VERIFY_RUN_ID_METADATA_KEY]: "run-1",
    };
    expect(() => assertZeroTokenVerifyEnv(validEnv, validMeta, "run-1")).not.toThrow();

    for (const forbiddenKey of [
      "ADE_LAUNCH_ID",
      "ADE_LAUNCH_JOIN",
      "GITHUB_TOKEN",
      "GH_TOKEN",
      "ADE_ACCOUNT_TOKEN",
      "ADE_VAULT_KEY",
      "OPENAI_API_KEY",
      "ANTHROPIC_API_KEY",
      "GEMINI_API_KEY",
      "CLAUDE_CODE_OAUTH_TOKEN",
    ]) {
      expect(() => assertZeroTokenVerifyEnv({ ...validEnv, [forbiddenKey]: "val" }, validMeta, "run-1"))
        .toThrow(VerifyZeroTokenViolationError);
    }
    expect(() => assertZeroTokenVerifyEnv(validEnv, { ...validMeta, ade_machine_key: "m1" }, "run-1"))
      .toThrow(VerifyZeroTokenViolationError);
    expect(() => assertZeroTokenVerifyEnv({ ...validEnv, ADE_VERIFY_IS_FORK: ["ghp", "1234567890abcdefghij"].join("_") }, validMeta, "run-1"))
      .toThrow(VerifyZeroTokenViolationError);

    // 2. End-to-end Cloud Verify provision: inspect createInstance payload & DB rows.
    const saved = await routeCall("PUT", "/cloud/verify/repos/Kite/App", {
      enabled: true,
      computeConfig: { target: { kind: "cloud", shape: { kind: "linux", size: "small" } } },
    });
    expect(saved.status).toBe(200);

    const ev = await deliverEvent();
    const { runId } = await ev.json() as { runId: string };
    expect(runId).toBeTruthy();

    await driveJobs(10);
    expect(state.creates).toHaveLength(1);
    const created = state.creates[0]!;
    expect(created.env).toEqual({
      ADE_VERIFY_RUNNER: "1",
      ADE_VERIFY_ZERO_TOKEN: "1",
      ADE_VERIFY_RUN_ID: runId,
      ADE_VERIFY_IS_FORK: "0",
    });
    expect(created.metadata).toMatchObject({
      [VERIFY_RUNNER_METADATA_KEY]: "1",
      [VERIFY_ZERO_TOKEN_METADATA_KEY]: "1",
      [VERIFY_RUN_ID_METADATA_KEY]: runId,
    });
    expect(created.metadata).not.toHaveProperty("ade_launch_id");
    expect(created.metadata).not.toHaveProperty("ade_machine_key");

    // Plaintext runnerToken MUST NEVER be persisted in cloud_jobs.facts_json (H5).
    const jobFacts = await env.DB.prepare("select facts_json from cloud_jobs where kind = 'verify_cloud_run'")
      .all<{ facts_json: string }>();
    for (const row of jobFacts.results ?? []) {
      expect(row.facts_json).not.toContain("runnerToken");
    }

    // Without a review driver (`DAEX_VERIFY_DRIVER_PID`), sandbox MUST fail cleanly — NEVER mark an unreviewed commit `completed`!
    const detail1 = await (await routeCall("GET", `/cloud/verify/runs/${runId}`)).json() as VerifyRunDetail;
    expect(detail1.run.status).toBe("failed");
    expect(detail1.run.error).toContain("review driver");

    // Verify box MUST NOT exist in `cloud_computers` (no persistent computer, no vault hydration).
    const computerCount = await env.DB.prepare("select count(*) as n from cloud_computers").first<{ n: number }>();
    expect(computerCount?.n).toBe(0);

    // Prelude script checks for personal credential files, ~/.daex, brain processes, and holds brain supervisor dormant.
    const preludeScript = buildZeroTokenPreludeScript();
    expect(preludeScript).toContain("brain.snapshot-hold");
    expect(preludeScript).toContain("github.token.v1");
    expect(preludeScript).toContain(".daex");
    expect(preludeScript).toContain("exit 42");

    // 3. If prelude detects a credential leak (exit 42), the run aborts immediately and destroys the box without fetching code.
    state.onExec = async (_id, command) => {
      if (command.includes("DAEX_VERIFY_ZERO_TOKEN_OK=1")) {
        return { exitCode: 42, stdout: "", stderr: "DAEX_VERIFY_ZERO_TOKEN_LEAK:path:/home/node/.ade/vault" };
      }
      throw new Error("Should NEVER fetch repo after prelude failure");
    };
    const ev2 = await deliverEvent({ prNumber: 8, headSha: sha("b") });
    const { runId: runId2 } = await ev2.json() as { runId: string };
    await driveJobs(6);
    const detail2 = await (await routeCall("GET", `/cloud/verify/runs/${runId2}`)).json() as VerifyRunDetail;
    expect(detail2.run.status).toBe("failed");
    expect(detail2.run.error).toContain("zero-token");
    expect(state.deletes.length).toBeGreaterThanOrEqual(1);
  });

  it("mints short-lived contents:read tokens per fetch and explicitly revokes them BEFORE install or PR scripts run (even on exec failure)", async () => {
    await routeCall("PUT", "/cloud/verify/repos/Kite/App", {
      enabled: true,
      computeConfig: { target: { kind: "cloud", shape: { kind: "linux", size: "small" } } },
      environmentConfig: {
        mode: "code_and_ui",
        bootRecipe: { install: ["npm ci"], start: null, smoke: ["npm test"], port: null },
      },
    });

    state.onExec = async (_id, command) => {
      if (command.includes("DAEX_VERIFY_ZERO_TOKEN_OK=1")) {
        eventTimeline.push("prelude");
        return { exitCode: 0, stdout: "DAEX_VERIFY_ZERO_TOKEN_OK=1\n", stderr: "" };
      }
      if (command.includes("DAEX_VERIFY_CLEAN_HEAD=")) {
        eventTimeline.push("fetch_base");
        // Token MUST only be placed in ephemeral GIT_CONFIG_GLOBAL with trap cleanup, never .git/config.
        expect(command).toContain("GIT_CONFIG_GLOBAL");
        expect(command).toContain("trap cleanup EXIT INT TERM");
        expect(command).toContain("--no-write-fetch-head");
        return {
          exitCode: 0,
          stdout: `DAEX_VERIFY_CLEAN_HEAD=${sha("1")}\nDAEX_VERIFY_COMMITS_BEHIND=3\nDAEX_VERIFY_LOCKFILE_HASH=lock-new\nDAEX_VERIFY_CLEAN_TREE=1\n`,
          stderr: "",
        };
      }
      if (command.includes("DAEX_VERIFY_CLEAN_INSTALL_OK=1")) {
        eventTimeline.push("clean_install");
        // Base fetch token MUST ALREADY BE REVOKED before `npm ci` runs!
        expect(revokedTokens).toHaveLength(1);
        return { exitCode: 0, stdout: "DAEX_VERIFY_POST_INSTALL_CLEAN=1\nDAEX_VERIFY_CLEAN_INSTALL_OK=1\n", stderr: "" };
      }
      if (command.includes("DAEX_VERIFY_PR_FETCHED=")) {
        eventTimeline.push("fetch_pr");
        // Fetch script MUST NEVER run git checkout while token exists (B5)!
        expect(command).not.toContain("checkout -q --detach");
        return { exitCode: 0, stdout: `DAEX_VERIFY_PR_FETCHED=${sha("a")}\n`, stderr: "" };
      }
      if (command.includes("DAEX_VERIFY_PR_CHECKOUT=")) {
        eventTimeline.push("pr_checkout");
        // PR fetch token MUST ALREADY BE REVOKED before hook-free PR checkout runs (B5)!
        expect(revokedTokens).toHaveLength(2);
        expect(command).toContain("core.hooksPath=/dev/null");
        return { exitCode: 0, stdout: "DAEX_VERIFY_PR_CHECKOUT=ok\n", stderr: "" };
      }
      if (command.includes("DAEX_VERIFY_ISOLATED_RUN_OK=1")) {
        eventTimeline.push("pr_exec");
        // PR fetch token MUST ALREADY BE REVOKED before untrusted PR smoke tests run!
        expect(revokedTokens).toHaveLength(2);
        return { exitCode: 0, stdout: "DAEX_VERIFY_ISOLATED_RUN_OK=1\n", stderr: "" };
      }
      return { exitCode: 0, stdout: "", stderr: "" };
    };

    await deliverEvent();
    await driveJobs(10);

    expect(mintedTokens).toHaveLength(2);
    expect(revokedTokens).toEqual(mintedTokens);
    // Strict ordering: mint1 -> fetch_base -> revoke1 -> clean_install -> mint2 -> fetch_pr -> revoke2 -> pr_checkout -> pr_exec.
    expect(eventTimeline.indexOf(`revoke:${mintedTokens[0]}`)).toBeLessThan(eventTimeline.indexOf("clean_install"));
    expect(eventTimeline.indexOf(`revoke:${mintedTokens[1]}`)).toBeLessThan(eventTimeline.indexOf("pr_checkout"));
    expect(eventTimeline.indexOf("pr_checkout")).toBeLessThan(eventTimeline.indexOf("pr_exec"));

    // Even when the callback throws, `withVerifyReadOnlyToken` ALWAYS revokes in `finally`.
    const beforeRevokes = revokedTokens.length;
    await expect(withVerifyReadOnlyToken(env, "Kite/App", async () => {
      throw new Error("boom during git fetch");
    })).rejects.toThrow("boom during git fetch");
    expect(revokedTokens.length).toBe(beforeRevokes + 1);

    // Fail-closed revocation (B5): if `/github/verify/revoke-token` fails (502), throw `VerifyTokenRevokeError` so code never runs with an unrevoked token.
    const unrevokedTok = ["ghs", "unrevoked", "test", "1234567890"].join("_");
    const failingRevokeEnv = {
      ...env,
      WEBHOOK_RELAY: {
        fetch: async (url: string) => {
          const pathname = new URL(url).pathname;
          if (pathname === "/github/verify/read-token") {
            return Response.json({ token: unrevokedTok, expiresAt: new Date(NOW + 3600_000).toISOString(), permissions: { contents: "read" } });
          }
          return new Response("bad gateway", { status: 502 });
        },
      },
    } as unknown as VerifyEnv;
    await expect(withVerifyReadOnlyToken(failingRevokeEnv, "Kite/App", async () => "ok"))
      .rejects.toBeInstanceOf(VerifyTokenRevokeError);
  });

  it("enforces strict fork-PR zero-secret isolation, never checks out fork code for execution, and strips secrets from outputs", async () => {
    // 1. Unit contract on isolated run builder: fork ALWAYS gets zero secrets & runsCode=false.
    const forkRun = buildIsolatedVerifyRunScript({
      repoDir: "/home/node/Projects/app",
      isFork: true,
      runsCode: true,
      bootRecipe: { install: ["npm ci"], start: null, smoke: ["npm test"], port: null },
      verifySecrets: { APP_API_KEY: "super-secret-value-999" },
    });
    expect(forkRun.runsUntrustedCode).toBe(false);
    expect(forkRun.injectedSecretNames).toEqual([]);
    expect(forkRun.script).not.toContain("super-secret-value-999");
    expect(forkRun.script).not.toContain("npm test");
    expect(forkRun.script).toContain("DAEX_VERIFY_MODE=code_only_no_secrets");

    // Trusted same-repo PR gets ONLY allowed Verify-scoped secrets and unsets all AI/GitHub auth env vars.
    const fakeDropGh = ["ghp", "must", "drop"].join("_");
    const trustedRun = buildIsolatedVerifyRunScript({
      repoDir: "/home/node/Projects/app",
      isFork: false,
      runsCode: true,
      bootRecipe: { install: [], start: null, smoke: ["npm test"], port: null },
      verifySecrets: { APP_API_KEY: "safe-app-secret", OPENAI_API_KEY: "sk-must-drop", GITHUB_TOKEN: fakeDropGh },
    });
    expect(trustedRun.runsUntrustedCode).toBe(true);
    expect(trustedRun.injectedSecretNames).toEqual(["APP_API_KEY"]);
    expect(trustedRun.script).toContain("su -s /bin/sh node");
    expect(trustedRun.script).toContain("unset GITHUB_TOKEN");
    expect(trustedRun.script).toContain("ANTHROPIC_API_KEY");
    expect(trustedRun.script).not.toContain("sk-must-drop");
    expect(trustedRun.script).not.toContain(fakeDropGh);

    // Fetch script never runs checkout; checkout script skips forks and disables git hooks/LFS.
    const prFetchScript = buildPrFetchScript({ repo: "Kite/App", runId: "run_1", prNumber: 7, headSha: sha("a"), readToken: ["ghs", "tok"].join("_") });
    expect(prFetchScript).not.toContain("checkout -q --detach");
    expect(buildPrCheckoutScript({ runId: "run_1", isFork: true, repoDir: "/home/node/Projects/app" })).toContain("fork_skipped");
    expect(buildPrCheckoutScript({ runId: "run_1", isFork: false, repoDir: "/home/node/Projects/app" })).toContain("core.hooksPath=/dev/null");

    // Secret stripping redacts raw, URL-encoded, base64, and token-shaped strings.
    const rawSecret = "my+secret/value=123";
    const fakeGhToken = ["ghs", "1234567890abcdefghijklmnop"].join("_");
    const fakeAiToken = ["sk", "ant", "1234567890abcdef"].join("-");
    const noisy = `raw=${rawSecret} url=${encodeURIComponent(rawSecret)} b64=${btoa(rawSecret)} tok=${fakeGhToken} ai=${fakeAiToken}`;
    const scrubbed = stripVerifySecrets(noisy, [rawSecret]);
    expect(scrubbed).not.toContain(rawSecret);
    expect(scrubbed).not.toContain(encodeURIComponent(rawSecret));
    expect(scrubbed).not.toContain(btoa(rawSecret));
    expect(scrubbed).not.toContain(fakeGhToken.slice(0, 14));
    expect(scrubbed).not.toContain(fakeAiToken.slice(0, 14));

    // 2. End-to-end fork PR with `forkPolicy: 'code_only_no_secrets'`: PR fetch does NOT checkout fork working tree and runs zero smoke commands.
    await routeCall("PUT", "/cloud/verify/repos/Kite/App", {
      enabled: true,
      filters: { forkPolicy: "code_only_no_secrets" },
      computeConfig: { target: { kind: "cloud", shape: { kind: "linux", size: "small" } } },
      environmentConfig: {
        mode: "code_and_ui",
        verifySecretNames: ["APP_API_KEY"],
        bootRecipe: { install: [], start: null, smoke: ["node dangerous-pr-script.js"], port: null },
      },
    });
    await deliverEvent({ isFork: true, headSha: sha("f") });
    await driveJobs(10);
    const prFetchCmd = state.execs.find((e) => e.command.includes("DAEX_VERIFY_PR_FETCHED="))?.command ?? "";
    expect(prFetchCmd).not.toContain("checkout -q --detach");
    const prCheckoutCmd = state.execs.find((e) => e.command.includes("DAEX_VERIFY_PR_CHECKOUT="))?.command ?? "";
    expect(prCheckoutCmd).toContain("fork_skipped");
    const execCmds = state.execs.map((e) => e.command).join("\n");
    expect(execCmds).not.toContain("dangerous-pr-script.js");
  });

  it("boots from shared scrubbed snapshot, performs synchronous clean-main piggyback fork BEFORE untrusted_code_seen flips to 1, and blocks all post-PR snapshot refreshes", async () => {
    // Seed an existing shared scrubbed repo snapshot for Kite/App.
    sql.exec(`insert into cloud_repo_snapshots (
      id, user_id, repo_key, setup_fingerprint, instance_type, region, channel,
      snapshot_name, revision, base_template_version, commit_sha, lockfile_fingerprint,
      disk_gb, status, last_used_at, created_at, updated_at
    ) values (
      'snap-shared-1', 'user_a', 'github.com/kite/app', '', 'default', 'iad', 'stable',
      'ade-rs-0123456789abcdef01234567', 1, 'ade@170', '${sha("0")}', 'lock-old',
      8, 'ready', ${NOW - 3600_000}, ${NOW - 7200_000}, ${NOW - 7200_000}
    )`);

    await routeCall("PUT", "/cloud/verify/repos/Kite/App", {
      enabled: true,
      computeConfig: { target: { kind: "cloud", shape: { kind: "linux", size: "small" } } },
      environmentConfig: {
        mode: "code_and_ui",
        snapshotRefreshPolicy: "piggyback_on_drift",
        bootRecipe: { install: ["npm ci"], start: null, smoke: [], port: null },
      },
    });

    // Track exact ordering of forkInstance vs PR fetch!
    let untrustedSeenAtFork: number | null = null;
    const origFork = provider.forkInstance.bind(provider);
    provider.forkInstance = async (sourceId, input) => {
      const row = await env.DB.prepare("select untrusted_code_seen from cloud_verify_runners where instance_id = ?").bind(sourceId).first<{ untrusted_code_seen: number }>();
      untrustedSeenAtFork = row?.untrusted_code_seen ?? null;
      eventTimeline.push("eager_fork");
      return await origFork(sourceId, input);
    };
    state.onExec = async (_id, command) => {
      if (command.includes("DAEX_VERIFY_ZERO_TOKEN_OK=1")) return { exitCode: 0, stdout: "DAEX_VERIFY_ZERO_TOKEN_OK=1\n", stderr: "" };
      if (command.includes("DAEX_VERIFY_CLEAN_HEAD=")) {
        return { exitCode: 0, stdout: `DAEX_VERIFY_CLEAN_HEAD=${sha("1")}\nDAEX_VERIFY_COMMITS_BEHIND=6\nDAEX_VERIFY_LOCKFILE_HASH=lock-v2\nDAEX_VERIFY_CLEAN_TREE=1\n`, stderr: "" };
      }
      if (command.includes("DAEX_VERIFY_CLEAN_INSTALL_OK=1")) return { exitCode: 0, stdout: "DAEX_VERIFY_POST_INSTALL_CLEAN=1\nDAEX_VERIFY_CLEAN_INSTALL_OK=1\n", stderr: "" };
      if (command.includes("DAEX_VERIFY_PR_FETCHED=")) {
        eventTimeline.push("pr_fetch");
        return { exitCode: 0, stdout: `DAEX_VERIFY_PR_FETCHED=${sha("a")}\n`, stderr: "" };
      }
      if (command.includes("DAEX_VERIFY_PR_CHECKOUT=")) return { exitCode: 0, stdout: "DAEX_VERIFY_PR_CHECKOUT=ok\n", stderr: "" };
      // Emit async driver PID so the live sandbox remains running while we assert post-PR snapshot refusals.
      return { exitCode: 0, stdout: "DAEX_VERIFY_DRIVER_PID=777\nDAEX_VERIFY_ISOLATED_RUN_OK=1\n", stderr: "" };
    };

    const { runId } = await (await deliverEvent()).json() as { runId: string };
    await driveJobs(10);

    // 1. Verify box booted from the shared scrubbed snapshot (`ade-rs-...`), carrying snapshot provenance metadata & env.
    expect(state.creates[0]!.template).toBe("ade-rs-0123456789abcdef01234567");
    expect(state.creates[0]!.metadata?.[CLOUD_REPO_SNAPSHOT_METADATA]).toBe("snap-shared-1");
    expect(state.creates[0]!.env?.[CLOUD_SNAPSHOT_ENV.used]).toBe("1");

    // 2. Synchronous CoW fork ran while `untrusted_code_seen === 0` AND strictly BEFORE PR fetch!
    expect(state.forks).toHaveLength(1);
    expect(untrustedSeenAtFork).toBe(0);
    expect(eventTimeline.indexOf("eager_fork")).toBeGreaterThan(-1);
    expect(eventTimeline.indexOf("eager_fork")).toBeLessThan(eventTimeline.indexOf("pr_fetch"));

    // 3. After `prepare_pr`, `untrusted_code_seen` is permanently 1 on the runner row.
    const runner = await env.DB.prepare("select instance_id, untrusted_code_seen, runner_token_hash from cloud_verify_runners where run_id = ?")
      .bind(runId).first<{ instance_id: string; untrusted_code_seen: number; runner_token_hash: string }>();
    expect(runner?.untrusted_code_seen).toBe(1);

    // 4. Snapshot refresh MUST be permanently refused once untrusted PR code touched disk (even if caller lies `untrustedCodeSeen: false`).
    const refusedAfterPr = await refreshSnapshotFromVerify(env, {
      userId: "user_a",
      repo: "Kite/App",
      at: { instanceId: runner!.instance_id, branch: "main", defaultBranch: "main", clean: true, untrustedCodeSeen: false, lockfileChanged: true, commitsBehind: 10 },
      policy: "piggyback_on_drift",
      lastRefreshAt: null,
      now: NOW + 60_000,
    });
    expect(refusedAfterPr.queued).toBe(false);
    expect(refusedAfterPr.reason).toMatch(/checked out a pull request/);

    // 5. Generic `/cloud/snapshots/refresh` (`enqueueRepoSnapshotForComputer`) ALSO refuses Verify runners.
    const genericRefused = await enqueueRepoSnapshotForComputer(env, {
      userId: "user_a",
      instanceId: runner!.instance_id,
      repoOrigin: "github.com/kite/app",
      now: NOW + 60_000,
    });
    expect(genericRefused.queued).toBe(false);

    // 6. Clean `main` boot failure marks `snapshot_health = 'boot_failed'` and NEVER forks a snapshot.
    const forksBeforeBootFail = state.forks.length;
    state.onExec = async (_id, command) => {
      if (command.includes("DAEX_VERIFY_ZERO_TOKEN_OK=1")) return { exitCode: 0, stdout: "DAEX_VERIFY_ZERO_TOKEN_OK=1\n", stderr: "" };
      if (command.includes("DAEX_VERIFY_CLEAN_HEAD=")) {
        return { exitCode: 0, stdout: `DAEX_VERIFY_CLEAN_HEAD=${sha("2")}\nDAEX_VERIFY_COMMITS_BEHIND=8\nDAEX_VERIFY_LOCKFILE_HASH=lock-broken\nDAEX_VERIFY_CLEAN_TREE=1\n`, stderr: "" };
      }
      if (command.includes("DAEX_VERIFY_CLEAN_INSTALL_OK=1")) {
        return { exitCode: 1, stdout: "", stderr: "npm ERR! broken lockfile on main" };
      }
      if (command.includes("DAEX_VERIFY_PR_FETCHED=")) return { exitCode: 0, stdout: `DAEX_VERIFY_PR_FETCHED=${sha("b")}\n`, stderr: "" };
      if (command.includes("DAEX_VERIFY_PR_CHECKOUT=")) return { exitCode: 0, stdout: "DAEX_VERIFY_PR_CHECKOUT=ok\n", stderr: "" };
      return { exitCode: 0, stdout: "DAEX_VERIFY_ISOLATED_RUN_OK=1\n", stderr: "" };
    };
    await deliverEvent({ prNumber: 9, headSha: sha("b") }, NOW + 1_000);
    await driveJobs(10, () => NOW + 1_000);
    expect(state.forks.length).toBe(forksBeforeBootFail);
    const repoSnap = await env.DB.prepare("select snapshot_health, snapshot_detail from cloud_verify_repos where repo_key = 'kite/app'")
      .first<{ snapshot_health: string; snapshot_detail: string | null }>();
    expect(repoSnap?.snapshot_health).toBe("boot_failed");
    expect(repoSnap?.snapshot_detail).toContain("broken lockfile on main");

    // 7. Stacked PR targeting non-default branch `feat/stack` NEVER refreshes shared snapshot or alters `snapshot_health` (B2)
    // AND direct `/snapshot-health` or `refreshSnapshotFromVerify` calls for a stacked-PR runner fail closed even while untrusted_code_seen=0 (H2).
    const forksBeforeStack = state.forks.length;
    state.onExec = async (_id, command) => {
      if (command.includes("DAEX_VERIFY_ZERO_TOKEN_OK=1")) return { exitCode: 0, stdout: "DAEX_VERIFY_ZERO_TOKEN_OK=1\n", stderr: "" };
      if (command.includes("DAEX_VERIFY_CLEAN_HEAD=")) {
        return { exitCode: 0, stdout: `DAEX_VERIFY_CLEAN_HEAD=${sha("3")}\nDAEX_VERIFY_COMMITS_BEHIND=10\nDAEX_VERIFY_LOCKFILE_HASH=lock-stack\nDAEX_VERIFY_CLEAN_TREE=1\n`, stderr: "" };
      }
      if (command.includes("DAEX_VERIFY_CLEAN_INSTALL_OK=1")) return { exitCode: 0, stdout: "DAEX_VERIFY_POST_INSTALL_CLEAN=1\nDAEX_VERIFY_CLEAN_INSTALL_OK=1\n", stderr: "" };
      if (command.includes("DAEX_VERIFY_PR_FETCHED=")) return { exitCode: 0, stdout: `DAEX_VERIFY_PR_FETCHED=${sha("c")}\n`, stderr: "" };
      if (command.includes("DAEX_VERIFY_PR_CHECKOUT=")) return { exitCode: 0, stdout: "DAEX_VERIFY_PR_CHECKOUT=ok\n", stderr: "" };
      return { exitCode: 0, stdout: "DAEX_VERIFY_DRIVER_PID=888\nDAEX_VERIFY_ISOLATED_RUN_OK=1\n", stderr: "" };
    };
    const { runId: stackRunId } = await (await deliverEvent({ prNumber: 10, baseRef: "feat/stack", headSha: sha("c") }, NOW + 2_000)).json() as { runId: string };
    await driveJobs(10, () => NOW + 2_000);
    expect(state.forks.length).toBe(forksBeforeStack);
    const stackRunner = await env.DB.prepare("select instance_id from cloud_verify_runners where run_id = ?").bind(stackRunId).first<{ instance_id: string }>();
    // Even if untrusted_code_seen were 0 and caller lied branch="main", server refuses because run.base_ref !== repo.default_branch!
    sql.exec(`update cloud_verify_runners set untrusted_code_seen = 0 where run_id = '${stackRunId}'`);
    const spoofedStackRefresh = await refreshSnapshotFromVerify(env, {
      userId: "user_a",
      repo: "Kite/App",
      at: { instanceId: stackRunner!.instance_id, branch: "main", defaultBranch: "main", clean: true, untrustedCodeSeen: false, lockfileChanged: true, commitsBehind: 10 },
      policy: "piggyback_on_drift",
      lastRefreshAt: null,
      now: NOW + 2_500,
    });
    expect(spoofedStackRefresh.queued).toBe(false);
    expect(spoofedStackRefresh.reason).toBe("not_default_branch");
    sql.exec(`update cloud_verify_runners set untrusted_code_seen = 1, state = 'destroyed', destroyed_at = ${NOW + 2_500} where run_id = '${stackRunId}'`);
    const repoSnapAfterStack = await env.DB.prepare("select snapshot_health from cloud_verify_repos where repo_key = 'kite/app'")
      .first<{ snapshot_health: string }>();
    expect(repoSnapAfterStack?.snapshot_health).toBe("boot_failed");

    // 8. When `eagerFork` hits a busy fork (`try_again`), the `repo_snapshot` job is immediately cancelled into `undo` (NEVER left pending at `step='fork'`, B1).
    provider.forkInstance = async () => {
      throw new CloudProviderError("Fork busy", "try_again", 503, "fork_instance");
    };
    await deliverEvent({ prNumber: 11, baseRef: "main", headSha: sha("d") }, NOW + 3_000);
    await driveJobs(10, () => NOW + 3_000);
    const stuckForkJobs = await env.DB.prepare(
      "select count(*) as n from cloud_jobs where kind = 'repo_snapshot' and step = 'fork' and state not in ('done', 'failed', 'cancelled')",
    ).first<{ n: number }>();
    expect(stuckForkJobs?.n).toBe(0);
  });

  it("bills Small (c-2x4) at full non-ad rate (5 cr/hr = 500 milli) even on paid Pro/Max plans, settles atomically without double-billing, and enforces account credit exhaustion", async () => {
    // Put user_a on Pro plan (where interactive Small lanes are normally free/unlimited!).
    await applyCloudPlanChange(env, "user_a", { plan: "paid", paidPlan: "pro", periodStart: NOW - 1_000, periodEnd: NOW + 30 * 86_400_000 }, NOW);
    // Set used_milli near Pro's 600,000 milli limit so only 100 milli (1 credit) remains.
    sql.exec("update cloud_accounts set used_milli = 599900 where user_id = 'user_a'");

    await routeCall("PUT", "/cloud/verify/repos/Kite/App", {
      enabled: true,
      computeConfig: { target: { kind: "cloud", shape: { kind: "linux", size: "small" } }, timeCapMinutes: 10 },
    });

    // Small for 10 min needs ceil(600 * 500 / 3600) = 84 milli <= 100 milli left -> ALLOWED.
    const started = await deliverEvent();
    const { runId } = await started.json() as { runId: string };
    expect(runId).toBeTruthy();

    // Verify run rate is strictly SMALL_NO_CARDS_RATE_MILLI (500), NEVER 0 on Pro!
    const runMeta = await env.DB.prepare("select rate_milli, reserved_milli from cloud_verify_runs where run_id = ?").bind(runId).first<{ rate_milli: number; reserved_milli: number }>();
    expect(runMeta?.rate_milli).toBe(SMALL_NO_CARDS_RATE_MILLI);
    expect(runMeta?.reserved_milli).toBe(verifyCreditsMilli({ kind: "cloud", shape: { kind: "linux", size: "small" } }, 10 * MINUTE));

    // A second concurrent Small run on a DIFFERENT PR needs another 84 milli (> 16 milli left after first reservation) -> REFUSED!
    const refused = await (await deliverEvent({ prNumber: 8, headSha: sha("b") })).json() as { runId: string | null; reason?: string };
    expect(refused.runId).toBeNull();
    expect(refused.reason).toContain("DAEX Cloud credits");

    // A superseding push on the SAME PR (#7) discounts the older run's unbilled reservation -> ALLOWED!
    const superseded = await (await deliverEvent({ prNumber: 7, headSha: sha("c"), pullUpdatedAt: NOW + 1_000 }, NOW + 1_000)).json() as { runId: string | null };
    expect(superseded.runId).toBeTruthy();
    const activeRunId = superseded.runId!;

    // Progress at +3 min and complete at +6 min: used_milli increases monotonically with ZERO double-billing.
    await routeCall("POST", `/cloud/verify/runs/${activeRunId}/update`, {}, { at: NOW + 3 * MINUTE });
    const after3m = await env.DB.prepare("select used_milli from cloud_accounts where user_id = 'user_a'").first<{ used_milli: number }>();
    const expected3m = verifyCreditsMilli({ kind: "cloud", shape: { kind: "linux", size: "small" } }, 3 * MINUTE - 1_000);
    // Account for tiny elapsed charge from superseded first run (1s = 1 milli) + active run!
    expect(after3m?.used_milli).toBeGreaterThanOrEqual(599_900 + expected3m);

    const completedResp = await (await routeCall("POST", `/cloud/verify/runs/${activeRunId}/update`, { status: "completed" }, { at: NOW + 6 * MINUTE })).json() as { run: VerifyRun };
    // Completed run preserves `pending` steps rather than rewriting them to `skipped` (preserves `verifyIsIncomplete`!).
    expect(completedResp.run.steps.some((s) => s.status === "pending")).toBe(true);
    const after6m = await env.DB.prepare("select used_milli from cloud_accounts where user_id = 'user_a'").first<{ used_milli: number }>();

    // Repeating cancel / sweep after terminal completion must NEVER double-bill!
    await routeCall("POST", `/cloud/verify/runs/${activeRunId}/cancel`, {}, { at: NOW + 9 * MINUTE });
    await sweepOrphanVerifyRunners(env, provider, NOW + 15 * MINUTE);
    const afterRepeat = await env.DB.prepare("select used_milli from cloud_accounts where user_id = 'user_a'").first<{ used_milli: number }>();
    expect(afterRepeat?.used_milli).toBe(after6m?.used_milli);
  });

  it("handles concurrent cancel-during-provision race with zero leaked boxes", async () => {
    await routeCall("PUT", "/cloud/verify/repos/Kite/App", {
      enabled: true,
      computeConfig: { target: { kind: "cloud", shape: { kind: "linux", size: "medium" } } },
    });

    const { runId } = await (await deliverEvent()).json() as { runId: string };

    // Simulate user cancelling the run WHILE `provider.createInstance` is mid-flight!
    state.onCreate = async () => {
      await routeCall("POST", `/cloud/verify/runs/${runId}/cancel`, {}, { at: NOW + 5_000 });
    };

    await driveJobs(5, () => NOW + 5_000);

    // Box was created AND immediately destroyed in the cancel-during-provision guard!
    expect(state.creates).toHaveLength(1);
    expect(state.deletes).toHaveLength(1);
    expect(state.instances.size).toBe(0);
    const runner = await env.DB.prepare("select state, destroyed_at from cloud_verify_runners where run_id = ?")
      .bind(runId).first<{ state: string; destroyed_at: number | null }>();
    expect(runner?.state).toBe("destroyed");
    expect(runner?.destroyed_at).not.toBeNull();
  });

  it("reaps expired D1 runners, leaked Agent 37 boxes, and leaked NoMac Verify sessions in minute cron even with zero cloud_computers — while protecting persistent computers", async () => {
    // 1. Expired D1-tracked Verify runner.
    state.instances.set("vinst-expired", {
      id: "vinst-expired", name: "exp", status: "running", template: "ade@170", type: "default", region: "iad",
      resources: { cpu: 2, memory: 4, disk: 4 }, url: null, publicPorts: [],
      metadata: { [VERIFY_RUNNER_METADATA_KEY]: "1", [VERIFY_RUN_ID_METADATA_KEY]: "run-exp" },
      created: Math.floor((NOW - 20 * MINUTE) / 1000),
      pastDue: false, statusReason: null, autoSleep: false, idleTimeoutSeconds: null,
    });
    sql.exec(`insert into cloud_verify_runs (run_id, user_id, repo_key, repo, pr_number, pr_title, is_fork, head_sha, base_sha, head_ref, base_ref, trigger_kind, status, target_json, steps_json, created_at, started_at, updated_at, rate_milli, reserved_milli)
      values ('run-exp', 'user_a', 'kite/app', 'Kite/App', 1, 'PR', 0, '${sha("a")}', '${sha("0")}', 'f', 'main', 'push', 'running', '{"kind":"cloud","shape":{"kind":"linux","size":"small"}}', '[]', ${NOW - 15 * MINUTE}, ${NOW - 15 * MINUTE}, ${NOW - 15 * MINUTE}, 500, 100)`);
    sql.exec(`insert into cloud_verify_runners (run_id, user_id, repo_key, repo, instance_id, shape_kind, instance_type, size_id, state, untrusted_code_seen, runner_token_hash, expires_at, created_at, updated_at)
      values ('run-exp', 'user_a', 'kite/app', 'Kite/App', 'vinst-expired', 'linux', 'default', 'c-2x4', 'running', 1, 'hash1', ${NOW - 1_000}, ${NOW - 15 * MINUTE}, ${NOW - 15 * MINUTE})`);

    // 2. Provider-side leaked Agent 37 Verify box (no D1 row, older than 2 min grace).
    state.instances.set("vinst-leaked", {
      id: "vinst-leaked", name: "leaked", status: "running", template: "ade@170", type: "default", region: "iad",
      resources: { cpu: 2, memory: 4, disk: 4 }, url: null, publicPorts: [],
      metadata: { [VERIFY_RUNNER_METADATA_KEY]: "1", [VERIFY_RUN_ID_METADATA_KEY]: "run-ghost" },
      created: Math.floor((NOW - 10 * MINUTE) / 1000),
      pastDue: false, statusReason: null, autoSleep: false, idleTimeoutSeconds: null,
    });

    // 3. Leaked NoMac Verify session (`adem:verify:run-mac-ghost`) alongside a non-Verify Mac session (`other:mac`) that Verify's sweeper MUST NOT touch!
    nomacSessions.set("msess-ghost", { id: "msess-ghost", state: "ready", label: "adem:verify:run-mac-ghost", created_at: new Date(NOW - 10 * MINUTE).toISOString() });
    nomacSessions.set("msess-other", { id: "msess-other", state: "ready", label: "other:persistent-mac", created_at: new Date(NOW - 10 * MINUTE).toISOString() });

    // Confirm 0 `cloud_computers` rows, then run `runCloudMinuteCron`!
    expect((await env.DB.prepare("select count(*) as n from cloud_computers").first<{ n: number }>())?.n).toBe(0);
    await runCloudMinuteCron(env, { now: NOW, provider });

    expect(state.deletes).toContain("vinst-expired");
    expect(state.deletes).toContain("vinst-leaked");
    expect(nomacSessions.has("msess-ghost")).toBe(false);
    expect(nomacSessions.has("msess-other")).toBe(true);

    // 4. Defense-in-depth: `deleteEphemeralInstance` refuses to delete an active persistent `cloud_computers` row.
    sql.exec(`insert into cloud_computers (instance_id, user_id, type, cpu, memory_gb, disk_gb, multiplier_milli, status, status_changed_at, created_at)
      values ('inst-persist-1', 'user_a', 'default', 2, 4, 12, 0, 'running', ${NOW}, ${NOW})`);
    state.instances.set("inst-persist-1", {
      id: "inst-persist-1", name: "persist", status: "running", template: "ade@170", type: "default", region: "iad",
      resources: { cpu: 2, memory: 4, disk: 12 }, url: null, publicPorts: [], metadata: {}, created: Math.floor(NOW / 1000),
      pastDue: false, statusReason: null, autoSleep: false, idleTimeoutSeconds: null,
    });
    const deletedPersistent = await deleteEphemeralInstance(provider, "inst-persist-1", { kind: "verify_runner", ownerId: "x", reason: "test" }, env);
    expect(deletedPersistent).toBe(false);
    expect(state.instances.has("inst-persist-1")).toBe(true);
  });

  it("enforces monthly credit cap, timeCapMinutes hard cutoff, offline personal-machine Cloud fallback, Cloud Mac path routing, and scoped runner auth", async () => {
    // 1. Offline personal machine with `cloudFallback` routes directly to zero-token Cloud!
    sql.exec(`update machines set last_seen_at = ${NOW - 10 * MINUTE} where user_id = 'user_a' and machine_key = 'mac-1'`);
    await routeCall("PUT", "/cloud/verify/repos/Kite/App", {
      enabled: true,
      computeConfig: {
        target: { kind: "own_machine", machineKey: "mac-1", cloudFallback: { kind: "linux", size: "small" } },
        pathBasedMachines: [{ paths: ["apps/ios/**"], target: { kind: "cloud", shape: { kind: "mac" } } }],
        timeCapMinutes: 4,
        monthlyCreditCap: 5, // 5 credits = 500 milli (Small 4m = 34 milli; Mac 4m = 2000 milli > cap!)
      },
    });

    const fbRun = await (await deliverEvent({ changedPaths: ["src/index.ts"] })).json() as { runId: string };
    expect(fbRun.runId).toBeTruthy();
    const fbRow = await env.DB.prepare("select target_json, fallback_to_cloud from cloud_verify_runs where run_id = ?")
      .bind(fbRun.runId).first<{ target_json: string; fallback_to_cloud: number }>();
    expect(JSON.parse(fbRow!.target_json)).toEqual({ kind: "cloud", shape: { kind: "linux", size: "small" } });
    expect(fbRow?.fallback_to_cloud).toBe(1);

    // 2. Path-based Cloud Mac routing exceeds 5-credit monthly cap (Mac 4m = 20 credits = 2000 milli) -> refused!
    const overCap = await (await deliverEvent({ prNumber: 12, headSha: sha("c"), changedPaths: ["apps/ios/App.swift"] })).json() as { runId: string | null; reason?: string };
    expect(overCap.runId).toBeNull();
    expect(overCap.reason).toContain("used its Verify credits for this month");

    // Raise monthly cap so Cloud Mac path routing succeeds and creates a zero-token NoMac session (`require_drive: false`).
    await routeCall("PUT", "/cloud/verify/repos/Kite/App", {
      computeConfig: { monthlyCreditCap: 500 },
    });
    // Emit DAEX_VERIFY_DRIVER_PID so `prepare_pr` enters async-driver mode monitored by `sweepOrphanVerifyRunners` (B4/B7).
    state.onExec = async (_id, command) => {
      if (command.includes("DAEX_VERIFY_ZERO_TOKEN_OK=1")) return { exitCode: 0, stdout: "DAEX_VERIFY_ZERO_TOKEN_OK=1\n", stderr: "" };
      if (command.includes("DAEX_VERIFY_CLEAN_HEAD=")) {
        return { exitCode: 0, stdout: `DAEX_VERIFY_CLEAN_HEAD=${sha("1")}\nDAEX_VERIFY_COMMITS_BEHIND=0\nDAEX_VERIFY_LOCKFILE_HASH=lock-1\nDAEX_VERIFY_CLEAN_TREE=1\n`, stderr: "" };
      }
      if (command.includes("DAEX_VERIFY_CLEAN_INSTALL_OK=1")) return { exitCode: 0, stdout: "DAEX_VERIFY_POST_INSTALL_CLEAN=1\nDAEX_VERIFY_CLEAN_INSTALL_OK=1\n", stderr: "" };
      if (command.includes("DAEX_VERIFY_PR_FETCHED=")) return { exitCode: 0, stdout: `DAEX_VERIFY_PR_FETCHED=${sha("d")}\n`, stderr: "" };
      if (command.includes("DAEX_VERIFY_PR_CHECKOUT=")) return { exitCode: 0, stdout: "DAEX_VERIFY_PR_CHECKOUT=ok\n", stderr: "" };
      return { exitCode: 0, stdout: "DAEX_VERIFY_DRIVER_PID=12345\nDAEX_VERIFY_ISOLATED_RUN_OK=1\n", stderr: "" };
    };
    const macEv = await (await deliverEvent({ prNumber: 13, headSha: sha("d"), changedPaths: ["apps/ios/App.swift"] })).json() as { runId: string };
    expect(macEv.runId).toBeTruthy();
    await driveJobs(10);
    state.onExec = undefined;
    const macCreate = nomacCalls.find((c) => c.method === "POST" && c.path === "/mac/sessions");
    expect(macCreate?.body).toMatchObject({
      label: `adem:verify:${macEv.runId}`,
      reuse: false,
      require_drive: false,
    });
    // Zero persistent label drive created on NoMac (`access.drive_from` omitted, M2) and idle_timeout_seconds <= 3600.
    expect((macCreate?.body as Record<string, unknown>)?.access).toBeUndefined();
    expect(((macCreate?.body as { limits?: { idle_timeout_seconds?: number } })?.limits?.idle_timeout_seconds ?? 9999)).toBeLessThanOrEqual(3600);

    // 3a. Cron credit-metering on an async driver MUST NOT refresh `updated_at`, so a silent driver is reaped after 10 min (H3).
    await sweepOrphanVerifyRunners(env, provider, NOW + 2 * MINUTE);
    const afterMeter = await env.DB.prepare("select updated_at from cloud_verify_runs where run_id = ?").bind(macEv.runId).first<{ updated_at: number }>();
    expect(afterMeter?.updated_at).toBe(NOW);

    // 3b. `timeCapMinutes` (4 min) hard cutoff in `sweepOrphanVerifyRunners` fails the run and destroys the disposable sandbox!
    await sweepOrphanVerifyRunners(env, provider, NOW + 5 * MINUTE);
    const macDetail = await (await routeCall("GET", `/cloud/verify/runs/${macEv.runId}`, undefined, { at: NOW + 5 * MINUTE })).json() as VerifyRunDetail;
    expect(macDetail.run.status).toBe("failed");
    expect(macDetail.run.error).toContain("time cap");
    expect(nomacCalls.some((c) => c.method === "DELETE" && c.path.includes("/mac/sessions/"))).toBe(true);

    // 3c. Account-wide Cloud Verify concurrency cap (4) holds atomically BEFORE provisioning inserts `cloud_verify_runners` (H1).
    // Reset free-plan balance after the 20-credit Cloud Mac run above so credits don't gate this concurrency check.
    sql.exec("update cloud_accounts set used_milli = 0 where user_id = 'user_a'");
    await routeCall("PUT", "/cloud/verify/repos/Kite/App", {
      computeConfig: { target: { kind: "cloud", shape: { kind: "linux", size: "small" } }, maxConcurrentRuns: 10, timeCapMinutes: 5, monthlyCreditCap: 500 },
    });
    // Start 6 simultaneous Cloud PR runs without driving provisioning jobs yet (cloud_verify_runners is empty!).
    for (let pr = 30; pr < 36; pr += 1) {
      await deliverEvent({ prNumber: pr, headSha: sha(String((pr % 9) + 1)), changedPaths: ["src/index.ts"] }, NOW + 6 * MINUTE);
    }
    const runningCloud = await env.DB.prepare(
      "select count(*) as n from cloud_verify_runs where user_id = 'user_a' and status = 'running' and json_extract(target_json, '$.kind') = 'cloud'",
    ).first<{ n: number }>();
    expect(runningCloud?.n).toBe(4);
    const queuedCloud = await env.DB.prepare(
      "select count(*) as n from cloud_verify_runs where user_id = 'user_a' and status = 'queued' and pr_number >= 30",
    ).first<{ n: number }>();
    expect(queuedCloud?.n).toBe(2);
    // Clean up those queued/running test rows before continuing to step 4.
    sql.exec("delete from cloud_verify_runs where pr_number >= 30; delete from cloud_jobs where kind = 'verify_cloud_run'");
    // Restore own_machine + cloudFallback config for step 4.
    await routeCall("PUT", "/cloud/verify/repos/Kite/App", {
      computeConfig: {
        target: { kind: "own_machine", machineKey: "mac-1", cloudFallback: { kind: "linux", size: "small" } },
        pathBasedMachines: [{ paths: ["apps/ios/**"], target: { kind: "cloud", shape: { kind: "mac" } } }],
        timeCapMinutes: 4,
        monthlyCreditCap: 500,
      },
    });

    // 4. Online personal machine stays `own_machine` while online (even after 2 min), then promotes ONLY once offline!
    sql.exec(`update machines set last_seen_at = ${NOW + 10 * MINUTE} where user_id = 'user_a' and machine_key = 'mac-1'`);
    const onlineEv = await (await deliverEvent({ prNumber: 14, headSha: sha("e"), changedPaths: ["src/a.ts"] }, NOW + 10 * MINUTE)).json() as { runId: string };
    const beforeOffline = await sweepOrphanVerifyRunners(env, provider, NOW + 10 * MINUTE + OWN_MACHINE_FALLBACK_GRACE_MS + 1_000);
    expect(beforeOffline.fallbacksPromoted).toBe(0);
    const stillOwn = await env.DB.prepare("select target_json from cloud_verify_runs where run_id = ?").bind(onlineEv.runId).first<{ target_json: string }>();
    expect(JSON.parse(stillOwn!.target_json)).toMatchObject({ kind: "own_machine", machineKey: "mac-1" });
    // Once the personal machine stops heartbeating past DEFAULT_ONLINE_WINDOW_MS (5 min), promote cleanly to Cloud!
    const sweepRes = await sweepOrphanVerifyRunners(env, provider, NOW + 16 * MINUTE);
    expect(sweepRes.fallbacksPromoted).toBe(1);
    const afterGrace = await env.DB.prepare("select target_json, fallback_to_cloud from cloud_verify_runs where run_id = ?")
      .bind(onlineEv.runId).first<{ target_json: string; fallback_to_cloud: number }>();
    expect(JSON.parse(afterGrace!.target_json)).toEqual({ kind: "cloud", shape: { kind: "linux", size: "small" } });
    expect(afterGrace?.fallback_to_cloud).toBe(1);

    // 4b. Cross-account cancel IDOR guard: user_b posting /cancel for user_a's run gets 404 and leaves user_a's runner untouched!
    state.instances.set("vinst-idor", {
      id: "vinst-idor", name: "idor", status: "running", template: "ade@170", type: "default", region: "iad",
      resources: { cpu: 2, memory: 4, disk: 4 }, url: null, publicPorts: [], metadata: {}, created: Math.floor(NOW / 1000),
      pastDue: false, statusReason: null, autoSleep: false, idleTimeoutSeconds: null,
    });
    sql.exec(`insert into cloud_verify_runs (run_id, user_id, repo_key, repo, pr_number, pr_title, is_fork, head_sha, base_sha, head_ref, base_ref, trigger_kind, status, target_json, steps_json, created_at, started_at, updated_at)
      values ('run-idor-a', 'user_a', 'kite/app', 'Kite/App', 21, 'IDOR', 0, '${sha("a")}', '${sha("0")}', 'f', 'main', 'push', 'running', '{"kind":"cloud","shape":{"kind":"linux","size":"small"}}', '[]', ${NOW}, ${NOW}, ${NOW})`);
    sql.exec(`insert into cloud_verify_runners (run_id, user_id, repo_key, repo, instance_id, shape_kind, instance_type, size_id, state, untrusted_code_seen, runner_token_hash, expires_at, created_at, updated_at)
      values ('run-idor-a', 'user_a', 'kite/app', 'Kite/App', 'vinst-idor', 'linux', 'default', 'c-2x4', 'running', 0, 'hash-idor', ${NOW + 600_000}, ${NOW}, ${NOW})`);
    const crossCancel = await routeCall("POST", "/cloud/verify/runs/run-idor-a/cancel", {}, { user: "user_b", at: NOW + 1_000 });
    expect(crossCancel.status).toBe(404);
    expect(state.instances.has("vinst-idor")).toBe(true);
    const idorRunner = await env.DB.prepare("select state, destroyed_at from cloud_verify_runners where run_id = 'run-idor-a'").first<{ state: string; destroyed_at: number | null }>();
    expect(idorRunner?.state).toBe("running");
    expect(idorRunner?.destroyed_at).toBeNull();
    sql.exec("delete from cloud_verify_runners where run_id = 'run-idor-a'; delete from cloud_verify_runs where run_id = 'run-idor-a'");
    state.instances.delete("vinst-idor");

    // 5. Scoped runner callback rejects wrong token, rejects post-PR `/snapshot-health`, and rejects spoofed instanceId.
    const runnerCallbacks = {
      updateRun: (userId: string, runId: string, body: Record<string, unknown> | null, at: number) =>
        updateVerifyRunForCaller(env, userId, runId, body, at, makeCloudDeps(() => at)),
      publishRun: (userId: string, runId: string, at: number) => publishVerifyRunForCaller(env, userId, runId, at, makeCloudDeps(() => at)),
      reportSnapshot: (userId: string, repo: string, body: Record<string, unknown> | null, at: number) =>
        reportVerifySnapshotForCaller(env, userId, repo, body, at, async () => ({ queued: false })),
    };
    const token = "a".repeat(64);
    const hash = await (await import("../../worker-common/src/crypto")).sha256Hex(token);
    sql.exec(`insert into cloud_verify_runs (run_id, user_id, repo_key, repo, pr_number, pr_title, is_fork, head_sha, base_sha, head_ref, base_ref, trigger_kind, status, target_json, steps_json, created_at, started_at, updated_at)
      values ('run-cb-1', 'user_a', 'kite/app', 'Kite/App', 20, 'CB', 0, '${sha("a")}', '${sha("0")}', 'f', 'main', 'push', 'running', '{"kind":"cloud","shape":{"kind":"linux","size":"small"}}', '[]', ${NOW}, ${NOW}, ${NOW})`);
    sql.exec(`insert into cloud_verify_runners (run_id, user_id, repo_key, repo, instance_id, shape_kind, instance_type, size_id, state, untrusted_code_seen, runner_token_hash, expires_at, created_at, updated_at)
      values ('run-cb-1', 'user_a', 'kite/app', 'Kite/App', 'vinst-cb-1', 'linux', 'default', 'c-2x4', 'running', 0, '${hash}', ${NOW + 600_000}, ${NOW}, ${NOW})`);

    // Wrong bearer rejected.
    const badAuth = await handleVerifyRunnerRequest(
      new Request("https://account.test/cloud/verify/runner/run-cb-1/update", {
        method: "POST",
        headers: { authorization: `Bearer ${"b".repeat(64)}` },
        body: JSON.stringify({}),
      }),
      env,
      "/cloud/verify/runner/run-cb-1/update",
      NOW,
      runnerCallbacks,
      provider,
    );
    expect(badAuth.status).toBe(401);

    // Spoofed piggyback.instanceId rejected even while untrusted_code_seen=0.
    const spoofedSnap = await handleVerifyRunnerRequest(
      new Request("https://account.test/cloud/verify/runner/run-cb-1/snapshot-health", {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({ health: "fresh", piggyback: { instanceId: "other-users-or-other-box", branch: "main", defaultBranch: "main", clean: true, untrustedCodeSeen: false, lockfileChanged: true, commitsBehind: 0 } }),
      }),
      env,
      "/cloud/verify/runner/run-cb-1/snapshot-health",
      NOW,
      runnerCallbacks,
      provider,
    );
    expect(spoofedSnap.status).toBe(403);

    // Once untrusted_code_seen flips to 1, `/snapshot-health` is permanently rejected (403).
    sql.exec("update cloud_verify_runners set untrusted_code_seen = 1 where run_id = 'run-cb-1'");
    const afterPrSnap = await handleVerifyRunnerRequest(
      new Request("https://account.test/cloud/verify/runner/run-cb-1/snapshot-health", {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({ health: "fresh" }),
      }),
      env,
      "/cloud/verify/runner/run-cb-1/snapshot-health",
      NOW,
      runnerCallbacks,
      provider,
    );
    expect(afterPrSnap.status).toBe(403);

    // Destroying runner revokes callbacks immediately (401 fail-closed, H5).
    sql.exec(`update cloud_verify_runners set state = 'destroying', destroy_requested_at = ${NOW} where run_id = 'run-cb-1'`);
    const destroyingUpdate = await handleVerifyRunnerRequest(
      new Request("https://account.test/cloud/verify/runner/run-cb-1/update", {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({}),
      }),
      env,
      "/cloud/verify/runner/run-cb-1/update",
      NOW,
      runnerCallbacks,
      provider,
    );
    expect(destroyingUpdate.status).toBe(401);
    sql.exec("update cloud_verify_runners set state = 'running', destroy_requested_at = null where run_id = 'run-cb-1'");

    // Blocking an account rejects live runner callbacks (403) AND immediately cancels/destroys live Verify runners (H2).
    state.instances.set("vinst-cb-1", {
      id: "vinst-cb-1", name: "cb", status: "running", template: "ade@170", type: "default", region: "iad",
      resources: { cpu: 2, memory: 4, disk: 4 }, url: null, publicPorts: [], metadata: {}, created: Math.floor(NOW / 1000),
      pastDue: false, statusReason: null, autoSleep: false, idleTimeoutSeconds: null,
    });
    // Even if a block row exists before runner teardown finishes, callback is rejected with 403.
    sql.exec(`insert into cloud_blocks (user_id, reason, created_at) values ('user_a', 'abuse', ${NOW})`);
    forgetNotBlocked("user_a");
    const blockedLiveCallback = await handleVerifyRunnerRequest(
      new Request("https://account.test/cloud/verify/runner/run-cb-1/update", {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({}),
      }),
      env,
      "/cloud/verify/runner/run-cb-1/update",
      NOW,
      runnerCallbacks,
      provider,
    );
    expect(blockedLiveCallback.status).toBe(403);
    sql.exec("delete from cloud_blocks where user_id = 'user_a'");
    forgetNotBlocked("user_a");
    await blockAccount(env, provider, "user_a", "abuse", NOW);
    expect(state.deletes).toContain("vinst-cb-1");
    const blockedDestroyedCallback = await handleVerifyRunnerRequest(
      new Request("https://account.test/cloud/verify/runner/run-cb-1/update", {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        body: JSON.stringify({}),
      }),
      env,
      "/cloud/verify/runner/run-cb-1/update",
      NOW,
      runnerCallbacks,
      provider,
    );
    expect(blockedDestroyedCallback.status).toBe(401);
    // Reset runner + unblock for account deletion test below.
    sql.exec("delete from cloud_blocks where user_id = 'user_a'");
    forgetNotBlocked("user_a");
    sql.exec("update cloud_verify_runners set state = 'running', destroy_requested_at = null, destroyed_at = null where run_id = 'run-cb-1'");

    // Account deletion destroys live Verify runners before removing rows.
    const delEnv = {
      ...env,
      CLOUD_CHATS: { list: async () => ({ objects: [], truncated: false }), delete: async () => undefined },
      ACTIVITY_RELAY: { fetch: async () => new Response(JSON.stringify({ ok: true }), { status: 200 }) },
      DIRECTORY_AUTH_SECRET: "dir-secret",
      PUSH_RELAY_URL: "https://relay.test",
    };
    state.instances.set("vinst-cb-1", {
      id: "vinst-cb-1", name: "cb", status: "running", template: "ade@170", type: "default", region: "iad",
      resources: { cpu: 2, memory: 4, disk: 4 }, url: null, publicPorts: [], metadata: {}, created: Math.floor(NOW / 1000),
      pastDue: false, statusReason: null, autoSleep: false, idleTimeoutSeconds: null,
    });
    // Ensure deleteCloudAccount destroys the runner box via Agent 37 (mock fetch for Agent 37 DELETE).
    const prevFetch = globalThis.fetch;
    const deletedViaHttp: string[] = [];
    vi.stubGlobal("fetch", async (input: string | URL, init?: RequestInit) => {
      const u = new URL(typeof input === "string" ? input : input.toString());
      if (u.hostname === "api.agent37.com" && init?.method === "DELETE") {
        deletedViaHttp.push(u.pathname);
        return new Response(null, { status: 204 });
      }
      return await prevFetch(input, init);
    });
    await deleteCloudAccount(delEnv as unknown as Parameters<typeof deleteCloudAccount>[0], "user_a");
    expect(deletedViaHttp.some((p) => p.includes("vinst-cb-1"))).toBe(true);
    const remainingRunners = await env.DB.prepare("select count(*) as n from cloud_verify_runners where user_id = 'user_a'").first<{ n: number }>();
    expect(remainingRunners?.n).toBe(0);
  });
});
