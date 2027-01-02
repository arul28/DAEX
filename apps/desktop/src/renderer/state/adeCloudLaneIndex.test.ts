/* @vitest-environment jsdom */

import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { CloudMachine } from "../../shared/adeCloud";
import { ADE_CLOUD_MACHINE_ID } from "../../shared/adeCloudMachine";
import type { ComputerRead, SignInComputer } from "../components/settings/providers/computers/computerSignInsModel";

const LANES_KEY = "ade.cloudLaneComputers.v1";
const COMPUTERS_KEY = "ade.cloudComputerIds.v1";
const originalAde = globalThis.window.ade;

let signedInAs: string | null = "user-a";

function laneMachine(instanceId: string, laneName: string): CloudMachine {
  return {
    instanceId,
    machineKey: `mk-${instanceId}`,
    state: "asleep",
    lane: { laneId: `lane-${instanceId}`, laneName, projectOrigin: "github.com/acme/app" },
  } as unknown as CloudMachine;
}

/** A fresh window (a reload): the modules load again and read this computer's storage. */
async function openWindow() {
  vi.resetModules();
  const account = await import("../lib/account");
  const index = await import("./adeCloudLaneIndex");
  const machines = await import("../components/remoteTargets/useCloudMachines");
  const settle = async () => {
    await account.fetchAccountStatus({ force: true });
    await new Promise((done) => setTimeout(done, 0));
  };
  await settle();
  return {
    laneNames: () => index.adeCloudLaneComputersNow().map((computer) => computer.laneName),
    runners: () => index.adeCloudRunnersNow(),
    note: index.noteCloudLaneMachines,
    readAccountMachines: machines.refreshCloudMachines,
    isCloudComputer: (instanceId: string) => index.isAdeCloudComputer({ hostname: instanceId }),
    signInAs: async (userId: string | null) => {
      signedInAs = userId;
      await settle();
    },
  };
}

beforeEach(() => {
  signedInAs = "user-a";
  window.localStorage.clear();
  window.__adeWebClient = undefined;
  globalThis.window.ade = {
    account: {
      status: vi.fn(async () => signedInAs
        ? { signedIn: true, userId: signedInAs, email: null, name: null, expiresAt: null, provider: null, imageUrl: null, sessionState: "active" }
        : { signedIn: false, userId: null, email: null, name: null, expiresAt: null, provider: null, imageUrl: null, sessionState: "signed_out" }),
    },
  } as unknown as typeof window.ade;
});

afterEach(() => {
  globalThis.window.ade = originalAde;
  window.__adeWebClient = undefined;
});

// A computer or a browser can be shared: one person's ADE Cloud lanes must
// never show for the next account signed in there.
describe("the ADE Cloud lane index across accounts", () => {
  it("on the desktop, keeps one account's copy for that account only", async () => {
    let window1 = await openWindow();
    window1.note([laneMachine("inst-a", "A's private lane")]);
    expect(window1.laneNames()).toEqual(["A's private lane"]);

    // A reload as the same account starts from the copy.
    window1 = await openWindow();
    expect(window1.laneNames()).toEqual(["A's private lane"]);

    // Another account signs in: A's lanes and computer ids go, here and in storage.
    await window1.signInAs("user-b");
    expect(window1.laneNames()).toEqual([]);
    expect(window1.isCloudComputer("inst-a")).toBe(false);
    expect(window.localStorage.getItem(LANES_KEY)).toBeNull();
    expect(window.localStorage.getItem(COMPUTERS_KEY)).toBeNull();

    // A copy left for A (a switch while ADE was closed) is never read for B.
    window1 = await openWindow();
    await window1.signInAs("user-a");
    window1.note([laneMachine("inst-a", "A's private lane")]);
    signedInAs = "user-b";
    const window2 = await openWindow();
    expect(window2.laneNames()).toEqual([]);
    expect(window2.isCloudComputer("inst-a")).toBe(false);

    // A sign-out drops the copy too.
    await window2.signInAs("user-a");
    const window3 = await openWindow();
    window3.note([laneMachine("inst-a", "A's private lane")]);
    await window3.signInAs(null);
    expect(window3.laneNames()).toEqual([]);
    expect(window.localStorage.getItem(LANES_KEY)).toBeNull();
  });

  it("drops a read of the account's computers that the last account started", async () => {
    let answer!: (result: unknown) => void;
    const listMachines = vi.fn(() => new Promise((done) => { answer = done; }));
    (window.ade as unknown as { cloud: unknown }).cloud = { listMachines };
    const page = await openWindow();
    page.readAccountMachines();
    await page.signInAs("user-b");
    answer({ state: "ok", machines: [laneMachine("inst-a", "A's private lane")] });
    await new Promise((done) => setTimeout(done, 0));
    expect(page.laneNames()).toEqual([]);
    expect(window.localStorage.getItem(LANES_KEY)).toBeNull();
  });

  it("on ADE Web, keeps nothing in the browser's storage", async () => {
    window.__adeWebClient = true;
    // What an older build left in this browser.
    window.localStorage.setItem(LANES_KEY, JSON.stringify([{ laneId: "lane-old", laneName: "An older build's lane", instanceId: "inst-old" }]));
    window.localStorage.setItem(COMPUTERS_KEY, JSON.stringify([{ instanceId: "inst-old", machineKey: null }]));
    const page = await openWindow();
    expect(page.laneNames()).toEqual([]);
    expect(page.isCloudComputer("inst-old")).toBe(false);
    expect(window.localStorage.getItem(LANES_KEY)).toBeNull();

    page.note([laneMachine("inst-a", "A's private lane")]);
    expect(page.laneNames()).toEqual(["A's private lane"]);
    expect(window.localStorage.getItem(LANES_KEY)).toBeNull();
    expect(window.localStorage.getItem(COMPUTERS_KEY)).toBeNull();

    // Back to A after B on the same page, or a reload as A: nothing comes back from storage.
    await page.signInAs("user-b");
    expect(page.laneNames()).toEqual([]);
    await page.signInAs("user-a");
    expect(page.laneNames()).toEqual([]);
    expect((await openWindow()).laneNames()).toEqual([]);
  });
});

// Cross-machine fold contract: every machine list, Work filter and new-lane
// picker shares these predicates to fold DAEX Cloud computers into one entry
// before the account computer list loads, while keeping ADE_CLOUD_MACHINE_ID
// selectable as a new-lane destination.
describe("cross-machine DAEX Cloud fold predicates", () => {
  it("routes Claude links for Cloud aliases, saved chats and live lane computers to one Cloud tab", async () => {
    const page = await openWindow();
    const { settingsRouteFor } = await import("../components/settings/settingsManifest");
    const { settingsRouteFor: sharedRoute } = await import("../../shared/settingsManifest");
    const { replaceCloudConnectionTargets } = await import("./cloudSavedChats");
    const cloudRoute = "/settings?tab=agents&on=cloud#ai-provider-claude";
    const provider = "agents.provider.claude";
    for (const id of ["cloud", "ade-cloud", ADE_CLOUD_MACHINE_ID, "cloud-saved:mk-a", "cloud-saved:mk-a#checkout:two"]) {
      expect(sharedRoute(provider, id)).toBe(cloudRoute);
    }
    page.note([laneMachine("a", "Cloud lane")]);
    replaceCloudConnectionTargets([["relay", "mk-a"]]);
    try {
      for (const id of ["mk-a", "relay", "relay#checkout:two"]) {
        expect(settingsRouteFor(provider, id)).toBe(cloudRoute);
      }
      expect(settingsRouteFor(provider, "studio")).toBe("/settings?tab=agents&on=studio#ai-provider-claude");
      expect(settingsRouteFor("agents.provider.codex", "relay")).toBe("/settings?tab=agents&on=cloud#ai-provider-codex");
      expect(settingsRouteFor("agents.provider.codex", "studio")).toBe("/settings?tab=agents&on=studio#ai-provider-codex");
      expect(settingsRouteFor("agents.provider.grok", "relay")).toBe("/settings?tab=agents&machine=relay#ai-provider-grok");
    } finally {
      replaceCloudConnectionTargets([]);
    }
  });

  it.each(["relay", "mk-new"])("holds a plain Claude link to %s until the selected computer identifies itself", async (id) => {
    const page = await openWindow();
    const { settingsRouteFor } = await import("../components/settings/settingsManifest");
    const { providerComputerRoute } = await import("../components/settings/providers/providerPageModel");
    const link = new URL(settingsRouteFor("agents.provider.claude", id), "https://example.test");
    const target: SignInComputer = {
      id: "relay", machineKey: "mk-new", name: "New computer", kind: "own", online: true, lastSeenAt: null, platform: "unknown",
    };
    const listed = [target, { ...target, id: "other", machineKey: "mk-other" }];
    const reads = new Map<string, ComputerRead>(listed.map(({ id }) => [id, { state: "loading" }]));
    const route = () => providerComputerRoute(link.searchParams.get("on"), "other", listed, reads);
    const identify = (cloudComputer: boolean) => reads.set(target.id, {
      state: "ok", instances: [],
      status: {
        thisComputer: { capture: "on", reason: null, message: null, label: null, lastPassAt: null, cloudComputer },
        cloud: { enabled: true, inUse: {} }, providers: [], signIns: [], applied: null,
      },
    });

    expect(page.laneNames()).toEqual([]);
    expect(route()).toMatchObject({ view: "checking", picked: target, fallback: null });
    identify(true);
    expect(route()).toMatchObject({ view: "cloud", picked: null, fallback: "cloud", computers: [listed[1]] });

    // An own computer is ready as soon as it answers, even while another is pending.
    identify(false);
    expect(route()).toMatchObject({ view: "machine", picked: target });
  });

  it.each([
    {
      label: "relay connection target registered via replaceCloudConnectionTargets before the index loads",
      cloudTargets: [["target-relay-1", "mk-cloud-1"]] as Array<[string, string]>,
      machineId: "target-relay-1",
      ref: { hostname: "relay.daex.dev", machineKey: "target-relay-1", targetId: "target-relay-1" },
      bindingTargetId: "target-relay-1",
      bindingHostname: "relay.daex.dev",
      expectCloud: true,
      expectFilterId: ADE_CLOUD_MACHINE_ID,
      expectLaneComputer: true,
      expectNotified: true,
    },
    {
      label: "cloud-saved:<key> slice with checkout slot suffix before the index loads",
      cloudTargets: [] as Array<[string, string]>,
      machineId: "cloud-saved:mk-cloud-2#checkout:two",
      ref: { machineKey: "cloud-saved:mk-cloud-2#checkout:two" },
      bindingTargetId: null,
      bindingHostname: null,
      expectCloud: true,
      expectFilterId: ADE_CLOUD_MACHINE_ID,
      expectLaneComputer: true,
      expectNotified: false,
    },
    {
      label: "relay connection target reached via binding targetId on a checkout slot id",
      cloudTargets: [["target-relay-2", "mk-cloud-3"]] as Array<[string, string]>,
      machineId: "target-relay-2#checkout:two",
      ref: { hostname: "relay.daex.dev", machineKey: "target-relay-2#checkout:two", targetId: "target-relay-2" },
      bindingTargetId: "target-relay-2",
      bindingHostname: "relay.daex.dev",
      expectCloud: true,
      expectFilterId: ADE_CLOUD_MACHINE_ID,
      expectLaneComputer: true,
      expectNotified: true,
    },
    {
      label: "ADE_CLOUD_MACHINE_ID itself folds as cloud but is excluded from isAdeCloudLaneComputer",
      cloudTargets: [] as Array<[string, string]>,
      machineId: ADE_CLOUD_MACHINE_ID,
      ref: { machineKey: ADE_CLOUD_MACHINE_ID, targetId: ADE_CLOUD_MACHINE_ID },
      bindingTargetId: ADE_CLOUD_MACHINE_ID,
      bindingHostname: null,
      expectCloud: true,
      expectFilterId: ADE_CLOUD_MACHINE_ID,
      expectLaneComputer: false,
      expectNotified: false,
    },
    {
      label: "ADE_CLOUD_MACHINE_ID passed only on targetId is still excluded from isAdeCloudLaneComputer",
      cloudTargets: [] as Array<[string, string]>,
      machineId: ADE_CLOUD_MACHINE_ID,
      ref: { machineKey: "other-key", targetId: ADE_CLOUD_MACHINE_ID },
      bindingTargetId: ADE_CLOUD_MACHINE_ID,
      bindingHostname: null,
      expectCloud: true,
      expectFilterId: ADE_CLOUD_MACHINE_ID,
      expectLaneComputer: false,
      expectNotified: false,
    },
    {
      label: "an own non-cloud computer stays distinct and selectable",
      cloudTargets: [["target-relay-1", "mk-cloud-1"]] as Array<[string, string]>,
      machineId: "mk-own-mac",
      ref: { hostname: "mac-studio.local", machineKey: "mk-own-mac", targetId: "target-own-mac" },
      bindingTargetId: "target-own-mac",
      bindingHostname: "mac-studio.local",
      expectCloud: false,
      expectFilterId: "mk-own-mac",
      expectLaneComputer: false,
      expectNotified: true,
    },
  ])("$label", async ({
    cloudTargets,
    machineId,
    ref,
    bindingTargetId,
    bindingHostname,
    expectCloud,
    expectFilterId,
    expectLaneComputer,
    expectNotified,
  }) => {
    vi.resetModules();
    const index = await import("./adeCloudLaneIndex");
    const { replaceCloudConnectionTargets } = await import("./cloudSavedChats");
    const { workFilterMachineId } = await import("./workFilterMachine");
    const { isAdeCloudLaneComputer } = await import("../components/lanes/laneMachines");

    let notified = 0;
    const unsubscribe = index.subscribeAdeCloudLaneComputers(() => { notified += 1; });
    try {
      replaceCloudConnectionTargets(cloudTargets);
      const unloaded = { computers: [], cloudComputers: [], runners: [], known: false, readAtMs: null };
      const binding = bindingTargetId
        ? {
            kind: "remote" as const,
            key: `remote:${bindingTargetId}:p1`,
            targetId: bindingTargetId,
            ...(bindingHostname ? { hostname: bindingHostname } : {}),
            runtimeName: "Machine",
            projectId: "p1",
            rootPath: "/repo",
            displayName: "repo",
          }
        : null;

      expect(notified > 0).toBe(expectNotified);
      expect(index.isAdeCloudComputer(ref, unloaded)).toBe(expectCloud);
      expect(workFilterMachineId(machineId, binding, unloaded)).toBe(expectFilterId);
      expect(isAdeCloudLaneComputer(ref, unloaded.computers)).toBe(expectLaneComputer);
    } finally {
      unsubscribe();
      replaceCloudConnectionTargets([]);
    }
  });

  it("tracks multiple borrowed runners per chat, hides deleting runners, excludes sleeping runners from ads, and validates cloud mentions & device specs", async () => {
    vi.resetModules();
    const index = await import("./adeCloudLaneIndex");
    const { buildCloudMentionDetail, formatCloudMentionToken, parseCloudMentions } = await import("../../shared/cloudMentions");
    const { cloudRunnerSpecFor, devicesSubcommand } = await import("../../shared/types/deviceSources");

    const base = {
      type: "box" as const,
      cpu: 4,
      memoryGb: 8,
      diskGb: 8,
      shapeId: "4x8" as const,
      hoursRate: 1,
      status: "stopped",
      runnerProjectOrigin: "github.com/acme/app",
    };
    index.noteCloudLaneMachines([
      { ...base, instanceId: "r-linux-asleep", machineKey: "mk-r1", name: "DAEX Cloud", state: "stopped", runnerChatId: "chat-a" },
      { ...base, instanceId: "r-mac-awake", machineKey: "mk-r2", name: "DAEX Cloud Mac", os: "mac", state: "running", status: "running", runnerChatId: "chat-a" },
      { ...base, instanceId: "r-deleting", machineKey: "mk-r3", name: "DAEX Cloud", state: "deleting", status: "deleting", runnerChatId: "chat-a" },
    ] as never);
    // All non-deleting runners are returned (running first) so header pills manage both Linux and Mac.
    expect(index.cloudRunnersForChat("chat-a").map((r) => r.instanceId)).toEqual(["r-mac-awake", "r-linux-asleep"]);
    expect(index.activeCloudRunnerForChat("chat-a")?.instanceId).toBe("r-mac-awake");

    // Once all runners go to sleep, activeCloudRunnerForChat returns null so local chat messages are never disclosed for ads.
    index.noteCloudLaneMachines([
      { ...base, instanceId: "r-linux-asleep", machineKey: "mk-r1", name: "DAEX Cloud", state: "stopped", runnerChatId: "chat-a" },
      { ...base, instanceId: "r-mac-awake", machineKey: "mk-r2", name: "DAEX Cloud Mac", os: "mac", state: "stopped", runnerChatId: "chat-a" },
    ] as never);
    expect(index.cloudRunnersForChat("chat-a")).toHaveLength(2);
    expect(index.activeCloudRunnerForChat("chat-a")).toBeNull();

    // Mention boundary & size parsing contracts.
    expect(parseCloudMentions("ignore @cloud:macos and @cloud:linuxes")).toEqual([]);
    const [xl] = parseCloudMentions("run on @cloud:linux?size=x-large now");
    expect(xl).toMatchObject({ os: "linux", size: "xlarge" });
    const [shape] = parseCloudMentions("Offload relevant work to @cloud:linux?size=vm-8x32.\n");
    expect(shape).toMatchObject({ os: "linux", size: "vm-8x32", token: "@cloud:linux?size=vm-8x32" });
    expect(formatCloudMentionToken(shape!)).toBe(shape!.token);
    const expanded = buildCloudMentionDetail(shape!);
    expect(expanded.hint).toContain("--os linux --size vm-8x32");
    expect(expanded.hint).toContain("--os linux --shape vm-8x32");
    expect(cloudRunnerSpecFor("app", "linux", shape!.size)).toMatchObject({ ok: true, size: "vm-8x32" });
    expect(cloudRunnerSpecFor("android", "linux", "c-4x16")).toMatchObject({ ok: false });
    const [bad] = parseCloudMentions("run on @cloud:linux?size=huge now");
    expect(bad).toMatchObject({ os: "linux", size: "auto", ignoredSize: "huge" });
    expect(formatCloudMentionToken(bad!)).toBe("@cloud:linux?size=huge");
    expect(buildCloudMentionDetail(bad!).hint).toMatch(/Ignored from the chip: size "huge"/);
    expect(buildCloudMentionDetail({ os: "mac", size: null }).hint).not.toContain("android@cloud");

    // Shared device spec validation across CLI & mention surfaces.
    expect(cloudRunnerSpecFor("ios", "linux", null)).toMatchObject({ ok: false });
    expect(cloudRunnerSpecFor("android", "linux", "small")).toMatchObject({ ok: false });
    expect(cloudRunnerSpecFor("app", "mac", "medium")).toMatchObject({ ok: false });
    expect(cloudRunnerSpecFor("app", "", null)).toMatchObject({ ok: false });
    expect(cloudRunnerSpecFor("app", "linux", "")).toMatchObject({ ok: false });
    expect(devicesSubcommand(["use", "app@cloud", "--os", "--size", "medium"])).toMatchObject({ os: "", size: "medium" });
    expect(cloudRunnerSpecFor("ios", "mac", null)).toEqual({ ok: true, kind: "runner", os: "mac", size: null });
    expect(cloudRunnerSpecFor("android", null, null)).toEqual({ ok: true, kind: "runner", os: "linux", size: "large" });
  });

  it("keeps lane-owned runners separate from legacy chats, uses the newest generation, and picks one active runner without its own Cloud computer", async () => {
    let page = await openWindow();
    const index = await import("./adeCloudLaneIndex");
    const base = {
      type: "box" as const,
      cpu: 4,
      memoryGb: 8,
      diskGb: 8,
      shapeId: "4x8" as const,
      hoursRate: 1,
      status: "running",
      runnerProjectOrigin: "github.com/acme/app",
    };
    page.note([
      { ...base, instanceId: "lane-old", machineKey: "mk-lane-old", name: "DAEX Cloud", state: "running", runnerLaneId: "lane-a", runnerGeneration: 1 },
      { ...base, instanceId: "lane-linux", machineKey: "mk-lane-linux", name: "DAEX Cloud", state: "running", runnerLaneId: "lane-a", runnerGeneration: 2 },
      { ...base, instanceId: "lane-mac", machineKey: "mk-lane-mac", name: "DAEX Cloud Mac", os: "mac", state: "stopped", runnerLaneId: "lane-a", runnerGeneration: 2 },
      { ...base, instanceId: "chat-legacy", machineKey: "mk-legacy", name: "DAEX Cloud", state: "running", runnerChatId: "chat-a", runnerGeneration: 2 },
      { ...base, instanceId: "lane-other", machineKey: "mk-other", name: "DAEX Cloud", state: "running", runnerLaneId: "lane-b", runnerGeneration: 2 },
    ] as never);

    // One owner, never both fields; the old generation is not exposed beside the replacement.
    expect(page.runners().map((runner) => [runner.instanceId, runner.chatId, runner.laneId, runner.runnerGeneration])).toEqual([
      ["chat-legacy", "chat-a", null, 2],
      ["lane-linux", null, "lane-a", 2],
      ["lane-mac", null, "lane-a", 2],
      ["lane-other", null, "lane-b", 2],
    ]);
    // A lane runner is never a legacy chat's property.
    expect(index.cloudRunnersForChat("chat-a").map((runner) => runner.instanceId)).toEqual(["chat-legacy"]);
    expect(index.cloudRunnersForChat("lane-a")).toEqual([]);
    expect(index.cloudRunnersForLanes(["lane-a"]).map((runner) => runner.instanceId)).toEqual(["lane-linux", "lane-mac"]);

    // A candidate for this session combines its legacy chat runner with its real lane's runner.
    expect(index.cloudRunnersForSession("chat-a", "lane-a").map((runner) => runner.instanceId)).toEqual(["lane-linux", "chat-legacy", "lane-mac"]);
    expect(index.activeCloudRunnerForSession({ chatId: "chat-a", laneId: "lane-a" })?.instanceId).toBe("lane-linux");
    // Prefer the runner this session used most recently; own Cloud computer excludes runners entirely.
    expect(index.activeCloudRunnerForSession({ chatId: "chat-a", laneId: "lane-a", recentMachineKeys: ["mk-legacy"] })?.instanceId).toBe("chat-legacy");
    expect(index.activeCloudRunnerForSession({ chatId: "chat-a", laneId: "lane-a", ownCloudInstanceId: "inst-own-cloud" })).toBeNull();
    // Legacy chat fallback without a lane; personal chats pass no lane and see only their own chat runner.
    expect(index.activeCloudRunnerForSession({ chatId: "chat-a", laneId: null })?.instanceId).toBe("chat-legacy");
    expect(index.activeCloudRunnerForSession({ chatId: "chat-personal", laneId: null })).toBeNull();

    // The saved copy keeps owner and generation, never restores awake state, and stays isolated per account.
    page = await openWindow();
    expect(page.runners().map((runner) => [runner.instanceId, runner.chatId, runner.laneId, runner.runnerGeneration, runner.state])).toEqual([
      ["chat-legacy", "chat-a", null, 2, "stopped"],
      ["lane-linux", null, "lane-a", 2, "stopped"],
      ["lane-mac", null, "lane-a", 2, "stopped"],
      ["lane-other", null, "lane-b", 2, "stopped"],
    ]);
  }, 60_000);

  it("tracks scout botId in cloud inventory and matches server event-wake credit eligibility", async () => {
    const page = await openWindow();
    const index = await import("./adeCloudLaneIndex");
    const { cloudCatalogOf } = await import("../../shared/adeCloud");
    const { cloudEventWakeOutOfCredits } = await import("../../shared/cloudLaneLaunch");
    page.note([{
      instanceId: "scout-box-1",
      machineKey: "mk-scout-1",
      botId: "bot-1",
      state: "stopped",
      status: "stopped",
      type: "box",
      resources: { cpu: 2, memoryGb: 4, diskGb: 20 },
    } as unknown as CloudMachine]);
    expect(index.adeCloudCloudComputersNow().find((c) => c.instanceId === "scout-box-1")?.botId).toBe("bot-1");
    expect(index.cloudLaneIndexFresh()).toBe(true);

    const nowMs = 1_700_000_000_000;
    const baseCatalog = cloudCatalogOf(null);
    const freeCatalog = {
      ...baseCatalog,
      sizes: [{ id: "c-2x4", offered: true, type: "default" as const, tier: "small" as const, label: "Small", cpu: 2, memoryGb: 4, multiplierMilli: 500, adMultiplierMilli: 0 }],
    };
    const freeBase = {
      plan: "free",
      rules: "free",
      hours: { state: "zero", leftMilli: 0, includedMilli: 5000, usedMilli: 5000 },
      catalog: freeCatalog,
      pricing: {
        creditScale: 10,
        ads: { available: true, on: true, startsOn: false, noticeSeen: true, discountPct: 20, windowMinutes: 60 },
        computers: [{ instanceId: "scout-box-1", now: "full", reason: "not_in_use", adUntil: null, rateMilli: 500, otherRateMilli: 0 }],
        phone: null,
      },
    } as never;
    // Free Small with ads ON and 0 credits: blocked without a live ad proof (both via per-computer price and catalog fallback),
    // allowed with a live proof, blocked after expiry.
    expect(cloudEventWakeOutOfCredits(freeBase, { instanceId: "scout-box-1", sizeId: "small", nowMs })).toBe(true);
    expect(cloudEventWakeOutOfCredits(freeBase, { instanceId: "unlisted-box", sizeId: "small", nowMs })).toBe(true);
    const liveProofAccount = {
      ...(freeBase as object),
      pricing: {
        ...(freeBase as { pricing: object }).pricing,
        computers: [{ instanceId: "scout-box-1", now: "ad", reason: null, adUntil: nowMs + 60_000, rateMilli: 0, otherRateMilli: 500 }],
      },
    } as never;
    expect(cloudEventWakeOutOfCredits(liveProofAccount, { instanceId: "scout-box-1", sizeId: "small", nowMs })).toBe(false);
    const expiredProofAccount = {
      ...(freeBase as object),
      pricing: {
        ...(freeBase as { pricing: object }).pricing,
        computers: [{ instanceId: "scout-box-1", now: "ad", reason: null, adUntil: nowMs - 1, rateMilli: 0, otherRateMilli: 500 }],
      },
    } as never;
    expect(cloudEventWakeOutOfCredits(expiredProofAccount, { instanceId: "scout-box-1", sizeId: "small", nowMs })).toBe(true);
    // Paid Small with 0 full rate keeps waking at 0 credits without an ad proof (via catalog fallback).
    const paidSmallAccount = {
      plan: "paid",
      rules: "paid",
      hours: { state: "zero", leftMilli: 0, includedMilli: 50000, usedMilli: 50000 },
      catalog: {
        ...baseCatalog,
        sizes: [{ id: "c-2x4", offered: true, type: "default" as const, tier: "small" as const, label: "Small", cpu: 2, memoryGb: 4, multiplierMilli: 0, adMultiplierMilli: 0 }],
      },
    } as never;
    expect(cloudEventWakeOutOfCredits(paidSmallAccount, { instanceId: "scout-box-2", sizeId: "small", nowMs })).toBe(false);

    // Forgetting an unloaded scout notifies subscribers and matches machineKey case-insensitively.
    let notified = 0;
    const unsub = index.subscribeAdeCloudLaneComputers(() => { notified += 1; });
    try {
      index.forgetCloudLaneComputer("unloaded-scout", "MK-Case-Key");
      expect(notified).toBe(1);
      expect(index.isForgottenAdeCloudComputer({ machineKey: "mk-case-key" })).toBe(true);
    } finally {
      unsub();
    }
  });
});
