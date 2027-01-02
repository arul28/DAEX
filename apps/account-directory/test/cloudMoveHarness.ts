import { afterEach, beforeEach, expect, vi } from "vitest";
import { MOVE_RECEIVED_COMMAND, MOVE_ROOM_COMMAND, MOVE_SERVED_COMMAND, moveFitReadCommand } from "../src/cloud/computerCommands";
import { type CloudMoveRecord } from "../src/cloud/contract";
import { MACHINE_LAUNCH_MIN_VERSION_SETTING } from "../src/cloud/launches";
import { runCloudMoves } from "../src/cloud/moves";
import { createCloudProvider } from "../src/cloud/provider";
import { createComputer } from "../src/cloud/routes";
import { buildCloudHarness, HOUR, INSTANCE, NOW, OWNER, provide, seedAccount, seedComputer, type Harness, type Row } from "./cloudAccountHarness";
import { mintToken } from "./jwks";

export const MOVE = "6f0e1d2c-3b4a-4c5d-8e7f-9a0b1c2d3e4f";
export const TARGET = "madenew12345";
export const GB = 1024 ** 3;
export const PRO: Row = { plan: "paid", paid_plan: "pro", included_milli: 600_000, stripe_customer_id: "cus_1", stripe_subscription_id: "sub_1", stripe_status: "active" };

export const time = { now: NOW };
export let harness: Harness;
export let ran: Array<{ id: string; command: string }>;
/** What the computers' shells print: the copy's exit code, the files' bytes on the old one, the free bytes on the new one, what the old one sent, how much the new one unpacked. */
export let shell: { copy: string; moved: string; room: string; served: string | null; received: string | null };
const originalFetch = globalThis.fetch;

/** A Large with a 48 GB disk, awake, and `files` GB of its own on it beside 20 GB a move leaves behind. */
export function seedLarge(files: number | null, measuredAt = NOW - HOUR): void {
  seedComputer(harness, {
    name: "Widgets", machine_key: "mk_source", type: "vm", cpu: 4, memory_gb: 8, disk_gb: 48, multiplier_milli: 2500,
    ...(files == null ? {} : {
      disk_measured_at: measuredAt,
      disk_usage_json: JSON.stringify({ totalGb: files + 20, items: [
        { kind: "docker", label: "Docker images", gb: 12, clearable: false }, { kind: "other", label: "Playwright browsers", gb: 5, clearable: false }, { kind: "other", label: "Agent programs", gb: 3, clearable: false },
        { kind: "repository", label: "Repository", gb: files, clearable: false },
      ] }),
    }),
  });
  const instance = provide(harness, INSTANCE, "running", { ade_machine_key: "mk_source" });
  instance.type = "vm";
  instance.resources = { cpu: 4, memory: 8, disk: 48 };
}

beforeEach(async () => {
  time.now = NOW;
  const token = await mintToken({ sub: OWNER });
  vi.spyOn(Date, "now").mockImplementation(() => time.now);
  harness = buildCloudHarness({ getToken: () => token, getClock: () => time.now });
  Object.assign(harness.env, { STRIPE_PRO_PRICE_ID: "price_pro", CLOUD_LAUNCH_JOIN_KEY: "join-key-test" });
  harness.insert("cloud_settings", { key: "template_version", value: "ade@3", updated_at: NOW });
  harness.insert("cloud_settings", { key: MACHINE_LAUNCH_MIN_VERSION_SETTING, value: "1.2.131", updated_at: NOW });
  seedAccount(harness, OWNER, PRO);
  ran = [];
  shell = { copy: "", moved: String(8 * GB), room: String(18 * GB), served: null, received: null };
  harness.net.hooks.exec = (id, command) => {
    ran.push({ id, command });
    const say = (stdout: string) => ({ exit_code: 0, stdout });
    if (command.includes("--for-delete") || /ade cloud save-for-rest[^\n]*$/.test(command) && !command.includes("/tmp/ade-move")) return null; // The harness answers the save before a delete (`hooks.brain`).
    if (command === moveFitReadCommand(MOVE)) return say(id === INSTANCE ? shell.moved : "");
    if (command === MOVE_ROOM_COMMAND) return say(id === TARGET ? shell.room : "");
    if (command === MOVE_SERVED_COMMAND && shell.served != null) return say(shell.served);
    if (command === MOVE_RECEIVED_COMMAND && shell.received != null) return say(shell.received);
    if (command.includes("ade cloud prepare-stop")) return say("started");
    if (command.includes("/tmp/ade-move-save-")) return say("0");
    if (command.includes("not_started")) return say(shell.copy);
    if (command.includes('touch "$ADE_HOME/brain.paused"') || command.includes("/tmp/ade-move.started")) return say("started");
    if (command.includes("ade projects list")) return say('{"projects":[]}');
    return null;
  };
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  globalThis.fetch = originalFetch;
});

export const job = () => harness.row("select * from cloud_jobs where job_id = ?", MOVE);
export const start = (body: Row = {}) => harness.send(OWNER, "POST", `/cloud/instances/${INSTANCE}/move`, { moveId: MOVE, to: "standard", sizeId: "medium", ...body });
export const refusal = async (response: Response) => ((await response.json()) as { error: { code: string; message: string } }).error;
export const record = async () => (await (await harness.send(OWNER, "GET", `/cloud/moves/${MOVE}`)).json()) as CloudMoveRecord;
export const onSource = (text: string) => ran.filter((entry) => entry.id === INSTANCE && entry.command.includes(text)).length;
export const step = async () => {
  time.now += 16_000;
  await runCloudMoves(harness.env, {
    provider: createCloudProvider("provider-key"),
    createComputer: (userId, provider, extras) => createComputer(harness.env, userId, provider, extras, { now: time.now, waitUntil: undefined }),
  });
};
export const drive = async (to: string) => {
  for (let tick = 0; tick < 120 && job().step !== to; tick += 1) await step();
  expect(job().step).toBe(to);
};
export const signIn = async () => {
  expect((await harness.send(OWNER, "PUT", `/cloud/instances/${TARGET}/metadata`, { metadata: { ade_machine_key: "mk_target" } })).status).toBe(200);
  expect((await harness.send(OWNER, "PUT", `/cloud/launches/${job().target_launch_id as string}/stages`, { state: "done" })).status).toBe(200);
};
