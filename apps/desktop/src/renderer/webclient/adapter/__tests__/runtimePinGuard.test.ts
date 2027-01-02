import { afterEach, describe, expect, it, vi } from "vitest";
import { ADE_CLOUD_MACHINE_ID } from "../../../../shared/adeCloudMachine";
import { machineScopePin } from "../../../../shared/machineScope";
import type { OpenProjectBinding } from "../../../../shared/types";
import type { BrowserAccountClient, BrowserAccountSnapshot } from "../../account/client";
import type { AdeSyncClient } from "../../sync";
import { createAttentionNamespace } from "../attention";
import { CommandCaller } from "../infra/commandCaller";
import { EventBus } from "../infra/eventBus";
import { TerminalRegistry } from "../infra/registries";
import type { AdapterEvents, AdapterInfra } from "../types";
import { assertWebRuntimePinRoutable, WebRuntimePinUnroutableError } from "../runtimePinGuard";
import { createGitNamespaces } from "../git";
import { createJiraNamespace } from "../jira";
import { createLanesNamespace } from "../lanes";
import { cancelLinearSignIn, createLinearSignInMembers, disconnectLinear, openLinearSignInPage, saveLinearKey } from "../linearSignIn";
import { createMacDesktopNamespace } from "../macDesktop";
import { createSessionsPtyNamespaces } from "../sessionsPty";
import { createComputerUseNamespace } from "../computerUse";
import { createMachineStatsNamespace } from "../machineStats";
import { createMiscNamespaces } from "../misc";
import { guardPreloadPassPinnedMembers } from "../preloadPassPins";
import { createWebProviderLoginsNamespace } from "../providerLogins";

const OWN_ENV = "env-1";
const OWN_PROJECT = "project-1";

function scopeFixture(envId: string | null = OWN_ENV, projectId: string | null = OWN_PROJECT) {
  const call = vi.fn(async (_action: string, ..._rest: unknown[]) => null);
  const requestFile = vi.fn(async (_action: string, ..._rest: unknown[]) => null);
  const infra = {
    client: { getStatus: () => ({ selectedEnvId: envId }), requestFile } as unknown as AdeSyncClient,
    state: { getProjectId: () => projectId },
    commands: { call } as unknown as CommandCaller,
  } as unknown as AdapterInfra;
  return { infra, call, requestFile };
}

/**
 * A fixture complete enough to construct the real `lanes` and `sessions`
 * namespaces. The transport is deliberately healthy — connected socket, every
 * action advertised — so a test that observes no command proves the runtime pin
 * refused the call, not that the host was unavailable.
 */
function namespaceFixture(envId: string | null = OWN_ENV, projectId: string | null = OWN_PROJECT) {
  const call = vi.fn(async (_action: string, ..._rest: unknown[]) => null);
  const infra = {
    client: {
      getStatus: () => ({ selectedEnvId: envId, state: "connected" }),
      subscribe: () => () => {},
      onBrainStatus: () => () => {},
      subscribeTerminal: () => () => {},
      subscribeChat: () => () => {},
      onChatEvent: () => () => {},
      onTablesChanged: () => () => {},
    } as unknown as AdeSyncClient,
    state: { getProjectId: () => projectId, getProject: () => null },
    commands: { call, hasAction: () => true, invalidateCache: () => {} } as unknown as CommandCaller,
    events: new EventBus<AdapterEvents>(),
    localState: {} as AdapterInfra["localState"],
    terminalRegistry: new TerminalRegistry(),
    addDispose: () => {},
  } as unknown as AdapterInfra;
  return { infra, call };
}

function remotePin(targetId: string, projectId: string): OpenProjectBinding {
  return {
    kind: "remote",
    key: `remote:${targetId}:${projectId}`,
    targetId,
    projectId,
    runtimeName: targetId,
    rootPath: "/repo",
    displayName: targetId,
  };
}

function localPin(): OpenProjectBinding {
  return { kind: "local", key: "local:/repo", rootPath: "/repo", displayName: "Repo" };
}

describe("assertWebRuntimePinRoutable", () => {
  it("passes an absent pin and a pin restating this adapter's own binding", () => {
    const { infra } = scopeFixture();
    expect(() => assertWebRuntimePinRoutable("git.commit", null, infra)).not.toThrow();
    expect(() => assertWebRuntimePinRoutable("git.commit", undefined, infra)).not.toThrow();
    expect(() => assertWebRuntimePinRoutable(
      "git.commit",
      remotePin(OWN_ENV, OWN_PROJECT),
      infra,
    )).not.toThrow();
  });

  it("refuses another machine's pin and names the binding", () => {
    const { infra } = scopeFixture();
    expect(() => assertWebRuntimePinRoutable(
      "git.commit",
      remotePin("env-2", "project-2"),
      infra,
    )).toThrow(/git\.commit.*remote:env-2:project-2/s);
  });

  it("refuses a same-machine pin naming a different project", () => {
    const { infra } = scopeFixture();
    expect(() => assertWebRuntimePinRoutable(
      "diff.getChanges",
      remotePin(OWN_ENV, "project-other"),
      infra,
    )).toThrow(/diff\.getChanges/);
  });

  it("explains a desktop-local pin instead of reporting an unknown binding", () => {
    const { infra } = scopeFixture();
    expect(() => assertWebRuntimePinRoutable("terminal.write", localPin(), infra))
      .toThrow("This chat runs on a machine DAEX Web can't reach directly.");
  });
});

describe("machineStats namespace pin guard", () => {
  it("forwards a pin naming this machine whatever its project, and sends nothing for a local or foreign pin", async () => {
    const { infra, call } = scopeFixture(OWN_ENV, null);
    const machineStats = createMachineStatsNamespace(infra);
    await machineStats.getMemoryPressure(remotePin(OWN_ENV, "machine-only"));
    await machineStats.stopProcessGroup({ groupKey: "user_app:chrome" }, remotePin(OWN_ENV, "project-other"));
    expect(call.mock.calls.map((entry) => [entry[0], entry[1]])).toEqual([
      ["machine_stats.getMemoryPressure", {}],
      ["machine_stats.stopProcessGroup", { groupKey: "user_app:chrome" }],
    ]);
    call.mockClear();
    await expect(machineStats.stopProcessGroup({ groupKey: "user_app:chrome" }, localPin()))
      .rejects.toThrow();
    await expect(machineStats.listMemoryHogs({ limit: 6 }, remotePin("env-2", "project-2")))
      .rejects.toThrow(/machineStats\.listMemoryHogs.*remote:env-2:project-2/s);
    expect(call).not.toHaveBeenCalled();
  });
});

describe("provider settings pin routing", () => {
  const machine = machineScopePin({ kind: "remote", targetId: OWN_ENV, name: "Studio" });
  const update = { patch: { claudeKeepChatHistory: true } };
  const claude = { provider: "claude" } as const;

  it("uses Cloud scope for Cloud hosts and refuses an unresolved environment without querying the directory", async () => {
    const { infra } = namespaceFixture();
    Object.assign(infra.client, { listEnvironments: async () => [{ envId: "cloud-env", hostDeviceId: "device-2" }] });
    const copilotGithubRequest = vi.fn(async () => ({ status: 200, body: { accounts: [] } }));
    const { ai } = createMiscNamespaces(infra, {
      copilotGithubRequest,
      getSnapshot: () => ({ machines: [
        { deviceId: "device-2", machineKey: "active", isCloud: true },
        { machineKey: "resting", cloud: { state: "sleeping", stateAt: 1 } },
      ] } as never),
    });
    for (const target of ["cloud-env", "cloud-saved:resting", ADE_CLOUD_MACHINE_ID]) {
      await ai.copilotAccountsList!({}, remotePin(target, OWN_PROJECT));
    }
    await expect(ai.copilotAccountsList!({}, remotePin("unknown", OWN_PROJECT))).rejects.toMatchObject({ code: "host_unavailable" });
    expect(copilotGithubRequest.mock.calls).toEqual(Array(3).fill([{ method: "GET", path: "/github/copilot/accounts?isCloud=1" }]));
  });

  it("sends a single Copilot switch edit without replacing the whole scope", async () => {
    const { infra } = namespaceFixture();
    const copilotGithubRequest = vi.fn(async () => ({ status: 200, body: { accounts: [] } }));
    const { ai } = createMiscNamespaces(infra, { copilotGithubRequest, getSnapshot: () => ({ machines: [] } as never) });
    const change = { targetKey: "laptop", enabled: false, knownMachineKeys: ["laptop", "studio"] };
    await ai.copilotAccountsSetWhere!({ githubUserId: 7, ...change });
    expect(copilotGithubRequest).toHaveBeenCalledWith({ method: "PUT", path: "/github/copilot/accounts/7/where", body: change });
  });

  it("scopes Copilot fallback reads to the pinned directory key even when its runtime is unavailable", async () => {
    const { infra } = namespaceFixture();
    Object.assign(infra.client, { listEnvironments: async () => [{ envId: OWN_ENV, hostDeviceId: "device-1" }] });
    const copilotGithubRequest = vi.fn(async () => ({ status: 200, body: { accounts: [] } }));
    const { ai } = createMiscNamespaces(infra, {
      copilotGithubRequest,
      getSnapshot: () => ({ machines: [{ deviceId: "device-1", machineKey: "work/one+two" }] } as never),
    });
    await ai.copilotAccountsList!({}, machine);
    await ai.copilotAccountsList!({}, remotePin("cloud-saved:resting/three", OWN_PROJECT));
    await ai.copilotAccountsList!({}, null);
    expect(copilotGithubRequest.mock.calls).toEqual([
      [{ method: "GET", path: "/github/copilot/accounts?machineKey=work%2Fone%2Btwo" }],
      [{ method: "GET", path: "/github/copilot/accounts?machineKey=resting%2Fthree" }],
      [{ method: "GET", path: "/github/copilot/accounts?isCloud=1" }],
    ]);
  });

  it.each([OWN_PROJECT, null])("reads and updates the selected computer with project %s bound", async (projectId) => {
    const { infra, call } = namespaceFixture(OWN_ENV, projectId);
    const { ai } = createMiscNamespaces(infra);
    await createWebProviderLoginsNamespace(infra).status({}, machine);
    await ai.getStatus!({ force: true }, machine);
    await ai.getProviderMachineSettings!(machine);
    await ai.setProviderMachineSettings!(update, machine);
    await ai.listClaudeApiKeys!(machine);
    await ai.verifyProviderSignIn!(claude, machine);
    await ai.pinnedToolStatus!(claude, machine);
    await ai.pinnedToolDownload!(claude, machine);
    await expect(ai.getProviderContextInventory!(claude, machine)).rejects.toMatchObject({ code: "unsupported_action" });
    expect(call.mock.calls.map(([action, args]) => [action, args])).toEqual([
      ["providerLogins.status", {}],
      ["ai.getMachineStatus", { force: true }],
      ["ai.getProviderMachineSettings", {}],
      ["ai.setProviderMachineSettings", update],
      ["ai.listClaudeApiKeys", {}],
      ["ai.verifyProviderSignIn", claude],
      ["ai.pinnedToolStatus", claude],
      ["ai.pinnedToolDownload", claude],
    ]);
  });

  it("writes and subscribes through an awake Cloud VM's machine pin", async () => {
    const targetId = "awake-cloud-vm";
    const pin = machineScopePin({ kind: "remote", targetId, name: "DAEX Cloud" });
    const { infra, call } = namespaceFixture(targetId, "cloud-project");
    const off = vi.fn();
    const changed = vi.fn();
    const onProviderLoginsChanged = vi.fn(() => off);
    Object.assign(infra.client, { subscribe: () => vi.fn(), onProviderLoginsChanged });
    const surface = { providerLogins: createWebProviderLoginsNamespace(infra) };
    guardPreloadPassPinnedMembers(surface, infra);
    const unsubscribe = surface.providerLogins.onChanged(changed, pin);
    expect(onProviderLoginsChanged).toHaveBeenCalledWith(changed);
    const args = { provider: "codex" as const, on: true };
    await surface.providerLogins.setOnComputer(args, pin);
    expect(call).toHaveBeenCalledWith("providerLogins.setOnComputer", args, { idempotent: false });
    unsubscribe();
    expect(off).toHaveBeenCalledOnce();
    expect(() => surface.providerLogins.onChanged(changed, machine)).toThrow(WebRuntimePinUnroutableError);
    await expect(surface.providerLogins.setOnComputer(args, machine)).rejects.toThrow(WebRuntimePinUnroutableError);
    expect(call).toHaveBeenCalledOnce();
  });

  it("saves an Antigravity key on a legacy host without listing it", async () => {
    const { infra } = namespaceFixture();
    const sendCommand = vi.fn(async (action: string) => {
      if (action === "ai.listProviderApiKeys") throw new Error("Choose Anthropic or OpenAI.");
      return { saved: true };
    });
    const client = {
      getCommandDescriptors: () => ["ai.addProviderApiKey", "ai.listProviderApiKeys"].map(action => ({ action, scope: "runtime" })),
      sendCommand,
    } as unknown as AdeSyncClient;
    const { apiCredentials } = createMiscNamespaces({ ...infra, commands: new CommandCaller(client, infra.state) });
    const provider = "antigravity-gemini";
    await expect(apiCredentials.store({ provider, label: "Key", credentialId: "default", key: "example" }, machine)).resolves.toBeNull();
    expect(sendCommand.mock.calls.map(([action]) => action)).toEqual(["ai.addProviderApiKey"]);
    await expect(apiCredentials.list({ provider }, machine)).rejects.toMatchObject({ code: "unsupported_action" });
  });

  it("routes key changes to the selected machine only and distinguishes missing actions from empty replies", async () => {
    const { infra, call } = namespaceFixture();
    const { apiCredentials, ai } = createMiscNamespaces(infra);
    const foreign = remotePin("other", OWN_PROJECT);
    const args = { provider: "antigravity-gemini", credentialId: "default" };
    const change = { provider: "anthropic" as const, where: { mode: "only" as const, machines: ["__ade_cloud__"] } };
    await expect(apiCredentials.testConnection({ provider: "anthropic" }, foreign)).rejects.toThrow(WebRuntimePinUnroutableError);
    await expect(apiCredentials.listAccount(foreign)).rejects.toThrow(WebRuntimePinUnroutableError);
    await expect(apiCredentials.saveAccount({ ...change, key: "test-key" }, foreign)).rejects.toThrow(WebRuntimePinUnroutableError);
    await expect(apiCredentials.setWhere(change, foreign)).rejects.toThrow(WebRuntimePinUnroutableError);
    await expect(apiCredentials.remove(args, foreign)).rejects.toThrow(WebRuntimePinUnroutableError);
    await expect(apiCredentials.store({ ...args, label: "Key", key: "test" }, foreign)).rejects.toThrow(WebRuntimePinUnroutableError);
    expect(call).not.toHaveBeenCalled();
    await apiCredentials.remove({ ...args, accountOnly: true }, machine);
    expect(call).toHaveBeenCalledWith("ai.removeProviderApiKey", { ...args, accountOnly: true }, expect.anything());
    await expect(ai.antigravitySignInStatus!(machine)).rejects.toMatchObject({ code: "host_unavailable" });
    const sendCommand = vi.fn(async (action: string) => {
      if (action === "ai.listProviderApiKeys") return [{ ...args, source: "store" }];
      throw new Error("Unexpected write");
    });
    const client = { getCommandDescriptors: () => [{ action: "ai.listProviderApiKeys", scope: "runtime" }], sendCommand } as unknown as AdeSyncClient;
    const older = createMiscNamespaces({ ...infra, commands: new CommandCaller(client, infra.state) });
    await expect(older.ai.antigravitySignInStatus!(machine)).rejects.toMatchObject({ code: "unsupported_action" });
    await expect(older.apiCredentials.testConnection({ provider: "openai" }, machine)).rejects.toMatchObject({ code: "unsupported_action" });
    await expect(older.apiCredentials.saveAccount({ ...change, key: "test-key" }, machine)).rejects.toMatchObject({ code: "unsupported_action" });
    await expect(older.apiCredentials.setWhere(change, machine)).rejects.toMatchObject({ code: "unsupported_action" });
    await expect(older.apiCredentials.remove(args, machine)).rejects.toMatchObject({ code: "unsupported_action" });
    await expect(older.apiCredentials.store({ ...args, provider: "openai", label: "Key", key: "test" }, machine)).rejects.toMatchObject({ code: "unsupported_action" });
    expect(sendCommand.mock.calls.map(([action]) => action)).toEqual(["ai.listProviderApiKeys"]);
  });

  it("rejects unreachable computers and mismatched project reads before dispatch", async () => {
    const { infra, call } = namespaceFixture();
    const { ai, providerInstances } = createMiscNamespaces(infra);
    for (const pin of [machineScopePin({ kind: "this", name: "Local" }), machineScopePin({ kind: "remote", targetId: "env-2", name: "Other" })]) {
      await expect(providerInstances.list!(claude, pin)).rejects.toThrow(WebRuntimePinUnroutableError);
      await expect(ai.getStatus!({}, pin)).rejects.toThrow(WebRuntimePinUnroutableError);
      await expect(ai.getProviderMachineSettings!(pin)).rejects.toThrow(WebRuntimePinUnroutableError);
      await expect(ai.setProviderMachineSettings!(update, pin)).rejects.toThrow(WebRuntimePinUnroutableError);
      await expect(ai.getProviderContextInventory!(claude, pin)).rejects.toThrow(WebRuntimePinUnroutableError);
    }
    const other = remotePin(OWN_ENV, "other");
    await expect(ai.getStatus!({}, other)).rejects.toThrow(WebRuntimePinUnroutableError);
    await expect(ai.getProviderContextInventory!(claude, other)).rejects.toThrow(WebRuntimePinUnroutableError);
    expect(call).not.toHaveBeenCalled();

    const project = remotePin(OWN_ENV, OWN_PROJECT);
    await ai.getStatus!({}, project);
    await expect(ai.getProviderContextInventory!(claude, project)).rejects.toMatchObject({ code: "host_unavailable" });
    expect(call.mock.calls.map(([action]) => action)).toEqual(["ai.getStatus", "ai.getProviderContextInventory"]);
  });
});

describe("git namespace pin guard", () => {
  it("sends no command for a foreign pin on a generated mutation", async () => {
    const { infra, call } = scopeFixture();
    const { git } = createGitNamespaces(infra);
    await expect(git.stageFile!(
      { laneId: "lane-1", path: "a.ts" },
      remotePin("env-2", "project-2"),
    )).rejects.toThrow(/git\.stageFile/);
    expect(call).not.toHaveBeenCalled();
  });

  it("sends no command for a local pin on a diff read", async () => {
    const { infra, call } = scopeFixture();
    const { diff } = createGitNamespaces(infra);
    await expect(diff.getChanges!({ laneId: "lane-1" }, localPin()))
      .rejects.toThrow("This chat runs on a machine DAEX Web can't reach directly.");
    expect(call).not.toHaveBeenCalled();
  });

  it("forwards a pin that restates this adapter's own binding", async () => {
    const { infra, call } = scopeFixture();
    const { git, diff } = createGitNamespaces(infra);
    await git.commit!({ laneId: "lane-1", message: "x" }, remotePin(OWN_ENV, OWN_PROJECT));
    await diff.getFile!(
      { laneId: "lane-1", path: "a.ts", mode: "unstaged" },
      remotePin(OWN_ENV, OWN_PROJECT),
    );
    expect(call.mock.calls.map((entry) => entry[0])).toEqual(["git.commit", "git.getFile"]);
  });

  it("uses { staged: [], unstaged: [] } as diff.getChanges fallback so LaneGitActionsPane never crashes", async () => {
    const call = vi.fn(async (_action: string, _args: unknown, opts?: { fallback?: unknown }) => opts?.fallback);
    const infra = {
      client: { getStatus: () => ({ selectedEnvId: OWN_ENV }) } as unknown as AdeSyncClient,
      state: { getProjectId: () => OWN_PROJECT },
      commands: { call } as unknown as CommandCaller,
    } as unknown as AdapterInfra;
    const { diff } = createGitNamespaces(infra);
    const changes = await diff.getChanges!({ laneId: "lane-1" }, remotePin(OWN_ENV, OWN_PROJECT));
    expect(changes).toEqual({ staged: [], unstaged: [] });
  });
});

describe("jira namespace pin guard", () => {
  it("handles machine-scope pins and returns disconnected fallback for stale remote pins without throwing synchronously", async () => {
    const { infra, call } = scopeFixture(OWN_ENV, OWN_PROJECT);
    const jira = createJiraNamespace(infra);

    // Same-machine pin on machine scope (or another project) forwards with requireProject: false.
    await jira.getConnectionStatus!(remotePin(OWN_ENV, "ade-machine-scope"));
    expect(call).toHaveBeenCalledTimes(1);
    call.mockClear();

    // Stale remote machine pin degrades cleanly without hitting the wrong machine or throwing synchronously.
    const staleResult = await jira.getConnectionStatus!(remotePin("env-stale", "project-2"));
    expect(staleResult).toEqual({
      connected: false,
      siteUrl: null,
      email: null,
      account: null,
      error: null,
      checkedAt: null,
    });
    expect(call).not.toHaveBeenCalled();

    // Mutations still reject asynchronously rather than throwing synchronously.
    await expect(jira.disconnect!(remotePin("env-stale", "project-2"))).rejects.toThrow(/jira\.disconnect/);
    expect(call).not.toHaveBeenCalled();
  });
});

describe("sessions namespace pin guard", () => {
  it("sends no work.deleteSession for a foreign pin", async () => {
    const { infra, call } = namespaceFixture();
    const { sessions } = createSessionsPtyNamespaces(infra);
    await expect(sessions.delete!({ sessionId: "session-1" }, remotePin("env-2", "project-2")))
      .rejects.toThrow(/sessions\.delete.*remote:env-2:project-2/s);
    expect(call).not.toHaveBeenCalled();
  });

  it("sends no work.updateSessionMeta for a same-machine pin on another project", async () => {
    const { infra, call } = namespaceFixture();
    const { sessions } = createSessionsPtyNamespaces(infra);
    await expect(sessions.updateMeta!(
      { sessionId: "session-1", title: "Renamed" },
      remotePin(OWN_ENV, "project-other"),
    )).rejects.toThrow(/sessions\.updateMeta/);
    expect(call).not.toHaveBeenCalled();
  });

  it("sends no lifecycle command for a foreign pin on settle", async () => {
    const { infra, call } = namespaceFixture();
    const { sessions } = createSessionsPtyNamespaces(infra);
    await expect(sessions.settle!("session-1", undefined, remotePin("env-2", "project-2")))
      .rejects.toThrow(/sessions\.settle/);
    expect(call).not.toHaveBeenCalled();
  });

  it("sends no lifecycle command for a desktop-local pin on snoozeSession", async () => {
    const { infra, call } = namespaceFixture();
    const { sessions } = createSessionsPtyNamespaces(infra);
    await expect(sessions.snoozeSession!("session-1", new Date().toISOString(), localPin()))
      .rejects.toThrow("This chat runs on a machine DAEX Web can't reach directly.");
    expect(call).not.toHaveBeenCalled();
  });

  it("forwards session mutations pinned to this adapter's own binding", async () => {
    const { infra, call } = namespaceFixture();
    const { sessions } = createSessionsPtyNamespaces(infra);
    const ownPin = remotePin(OWN_ENV, OWN_PROJECT);
    await sessions.delete!({ sessionId: "session-1" }, ownPin);
    await sessions.updateMeta!({ sessionId: "session-1", title: "Renamed" }, ownPin);
    await sessions.unsettle!("session-1", ownPin);
    expect(call.mock.calls.map((entry) => entry[0])).toEqual([
      "work.deleteSession",
      "work.updateSessionMeta",
      "session.unsettleSession",
    ]);
  });
});

describe("lanes namespace pin guard", () => {
  it("sends no lane mutation for a foreign pin", async () => {
    const { infra, call } = namespaceFixture();
    const lanes = createLanesNamespace(infra);
    const foreignPin = remotePin("env-2", "project-2");
    await expect(lanes.delete!({ laneId: "lane-1" }, foreignPin))
      .rejects.toThrow(/lanes\.delete.*remote:env-2:project-2/s);
    await expect(lanes.importBranch!(
      { branchRef: "origin/feature/import-me", name: "import-me" },
      foreignPin,
    )).rejects.toThrow(/lanes\.importBranch.*remote:env-2:project-2/s);
    expect(call).not.toHaveBeenCalled();
  });

  it("sends no lanes.create for a desktop-local pin", async () => {
    const { infra, call } = namespaceFixture();
    const lanes = createLanesNamespace(infra);
    await expect(lanes.create!({ name: "lane" }, localPin()))
      .rejects.toThrow("This chat runs on a machine DAEX Web can't reach directly.");
    expect(call).not.toHaveBeenCalled();
  });

  it("sends no lanes.archive or lanes.rename for a same-machine pin on another project", async () => {
    const { infra, call } = namespaceFixture();
    const lanes = createLanesNamespace(infra);
    const foreignProjectPin = remotePin(OWN_ENV, "project-other");
    await expect(lanes.archive!({ laneId: "lane-1" }, foreignProjectPin))
      .rejects.toThrow(/lanes\.archive/);
    await expect(lanes.rename!({ laneId: "lane-1", name: "next" }, foreignProjectPin))
      .rejects.toThrow(/lanes\.rename/);
    expect(call).not.toHaveBeenCalled();
  });

  it("emits no lane lifecycle event when a pinned delete is refused", async () => {
    const { infra } = namespaceFixture();
    const lanes = createLanesNamespace(infra);
    const seen: unknown[] = [];
    infra.events.on("lanesLifecycle", (event) => seen.push(event));
    await expect(lanes.delete!({ laneId: "lane-1" }, remotePin("env-2", "project-2")))
      .rejects.toThrow(/lanes\.delete/);
    expect(seen).toEqual([]);
  });

  it("forwards lane mutations pinned to this adapter's own binding", async () => {
    const { infra, call } = namespaceFixture();
    const lanes = createLanesNamespace(infra);
    const ownPin = remotePin(OWN_ENV, OWN_PROJECT);
    await lanes.delete!({ laneId: "lane-1" }, ownPin);
    await lanes.getDeleteRisk!({ laneId: "lane-1" }, ownPin);
    expect(call.mock.calls.map((entry) => entry[0])).toEqual([
      "lanes.delete",
      "lanes.getDeleteRisk",
    ]);
  });

  it("binds checkedLeadLaneId deletes to an explicit owning pin and rejects malformed payloads", async () => {
    const { infra, call } = namespaceFixture();
    const lanes = createLanesNamespace(infra);
    const seen: unknown[] = [];
    infra.events.on("lanesLifecycle", (event) => seen.push(event));
    const ownPin = remotePin(OWN_ENV, OWN_PROJECT);
    const valid = {
      checkedLeadLaneId: "lane-lead",
      expectedBranchRef: "feat/lead",
      expectedSessionIds: ["s-1", "s-2"],
      keepChats: true,
    };

    await expect(lanes.delete!(valid, undefined as never)).rejects.toThrow(/explicit runtime binding/);
    await expect(lanes.delete!(valid, localPin())).rejects.toThrow(/can't reach directly/);
    await expect(lanes.delete!(valid, remotePin("env-2", OWN_PROJECT))).rejects.toThrow(/lanes\.delete/);
    await expect(lanes.delete!(valid, remotePin(OWN_ENV, "project-other"))).rejects.toThrow(/lanes\.delete/);
    await expect(lanes.delete!({ ...valid, laneId: "lane-lead" } as never, ownPin)).rejects.toThrow(/one laneId/);
    await expect(lanes.delete!({ checkedLeadLaneId: "lane-lead", expectedBranchRef: "feat/lead" } as never, ownPin))
      .rejects.toThrow(/confirmed session list/);
    expect(call).not.toHaveBeenCalled();
    expect(seen).toEqual([]);

    await lanes.delete!(valid, ownPin);
    expect(call).toHaveBeenCalledWith("lanes.delete", valid, { idempotent: false });
    expect(seen).toEqual([expect.objectContaining({ type: "lane-deleted", laneId: "lane-lead" })]);
  });
});

describe("computerUse namespace pin guard", () => {
  it("sends no artifact list and no file read for a foreign pin", async () => {
    const { infra, call, requestFile } = scopeFixture();
    const computerUse = createComputerUseNamespace(infra);
    const foreignPin = remotePin("env-2", "project-2");
    await expect(computerUse.listArtifacts!({ artifactId: "art-1" }, foreignPin))
      .rejects.toThrow(/computerUse\.listArtifacts/);
    await expect(computerUse.readArtifactPreview!({ uri: "x.png" }, foreignPin))
      .rejects.toThrow(/computerUse\.readArtifactPreview/);
    expect(call).not.toHaveBeenCalled();
    expect(requestFile).not.toHaveBeenCalled();
  });
});

describe("macDesktop namespace pin guard", () => {
  it("sends no screen, window or recording command for a foreign pin", async () => {
    const { infra, call } = scopeFixture();
    const macDesktop = createMacDesktopNamespace(infra);
    const foreignPin = remotePin("env-2", "project-2");

    // These read or change another machine's screen: a pin naming a different
    // machine must fail before anything reaches this adapter's host. These
    // members throw before they return a promise, like the service's own
    // synchronous guards.
    expect(() => macDesktop.screenshot({ laneId: "lane-1", caption: "the fix" }, foreignPin))
      .toThrow(/macDesktop\.screenshot.*remote:env-2:project-2/s);
    expect(() => macDesktop.closeWindow({ laneId: "lane-1", windowId: 1 }, foreignPin))
      .toThrow(/macDesktop\.closeWindow/);
    expect(() => macDesktop.startRecording({ laneId: "lane-1", caption: "the fix" }, foreignPin))
      .toThrow(/macDesktop\.startRecording/);
    expect(call).not.toHaveBeenCalled();

    // A pin restating this adapter's own binding still reaches the host.
    await macDesktop.screenshot({ laneId: "lane-1", caption: "the fix" }, remotePin(OWN_ENV, OWN_PROJECT));
    expect(call.mock.calls.map((entry) => entry[0])).toEqual(["macDesktop.screenshot"]);
  });
});

describe("attention namespace on DAEX Cloud stand-in client", () => {
  it("opens owned Activity items in a new /open tab without pairing or switching project", async () => {
    const pairWithAccountMachine = vi.fn();
    const switchProject = vi.fn();
    const infra = {
      client: {
        getStatus: () => ({ envId: "ade-cloud:proj-1", selectedEnvId: "ade-cloud:proj-1", state: "connected", hostDeviceId: "ade-cloud" }),
        pairWithAccountMachine,
        switchProject,
      } as unknown as AdeSyncClient,
      state: { getProjectId: () => null, getProject: () => null },
      commands: { call: vi.fn(), hasAction: () => false } as unknown as CommandCaller,
      events: new EventBus<AdapterEvents>(),
      addDispose: () => {},
    } as unknown as AdapterInfra;
    const snapshot: BrowserAccountSnapshot = {
      state: "signed_in",
      userId: "user-1",
      email: "dev@example.com",
      name: "Dev",
      imageUrl: null,
      expiresAt: null,
      machines: [{ machineKey: "mk-owner", deviceId: "dev-owner", name: "Mac Studio", online: true, hostId: "host-owner", projects: [] } as never],
      relayBaseUrls: [],
      message: null,
    };
    const accountClient = {
      getSnapshot: () => snapshot,
      cloudApiTransport: () => null,
      readAccountProjects: vi.fn(async () => ({ state: "ready", projects: [] })),
    } as unknown as BrowserAccountClient;
    const openedTab = { opener: {} as unknown, location: { href: "" }, close: vi.fn() };
    const openSpy = vi.fn((_url?: string, _target?: string, _features?: string) => openedTab as unknown as Window);
    vi.stubGlobal("window", { location: { origin: "https://app.ade-app.dev" }, open: openSpy });
    try {
      const attention = createAttentionNamespace(infra, accountClient);
      await attention.openItem({
        id: "att-1",
        machine: { machineId: "dev-owner", deviceId: "dev-owner", accountMachineKey: "mk-owner", name: "Mac Studio" },
        project: { projectId: "proj-owner", rootPath: "/repo", name: "Repo" },
        destination: { kind: "session", laneId: "lane-1", sessionId: "chat-1" },
      } as never);
      expect(openSpy).toHaveBeenCalledOnce();
      expect(openedTab.opener).toBeNull();
      expect(openedTab.location.href).toContain("https://app.ade-app.dev/open?");
      expect(pairWithAccountMachine).not.toHaveBeenCalled();
      expect(switchProject).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("Linear sign-in", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("gives the computer only the Linear approval that this browser asked for", async () => {
    const linearPage = {
      closed: false,
      close: vi.fn(),
      opener: {},
      document: { title: "", body: null },
      location: { replace: vi.fn() },
      focus: vi.fn(),
    };
    const open = vi.fn(() => linearPage);
    vi.stubGlobal("window", { open });
    vi.stubGlobal("location", { origin: "https://app.ade-app.dev" });

    let hostIsNew = false;
    let attempt = "";
    const sent: unknown[] = [];
    const commands = {
      knowsActions: () => true,
      getDescriptor: () => ({ policy: { viewerAllowed: hostIsNew } }),
      call: async (action: string, args: unknown) => {
        sent.push([action, args]);
        return action === "cto.startLinearWebOAuth"
          ? { sessionId: `session-${attempt}`, authorizeUrl: `https://linear.app/oauth/authorize?state=web-ade.${attempt}`, expiresAt: "" }
          : { connected: true, message: null };
      },
    } as unknown as AdapterInfra["commands"];
    const cto = createLinearSignInMembers({ commands });
    if (!cto.startLinearOAuth) throw new Error("DAEX Web's own address has no Linear sign-in.");
    const { startLinearOAuth, getLinearOAuthSession } = cto;
    const pin = {
      kind: "remote", key: "remote:env-1:project-1", targetId: OWN_ENV, runtimeName: "Mac Studio",
      projectId: OWN_PROJECT, rootPath: "/repo", displayName: "repo",
    } as const;

    // A computer on an older version says what to do, and no empty tab opens.
    await expect(startLinearOAuth(pin)).rejects.toThrow("Update DAEX on Mac Studio");
    expect(open).not.toHaveBeenCalled();
    hostIsNew = true;

    const start = async (name: string) => {
      attempt = name;
      const started = await startLinearOAuth(pin);
      expect(sent.at(-1)).toEqual(["cto.startLinearWebOAuth", { returnOrigin: "https://app.ade-app.dev" }]);
      expect(openLinearSignInPage(started.authUrl)).toBe(true);
      expect(linearPage.location.replace).toHaveBeenLastCalledWith(started.authUrl);
      expect(linearPage.opener).toBeNull();
      return { sessionId: started.sessionId };
    };
    // `linear-return.html`, in another tab of this browser.
    const returned = new BroadcastChannel("daex-linear-sign-in");
    const taken: string[] = [];
    returned.onmessage = (event: MessageEvent<{ state: string }>) => taken.push(event.data.state);
    const answer = (name: string) =>
      returned.postMessage({ type: "answer", state: `web-ade.${name}`, code: `code-${name}`, error: null });

    const cancelled = await start("cancelled");
    await expect(cancelLinearSignIn(cancelled)).resolves.toMatchObject({ status: "expired" });
    const wanted = await start("wanted");
    sent.length = 0;
    for (const name of ["another-person", "cancelled", "wanted", "wanted"]) answer(name);

    await vi.waitFor(async () => expect(await getLinearOAuthSession(wanted)).toMatchObject({ status: "completed" }));
    await expect(getLinearOAuthSession(cancelled)).resolves.toMatchObject({ status: "expired" });
    await vi.waitFor(() => expect(taken).toEqual(["web-ade.wanted", "web-ade.wanted"]));
    expect(sent).toEqual([
      ["cto.completeLinearMobileOAuth", { sessionId: "session-wanted", code: "code-wanted", state: "web-ade.wanted" }],
    ]);

    // A disconnect ends the sign-in that still waits: a late approval connects nothing.
    const late = await start("late");
    await expect(disconnectLinear(commands, pin)).resolves.toMatchObject({ connected: true });
    sent.length = 0;
    answer("late");
    await vi.waitFor(() => expect(taken).toContain("web-ade.late"));
    await expect(getLinearOAuthSession(late)).resolves.toMatchObject({ status: "expired", error: expect.stringContaining("disconnected") });
    expect(sent).toEqual([]);
    returned.close();
  });

  it("changes a connection or a Jira issue only where the computer's own policy lets a browser, and never shows an old status after it", async () => {
    let policy: object = { viewerAllowed: false };
    let machine = OWN_ENV;
    const sendCommand = vi.fn(async (_action: string, _args: unknown): Promise<unknown> => ({ connected: true }));
    const client = {
      getStatus: () => ({ selectedEnvId: machine }),
      getCommandDescriptors: () => [
        "cto.setLinearToken", "cto.clearLinearToken", "jira.connect", "jira.disconnect",
        "jira.addComment", "jira.updateIssue", "jira.transitionIssue", "jira.createIssue",
        "cto.getLinearConnectionStatus", "jira.getConnectionStatus",
      ].map((action) => ({ action, scope: "project", policy: action.includes(".get") ? { viewerAllowed: true } : policy })),
      sendCommand,
    } as unknown as AdeSyncClient;
    const state = { getProjectId: () => OWN_PROJECT } as unknown as AdapterInfra["state"];
    const commands = new CommandCaller(client, state);
    const jira = createJiraNamespace({ client, state, commands } as unknown as AdapterInfra);
    const pin = { ...remotePin(OWN_ENV, OWN_PROJECT), runtimeName: "Mac Studio" } as OpenProjectBinding;
    const key = { siteUrl: "https://a.atlassian.net", email: "a@example.test", apiToken: "secret-key" };
    const changes = [
      (to: OpenProjectBinding) => saveLinearKey(commands, { token: "secret-key" }, to),
      (to: OpenProjectBinding) => disconnectLinear(commands, to),
      (to: OpenProjectBinding) => jira.connect!(key, to),
      (to: OpenProjectBinding) => jira.disconnect!(to),
      (to: OpenProjectBinding) => jira.addComment!({ key: "A-1", body: "Hello" }, to),
      (to: OpenProjectBinding) => jira.updateIssue!({ key: "A-1", title: "New" }, to),
      (to: OpenProjectBinding) => jira.transitionIssue!({ key: "A-1", transitionId: "1" }, to),
      (to: OpenProjectBinding) => jira.createIssue!({ projectKey: "A", issueTypeId: "1", title: "New" }, to),
    ];

    // An older computer lists the command for itself only. Nothing goes there, the key least of all.
    for (const change of changes) await expect(change(pin)).rejects.toThrow("Update DAEX on Mac Studio");
    expect(sendCommand).not.toHaveBeenCalled();
    policy = { viewerAllowed: false, controllerAllowed: true, queueable: false };
    for (const change of changes) await expect(change(pin)).resolves.toEqual({ connected: true });
    // With no computer online the account answers for the project, and it only reads.
    sendCommand.mockClear();
    machine = ADE_CLOUD_MACHINE_ID;
    for (const change of changes) await expect(change(remotePin(machine, OWN_PROJECT))).rejects.toThrow("needs a computer with this project online");
    expect(sendCommand).not.toHaveBeenCalled();
    machine = OWN_ENV;

    const read = () => commands.call("jira.getConnectionStatus", {}, { fallback: { connected: false } });
    await expect(read()).resolves.toEqual({ connected: true });
    const lost = Object.assign(new Error("Connection lost"), { code: "connection_lost_outcome_unknown" });
    sendCommand.mockRejectedValueOnce(lost).mockRejectedValueOnce(lost);
    // The answer to the disconnect is lost, and the computer is still away for the read after it.
    await expect(jira.disconnect!(pin)).rejects.toThrow("Connection lost");
    await expect(read()).rejects.toThrow("Connection lost");
  });
});
