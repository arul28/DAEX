import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { expireChatMessages } from "../src/cloud/chatMessages";
import type { CloudLaunchList, CloudLaunchRecord } from "../src/cloud/contract";
import { closedComputerStatements, COMPUTER_DELETED_CLAIMED_ERROR, goneFromProviderStatements, LAUNCH_COMPUTER_DELETED, type ComputerRow } from "../src/cloud/store";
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
  chat: { provider: "grok", modelId: "grok/grok-4", permissions: "full-auto", prompt: "Fix the login page." },
};
/** An npm install that still runs in the background. */
const SETUP = [{ id: "environment", label: "Set up", status: "running" }];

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

const reports = async (state: string, agent: string, error?: string) => expect((await harness.send(OWNER, "PUT", `/cloud/launches/${LAUNCH}/stages`, {
  state, sessionId: LAUNCH, ...(error ? { error } : {}), stages: [{ id: "agent", label: "Start the agent", status: agent }, ...SETUP],
})).status).toBe(200);
const personDeletes = async () => expect((await harness.send(OWNER, "DELETE", `/cloud/instances/${MADE}`)).status).toBe(200);
const row = () => computer(harness, MADE) as unknown as ComputerRow;
const providerLoses = async () => {
  harness.net.instances.delete(MADE);
  await harness.env.DB.batch(goneFromProviderStatements(harness.env, row(), clock));
};
/** The move's own delete of the computer that its lane left. */
const laneMoves = async () => {
  await harness.env.DB.batch(closedComputerStatements(harness.env, row(), { who: "move", reason: "moved", events: null }, clock));
};
const record = async () => await (await harness.send(OWNER, "GET", `/cloud/launches/${LAUNCH}`)).json() as CloudLaunchRecord;
const listed = async () => (await (await harness.send(OWNER, "GET", "/cloud/launches?active=1")).json() as CloudLaunchList).launches.map((launch) => launch.launchId);
const retry = async () => (await harness.send(OWNER, "POST", "/cloud/launches", { ...start, retry: true })).status;
const computersMade = () => providerCalls(harness, /POST .*\/instances$/).length;

it.each([
  ["before DAEX joined", "joining", null, {}],
  ["while it waits for the sign-in, by an app that wakes nothing", "waiting_for_sign_in", "key-new", { onlyIfRunning: true }],
])("no command runs before its use is written, and then a cancel keeps the computer: %s", async (_label, state, machineKey, how) => {
  harness.exec("update cloud_launches set state = ? where launch_id = ?", state, LAUNCH);
  harness.exec("update cloud_computers set machine_key = ? where instance_id = ?", machineKey, MADE);
  const command = async () => [
    (await harness.send(OWNER, "POST", `/cloud/instances/${MADE}/exec`, { command: "touch notes", ...how })).status,
    providerCalls(harness, /POST .*\/exec$/).filter((call) => call.body?.command === "touch notes").length,
  ];
  harness.exec("create trigger use_down before update of computer_used_at on cloud_launches begin select raise(abort, 'D1 is down'); end");
  expect(await command()).toEqual([503, 0]);
  harness.exec("drop trigger use_down");
  // A delete that claimed it first may have read "unused" already.
  harness.exec("update cloud_computers set idle_deleting_at = ? where instance_id = ?", clock, MADE);
  expect(await command()).toEqual([409, 0]);
  const used = () => harness.row("select computer_used_at from cloud_launches where launch_id = ?", LAUNCH).computer_used_at;
  expect(used()).toBeNull();
  harness.exec("update cloud_computers set idle_deleting_at = null where instance_id = ?", MADE);
  expect(await command()).toEqual([200, 1]);
  expect(used()).toBe(clock);
  expect((await harness.send(OWNER, "DELETE", `/cloud/launches/${LAUNCH}`)).status).toBe(200);
  expect([(await record()).state, computer(harness, MADE).deleted_at]).toEqual(["cancelled", null]);
});

it("runs a command without a launch but refuses one whose computer closed during the running check", async () => {
  harness.exec("delete from cloud_launches where launch_id = ?", LAUNCH);
  const command = () => harness.send(OWNER, "POST", `/cloud/instances/${MADE}/exec`, { command: "touch notes", onlyIfRunning: true });
  expect((await command()).status).toBe(200);
  harness.net.after.push({ match: /GET .*\/instances\/madenew12345$/, run: () => {
    harness.exec("update cloud_computers set deleted_at = ? where instance_id = ?", clock, MADE);
  } });
  expect((await command()).status).toBe(409);
  expect(providerCalls(harness, /POST .*\/exec$/).filter((call) => call.body?.command === "touch notes")).toHaveLength(1);
});

it.each([
  ["the person deletes the lane", personDeletes],
  ["the provider loses the computer", providerLoses],
  ["the lane moves", laneMoves],
])("a launch whose agent started never failed, with a setup step still running: %s", async (_label, goes) => {
  await reports("running", "done");
  await goes();
  expect(await record()).toMatchObject({ state: "cancelled", computerDeleted: true, computerInUse: false, computerDeletedBy: goes === personDeletes ? "person" : "other" });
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
  expect(await retry()).toBe(201);
  expect(computersMade()).toBe(2);
  expect((await record()).computerDeleted).toBeUndefined();
});

it("a failed launch whose lane moved keeps its own failure", async () => {
  harness.exec("update cloud_launches set state = 'failed', error = 'The clone failed.' where launch_id = ?", LAUNCH);
  await laneMoves();
  expect(await record()).toMatchObject({ state: "failed", error: "The clone failed." });
});

it("a computer lost while its agent started says so, runs no prompt twice, and its cancel clears it", async () => {
  // The session id is stored before the first message goes out: it proves no start.
  await reports("running", "running");
  await providerLoses();
  const lost = await record();
  expect(lost).toMatchObject({ state: "failed", computerDeleted: true });
  expect(lost.error).not.toMatch(/Retry/);
  expect(lost.error).toMatch(/Check the chat/);
  await retry();
  expect(computersMade()).toBe(1);
  expect(await listed()).toEqual([LAUNCH]);

  expect((await harness.send(OWNER, "DELETE", `/cloud/launches/${LAUNCH}`)).status).toBe(200);
  expect((await record()).state).toBe("cancelled");
  expect(await listed()).toEqual([]);
});

it("a row saved as failed after its agent started reads cancelled, leaves the list, and takes a cancel", async () => {
  await reports("running", "done");
  await providerLoses();
  harness.exec("update cloud_launches set state = 'failed', error = ? where launch_id = ?", LAUNCH_COMPUTER_DELETED, LAUNCH);
  expect(await record()).toMatchObject({ state: "cancelled", computerDeleted: true });
  expect(await listed()).toEqual([]);
  const cancel = await harness.send(OWNER, "DELETE", `/cloud/launches/${LAUNCH}`);
  expect(cancel.status).toBe(200);
  expect(await cancel.json()).toMatchObject({ state: "cancelled" });
  await retry();
  expect(computersMade()).toBe(1);
});

it("a later launch hides the older failure of its lane, also after a cancel", async () => {
  await personDeletes();
  harness.exec(`insert into cloud_launches (launch_id, user_id, kind, state, error, lane_id, stages_json, created_at, updated_at, expires_at)
    select 'older', user_id, kind, 'failed', 'The clone failed.', lane_id, '[]', created_at - 1000, updated_at, expires_at from cloud_launches where launch_id = ?`, LAUNCH);
  expect(await listed()).toEqual([]);
  harness.exec("update cloud_launches set error = 'Cancelled.' where launch_id = ?", LAUNCH);
  expect(await listed()).toEqual([]);
  harness.exec("update cloud_launches set state = 'draft' where launch_id = ?", LAUNCH);
  expect(await listed()).toEqual(["older"]);
});

it.each([["failed", "pending"], ["failed", "running"], ["cancelled", "done"]])(
  "never says that a message was not sent: a %s launch with its agent stage %s", async (ended, agent) => {
    harness.env.CLOUD_CHAT_MASTER_KEY = Buffer.alloc(32, 4).toString("base64");
    const messages = `/cloud/launches/${LAUNCH}/messages`;
    for (const messageId of ["waits", "claimed"]) expect((await harness.send(OWNER, "POST", messages, { messageId, text: messageId })).status).toBe(201);
    harness.exec("insert into cloud_chat_copies (user_id, machine_key, chat_id, lane_id, r2_key, updated_at) values (?, 'key-new', ?, ?, 'chats/x', ?)", OWNER, LAUNCH, start.lane.id, NOW);
    expect((await harness.send(OWNER, "PUT", `/cloud/instances/${MADE}/metadata`, { metadata: { ade_machine_key: "key-new" } })).status).toBe(200);
    await reports("running", agent);
    expect((await harness.send(OWNER, "POST", `${messages}/claimed/claim`, { claimId: "claim-dddddddddddddddd" })).status).toBe(200);
    // The launch's own first message, as a continued chat holds it until its new computer reports the chat.
    harness.exec("update cloud_launch_messages set state = 'queued' where launch_id = ? and seq = 1", LAUNCH);
    harness.exec(`insert into cloud_chat_messages (user_id, machine_key, chat_id, message_id, instance_id, launch_id, via_launch, seq, body_sealed, provider, model_id, state, created_at, updated_at)
      select m.user_id, m.machine_key, m.chat_id, lm.message_id, m.instance_id, m.launch_id, 1, 99, m.body_sealed, m.provider, m.model_id, 'queued', m.created_at, m.updated_at
      from cloud_chat_messages m join cloud_launch_messages lm on lm.launch_id = m.launch_id and lm.seq = 1 where m.message_id = 'waits'`);
    const first = harness.rows("select message_id from cloud_launch_messages where seq = 1")[0]!.message_id as string;
    await providerLoses();
    expect((await record()).state).toBe(ended);
    const words = { waits: COMPUTER_DELETED_CLAIMED_ERROR, claimed: COMPUTER_DELETED_CLAIMED_ERROR, [first]: COMPUTER_DELETED_CLAIMED_ERROR };
    const queue = (await (await harness.send(OWNER, "GET", `/cloud/chats/key-new/${LAUNCH}/messages`)).json() as { messages: Array<{ messageId: string; error: string }> }).messages;
    expect(Object.fromEntries(queue.map((message) => [message.messageId, message.error]))).toEqual(words);
    // The minute tick saves the same words.
    await expireChatMessages(harness.env, clock);
    expect(Object.fromEntries(harness.rows("select message_id, error from cloud_chat_messages").map((saved) => [saved.message_id, saved.error]))).toEqual(words);
  });

it("a finished launch says who deleted its computer, and follows its lane to the computer of a move", async () => {
  await reports("done", "done");
  expect(await record()).toMatchObject({ state: "done" });
  expect((await record()).computerDeletedBy).toBeUndefined();
  // The move's new computer has the lane: nothing is lost.
  harness.insert("cloud_computers", { ...harness.rows("select * from cloud_computers where instance_id = ?", MADE)[0]!, instance_id: "movednew1234", machine_key: "key-moved", request_id: null });
  harness.insert("cloud_computer_moves", { source_instance_id: MADE, target_instance_id: "movednew1234", user_id: OWNER, created_at: clock });
  // A move whose delete of the old computer failed leaves that one there.
  harness.exec("update cloud_computers set deleted_at = ? where instance_id = 'movednew1234'", clock);
  expect((await record()).computerDeletedBy).toBeUndefined();
  harness.exec("update cloud_computers set deleted_at = null where instance_id = 'movednew1234'");
  await laneMoves();
  expect((await record()).computerDeletedBy).toBeUndefined();
  clock += 1000;
  expect((await harness.send(OWNER, "DELETE", "/cloud/instances/movednew1234")).status).toBe(200);
  expect(await record()).toMatchObject({ state: "done", computerDeletedBy: "person" });
});
