import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { CloudLaunchList, CloudLaunchRecord } from "../src/cloud/contract";
import { goneFromProviderStatements, LAUNCH_COMPUTER_DELETED, type ComputerRow } from "../src/cloud/store";
import { buildCloudHarness, computer, NOW, OWNER, providerCalls, seedAccount, type Harness } from "./cloudAccountHarness";
import { mintToken } from "./jwks";

/**
 * How a launch ends when its computer goes away, through the real routes and
 * SQL. A lane that somebody deleted read "Lane setup failed" with a Retry that
 * did nothing, though its agent had done the whole job.
 */

const LAUNCH = "4550e025-202a-47d6-b902-2455740981f4";
const MADE = "madenew12345";
const start = {
  launchId: LAUNCH,
  kind: "chat",
  sizeId: "small",
  project: { origin: "https://github.com/Acme/Widgets.git" },
  lane: { id: "5d1e8a3c-2b4f-4e6a-9c7d-1f0b3a5e8c21", name: "Fix the login page" },
  chat: { provider: "codex", modelId: "gpt-5", permissions: "full-auto", prompt: "Fix the login page." },
};
/** What the computer reports while its agent works and npm install still runs. */
const working = [{ id: "agent", label: "Start the agent", status: "done" }, { id: "environment", label: "Set up", status: "running" }];

let clock = NOW;
let harness: Harness;
const originalFetch = globalThis.fetch;

beforeEach(async () => {
  clock = NOW;
  const token = await mintToken({ sub: OWNER });
  vi.spyOn(Date, "now").mockImplementation(() => clock);
  harness = buildCloudHarness({ getToken: () => token, getClock: () => clock });
  Object.assign(harness.env, { CLERK_SECRET_KEY: "sk_test", CLOUD_LAUNCH_JOIN_KEY: "join-key-test", WEB_CLIENT_ORIGIN: "https://app.test" });
  seedAccount(harness, OWNER);
  harness.insert("cloud_settings", { key: "template_version", value: "ade@3", updated_at: NOW });
  expect((await harness.send(OWNER, "POST", "/cloud/launches", start)).status).toBe(201);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  globalThis.fetch = originalFetch;
});

const agentRuns = async () => expect((await harness.send(OWNER, "PUT", `/cloud/launches/${LAUNCH}/stages`, { state: "running", sessionId: LAUNCH, stages: working })).status).toBe(200);
const personDeletes = async () => expect((await harness.send(OWNER, "DELETE", `/cloud/instances/${MADE}`)).status).toBe(200);
const providerLoses = async () => {
  harness.net.instances.delete(MADE);
  await harness.env.DB.batch(goneFromProviderStatements(harness.env, computer(harness, MADE) as unknown as ComputerRow, clock));
};
const record = async () => await (await harness.send(OWNER, "GET", `/cloud/launches/${LAUNCH}`)).json() as CloudLaunchRecord;
const listed = async () => (await (await harness.send(OWNER, "GET", "/cloud/launches?active=1")).json() as CloudLaunchList).launches.map((launch) => launch.launchId);

it.each([
  ["the person deletes the lane", personDeletes],
  ["the provider loses the computer", providerLoses],
])("a launch whose agent started never failed, with a setup step still running: %s", async (_label, goes) => {
  await agentRuns();
  await goes();
  expect(await record()).toMatchObject({ state: "done", error: null, computerDeleted: true, sessionId: LAUNCH });
  expect(await listed()).toEqual([]);
});

it.each([
  ["still in setup", null],
  ["already failed", "The clone failed."],
])("a lane that the person deletes before its agent started ends quietly: %s", async (_label, error) => {
  if (error) harness.exec("update cloud_launches set state = 'failed', error = ? where launch_id = ?", error, LAUNCH);
  await personDeletes();
  expect(await record()).toMatchObject({ state: "cancelled", computerDeleted: true });
  expect(await listed()).toEqual([]);
});

it("a computer that nobody deleted, gone before the agent started, failed, and its Retry makes a new one", async () => {
  await providerLoses();
  expect(await record()).toMatchObject({ state: "failed", error: LAUNCH_COMPUTER_DELETED, computerDeleted: true });
  expect(await listed()).toEqual([LAUNCH]);

  expect((await harness.send(OWNER, "POST", "/cloud/launches", { ...start, retry: true })).status).toBe(201);
  expect(providerCalls(harness, /POST .*\/instances$/)).toHaveLength(2);
  expect((await record()).computerDeleted).toBeUndefined();
});

it("a launch whose agent could not start is retried on a new computer once its own is gone, and never before", async () => {
  expect((await harness.send(OWNER, "PUT", `/cloud/launches/${LAUNCH}/stages`, { state: "failed", error: "The agent didn't start.", stages: [{ id: "agent", label: "Start the agent", status: "failed" }] })).status).toBe(200);
  const retry = () => harness.send(OWNER, "POST", "/cloud/launches", { ...start, retry: true });
  expect(((await (await retry()).json()) as CloudLaunchRecord).state).toBe("failed");
  await providerLoses();
  expect((await retry()).status).toBe(201);
});

it("migration 0164 takes away the failure of a launch whose agent had started, and leaves the others", async () => {
  const migration = readFileSync(join(__dirname, "../migrations/0164_launches_of_deleted_lanes.sql"), "utf8");
  await agentRuns();
  harness.exec("update cloud_launches set state = 'failed', error = ? where launch_id = ?", LAUNCH_COMPUTER_DELETED, LAUNCH);
  expect(await listed()).toEqual([LAUNCH]);
  harness.exec(migration);
  expect(await record()).toMatchObject({ state: "done", error: null, computerDeleted: true });
  expect(await listed()).toEqual([]);

  harness.exec("update cloud_launches set state = 'failed', error = ?, session_id = null, stages_json = null where launch_id = ?", LAUNCH_COMPUTER_DELETED, LAUNCH);
  harness.exec(migration);
  expect((await record()).state).toBe("failed");
});
