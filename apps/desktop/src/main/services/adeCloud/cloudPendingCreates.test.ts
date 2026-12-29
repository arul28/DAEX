import { afterEach, describe, expect, it, vi } from "vitest";
import type { SyncCredentialStore } from "../../../../../ade-cli/src/services/credentials/credentialStore";
import { createCloudServerProvider } from "./cloudServerProvider";
import { createCloudBrainAccess } from "./cloudBrainAccess";
import { cloudAccessDepsFor } from "./cloudAccess";
import { CloudProviderError } from "./cloudProvider";
import { adeWithheldAgentSkills, setAgentSkillAccessRefresh } from "../../../shared/agentSkillRoots";

const createProvider = ({ fetch, accessToken = async () => "account-token" }: {
  fetch: (url: string, init?: RequestInit) => Promise<Response>;
  accessToken?: () => Promise<string>;
}) =>
  createCloudServerProvider({ accessToken, baseUrl: () => "https://directory.invalid", account: "https://directory.invalid|account", fetch });
import { createCloudMachine, type CloudMachineCreatorDeps } from "./cloudMachineCreator";
import { wakeThroughTransition } from "./cloudInstanceOps";
import { wakeCloudMachineForUse } from "./cloudSleep";
import { createCloudMachines } from "./cloudMachines";
import {
  createCloudPendingCreateStore,
  readCloudBoxSignedIn,
  reconcileCloudPendingCreate,
} from "./cloudPendingCreates";

/**
 * Half-made cloud boxes bill by the minute, and a box that signed in is
 * someone's real machine. These pin the two ways that goes wrong: a box left
 * billing, and a real machine deleted. Only the provider's HTTP API (fetch) and
 * the credential file are stand-ins.
 */

type FakeBox = {
  id: string;
  status: string;
  metadata: Record<string, string>;
  /** What `ade auth status --json` answers on the box; "unreachable" is the provider's transport error. */
  auth: { exitCode: number; stdout: string } | "unreachable";
  /** the provider accepts the delete but the box never goes. */
  deleteNeverLands?: boolean;
};

function fakeCloud(initial: FakeBox[], options: { createLosesAnswer?: (body: Record<string, unknown>) => FakeBox } = {}) {
  const boxes = new Map(initial.map((box) => [box.id, { ...box }]));
  const calls: string[] = [];
  const json = (status: number, body: unknown) =>
    new Response(body == null ? null : JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const wire = (box: FakeBox) => ({ id: box.id, status: box.status, metadata: box.metadata });
  const fetch = async (url: string, init?: RequestInit): Promise<Response> => {
    const method = init?.method ?? "GET";
    const route = url.slice("https://directory.invalid/cloud".length);
    calls.push(`${method} ${route}`);
    const exec = /^\/instances\/([^/]+)\/exec$/.exec(route);
    if (exec) {
      const box = boxes.get(decodeURIComponent(exec[1]!));
      if (!box || box.auth === "unreachable") return json(502, { error: { code: "container_unreachable", message: "unreachable" } });
      return json(200, { exitCode: box.auth.exitCode, stdout: box.auth.stdout, stderr: "" });
    }
    if (route === "/instances" && method === "GET") return json(200, { data: [...boxes.values()].map(wire) });
    if (route === "/instances" && method === "POST") {
      const made = options.createLosesAnswer?.(JSON.parse(String(init?.body)) as Record<string, unknown>);
      if (made) {
        boxes.set(made.id, made);
        throw new TypeError("fetch failed");
      }
      return json(500, { error: { code: "internal_error", message: "not in this fixture" } });
    }
    if (route.startsWith("/templates/")) return json(200, { exists: true });
    const one = /^\/instances\/([^/]+)$/.exec(route);
    if (one) {
      const box = boxes.get(decodeURIComponent(one[1]!));
      if (!box) return json(404, { error: { code: "not_found", message: "gone" } });
      if (method === "DELETE") {
        if (!box.deleteNeverLands) boxes.delete(box.id);
        return new Response(null, { status: 204 });
      }
      return json(200, wire(box));
    }
    return json(500, { error: { code: "internal_error", message: `no route ${method} ${route}` } });
  };
  return { fetch, calls, boxes };
}

/** The shared credential file, in memory. `failWrites` / a raw value it can't parse stand for a broken disk. */
function memoryCredentialFile(raw: Record<string, string> = {}, options: { failWrites?: boolean } = {}) {
  const values = new Map(Object.entries(raw));
  const store = {
    getSync: (key: string) => values.get(key) ?? null,
    setSync: (key: string, value: string) => {
      if (options.failWrites) throw new Error("EACCES: permission denied");
      values.set(key, value);
    },
    deleteSync: (key: string) => {
      if (options.failWrites) throw new Error("EACCES: permission denied");
      values.delete(key);
    },
  } as unknown as SyncCredentialStore;
  return { store, values };
}

const quiet = { info: () => undefined, warn: () => undefined };
const noWait = async () => undefined;

function creatorDeps(fake: ReturnType<typeof fakeCloud>, pendingCreates: CloudMachineCreatorDeps["pendingCreates"]): CloudMachineCreatorDeps {
  return {
    client: async () => createProvider({ fetch: fake.fetch }),
    getAccountToken: async () => "account-token",
    directoryBaseUrl: () => "https://directory.invalid",
    listAccountMachines: async () => { throw new Error("not reached in this fixture"); },
    renameMachine: async () => undefined,
    approveInWindow: async () => { throw new Error("not reached in this fixture"); },
    sleep: noWait,
    logger: quiet,
    pendingCreates,
  };
}

describe("ADE Cloud half-made boxes", () => {
  it.each([
    { box: "answers signed out", auth: { exitCode: 0, stdout: "{\"signedIn\":false}" }, outcome: "deleted", boxRemains: false, recordRemains: false },
    { box: "has no ADE to ask (127)", auth: { exitCode: 127, stdout: "" }, outcome: "deleted", boxRemains: false, recordRemains: false },
    { box: "answers signed in", auth: { exitCode: 0, stdout: "{\"signedIn\":true}" }, outcome: "kept", boxRemains: true, recordRemains: false },
    { box: "is unreachable", auth: "unreachable" as const, outcome: "unresolved", boxRemains: true, recordRemains: true },
    { box: "times out answering", auth: { exitCode: 124, stdout: "" }, outcome: "unresolved", boxRemains: true, recordRemains: true },
    { box: "answers something unreadable", auth: { exitCode: 0, stdout: "starting…" }, outcome: "unresolved", boxRemains: true, recordRemains: true },
    { box: "answers signed out but its delete never lands", auth: { exitCode: 0, stdout: "{\"signedIn\":false}" }, deleteNeverLands: true, outcome: "unresolved", boxRemains: true, recordRemains: true },
    { box: "joined the account before and is signed out now", auth: { exitCode: 0, stdout: "{\"signedIn\":false}" }, metadata: { ade_machine_key: "key-1" }, outcome: "kept", boxRemains: true, recordRemains: false },
    { box: "answers signed out days after its create", auth: { exitCode: 0, stdout: "{\"signedIn\":false}" }, daysOld: 3, outcome: "kept", boxRemains: true, recordRemains: false },
  ])("the startup sweep finds a lost create by its request id; a box that $box is $outcome", async ({ auth, deleteNeverLands, metadata, daysOld, outcome, boxRemains, recordRemains }) => {
    const fake = fakeCloud([
      { id: "box-ours", status: "running", metadata: { created_by: "ade", ade_request_id: "req-1", ...metadata }, auth, deleteNeverLands },
      // Someone else's box (another computer's create, or not ADE's at all).
      { id: "box-theirs", status: "running", metadata: { created_by: "ade", ade_request_id: "req-other" }, auth: { exitCode: 0, stdout: "{\"signedIn\":false}" } },
    ]);
    const file = memoryCredentialFile();
    const store = createCloudPendingCreateStore(() => file.store, quiet);
    // Recorded before the create went out; the quit lost the box's id.
    store.begin("req-1", Date.now() - (daysOld ?? 0) * 86_400_000);
    const client = createProvider({ fetch: fake.fetch });

    const result = await reconcileCloudPendingCreate(client, store.list()[0]!, {
      store,
      logger: quiet,
      sleep: noWait,
      isSignedIn: (instanceId) => readCloudBoxSignedIn(client, instanceId, quiet),
    });

    expect(result[outcome as "deleted" | "kept" | "unresolved"]).toEqual(["box-ours"]);
    expect(fake.boxes.has("box-ours")).toBe(boxRemains);
    expect(store.list().map((record) => record.requestId)).toEqual(recordRemains ? ["req-1"] : []);
    expect(fake.boxes.has("box-theirs")).toBe(true);
    expect(fake.calls.filter((call) => call === "DELETE /instances/box-theirs")).toEqual([]);
  });

  it.each([
    { delete: "lands", deleteNeverLands: false, boxRemains: false, recordRemains: false, error: /Could not reach DAEX Cloud/ },
    { delete: "never lands", deleteNeverLands: true, boxRemains: true, recordRemains: true, error: /tries again when DAEX next starts/ },
  ])("a create whose answer was lost is found by its request id and deleted; its record goes only once the delete $delete", async ({ deleteNeverLands, boxRemains, recordRemains, error }) => {
    const fake = fakeCloud([], {
      createLosesAnswer: (body) => ({
        id: "box-made",
        status: "running",
        metadata: body.metadata as Record<string, string>,
        auth: { exitCode: 0, stdout: "{\"signedIn\":false}" },
        deleteNeverLands,
      }),
    });
    const file = memoryCredentialFile();
    const store = createCloudPendingCreateStore(() => file.store, quiet);

    await expect(createCloudMachine(creatorDeps(fake, store), "req-lost", { kind: "box", shape: "2x4", name: "Lost answer" }, () => undefined))
      .rejects.toThrow(error);

    expect(fake.calls).toContain("DELETE /instances/box-made");
    expect(fake.boxes.has("box-made")).toBe(boxRemains);
    expect(store.list()).toEqual(recordRemains ? [expect.objectContaining({ requestId: "req-lost", instanceIds: ["box-made"] })] : []);
  });

  it.each<{ store: string; raw: Record<string, string>; failWrites: boolean }>([
    { store: "refuses the write", raw: {}, failWrites: true },
    { store: "holds records it can't read", raw: { "cloud.pendingCreates.v2": "[{\"requestId\":\"req-earlier\"," }, failWrites: false },
  ])("no box is made when the credential file $store, and what it held is not overwritten", async ({ raw, failWrites }) => {
    const fake = fakeCloud([]);
    const file = memoryCredentialFile(raw, { failWrites });
    const store = createCloudPendingCreateStore(() => file.store, quiet);

    await expect(createCloudMachine(creatorDeps(fake, store), "req-new", { kind: "box", shape: "2x4", name: "Unrecorded" }, () => undefined))
      .rejects.toThrow(/didn't make one/);

    expect(fake.calls.filter((call) => call === "POST /instances")).toEqual([]);
    expect(Object.fromEntries(file.values)).toEqual(raw);
    expect(() => store.begin("req-new", Date.now())).toThrow();
  });

  it.each([
    { box: "goes", present: true, rowRemoval: "works" as const, ok: true, boxRemains: false, rowsRemoved: ["key-1"], rowLeft: undefined },
    { box: "was already gone", present: false, rowRemoval: "works" as const, ok: true, boxRemains: false, rowsRemoved: ["key-1"], rowLeft: undefined },
    { box: "goes but its account row can't be removed", present: true, rowRemoval: "throws" as const, ok: true, boxRemains: false, rowsRemoved: [], rowLeft: true },
    { box: "never goes", present: true, deleteNeverLands: true, rowRemoval: "works" as const, ok: false, boxRemains: true, rowsRemoved: [], rowLeft: undefined },
  ])("Delete box removes the account row only once the box is gone: a box that $box", async ({ present, deleteNeverLands, rowRemoval, ok, boxRemains, rowsRemoved, rowLeft }) => {
    const fake = fakeCloud(present
      ? [{ id: "box4ours", status: "running", metadata: { created_by: "ade", ade_machine_key: "key-1" }, auth: "unreachable", deleteNeverLands }]
      : []);
    const removed: string[] = [];
    const machines = createCloudMachines({
      client: async () => createProvider({ fetch: fake.fetch }),
      removeAccountMachine: async (machineKey) => {
        if (rowRemoval === "throws") throw new Error("The account directory refused the removal.");
        removed.push(machineKey);
      },
      logger: quiet,
      sleep: noWait,
    });

    const result = await machines.run({ instanceId: "box4ours", action: "delete", machineKey: "key-1" });

    expect(result.ok).toBe(ok);
    expect(result.accountRowLeft).toBe(rowLeft);
    expect(fake.boxes.has("box4ours")).toBe(boxRemains);
    // A box that still bills keeps its row, so it never drops out of sight.
    expect(removed).toEqual(rowsRemoved);
  });
});

describe("which machines are cloud computers", () => {
  it("answers without the machine list read, and does not keep asking for a laptop or a failing server", async () => {
    let nowMs = 1_000_000;
    let reads = 0;
    let serverDown = false;
    let hasAccess = false;
    const keys = ["cloud-key"];
    const provider = {
      listInstances: async () => {
        reads += 1;
        if (serverDown) throw new Error("ADE Cloud is down.");
        return keys.map((key, index) => ({ id: `box${index}`, status: "running", metadata: { created_by: "ade", ade_machine_key: key } }));
      },
    } as never;
    const machines = createCloudMachines({
      client: async () => provider,
      knownClient: () => (hasAccess ? provider : null),
      removeAccountMachine: async () => {},
      logger: quiet,
      sleep: noWait,
      now: () => nowMs,
    });

    // No ADE Cloud access: nothing is asked, so a laptop's connect never waits.
    expect(await machines.knowsBox("cloud-key")).toBe(false);
    expect(reads).toBe(0);

    // Nobody opened the machine list. Two callers at once share one read.
    hasAccess = true;
    expect(await Promise.all([machines.knowsBox("cloud-key"), machines.knowsBox("cloud-key")])).toEqual([true, true]);
    expect(reads).toBe(1);
    expect(await machines.knowsBox("cloud-key")).toBe(true);
    expect(reads).toBe(1);

    // A laptop is asked about once, then not again until that answer is old.
    expect(await machines.knowsBox("laptop-key")).toBe(false);
    expect(reads).toBe(2);
    expect(await machines.knowsBox("laptop-key")).toBe(false);
    expect(reads).toBe(2);
    nowMs += 11 * 60_000;
    expect(await machines.knowsBox("laptop-key")).toBe(false);
    expect(reads).toBe(3);

    // A computer made since is found at once; a failing server is left alone for a minute.
    keys.push("new-key");
    serverDown = true;
    expect(await machines.knowsBox("new-key")).toBe(false);
    expect(await machines.knowsBox("new-key")).toBe(false);
    expect(reads).toBe(4);
    serverDown = false;
    nowMs += 61_000;
    expect(await machines.knowsBox("new-key")).toBe(true);
    expect(reads).toBe(5);
  });
});

describe("the account's answer that agents' skills follow", () => {
  afterEach(() => setAgentSkillAccessRefresh(null));

  // Each answer works out the skills again. Asking there for the next answer
  // stopped the whole brain, because these answers come without a wait.
  it.each([
    ["nobody is signed in", false, 0],
    ["the account server does not answer", true, 1],
  ])("does not ask for the next answer when %s", async (_case, signedIn, serverAsks) => {
    let looks = 0;
    let asks = 0;
    const access = createCloudBrainAccess({
      signedIn: () => {
        looks += 1;
        // An endless round would never reach the checks below.
        if (looks > 100) throw new Error("The answer asks again without an end.");
        return signedIn;
      },
      accountId: () => `skills-${serverAsks}`,
      accessToken: async () => "account-token",
      directoryBaseUrl: () => "https://directory.invalid",
      fetch: async () => {
        asks += 1;
        throw new TypeError("fetch failed");
      },
    });

    await expect(access.client()).resolves.toBeNull();
    adeWithheldAgentSkills();
    await new Promise((resolve) => setImmediate(resolve));

    expect(looks).toBeLessThan(10);
    expect(asks).toBe(serverAsks);
  });
});

describe("a computer made or deleted from another device", () => {
  type Box = { id: string; status: string; metadata: Record<string, string> };
  /** Lets every check a read started finish (they run after the read answers). */
  const settled = () => new Promise<void>((resolve) => setImmediate(resolve));
  const notFound = () => new CloudProviderError("That computer isn't on this account.", "not_found", 404);

  it("is reported only when a newer good read for the same account leaves it out and its own read confirms it", async () => {
    let nowMs = 1_000_000;
    let account: string | null = "user-1";
    let boxes: Box[] = [
      { id: "box0", status: "running", metadata: { ade_machine_key: "key-0" } },
      { id: "box1", status: "asleep", metadata: { ade_machine_key: "key-1" } },
    ];
    const changes: Array<Array<{ instanceId: string; machineKey: string | null }>> = [];
    const machines = createCloudMachines({
      client: async () => ({
        listInstances: async () => boxes.map((box) => ({ ...box })),
        getAccount: async () => null,
        getInstance: async (id: string) => {
          const box = boxes.find((entry) => entry.id === id);
          if (!box) throw notFound();
          return { ...box };
        },
      }) as never,
      removeAccountMachine: async () => {},
      accountId: () => account,
      onMachinesChanged: ({ gone }) => changes.push(gone),
      logger: quiet,
      sleep: noWait,
      now: () => ++nowMs,
    });

    // The first good read is only the baseline.
    await machines.list();
    expect(changes).toEqual([]);

    // Deleted from another device: the next read ADE makes anyway (the sleep watch) says which one, with its key.
    const sleepWatchRead = machines.startRead();
    boxes = boxes.filter((box) => box.id !== "box1");
    machines.noteInstances(boxes as never, sleepWatchRead);
    await settled();
    expect(changes).toEqual([[{ instanceId: "box1", machineKey: "key-1" }]]);

    // A read that started before a computer was made, and answers after a read that lists it, is older news.
    const slowRead = machines.startRead();
    const before = boxes.map((box) => ({ ...box }));
    boxes = [...boxes, { id: "box2", status: "starting", metadata: {} }];
    await machines.list();
    expect(changes).toHaveLength(2);
    expect(changes[1]).toEqual([]);
    machines.noteInstances(before as never, slowRead);
    await settled();
    expect(changes).toHaveLength(2);

    // Signed in as someone else: their computers are not this account's computers going away.
    account = "user-2";
    boxes = [{ id: "box9", status: "running", metadata: { ade_machine_key: "key-9" } }];
    await machines.list();
    await settled();
    expect(changes).toHaveLength(2);
  });

  // One list that leaves a computer out (a kept answer, a server's partial read) must never make this app forget it.
  // `heldStatus`: what the next list shows for a kept computer: its own read's answer, or (a failed read) the last list's.
  it.each<[string, (box: Box) => Promise<Box>, boolean, string[] | null]>([
    ["its own read answers not found", async () => { throw notFound(); }, true, null],
    ["its own read answers deleted", async (box) => ({ ...box, status: "deleted" }), true, null],
    ["its own read still finds it, asleep since", async (box) => ({ ...box, status: "sleeping" }), false, ["sleeping", "sleeping"]],
    ["its own read fails", async () => { throw new Error("The account server didn't answer."); }, false, ["running", "asleep"]],
  ])("a computer an empty list leaves out, when %s", async (_label, ownRead, forgotten, heldStatus) => {
    let nowMs = 1_000_000;
    const all: Box[] = [
      { id: "box0", status: "running", metadata: { ade_machine_key: "key-0" } },
      { id: "box1", status: "asleep", metadata: { ade_machine_key: "key-1" } },
    ];
    let boxes = all;
    let reads = 0;
    const changes: Array<Array<{ instanceId: string; machineKey: string | null }>> = [];
    const unconfirmed: string[][] = [];
    const provider = {
      listInstances: async () => {
        reads += 1;
        return boxes.map((box) => ({ ...box }));
      },
      getAccount: async () => null,
      getInstance: async (id: string) => await ownRead(all.find((box) => box.id === id)!),
    } as never;
    const machines = createCloudMachines({
      client: async () => provider,
      knownClient: () => provider,
      removeAccountMachine: async () => {},
      accountId: () => "user-1",
      onMachinesChanged: ({ gone }) => changes.push(gone),
      onInstancesRead: (_instances, held) => unconfirmed.push([...held].sort()),
      logger: quiet,
      sleep: noWait,
      now: () => nowMs,
    });
    await machines.list();

    boxes = [];
    const shown = await machines.list();
    await settled();
    // The lane follower is told which computers the read left out unconfirmed, whatever their check says later.
    expect(unconfirmed.at(-1)).toEqual(["box0", "box1"]);
    reads = 0;
    nowMs += 1_000;
    if (forgotten) {
      expect(changes).toEqual([[{ instanceId: "box0", machineKey: "key-0" }, { instanceId: "box1", machineKey: "key-1" }]]);
      // Its key is no cloud computer's any more: one read asks.
      expect(await machines.knowsBox("key-1")).toBe(false);
      expect(reads).toBe(1);
    } else {
      // Nothing forgotten: still shown, its connections kept, its key a cloud computer's with no read.
      expect(changes).toEqual([]);
      expect(shown.machines.map((machine) => machine.instanceId).sort()).toEqual(["box0", "box1"]);
      expect(await machines.knowsBox("key-1")).toBe(true);
      expect(reads).toBe(0);
      const again = await machines.list();
      expect(again.machines.map((machine) => machine.status)).toEqual(heldStatus);
    }
  });
});

// A push or a work check on a Mac waits for the Mac this push started: the server runs a
// command only on a running Mac and never starts one for it. Only the provider is a stand-in.
describe("a push on a Mac it just started", () => {
  const MAC = `mac${"0123456789abcdef".repeat(2)}`;
  type Read = "fails" | { status: string; mac?: { state: string; startFailed?: boolean; message?: string } };
  it.each<[string, string, Read[], RegExp | null]>([
    ["a read that fails right after the start reads again, and runs once it is running", MAC, ["fails", { status: "running" }], null],
    ["a state from before the start (still stopped) reads again", MAC, [{ status: "stopped", mac: { state: "stopped" } }, { status: "starting", mac: { state: "starting" } }, { status: "running" }], null],
    ["a start that failed ends the wait, and nothing runs", MAC, [{ status: "stopped", mac: { state: "stopped", startFailed: true, message: "No Mac was free." } }], /^The Mac didn't start, so nothing was run\. No Mac was free\.$/],
    ["a Mac that never comes up stops after 6 minutes, and nothing runs", MAC, [{ status: "starting", mac: { state: "starting" } }], /didn't finish starting within 6 minutes, so nothing was run/],
    ["a Mac no read answers for 6 minutes says its state couldn't be read, not that it is starting", MAC, ["fails"], /couldn't read its state for 6 minutes, so nothing was run/],
    ["any other computer runs at once, with no read", "box0abcdef", [], null],
  ])("%s", async (_label, instanceId, reads, refusal) => {
    let nowMs = 1_000_000;
    let reading = 0;
    let running = false;
    const ran: string[] = [];
    const provider = {
      startInstance: async () => "running",
      getInstance: async () => {
        const read = reads[Math.min(reading, reads.length - 1)];
        reading += 1;
        if (!read || read === "fails") throw new Error("read failed");
        running = read.status === "running";
        return { id: instanceId, os: "mac", ...read };
      },
      exec: async (id: string) => {
        if (id.startsWith("mac") && !running) throw new Error("The Mac isn't running yet.");
        ran.push(id);
        return { exitCode: 1, stdout: "", stderr: "" };
      },
    } as never;
    const machines = createCloudMachines({
      client: async () => provider,
      removeAccountMachine: async () => {},
      logger: quiet,
      now: () => nowMs,
      sleep: async (ms) => { nowMs += ms; },
    });
    const pushed = await machines.runPushWork(instanceId, { check: false });
    if (refusal) {
      expect(pushed.error).toMatch(refusal);
      expect(ran).toEqual([]);
    } else {
      expect(ran).toEqual([instanceId]);
      if (reads.length === 0) expect(reading).toBe(0);
    }
  });

  it("stops a machine command from retrying its wake after Sleep", async () => {
    vi.useFakeTimers();
    const start = vi.fn().mockRejectedValueOnce(new CloudProviderError("busy", "try_again", 503)).mockResolvedValue("running");
    const client = {
      account: "account",
      listInstances: async () => [{ id: "box123", metadata: {}, status: "sleeping" }],
      startInstance: start,
      sleepInstance: async () => "sleeping",
      getInstance: async () => ({ status: "running" }),
    } as never;
    const machines = createCloudMachines({ accountId: () => "account", client: async () => client, removeAccountMachine: async () => {} });
    const wake = () => wakeCloudMachineForUse(client, { machineKey: "key", hostname: "box123" }, { cause: "machine_call" });
    const pending = wake();
    await vi.advanceTimersByTimeAsync(0);
    expect(start).toHaveBeenCalledTimes(1);
    expect((await machines.run({ action: "sleep", instanceId: "box123" })).ok).toBe(true);
    await vi.advanceTimersByTimeAsync(1_000);
    await expect(pending).resolves.toMatchObject({ state: "refused" });
    expect(start).toHaveBeenCalledTimes(1);
    await expect(wake()).resolves.toMatchObject({ state: "woken" });
    expect(start).toHaveBeenCalledTimes(2);
  });

  it.each(["sleep again", "refused wake", "refused delete", "wake during cleanup", "updating"])(
    "orders late wake cleanup against the next action: %s", async (next) => {
      const sent = Promise.withResolvers<void>();
      const reply = Promise.withResolvers<void>();
      const cleaning = Promise.withResolvers<void>();
      const cleaned = Promise.withResolvers<void>();
      let awake = false;
      let wakes = 0;
      let sleeps = 0;
      const client = createProvider({ fetch: async (url, init) => {
        if (url.endsWith("/box456/sleep")) return Response.json({ status: "sleeping" });
        if (init?.method === "DELETE") return Response.json({ error: { code: "work_not_saved" } }, { status: 409 });
        if (url.endsWith("/start")) {
          if (++wakes === 1) { sent.resolve(); await reply.promise; }
          else if (next === "refused wake") return Response.json({ error: { code: "limit" } }, { status: 409 });
          awake = true;
          return Response.json({ status: "running" });
        }
        if (url.endsWith("/sleep")) {
          if (++sleeps > 1) {
            if (next === "updating") return Response.json({ status: "updating" });
            if (next === "wake during cleanup") { cleaning.resolve(); await cleaned.promise; }
          }
          awake = false;
          return Response.json({ status: "sleeping" });
        }
        throw new Error(url);
      } });
      const machines = createCloudMachines({ client: async () => client, removeAccountMachine: async () => {} });
      const run = (action: "wake" | "sleep" | "delete") => machines.run({ action, instanceId: "box123" });
      const first = run("wake");
      await sent.promise;
      expect((await run("sleep")).ok).toBe(true);
      if (next === "sleep again") {
        expect((await run("wake")).ok).toBe(true);
        expect((await run("sleep")).ok).toBe(true);
      }
      if (next === "refused wake") expect((await run("wake")).ok).toBe(false);
      if (next === "refused delete") expect((await run("delete")).ok).toBe(false);
      reply.resolve();
      if (next === "wake during cleanup") {
        await cleaning.promise;
        const fresh = run("wake");
        // Another computer can make progress while this one's Sleep is outstanding.
        expect((await machines.run({ action: "sleep", instanceId: "box456" })).ok).toBe(true);
        expect(wakes).toBe(1);
        cleaned.resolve();
        expect((await fresh).ok).toBe(true);
      }
      const result = await first;
      expect(result.ok).toBe(false);
      if (next === "updating") expect(result.message).toMatch(/may have woken/);
      expect(awake).toBe(next === "wake during cleanup" || next === "updating");
    },
  );

  it("recovers slow wakes past the 15 s window via getInstance or one bounded follow-up retry", async () => {
    let clock = 1_000_000;
    let starts = 0;
    const providerRunning = {
      startInstance: async () => {
        starts += 1;
        clock += 120_000;
        throw new CloudProviderError("timeout", "http_524", 524);
      },
      getInstance: async () => ({ id: "inst-1", status: "running", metadata: {} }),
    } as never;
    await wakeThroughTransition(providerRunning, "inst-1", () => clock, undefined, noWait);
    expect(starts).toBe(1);

    // Still sleeping on status check -> performs one bounded follow-up start attempt.
    let retries = 0;
    const providerRetry = {
      startInstance: async () => {
        retries += 1;
        if (retries === 1) {
          clock += 120_000;
          throw new CloudProviderError("busy", "try_again", 503);
        }
        return "running";
      },
      getInstance: async () => ({ id: "inst-2", status: "sleeping", metadata: {} }),
    } as never;
    await wakeThroughTransition(providerRetry, "inst-2", () => clock, undefined, noWait);
    expect(retries).toBe(2);
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("keeps default listInstances() fresh while opt-in maxAgeMs caches within TTL and invalidates on writes", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-01T12:00:00.000Z"));
    const fake = fakeCloud([
      { id: "box-1", status: "running", metadata: { ade_machine_key: "mk-1" }, auth: { exitCode: 0, stdout: "{}" } },
    ]);
    const provider = createProvider({ fetch: fake.fetch });

    const [first, second, third] = await Promise.all([
      provider.listInstances({ maxAgeMs: 20_000 }),
      provider.listInstances({ maxAgeMs: 20_000 }),
      provider.listInstances({ maxAgeMs: 20_000 }),
    ]);
    expect(first.map((item) => item.id)).toEqual(["box-1"]);
    expect(second.map((item) => item.id)).toEqual(["box-1"]);
    expect(third.map((item) => item.id)).toEqual(["box-1"]);
    expect(fake.calls.filter((call) => call === "GET /instances")).toHaveLength(1);

    // Sequential opt-in read within TTL is served from cache; default read hits the server.
    const cached = await provider.listInstances({ maxAgeMs: 20_000 });
    expect(cached.map((item) => item.id)).toEqual(["box-1"]);
    expect(fake.calls.filter((call) => call === "GET /instances")).toHaveLength(1);
    await provider.listInstances();
    expect(fake.calls.filter((call) => call === "GET /instances")).toHaveLength(2);

    // A write invalidates the TTL cache immediately.
    await provider.deleteInstance("box-1");
    const afterDelete = await provider.listInstances({ maxAgeMs: 20_000 });
    expect(afterDelete).toEqual([]);
    expect(fake.calls.filter((call) => call === "GET /instances")).toHaveLength(3);

    // After the 20s TTL expires, the next opt-in read hits the server again.
    vi.advanceTimersByTime(21_000);
    await provider.listInstances({ maxAgeMs: 20_000 });
    expect(fake.calls.filter((call) => call === "GET /instances")).toHaveLength(4);
  });

  it("dates a shared computer list by its own request, not by who joined it or asked first", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-09-01T12:00:00.000Z"));
    const answers: Array<(id: string) => void> = [];
    const tokens: Array<() => void> = [];
    let holdToken = false;
    const provider = createProvider({
      accessToken: () => holdToken
        ? new Promise((resolve) => tokens.push(() => resolve("account-token")))
        : Promise.resolve("account-token"),
      fetch: () => new Promise((resolve) => answers.push((id) => resolve(new Response(
        JSON.stringify({ data: [{ id, status: "running", metadata: {} }] }),
        { status: 200, headers: { "content-type": "application/json" } },
      )))),
    });
    const ids = async (list: ReturnType<typeof provider.listInstances>) => (await list).map((item) => item.id);

    // Someone joins a read 15 s after it went out: its answer is 15 s old for them too.
    const first = provider.listInstances();
    await vi.advanceTimersByTimeAsync(15_000);
    const joined = provider.listInstances();
    await vi.advanceTimersByTimeAsync(0);
    expect(answers).toHaveLength(1);
    answers[0]!("read-1");
    expect(await ids(first)).toEqual(["read-1"]);
    expect(await ids(joined)).toEqual(["read-1"]);
    await vi.advanceTimersByTimeAsync(6_000);
    const afterTtl = provider.listInstances({ maxAgeMs: 20_000 });
    await vi.advanceTimersByTimeAsync(0);
    expect(answers).toHaveLength(2);
    answers[1]!("read-2");
    expect(await ids(afterTtl)).toEqual(["read-2"]);

    // The caller who asked first waits for its token, so its request goes out last: its list is the newer one.
    holdToken = true;
    const askedFirst = provider.listInstances();
    await vi.advanceTimersByTimeAsync(1_000);
    holdToken = false;
    const askedSecond = provider.listInstances();
    await vi.advanceTimersByTimeAsync(1_000);
    answers[2]!("read-3");
    expect(await ids(askedSecond)).toEqual(["read-3"]);
    tokens[0]!();
    await vi.advanceTimersByTimeAsync(0);
    answers[3]!("read-4");
    expect(await ids(askedFirst)).toEqual(["read-4"]);
    expect(await ids(provider.listInstances({ maxAgeMs: 20_000 }))).toEqual(["read-4"]);
  });

  it("retries cloudBrainAccess.checkRemoteWorkTarget once on transient list failure and fails closed if both attempts fail", async () => {
    let instanceCalls = 0;
    const originalFetch = globalThis.fetch;
    const fetchMock = vi.fn(async (input: string | URL, init?: RequestInit): Promise<Response> => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/cloud/access")) {
        return new Response(JSON.stringify({ enabled: true, readOnly: false }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url.includes("/cloud/instances") && (init?.method ?? "GET") === "GET") {
        instanceCalls += 1;
        if (instanceCalls === 1) {
          return new Response(JSON.stringify({ error: { code: "transient", message: "try again" } }), {
            status: 503,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(JSON.stringify({ data: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return new Response(null, { status: 404 });
    });
    vi.stubGlobal("fetch", fetchMock);
    try {
      const access = createCloudBrainAccess(cloudAccessDepsFor({
        account: () => ({
          getStatus: () => ({ signedIn: true, userId: "user-1", email: null, name: null, expiresAt: null }),
          getAccessToken: async () => "tok-1",
        }),
        directoryBaseUrl: () => "https://directory.invalid",
        logger: quiet,
      }));
      const ok = await access.checkRemoteWorkTarget(
        { machineKey: "mk-laptop", name: "My Laptop", cloud: null },
        "chat-1",
      );
      expect(ok).toEqual({ allowAutoClone: false, verifiedOwn: true });
      expect(instanceCalls).toBe(2);

      // A directory-marked cloud machine missing from the warm TTL cache forces an uncached re-read and fails closed.
      await expect(
        access.checkRemoteWorkTarget(
          { machineKey: "mk-new-cloud", name: "Fresh Cloud Lane", cloud: { provider: "daex", instanceId: "inst-new", region: "us-east", size: "2x4" } as never },
          "chat-1",
        ),
      ).rejects.toThrow(/private DAEX Cloud computer/);
      expect(instanceCalls).toBe(3);

      // Fail closed when both attempts fail.
      const alwaysFail = vi.fn(async (input: string | URL): Promise<Response> => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.includes("/cloud/access")) {
          return new Response(JSON.stringify({ enabled: true, readOnly: false }), {
            status: 200,
            headers: { "content-type": "application/json" },
          });
        }
        return new Response(JSON.stringify({ error: { code: "down", message: "down" } }), {
          status: 503,
          headers: { "content-type": "application/json" },
        });
      });
      vi.stubGlobal("fetch", alwaysFail);
      const failingAccess = createCloudBrainAccess(cloudAccessDepsFor({
        account: () => ({
          getStatus: () => ({ signedIn: true, userId: "user-2", email: null, name: null, expiresAt: null }),
          getAccessToken: async () => "tok-2",
        }),
        directoryBaseUrl: () => "https://directory.invalid",
        logger: quiet,
      }));
      await expect(
        failingAccess.checkRemoteWorkTarget({ machineKey: "mk-laptop", name: "My Laptop", cloud: null }, "chat-1"),
      ).rejects.toThrow(/Couldn't verify/);

      // Signed-out account cannot masquerade as a verified non-Cloud local computer.
      const signedOutAccess = createCloudBrainAccess(cloudAccessDepsFor({
        account: () => ({
          getStatus: () => ({ signedIn: false, userId: null, email: null, name: null, expiresAt: null }),
          getAccessToken: async () => "",
        }),
        directoryBaseUrl: () => "https://directory.invalid",
        logger: quiet,
      }));
      expect(
        await signedOutAccess.checkRemoteWorkTarget({ machineKey: "mk-laptop", name: "My Laptop", cloud: null }, "chat-1"),
      ).toEqual({ allowAutoClone: false, verifiedOwn: false });
    } finally {
      vi.stubGlobal("fetch", originalFetch);
    }
  });

  it("allows a chat to reach its lane's shared runner while keeping legacy runners per-chat and unknown membership closed", async () => {
    const originalFetch = globalThis.fetch;
    const instances = [
      { id: "inst-lane", name: "Lane Runner", status: "running", metadata: { ade_machine_key: "mk-lane" }, runnerLaneId: "lane-1", runnerChatId: null },
      { id: "inst-chat", name: "Chat Runner", status: "running", metadata: { ade_machine_key: "mk-chat" }, runnerChatId: "chat-legacy" },
    ];
    vi.stubGlobal("fetch", vi.fn(async (input: string | URL): Promise<Response> => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/cloud/access")) {
        return new Response(JSON.stringify({ enabled: true, readOnly: false }), { status: 200, headers: { "content-type": "application/json" } });
      }
      if (url.includes("/cloud/instances")) {
        return new Response(JSON.stringify({ data: instances }), { status: 200, headers: { "content-type": "application/json" } });
      }
      return new Response(null, { status: 404 });
    }));
    try {
      const access = createCloudBrainAccess(cloudAccessDepsFor({
        account: () => ({
          getStatus: () => ({ signedIn: true, userId: "user-lane-runner", email: null, name: null, expiresAt: null }),
          getAccessToken: async () => "tok-lane-runner",
        }),
        directoryBaseUrl: () => "https://directory.invalid",
        logger: quiet,
      }), {
        resolveRunnerLaneId: async (chat) => {
          if (chat === "chat-a1" || chat === "chat-a2") return "lane-1";
          if (chat === "chat-b1") return "lane-2";
          if (chat === "chat-unknown") throw new Error("workspace membership unknown");
          return null;
        },
      });
      const laneRunner = { machineKey: "mk-lane", name: "Lane Runner", cloud: null };
      const chatRunner = { machineKey: "mk-chat", name: "Chat Runner", cloud: null };
      await expect(access.checkRemoteWorkTarget(laneRunner, "chat-a1"))
        .resolves.toEqual({ allowAutoClone: true, forbidWake: true, verifiedOwn: false });
      await expect(access.checkRemoteWorkTarget(laneRunner, "chat-a2"))
        .resolves.toEqual({ allowAutoClone: true, forbidWake: true, verifiedOwn: false });
      await expect(access.checkRemoteWorkTarget(laneRunner, "chat-b1")).rejects.toThrow(/private DAEX Cloud computer/);
      await expect(access.checkRemoteWorkTarget(laneRunner, "chat-personal")).rejects.toThrow(/private DAEX Cloud computer/);
      await expect(access.checkRemoteWorkTarget(laneRunner, null)).rejects.toThrow(/private DAEX Cloud computer/);
      await expect(access.checkRemoteWorkTarget(laneRunner, "chat-unknown")).rejects.toThrow("workspace membership unknown");
      await expect(access.checkRemoteWorkTarget(chatRunner, "chat-legacy"))
        .resolves.toEqual({ allowAutoClone: true, forbidWake: true, verifiedOwn: false });
      await expect(access.checkRemoteWorkTarget(chatRunner, "chat-a1")).rejects.toThrow(/private DAEX Cloud computer/);
    } finally {
      vi.stubGlobal("fetch", originalFetch);
    }
  });

  it.each<[string, { firstAfterMs: number | null; secondAfterMs: number | null }]>([
    ["never answers", { firstAfterMs: null, secondAfterMs: 0 }],
    ["answers slowly and the retry hangs", { firstAfterMs: 7_000, secondAfterMs: null }],
  ])("lets every waiting check pass with one more request when the first list read %s", async (_how, { firstAfterMs, secondAfterMs }) => {
    vi.useFakeTimers({ toFake: ["Date", "setTimeout", "clearTimeout"] });
    let lists = 0;
    vi.stubGlobal("fetch", async (input: string | URL): Promise<Response> => {
      const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
      if (!String(input).endsWith("/cloud/instances")) return json({ enabled: true, readOnly: false });
      lists += 1;
      const afterMs = lists === 1 ? firstAfterMs : secondAfterMs;
      return await new Promise((resolve) => {
        if (afterMs !== null) setTimeout(() => resolve(json({ data: [] })), afterMs);
      });
    });
    try {
      const access = createCloudBrainAccess(cloudAccessDepsFor({
        account: () => ({
          getStatus: () => ({ signedIn: true, userId: `user-slow-${firstAfterMs}`, email: null, name: null, expiresAt: null }),
          getAccessToken: async () => "tok-slow",
        }),
        directoryBaseUrl: () => "https://directory.invalid",
        logger: quiet,
      }));
      // Answers the account check first, so every check below reads through one client.
      expect(await access.client()).not.toBeNull();
      const check = () => access.checkRemoteWorkTarget({ machineKey: "mk-laptop", name: "My Laptop", cloud: null }, "chat-1");
      const checks = [check(), check()];
      while (lists === 0) await new Promise(setImmediate);
      await vi.advanceTimersByTimeAsync(2_000);
      checks.push(check());
      const settled = Promise.allSettled(checks);
      // Past every retry's own limit.
      await vi.advanceTimersByTimeAsync(13_000);
      expect(await settled).toEqual(checks.map(() => ({ status: "fulfilled", value: { allowAutoClone: false, verifiedOwn: true } })));
      expect(lists).toBe(2);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("keeps the newer list of computers when an older read answers after it", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const answers: Array<(ids: string[]) => void> = [];
    vi.stubGlobal("fetch", async (input: string | URL): Promise<Response> => {
      const json = (body: unknown) => new Response(JSON.stringify(body), { status: 200, headers: { "content-type": "application/json" } });
      if (!String(input).endsWith("/cloud/instances")) return json({ enabled: true, readOnly: false });
      return await new Promise((resolve) => {
        answers.push((ids) => resolve(json({ data: ids.map((id) => ({ id, name: id, status: "running" })) })));
      });
    });
    try {
      const access = createCloudBrainAccess(cloudAccessDepsFor({
        account: () => ({
          getStatus: () => ({ signedIn: true, userId: "user-late-list", email: null, name: null, expiresAt: null }),
          getAccessToken: async () => "tok-late-list",
        }),
        directoryBaseUrl: () => "https://directory.invalid",
        logger: quiet,
      }));
      const cloud = (await access.client())!;
      const overdue = new AbortController();
      const older = cloud.listInstances({ overdue: overdue.signal });
      await vi.waitFor(() => expect(answers).toHaveLength(1));
      overdue.abort();
      vi.setSystemTime(Date.now() + 5_000);
      const newer = cloud.listInstances();
      await vi.waitFor(() => expect(answers).toHaveLength(2));
      answers[1]!(["new"]);
      await newer;
      answers[0]!(["old"]);
      await older;
      expect((await cloud.listInstances({ maxAgeMs: 15_000 })).map((instance) => instance.id)).toEqual(["new"]);
    } finally {
      vi.unstubAllGlobals();
    }
  });
});
