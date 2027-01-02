import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

const sentryCaptureMessageMock = vi.hoisted(() => vi.fn());
vi.mock("@sentry/cloudflare", () => ({
  captureMessage: sentryCaptureMessageMock,
  captureException: vi.fn(),
}));
import { deleteCloudAccount } from "../src/cloud/accountDeletion";
import {
  CLOUD_PATHS,
  CLOUD_SNAPSHOT_ENV,
  shouldShowFirstLaunchSnapshotNotice,
  type CloudInstance,
  type CloudLaunchRecord,
  type CloudRepoSnapshotList,
} from "../src/cloud/contract";
import { runCloudMinuteCron } from "../src/cloud/cron";
import { runCloudJobs, type CloudJobDeps } from "../src/cloud/jobs";
import { CloudProviderError, createCloudProvider, type CloudSnapshotTemplate } from "../src/cloud/provider";
import {
  SNAPSHOT_MAX_PER_ACCOUNT,
  SNAPSHOT_STALE_MS,
  enqueueRepoSnapshotBuild,
  sweepRepoSnapshots,
} from "../src/cloud/repoSnapshots";
import {
  SNAPSHOT_GATE_OK_MARKER,
  SNAPSHOT_HOLD_MARKER,
  buildSnapshotNodeProcessCleanupSnippet,
  buildSnapshotScrubScript,
  parseSnapshotScrubResult,
} from "../src/cloud/repoSnapshotScrub";
import { handleCloudRequest } from "../src/cloud/routes";
import { applyCloudPlanChange, type CloudEnv } from "../src/cloud/store";
import { ISSUER, jwksEndpoint, mintToken, OAUTH_CLIENT_ID } from "./jwks";
import { hostedCloudProject } from "./hostedCloudFixture";
import { sqliteD1 } from "./sqliteD1";

const NOW = Date.UTC(2026, 11, 1, 12, 0, 0);
const OWNER_A = "user_snap_a";
const OWNER_B = "user_snap_b";
const DAY_MS = 24 * 60 * 60 * 1000;
const REAL_FETCH = globalThis.fetch;

const tempDirs: string[] = [];
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  sentryCaptureMessageMock.mockClear();
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

type FakeA37State = {
  creates: Array<Record<string, unknown>>;
  forks: Array<{ sourceId: string; id: string }>;
  execs: Array<{ id: string; command: string }>;
  snapshots: Array<{ id: string; name: string; description?: string }>;
  deletedInstances: string[];
  deletedTemplates: string[];
  templates: Map<string, { name: string; status: string; revision: number; snapshotId: string; sizeBytes: number }>;
  instances: Map<string, CloudInstance>;
  nextId: number;
  failTemplateCreateOnce?: string;
  failDeleteInstanceId?: string;
  failDeleteStatus?: number;
  timeoutCreateOnce524?: boolean;
  timeoutForkOnceAndCreateStatus?: "provisioning" | "running";
  failAllForks?: boolean;
  execResult?: { exit_code: number; stdout: string; stderr: string };
  posthogEvents?: Array<Record<string, unknown>>;
  /** Every `POST /instances/:id/snapshot`, answered or not. */
  snapshotPosts?: number;
  /** Queued `/snapshot` errors; `publish` publishes the revision before answering with the error. */
  snapshotFailures?: Array<{ status: number; code: string; publish?: boolean }>;
  snapshotFailAlways?: { status: number; code: string; publish?: boolean };
};

function installFakeAgent37Fetch(state: FakeA37State): void {
  const jsonRes = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

  const mkInstance = (id: string, input: Partial<CloudInstance> = {}): CloudInstance => ({
    id,
    name: input.name ?? id,
    status: input.status ?? "running",
    type: input.type ?? "default",
    region: input.region ?? "us-west",
    resources: input.resources ?? { cpu: 2, memory: 4, disk: 8 },
    metadata: input.metadata ?? {},
    template: input.template ?? "ade@170",
    created: Math.floor(NOW / 1000),
    createdAt: new Date(NOW).toISOString(),
  } as unknown as CloudInstance);

  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    // Pass local JWKS server through to real fetch.
    if (url.startsWith("http://127.0.0.1:")) return await REAL_FETCH(input, init);
    if (url.includes("/i/v0/e/")) {
      if (typeof init?.body === "string" && init.body) {
        state.posthogEvents?.push(JSON.parse(init.body) as Record<string, unknown>);
      }
      return jsonRes({ status: 1 });
    }
    if (!url.startsWith("https://api.agent37.com/v1/") && !url.startsWith("https://sandbox.agent37.app/v1/")) {
      return jsonRes({ ok: true });
    }
    const method = (init?.method ?? "GET").toUpperCase();
    const parsedUrl = new URL(url);
    const p = parsedUrl.pathname.replace(/^\/v1/, "");
    const body = typeof init?.body === "string" && init.body ? JSON.parse(init.body) as Record<string, unknown> : {};

    // POST /instances
    if (method === "POST" && p === "/instances") {
      state.creates.push(body);
      const tpl = String(body.template ?? "ade@170");
      if (state.failTemplateCreateOnce && tpl === state.failTemplateCreateOnce) {
        state.failTemplateCreateOnce = undefined;
        return jsonRes({ error: { code: "not_found", message: "Template not found" } }, 404);
      }
      if (state.timeoutCreateOnce524) {
        state.timeoutCreateOnce524 = undefined;
        return new Response("error code: 524", { status: 524 });
      }
      const id = `inst_${++state.nextId}`;
      const res = (body.resources ?? { cpu: 2, memory: 4, disk: 8 }) as { cpu: number; memory: number; disk: number };
      const inst = mkInstance(id, {
        name: String(body.name ?? id),
        type: (body.type === "vm" ? "vm" : "default"),
        region: typeof body.region === "string" ? body.region : "us-west",
        resources: res,
        metadata: (body.metadata ?? {}) as Record<string, string>,
        template: tpl,
      });
      state.instances.set(id, inst);
      return jsonRes(inst, 201);
    }

    // GET /instances
    if (method === "GET" && p === "/instances") {
      return jsonRes({ data: [...state.instances.values()] });
    }

    // Instance-specific routes: /instances/:id[/action]
    const instMatch = /^\/instances\/([^/]+)(?:\/(.+))?$/.exec(p);
    if (instMatch) {
      const id = decodeURIComponent(instMatch[1]!);
      const sub = instMatch[2] ?? "";
      if (method === "GET" && !sub) {
        const inst = state.instances.get(id);
        return inst ? jsonRes(inst) : jsonRes({ error: { code: "not_found", message: "Not found" } }, 404);
      }
      if (method === "DELETE" && !sub) {
        if (state.failDeleteInstanceId && state.failDeleteInstanceId === id) {
          return jsonRes({ error: { code: "internal_error", message: "provider delete failed" } }, state.failDeleteStatus ?? 500);
        }
        state.deletedInstances.push(id);
        state.instances.delete(id);
        return new Response(null, { status: 204 });
      }
      if (method === "POST" && sub === "fork") {
        const src = state.instances.get(id);
        if (!src) return jsonRes({ error: { code: "not_found", message: "Not found" } }, 404);
        if (state.failAllForks) {
          return jsonRes({ error: { code: "timeout", message: "Gateway timeout creating fork" } }, 504);
        }
        const forkId = `fork_${++state.nextId}`;
        const createdStatus = state.timeoutForkOnceAndCreateStatus ?? "running";
        const fork = mkInstance(forkId, {
          name: String(body.name ?? forkId),
          status: createdStatus,
          type: src.type,
          region: src.region,
          resources: src.resources,
          metadata: (body.metadata ?? {}) as Record<string, string>,
          template: src.template,
        });
        state.instances.set(forkId, fork);
        state.forks.push({ sourceId: id, id: forkId });
        if (state.timeoutForkOnceAndCreateStatus) {
          state.timeoutForkOnceAndCreateStatus = undefined;
          return jsonRes({ error: { code: "timeout", message: "Upstream timed out after creating fork" } }, 504);
        }
        return jsonRes(fork, 201);
      }
      if (method === "POST" && sub === "exec") {
        state.execs.push({ id, command: String(body.command ?? "") });
        return jsonRes(state.execResult ?? {
          exit_code: 0,
          stdout: [
            "scrub: meta sha=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa lockfile=bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb branch=main lean=true",
            SNAPSHOT_GATE_OK_MARKER,
          ].join("\n"),
          stderr: "",
        });
      }
      if (method === "POST" && sub === "snapshot") {
        const name = String(body.name ?? "");
        state.snapshotPosts = (state.snapshotPosts ?? 0) + 1;
        const failure = state.snapshotFailures?.shift() ?? state.snapshotFailAlways;
        if (failure) {
          if (failure.publish) {
            const prior = state.templates.get(name);
            const rev = (prior?.revision ?? 0) + 1;
            state.templates.set(name, { name, status: "saving", revision: rev, snapshotId: `snap_${rev}`, sizeBytes: 2_100_000_000 });
          }
          return jsonRes({ error: { code: failure.code, message: "The computer is busy changing state. Try again in a moment." } }, failure.status);
        }
        state.snapshots.push({ id, name, description: typeof body.description === "string" ? body.description : undefined });
        const prev = state.templates.get(name);
        const revision = (prev?.revision ?? 0) + 1;
        const entry = { name, status: "saving", revision, snapshotId: `snap_${revision}`, sizeBytes: 2_100_000_000 };
        state.templates.set(name, entry);
        return jsonRes({
          name,
          status: entry.status,
          revision: entry.revision,
          revisions: [{ revision: entry.revision, snapshot_id: entry.snapshotId, size_bytes: entry.sizeBytes, status: entry.status }],
        }, 201);
      }
      if (method === "PATCH" && sub === "metadata") {
        const inst = state.instances.get(id);
        if (inst) inst.metadata = { ...inst.metadata, ...((body.metadata ?? body) as Record<string, string>) };
        return jsonRes({ ok: true });
      }
      return jsonRes({ status: "running" });
    }

    // Template routes: /templates/:name
    const tplMatch = /^\/templates\/([^/]+)$/.exec(p);
    if (tplMatch) {
      const name = decodeURIComponent(tplMatch[1]!);
      if (method === "GET") {
        const entry = state.templates.get(name);
        if (!entry) return jsonRes({ error: { code: "not_found", message: "Not found" } }, 404);
        return jsonRes({
          name: entry.name,
          status: entry.status,
          revision: entry.revision,
          revisions: [{ revision: entry.revision, snapshot_id: entry.snapshotId, size_bytes: entry.sizeBytes, status: entry.status }],
        });
      }
      if (method === "DELETE") {
        state.deletedTemplates.push(name);
        state.templates.delete(name);
        return new Response(null, { status: 204 });
      }
    }

    return jsonRes({ ok: true });
  });
}

async function setupHarness() {
  const { DB, exec, rows } = sqliteD1();
  const state: FakeA37State = {
    creates: [],
    forks: [],
    execs: [],
    snapshots: [],
    deletedInstances: [],
    deletedTemplates: [],
    templates: new Map(),
    instances: new Map(),
    nextId: 0,
  };
  installFakeAgent37Fetch(state);
  const env = {
    DB,
    CLERK_ISSUER: ISSUER,
    CLERK_JWKS_URL: jwksEndpoint(),
    CLERK_OAUTH_CLIENT_ID: OAUTH_CLIENT_ID,
    CLOUD_ENVIRONMENT: "production",
    AGENT37_API_KEY: "test-key",
    CLOUD_LAUNCH_JOIN_KEY: "test-launch-join-key",
    ACTIVITY_RELAY: { fetch: async () => new Response(null, { status: 204 }) },
    PUSH_RELAY_URL: "https://relay.daex.test",
    DIRECTORY_AUTH_SECRET: "test-relay-secret",
  } as unknown as CloudEnv;
  const provider = createCloudProvider("test-key");

  exec("insert or replace into cloud_settings (key, value, updated_at) values (?, ?, ?)", "template_version", "ade@170", NOW);
  exec("insert or replace into cloud_settings (key, value, updated_at) values (?, ?, ?)", "github_launch_check_disabled", "1", NOW);

  for (const userId of [OWNER_A, OWNER_B]) {
    await applyCloudPlanChange(env, userId, {
      plan: "paid",
      paidPlan: "pro",
      periodStart: NOW,
      periodEnd: NOW + 30 * DAY_MS,
    }, NOW);
  }

  const req = async (userId: string, method: string, urlPath: string, body?: unknown) => {
    const token = await mintToken({ sub: userId });
    const request = new Request(`https://api.daex.test${urlPath}`, {
      method,
      headers: {
        authorization: `Bearer ${token}`,
        ...(body !== undefined ? { "content-type": "application/json" } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    return await handleCloudRequest(request, env);
  };

  const launchBody = (launchId: string, overrides: Record<string, unknown> = {}) => ({
    launchId,
    kind: "lane",
    sizeId: "small",
    project: { origin: "github.com/acme/webapp" },
    lane: { id: "11111111-1111-4111-8111-111111111111", name: "fix-login" },
    ...overrides,
  });

  const jobDeps: CloudJobDeps = {
    provider,
    createComputer: async () => { throw new Error("unused"); },
  };

  return { DB, exec, rows, state, provider, env, req, launchBody, jobDeps };
}

/** Launches a source computer for OWNER_A, then enqueues and drives its snapshot jobs on a test clock. */
async function snapshotJobDriver(h: Awaited<ReturnType<typeof setupHarness>>, launchId: string) {
  const launchRes = await h.req(OWNER_A, "POST", CLOUD_PATHS.launches, h.launchBody(launchId));
  const srcId = (await launchRes.json() as CloudLaunchRecord).instanceId!;
  const clock = { now: NOW };
  return {
    clock,
    runAt: async (t: number) => {
      clock.now = t;
      await runCloudJobs(h.env, { ...h.jobDeps, clock: () => clock.now });
    },
    enqueue: async (repoOrigin: string, baseTemplateVersion: string) => await enqueueRepoSnapshotBuild(h.env, {
      userId: OWNER_A, sourceInstanceId: srcId, repoOrigin, instanceType: "default",
      region: "us-west", channel: "stable", baseTemplateVersion, diskGb: 8, now: clock.now,
    }),
  };
}

describe("Agent37 per-repo cloud snapshots", () => {
  it("builds an owner-only hosted snapshot and retires it atomically on direct publication", async () => {
    const h = await setupHarness();
    const project = await hostedCloudProject(h.env, OWNER_A, Date.now());
    const launch = (userId: string, origin: string, accountProjectId?: string) =>
      h.req(userId, "POST", CLOUD_PATHS.launches, h.launchBody(crypto.randomUUID(), { project: { origin, accountProjectId } }));
    expect((await launch(OWNER_B, project.remote)).status).toBe(404);
    expect((await launch(OWNER_A, project.remote.replace("git.", "git-dev."))).status).toBe(404);
    expect((await launch(OWNER_A, project.remote.replace("git.", "other."))).status).toBe(400);
    const cold = await launch(OWNER_A, project.remote, project.id);
    expect(cold.status).toBe(201);
    const { instanceId } = await cold.json() as CloudLaunchRecord;
    const refresh = (userId: string, repoOrigin: string) => h.req(userId, "POST", CLOUD_PATHS.snapshots + "/refresh",
      { instanceId, repoOrigin, lockfileChanged: true });
    expect((await refresh(OWNER_B, project.remote)).status).toBe(404);
    expect(await (await refresh(OWNER_A, project.published)).json()).toMatchObject({ queued: false });
    // Legacy computers without `snapshot_deps` keep lockfile-only snapshots; upgraded ones enable DAEX_DEPS harvest.
    const build = await refresh(OWNER_A, project.remote);
    expect(build.status).toBe(202);
    const { snapshotId } = await build.json() as { snapshotId: string };
    let tick = Date.now();
    const drain = async () => { for (let i = 0; i < 6; i++) { for (const tpl of h.state.templates.values()) tpl.status = "ready"; await runCloudJobs(h.env, { ...h.jobDeps, clock: () => tick }); tick += 60_000; } };
    await drain();
    expect(h.state.execs.at(-1)?.command ?? "").not.toContain("DAEX_DEPS");
    const snapshot = () => h.rows("select repo_key, status, snapshot_name from cloud_repo_snapshots where id = ?", snapshotId)[0];
    expect(snapshot()).toMatchObject({ repo_key: project.origin, status: "ready" });
    h.exec("update cloud_computers set ade_features = ? where instance_id = ?", "chat_queue,snapshot_deps", instanceId);
    h.exec("update cloud_repo_snapshots set updated_at = ? where id = ?", Date.now() - 15 * 60_000, snapshotId);
    expect((await refresh(OWNER_A, project.remote)).status).toBe(202);
    tick = Date.now();
    await drain();
    expect(h.state.execs.at(-1)?.command ?? "").toContain("DAEX_DEPS");
    const template = snapshot()!.snapshot_name;
    expect((await launch(OWNER_A, project.origin)).status).toBe(201);
    expect(h.state.creates.at(-1)?.template).toBe(template);

    // The same address on another account must survive both the switch and the sweep.
    h.exec(`insert into cloud_repo_snapshots (id, user_id, repo_key, instance_type, snapshot_name, base_template_version,
      disk_gb, status, last_used_at, created_at, updated_at)
      values ('other', ?, ?, 'default', 'other-template', 'ade@170', 8, 'ready', ?, ?, ?)`, OWNER_B, project.published, tick, tick, tick);
    await project.publish();
    expect(snapshot()?.status).toBe("deleting");
    expect(await (await refresh(OWNER_A, project.remote)).json()).toMatchObject({ queued: false });
    const published = await launch(OWNER_A, project.remote, project.id);
    expect(await published.json()).toMatchObject({ projectOrigin: project.published, snapshot: { used: false } });
    expect(h.state.creates.at(-1)?.template).toBe("ade@170");
    await sweepRepoSnapshots(h.env, h.provider, tick);
    expect(h.state.deletedTemplates).toEqual([template]);
    expect(h.rows("select user_id, status from cloud_repo_snapshots")).toEqual([{ user_id: OWNER_B, status: "ready" }]);
  });

  it("enforces strict cross-account isolation and ignores client-supplied template names", async () => {
    const h = await setupHarness();
    const snapIdA = "aaaa1111-1111-4111-8111-111111111111";
    const snapNameA = "ade-rs-aaaaaaaaaaaaaaaaaaaaaaaa";
    h.exec(
      `insert into cloud_repo_snapshots (
        id, user_id, repo_key, setup_fingerprint, instance_type, region, channel,
        snapshot_name, revision, base_template_version, commit_sha, lockfile_fingerprint,
        disk_gb, size_bytes, status, last_used_at, created_at, updated_at
      ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      snapIdA,
      OWNER_A,
      "github.com/acme/webapp",
      "",
      "default",
      "us-west",
      "stable",
      snapNameA,
      1,
      "ade@170",
      "1111111111111111111111111111111111111111",
      "2222222222222222222222222222222222222222222222222222222222222222",
      12,
      2_000_000_000,
      "ready",
      NOW,
      NOW,
      NOW,
    );

    // Account B launches the exact same repo AND tries to smuggle Account A's snapshot template name.
    const resB = await h.req(OWNER_B, "POST", CLOUD_PATHS.launches, h.launchBody("22222222-2222-4222-8222-222222222201", {
      template: snapNameA,
      snapshotName: snapNameA,
    }));
    expect(resB.status).toBe(201);
    const bodyB = await resB.json() as CloudLaunchRecord;
    expect(h.state.creates).toHaveLength(1);
    expect(h.state.creates[0]!.template).toBe("ade@170");
    expect((h.state.creates[0]!.env as Record<string, string> | undefined)?.[CLOUD_SNAPSHOT_ENV.used]).toBeUndefined();
    expect(bodyB.snapshot).toEqual({ used: false, eligible: true, buildQueued: true });
    expect(shouldShowFirstLaunchSnapshotNotice(bodyB.snapshot)).toBe(true);

    // Account B cannot list or delete Account A's snapshot.
    const listB = await h.req(OWNER_B, "GET", CLOUD_PATHS.snapshots);
    expect(listB.status).toBe(200);
    expect((await listB.json() as CloudRepoSnapshotList).snapshots).toEqual([]);

    const delB = await h.req(OWNER_B, "DELETE", `${CLOUD_PATHS.snapshots}/${snapIdA}`);
    expect(delB.status).toBe(404);
    expect(h.state.deletedTemplates).toEqual([]);

    // Account A lists its own snapshot (opaque ID only — never leaks provider template name).
    const listA = await h.req(OWNER_A, "GET", CLOUD_PATHS.snapshots);
    expect(listA.status).toBe(200);
    const snapsA = (await listA.json() as CloudRepoSnapshotList).snapshots;
    expect(snapsA).toHaveLength(1);
    expect(snapsA[0]!.id).toBe(snapIdA);
    expect(JSON.stringify(snapsA)).not.toContain(snapNameA);
  });

  it("matches shape-locked snapshots, bumps disk, tracks base_template_version, and falls back to cold ade@N", async () => {
    const h = await setupHarness();
    const snapNameA = "ade-rs-bbbbbbbbbbbbbbbbbbbbbbbb";
    h.exec(
      `insert into cloud_repo_snapshots (
        id, user_id, repo_key, setup_fingerprint, instance_type, region, channel,
        snapshot_name, revision, base_template_version, commit_sha, lockfile_fingerprint,
        disk_gb, size_bytes, status, last_used_at, created_at, updated_at
      ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      "snap_a_warm",
      OWNER_A,
      "github.com/acme/webapp",
      "",
      "default",
      "us-west",
      "stable",
      snapNameA,
      2,
      "ade@170",
      "3333333333333333333333333333333333333333",
      "4444444444444444444444444444444444444444444444444444444444444444",
      12,
      1_900_000_000,
      "ready",
      NOW - 10_000,
      NOW - 10_000,
      NOW - 10_000,
    );

    // Warm hit: small asks for 8 GB disk, snapshot requires 12 GB (<= small maxDiskGb) -> bumps to 12 GB!
    const warmRes = await h.req(OWNER_A, "POST", CLOUD_PATHS.launches, h.launchBody("22222222-2222-4222-8222-222222222202"));
    expect(warmRes.status).toBe(201);
    const warmBody = await warmRes.json() as CloudLaunchRecord;
    expect(h.state.creates[0]!.template).toBe(snapNameA);
    expect((h.state.creates[0]!.resources as { disk: number }).disk).toBeGreaterThanOrEqual(12);
    expect((h.state.creates[0]!.env as Record<string, string>)[CLOUD_SNAPSHOT_ENV.used]).toBe("1");
    expect((h.state.creates[0]!.env as Record<string, string>)[CLOUD_SNAPSHOT_ENV.commitSha]).toBe("3333333333333333333333333333333333333333");
    expect(warmBody.snapshot).toEqual({ used: true, eligible: true, buildQueued: false });
    expect(shouldShowFirstLaunchSnapshotNotice(warmBody.snapshot)).toBe(false);

    // cloud_computers.template_version MUST record base ade@170 (not snapNameA) so updates/rollbacks work.
    const compRow = h.rows("select template_version from cloud_computers where instance_id = ?", warmBody.instanceId)[0];
    expect(compRow?.template_version).toBe("ade@170");

    // Shape-locking: a `large` VM launch does NOT match the `default` box snapshot.
    const vmRes = await h.req(OWNER_A, "POST", CLOUD_PATHS.launches, h.launchBody("22222222-2222-4222-8222-222222222203", { sizeId: "large" }));
    expect(vmRes.status).toBe(201);
    const vmBody = await vmRes.json() as CloudLaunchRecord;
    expect(h.state.creates[1]!.template).toBe("ade@170");
    expect(vmBody.snapshot).toEqual({ used: false, eligible: true, buildQueued: true });

    // Graceful cold fallback: if Agent 37 returns 404 on the snapshot template, launch still succeeds on ade@170.
    h.state.failTemplateCreateOnce = snapNameA;
    const fbRes = await h.req(OWNER_A, "POST", CLOUD_PATHS.launches, h.launchBody("22222222-2222-4222-8222-222222222204"));
    expect(fbRes.status).toBe(201);
    expect(h.state.creates.slice(-2).map((c) => c.template)).toEqual([snapNameA, "ade@170"]);
    const snapAfter = h.rows("select status from cloud_repo_snapshots where id = ?", "snap_a_warm")[0];
    expect(snapAfter?.status).toBe("failed");

    // A snapshot carries the DAEX it was made on: one release later, or after the channel moved back to an
    // earlier image, a launch starts cold on the channel's own image and is told a new snapshot is coming.
    h.exec("update cloud_repo_snapshots set status = 'ready' where id = ?", "snap_a_warm");
    for (const [i, current] of ["ade@171", "ade@169"].entries()) {
      h.exec("update cloud_settings set value = ? where key = 'template_version'", current);
      const res = await h.req(OWNER_A, "POST", CLOUD_PATHS.launches, h.launchBody(`22222222-2222-4222-8222-22222222223${i}`));
      expect((await res.json() as CloudLaunchRecord).snapshot).toEqual({ used: false, eligible: true, buildQueued: true });
      expect(h.state.creates.at(-1)!.template).toBe(current);
      expect((h.state.creates.at(-1)!.env as Record<string, string>)[CLOUD_SNAPSHOT_ENV.used]).toBeUndefined();
    }
    h.exec("update cloud_settings set value = 'ade@170' where key = 'template_version'");

    // Headroom bump: a 3.5 GB snapshot captured on a 4 GB disk boots onto an 8 GB disk directly
    // (Agent 37 extends the filesystem on create) instead of starting near-full with ~400 MB free.
    h.exec(
      "update cloud_repo_snapshots set status = 'ready', disk_gb = 4, size_bytes = ? where id = ?",
      Math.round(3.5 * 1024 ** 3),
      "snap_a_warm",
    );
    const tightRes = await h.req(OWNER_A, "POST", CLOUD_PATHS.launches, h.launchBody("22222222-2222-4222-8222-222222222244"));
    expect(tightRes.status).toBe(201);
    expect((h.state.creates.at(-1)!.resources as { disk: number }).disk).toBe(8);
  });

  it("runs the background fork->scrub->snapshot pipeline, deletes forks in finally, and aborts on gate failure", async () => {
    const h = await setupHarness();
    const launchRes = await h.req(OWNER_A, "POST", CLOUD_PATHS.launches, h.launchBody("22222222-2222-4222-8222-222222222205"));
    expect(launchRes.status).toBe(201);
    const launched = await launchRes.json() as CloudLaunchRecord;
    const srcId = launched.instanceId!;

    const queued = await enqueueRepoSnapshotBuild(h.env, {
      userId: OWNER_A,
      sourceInstanceId: srcId,
      repoOrigin: "github.com/acme/webapp",
      instanceType: "default",
      region: "us-west",
      channel: "stable",
      baseTemplateVersion: "ade@170",
      diskGb: 8,
      now: NOW,
    });
    expect(queued.queued).toBe(true);

    // Drive job steps: fork -> wait_fork -> scrub -> snapshot (deletes fork immediately!) -> poll.
    let tick = NOW;
    for (let i = 0; i < 6; i += 1) {
      if (i === 4) {
        for (const tpl of h.state.templates.values()) tpl.status = "ready";
      }
      await runCloudJobs(h.env, { ...h.jobDeps, clock: () => tick });
      tick += 60_000;
    }

    expect(h.state.forks).toHaveLength(1);
    const forkId = h.state.forks[0]!.id;
    expect(h.state.deletedInstances).toContain(forkId);
    expect(h.state.snapshots).toHaveLength(1);

    const readyRow = h.rows("select * from cloud_repo_snapshots where id = ?", queued.snapshotId)[0];
    expect(readyRow?.status).toBe("ready");
    expect(readyRow?.revision).toBe(1);
    expect(readyRow?.commit_sha).toBe("aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa");
    expect(readyRow?.size_bytes).toBe(2_100_000_000);

    // Negative gate test on refresh: failed clean-room gate MUST delete fork, NEVER call snapshot,
    // and preserve the prior ready snapshot's status, revision, base_template_version, and disk_gb!
    // It is minutes after the first build: a new DAEX remakes the snapshot without the one-hour wait.
    const goodExec = h.state.execResult;
    h.state.execResult = { exit_code: 1, stdout: "scrub: GATE FAILED: ~/.ade leaked machine-id", stderr: "" };
    const refresh = await enqueueRepoSnapshotBuild(h.env, {
      userId: OWNER_A,
      sourceInstanceId: srcId,
      repoOrigin: "github.com/acme/webapp",
      instanceType: "default",
      region: "us-west",
      channel: "stable",
      baseTemplateVersion: "ade@171",
      diskGb: 16,
      now: tick,
    });
    expect(refresh.queued).toBe(true);
    for (let i = 0; i < 4; i += 1) {
      await runCloudJobs(h.env, { ...h.jobDeps, clock: () => tick });
      tick += 60_000;
    }
    expect(h.state.forks).toHaveLength(2);
    expect(h.state.deletedInstances).toContain(h.state.forks[1]!.id);
    expect(h.state.snapshots).toHaveLength(1);
    const preserved = h.rows(
      "select status, revision, base_template_version, disk_gb from cloud_repo_snapshots where id = ?",
      queued.snapshotId,
    )[0];
    expect(preserved?.status).toBe("ready");
    expect(preserved?.revision).toBe(1);
    expect(preserved?.base_template_version).toBe("ade@170");
    expect(preserved?.disk_gb).toBe(8);

    // A release while a snapshot is being made: it is never published, and its fork goes.
    h.state.execResult = goodExec;
    const outrun = await enqueueRepoSnapshotBuild(h.env, {
      userId: OWNER_A,
      sourceInstanceId: srcId,
      repoOrigin: "github.com/acme/webapp",
      instanceType: "default",
      region: "us-west",
      channel: "stable",
      baseTemplateVersion: "ade@170",
      diskGb: 8,
      now: tick,
      forceRefresh: true,
    });
    expect(outrun.queued).toBe(true);
    h.exec("update cloud_settings set value = 'ade@171' where key = 'template_version'");
    for (let i = 0; i < 4; i += 1) {
      await runCloudJobs(h.env, { ...h.jobDeps, clock: () => tick });
      tick += 60_000;
    }
    expect(h.state.snapshots).toHaveLength(1);
    expect(h.state.deletedInstances).toContain(h.state.forks[2]!.id);
    expect(h.rows("select status, revision from cloud_repo_snapshots where id = ?", queued.snapshotId)[0]).toEqual({ status: "ready", revision: 1 });

    // Account deletion cleans up all snapshots for OWNER_A.
    await deleteCloudAccount(h.env, OWNER_A);
    expect(h.state.deletedTemplates).toContain(readyRow?.snapshot_name);
    expect(h.rows("select id from cloud_repo_snapshots where user_id = ?", OWNER_A)).toEqual([]);
  });

  it("prunes stale snapshots (>14d), deletes orphan forks, and enforces per-account LRU cap", async () => {
    const h = await setupHarness();
    const launchRes = await h.req(OWNER_A, "POST", CLOUD_PATHS.launches, h.launchBody("22222222-2222-4222-8222-222222222206"));
    expect(launchRes.status).toBe(201);
    const srcId = (await launchRes.json() as CloudLaunchRecord).instanceId!;

    for (let i = 0; i < SNAPSHOT_MAX_PER_ACCOUNT; i += 1) {
      const ts = NOW - (SNAPSHOT_MAX_PER_ACCOUNT - i) * 1_000;
      h.exec(
        `insert into cloud_repo_snapshots (
          id, user_id, repo_key, setup_fingerprint, instance_type, region, channel,
          snapshot_name, revision, base_template_version, disk_gb, status,
          last_used_at, created_at, updated_at
        ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        `snap_cap_${i}`,
        OWNER_A,
        `github.com/acme/repo-${i}`,
        "default",
        "default",
        "us-west",
        "stable",
        `ade-rs-cap${String(i).padStart(20, "0")}`,
        1,
        "ade@170",
        8,
        "ready",
        ts,
        ts,
        ts,
      );
    }
    h.exec(
      `insert into cloud_repo_snapshots (
        id, user_id, repo_key, setup_fingerprint, instance_type, region, channel,
        snapshot_name, revision, base_template_version, disk_gb, status,
        fork_instance_id, last_used_at, created_at, updated_at
      ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      "snap_stale",
      OWNER_B,
      "github.com/acme/old",
      "default",
      "default",
      "us-west",
      "stable",
      "ade-rs-stale00000000000000000",
      1,
      "ade@170",
      8,
      "ready",
      "fork_orphan_99",
      NOW - SNAPSHOT_STALE_MS - DAY_MS,
      NOW - SNAPSHOT_STALE_MS - DAY_MS,
      NOW - SNAPSHOT_STALE_MS - DAY_MS,
    );

    const eleventh = await enqueueRepoSnapshotBuild(h.env, {
      userId: OWNER_A,
      sourceInstanceId: srcId,
      repoOrigin: "github.com/acme/repo-new",
      instanceType: "default",
      region: "us-west",
      channel: "stable",
      baseTemplateVersion: "ade@170",
      diskGb: 8,
      now: NOW,
    });
    expect(eleventh.queued).toBe(true);
    let tick = NOW;
    for (let i = 0; i < 6; i += 1) {
      if (i === 4) {
        for (const tpl of h.state.templates.values()) tpl.status = "ready";
      }
      await runCloudJobs(h.env, { ...h.jobDeps, clock: () => tick });
      tick += 60_000;
    }

    // Sweeps 1 stale (>14d) snapshot + 1 LRU-evicted snapshot queued for deletion, plus 1 orphan fork.
    const swept = await sweepRepoSnapshots(h.env, h.provider, tick);
    expect(swept.staleDeleted).toBe(2);
    expect(swept.forksDeleted).toBe(1);
    expect(h.state.deletedInstances).toContain("fork_orphan_99");
    expect(h.state.deletedTemplates).toContain("ade-rs-stale00000000000000000");
    expect(h.rows("select id from cloud_repo_snapshots where user_id = ? and status <> 'deleting'", OWNER_A)).toHaveLength(SNAPSHOT_MAX_PER_ACCOUNT);
    expect(h.rows("select id from cloud_repo_snapshots where id = ?", "snap_cap_0")).toEqual([]);
  });

  it.skipIf(process.platform === "win32")(
    "scrub script removes all planted secrets, rejects unverified lean worktree node_modules, keeps .npm cache, and enforces entrypoint pre-check",
    () => {
      const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "daex-scrub-test-")));
      tempDirs.push(root);
      const home = path.join(root, "home");
      const repo = path.join(home, "Projects", "webapp");
      const entrypoint = path.join(root, "ade-entrypoint.sh");
      fs.mkdirSync(repo, { recursive: true });
      fs.mkdirSync(path.join(home, ".ade", "secrets"), { recursive: true });
      fs.mkdirSync(path.join(home, ".ssh"), { recursive: true });
      fs.mkdirSync(path.join(home, ".config", "gh"), { recursive: true });
      const agy = path.join(home, ".gemini", "antigravity-cli");
      fs.mkdirSync(agy, { recursive: true });
      fs.writeFileSync(path.join(agy, "antigravity-oauth-token"), "private");
      fs.writeFileSync(path.join(agy, "antigravity-oauth-token-unified"), "private");
      fs.mkdirSync(path.join(home, ".claude"), { recursive: true });
      fs.mkdirSync(path.join(home, ".npm", "_cacache", "content-v2"), { recursive: true });

      fs.writeFileSync(path.join(home, ".gitconfig"), "[user]\n\tname = Canary\n\temail = leak@example.com\n");
      fs.writeFileSync(path.join(home, ".git-credentials"), "https://x-access-token:ghp_SECRET@github.com\n");
      fs.writeFileSync(path.join(home, ".npmrc"), "//registry.npmjs.org/:_authToken=npm_SECRET\n");
      fs.writeFileSync(path.join(home, ".ssh", "id_ed25519"), "PRIVATE-KEY-CANARY\n");
      fs.writeFileSync(path.join(home, ".config", "gh", "hosts.yml"), "oauth_token: gho_SECRET\n");
      fs.writeFileSync(path.join(home, ".claude", ".credentials.json"), '{"accessToken":"sk-ant-SECRET"}\n');
      fs.writeFileSync(path.join(home, ".ade", "projects.json"), '{"bad":true}\n');
      fs.writeFileSync(path.join(home, ".ade", "secrets", "vault.json"), '{"key":"VAULT_SECRET"}\n');
      fs.writeFileSync(path.join(home, ".npm", "_cacache", "content-v2", "cached-pkg"), "ok-cache\n");

      const git = (...args: string[]) => execFileSync("git", args, { cwd: repo, encoding: "utf8" });
      git("init", "-q", "-b", "main");
      git("config", "user.email", "canary@example.com");
      git("config", "user.name", "Canary");
      git("config", "commit.gpgsign", "false");
      fs.mkdirSync(path.join(repo, "src"), { recursive: true });
      fs.mkdirSync(path.join(repo, ".ade", "templates"), { recursive: true });
      fs.writeFileSync(path.join(repo, ".ade", ".gitignore"), "worktrees/\nlocal.yaml\n");
      fs.writeFileSync(path.join(repo, ".ade", "templates", ".gitkeep"), "");
      fs.writeFileSync(path.join(repo, "package.json"), '{"name":"webapp"}\n');
      fs.writeFileSync(path.join(repo, "package-lock.json"), '{"lockfileVersion":3}\n');
      fs.writeFileSync(path.join(repo, "src", "index.ts"), "export const x = 1;\n");
      git("add", "-A");
      git("commit", "-qm", "init");
      git("remote", "add", "origin", "https://x-access-token:ghp_SECRET@github.com/acme/webapp.git");
      git("update-ref", "refs/remotes/origin/main", "HEAD");
      git("symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
      git("config", "--local", "daex.leanPrimary", "true");
      git("config", "--local", "credential.https://github.com.helper", "/home/node/.ade/bin/ade git credential");
      git("checkout", "-q", "-b", "feat/secret-branch");
      git("checkout", "-q", "main");
      fs.writeFileSync(path.join(repo, "src", "index.ts"), "dirty local state");
      fs.writeFileSync(path.join(repo, ".env"), "DATABASE_URL=postgres://secret\n");
      fs.writeFileSync(path.join(repo, ".ade", "local.yaml"), "secretToken: runtime-only\n");
      fs.writeFileSync(path.join(repo, ".git", "hooks", "post-checkout"), "#!/bin/sh\necho leaked\n", { mode: 0o755 });
      fs.mkdirSync(path.join(repo, ".ade", "worktrees", "lane1", "node_modules", "left-pad"), { recursive: true });
      fs.writeFileSync(path.join(repo, ".ade", "worktrees", "lane1", "package-lock.json"), '{"lockfileVersion":3}\n');
      fs.writeFileSync(path.join(repo, ".ade", "worktrees", "lane1", "node_modules", "left-pad", "index.js"), "module.exports = 42;\n");
      fs.writeFileSync(path.join(repo, ".ade", "worktrees", "lane1", "node_modules", "left-pad", ".env"), "SECRET_IN_PKG=leak\n");

      // Pre-check refusal when entrypoint lacks brain.snapshot-hold support (exit 4).
      fs.writeFileSync(entrypoint, "#!/bin/sh\n# old entrypoint without hold marker\n");
      const script = buildSnapshotScrubScript({
        expectedOrigin: "https://github.com/acme/webapp.git",
        homeDir: home,
        entrypointPath: entrypoint,
        gateWaitSeconds: 0,
        skipSystemLayer: true,
      });
      let exitCode = 0;
      try {
        execFileSync("/bin/sh", ["-c", script], { encoding: "utf8" });
      } catch (err: unknown) {
        exitCode = (err as { status?: number }).status ?? 1;
      }
      expect(exitCode).toBe(4);

      fs.writeFileSync(entrypoint, `#!/bin/sh\n# supports ${SNAPSHOT_HOLD_MARKER}\n`);
      const stdout = execFileSync("/bin/sh", ["-c", script], { encoding: "utf8" });
      const parsed = parseSnapshotScrubResult({ exitCode: 0, stdout, stderr: "" });
      expect(parsed.gateOk).toBe(true);
      expect(parsed.commitSha).toMatch(/^[0-9a-f]{40}$/);
      expect(parsed.lockfileFingerprint).toMatch(/^[0-9a-f]{64}$/);
      expect(parsed.branch).toBe("main");
      expect(parsed.leanPrimary).toBe(true);
      const marker = ".daex/snapshot-provenance.json";
      expect(JSON.parse(fs.readFileSync(path.join(repo, marker), "utf8"))).toEqual({
        commitSha: git("rev-parse", "HEAD").trim(), originUrl: "https://github.com/acme/webapp.git",
      });
      expect(git("status", "--porcelain", "--", marker)).toBe("");

      expect(fs.readdirSync(path.join(home, ".ade"))).toEqual([SNAPSHOT_HOLD_MARKER]);
      for (const secretPath of [
        ...[".gitconfig", ".git-credentials", ".npmrc", ".ssh", ".config", ".gemini", ".claude"]
          .map((file) => path.join(home, file)),
        path.join(repo, ".env"),
        path.join(repo, ".ade", "local.yaml"),
        path.join(repo, ".ade", "worktrees"),
        path.join(repo, ".git", "hooks", "post-checkout"),
        path.join(repo, ".git", "daex-snapshot-deps"),
        path.join(repo, "src", "index.ts"),
        path.join(repo, "node_modules"),
      ]) {
        expect(fs.existsSync(secretPath)).toBe(false);
      }
      // Git-tracked repo files under .ade/ (such as shared templates) survive cleanly.
      expect(fs.existsSync(path.join(repo, ".ade", "templates", ".gitkeep"))).toBe(true);

      // Verify all three clean-room gate rejection paths exit 3 when violated right before the gate.
      const gateOnly = script.slice(script.indexOf("# 4. Mandatory clean-room verification gate"));
      const runGateOn = (targetRepo: string) => {
        const harness = [
          "#!/bin/sh",
          "set -u",
          `H=${JSON.stringify(home)}`,
          'A="$H/.ade"',
          `HOLD=${JSON.stringify(SNAPSHOT_HOLD_MARKER)}`,
          "GATE_WAIT=0",
          "META_SHA=aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa; META_LOCK=; META_BRANCH=main; META_LEAN=true",
          'say() { echo "scrub: $*"; }',
          `set -- ${JSON.stringify(targetRepo)}`,
          gateOnly,
        ].join("\n");
        try {
          const out = execFileSync("/bin/sh", ["-c", harness], { encoding: "utf8" });
          return { exitCode: 0, stdout: out };
        } catch (err: unknown) {
          const e = err as { status?: number; stdout?: string };
          return { exitCode: e.status ?? 1, stdout: String(e.stdout ?? "") };
        }
      };
      // (a) Gitignored runtime file under tracked .ade/ -> exit 3
      fs.writeFileSync(path.join(repo, ".ade", "local.yaml"), "leaked=1\n");
      const ignoredLeak = runGateOn(repo);
      expect(ignoredLeak.exitCode).toBe(3);
      expect(ignoredLeak.stdout).toContain("repo/.ade/local.yaml");
      fs.rmSync(path.join(repo, ".ade", "local.yaml"), { force: true });
      // (b) Empty forbidden runtime dir .ade/worktrees under tracked .ade/ -> exit 3
      fs.mkdirSync(path.join(repo, ".ade", "worktrees"), { recursive: true });
      const worktreeDirLeak = runGateOn(repo);
      expect(worktreeDirLeak.exitCode).toBe(3);
      expect(worktreeDirLeak.stdout).toContain("repo/.ade/worktrees");
      fs.rmSync(path.join(repo, ".ade", "worktrees"), { recursive: true, force: true });
      // (c) Empty untracked .ade/ dir in a repo with no tracked .ade files -> exit 3
      const repoNoTrackedAde = path.join(home, "Projects", "plain-repo");
      fs.mkdirSync(repoNoTrackedAde, { recursive: true });
      execFileSync("git", ["init", "-q", "-b", "main"], { cwd: repoNoTrackedAde });
      fs.mkdirSync(path.join(repoNoTrackedAde, ".ade"), { recursive: true });
      const emptyUntrackedAdeLeak = runGateOn(repoNoTrackedAde);
      expect(emptyUntrackedAdeLeak.exitCode).toBe(3);
      expect(emptyUntrackedAdeLeak.stdout).toContain("repo/.ade ");
      fs.rmSync(repoNoTrackedAde, { recursive: true, force: true });

      expect(git("remote", "get-url", "origin").trim()).toBe("https://github.com/acme/webapp.git");
      expect(git("branch", "--list").trim()).toBe("* main");
      const localCfg = git("config", "--local", "--list");
      expect(localCfg).not.toContain("credential.");
      expect(localCfg).not.toContain("user.email");
      expect(localCfg).toContain("daex.leanprimary=true");
      expect(fs.readFileSync(path.join(home, ".npm", "_cacache", "content-v2", "cached-pkg"), "utf8")).toBe("ok-cache\n");

      // Full production scrub script must parse cleanly under POSIX /bin/sh and its
      // node-process cleanup snippet must preserve ancestors + Agent 37 runners while
      // still killing project services whose paths contain substrings like "martini".
      const prodScript = buildSnapshotScrubScript();
      execFileSync("/bin/sh", ["-n", "-c", prodScript], { encoding: "utf8" });

      const fakeProc = path.join(root, "fakeproc");
      const fakeBin = path.join(root, "fakebin");
      const killLog = path.join(root, "killed.log");
      fs.mkdirSync(fakeBin, { recursive: true });
      const writeProc = (pid: number, ppid: number, argv: string[]) => {
        const dir = path.join(fakeProc, String(pid));
        fs.mkdirSync(dir, { recursive: true });
        fs.writeFileSync(path.join(dir, "status"), `Name:\tproc${pid}\nPPid:\t${ppid}\n`);
        fs.writeFileSync(path.join(dir, "cmdline"), `${argv.join("\0")}\0`);
      };
      // Synthetic process tree: 1 -> 200 (grandparent wrapper) -> 201 (parent timeout) -> $$ (shell).
      // Plus: 300 (ade-entrypoint), 301 (agent37-init), 302 (/.agent37/bin/agent37-init),
      //       400 (project service in /Projects/martini — MUST be killed), 401 (brain child — MUST be killed),
      //       999 (exited PID with no /proc entry — MUST skip with 0 stderr).
      writeProc(1, 0, ["tini", "--", "/usr/local/bin/ade-entrypoint.sh"]);
      writeProc(200, 1, ["custom-wrapper"]);
      writeProc(201, 200, ["timeout", "-k", "5", "900", "sh"]);
      writeProc(300, 1, ["/bin/sh", "/usr/local/bin/ade-entrypoint.sh"]);
      writeProc(301, 2, ["agent37-init"]);
      writeProc(302, 0, ["/.agent37/bin/agent37-init", "run", "--", "sh"]);
      writeProc(400, 1, ["node", "/home/node/Projects/martini/server.js"]);
      writeProc(401, 1, ["/opt/ade-tools/opencode", "serve"]);
      fs.writeFileSync(
        path.join(fakeBin, "pgrep"),
        "#!/bin/sh\nprintf '1\\n200\\n201\\n300\\n301\\n302\\n400\\n401\\n999\\n'\n",
        { mode: 0o755 },
      );
      const cleanupLines = buildSnapshotNodeProcessCleanupSnippet(fakeProc);
      const harnessScript = [
        "#!/bin/sh",
        "set -u",
        `PATH=${JSON.stringify(fakeBin)}:"$PATH"`,
        'say() { echo "scrub: $*"; }',
        `kill() { printf '%s\\n' "$2" >> ${JSON.stringify(killLog)}; return 0; }`,
        // Point $$'s synthetic /proc status at PPid: 201 so the ancestor walk traverses $$ -> 201 -> 200 -> 1.
        `mkdir -p ${JSON.stringify(fakeProc)}/"$$" && printf 'Name:\\tsh\\nPPid:\\t201\\n' > ${JSON.stringify(fakeProc)}/"$$"/status`,
        ...cleanupLines,
      ].join("\n");
      const cleanupRun = execFileSync("/bin/sh", ["-c", harnessScript], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
      expect(cleanupRun).toContain("killed 400");
      expect(cleanupRun).toContain("killed 401");
      const killedPids = fs.readFileSync(killLog, "utf8").trim().split("\n").filter(Boolean);
      expect(killedPids).toEqual(["400", "401"]);
    },
  );

  it("an outage of the provider reaches Sentry at the third failed tick in a row, not at each one", async () => {
    const h = await setupHarness();
    const sweep = (minute: number, listInstances: () => Promise<CloudInstance[]>) =>
      sweepRepoSnapshots(h.env, { ...h.provider, listInstances }, NOW + minute * 60_000);
    const down = (status: number) => async () => { throw new CloudProviderError("Agent 37 is down.", "provider_error", status); };
    // Two failed ticks, one that works, two more: nothing. The third in a row is the outage.
    await sweep(0, down(503));
    await sweep(10, down(429));
    await sweep(20, async () => []);
    await sweep(30, down(502));
    await sweep(40, down(500));
    expect(sentryCaptureMessageMock).not.toHaveBeenCalled();
    await sweep(50, down(503));
    expect(sentryCaptureMessageMock.mock.calls).toEqual([["cloud.repo_snapshot_provider_orphan_scan_failed", expect.objectContaining({
      tags: expect.objectContaining({ failure_code: "provider_error", provider: "agent37" }),
    })]]);
  });

  it("alerts Sentry via reportCloudFailure on scrub gate & fork delete failures, stays quiet on user-deleted cancel, and tags ade_cloud_action with cloud_snapshot", async () => {
    const h = await setupHarness();
    h.state.posthogEvents = [];
    h.env.POSTHOG_PROJECT_TOKEN = "phc_test_token";
    const pendingAnalytics: Promise<unknown>[] = [];
    const waitUntil = (promise: Promise<unknown>) => { pendingAnalytics.push(promise); };
    const reqWithWait = async (userId: string, method: string, urlPath: string, body?: unknown) => {
      const token = await mintToken({ sub: userId });
      const request = new Request(`https://api.daex.test${urlPath}`, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      });
      return await handleCloudRequest(request, h.env, waitUntil);
    };

    // 1. Cold eligible launch -> ade_cloud_action carries cloud_snapshot: "cold_queued".
    const coldRes = await reqWithWait(OWNER_A, "POST", CLOUD_PATHS.launches, h.launchBody("22222222-2222-4222-8222-222222222211"));
    expect(coldRes.status).toBe(201);
    const srcId = (await coldRes.json() as CloudLaunchRecord).instanceId!;
    await Promise.all(pendingAnalytics.splice(0));
    expect(h.state.posthogEvents.some((e) =>
      e.event === "ade_cloud_action" && (e.properties as Record<string, unknown>)?.cloud_snapshot === "cold_queued",
    )).toBe(true);

    // 2. Scrub gate failure exit 4 (missing brain.snapshot-hold) alerts Sentry with closed failure_code tag.
    // Advance Date.now() past the 1-hour reportCloudFailure throttle window from earlier tests,
    // restoring real wall-clock time before any JWT-authenticated HTTP call.
    let jobClock = NOW;
    let sentryClock = Date.now() + 2 * 60 * 60_000;
    const dateNowSpy = vi.spyOn(Date, "now").mockImplementation(() => sentryClock);
    sentryCaptureMessageMock.mockClear();
    h.state.execResult = { exit_code: 4, stdout: "scrub: ABORT: image entrypoint lacks brain.snapshot-hold support", stderr: "" };
    const q4 = await enqueueRepoSnapshotBuild(h.env, {
      userId: OWNER_A,
      sourceInstanceId: srcId,
      repoOrigin: "github.com/acme/webapp",
      instanceType: "default",
      region: "us-west",
      channel: "stable",
      baseTemplateVersion: "ade@170",
      diskGb: 8,
      now: jobClock,
    });
    expect(q4.queued).toBe(true);
    for (let i = 0; i < 4; i += 1) {
      await runCloudJobs(h.env, { ...h.jobDeps, clock: () => jobClock });
      jobClock += 60_000;
    }
    expect(sentryCaptureMessageMock).toHaveBeenCalledWith(
      "cloud.repo_snapshot_scrub_gate_failed",
      expect.objectContaining({
        fingerprint: ["cloud.repo_snapshot_scrub_gate_failed"],
        tags: expect.objectContaining({
          area: "cloud",
          failure_code: "missing_snapshot_hold",
          failure_reason: "missing_snapshot_hold",
        }),
      }),
    );
    expect(sentryCaptureMessageMock).not.toHaveBeenCalledWith("cloud.job_failed", expect.anything());

    // 3. Scrub gate failure exit 3 + fork delete failure alert Sentry with closed leak-class tags,
    //    NEVER raw paths or matched secret filenames, and NEVER fire a duplicate cloud.job_failed (ADE-WORKERS-1G).
    jobClock += 2 * 60 * 60_000;
    sentryClock += 2 * 60 * 60_000;
    sentryCaptureMessageMock.mockClear();
    h.state.execResult = {
      exit_code: 3,
      stdout: "scrub: GATE FAILED: ade=[secrets] brain=[] leak=[repo/apps/stealth-secret/.env.production ]",
      stderr: "SECRET_VALUE=super-sensitive",
    };
    const q3 = await enqueueRepoSnapshotBuild(h.env, {
      userId: OWNER_A,
      sourceInstanceId: srcId,
      repoOrigin: "github.com/acme/webapp",
      instanceType: "default",
      region: "us-west",
      channel: "stable",
      baseTemplateVersion: "ade@170",
      diskGb: 8,
      now: jobClock,
    });
    expect(q3.queued).toBe(true);
    // Run fork step, then make fork deletion fail on undo so fork_delete_failed fires too.
    await runCloudJobs(h.env, { ...h.jobDeps, clock: () => jobClock });
    const forkId3 = h.state.forks.at(-1)!.id;
    h.state.failDeleteInstanceId = forkId3;
    for (let i = 0; i < 3; i += 1) {
      jobClock += 60_000;
      await runCloudJobs(h.env, { ...h.jobDeps, clock: () => jobClock });
    }
    expect(sentryCaptureMessageMock).toHaveBeenCalledWith(
      "cloud.repo_snapshot_scrub_gate_failed",
      expect.objectContaining({
        tags: expect.objectContaining({
          area: "cloud",
          failure_code: "gate_failed",
          failure_reason: "multiple",
        }),
        extra: { gateCategories: ["ade_dir", "repo_env"] },
      }),
    );
    expect(sentryCaptureMessageMock).not.toHaveBeenCalledWith("cloud.job_failed", expect.anything());
    const sentrySerialized = JSON.stringify(sentryCaptureMessageMock.mock.calls);
    expect(sentrySerialized).not.toContain("stealth-secret");
    expect(sentrySerialized).not.toContain(".env.production");
    expect(sentrySerialized).not.toContain("super-sensitive");
    const failedSnap = await h.env.DB.prepare("select error from cloud_repo_snapshots where id = ?")
      .bind(q3.snapshotId)
      .first<{ error: string | null }>();
    expect(failedSnap?.error).toContain("ade_dir");
    expect(failedSnap?.error).toContain("repo_env");
    expect(failedSnap?.error).not.toContain("stealth-secret");
    expect(failedSnap?.error).not.toContain(".env.production");
    expect(sentryCaptureMessageMock).toHaveBeenCalledWith(
      "cloud.repo_snapshot_fork_delete_failed",
      expect.objectContaining({
        tags: expect.objectContaining({ area: "cloud", failure_reason: "undo_failed" }),
      }),
    );
    h.state.failDeleteInstanceId = undefined;
    dateNowSpy.mockRestore();

    // 4. Normal user-deleted snapshot cancellation MUST NOT alert Sentry!
    jobClock += 2 * 60 * 60_000;
    sentryCaptureMessageMock.mockClear();
    h.state.execResult = undefined;
    const qCancel = await enqueueRepoSnapshotBuild(h.env, {
      userId: OWNER_A,
      sourceInstanceId: srcId,
      repoOrigin: "github.com/acme/other-repo",
      instanceType: "default",
      region: "us-west",
      channel: "stable",
      baseTemplateVersion: "ade@170",
      diskGb: 8,
      now: jobClock,
    });
    expect(qCancel.queued).toBe(true);
    const delRes = await reqWithWait(OWNER_A, "DELETE", `${CLOUD_PATHS.snapshots}/${qCancel.snapshotId}`);
    expect(delRes.status).toBe(200);
    await runCloudJobs(h.env, { ...h.jobDeps, clock: () => jobClock + 60_000 });
    expect(sentryCaptureMessageMock).not.toHaveBeenCalled();

    // 5. Warm snapshot launch -> ade_cloud_action carries cloud_snapshot: "warm".
    h.exec(
      `insert into cloud_repo_snapshots (
        id, user_id, repo_key, setup_fingerprint, instance_type, region, channel,
        snapshot_name, revision, base_template_version, commit_sha, lockfile_fingerprint,
        disk_gb, size_bytes, status, last_used_at, created_at, updated_at
      ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      "snap_warm_ph",
      OWNER_B,
      "github.com/acme/webapp",
      "",
      "default",
      "us-west",
      "stable",
      "ade-rs-cccccccccccccccccccccccc",
      1,
      "ade@170",
      "1111111111111111111111111111111111111111",
      "2222222222222222222222222222222222222222222222222222222222222222",
      8,
      1_500_000_000,
      "ready",
      jobClock,
      jobClock,
      jobClock,
    );
    h.state.posthogEvents.length = 0;
    const warmRes = await reqWithWait(OWNER_B, "POST", CLOUD_PATHS.launches, h.launchBody("22222222-2222-4222-8222-222222222212"));
    expect(warmRes.status).toBe(201);
    await Promise.all(pendingAnalytics.splice(0));
    expect(h.state.posthogEvents.some((e) =>
      e.event === "ade_cloud_action" && (e.properties as Record<string, unknown>)?.cloud_snapshot === "warm",
    )).toBe(true);
  });

  it("adopts an existing ade_snapshot_fork on wait retry with attempts===0 and cleans up tagged forks + alerts Sentry on fork_timeout", async () => {
    const h = await setupHarness();
    const launchRes = await h.req(OWNER_A, "POST", CLOUD_PATHS.launches, h.launchBody("22222222-2222-4222-8222-222222222221"));
    expect(launchRes.status).toBe(201);
    const srcId = (await launchRes.json() as CloudLaunchRecord).instanceId!;

    let jobClock = NOW;
    let sentryClock = Date.now() + 8 * 60 * 60_000;
    vi.spyOn(Date, "now").mockImplementation(() => sentryClock);

    // 1. First stepFork times out (504) AFTER Agent 37 actually created the fork in `provisioning` state.
    // `wait` keeps `attempts === 0`. Next tick MUST adopt that fork instead of calling forkInstance again!
    h.state.timeoutForkOnceAndCreateStatus = "provisioning";
    const queued = await enqueueRepoSnapshotBuild(h.env, {
      userId: OWNER_A,
      sourceInstanceId: srcId,
      repoOrigin: "github.com/acme/webapp",
      instanceType: "default",
      region: "us-west",
      channel: "stable",
      baseTemplateVersion: "ade@170",
      diskGb: 12,
      now: jobClock,
    });
    expect(queued.queued).toBe(true);

    // Tick 1: forkInstance creates fork (provisioning) then returns 504 -> stepFork waits with attempts === 0.
    await runCloudJobs(h.env, { ...h.jobDeps, clock: () => jobClock });
    expect(h.state.forks).toHaveLength(1);
    const createdForkId = h.state.forks[0]!.id;
    const jobAfterWait = h.rows("select step, attempts from cloud_jobs where job_id = ?", queued.jobId)[0];
    expect(jobAfterWait).toEqual({ step: "fork", attempts: 0 });

    // Tick 2 (after 15s wait, still attempts===0): adopts provisioning fork, persists fork_instance_id, transitions to wait_fork.
    jobClock += 20_000;
    await runCloudJobs(h.env, { ...h.jobDeps, clock: () => jobClock });
    expect(h.state.forks).toHaveLength(1);
    const snapRowAfterAdopt = h.rows("select fork_instance_id from cloud_repo_snapshots where id = ?", queued.snapshotId)[0];
    expect(snapRowAfterAdopt?.fork_instance_id).toBe(createdForkId);
    const jobAfterAdopt = h.rows("select step from cloud_jobs where job_id = ?", queued.jobId)[0];
    expect(jobAfterAdopt?.step).toBe("wait_fork");

    // Mark adopted fork running and drive remaining steps to ready -> zero duplicate forks created!
    h.state.instances.get(createdForkId)!.status = "running";
    for (let i = 0; i < 6; i += 1) {
      jobClock += 60_000;
      if (i === 3) {
        for (const tpl of h.state.templates.values()) tpl.status = "ready";
      }
      await runCloudJobs(h.env, { ...h.jobDeps, clock: () => jobClock });
    }
    expect(h.state.forks).toHaveLength(1);
    expect(h.state.deletedInstances).toContain(createdForkId);
    expect(h.rows("select status from cloud_repo_snapshots where id = ?", queued.snapshotId)[0]?.status).toBe("ready");

    // 2. When stepFork hits fork_timeout past FORK_READY_MAX_MS, it alerts Sentry AND sweeps any tagged orphan forks.
    jobClock += 2 * 60 * 60_000;
    sentryClock += 2 * 60 * 60_000;
    sentryCaptureMessageMock.mockClear();
    h.state.failAllForks = true;
    const timedOut = await enqueueRepoSnapshotBuild(h.env, {
      userId: OWNER_A,
      sourceInstanceId: srcId,
      repoOrigin: "github.com/acme/timeout-repo",
      instanceType: "default",
      region: "us-west",
      channel: "stable",
      baseTemplateVersion: "ade@170",
      diskGb: 12,
      now: jobClock,
    });
    expect(timedOut.queued).toBe(true);

    // Tick 1 fails with 504 -> waits. Then forkInstance creates a fork and times out past FORK_READY_MAX_MS.
    await runCloudJobs(h.env, { ...h.jobDeps, clock: () => jobClock });
    h.state.failAllForks = false;
    h.state.timeoutForkOnceAndCreateStatus = "running";
    jobClock += 6 * 60_000;
    await runCloudJobs(h.env, { ...h.jobDeps, clock: () => jobClock });
    const leakedForkId = h.state.forks.at(-1)!.id;
    expect(h.state.deletedInstances).toContain(leakedForkId);
    expect(h.state.instances.has(leakedForkId)).toBe(false);
    expect(sentryCaptureMessageMock).toHaveBeenCalledWith(
      "cloud.repo_snapshot_step_failed",
      expect.objectContaining({
        tags: expect.objectContaining({ area: "cloud", failure_step: "fork", failure_code: "fork_timeout" }),
      }),
    );
  });

  it("retries a transient /snapshot error on the kept fork and adopts a revision an errored call already published", async () => {
    const h = await setupHarness();
    const d = await snapshotJobDriver(h, "22222222-2222-4222-8222-222222222231");
    const runAt = d.runAt;
    const enqueue = (baseTemplateVersion: string) => d.enqueue("github.com/acme/webapp", baseTemplateVersion);
    const jobOf = (jobId: string) => h.rows("select step, state from cloud_jobs where job_id = ?", jobId)[0]!;
    const rowOf = (id: string) => h.rows("select status, revision, base_template_version from cloud_repo_snapshots where id = ?", id)[0]!;

    // First build: Agent 37 answers the first /snapshot with "busy changing state".
    h.state.snapshotFailures = [{ status: 409, code: "try_again" }];
    const first = await enqueue("ade@170");
    await runAt(NOW); // fork + scrub
    await runAt(NOW + 1_000); // snapshot -> try_again
    const forkId = h.state.forks[0]!.id;
    expect(h.state.snapshotPosts).toBe(1);
    expect(h.state.deletedInstances).not.toContain(forkId);
    expect(jobOf(first.jobId!)).toMatchObject({ step: "snapshot", state: "running" });

    await runAt(NOW + 20_000); // retry: nothing published yet -> publishes rev 1
    expect(h.state.snapshotPosts).toBe(2);
    expect(h.state.deletedInstances).toContain(forkId);
    expect(rowOf(first.snapshotId!)).toMatchObject({ status: "saving", revision: 1 });
    for (const tpl of h.state.templates.values()) tpl.status = "ready";
    await runAt(NOW + 60_000);
    expect(rowOf(first.snapshotId!)).toMatchObject({ status: "ready", revision: 1 });

    // Refresh: a /snapshot that publishes rev 2 but answers 504 is adopted, never published twice.
    const tick = NOW + 3 * 60 * 60_000;
    d.clock.now = tick;
    h.state.snapshotFailures = [{ status: 504, code: "timeout", publish: true }];
    h.exec("update cloud_settings set value = 'ade@171' where key = 'template_version'");
    const refresh = await enqueue("ade@171");
    await runAt(tick);
    await runAt(tick + 1_000);
    const refreshFork = h.state.forks[1]!.id;
    expect(h.state.snapshotPosts).toBe(3);
    expect(h.state.deletedInstances).not.toContain(refreshFork);
    expect(rowOf(refresh.snapshotId!)).toMatchObject({ status: "ready", revision: 1, base_template_version: "ade@170" });

    await runAt(tick + 20_000);
    expect(h.state.snapshotPosts).toBe(3);
    expect(h.state.deletedInstances).toContain(refreshFork);
    expect(rowOf(refresh.snapshotId!)).toMatchObject({ status: "saving", revision: 2, base_template_version: "ade@171" });
    expect(jobOf(refresh.jobId!).step).toBe("poll");
  });

  it("fails once the /snapshot retry budget runs out or at once on a refusal, and never adopts a failed build's leftover revision", async () => {
    const h = await setupHarness();
    const d = await snapshotJobDriver(h, "22222222-2222-4222-8222-222222222232");
    const runAt = d.runAt;
    const enqueue = (repoOrigin: string) => d.enqueue(repoOrigin, "ade@170");

    h.state.snapshotFailAlways = { status: 503, code: "upstream_unreachable" };
    const busy = await enqueue("github.com/acme/webapp");
    for (let t = NOW; t <= NOW + 5 * 60_000; t += 60_000) await runAt(t);
    const busyFork = h.state.forks[0]!.id;
    expect(h.state.snapshotPosts).toBeGreaterThan(1);
    expect(h.state.deletedInstances).toContain(busyFork);
    expect(h.state.templates.size).toBe(0);
    expect(h.rows("select state from cloud_jobs where job_id = ?", busy.jobId)[0]?.state).toBe("failed");
    expect(h.rows("select status from cloud_repo_snapshots where id = ?", busy.snapshotId)[0]?.status).toBe("failed");

    // A 400 fails at once, even though (here) Agent 37 published a revision before refusing.
    h.state.snapshotFailAlways = undefined;
    h.state.snapshotFailures = [{ status: 400, code: "invalid_request", publish: true }];
    const postsBefore = h.state.snapshotPosts ?? 0;
    const refused = await enqueue("github.com/acme/other");
    await runAt(d.clock.now + 1_000);
    await runAt(d.clock.now);
    expect(h.state.snapshotPosts).toBe(postsBefore + 1);
    expect(h.state.deletedInstances).toContain(h.state.forks[1]!.id);
    expect(h.rows("select state from cloud_jobs where job_id = ?", refused.jobId)[0]?.state).toBe("failed");

    // The rebuild reuses that name (D1 revision 0): a retry must not adopt the failed build's leftover rev 1.
    h.state.snapshotFailures = [{ status: 409, code: "try_again" }];
    const rebuild = await enqueue("github.com/acme/other");
    expect(rebuild.snapshotId).toBe(refused.snapshotId);
    for (let i = 1; i <= 3; i += 1) await runAt(d.clock.now + 20_000);
    expect(h.state.snapshotPosts).toBe(postsBefore + 3);
    expect(h.rows("select status, revision from cloud_repo_snapshots where id = ?", rebuild.snapshotId)[0]).toEqual({ status: "saving", revision: 2 });
  });

  it("preserves snapshot state, guarded last_used_at, retry rollback, metadata stripping, and exactly-once ade_cloud_action across 524/cron/list adoptions", async () => {
    const h = await setupHarness();
    h.state.posthogEvents = [];
    h.env.POSTHOG_PROJECT_TOKEN = "phc_test_token";
    const pendingAnalytics: Promise<unknown>[] = [];
    const waitUntil = (promise: Promise<unknown>) => { pendingAnalytics.push(promise); };
    const flushAnalytics = async () => { await Promise.all(pendingAnalytics.splice(0)); };
    const reqWithWait = async (userId: string, method: string, urlPath: string, body?: unknown) => {
      const token = await mintToken({ sub: userId });
      return await handleCloudRequest(new Request(`https://api.daex.test${urlPath}`, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          ...(body !== undefined ? { "content-type": "application/json" } : {}),
        },
        ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      }), h.env, waitUntil);
    };
    const actionEvents = () => h.state.posthogEvents!
      .filter((event) => event.event === "ade_cloud_action")
      .map((event) => event.properties as Record<string, unknown>);

    // 1. Cold eligible launch hits 524 -> GET /cloud/launches/:id adopts it, restores snapshot_info_json,
    //    emits ade_cloud_action once (no double-emit on replay/poll), and enqueues snapshot build on done.
    const coldLaunchId = "22222222-2222-4222-8222-222222222291";
    h.state.timeoutCreateOnce524 = true;
    const coldStart = await reqWithWait(OWNER_A, "POST", CLOUD_PATHS.launches, h.launchBody(coldLaunchId));
    expect(coldStart.status).toBe(409);
    await flushAnalytics();
    expect(actionEvents()).toHaveLength(0);

    const coldCreatePayload = h.state.creates.at(-1)!;
    const coldInstId = "inst524cold";
    h.state.instances.set(coldInstId, {
      id: coldInstId,
      name: String(coldCreatePayload.name ?? coldInstId),
      status: "running",
      type: "default",
      region: "us-west",
      resources: { cpu: 2, memory: 4, disk: 8 },
      metadata: (coldCreatePayload.metadata ?? {}) as Record<string, string>,
      template: "ade@170",
      created: Math.floor(NOW / 1000),
      createdAt: new Date(NOW).toISOString(),
    } as unknown as CloudInstance);
    h.exec("update cloud_launches set updated_at = updated_at - 15000 where launch_id = ?", coldLaunchId);

    const coldPolled = await reqWithWait(OWNER_A, "GET", `${CLOUD_PATHS.launches}/${coldLaunchId}`);
    expect(coldPolled.status).toBe(200);
    expect(await coldPolled.json()).toMatchObject({
      launchId: coldLaunchId,
      state: "joining",
      instanceId: coldInstId,
      snapshot: { used: false, eligible: true, buildQueued: true },
    });
    // Repeat poll + replay POST must not double-emit ade_cloud_action.
    expect((await reqWithWait(OWNER_A, "GET", `${CLOUD_PATHS.launches}/${coldLaunchId}`)).status).toBe(200);
    expect((await reqWithWait(OWNER_A, "POST", CLOUD_PATHS.launches, h.launchBody(coldLaunchId))).status).toBe(200);
    await flushAnalytics();
    expect(actionEvents()).toEqual([expect.objectContaining({ action: "create", cloud_snapshot: "cold_queued" })]);

    const doneRes = await reqWithWait(OWNER_A, "PUT", `${CLOUD_PATHS.launches}/${coldLaunchId}/stages`, {
      state: "done",
      stages: [{ id: "environment", status: "done" }],
    });
    expect(doneRes.status).toBe(200);
    await flushAnalytics();
    expect(h.rows("select kind from cloud_jobs where user_id = ? and kind = 'repo_snapshot'", OWNER_A)).toHaveLength(1);

    // 2. Warm snapshot launch hits 524 -> minute cron adopts it, sets snapshot.used=true, updates last_used_at
    //    without touching updated_at or deleting rows, and emits ade_cloud_action once with cloud_snapshot="warm".
    h.state.posthogEvents.length = 0;
    const warmSnapName = "ade-rs-524warm000000000000000000";
    const testNow = Date.now();
    const seededAt = testNow - 60_000;
    h.exec(
      `insert into cloud_repo_snapshots (
        id, user_id, repo_key, setup_fingerprint, instance_type, region, channel,
        snapshot_name, revision, base_template_version, commit_sha, lockfile_fingerprint,
        disk_gb, size_bytes, status, last_used_at, created_at, updated_at
      ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      "snap_524_warm", OWNER_B, "github.com/acme/webapp", "", "default", "us-west", "stable",
      warmSnapName, 1, "ade@170", "1111111111111111111111111111111111111111", null, 8, 1_200_000_000,
      "ready", seededAt, seededAt, seededAt,
    );
    h.exec(
      `insert into cloud_repo_snapshots (
        id, user_id, repo_key, setup_fingerprint, instance_type, region, channel,
        snapshot_name, revision, base_template_version, commit_sha, lockfile_fingerprint,
        disk_gb, size_bytes, status, last_used_at, created_at, updated_at
      ) values (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      "snap_524_deleting", OWNER_B, "github.com/acme/other-del", "", "default", "us-west", "stable",
      "ade-rs-524del0000000000000000000", 1, "ade@170", null, null, 8, 1_200_000_000,
      "deleting", seededAt, seededAt, seededAt,
    );
    const warmLaunchId = "22222222-2222-4222-8222-222222222292";
    h.state.timeoutCreateOnce524 = true;
    const warmStart = await reqWithWait(OWNER_B, "POST", CLOUD_PATHS.launches, h.launchBody(warmLaunchId));
    expect(warmStart.status).toBe(409);

    const warmCreatePayload = h.state.creates.at(-1)!;
    const warmInstId = "inst524warm";
    h.state.instances.set(warmInstId, {
      id: warmInstId,
      name: String(warmCreatePayload.name ?? warmInstId),
      status: "running",
      type: "default",
      region: "us-west",
      resources: { cpu: 2, memory: 4, disk: 8 },
      metadata: (warmCreatePayload.metadata ?? {}) as Record<string, string>,
      template: `${warmSnapName}@1`,
      created: Math.floor(NOW / 1000),
      createdAt: new Date(NOW).toISOString(),
    } as unknown as CloudInstance);

    const tickAt = testNow + 5_000;
    await runCloudMinuteCron(h.env, { now: tickAt, provider: h.provider, waitUntil });
    await flushAnalytics();
    expect(actionEvents()).toEqual([expect.objectContaining({ action: "create", cloud_snapshot: "warm" })]);
    expect(h.rows("select last_used_at, updated_at from cloud_repo_snapshots where id = ?", "snap_524_warm")[0]).toEqual({
      last_used_at: tickAt,
      updated_at: seededAt,
    });
    expect(h.rows("select last_used_at, updated_at from cloud_repo_snapshots where id = ?", "snap_524_deleting")[0]).toEqual({
      last_used_at: seededAt,
      updated_at: seededAt,
    });
    const warmPolled = await reqWithWait(OWNER_B, "GET", `${CLOUD_PATHS.launches}/${warmLaunchId}`);
    expect(await warmPolled.json()).toMatchObject({
      launchId: warmLaunchId,
      state: "joining",
      instanceId: warmInstId,
      snapshot: { used: true, eligible: true, buildQueued: false },
    });

    // 3. Client metadata spoofing is stripped on POST /cloud/instances; direct /fork stamps ade_copied_from
    //    so a timed-out fork adopted by GET /cloud/instances records action="copy" without cloud_snapshot.
    h.state.posthogEvents.length = 0;
    const spoofRes = await reqWithWait(OWNER_B, "POST", "/cloud/instances", {
      type: "default",
      resources: { cpu: 2, memory: 4 },
      metadata: { ade_repo_snapshot: "1", ade_copied_from: "inst_fake" },
    });
    expect(spoofRes.status).toBe(201);
    const spoofedSentMeta = (h.state.creates.at(-1)!.metadata ?? {}) as Record<string, string>;
    expect(spoofedSentMeta.ade_repo_snapshot).toBeUndefined();
    expect(spoofedSentMeta.ade_copied_from).toBeUndefined();
    await flushAnalytics();
    expect(actionEvents()).toEqual([expect.objectContaining({ action: "create", cloud_snapshot: "cold" })]);

    h.state.posthogEvents.length = 0;
    h.state.timeoutForkOnceAndCreateStatus = "running";
    const forkReq = await reqWithWait(OWNER_B, "POST", `/cloud/instances/${warmInstId}/fork`, {
      metadata: { ade_request_id: "req-direct-fork-504" },
    });
    expect(forkReq.status).toBe(504);
    expect((await reqWithWait(OWNER_B, "GET", "/cloud/instances")).status).toBe(200);
    await flushAnalytics();
    const copyEvents = actionEvents();
    expect(copyEvents).toHaveLength(1);
    expect(copyEvents[0]).toMatchObject({ action: "copy" });
    expect(copyEvents[0]?.cloud_snapshot).toBeUndefined();

    // 4. Failed launch retry preserves snapshot_info_json if delete fails, and clears it once released.
    h.exec("update cloud_launches set state = 'failed', error = 'setup failed' where launch_id = ?", warmLaunchId);
    Object.assign(h.state, { failDeleteInstanceId: warmInstId, failDeleteStatus: 400 });
    const retryDeleteFailed = await reqWithWait(OWNER_B, "POST", CLOUD_PATHS.launches, h.launchBody(warmLaunchId, { retry: true }));
    expect(retryDeleteFailed.status).toBe(503);
    expect(h.rows("select state, snapshot_info_json from cloud_launches where launch_id = ?", warmLaunchId)[0]).toEqual({
      state: "failed",
      snapshot_info_json: JSON.stringify({ used: true, eligible: true, buildQueued: false }),
    });
    h.state.failDeleteInstanceId = undefined;
    h.exec("update cloud_repo_snapshots set status = 'failed' where id = ?", "snap_524_warm");
    const retryOk = await reqWithWait(OWNER_B, "POST", CLOUD_PATHS.launches, h.launchBody(warmLaunchId, { retry: true }));
    expect(retryOk.status).toBe(201);
    expect(await retryOk.json()).toMatchObject({
      launchId: warmLaunchId,
      snapshot: { used: false, eligible: true, buildQueued: true },
    });
    await flushAnalytics();
  });
});
