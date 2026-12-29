import { createWorkspaceTarget } from "./workspaceTarget";
import { prepareSourceWorkspace, disposeSourceWorkspaces, flushFinishedWorkspaceShell, sourceWorkspaceId } from "./workspaceSource";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { AccountProjectView } from "../../../../desktop/src/shared/accountProject";
import { CLOUD_WAKE_START_MS } from "../../../../desktop/src/shared/wokenMachine";

// The network boundary only: the account directory, the account token, and
// opening a paired connection, which here is an in-memory pipe into a target
// that records what it was sent.
const target = vi.hoisted(() => ({
  received: [] as Array<{ method: string; params: Record<string, unknown> }>,
  externalWakeNotices: false,
  /** "Studio" (two checkouts of the repository): which hold the asking chat's work copy, or "refuse" (an older ADE). */
  copyRoots: {} as Record<string, string[] | "refuse">,
  /** Actions (`domain.action`) whose next call drops the connection mid-call, as a restart does; the redial then answers. */
  dropOnce: [] as string[],
  /** A cloud computer that answers nothing while asleep; `sleepsOnSend`: it falls asleep on the next message, before it answers. */
  sleeper: { asleep: false, sleepsOnSend: false, sent: [] as unknown[] },
  /** While set, the brains of the `Busy` computers answer nothing, as an event loop that is blocked; then they answer all. */
  busy: null as Promise<void> | null,
  /** Every `run_ade_action` that reached a target, dropped or answered. */
  ran: [] as string[],
  /** The cloud computers' starts: when one was started (`wokeAt`), and how long it then takes to show online (null: never). */
  cloud: { wokeAt: {} as Record<string, number>, upAfterMs: {} as Record<string, number | null> },
}));

vi.mock("./sharedAccountAuthService", async (importActual) => ({
  ...(await importActual<typeof import("./sharedAccountAuthService")>()),
  getSharedAccountAuthService: () => ({
    getStatus: () => ({ signedIn: true, userId: "user-1", source: "loopback" }),
    getAccessToken: async () => "token",
  }),
  getSharedAccountDirectoryBaseUrl: () => "https://directory.invalid",
}));

vi.mock("./accountAuthService", async (importActual) => ({
  ...(await importActual<typeof import("./accountAuthService")>()),
  getSignedInAccountAccessToken: async () => "token",
}));

vi.mock("./accountMachineDirectoryService", async (importActual) => ({
  ...(await importActual<typeof import("./accountMachineDirectoryService")>()),
  AccountMachineDirectoryService: class {
    async listMachines() {
      return {
        state: "ok",
        machines: [
          {
            machineKey: "machine-b",
            deviceId: "device-b",
            name: "Mac mini",
            online: true,
            platform: "darwin",
            lastSeenAt: Date.now(),
          },
          {
            machineKey: "machine-new",
            deviceId: "device-new",
            name: "New brain",
            online: true,
            platform: "darwin",
            lastSeenAt: Date.now(),
          },
          {
            machineKey: "machine-old",
            deviceId: "device-old",
            name: "Old brain",
            online: true,
            platform: "darwin",
            lastSeenAt: Date.now(),
          },
          {
            machineKey: "machine-restarting",
            deviceId: "device-restarting",
            name: "Restarting box",
            online: true,
            platform: "linux",
            lastSeenAt: Date.now(),
          },
          {
            machineKey: "machine-studio",
            deviceId: "device-studio",
            name: "Studio",
            online: true,
            platform: "darwin",
            lastSeenAt: Date.now(),
          },
          { machineKey: "machine-trees", deviceId: "device-trees", name: "Trees", online: true, platform: "darwin", lastSeenAt: Date.now() },
          ...["Sleeper before", "Sleeper after"].map((name, index) => ({
            name, machineKey: `machine-sleeper-${index}`, deviceId: `device-sleeper-${index}`, online: true, platform: "linux", lastSeenAt: Date.now(),
            cloud: { state: "running", stateAt: 0 },
          })),
          ...["Busy cloud", "Busy Mac"].map((name, index) => ({
            name, machineKey: `machine-busy-${index}`, deviceId: `device-busy-${index}`, online: true, platform: "darwin", lastSeenAt: Date.now(),
            ...(index === 0 ? { cloud: { state: "running", stateAt: 0 } } : {}),
          })),
          ...["By name", "By id", "By URL"].map((name, index) => ({
            name, machineKey: "copy-" + index, deviceId: "device-copy-" + index, online: true, platform: "linux", lastSeenAt: Date.now(),
          })),
          // Sleeping cloud computers: online once started and up (`target.cloud`).
          ...([["machine-cloud", "Cloud box", "linux"], ["machine-cloud-mac", "Cloud Mac", "darwin"]] as const).map(([machineKey, name, platform]) => {
            const wokeAt = target.cloud.wokeAt[machineKey];
            const upAfter = target.cloud.upAfterMs[machineKey];
            return {
              machineKey,
              deviceId: `device-${machineKey}`,
              name,
              online: wokeAt != null && upAfter != null && Date.now() - wokeAt >= upAfter,
              platform,
              lastSeenAt: Date.now() - 3_600_000,
            };
          }),
        ],
      };
    }
    async pairListedMachine() {}
  },
}));

vi.mock("./pairedRemoteConnector", async () => {
  const { startJsonRpcServer } = await import("../../jsonrpc");
  return {
    openPairedCandidate: async (args: {
      target: { pairedMachine?: { machineKey?: string } | null };
      acceptTransport: (transport: unknown) => Promise<unknown>;
    }) => {
      const toServer = new PassThrough();
      const toClient = new PassThrough();
      let cloned: Record<string, unknown> | null = null;
      const studio = args.target.pairedMachine?.machineKey === "machine-studio";
      const closeListeners: Array<(info?: { detail?: string }) => void> = [];
      // "Old brain" predates the check of `expectedRepository`; the others run a call only in a checkout they prove.
      const olderBrain = args.target.pairedMachine?.machineKey === "machine-old";
      const sleeper = args.target.pairedMachine?.machineKey?.startsWith("machine-sleeper-") === true;
      startJsonRpcServer(async (request) => {
        const method = String(request.method ?? "");
        const params = (request.params ?? {}) as Record<string, unknown>;
        if (sleeper && target.sleeper.asleep) return await new Promise(() => {});
        if (args.target.pairedMachine?.machineKey?.startsWith("machine-busy-")) await target.busy;
        if (method === "ade/initialize") {
          return {
            runtimeInfo: { multiProject: true },
            capabilities: {
              projects: true,
              agentRemoteCallers: true,
              agentCloneDestination: true,
              ...(target.externalWakeNotices ? { externalWakeNotices: true } : {}),
              ...(olderBrain ? {} : {
                expectedRepositoryCheck: true,
                remoteTerminalWatch: true,
                remoteWorkGitBundle: true,
                workspaceSync: 1,
                machineHealth: true,
              }),
            },
          };
        }
        if (method === "ade/initialized") return null;
        target.received.push({ method, params });
        if (method === "machine.health") {
          return {
            at: Date.now(),
            memory: { level: "ok", reasons: [], availableBytes: 32 * 1024 ** 3, totalBytes: 64 * 1024 ** 3 },
            cpu: { busyPercent: 14, cores: 16 },
            disk: { freeBytes: 180 * 1024 ** 3, totalBytes: 1000 * 1024 ** 3 },
            power: { hasBattery: false, onBattery: false, batteryPercent: null },
            builds: [],
            bootedSimulators: 0,
          };
        }
        const dropLookup = method === "projects.list" ? target.dropOnce.indexOf(method) : -1;
        if (dropLookup >= 0) {
          target.dropOnce.splice(dropLookup, 1);
          for (const listener of closeListeners) listener({ detail: "WebSocket disconnected without sending Close frame" });
          return await new Promise(() => {});
        }
        if (method === "machines.deliverWake") return "delivered";
        if (method === "machines.cloneForAgent") {
          cloned = { projectId: "project-private", displayName: "different folder", rootPath: "/work/private", gitOriginUrl: params.originUrl + ".git" };
          return cloned;
        }
        if (method === "projects.list") {
          if (cloned) return [cloned];
          if (studio) {
            return [
              { projectId: "project-main", rootPath: "/srv/repo", displayName: "repo", gitOriginUrl: "https://github.com/example/repo.git", lastOpenedAt: 2 },
              { projectId: "project-sandbox", rootPath: "/srv/sandbox/repo", displayName: "repo", gitOriginUrl: "https://github.com/example/repo.git", lastOpenedAt: 1 },
            ];
          }
          // One checkout, and a lane's worktree of it that was opened last.
          if (args.target.pairedMachine?.machineKey === "machine-trees") {
            const gitOriginUrl = "https://github.com/example/repo.git";
            return [
              { projectId: "project-main", rootPath: "/srv/repo", displayName: "repo", gitOriginUrl, lastOpenedAt: 1, worktreeOf: null },
              {
                projectId: "project-worktree", rootPath: "/srv/trees/lane", displayName: "lane", gitOriginUrl, lastOpenedAt: 2,
                worktreeOf: { rootPath: "/srv/repo", displayName: "repo" },
              },
            ];
          }
          return [{ projectId: "project-b", rootPath: "/srv/repo", displayName: "repo", gitOriginUrl: "https://github.com/example/repo.git" }];
        }
        if (method === "ade/actions/call" && params.name === "run_ade_action") {
          const call = params.arguments as { domain?: string; action?: string } | undefined;
          const key = `${call?.domain}.${call?.action}`;
          target.ran.push(key);
          if (sleeper) {
            target.sleeper.sent.push((params.arguments as { args: { text: string } }).args.text);
            if (target.sleeper.sleepsOnSend) {
              target.sleeper.asleep = true;
              return await new Promise(() => {});
            }
          }
          const drop = target.dropOnce.indexOf(key);
          if (drop >= 0) {
            target.dropOnce.splice(drop, 1);
            // The machine restarts mid-call: the connection goes, and this call never answers.
            for (const listener of closeListeners) listener({ detail: "WebSocket disconnected without sending Close frame" });
            return await new Promise(() => {});
          }
        }
        if (method === "ade/actions/call" && params.name === "find_remote_work_copy") {
          const chat = (params.remoteCaller as { chatSessionId?: string } | undefined)?.chatSessionId ?? "";
          const roots = target.copyRoots[chat] ?? [];
          if (roots === "refuse") throw new Error("Unknown ADE action: find_remote_work_copy");
          return { projectRoots: roots };
        }
        return { domain: "chat", action: "createSession", result: { id: "child-1" } };
      }, {
        onData: (cb) => toServer.on("data", cb),
        write: (data) => { toClient.write(data); },
        close: () => { toClient.end(); },
      });
      return {
        value: await args.acceptTransport({
          onData: (cb: (chunk: Buffer) => void) => toClient.on("data", cb),
          write: (data: string) => { toServer.write(data); },
          close: () => { toServer.end(); },
          onClose: (cb: (info?: { detail?: string }) => void) => { closeListeners.push(cb); },
        }),
      };
    },
  };
});

describe("agent machine bridge", () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), "ade-agent-bridge-"));
  const previousHome = process.env.ADE_HOME;
  beforeAll(() => { process.env.ADE_HOME = home; });
  afterAll(() => {
    if (previousHome == null) delete process.env.ADE_HOME;
    else process.env.ADE_HOME = previousHome;
    fs.rmSync(home, { recursive: true, force: true });
  });

  it.each([
    ["a child-creating request carries the wake token", "wake-token-1"],
    ["a caller that sends no token forwards none", null],
  ] as const)("forwards the caller's claim to the target: %s", async (_label, wakeToken) => {
    const { createAgentMachineBridge } = await import("./agentMachineBridge");
    const bridge = createAgentMachineBridge({ appVersion: "test" });
    target.received.length = 0;

    const answer = await bridge.call({
      machine: "Mac mini",
      scope: { kind: "repo", originUrl: "git@github.com:example/repo.git" },
      method: "ade/actions/call",
      params: { name: "run_ade_action", arguments: { domain: "chat", action: "createSession", args: {} } },
      caller: { chatSessionId: "chat-a", permissionLevel: "full-auto", childReportMode: "on_milestone", ...(wakeToken ? { wakeToken, inheritedUnattended: true } : {}) },
    });

    const forwarded = target.received.find((entry) => entry.method === "ade/actions/call");
    expect(forwarded?.params.projectId).toBe("project-b");
    expect(forwarded?.params.remoteCaller).toMatchObject({ chatSessionId: "chat-a", permissionLevel: "full-auto", childReportMode: "on_milestone" });
    if (wakeToken) expect(forwarded?.params.remoteCaller).toMatchObject({ wakeToken, inheritedUnattended: true });
    else {
      expect(forwarded?.params.remoteCaller).not.toHaveProperty("wakeToken");
      expect(forwarded?.params.remoteCaller).not.toHaveProperty("inheritedUnattended");
    }
    expect(answer.machine).toEqual({ machineKey: "machine-b", name: "Mac mini", platform: "darwin" });
  });

  it.each(["Private project", "ap_" + "a".repeat(32)])("sets up an absent account project by %s only on confirmation", async (selector) => {
    const { createAgentMachineBridge } = await import("./agentMachineBridge");
    const origin = "git.ade-app.dev/p/abcdefghijklmnopqrstuvwx";
    const project: AccountProjectView = {
      id: "ap_" + "a".repeat(32), host: "daex", repoId: null, stableId: "abcdefghijklmnopqrstuvwx",
      storageKind: "daex", repoKey: "repo:" + origin, owner: "p", name: "private-repo", displayName: "Private project",
      defaultBranch: null, addedAt: 0, removedAt: null, mergedInto: null, aliases: [], copies: [],
    };
    const bridge = createAgentMachineBridge({ appVersion: "test", accountProjects: () => [project] });
    const call = (clone: boolean) => bridge.call({
      machine: selector.startsWith("ap_") ? "By id" : "By name", scope: { kind: "project", selector }, clone, ...(clone ? { cloneDir: "/work" } : {}),
      method: "ade/actions/call", params: { name: "list_lanes" }, caller: { chatSessionId: null },
    });
    target.received.length = 0;
    await expect(call(false)).rejects.toThrow(/--clone-dir/);
    expect(target.received.every((r) => r.method === "projects.list")).toBe(true);
    expect((await call(true)).project?.rootPath).toBe("/work/private");
    await call(true);
    expect(target.received.filter((r) => r.method === "machines.cloneForAgent").map((r) => r.params))
      .toEqual([{ originUrl: "https://" + origin, cloneDir: "/work" }]);
    expect(target.received.at(-1)?.params.projectId).toBe("project-private");
  });

  it("asks about the chat that owns a terminal watch now, and never sets a repository up for a watch call", async () => {
    const { createAgentMachineBridge } = await import("./agentMachineBridge");
    const checkRemoteWorkTarget = vi.fn(async () => ({ allowAutoClone: true }));
    const bridge = createAgentMachineBridge({ appVersion: "test", checkRemoteWorkTarget });
    const call = (action: string, repo: string) => bridge.call({
      machine: "Mac mini", scope: { kind: "repo", originUrl: `https://github.com/example/${repo}.git` }, method: "ade/actions/call",
      params: { name: "run_ade_action", arguments: { domain: "terminal", action, args: {} } },
      caller: { chatSessionId: "lead-1" }, ownerChatSessionId: "scout-1",
    });
    target.received.length = 0;
    for (const action of ["watch", "unwatch", "listWatches"]) await expect(call(action, "absent"), action).rejects.toThrow(/doesn't have this repository/);
    expect(target.received.some((entry) => entry.method === "machines.cloneForAgent")).toBe(false);
    await call("unwatch", "repo");
    expect(checkRemoteWorkTarget.mock.calls.map((args: unknown[]) => args[1])).toEqual(Array(4).fill("scout-1"));
    // That computer still knows the watch by the chat that armed it, and never hears of the other id.
    const sent = target.received.find((entry) => entry.method === "ade/actions/call")?.params;
    expect(sent?.remoteCaller).toMatchObject({ chatSessionId: "lead-1" });
    expect(JSON.stringify(sent)).not.toContain("scout-1");
  });

  it("limits a remote projects clone to the canonical origin and target folder", async () => {
    const { createAgentMachineBridge } = await import("./agentMachineBridge");
    const bridge = createAgentMachineBridge({ appVersion: "test" });
    target.received.length = 0;
    await bridge.call({
      machine: "By URL", scope: { kind: "machine" }, method: "projects.clone", caller: { chatSessionId: null },
      params: { url: "https://user:fixture@github.com/example/app.git", parentDir: "~/Code", githubAuthHeader: "fixture", addToAccount: true },
    });
    expect(target.received).toEqual([{ method: "machines.cloneForAgent", params: { originUrl: "https://github.com/example/app", cloneDir: "~/Code" } }]);
  });

  // `daex chat send <session> --machine "Mac mini"` from a checkout whose origin reads the
  // renamed address, while the Mac's checkout still reads the old one.
  it.each([
    { label: "the renamed address finds the Mac's checkout of the old one, and names the repository it means", machine: "Mac mini", originUrl: "git@github.com:example/renamed.git", found: true },
    { label: "an older brain that can't prove it gets no checkout under another address", machine: "Old brain", originUrl: "git@github.com:example/renamed.git", found: false },
    { label: "a fork with the same name does not", machine: "Mac mini", originUrl: "git@github.com:someone/repo.git", found: false },
  ])("finds a machine's copy of a renamed repository: $label", async ({ machine, originUrl, found }) => {
    const { createAgentMachineBridge } = await import("./agentMachineBridge");
    const renamed: AccountProjectView = {
      id: "ap_1", host: "github.com", repoId: 42, stableId: "42", storageKind: "github", repoKey: "repo:github.com/example/renamed", owner: "example", name: "renamed",
      defaultBranch: null, addedAt: 0, removedAt: null, mergedInto: null,
      aliases: ["repo:github.com/example/repo", "repo:github.com/example/renamed"], copies: [],
    };
    const bridge = createAgentMachineBridge({ appVersion: "test", accountProjects: () => [renamed] });
    target.received.length = 0;
    const call = bridge.call({
      machine,
      scope: { kind: "repo", originUrl },
      method: "ade/actions/call",
      params: { name: "run_ade_action", arguments: { domain: "chat", action: "sendMessage", args: {} } },
      caller: { chatSessionId: "chat-a", permissionLevel: "full-auto" },
    });
    if (found) {
      await call;
      const sent = target.received.find((entry) => entry.method === "ade/actions/call")?.params;
      expect(sent?.projectId).toBe("project-b");
      // The Mac runs it only if its own proof says that checkout is this repository.
      expect(sent?.expectedRepository).toBe("repo:github.com/example/renamed");
    } else {
      await expect(call).rejects.toThrow(/doesn't have this repository/);
      expect(target.received.some((entry) => entry.method === "ade/actions/call")).toBe(false);
    }
  });

  // A cloud computer restarts for a disk grow (about 15 s) while another
  // machine's agent reads from it. A read runs again once the machine is back;
  // a write may or may not have run there, so it is never sent twice.
  it.each([
    ["a read runs again on a new connection and answers", "Mac mini", "terminal.read", "terminal", "read", 2, null],
    // A machine only this row calls, so its project lookup goes out on this connection.
    ["a read whose connection drops in the project lookup, before it is sent, answers", "Restarting box", "projects.list", "terminal", "read", 1, null],
    ["a write is not sent twice, and says it may or may not have run", "Mac mini", "chat.sendMessage", "chat", "sendMessage", 1, /may or may not have run there/],
  ] as const)("when the connection drops mid-call, %s", async (_label, machine, dropAt, domain, action, runs, refusal) => {
    const { createAgentMachineBridge } = await import("./agentMachineBridge");
    const bridge = createAgentMachineBridge({ appVersion: "test" });
    target.ran.length = 0;
    target.dropOnce = [dropAt];
    const call = bridge.call({
      machine,
      scope: { kind: "repo", originUrl: "git@github.com:example/repo.git" },
      method: "ade/actions/call",
      params: { name: "run_ade_action", arguments: { domain, action, args: {} } },
      caller: { chatSessionId: "chat-a" },
    });
    if (refusal) await expect(call).rejects.toThrow(refusal);
    else await expect(call).resolves.toMatchObject({ machine: { name: machine } });
    expect(target.ran.filter((key) => key === `${domain}.${action}`)).toHaveLength(runs);
    expect(target.dropOnce).toEqual([]);
  });

  // A sleeping cloud computer starts for work asked of it, and only for that: a start bills from its
  // first minute, so a read, a status poll, a background write or a turn's cleanup says it is asleep.
  it.each<[string, { method: string; scope?: "machine" | "personal"; params: Record<string, unknown>; wake?: boolean }, "machine_asleep" | "wakes"]>([
    ["daex chat list", { method: "ade/actions/call", params: { name: "run_ade_action", arguments: { domain: "chat", action: "listSessions", args: {} } } }, "machine_asleep"],
    ["daex chat read", { method: "ade/actions/call", params: { name: "run_ade_action", arguments: { domain: "chat", action: "readTranscript", args: {} } } }, "machine_asleep"],
    ["daex chat wait", { method: "ade/actions/call", params: { name: "run_ade_action", arguments: { domain: "chat", action: "waitFor", args: {} } } }, "machine_asleep"],
    ["daex terminal read", { method: "ade/actions/call", params: { name: "run_ade_action", arguments: { domain: "terminal", action: "read", args: {} } } }, "machine_asleep"],
    ["a read tool by name (listChats)", { method: "ade/actions/call", params: { name: "listChats", arguments: {} } }, "machine_asleep"],
    ["daex projects list", { method: "projects.list", scope: "machine", params: {} }, "machine_asleep"],
    ["a chat lookup", { method: "chats.locate", scope: "machine", params: { sessionId: "chat-x" } }, "machine_asleep"],
    ["a personal chat read", { method: "personalChats.call", scope: "personal", params: { action: "list", args: {} } }, "machine_asleep"],
    ["a composer keystroke (typing)", { method: "ade/actions/call", params: { name: "run_ade_action", arguments: { domain: "chat", action: "warmupModel", args: { sdkOnly: true } } } }, "machine_asleep"],
    ["a tool watched", { method: "ade/actions/call", params: { name: "run_ade_action", arguments: { domain: "work_tools", action: "noteWatching", args: { tool: "desktop" } } } }, "machine_asleep"],
    ["a tool watched, by the phone's name", { method: "ade/actions/call", params: { name: "run_ade_action", arguments: { domain: "workTools", action: "noteWatching", args: {} } } }, "machine_asleep"],
    ["a turn's device release", { method: "ade/actions/call", params: { name: "release_remote_work_devices", arguments: {} } }, "machine_asleep"],
    ["a shell start with --no-wake", { method: "ade/actions/call", params: { name: "run_ade_action", arguments: { domain: "pty", action: "create", args: {} } }, wake: false }, "machine_asleep"],
    ["a lane lookup on its own (list_lanes)", { method: "ade/actions/call", params: { name: "list_lanes", arguments: {} } }, "machine_asleep"],
    ["the defaults read on its own", { method: "ade/actions/call", params: { name: "run_ade_action", arguments: { domain: "lane", action: "getNewLaneDefaults", args: {} } } }, "machine_asleep"],
    // A do-command's own lookups carry its start (`commandStartsComputer` in the CLI), or the lookup fails it.
    ["daex chat create's lane lookup", { method: "ade/actions/call", params: { name: "list_lanes", arguments: {} }, wake: true }, "wakes"],
    ["daex lanes create --from's defaults read", { method: "ade/actions/call", params: { name: "run_ade_action", arguments: { domain: "lane", action: "getNewLaneDefaults", args: {} } }, wake: true }, "wakes"],
    ["daex chat message", { method: "ade/actions/call", params: { name: "run_ade_action", arguments: { domain: "chat", action: "sendMessage", args: {} } } }, "wakes"],
    ["daex shell start", { method: "ade/actions/call", params: { name: "run_ade_action", arguments: { domain: "pty", action: "create", args: {} } } }, "wakes"],
    ["a write tool by name (start_cli_session)", { method: "ade/actions/call", params: { name: "start_cli_session", arguments: {} } }, "wakes"],
    ["a personal chat send", { method: "personalChats.call", scope: "personal", params: { action: "send", args: {} } }, "wakes"],
  ])("a call to a sleeping cloud computer: %s", async (_label, request, expected) => {
    const { createAgentMachineBridge } = await import("./agentMachineBridge");
    // Not started here (the start's own wait has its own test): the call then fails as offline.
    const wakeForUse = vi.fn(async () => false);
    const asleepForUse = vi.fn(async () => true);
    const bridge = createAgentMachineBridge({ appVersion: "test", wakeForUse, asleepForUse });
    const call = bridge.call({
      machine: "Cloud box",
      scope: request.scope === "machine" ? { kind: "machine" } : request.scope === "personal" ? { kind: "personal" } : { kind: "repo", originUrl: "git@github.com:example/repo.git" },
      method: request.method,
      params: request.params,
      caller: { chatSessionId: "chat-a" },
      ...(request.wake !== undefined ? { wake: request.wake } : {}),
    });
    if (expected === "wakes") {
      await expect(call).rejects.toMatchObject({ code: "machine_offline" });
      expect(wakeForUse).toHaveBeenCalled();
    } else {
      await expect(call).rejects.toMatchObject({ code: "machine_asleep", message: expect.stringMatching(/is asleep.*nothing was run there/) });
      expect(wakeForUse).not.toHaveBeenCalled();
    }
  });

  // A call that starts a sleeping cloud computer waits for it as long as its kind takes to start (a Mac
  // takes minutes), says so as it waits, and when it never comes up says it was started and nothing ran.
  // Its caller (the CLI) waits the budget the bridge names for such a call, so it hears that answer.
  // The last column is how long the start request itself takes before the wait begins.
  it.each<[string, string, string, number | null, "answers" | RegExp, number]>([
    ["a Linux computer up in 30 s answers", "Cloud box", "machine-cloud", 30_000, "answers", 0],
    ["a Mac up in 3 minutes answers", "Cloud Mac", "machine-cloud-mac", 3 * 60_000, "answers", 0],
    ["a Mac that never comes up says it was started, and that nothing ran", "Cloud Mac", "machine-cloud-mac", null, /started Cloud Mac, but it didn't come online within 6 minutes, so nothing was run there/, 0],
    ["a Linux computer that never comes up says the same in its own budget", "Cloud box", "machine-cloud", null, /started Cloud box, but it didn't come online within a minute, so nothing was run there/, 0],
    ["a Mac whose start request takes its whole time, then never comes up, still answers before its caller gives up", "Cloud Mac", "machine-cloud-mac", null, /started Cloud Mac, but it didn't come online within 6 minutes, so nothing was run there/, CLOUD_WAKE_START_MS],
  ])("a call that starts a sleeping cloud computer: %s", async (_label, machine, machineKey, upAfterMs, expected, startTakesMs) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    try {
      const { createAgentMachineBridge, machineCallOuterBudgetMs } = await import("./agentMachineBridge");
      target.cloud.upAfterMs[machineKey] = upAfterMs;
      delete target.cloud.wokeAt[machineKey];
      const wakeForUse = vi.fn(async () => {
        if (startTakesMs > 0) await new Promise((resolve) => setTimeout(resolve, startTakesMs));
        target.cloud.wokeAt[machineKey] = Date.now();
        return true;
      });
      const progress: Array<{ state: string; mac: boolean }> = [];
      const bridge = createAgentMachineBridge({ appVersion: "test", wakeForUse, asleepForUse: async () => true });
      let outcome: { ok: true } | { ok: false; error: Error } | null = null;
      const startedAt = Date.now();
      let answeredAt = 0;
      void bridge.call({
        machine,
        scope: { kind: "repo", originUrl: "git@github.com:example/repo.git" },
        method: "ade/actions/call",
        params: { name: "run_ade_action", arguments: { domain: "pty", action: "create", args: {} } },
        caller: { chatSessionId: "chat-a" },
        onWakeProgress: ({ state, mac }) => progress.push({ state, mac }),
      }).then(() => { outcome = { ok: true }; }, (error: Error) => { outcome = { ok: false, error }; }).finally(() => { answeredAt = Date.now(); });
      // The clock moves a second at a time; the paired pipe answers on the real event loop in between.
      for (let step = 0; step < 20 * 60 && !outcome; step += 1) {
        await vi.advanceTimersByTimeAsync(1_000);
        await new Promise((resolve) => setImmediate(resolve));
      }
      expect(wakeForUse).toHaveBeenCalledTimes(1);
      expect(answeredAt - startedAt).toBeLessThan(machineCallOuterBudgetMs({ mayWake: true }));
      expect(progress[0]).toEqual({ state: "starting", mac: machine === "Cloud Mac" });
      if (expected === "answers") {
        expect(outcome).toEqual({ ok: true });
        expect(progress.at(-1)?.state).toBe("online");
      } else {
        expect(outcome).toMatchObject({ ok: false, error: { code: "machine_wake_timeout", message: expect.stringMatching(expected) } });
        expect((outcome as unknown as { error: Error }).error.message).not.toMatch(/Nothing was sent/);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  // Its connection still looks open when a computer has just fallen asleep. Before the send that is found and
  // the computer is started, so one copy arrives. What went out already may have run, so it never goes again.
  it.each([
    ["Sleeper before", false],
    ["Sleeper after", true],
  ] as const)("a message to a computer that just fell asleep never goes out twice: %s", async (machine, sleepsOnSend) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    try {
      const { createAgentMachineBridge } = await import("./agentMachineBridge");
      target.sleeper = { asleep: false, sleepsOnSend: false, sent: [] };
      const wakeForUse = vi.fn(async () => {
        if (!target.sleeper.asleep) return false;
        target.sleeper.asleep = false;
        return true;
      });
      const bridge = createAgentMachineBridge({ appVersion: "test", wakeForUse, asleepForUse: async () => target.sleeper.asleep });
      const send = async (text: string): Promise<Error | "answered"> => {
        let outcome: Error | "answered" | null = null;
        void bridge.call({
          machine,
          scope: { kind: "repo", originUrl: "git@github.com:example/repo.git" },
          method: "ade/actions/call",
          params: { name: "run_ade_action", arguments: { domain: "chat", action: "messageSession", args: { sessionId: "chat-b", text } } },
          caller: { chatSessionId: "chat-a" },
        }).then(() => { outcome = "answered"; }, (error: Error) => { outcome = error; });
        for (let step = 0; step < 5 * 60 && !outcome; step += 1) {
          await vi.advanceTimersByTimeAsync(1_000);
          await new Promise((resolve) => setImmediate(resolve));
        }
        return outcome!;
      };
      expect(await send("one")).toBe("answered");
      await vi.advanceTimersByTimeAsync(4_000);

      if (sleepsOnSend) target.sleeper.sleepsOnSend = true;
      else target.sleeper.asleep = true;
      const outcome = await send("two");
      expect(target.sleeper.sent).toEqual(["one", "two"]);
      if (sleepsOnSend) {
        expect(outcome).toMatchObject({ code: "machine_connection_dropped", message: expect.stringMatching(/went to sleep during chat\.messageSession, so it may or may not have run there/) });
        expect(wakeForUse).not.toHaveBeenCalled();
      } else {
        expect(outcome).toBe("answered");
        expect(wakeForUse).toHaveBeenCalledTimes(1);
      }
    } finally {
      vi.useRealTimers();
    }
  });

  // A brain can be blocked for some seconds. The check before a send must not cost a call then: not the one it
  // is made for on a computer that can't be started, nor another one that began on the connection meanwhile.
  it.each([["Busy Mac", 16], ["Busy cloud", 5]] as const)("a brain that is blocked for some seconds loses no call: %s", async (machine, blockedSeconds) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    try {
      const { createAgentMachineBridge } = await import("./agentMachineBridge");
      const bridge = createAgentMachineBridge({ appVersion: "test", wakeForUse: async () => false, asleepForUse: async () => (machine === "Busy Mac" ? null : false) });
      const outcomes: unknown[] = [];
      const send = (text: string, wake?: boolean): void => {
        void bridge.call({
          machine,
          scope: { kind: "repo", originUrl: "git@github.com:example/repo.git" },
          method: "ade/actions/call",
          params: { name: "run_ade_action", arguments: { domain: "chat", action: "messageSession", args: { sessionId: "chat-b", text } } },
          caller: { chatSessionId: "chat-a" },
          ...(wake === undefined ? {} : { wake }),
        }).then(() => outcomes.push(text), (error: unknown) => outcomes.push(error));
      };
      const pass = async (seconds: number): Promise<void> => {
        for (let step = 0; step < seconds; step += 1) {
          await vi.advanceTimersByTimeAsync(1_000);
          await new Promise((resolve) => setImmediate(resolve));
        }
      };
      send("one");
      await pass(5);
      let unblock = (): void => {};
      target.busy = new Promise((resolve) => { unblock = resolve; });
      send("two");
      await pass(1);
      send("three", false);
      await pass(blockedSeconds - 1);
      unblock();
      await pass(20);
      expect(outcomes).toHaveLength(3);
      expect(outcomes).toEqual(expect.arrayContaining(["one", "two", "three"]));
    } finally {
      target.busy = null;
      vi.useRealTimers();
    }
  });

  it("refuses a secret-bearing action before anything is sent", async () => {
    const { createAgentMachineBridge } = await import("./agentMachineBridge");
    const bridge = createAgentMachineBridge({ appVersion: "test" });
    target.received.length = 0;
    await expect(bridge.call({
      machine: "Mac mini",
      scope: { kind: "repo", originUrl: "git@github.com:example/repo.git" },
      method: "ade/actions/call",
      params: { name: "run_ade_action", arguments: { domain: "account_vault", action: "get", args: {} } },
      caller: { chatSessionId: "chat-a" },
    })).rejects.toThrow(/returns secrets/);
    expect(target.received).toHaveLength(0);
  });

  // A notice ("the child waits on the user") is not a finished turn: a brain
  // older than the field would file it as one and close the parent's card. A
  // target advertises the capability in its handshake; an older one gets
  // nothing at all, and the sender still counts it delivered so the outbox
  // does not retry a notice that can never be understood.
  it("sends an awaiting-user notice only to a brain that advertises it", async () => {
    const { createAgentMachineBridge } = await import("./agentMachineBridge");
    const bridge = createAgentMachineBridge({ appVersion: "test" });
    const notice = {
      parentChatSessionId: "chat-a",
      wakeToken: "wake-token-1",
      wake: { childSessionId: "child-1", notice: "awaiting_user" },
    };
    const delivered = () => target.received.filter((entry) => entry.method === "machines.deliverWake");
    target.received.length = 0;

    target.externalWakeNotices = true;
    expect(await bridge.deliverWake("machine-new", notice)).toBe("delivered");
    expect(delivered()).toHaveLength(1);

    // A different machine key, so this is its own handshake and not the one
    // connection above (the pool keeps one connection per machine).
    target.externalWakeNotices = false;
    expect(await bridge.deliverWake("machine-old", notice)).toBe("delivered");
    expect(delivered()).toHaveLength(1);

    // A deleted/removed machine confirmed absent from the account returns
    // `parent_gone` immediately instead of throwing and retrying every minute.
    expect(await bridge.deliverWake("machine-deleted-forever", notice)).toBe("parent_gone");
  });

  // A subagent's report is what its parent waits on: a parent on a sleeping
  // cloud computer is started for it, as a send would be. An offline laptop is
  // not a computer to start, and a start the account refuses is no crash: both
  // are "failed", and the outbox tries again later.
  it.each<[string, string, string, "starts" | "not_cloud" | "refused", string]>([
    ["a sleeping Linux parent is started, and gets the report", "machine-cloud", "linux", "starts", "delivered"],
    ["a sleeping Mac parent is started (minutes), and gets the report", "machine-cloud-mac", "mac", "starts", "delivered"],
    ["an offline machine that is no cloud computer is left alone", "machine-cloud", "linux", "not_cloud", "failed"],
    ["a start the account refuses (credits, the cap) fails the try", "machine-cloud-mac", "mac", "refused", "failed"],
  ])("a report to a parent on an offline machine: %s", async (_label, machineKey, kind, wake, expected) => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    try {
      const { createAgentMachineBridge } = await import("./agentMachineBridge");
      target.cloud.upAfterMs[machineKey] = kind === "mac" ? 3 * 60_000 : 30_000;
      delete target.cloud.wokeAt[machineKey];
      const wakeForUse = vi.fn(async () => {
        if (wake === "refused") throw new Error("Out of credits.");
        if (wake === "not_cloud") return false;
        target.cloud.wokeAt[machineKey] = Date.now();
        return true;
      });
      const bridge = createAgentMachineBridge({ appVersion: "test", wakeForUse });
      target.received.length = 0;
      let outcome: string | null = null;
      void bridge.deliverWake(machineKey, { parentChatSessionId: "chat-a", wakeToken: "wake-token-1", wake: { childSessionId: "child-1" } })
        .then((result) => { outcome = result; }, (error: Error) => { outcome = `threw ${error.message}`; });
      for (let step = 0; step < 10 * 60 && !outcome; step += 1) {
        await vi.advanceTimersByTimeAsync(1_000);
        await new Promise((resolve) => setImmediate(resolve));
      }
      expect(outcome).toBe(expected);
      expect(wakeForUse).toHaveBeenCalledTimes(1);
      expect(target.received.filter((entry) => entry.method === "machines.deliverWake")).toHaveLength(expected === "delivered" ? 1 : 0);
    } finally {
      vi.useRealTimers();
    }
  });

  // A machine with two checkouts of the repository (`~/ADE` and a sandbox
  // clone): a chat's calls land in the one holding its work copy there, and
  // stay there, so the pick never moves with "last opened" and splits the
  // chat's work into a second copy.
  it("lands a chat's calls in the checkout holding its work copy, and keeps that pick", async () => {
    const { createAgentMachineBridge } = await import("./agentMachineBridge");
    const bridge = createAgentMachineBridge({ appVersion: "test" });
    const callFrom = async (chatSessionId: string, kind: "repo" | "anyProject" = "repo", workspaceId?: string) => {
      target.received.length = 0;
      await bridge.call({
        machine: "Studio",
        workspaceId,
        scope: { kind, originUrl: "git@github.com:example/repo.git" },
        method: "ade/actions/call",
        params: { name: "run_ade_action", arguments: { domain: "lane", action: "list", args: {} } },
        caller: { chatSessionId },
      });
      const calls = target.received.filter((entry) => entry.method === "ade/actions/call");
      return {
        landedIn: calls.find((entry) => entry.params.name === "run_ade_action")?.params.projectId,
        asked: calls.filter((entry) => entry.params.name === "find_remote_work_copy").length,
      };
    };

    // Its copy is in the sandbox, not the checkout opened last.
    target.copyRoots["chat-copy"] = ["/srv/sandbox/repo"];
    expect(await callFrom("chat-copy")).toEqual({ landedIn: "project-sandbox", asked: 1 });
    // Kept: not asked again, even once the other checkout holds a copy too.
    target.copyRoots["chat-copy"] = ["/srv/repo", "/srv/sandbox/repo"];
    expect(await callFrom("chat-copy")).toEqual({ landedIn: "project-sandbox", asked: 0 });

    // A call any project there may answer (closing a shell by its id) goes there too, also as the chat's first.
    expect(await callFrom("chat-copy", "anyProject")).toEqual({ landedIn: "project-sandbox", asked: 0 });
    target.copyRoots["chat-close"] = ["/srv/sandbox/repo"];
    expect(await callFrom("chat-close", "anyProject")).toEqual({ landedIn: "project-sandbox", asked: 1 });

    // Sharing a workspace also pins the checkout for other sessions in
    // that lane, without sharing an unrelated chat's checkout preference.
    const workspaceId = "b".repeat(64);
    expect(await callFrom("chat-close", "repo", workspaceId)).toEqual({ landedIn: "project-sandbox", asked: 1 });
    expect(target.received.find((call) => call.params.name === "find_remote_work_copy")?.params.arguments).toEqual({ workspaceId });
    expect(await callFrom("sibling", "anyProject", workspaceId)).toEqual({ landedIn: "project-sandbox", asked: 0 });
    expect(await callFrom("sibling", "anyProject", "c".repeat(64))).toEqual({ landedIn: "project-main", asked: 1 });

    // An older ADE there has no such lookup: the usual pick, kept from then on.
    target.copyRoots["chat-old"] = "refuse";
    expect(await callFrom("chat-old")).toEqual({ landedIn: "project-main", asked: 1 });
    expect(await callFrom("chat-old")).toEqual({ landedIn: "project-main", asked: 0 });
  });

  // A lane's worktree registered as a project holds copies too, but only its
  // own id, path or name picks it.
  it.each(["repo", "anyProject"] as const)("never moves a chat's %s call onto a linked worktree, nor asks about one", async (kind) => {
    const { createAgentMachineBridge } = await import("./agentMachineBridge");
    const bridge = createAgentMachineBridge({ appVersion: "test" });
    target.copyRoots["chat-tree"] = ["/srv/trees/lane"];
    target.received.length = 0;
    await bridge.call({
      machine: "Trees",
      scope: { kind, originUrl: "git@github.com:example/repo.git" },
      method: "ade/actions/call",
      params: { name: "run_ade_action", arguments: { domain: "lane", action: "list", args: {} } },
      caller: { chatSessionId: "chat-tree" },
    });
    const calls = target.received.filter((entry) => entry.method === "ade/actions/call");
    expect(calls.map((entry) => [entry.params.name, entry.params.projectId])).toEqual([["run_ade_action", "project-main"]]);
  });

  it("does not start a sleeping cloud computer for quiet peer or routeQuietly completions", async () => {
    const { createAgentMachineBridge } = await import("./agentMachineBridge");
    delete target.cloud.wokeAt["machine-cloud"];
    const wakeForUse = vi.fn(async () => true);
    const bridge = createAgentMachineBridge({ appVersion: "test", wakeForUse });
    target.received.length = 0;

    expect(await bridge.deliverWake("machine-cloud", {
      parentChatSessionId: "chat-a",
      wakeToken: "wake-token-1",
      wake: { childSessionId: "peer-1", spawnKind: "peer" },
    })).toBe("failed");
    expect(await bridge.deliverWake("machine-cloud", {
      parentChatSessionId: "chat-a",
      wakeToken: "wake-token-1",
      wake: { childSessionId: "child-2", spawnKind: "subagent", routeQuietly: true },
    })).toBe("failed");
    expect(wakeForUse).not.toHaveBeenCalled();
    expect(target.received.filter((entry) => entry.method === "machines.deliverWake")).toHaveLength(0);
  });

  it("gates remote terminal watches by capability, never wakes sleeping cloud targets for watch/unwatch/listWatches, and honors mayWakeCloud on wakes", async () => {
    const { REMOTE_CALLER_PARAM } = await import("../../../../desktop/src/shared/runtimeClientNames");
    const { createAgentMachineBridge, machineCallStartsComputer } = await import("./agentMachineBridge");
    expect(machineCallStartsComputer("ade/actions/call", {
      name: "run_ade_action",
      arguments: { domain: "terminal", action: "watch", args: { terminalId: "term-1" } },
    })).toBe(false);
    expect(machineCallStartsComputer("ade/actions/call", {
      name: "run_ade_action",
      arguments: { domain: "terminal", action: "watch", args: { command: "npm test" } },
    })).toBe(true);
    expect(machineCallStartsComputer("ade/actions/call", {
      name: "run_ade_action",
      arguments: { domain: "terminal", action: "unwatch", args: { watchId: "w-1" } },
    })).toBe(false);
    expect(machineCallStartsComputer("ade/actions/call", {
      name: "run_ade_action",
      arguments: { domain: "terminal", action: "listWatches", args: {} },
    })).toBe(false);

    const bridge = createAgentMachineBridge({ appVersion: "test" });
    // Target without `remoteTerminalWatch` capability refuses with an upgrade hint.
    await expect(bridge.call({
      machine: "Old brain",
      scope: { kind: "repo", originUrl: "git@github.com:example/repo.git" },
      method: "ade/actions/call",
      params: { name: "run_ade_action", arguments: { domain: "terminal", action: "watch", args: { terminalId: "term-1" } } },
      caller: { chatSessionId: "chat-1", wakeToken: "tok-1", grantId: "grant-1" },
      wake: false,
    })).rejects.toThrow(/Update DAEX on Old brain/);

    // Target with `remoteTerminalWatch` receives grantId + wakeToken in the remote caller claim.
    target.received.length = 0;
    await bridge.call({
      machine: "New brain",
      scope: { kind: "repo", originUrl: "git@github.com:example/repo.git" },
      method: "ade/actions/call",
      params: { name: "run_ade_action", arguments: { domain: "terminal", action: "watch", args: { terminalId: "term-1" } } },
      caller: { chatSessionId: "chat-1", wakeToken: "tok-1", grantId: "grant-1" },
      wake: false,
    });
    const sent = target.received.find((entry) => entry.method === "ade/actions/call" && entry.params.name === "run_ade_action");
    expect(sent?.params[REMOTE_CALLER_PARAM]).toEqual(expect.objectContaining({
      chatSessionId: "chat-1",
      wakeToken: "tok-1",
      grantId: "grant-1",
    }));

    // Cloud wake gating on remote terminal watch wakes: mayWakeCloud=false never wakes, mayWakeCloud=true wakes.
    delete target.cloud.wokeAt["machine-cloud"];
    target.cloud.upAfterMs["machine-cloud"] = 0;
    const wakeForUse = vi.fn(async (machine: { machineKey: string }) => {
      target.cloud.wokeAt[machine.machineKey] = Date.now();
      return true;
    });
    const cloudBridge = createAgentMachineBridge({ appVersion: "test", wakeForUse });
    target.received.length = 0;
    expect(await cloudBridge.deliverWake("machine-cloud", {
      wakeToken: "tok-1",
      terminalWatch: { version: 1, grantId: "g1", watchId: "w1", seq: 1, terminalId: "t1", finalReason: null, mayWakeCloud: false },
    })).toBe("failed");
    expect(wakeForUse).not.toHaveBeenCalled();

    expect(await cloudBridge.deliverWake("machine-cloud", {
      wakeToken: "tok-1",
      terminalWatch: { version: 1, grantId: "g1", watchId: "w1", seq: 2, terminalId: "t1", finalReason: "terminal_exited", mayWakeCloud: true },
    })).toBe("delivered");
    expect(wakeForUse).toHaveBeenCalledWith(expect.objectContaining({ machineKey: "machine-cloud" }));
  });

  it("gates unpushed git bundle forwarding by peer capability and reads live machine.health cleanly", async () => {
    const { createAgentMachineBridge } = await import("./agentMachineBridge");
    const bridge = createAgentMachineBridge({ appVersion: "test" });
    const bundleCall = (machine: string) => bridge.call({
      machine,
      scope: { kind: "repo", originUrl: "git@github.com:example/repo.git" },
      method: "ade/actions/call",
      params: {
        name: "run_ade_action",
        arguments: {
          domain: "pty",
          action: "create",
          args: {
            remoteWork: {
              head: "a".repeat(40),
              bundleBase64: Buffer.from("# v2 git bundle\n").toString("base64"),
            },
          },
        },
      },
      caller: { chatSessionId: "chat-1" },
      wake: false,
    });

    // Older peer lacking remoteWorkGitBundle fails closed with an upgrade message before forwarding.
    target.received.length = 0;
    await expect(bundleCall("Old brain")).rejects.toThrow(/Update DAEX on Old brain/);
    expect(target.received.some((entry) => entry.method === "ade/actions/call")).toBe(false);

    // Capable peer receives the bundle call normally.
    await bundleCall("New brain");
    expect(target.received.some((entry) => entry.method === "ade/actions/call")).toBe(true);

    // Live machine.health succeeds on capable peer and returns discriminated `unsupported` on older peer (never `unavailable`).
    const newHealth = await bridge.readMachineHealth("machine-new");
    expect(newHealth).toMatchObject({
      status: "available",
      health: { memory: { level: "ok" }, cpu: { busyPercent: 14 }, builds: [] },
    });
    const oldHealth = await bridge.readMachineHealth("machine-old");
    expect(oldHealth).toEqual({ status: "unsupported" });
    const unknownHealth = await bridge.readMachineHealth("nonexistent-key");
    expect(unknownHealth.status).toBe("unavailable");
  });

  it("enforces checkRemoteWorkTarget and authorizeDeviceWork fail-closed in ctoCrossMachineBridge", async () => {
    const { createCtoCrossMachineBridge } = await import("./ctoCrossMachineBridge");
    const projectRoot = fs.mkdtempSync(path.join(home, "cto-gate-repo-"));
    try {
      const { execFileSync } = await import("node:child_process");
      execFileSync("git", ["init", "-q", projectRoot]);
      execFileSync("git", ["-C", projectRoot, "remote", "add", "origin", "https://github.com/example/repo.git"]);

      const remoteTarget = { machineId: "machine-b", name: "Mac mini", isThisMachine: false };
      const iosCall = { domain: "ios_simulator", action: "launch", args: {}, callerChatSessionId: "scout-1" };

      // 1. Missing checkRemoteWorkTarget fails closed without ever reaching the peer RPC.
      target.received.length = 0;
      const noCheck = createCtoCrossMachineBridge({
        projectRoot,
        appVersion: "test",
        getAccess: () => ({ enabled: true }),
      });
      await expect(noCheck.runAction(remoteTarget, iosCall)).rejects.toThrow(/private DAEX Cloud computer/i);
      expect(target.received.some((entry) => entry.method === "ade/actions/call")).toBe(false);

      // 2. checkRemoteWorkTarget passes, but missing authorizeDeviceWork fails closed.
      const noAuth = createCtoCrossMachineBridge({
        projectRoot,
        appVersion: "test",
        getAccess: () => ({ enabled: true }),
        checkRemoteWorkTarget: async () => ({ verifiedOwn: true }),
      });
      await expect(noAuth.runAction(remoteTarget, iosCall)).rejects.toThrow(/device work is allowed to run/i);
      expect(target.received.some((entry) => entry.method === "ade/actions/call")).toBe(false);

      // 3. Rejected authorizeDeviceWork blocks the remote call.
      const denied = createCtoCrossMachineBridge({
        projectRoot,
        appVersion: "test",
        getAccess: () => ({ enabled: true }),
        checkRemoteWorkTarget: async () => ({ verifiedOwn: true }),
        authorizeDeviceWork: async () => { throw new Error("device_pick_no"); },
      });
      await expect(denied.runAction(remoteTarget, iosCall)).rejects.toThrow("device_pick_no");
      expect(target.received.some((entry) => entry.method === "ade/actions/call")).toBe(false);

      // 4. Both pass: authorizeDeviceWork receives verifiedOwn:true, isThisMachine:false, and call succeeds.
      const seenAuth: unknown[] = [];
      const allowed = createCtoCrossMachineBridge({
        projectRoot,
        appVersion: "test",
        getAccess: () => ({ enabled: true }),
        checkRemoteWorkTarget: async () => ({ verifiedOwn: true }),
        authorizeDeviceWork: async (info) => { seenAuth.push(info); },
      });
      await allowed.runAction(remoteTarget, iosCall);
      expect(seenAuth).toEqual([
        expect.objectContaining({
          machineKey: "machine-b",
          machineName: "Mac mini",
          isThisMachine: false,
          onMac: true,
          isCloud: false,
          verifiedOwn: true,
          domain: "ios_simulator",
          action: "launch",
          callerChatSessionId: "scout-1",
        }),
      ]);
      expect(target.received.some((entry) => entry.method === "ade/actions/call")).toBe(true);

      // 5. Local isThisMachine device call also enforces authorizeDeviceWork when callerChatSessionId is present.
      const localDenied = createCtoCrossMachineBridge({
        projectRoot,
        appVersion: "test",
        getAccess: () => ({ enabled: true }),
        authorizeDeviceWork: async (info) => {
          expect(info.isThisMachine).toBe(true);
          throw new Error("picked_other_machine");
        },
      });
      await expect(
        localDenied.runAction({ machineId: "self", name: "Here", isThisMachine: true }, iosCall),
      ).rejects.toThrow("picked_other_machine");
    } finally {
      fs.rmSync(projectRoot, { recursive: true, force: true });
    }
  });
});

it("shares one remote workspace across lane actors and reconciles parallel commands before returning", async () => {
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "workspace-bridge-"));
  const root = path.join(dir, "local");
  const projectRoot = path.join(dir, "project");
  fs.mkdirSync(projectRoot);
  fs.mkdirSync(root);
  fs.writeFileSync(path.join(root, "input"), "v1");
  fs.writeFileSync(path.join(root, ".env"), "local only");
  const host = createWorkspaceTarget({
    projectRoot, paths: { adeDir: path.join(projectRoot, ".ade") },
    logger: { debug() {}, info() {}, warn() {}, error() {} },
  }, { adeHome: path.join(dir, "target") });
  const requests: string[] = [];
  const bridge = {
    async call(input: import("./agentMachineBridge").MachineCallRequest) {
      const args = JSON.parse(JSON.stringify(input.params?.arguments));
      requests.push(args.request.type);
      const answer = await host.handleFileOp("device-a", args);
      return {
        machine: { machineKey: input.machine, name: "target" }, project: null,
        result: { structuredContent: JSON.parse(JSON.stringify(answer)) },
      };
    },
  };
  const prepare = (chatSessionId: string) => prepareSourceWorkspace({
    bridge, root, owner: "lane", adeHome: path.join(dir, "source"), setup: false,
    remoteWork: {}, valid: () => true, warn: () => {},
    call: { machine: "target", scope: { kind: "project", selector: "project" }, caller: { chatSessionId } },
  });
  try {
    const screen = host.deviceOnlyIdentity("device-a", sourceWorkspaceId("lane", root));
    expect(fs.readdirSync(screen.root)).toEqual([]);
    const [lead, child] = await Promise.all([prepare("lead"), prepare("child")]);
    expect(lead.binding.id).toBe(child.binding.id);
    const { findRemoteFolderCopyForLane } = await import("../../../../desktop/src/main/services/remoteWork/remoteWorkFolders");
    const device = host.deviceOnlyIdentity("device-a", lead.binding.id);
    expect(device.laneId).toBe(screen.laneId);
    const registered = findRemoteFolderCopyForLane(device.laneId, path.join(dir, "target"));
    expect(registered?.path).toBe(device.root);
    expect(host.resolveForCommand("device-a", child.binding).root).toBe(device.root);
    expect(requests.filter((r) => r === "open")).toHaveLength(1);
    expect(requests.filter((r) => r === "apply")).toHaveLength(1);
    expect(requests).not.toContain("setup");
    expect(() => host.resolveForCommand("other-device", lead.binding)).toThrow();
    await Promise.all([lead, child].map(async ({ binding }, index) => {
      const { root: cwd } = host.resolveForCommand("device-a", binding);
      expect(fs.existsSync(path.join(cwd, ".env"))).toBe(false);
      await promisify(execFile)(process.execPath, [
        "-e", "const fs = require('node:fs'); fs.writeFileSync(process.argv[1], fs.readFileSync('input'))",
        "generated-" + index,
      ], { cwd });
    }));
    lead.trackShell?.("terminal-one");
    await flushFinishedWorkspaceShell(bridge, "target", "child", "terminal-one");
    await flushFinishedWorkspaceShell(bridge, "target", "lead", "terminal-one");
    expect(requests.filter((type) => type === "readBatch")).toHaveLength(1);
    for (const name of ["generated-0", "generated-1"]) {
      expect(fs.readFileSync(path.join(root, name), "utf8")).toBe("v1");
    }
    disposeSourceWorkspaces(bridge);
    fs.unlinkSync(path.join(root, "generated-1"));
    const resumed = await prepare("lead");
    const { root: cwd } = host.resolveForCommand("device-a", resumed.binding);
    expect(fs.existsSync(path.join(cwd, "generated-1"))).toBe(false);

    // Neither a project file nor a grant naming another computer can
    // widen the session's policy. A matching grant is source-to-target only.
    const grants = path.join(dir, "source", "remote-work", "grants.json");
    const allow = (machineKey: string) => JSON.stringify([{ machineKey, laneId: "lane", privateFiles: [".env"] }]);
    fs.writeFileSync(grants, allow("not-target"));
    await prepare("lead");
    expect(fs.existsSync(path.join(cwd, ".env"))).toBe(false);
    fs.writeFileSync(grants, allow("target"));
    await prepare("child");
    expect(fs.readFileSync(path.join(cwd, ".env"), "utf8")).toBe("local only");
    disposeSourceWorkspaces(bridge);
    fs.writeFileSync(path.join(cwd, ".env"), "runner");
    await prepare("lead");
    expect(fs.readFileSync(path.join(root, ".env"), "utf8")).toBe("local only");
    expect(fs.readFileSync(path.join(cwd, ".env"), "utf8")).toBe("local only");
    fs.unlinkSync(grants);
    fs.writeFileSync(path.join(root, ".env"), "revoked");
    await prepare("child");
    expect(fs.readFileSync(path.join(cwd, ".env"), "utf8")).toBe("local only");

    // The target lost its entire copy. Its first successful open reply is
    // lost too, so the next open sees an existing, empty replacement.
    disposeSourceWorkspaces(bridge);
    fs.rmSync(cwd, { recursive: true });
    const open = { op: "workspace", binding: { kind: "folder", id: lead.binding.id }, request: { type: "open" } };
    await host.handleFileOp("device-a", open);
    await expect(host.handleFileOp("device-a", { ...open, binding: resumed.binding, request: { type: "scan" } }))
      .rejects.toMatchObject({ code: "workspace_not_open" });
    const replacement = await prepare("child");
    expect(replacement.binding.lineage).not.toBe(resumed.binding.lineage);
    for (const name of ["input", "generated-0"]) {
      expect(fs.readFileSync(path.join(root, name), "utf8")).toBe("v1");
      expect(fs.readFileSync(path.join(cwd, name), "utf8")).toBe("v1");
    }
  } finally {
    disposeSourceWorkspaces(bridge);
    host.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

it("keeps local deletions when the first Git workspace open reply is lost", async () => {
  const { execFileSync } = await import("node:child_process");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "workspace-git-retry-"));
  const projectRoot = path.join(dir, "project");
  const root = path.join(dir, "local");
  const createHost = () => createWorkspaceTarget({
    projectRoot, paths: { adeDir: path.join(projectRoot, ".ade") },
    logger: { debug() {}, info() {}, warn() {}, error() {} },
  }, { adeHome: path.join(dir, "target") });
  fs.mkdirSync(projectRoot);
  fs.mkdirSync(root);
  let host = createHost();
  const bridge = {
    async call(input: import("./agentMachineBridge").MachineCallRequest) {
      const args = JSON.parse(JSON.stringify(input.params?.arguments));
      const answer = await host.handleFileOp("device-a", args);
      return {
        machine: { machineKey: input.machine, name: "target" }, project: null,
        result: { structuredContent: JSON.parse(JSON.stringify(answer)) },
      };
    },
  };
  try {
    const git = (...args: string[]) => execFileSync("git", args, { cwd: projectRoot, encoding: "utf8", windowsHide: true }).trim();
    git("init", "-q");
    fs.writeFileSync(path.join(projectRoot, "removed.txt"), "from checkout");
    fs.writeFileSync(path.join(projectRoot, "edited.txt"), "original");
    git("add", ".");
    git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "seed");
    const head = git("rev-parse", "HEAD");
    const id = sourceWorkspaceId("lane", root);
    const open = { op: "workspace", binding: { id, kind: "git", head }, request: { type: "open" } };
    await expect(host.handleFileOp("device-a", open)).resolves.toMatchObject({ fresh: true, kind: "git" });
    host.close();
    host = createHost();
    fs.writeFileSync(path.join(root, "edited.txt"), "local");
    const prepared = await prepareSourceWorkspace({
      bridge, root, owner: "lane", adeHome: path.join(dir, "source"), setup: false,
      remoteWork: { head }, valid: () => true, warn: () => {},
      call: { machine: "target", scope: { kind: "project", selector: "project" }, caller: { chatSessionId: "lead" } },
    });
    const copy = host.resolveForCommand("device-a", prepared.binding);
    expect(fs.existsSync(path.join(root, "removed.txt"))).toBe(false);
    expect(fs.existsSync(path.join(copy.root, "removed.txt"))).toBe(false);
    expect(fs.readFileSync(path.join(copy.root, "edited.txt"), "utf8")).toBe("local");
    await expect(host.handleFileOp("device-a", open)).resolves.toMatchObject({ fresh: false });
  } finally {
    disposeSourceWorkspaces(bridge);
    host.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);

it("keeps an active shell tracked and flushes its output after a sibling prepare hits git busy", async () => {
  const { execFileSync } = await import("node:child_process");
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "workspace-sibling-busy-"));
  const projectRoot = path.join(dir, "project");
  const root = path.join(dir, "local");
  fs.mkdirSync(projectRoot);
  fs.mkdirSync(root);
  const host = createWorkspaceTarget({
    projectRoot, paths: { adeDir: path.join(projectRoot, ".ade") },
    logger: { debug() {}, info() {}, warn() {}, error() {} },
  }, { adeHome: path.join(dir, "target") });
  const bridge = {
    async call(input: import("./agentMachineBridge").MachineCallRequest) {
      const args = JSON.parse(JSON.stringify(input.params?.arguments));
      const answer = await host.handleFileOp("device-a", args);
      return {
        machine: { machineKey: input.machine, name: "target" }, project: null,
        result: { structuredContent: JSON.parse(JSON.stringify(answer)) },
      };
    },
  };
  try {
    const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", windowsHide: true }).trim();
    git(projectRoot, "init", "-q");
    fs.writeFileSync(path.join(projectRoot, "app.ts"), "export const v = 1;\n");
    git(projectRoot, "add", ".");
    git(projectRoot, "-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "-qm", "seed");
    const head = git(projectRoot, "rev-parse", "HEAD");
    git(root, "init", "-q");
    fs.writeFileSync(path.join(root, "app.ts"), "export const v = 1;\n");

    const lead = await prepareSourceWorkspace({
      bridge, root, owner: "lane", adeHome: path.join(dir, "source"), setup: false,
      remoteWork: { head }, valid: () => true, warn: () => {},
      call: { machine: "target", scope: { kind: "project", selector: "project" }, caller: { chatSessionId: "lead" } },
    });
    lead.trackShell!("term-1");
    const copy = host.resolveForCommand("device-a", lead.binding);

    const lockFile = path.join(root, ".git", "index.lock");
    fs.writeFileSync(lockFile, "locked");
    await expect(prepareSourceWorkspace({
      bridge, root, owner: "lane", adeHome: path.join(dir, "source"), setup: false,
      remoteWork: { head }, valid: () => true, warn: () => {},
      call: { machine: "target", scope: { kind: "project", selector: "project" }, caller: { chatSessionId: "subagent" } },
    })).rejects.toThrow(/Git operation finishes/);
    fs.unlinkSync(lockFile);

    fs.writeFileSync(path.join(copy.root, "generated.txt"), "from-active-shell");
    await flushFinishedWorkspaceShell(bridge, "target", "lead", "term-1");
    expect(fs.readFileSync(path.join(root, "generated.txt"), "utf8")).toBe("from-active-shell");
  } finally {
    disposeSourceWorkspaces(bridge);
    host.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}, 30_000);
