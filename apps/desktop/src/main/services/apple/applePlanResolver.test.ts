import { execFileSync } from "node:child_process";
import fs from "node:fs";
import { ENTITLEMENT_WARNING_TEMPLATES } from "./appDropShareProvider";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  APPLE_PLAN_OPTION_QUESTION_ID,
  APPLE_PLAN_REMEMBER_QUESTION_ID,
  APPLE_PLAN_SIM_MODEL_QUESTION_ID,
  APPLE_PLAN_SPEND_CONFIRM_QUESTION_ID,
  APPLE_PLAN_SPEND_CONFIRM_VALUE,
  applePlanHasBlockers,
  applePlanPriceKey,
  readApplePlanCard,
  type MobilePlanFacts,
} from "../../../shared/applePlan";
import { isUserOnlyConsentCard } from "../../../shared/types/macDesktop";
import { openFreshKvDb } from "../../../test/freshKvDb";
import { detectAppleAppFact } from "./applePlanAppDetect";
import {
  ApplePlanPreferenceWriteDeniedError,
  createApplePlanPrefsStore,
} from "./applePlanPrefs";
import {
  classifyMacReadiness,
  createApplePlanResolver,
  rankPeerMacs,
  resolveMobilePlan,
  type RawCloudIphoneFact,
  type RawPeerMacFact,
} from "./applePlanResolver";
import { cloudCatalog } from "../../../../../account-directory/src/cloud/plans";
import { buildCloudAccountStatus } from "../adeCloud/cloudAccountStatus";
import { applicationTargets, iosBuildSetting, iphoneApplicationTargets, parseXcodeProject, releaseConfiguration } from "./xcodeProjectFile";
import { buildApplePlanDomainMethods, measureCloudIphoneMinutesTodayUtc } from "./applePlanRuntime";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

/** A small, real `project.pbxproj`: one iPhone app, and a test target when asked. */
function xcodeProjectText(options: { tests?: boolean; team?: string; bundleId?: string } = {}): string {
  const app = [
    "SDKROOT = iphoneos;",
    `PRODUCT_BUNDLE_IDENTIFIER = ${options.bundleId ?? "dev.daex.app"};`,
    options.team ? `DEVELOPMENT_TEAM = ${options.team};` : "",
  ].join(" ");
  const target = (id: string, name: string, type: string, list: string) =>
    `${id} = { isa = PBXNativeTarget; name = ${name}; productType = "com.apple.product-type.${type}"; buildConfigurationList = ${list}; };`;
  return `// !$*UTF8*$!
{
  objects = {
    ROOT = { isa = PBXProject; targets = (APP${options.tests ? ", TESTS" : ""}); };
    ${target("APP", "App", "application", "APPLIST")}
    ${options.tests ? target("TESTS", "AppTests", "bundle.unit-test", "APPLIST") : ""}
    APPLIST = { isa = XCConfigurationList; buildConfigurations = (APPRELEASE); };
    APPRELEASE = { isa = XCBuildConfiguration; name = Release; buildSettings = { ${app} }; };
  };
  rootObject = ROOT;
}
`;
}

function baseFacts(overrides: Partial<MobilePlanFacts> = {}): MobilePlanFacts {
  return {
    host: {
      readiness: "ready",
      platform: "darwin",
      isCloudHost: false,
      asleepCloudLinux: false,
      machineKey: "local-mac",
      machineName: "MacBook Pro",
      xcodeVersion: "27.1",
      iosSdkVersion: "27.1",
      hasLaneSimulator: true,
      laneSimulatorUdid: "UDID-1",
      detail: null,
      ...overrides.host,
    },
    surface: {
      kind: "desktop-host",
      interactive: true,
      chatSessionId: "chat-1",
      ...overrides.surface,
    },
    fleet: {
      ageMs: 0,
      stale: false,
      peers: [],
      ...overrides.fleet,
    },
    cloudIphone: {
      ageMs: 0,
      stale: false,
      available: true,
      kindA: "ok",
      kindB: "ok",
      ratePerMin: 5,
      rateLabel: "5 credits/min",
      creditsLeft: 120,
      planRulesId: "paid",
      slotHolder: null,
      humanHoldActive: false,
      reason: null,
      ...overrides.cloudIphone,
    },
    app: {
      root: "/repo/app",
      stack: "swiftui-xcode",
      platformTargets: ["ios"],
      bundleIdentifier: "com.example.app",
      expoSdkMajor: null,
      dynamicConfigState: "none",
      capabilities: { push: false, iap: false, appGroups: false, widgets: false, icloud: false },
      capabilityEvidence: [],
      existingTooling: { easJson: false, matchfile: false },
      candidateTargets: [],
      minXcodeVersion: null,
      reasons: [],
      ...overrides.app,
    },
    asc: {
      connected: true,
      offHere: false,
      teamCount: 1,
      boundTeamId: "TEAM1",
      boundTeamName: "Acme Inc",
      defaultTeamId: "TEAM1",
      defaultTeamName: "Acme Inc",
      role: "admin",
      multiTeamUnbound: false,
      ...overrides.asc,
    },
    preferences: {
      chatOverride: { ios: null },
      laneDefaults: {},
      projectDefaults: {},
      resolved: {},
      offlineFallbackNotice: null,
      ...overrides.preferences,
    },
    physicalIphone: {
      available: false,
      devices: [],
      savedUdid: null,
      ...overrides.physicalIphone,
    },
    spendConsent: {
      active: false,
      scope: null,
      resource: null,
      capMinutesPerDay: null,
      usedMinutesToday: null,
      withinCap: false,
      expiresAt: null,
      expired: false,
      ...overrides.spendConsent,
    },
  };
}

describe("applePlanResolver topologies & safety contracts", () => {
  it("quotes the live Cloud Mac price in shown credits once while preserving raw status units", async () => {
    const root = makeTempDir("apple-plan-prices-");
    fs.mkdirSync(path.join(root, "Demo.xcodeproj"));
    const status = buildCloudAccountStatus({
      result: {
        state: "ok",
        machines: ["live", "sleeping"].map((id) => ({ instanceId: id, machineKey: id, name: id, os: "mac", state: id === "live" ? "running" : "stopped" })),
        account: {
          plan: "free", rules: "free",
          catalog: { ...cloudCatalog({ pro: false, max: false }), mac: { creditMilliPerMinute: 500, adCreditMilliPerMinute: 400 } },
          pricing: {
            creditScale: 10, ads: { available: true, on: false, discountPct: 20 },
            computers: [{ instanceId: "live", now: "ad", rateMilli: 24_000, otherRateMilli: 30_000 }],
          },
        },
      } as unknown as Parameters<typeof buildCloudAccountStatus>[0]["result"],
      limits: null, defaultSize: null, newComputersToday: 0,
    });
    expect(status.mac).toMatchObject({ ratePerMinute: 0.5, creditsPerMinute: 5 });
    expect(status.lanes.map((lane) => lane.ratePerMinute)).toEqual([0.5, 0.5]);
    const platform = process.platform === "darwin" ? vi.spyOn(process, "platform", "get").mockReturnValue("linux") : null;
    try {
      const runtime = buildApplePlanDomainMethods({ projectId: "billing", projectRoot: root, db: null, getCloudAccountStatus: async () => status });
      const plan = await runtime.plan({ intent: "preview" });
      if (!("options" in plan)) throw new Error("Missing plan");
      expect(plan.options.find((opt) => opt.id === "cloud-mac:live")?.cost.ratePerMin).toBe(4);
      expect(plan.options.find((opt) => opt.id === "cloud-mac:sleeping")?.cost.ratePerMin).toBe(5);
      const sleeping = plan.options.find((opt) => opt.id === "cloud-mac:sleeping");
      expect(sleeping?.cost.requiresSpendConsent).toBe(true);
      expect(sleeping?.caveats.length).toBeGreaterThan(0);
    } finally {
      platform?.mockRestore();
    }
  });

  it("publishes only after a choice, pins the issuer on each Mac, and keeps cloud on the account default", () => {
    const facts = baseFacts();
    facts.app.bundleIdentifier = "com.acme.app";
    facts.surface.interactive = false;
    facts.fleet.peers = rankPeerMacs([{ machineKey: "studio", name: "Studio", online: true }], null);
    facts.asc = { ...facts.asc, teamCount: 2, multiTeamUnbound: true, boundTeamId: null, boundTeamName: null };
    facts.asc.teams = [{ id: "TEAM1", name: "Acme" }, { id: "TEAM2", name: "Beta" }];
    const release = resolveMobilePlan({ intent: "ship", facts, laneId: "mine" });
    expect(release.chosen?.optionId).toBe("stop");
    expect(release.options.filter((option) => !option.unavailable).map((option) => option.steps[0]?.argv)).toEqual([
      ["daex", "apple", "release", "--upload", "--lane", "mine", "--team", "TEAM1", "--text"],
      ["daex", "apple", "release", "--upload", "--machine", "studio", "--team", "TEAM1", "--text"],
      ["daex", "apple", "release", "--upload", "--machine", "cloud", "--text"],
      ["daex", "apple", "release", "--upload", "--lane", "mine", "--team", "TEAM2", "--text"],
      ["daex", "apple", "release", "--upload", "--machine", "studio", "--team", "TEAM2", "--text"],
    ]);
    // The other team's cloud row stays on the card, unavailable: the cloud signs with the default only.
    expect(release.options.find((option) => option.id === "release-cloud:team:TEAM2")?.unavailable).toBe("Default team only");
    facts.asc = { ...facts.asc, boundTeamId: "TEAM2", multiTeamUnbound: false };
    const bound = resolveMobilePlan({ intent: "ship", facts });
    expect(bound.options).toHaveLength(2);
    for (const option of bound.options) {
      expect(option.steps[0]?.argv).toContain("TEAM2");
      expect(option.steps[0]?.argv).not.toContain("cloud");
    }
    for (const intent of ["my-iphone", "share"] as const) {
      const delivery = resolveMobilePlan({ intent, facts, laneId: "mine" });
      expect(delivery.options.some((o) => o.id.includes("testflight"))).toBe(true);
      // Nobody to ask: nothing publishes, and nothing is picked for them.
      expect(delivery.chosen?.optionId).toBe("stop");
    }
  });

  it("only routes XCTest to verified XcodeGen targets within the selected app", async () => {
    const root = makeTempDir("apple-tests-");
    const app = path.join(root, "app");
    fs.mkdirSync(app);
    const resolver = createApplePlanResolver({
      projectId: "xcodegen", projectRoot: root, resolveLaneRoot: async () => root, prefs: createApplePlanPrefsStore({ db: null }),
      probeAsc: async () => baseFacts().asc,
      probeCloudIphone: async () => baseFacts().cloudIphone,
      probePhysicalIphones: async () => [{ udid: "p", name: "Phone", transport: "usb", paired: true, developerModeEnabled: true, osVersion: "18" }],
      probeHost: async () => ({ platform: "darwin", readiness: "ready" }),
    });
    expect((await resolver.plan({ intent: "share" })).options).toEqual([]);
    fs.writeFileSync(path.join(app, "Package.swift"), 'let package = Package(targets: [.testTarget(name: "LibraryTests")])');
    expect((await resolver.plan({ intent: "test", path: "app" })).block?.code).toBe("no_xctest_target");
    fs.writeFileSync(path.join(app, "project.yml"), "include: [../other.yml, { path: tests.yml }]\ntargets: { Demo: { type: application, platform: iOS } }");
    fs.writeFileSync(path.join(root, "other.yml"), "targets: { Other: { type: bundle.ui-testing } }");
    const test = () => resolver.plan({ intent: "test", path: "app" });
    expect((await test()).block?.code).toBe("no_xctest_target");
    fs.writeFileSync(path.join(app, "tests.yml"), "include: project.yml\ntargets: { Tests: { type: bundle.unit-test, platform: iOS } }");
    expect((await test()).options[0]?.steps[0]?.argv).toContain("test");
    const phone = await resolver.plan({ intent: "my-iphone", path: "app", laneId: "l1" });
    expect(phone.options.some((option) => option.id.startsWith("physical-iphone:"))).toBe(false);
    // Without a lane an install link's steps could not run: it is listed, not ready.
    expect((await resolver.plan({ intent: "share", path: "app" })).options.find((option) => option.id === "appdrop")?.unavailable).toBeTruthy();
    const share = await resolver.plan({ intent: "share", path: "app", laneId: "l1" });
    for (const plan of [phone, share]) {
      expect(plan.options.find((option) => option.id === "appdrop")?.steps[0]?.argv).toContain("--dry-run");
      expect(plan.fallbackOptionId).not.toBe("appdrop");
    }
    const ship = () => resolver.plan({ intent: "ship", path: "app" });
    const shipPlan = await ship();
    expect(shipPlan.options.filter((option) => !option.fixes).map((option) => option.id)).toEqual(["release-cloud"]);
    // No icon and no encryption answer on disk: each is an open line with its fix, and Send stays off.
    expect(shipPlan.checklist?.filter((check) => !check.ok).map((check) => check.id)).toEqual(["export-compliance", "app-icon"]);
    expect(applePlanHasBlockers(shipPlan)).toBe(true);
    const ios = path.join(app, "ios");
    fs.mkdirSync(ios);
    for (const name of ["project.yml", "tests.yml"]) fs.renameSync(path.join(app, name), path.join(ios, name));
    for (const intent of ["ship", "preview", "test", "share"] as const) {
      const nested = await resolver.plan({ intent, path: "app", ...(intent === "share" ? { laneId: "l1" } : {}) });
      expect(nested.target.appRoot).toBe(fs.realpathSync(ios));
      const id = intent === "ship" ? "release-cloud" : intent === "share" ? "appdrop" : "cloud-iphone";
      const argv = nested.options.find((option) => option.id === id)?.steps[0]?.argv;
      expect(argv).toContain("app/ios");
    }
    fs.mkdirSync(path.join(ios, "Demo.xcodeproj"));
    const generated = await ship();
    expect(generated.options.find((option) => option.id === "release-local-mac")?.steps[0]?.argv).toContain("app/ios");
  });

  it("refreshes physical readiness only for phone installs, never caches an app or reroutes a one-time choice", async () => {
    const root = makeTempDir("apple-device-route-");
    const nested = path.join(root, "app");
    const project = path.join(nested, "App.xcodeproj");
    fs.mkdirSync(project, { recursive: true });
    const pbx = path.join(project, "project.pbxproj");
    fs.writeFileSync(pbx, xcodeProjectText());
    fs.writeFileSync(path.join(nested, "App.swift"), "import StoreKit\nregisterForRemoteNotifications()");
    let now = 100;
    let ascDelay = 0;
    const prefs = createApplePlanPrefsStore({ db: null });
    const probeHost = vi.fn(async () => ({ platform: "darwin" as const, readiness: "ready" as const }));
    const probePhysicalIphones = vi.fn(async () => (["usb", "wifi"] as const).map((transport) => ({
      transport, name: transport, udid: transport, paired: true, osVersion: "18", developerModeEnabled: true,
      readiness: now >= 12_100 ? "locked" as const : "ready" as const,
    })));
    const setChatIosOverride = vi.fn();
    const resolver = createApplePlanResolver({
      projectId: "app", projectRoot: root, resolveLaneRoot: async () => root, prefs, probeHost, probePhysicalIphones,
      probeAsc: async () => { await Promise.resolve(); now += ascDelay; return { connected: false }; },
      now: () => new Date(now), readChatIosOverride: () => "ios@cloud", setChatIosOverride,
      requestChatInput: async (req) => {
        const answers = { [APPLE_PLAN_OPTION_QUESTION_ID]: ["physical-iphone:wifi"], [APPLE_PLAN_REMEMBER_QUESTION_ID]: ["once"] };
        await req.beforeAccept?.(answers);
        return { decision: "accept", answers, responseText: null };
      },
    });
    const scope = { laneId: "lane", chatSessionId: "chat", path: nested };
    await Promise.all((["preview", "share", "ship"] as const).map((intent) => resolver.plan({ ...scope, intent })));
    now += 250;
    const test = await resolver.plan({ ...scope, intent: "test" });
    expect(test.facts.host.ageMs).toBe(250);
    expect(test.block?.code).toBe("no_xctest_target");
    fs.writeFileSync(pbx, xcodeProjectText({ tests: true }));
    const schemeDir = path.join(path.dirname(pbx), "xcshareddata", "xcschemes");
    fs.mkdirSync(schemeDir, { recursive: true });
    fs.writeFileSync(path.join(schemeDir, "App.xcscheme"), "<Scheme/>");
    const withTests = await resolver.plan({ ...scope, path: undefined, projectRoot: nested, intent: "test" });
    const localTestArgv = withTests.options[0]?.steps[0]?.argv ?? [];
    expect(localTestArgv).toContain(fs.realpathSync(nested));
    expect(localTestArgv).toEqual(expect.arrayContaining(["--project", "App.xcodeproj", "--scheme", "App"]));
    expect(probePhysicalIphones).not.toHaveBeenCalled();
    const phone = await resolver.plan({ ...scope, intent: "my-iphone", ask: true });
    expect(phone.chosen?.optionId).toBe("physical-iphone:wifi");
    expect(phone.options.filter((o) => o.id.startsWith("physical-iphone:")).map((o) => o.steps[0]?.argv)).toEqual(
      ["usb", "wifi"].map((id) => ["daex", "apple", "run", "--on", id, "--no-save", "--lane", "lane", "--path", "app", "--text"]));
    expect(setChatIosOverride).not.toHaveBeenCalled();
    expect(prefs.getPreferences({ projectId: "app", laneId: "lane" }).resolved).toEqual({});
    for (const intent of ["my-iphone", "share"] as const) {
      const plan = await resolver.plan({ ...scope, intent });
      const appDrop = plan.options.find((o) => o.id === "appdrop");
      expect(appDrop?.cost.kind).toBe("free");
      expect(appDrop?.steps[0]?.argv).toContain("--dry-run");
      expect(appDrop?.steps[1]?.argv).not.toContain("--dry-run");
      expect(plan.facts.app.capabilities).toMatchObject({ push: true, iap: true });
      expect(appDrop?.caveats).toEqual(expect.arrayContaining([
        ENTITLEMENT_WARNING_TEMPLATES.push.detail, ENTITLEMENT_WARNING_TEMPLATES.iap.detail,
      ]));
    }
    expect(probeHost).toHaveBeenCalledTimes(1);
    expect(probePhysicalIphones).toHaveBeenCalledTimes(1);
    now += 11_999;
    ascDelay = 2;
    const locked = await resolver.plan({ ...scope, intent: "my-iphone" });
    ascDelay = 0;
    expect(locked.options.some((o) => o.id.startsWith("physical-iphone:"))).toBe(false);
    expect(probePhysicalIphones).toHaveBeenCalledTimes(2);
    now += 18_000;
    const stale = await resolver.plan({ ...scope, intent: "preview" });
    expect(stale.facts.host).toMatchObject({ stale: true, ageMs: 30_251 });
    expect(probeHost).toHaveBeenCalledTimes(2);
  });

  it("signs a ship with the project's own team, else Apple's for the uploading key, and never sends an unreadable project to a run", async () => {
    const root = makeTempDir("apple-signing-");
    const container = path.join(root, "mobile", "App.xcodeproj");
    fs.mkdirSync(path.join(container, "xcshareddata", "xcschemes"), { recursive: true });
    fs.writeFileSync(path.join(container, "xcshareddata", "xcschemes", "App.xcscheme"), "<Scheme/>");
    const pbx = path.join(container, "project.pbxproj");
    const questions: Array<{ developerTeam?: boolean }> = [];
    let appleTeam: { id: string; source: "certificate" | "app-id-prefix" } | null = { id: "APPLE12345", source: "app-id-prefix" };
    const build = () => createApplePlanResolver({
      projectId: "signing", projectRoot: root, resolveLaneRoot: async () => root, prefs: createApplePlanPrefsStore({ db: null }),
      probeHost: async () => ({ platform: "win32", readiness: "windows" }),
      probeFleet: async () => [{ machineKey: "peer", name: "Peer Mac", online: true }],
      probeCloudIphone: async () => baseFacts().cloudIphone,
      probeAsc: async () => ({ connected: true, defaultTeamId: "issuer-a", teamCount: 1, allowLocalAscLogin: false }),
      lookupAscAppRecord: async (question) => {
        questions.push(question);
        return { state: "found", bundleIdRegistered: true, appName: "App", appId: "1", ...(question.developerTeam ? { developerTeam: appleTeam } : {}) };
      },
    });
    const teamFlag = (plan: Awaited<ReturnType<ReturnType<typeof build>["plan"]>>) => {
      const argv = plan.options.find((option) => option.steps[0]?.argv.includes("peer"))?.steps[0]?.argv ?? [];
      return argv.includes("--team-id") ? argv[argv.indexOf("--team-id") + 1] : null;
    };
    // The project names its team: nothing is asked of Apple, and nothing overrides it.
    fs.writeFileSync(pbx, xcodeProjectText({ team: "OWNTEAM123", tests: true }));
    const own = await build().plan({ intent: "ship" });
    expect(own.facts.app.release?.developmentTeam).toBe("OWNTEAM123");
    expect(teamFlag(own)).toBeNull();
    expect(questions.some((question) => question.developerTeam)).toBe(false);
    // It names none: Apple's team for the key that uploads, said to be an App ID prefix.
    fs.writeFileSync(pbx, xcodeProjectText({ tests: true }));
    const asked = await build().plan({ intent: "ship" });
    expect(teamFlag(asked)).toBe("APPLE12345");
    expect(asked.options.flatMap((option) => option.caveats ?? []).join(" ")).toContain("App ID prefix");
    // Nobody knows it: an open line, never a guess.
    appleTeam = null;
    const unknown = await build().plan({ intent: "ship" });
    expect(teamFlag(unknown)).toBeNull();
    expect(unknown.checklist?.find((line) => line.id === "signing-team")).toMatchObject({ ok: false });
    // Another Mac tests the exact project and scheme this one would.
    const test = await build().plan({ intent: "test" });
    expect(test.options[0]?.steps[0]?.argv).toEqual(expect.arrayContaining(["--machine", "peer", "--project", "mobile/App.xcodeproj", "--scheme", "App"]));
    fs.writeFileSync(pbx, `<<<<<<< HEAD\n${xcodeProjectText()}`);
    for (const intent of ["test", "preview"] as const) {
      expect((await build().plan({ intent })).block?.code).toBe("unreadable_xcode_project");
    }
  });

  it("plans the person's own app folder on every route, each step naming it, and refuses another project's lane", async () => {
    const xcodeApp = (dir: string) => {
      fs.mkdirSync(path.join(dir, "Own.xcodeproj"), { recursive: true });
      fs.writeFileSync(path.join(dir, "Own.xcodeproj", "project.pbxproj"), xcodeProjectText());
    };
    const lane = makeTempDir("apple-own-lane-");
    const primary = makeTempDir("apple-own-primary-");
    const own = makeTempDir("apple-own-app-");
    xcodeApp(own);
    const resolver = createApplePlanResolver({
      projectId: "own", projectRoot: primary, resolveLaneRoot: async (id) => (id === "lane" ? lane : null),
      prefs: createApplePlanPrefsStore({ db: null }),
      probeHost: async () => ({ platform: "darwin", readiness: "ready", machineName: "My Mac" }),
      probeFleet: async () => [{ machineKey: "peer", name: "Peer Mac", online: true }],
      probeCloudIphone: async () => ({
        available: true, kindA: "ok", kindB: "ok", ratePerMin: 1, rateLabel: null, creditsLeft: 100,
        planRulesId: null, slotHolder: null, humanHoldActive: false, reason: null,
      }),
      probePhysicalIphones: async () => [{ transport: "usb", name: "Phone", udid: "U1", paired: true, osVersion: "18", developerModeEnabled: true, readiness: "ready" }],
      probeAsc: async () => ({ connected: true, defaultTeamId: "TEAM123456", teamCount: 1 }),
    });
    const real = fs.realpathSync(own);
    // Every step that builds, uploads or reads the app names this folder; none falls back to the lane.
    const namesFolder = (argv: readonly string[]) => {
      const at = Math.max(argv.indexOf("--project-root"), argv.indexOf("--workspace-root"));
      return at >= 0 && argv[at + 1] === real;
    };
    const readsApp = (argv: readonly string[]) => ["launch", "test", "run", "share", "release", "preview"].some((verb) => argv.includes(verb));
    for (const intent of ["preview", "my-iphone", "share", "ship", "test"] as const) {
      const plan = await resolver.plan({ intent, laneId: "lane", cwd: own, outsideFolders: true });
      expect(plan.target.projectRoot).toBe(real);
      for (const step of plan.options.flatMap((option) => option.steps)) {
        // Every step on another Mac names the folder (it sends the folder there), a snapshot too.
        const onOtherMac = step.argv.includes("--machine") && step.argv[step.argv.indexOf("--machine") + 1] !== "cloud";
        if (readsApp(step.argv) || onOtherMac) expect(namesFolder(step.argv)).toBe(true);
      }
      const ids = plan.options.map((option) => option.id);
      if (intent === "preview") expect(ids).toEqual(expect.arrayContaining(["local-mac", "peer-mac:peer", "cloud-iphone"]));
      if (intent === "my-iphone") expect(ids).toEqual(expect.arrayContaining(["physical-iphone:U1", "appdrop", "testflight-my-iphone"]));
      if (intent === "share") expect(ids).toEqual(expect.arrayContaining(["appdrop", "share-testflight"]));
      if (intent === "ship") expect(ids).toContain("release-local-mac");
    }

    // A computer with no simulator: another Mac on the account gets the folder
    // itself, free and first, with its machine key; the cloud iPhone stays the
    // paid choice after it.
    const windows = (cloud: boolean) => createApplePlanResolver({
      projectId: "own-win", projectRoot: primary, resolveLaneRoot: async (id) => (id === "lane" ? lane : null),
      prefs: createApplePlanPrefsStore({ db: null }),
      probeHost: async () => ({ platform: "win32", readiness: "windows", machineName: "WinPC" }),
      probeFleet: async () => [{ machineKey: "peer", name: "Peer Mac", online: true }],
      probeCloudIphone: async () => ({
        available: cloud, kindA: cloud ? "ok" : "unavailable", kindB: cloud ? "ok" : "unavailable", ratePerMin: 1, rateLabel: null,
        creditsLeft: 100, planRulesId: null, slotHolder: null, humanHoldActive: false, reason: null,
      }),
    });
    const fromWindows = await windows(true).plan({ intent: "preview", laneId: "lane", projectRoot: own, outsideFolders: true });
    expect(fromWindows.options.map((option) => option.id)).toEqual(["peer-mac:peer", "cloud-iphone"]);
    expect(fromWindows.options[0]).toMatchObject({ machineKey: "peer", cost: { kind: "free", requiresSpendConsent: false } });
    expect(namesFolder(fromWindows.options[0]!.steps[0]!.argv)).toBe(true);
    expect(fromWindows.options[0]?.steps[0]?.argv).toEqual(expect.arrayContaining(["--machine", "peer"]));
    expect(fromWindows.options[1]?.cost.requiresSpendConsent).toBe(true);
    const peerOnly = await windows(false).plan({ intent: "preview", laneId: "lane", projectRoot: own, outsideFolders: true });
    // The cloud iPhone stays listed, not ready, so the person sees why.
    expect(peerOnly.options.filter((option) => !option.unavailable).map((option) => option.id)).toEqual(["peer-mac:peer"]);
    expect(peerOnly.block).toBeFalsy();
    // An Expo folder there arrives without node_modules: its first preview installs them.
    const expoOwn = makeTempDir("apple-own-expo-");
    fs.writeFileSync(path.join(expoOwn, "package.json"), JSON.stringify({ dependencies: { expo: "^54.0.0", react: "19.0.0", "react-native": "0.81.0" } }));
    fs.writeFileSync(path.join(expoOwn, "app.json"), JSON.stringify({ expo: { name: "tiny" } }));
    const expoPlan = await windows(false).plan({ intent: "preview", laneId: "lane", projectRoot: expoOwn, outsideFolders: true });
    expect(expoPlan.options[0]?.steps[0]?.argv).toEqual(expect.arrayContaining(["--workspace-root", fs.realpathSync(expoOwn), "expo", "preview", "--machine", "peer", "--install"]));

    // Another DAEX project: its own folder (the person registered their app) is
    // planned; its lane is another chat's work, refused with the folder to name,
    // and a shell standing in that lane never gets the caller's lane planned instead.
    const other = makeTempDir("apple-other-project-");
    xcodeApp(other);
    fs.mkdirSync(path.join(other, ".daex"));
    fs.writeFileSync(path.join(other, ".daex", "ade.db"), "");
    const git = (...gitArgs: string[]) => execFileSync("git", gitArgs, { cwd: other, stdio: "ignore" });
    git("init", "-q", "-b", "main");
    git("add", "Own.xcodeproj");
    git("-c", "user.email=t@t", "-c", "user.name=t", "commit", "-qm", "init");
    // A lane attached outside the project folder: only its git link says whose it is.
    const otherLane = path.join(makeTempDir("apple-other-lane-"), "l1");
    git("worktree", "add", "-q", otherLane);
    const registered = await resolver.plan({ intent: "share", laneId: "lane", projectRoot: other, outsideFolders: true });
    expect(registered.target.projectRoot).toBe(fs.realpathSync(other));
    expect(registered.options.map((option) => option.id)).toContain("appdrop");
    const mainFolder = new RegExp(`--project-root ${fs.realpathSync(other).replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`);
    await expect(resolver.plan({ intent: "share", laneId: "lane", projectRoot: otherLane, outsideFolders: true })).rejects.toThrow(mainFolder);
    await expect(resolver.plan({ intent: "ship", laneId: "lane", cwd: otherLane, outsideFolders: true })).rejects.toThrow(/not planned in its place/);
  });

  it("offers an Expo relay only for the App Store SDK and keeps JS tests off XCTest routes", async () => {
    const root = makeTempDir("apple-expo-plan-");
    fs.writeFileSync(path.join(root, "package.json"), JSON.stringify({ dependencies: { expo: "^54.0.0" }, devDependencies: { vitest: "4" } }));
    let appStoreSdk = 54;
    const resolver = createApplePlanResolver({
      projectId: "expo", projectRoot: root, resolveLaneRoot: async () => root, prefs: createApplePlanPrefsStore({ db: null }),
      probeHost: async () => ({ platform: "darwin", readiness: "ready" }),
      checkExpoGo: async ({ projectSdkMajor } = {}) => ({
        appStoreSdk, projectSdk: projectSdkMajor ?? null, compatible: appStoreSdk === projectSdkMajor,
        fromCache: true, offline: false, options: [], reason: "Project SDK 54 differs from App Store Expo Go SDK 55.",
      }),
    });
    const test = await resolver.plan({ intent: "test" });
    expect(test.block?.code).toBe("no_xctest_target");
    expect(test.facts.app.jsTestRunners).toContain("vitest");
    expect(test.options).toEqual([]);
    // A friend has no Expo Go: sharing is the install link or TestFlight.
    const share = await resolver.plan({ intent: "share", laneId: "mine" });
    expect(share.options[0]?.id).toBe("appdrop");
    expect(share.options.some((o) => o.id === "expo-go-phone")).toBe(false);
    appStoreSdk = 54;
    const unscoped = await resolver.plan({ intent: "my-iphone" });
    expect(unscoped.options.find((option) => option.id === "expo-go-phone")?.unavailable).toBe("Not set up yet");
    const phone = await resolver.plan({ intent: "my-iphone", laneId: "mine" });
    expect(phone.options.find((o) => o.id === "expo-go-phone")?.steps[0]?.argv).toEqual(["daex", "expo", "preview", "--phone", "--lane", "mine", "--text"]);
    expect(phone.chosen?.optionId).not.toBe("expo-go-phone");
    appStoreSdk++;
    const mismatch = await resolver.plan({ intent: "my-iphone", laneId: "mine", planId: phone.planId });
    expect(mismatch.stale?.code).toBe("plan_stale");
    // The App Store's Expo Go is ahead of this app: listed, not ready, with what it needs.
    expect(mismatch.options.find((o) => o.id === "expo-go-phone")?.unavailable).toBe("Needs an update");
    expect(mismatch.facts.app.expoGoPhysical).toMatchObject({ projectSdk: 54, appStoreSdk: 55, compatible: false });
    expect(mismatch.options.some((option) => option.id === "appdrop")).toBe(true);
  });

  it("reuses a remembered paid choice without a card only at the price the person agreed to", () => {
    const facts = baseFacts({ host: { ...baseFacts().host, platform: "win32", readiness: "windows" as never, machineName: "PC", xcodeVersion: null, iosSdkVersion: null, hasLaneSimulator: false, laneSimulatorUdid: null } });
    const first = resolveMobilePlan({ intent: "preview", facts });
    const cloud = first.options.find((option) => option.id === "cloud-iphone")!;
    expect(cloud.cost.requiresSpendConsent).toBe(true);
    const remember = (price: string | null) => {
      facts.preferences.resolved = { sim_target: { value: cloud.prefWrite!.value, source: "project-default", price } } as MobilePlanFacts["preferences"]["resolved"];
    };
    remember(applePlanPriceKey(cloud.cost));
    const same = resolveMobilePlan({ intent: "preview", facts });
    expect(same.mode).toBe("auto");
    expect(same.chosen).toEqual({ optionId: "cloud-iphone", source: "saved-pref" });
    // The price changed since they chose it: a new card, nothing chosen.
    facts.cloudIphone = { ...facts.cloudIphone, ratePerMin: 7, rateLabel: "7 credits/min" };
    const repriced = resolveMobilePlan({ intent: "preview", facts });
    expect(repriced.mode).toBe("ask");
    expect(repriced.chosen).toBeNull();
    expect(repriced.why).toMatch(/price/i);
    // A paid choice saved without a price (an older build) is never spent on its own.
    remember(null);
    const unpriced = resolveMobilePlan({ intent: "preview", facts });
    expect(unpriced.mode).toBe("ask");
    expect(unpriced.chosen).toBeNull();
    // An unknown rate is never "the same price", even twice in a row.
    facts.cloudIphone = { ...facts.cloudIphone, ratePerMin: null, rateLabel: null };
    const unknown = resolveMobilePlan({ intent: "preview", facts }).options.find((option) => option.id === "cloud-iphone")!;
    remember(applePlanPriceKey(unknown.cost));
    expect(resolveMobilePlan({ intent: "preview", facts }).chosen).toBeNull();
  });

  it("never sends to TestFlight on a remembered build place: each upload is the person's Send", () => {
    const facts = baseFacts();
    facts.app.bundleIdentifier = "com.acme.app";
    facts.app.release = { exportComplianceDeclared: true, appIconPresent: true };
    facts.asc.appRecord = "found";
    facts.preferences.resolved = { release_host: { value: "release-local-mac", source: "project-default" } } as MobilePlanFacts["preferences"]["resolved"];
    const ship = resolveMobilePlan({ intent: "ship", facts });
    expect(applePlanHasBlockers(ship)).toBe(false);
    expect(ship.mode).toBe("ask");
    expect(ship.chosen).toBeNull();
    expect(ship.options.find((option) => option.recommended)?.id).toBe("release-local-mac");
  });

  it("gives a repository's several apps to the agent, never to the person, and the card names the app it chose", async () => {
    const root = makeTempDir("apple-plan-two-apps-");
    // The same folder name twice: "ios" alone would not say which app the person approves.
    const apps = ["apps/ios", "packages/ios"];
    for (const app of apps) {
      fs.mkdirSync(path.join(root, app), { recursive: true });
      fs.writeFileSync(path.join(root, app, "package.json"), JSON.stringify({ dependencies: { expo: "^54.0.0" } }));
    }
    const db = await openFreshKvDb(path.join(root, "ade.db"), { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} } as Parameters<typeof openFreshKvDb>[1]);
    try {
      const prefs = createApplePlanPrefsStore({ db });
      // Ticked on an older build's "Which app should I work on?" card: it must not hide the other app.
      prefs.setPreference({ projectId: "two-apps", laneId: "lane", slot: "target_app", value: "apps/ios" }, { writer: "plan-ask-card" });
      const asked: string[] = [];
      const resolver = createApplePlanResolver({
        projectId: "two-apps", projectRoot: root, resolveLaneRoot: async () => root, prefs,
        probeHost: async () => ({ platform: "win32", readiness: "windows", machineName: "PC" }),
        probeCloudIphone: async () => ({ available: true, kindA: "ok", kindB: "ok", ratePerMin: 5, rateLabel: "5 credits/min", creditsLeft: 100, planRulesId: "paid", slotHolder: null, humanHoldActive: false, reason: null }),
        requestChatInput: async (req) => {
          asked.push(req.questions?.[0]?.question ?? "");
          return { decision: "decline", answers: {}, responseText: null };
        },
      });
      const request = { laneId: "lane", chatSessionId: "chat", ask: true, cwd: root };
      for (const intent of ["preview", "test", "my-iphone", "share", "ship"] as const) {
        const plan = await resolver.plan({ ...request, intent });
        expect(plan).toMatchObject({ mode: "block", chosen: null, block: { code: "several_apps" } });
        expect(plan.options.map((option) => option.steps[0]?.argv)).toEqual(apps.map((app) =>
          ["daex", "apple", "plan", intent, "--lane", "lane", "--path", app, "--ask", "--text"]));
      }
      expect(asked).toEqual([]);
      await resolver.plan({ ...request, intent: "preview", path: "packages/ios" });
      expect(asked).toHaveLength(1);
      expect(asked[0]).toContain("packages/ios");
    } finally {
      db.close();
    }
  });

  it("a card replaced while its answer is being checked saves nothing", async () => {
    const app = makeTempDir("apple-plan-replaced-");
    fs.writeFileSync(path.join(app, "package.json"), JSON.stringify({ dependencies: { expo: "^54.0.0" } }));
    const db = await openFreshKvDb(path.join(app, "ade.db"), { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} } as Parameters<typeof openFreshKvDb>[1]);
    try {
      const prefs = createApplePlanPrefsStore({ db });
      const gate: { release: (() => void) | null } = { release: null };
      let slowProbe = false;
      let probesSinceSlow = 0;
      let checking: Promise<unknown> | null = null;
      let firstCard = true;
      const resolver = createApplePlanResolver({
        projectId: "replaced", projectRoot: app, resolveLaneRoot: async () => app, prefs,
        probeHost: async () => ({ platform: "win32", readiness: "windows", machineName: "PC" }),
        probeFleet: async () => [],
        probeCloudIphone: async () => {
          // The answer's own live check (after its fresh re-plan) is the slow one.
          if (slowProbe && ++probesSinceSlow === 2) await new Promise<void>((resolve) => { gate.release = resolve; });
          return { available: true, kindA: "ok", kindB: "ok", ratePerMin: 5, rateLabel: "5 credits/min", creditsLeft: 100, planRulesId: "paid", slotHolder: null, humanHoldActive: false, reason: null };
        },
        requestChatInput: async (req) => {
          if (!firstCard) return { decision: "decline", answers: {}, responseText: null };
          firstCard = false;
          // The person picks the cloud iPhone and ticks "Use this next time"; the live check is slow.
          slowProbe = true;
          checking = Promise.resolve(req.beforeAccept?.({
            [APPLE_PLAN_OPTION_QUESTION_ID]: ["cloud-iphone"],
            [APPLE_PLAN_REMEMBER_QUESTION_ID]: ["lane"],
            [APPLE_PLAN_SPEND_CONFIRM_QUESTION_ID]: [APPLE_PLAN_SPEND_CONFIRM_VALUE],
          })).then(() => "accepted", (error: Error) => error.message);
          return await new Promise((resolve) => req.signal?.addEventListener("abort", () => resolve({ decision: "cancel", answers: {}, responseText: null })));
        },
      });
      const first = resolver.plan({ intent: "preview", ask: true, laneId: "lane", chatSessionId: "chat-r", timeoutMs: 1_000 });
      await expect(first).resolves.toMatchObject({ answerWait: { state: "waiting" } });
      while (!gate.release) await new Promise((resolve) => setImmediate(resolve));
      // A newer question from the same chat replaces the card mid-check.
      const second = resolver.plan({ intent: "my-iphone", ask: true, laneId: "lane", chatSessionId: "chat-r", timeoutMs: 1_000 });
      await second;
      gate.release();
      await expect(checking).resolves.toMatch(/replaced/);
      expect(prefs.getPreferences({ projectId: "replaced", laneId: "lane", chatIosOverride: null }).resolved.sim_target).toBeUndefined();
    } finally {
      db.close();
    }
  });

  it("never accepts an upload while a readiness line is open, and takes a fix as a one-change answer", async () => {
    const app = makeTempDir("apple-plan-ship-ready-");
    fs.writeFileSync(path.join(app, "package.json"), JSON.stringify({ dependencies: { expo: "^54.0.0" } }));
    fs.writeFileSync(path.join(app, "app.json"), JSON.stringify({ expo: { name: "Notes", ios: { bundleIdentifier: "com.example.notes" } } }));
    const attempts: Array<{ id: string; accepted: boolean; error?: string }> = [];
    const resolver = createApplePlanResolver({
      projectId: "ship-ready", projectRoot: app, resolveLaneRoot: async () => app, prefs: createApplePlanPrefsStore({ db: null }),
      probeHost: async () => ({ platform: "darwin", readiness: "ready", machineName: "Mac Studio", xcodeVersion: "27.1", iosSdkVersion: "27.1" }),
      probeFleet: async () => [],
      probeAsc: async () => baseFacts().asc,
      requestChatInput: async (req) => {
        const card = req.providerMetadata?.applePlanChoice as { options: Array<{ id: string; fix?: boolean }>; checklist?: Array<{ ok: boolean; fixOptionId?: string }> };
        const tryAnswer = async (id: string) => {
          try {
            await req.beforeAccept?.({ [APPLE_PLAN_OPTION_QUESTION_ID]: [id] });
            attempts.push({ id, accepted: true });
          } catch (error) {
            attempts.push({ id, accepted: false, error: (error as Error).message });
          }
        };
        for (const option of card.options.filter((o) => !o.fix)) await tryAnswer(option.id);
        const fixId = card.checklist?.find((check) => !check.ok && check.fixOptionId)?.fixOptionId;
        await tryAnswer(fixId!);
        return { decision: "accept", answers: { [APPLE_PLAN_OPTION_QUESTION_ID]: [fixId!] }, responseText: null };
      },
    });
    const plan = await resolver.plan({ intent: "ship", ask: true, laneId: "lane", chatSessionId: "chat-ship" });
    const uploads = attempts.filter((attempt) => attempt.id.startsWith("release-"));
    expect(uploads.length).toBeGreaterThan(0);
    expect(uploads.every((attempt) => !attempt.accepted)).toBe(true);
    expect(attempts.at(-1)).toMatchObject({ id: "fix-bundle-id", accepted: true });
    // The fix's steps never upload.
    const fix = plan.options.find((option) => option.id === plan.chosen?.optionId);
    expect(fix?.fixes).toBe("bundle-id");
    expect(fix?.steps.flatMap((step) => step.argv)).not.toContain("release");
  });

  it("runs local ready Mac automatically at $0 with argv steps", () => {
    const plan = resolveMobilePlan({ intent: "preview", facts: baseFacts() });
    expect(plan.mode).toBe("auto");
    expect(plan.chosen?.optionId).toBe("local-mac");
    expect(plan.chosen?.source).toBe("auto");
    expect(plan.fallbackOptionId).toBe("local-mac");
    expect(plan.options[0]?.cost.kind).toBe("free");
    expect(plan.options[0]?.steps[0]?.argv).toEqual(["daex", "apple", "launch", "--here", "--open-drawer", "--text"]);
  });

  it("classifies non-ready local Mac states accurately instead of treating them as ready", () => {
    expect(
      classifyMacReadiness({
        developerDir: "/Library/Developer/CommandLineTools",
        xcodeVersion: null,
        xcodeStderr: "xcode-select: error: tool 'xcodebuild' requires Xcode",
        firstLaunchOk: false,
        iosRuntimeCount: 0,
        minXcodeVersion: null,
      }).readiness,
    ).toBe("xcode-select->CLT");

    expect(
      classifyMacReadiness({
        developerDir: "/Applications/Xcode.app/Contents/Developer",
        xcodeVersion: "27.1",
        xcodeStderr: "Agreeing to the Xcode/Apple SDKs license requires admin privileges",
        firstLaunchOk: false,
        iosRuntimeCount: 1,
        minXcodeVersion: null,
      }).readiness,
    ).toBe("license-unaccepted");

    expect(
      classifyMacReadiness({
        developerDir: "/Applications/Xcode.app/Contents/Developer",
        xcodeVersion: "27.1",
        xcodeStderr: "",
        firstLaunchOk: false,
        iosRuntimeCount: 1,
        minXcodeVersion: null,
      }).readiness,
    ).toBe("first-launch-needed");

    expect(
      classifyMacReadiness({
        developerDir: "/Applications/Xcode.app/Contents/Developer",
        xcodeVersion: "27.1",
        xcodeStderr: "",
        firstLaunchOk: true,
        iosRuntimeCount: 0,
        minXcodeVersion: null,
      }).readiness,
    ).toBe("no-runtime");

    expect(
      classifyMacReadiness({
        developerDir: "/Applications/Xcode.app/Contents/Developer",
        xcodeVersion: "16.0",
        xcodeStderr: "",
        firstLaunchOk: true,
        iosRuntimeCount: 1,
        minXcodeVersion: "26.0",
      }).readiness,
    ).toBe("xcode-too-old");
  });

  it("auto-selects a single free online peer Mac over paid Cloud iPhone on Windows/Linux", () => {
    const peers = rankPeerMacs(
      [{ machineKey: "studio", name: "Mac Studio", online: true, sameLan: true, xcodeVersion: "27.1" }],
      null,
    );
    const plan = resolveMobilePlan({
      intent: "preview",
      facts: baseFacts({
        host: {
          readiness: "windows",
          platform: "win32",
          isCloudHost: false,
          asleepCloudLinux: false,
          machineKey: "win-1",
          machineName: "WinPC",
          xcodeVersion: null,
          iosSdkVersion: null,
          hasLaneSimulator: false,
          laneSimulatorUdid: null,
          detail: "Windows cannot run the iOS Simulator locally.",
        },
        fleet: { ageMs: 120, stale: false, peers },
      }),
    });
    expect(plan.mode).toBe("auto");
    expect(plan.chosen?.optionId).toBe("peer-mac:studio");
    expect(plan.fallbackOptionId).toBe("peer-mac:studio");
  });

  it("ranks multiple Macs smartly, treats personal asleep Macs as offline, and asks cleanly", () => {
    const rawPeers: RawPeerMacFact[] = [
      { machineKey: "asleep-mbp", name: "Asleep MacBook", online: false, isCloudMac: false },
      { machineKey: "macbook", name: "MacBook Air", online: true, sameLan: true, xcodeVersion: "27.1", daexVersion: "1.2.140" },
      { machineKey: "studio", name: "Mac Studio", online: true, sameLan: true, xcodeVersion: "27.1", daexVersion: "1.2.144" },
      { machineKey: "sim-holder", name: "Mac mini", online: true, holdsLaneSim: true, xcodeVersion: "27.1" },
      { machineKey: "cloud-mac", name: "DAEX Cloud Mac", online: false, isCloudMac: true, sleeping: true, ratePerMin: 2 },
    ];
    const ranked = rankPeerMacs(rawPeers, "26.0");
    const facts = baseFacts({ fleet: { peers: ranked, ageMs: 10, stale: false } });
    const preset = (targetPreference: string) => resolveMobilePlan({ intent: "preview", facts, targetPreference });
    expect(preset("Mac Studio")).toMatchObject({ mode: "auto", chosen: { optionId: "peer-mac:studio" } });
    expect(preset("here")).toMatchObject({ mode: "auto", chosen: { optionId: "local-mac" } });
    for (const name of ["cloud", "DAEX Cloud Mac", "Asleep MacBook", "unknown"]) {
      expect(preset(name)).toMatchObject({ mode: "ask", chosen: null, fallbackOptionId: "stop" });
    }

    const multi = resolveMobilePlan({ intent: "preview", ask: true, targetPreference: "Mac Studio", facts: {
      ...facts, app: { ...facts.app, stack: "monorepo-multi-target", candidateTargets: ["A", "B"].map((name) => ({ name, path: name, stack: facts.app.stack })) },
    } });
    expect(multi.targetPreference).toBe("Mac Studio");
    expect(multi.options.map((o) => o.steps[0]?.argv.slice(-6))).toEqual(["A", "B"].map((name) =>
      ["--path", name, "--target", "Mac Studio", "--ask", "--text"]));
    expect(ranked[0]?.machineKey).toBe("sim-holder");
    expect(ranked[1]?.machineKey).toBe("studio");
    expect(ranked[2]?.machineKey).toBe("macbook");
    const asleep = ranked.find((p) => p.machineKey === "asleep-mbp");
    expect(asleep?.asleepPersonalMac).toBe(true);
    expect(asleep?.wakeable).toBe(false);
    const cloudMac = ranked.find((p) => p.machineKey === "cloud-mac");
    expect(cloudMac?.wakeable).toBe(true);
    expect(cloudMac?.billingNote).toContain("credits");

    const plan = resolveMobilePlan({
      intent: "preview",
      facts: baseFacts({
        host: {
          readiness: "linux",
          platform: "linux",
          isCloudHost: false,
          asleepCloudLinux: false,
          machineKey: "lin-1",
          machineName: "Linux",
          xcodeVersion: null,
          iosSdkVersion: null,
          hasLaneSimulator: false,
          laneSimulatorUdid: null,
          detail: null,
        },
        fleet: { ageMs: 50, stale: false, peers: ranked },
      }),
    });

    expect(plan.mode).toBe("ask");
    expect(plan.options[0]?.id).toBe("peer-mac:sim-holder");
    expect(plan.options[0]?.recommended).toBe(true);
    // An asleep Mac stays on the card, not ready, with what it needs.
    const asleepOption = plan.options.find((o) => o.id === "peer-mac:asleep-mbp");
    expect(asleepOption?.unavailable).toBe("Asleep");
    expect(asleepOption?.setup?.length).toBeGreaterThan(0);
    expect(asleepOption?.recommended).toBe(false);
  });

  it("NEVER auto-spends Cloud credits when a saved free Mac goes offline, and auto-switches ONLY to an equal-or-cheaper free option", () => {
    const savedPref = {
      projectId: "p1",
      laneId: "lane-1",
      slot: "sim_target" as const,
      value: "peer-mac:studio",
      label: "Mac Studio",
      updatedAt: "2026-12-11T00:00:00.000Z",
      updatedBy: "device-picker" as const,
    };

    // Case A: Saved Mac Studio is offline, ONLY Cloud iPhone remains -> MUST ask, NEVER auto-spend!
    const onlyCloudPlan = resolveMobilePlan({
      intent: "preview",
      facts: baseFacts({
        host: {
          readiness: "windows",
          platform: "win32",
          isCloudHost: false,
          asleepCloudLinux: false,
          machineKey: "win-1",
          machineName: "WinPC",
          xcodeVersion: null,
          iosSdkVersion: null,
          hasLaneSimulator: false,
          laneSimulatorUdid: null,
          detail: null,
        },
        fleet: {
          ageMs: 100,
          stale: false,
          peers: rankPeerMacs([{ machineKey: "studio", name: "Mac Studio", online: false }], null),
        },
        preferences: {
          chatOverride: { ios: null },
          laneDefaults: { sim_target: savedPref },
          projectDefaults: {},
          resolved: { sim_target: { value: "peer-mac:studio", source: "lane-default" } },
          offlineFallbackNotice: null,
        },
        spendConsent: {
          // Even if spend consent exists, offline saved FREE Mac must NOT silently start spending!
          active: true,
          scope: "lane",
          resource: "cloud_iphone",
          capMinutesPerDay: 60,
          usedMinutesToday: 0,
          withinCap: true,
          expiresAt: null,
          expired: false,
        },
      }),
    });

    expect(onlyCloudPlan.mode).toBe("ask");
    expect(onlyCloudPlan.chosen).toBeNull();
    expect(onlyCloudPlan.facts.preferences.offlineFallbackNotice).toBe("Mac Studio is offline.");
    expect(onlyCloudPlan.fallbackOptionId).toBe("stop");

    // Case B: Saved Mac Studio is offline, another FREE Mac (MacBook Pro) is online -> auto-switch to free Mac!
    const otherFreePlan = resolveMobilePlan({
      intent: "preview",
      facts: baseFacts({
        host: {
          readiness: "windows",
          platform: "win32",
          isCloudHost: false,
          asleepCloudLinux: false,
          machineKey: "win-1",
          machineName: "WinPC",
          xcodeVersion: null,
          iosSdkVersion: null,
          hasLaneSimulator: false,
          laneSimulatorUdid: null,
          detail: null,
        },
        fleet: {
          ageMs: 100,
          stale: false,
          peers: rankPeerMacs([
            { machineKey: "studio", name: "Mac Studio", online: false },
            { machineKey: "mbp", name: "MacBook Pro", online: true },
          ], null),
        },
        preferences: {
          chatOverride: { ios: null },
          laneDefaults: { sim_target: savedPref },
          projectDefaults: {},
          resolved: { sim_target: { value: "peer-mac:studio", source: "lane-default" } },
          offlineFallbackNotice: null,
        },
      }),
    });

    expect(otherFreePlan.mode).toBe("auto");
    expect(otherFreePlan.chosen?.optionId).toBe("peer-mac:mbp");
    expect(otherFreePlan.facts.preferences.offlineFallbackNotice).toBe("Mac Studio is offline.");
  });

  it("NEVER offers Cloud iPhone takeover while a human holds the phone", () => {
    const plan = resolveMobilePlan({
      intent: "preview",
      targetPreference: "cloud",
      facts: baseFacts({
        host: {
          readiness: "windows",
          platform: "win32",
          isCloudHost: false,
          asleepCloudLinux: false,
          machineKey: "win-1",
          machineName: "WinPC",
          xcodeVersion: null,
          iosSdkVersion: null,
          hasLaneSimulator: false,
          laneSimulatorUdid: null,
          detail: null,
        },
        cloudIphone: {
          ageMs: 0,
          stale: false,
          available: true,
          kindA: "ok",
          kindB: "ok",
          ratePerMin: 5,
          rateLabel: "5 credits/min",
          creditsLeft: 100,
          planRulesId: "paid",
          slotHolder: { chatSessionId: "other-chat", machineName: "Mac", active: true },
          humanHoldActive: true,
          reason: null,
        },
      }),
    });

    // Nothing to run yet: the card still posts, the phone "In use", with Check again. Never taken over.
    expect(plan.mode).toBe("ask");
    expect(plan.options.find((o) => o.id === "cloud-iphone")?.unavailable).toBe("In use");
    expect(plan.options.filter((o) => !o.unavailable).map((o) => o.id)).toEqual(["check-again"]);
    expect(plan.options.find((o) => o.id === "check-again")?.steps[0]?.argv.slice(-3)).toEqual(["--target", "cloud", "--ask"]);
    expect(plan.chosen).toBeFalsy();
  });

  it("enforces Free plan Kind A vs Kind B and iPhone/iPad platform restrictions", () => {
    const winHost = {
      readiness: "windows" as const,
      platform: "win32" as const,
      isCloudHost: false,
      asleepCloudLinux: false,
      machineKey: "win-1",
      machineName: "WinPC",
      xcodeVersion: null,
      iosSdkVersion: null,
      hasLaneSimulator: false,
      laneSimulatorUdid: null,
      detail: null,
    };
    const freeCloud = {
      ageMs: 0,
      stale: false,
      available: true,
      kindA: "ok" as const,
      kindB: "plan-refused" as const,
      ratePerMin: 5,
      rateLabel: "5 credits/min",
      creditsLeft: 20,
      planRulesId: "free" as const,
      slotHolder: null,
      humanHoldActive: false,
      reason: null,
    };

    // Free plan + expo-go-compatible -> Kind A allowed (with ask)
    const expoGoPlan = resolveMobilePlan({
      intent: "preview",
      facts: baseFacts({
        host: winHost,
        cloudIphone: freeCloud,
        app: { ...baseFacts().app, stack: "expo-go-compatible", platformTargets: ["ios"] },
      }),
    });
    expect(expoGoPlan.mode).toBe("ask");
    expect(expoGoPlan.options.some((o) => o.id === "cloud-iphone")).toBe(true);
    expect(expoGoPlan.fallbackOptionId).toBe("stop");

    // Free plan + native-expo -> Kind B refused: a setup-only card, never a pick
    const nativePlan = resolveMobilePlan({
      intent: "preview",
      facts: baseFacts({
        host: winHost,
        cloudIphone: freeCloud,
        app: { ...baseFacts().app, stack: "native-expo", platformTargets: ["ios"] },
      }),
    });
    expect(nativePlan.mode).toBe("ask");
    expect(nativePlan.options.find((o) => o.id === "cloud-iphone")?.unavailable).toBe("Needs a paid plan");
    expect(nativePlan.options.filter((o) => !o.unavailable).map((o) => o.id)).toEqual(["check-again"]);

    // Paid plan + watchOS-only app -> Cloud iPhone ineligible
    const watchPlan = resolveMobilePlan({
      intent: "preview",
      facts: baseFacts({
        host: winHost,
        app: { ...baseFacts().app, stack: "swiftui-xcode", platformTargets: ["watchos"] },
      }),
    });
    expect(watchPlan.mode).toBe("block");
    expect(watchPlan.block?.code).toBe("platform_requires_mac");
  });

  it("ensures headless fallbackOptionId NEVER quietly spends credits", () => {
    const plan = resolveMobilePlan({
      intent: "preview",
      facts: baseFacts({
        host: {
          readiness: "linux",
          platform: "linux",
          isCloudHost: false,
          asleepCloudLinux: false,
          machineKey: "lin-1",
          machineName: "Linux",
          xcodeVersion: null,
          iosSdkVersion: null,
          hasLaneSimulator: false,
          laneSimulatorUdid: null,
          detail: null,
        },
        surface: { kind: "headless", interactive: false, chatSessionId: null },
      }),
    });
    expect(plan.mode).toBe("ask");
    expect(plan.fallbackOptionId).toBe("stop");
    expect(plan.chosen).toEqual({ optionId: "stop", source: "headless-fallback" });
  });

  it("flags plan_stale when --plan <planId> no longer matches current facts and omits relaunch links from share", () => {
    const initial = resolveMobilePlan({ intent: "share", facts: baseFacts() });
    expect(JSON.stringify(initial)).not.toContain("relaunch");

    const updated = resolveMobilePlan({
      intent: "share",
      facts: baseFacts({ asc: { ...baseFacts().asc, connected: false } }),
      requestedPlanId: initial.planId,
    });
    expect(updated.stale?.code).toBe("plan_stale");
    expect(updated.stale?.requestedPlanId).toBe(initial.planId);
    expect(updated.planId).not.toBe(initial.planId);
  });

  it("reports asleep Cloud Linux host cleanly without waking", () => {
    const plan = resolveMobilePlan({
      intent: "preview",
      facts: baseFacts({
        host: {
          readiness: "cloud-linux",
          platform: "linux",
          isCloudHost: true,
          asleepCloudLinux: true,
          machineKey: "cloud-lin-1",
          machineName: "Cloud Box",
          xcodeVersion: null,
          iosSdkVersion: null,
          hasLaneSimulator: false,
          laneSimulatorUdid: null,
          detail: null,
        },
      }),
    });
    expect(plan.mode).toBe("block");
    expect(plan.block?.code).toBe("cloud_host_asleep");
  });
});

describe("applePlanAppDetect: IAP, Push, Widgets, dynamic app.config.ts, monorepo", () => {
  it("detects IAP dependencies (without entitlements), Push, Widgets, App Groups, iCloud, eas.json, and Matchfile", async () => {
    const dir = makeTempDir("apple-plan-detect-");
    fs.writeFileSync(
      path.join(dir, "package.json"),
      JSON.stringify({
        name: "shop-app",
        dependencies: {
          expo: "~54.0.0",
          "react-native-iap": "^12.0.0",
          "expo-apple-targets": "^2.0.0",
          "expo-notifications": "^0.29.0",
        },
      }),
    );
    fs.writeFileSync(path.join(dir, "eas.json"), "{}");
    fs.mkdirSync(path.join(dir, "fastlane"), { recursive: true });
    fs.writeFileSync(path.join(dir, "fastlane", "Matchfile"), "git_url('https://example.com')");
    fs.writeFileSync(
      path.join(dir, "App.entitlements"),
      "<plist><dict><key>com.apple.security.application-groups</key><array><string>group.com.example</string></array><key>com.apple.developer.icloud-services</key><array/></dict></plist>",
    );

    const app = await detectAppleAppFact({ rootPath: dir });
    expect(app.stack).toBe("native-expo");
    expect(app.capabilities.iap).toBe(true);
    expect(app.capabilities.push).toBe(true);
    expect(app.capabilities.widgets).toBe(true);
    expect(app.capabilities.appGroups).toBe(true);
    expect(app.capabilities.icloud).toBe(true);
    expect(app.existingTooling.easJson).toBe(true);
    expect(app.existingTooling.matchfile).toBe(true);
  });

  it("marks dynamic app.config.ts as unknown when node_modules is absent, and introspects when present", async () => {
    const dir = makeTempDir("apple-plan-dyn-");
    fs.writeFileSync(path.join(dir, "package.json"), JSON.stringify({ dependencies: { expo: "^54.0.0" } }));
    fs.writeFileSync(path.join(dir, "app.config.ts"), "export default () => ({ name: process.env.APP_NAME });");

    const introspector = vi.fn(async () => ({
      bundleIdentifier: "com.acme.dynamic",
      plugins: ["expo-notifications"],
      entitlements: { "aps-environment": "production" },
      supportsTablet: true,
    }));

    const withoutModules = await detectAppleAppFact({ rootPath: dir, introspectDynamicConfig: introspector });
    expect(withoutModules.dynamicConfigState).toBe("unknown");
    expect(introspector).not.toHaveBeenCalled();

    fs.mkdirSync(path.join(dir, "node_modules"), { recursive: true });
    const withModules = await detectAppleAppFact({ rootPath: dir, introspectDynamicConfig: introspector });
    expect(withModules.dynamicConfigState).toBe("introspected");
    expect(withModules.bundleIdentifier).toBe("com.acme.dynamic");
    expect(withModules.capabilities.push).toBe(true);
    expect(withModules.platformTargets).toContain("ipados");
  });
});

describe("applePlanPrefs synced CRR table, precedence, agent write block, and --ask card", () => {
  it("enforces chat > lane > project precedence, blocks agent writes, and persists human card picks", async () => {
    const dir = makeTempDir("apple-plan-db-");
    const db = await openFreshKvDb(path.join(dir, "ade.db"), {
      debug: () => {},
      info: () => {},
      warn: () => {},
      error: () => {},
    } as Parameters<typeof openFreshKvDb>[1]);
    try {
      const store = createApplePlanPrefsStore({ db });

      // Agent writes MUST be refused
      expect(() =>
        store.setPreference(
          { projectId: "proj-1", laneId: "lane-1", slot: "sim_target", value: "cloud-iphone" },
          { writer: "device-picker", agentCaller: true },
        ),
      ).toThrow(ApplePlanPreferenceWriteDeniedError);

      expect(() =>
        store.setSpendConsent(
          { projectId: "proj-1", laneId: "lane-1", resource: "cloud_iphone", capMinutesPerDay: 60 },
          { writer: "plan-ask-card", agentCaller: true },
        ),
      ).toThrow(ApplePlanPreferenceWriteDeniedError);

      // Human writes succeed and honor chat > lane > project precedence
      store.setPreference(
        { projectId: "proj-1", laneId: null, slot: "sim_target", value: "peer-mac:proj-mac", label: "Project Mac" },
        { writer: "device-picker" },
      );
      expect(store.getPreferences({ projectId: "proj-1", laneId: "lane-1" }).resolved.sim_target).toEqual({
        value: "peer-mac:proj-mac",
        source: "project-default",
        label: "Project Mac",
      });

      store.setPreference(
        { projectId: "proj-1", laneId: "lane-1", slot: "sim_target", value: "peer-mac:lane-mac", label: "Lane Mac" },
        { writer: "question-card" },
      );
      expect(store.getPreferences({ projectId: "proj-1", laneId: "lane-1" }).resolved.sim_target).toEqual({
        value: "peer-mac:lane-mac",
        source: "lane-default",
        label: "Lane Mac",
      });

      expect(
        store.getPreferences({ projectId: "proj-1", laneId: "lane-1", chatIosOverride: "ios@cloud" }).resolved.sim_target,
      ).toEqual({
        value: "ios@cloud",
        source: "chat-override",
        label: null,
      });

      // Spend consent expiry and cap enforcement
      store.setSpendConsent(
        {
          projectId: "proj-1",
          laneId: "lane-1",
          resource: "cloud_iphone",
          capMinutesPerDay: 30,
          expiresAt: "2020-01-01T00:00:00.000Z",
        },
        { writer: "plan-ask-card" },
      );
      const expired = store.getSpendConsent({ projectId: "proj-1", laneId: "lane-1", resource: "cloud_iphone" });
      expect(expired.active).toBe(false);
      expect(expired.expired).toBe(true);

      // End-to-end --ask flow: the card is user-only; a credit pick needs its own payment answer
      const appDir = makeTempDir("apple-plan-ask-app-");
      fs.writeFileSync(path.join(appDir, "package.json"), JSON.stringify({ dependencies: { expo: "^54.0.0" } }));
      const cloudFact = async (): Promise<RawCloudIphoneFact> => ({
        available: true,
        kindA: "ok",
        kindB: "ok",
        ratePerMin: 5,
        rateLabel: "5 credits/min",
        creditsLeft: 80,
        planRulesId: "paid",
        slotHolder: null,
        humanHoldActive: false,
        usedMinutesToday: 0,
        reason: null,
      });

      let seenMetadata: Record<string, unknown> | undefined;
      let overrideSet = false;
      const resolver = createApplePlanResolver({
        projectId: "proj-2",
        projectRoot: appDir,
        resolveLaneRoot: async () => appDir,
        prefs: store,
        probeHost: async () => ({ platform: "win32", readiness: "windows", machineName: "WinPC" }),
        probeFleet: async () => [],
        probeCloudIphone: cloudFact,
        setChatIosOverride: () => { overrideSet = true; },
        requestChatInput: async (req) => {
          seenMetadata = req.providerMetadata;
          // Remembering alone never pays: without the payment answer the card stays open.
          await expect(req.beforeAccept?.({
            [APPLE_PLAN_OPTION_QUESTION_ID]: ["cloud-iphone"],
            [APPLE_PLAN_REMEMBER_QUESTION_ID]: ["lane"],
          })).rejects.toThrow(/Confirm the credit cost/);
          const answers = {
            [APPLE_PLAN_OPTION_QUESTION_ID]: ["cloud-iphone"],
            [APPLE_PLAN_REMEMBER_QUESTION_ID]: ["lane"],
            [APPLE_PLAN_SPEND_CONFIRM_QUESTION_ID]: [APPLE_PLAN_SPEND_CONFIRM_VALUE],
          };
          await req.beforeAccept?.(answers);
          return { decision: "accept", answers, responseText: null };
        },
      });

      const asked = await resolver.plan({
        intent: "preview",
        ask: true,
        laneId: "lane-2",
        chatSessionId: "chat-2",
      });

      expect(isUserOnlyConsentCard(seenMetadata)).toBe(true);
      // Card metadata must contain zero internal jargon
      const cardJson = JSON.stringify(seenMetadata ?? {});
      expect(cardJson).not.toMatch(/\bKind A\b|\bKind B\b|\bNoMac\b|\bRevyl\b/i);
      expect(asked.chosen).toEqual({
        optionId: "cloud-iphone",
        source: "user-card",
        remembered: true,
        creditsConfirmed: true,
      });
      // A credit destination never becomes the chat's automatic device.
      expect(overrideSet).toBe(false);

      // A remembered paid choice is reused without a card, at the price the
      // person agreed to; any other price is a new question on a new card.
      const followUp = await resolver.plan({ intent: "preview", ask: false, laneId: "lane-2", chatSessionId: "chat-2" });
      expect(followUp.mode).toBe("auto");
      expect(followUp.chosen).toMatchObject({ optionId: "cloud-iphone", source: "saved-pref" });

      // A card nobody answers within the wait is NOT a refusal: it stays open,
      // the agent is told to pick nothing and end its turn, and a later pick
      // reaches it as a message naming the command that reads it.
      let answerLater: ((value: { decision: string; answers: Record<string, string[]>; responseText: null }) => void) | null = null;
      let cardsShown = 0;
      let cardTimeout = 0;
      let heard: ((text: string) => void) | null = null;
      const nextTold = () => new Promise<string>((resolve) => { heard = resolve; });
      const waitResolver = createApplePlanResolver({
        projectId: "proj-wait",
        projectRoot: appDir,
        resolveLaneRoot: async () => appDir,
        prefs: store,
        probeHost: async () => ({ platform: "win32", readiness: "windows", machineName: "WinPC" }),
        probeFleet: async () => [],
        probeCloudIphone: cloudFact,
        tellAgent: async (_chat, text) => { heard?.(text); },
        requestChatInput: async (req) => {
          cardsShown += 1;
          cardTimeout = req.timeoutMs ?? 0;
          const answers = {
            [APPLE_PLAN_OPTION_QUESTION_ID]: ["cloud-iphone"],
            [APPLE_PLAN_REMEMBER_QUESTION_ID]: ["once"],
            [APPLE_PLAN_SPEND_CONFIRM_QUESTION_ID]: [APPLE_PLAN_SPEND_CONFIRM_VALUE],
          };
          return await new Promise((resolve) => {
            answerLater = (value) => { void Promise.resolve(req.beforeAccept?.(answers)).then(() => resolve(value)); };
          });
        },
      });
      const waitArgs = { intent: "preview" as const, ask: true, laneId: "lane-wait", chatSessionId: "chat-wait", timeoutMs: 1_000 };
      const noAnswer = await waitResolver.plan(waitArgs);
      expect(noAnswer.answerWait?.state).toBe("waiting");
      expect(noAnswer.answerWait?.message).toContain("End your turn");
      expect(noAnswer.chosen).toBeNull();
      // The card outlives the CLI's one-second wait.
      expect(cardTimeout).toBeGreaterThanOrEqual(30 * 60_000);
      const rerun = waitResolver.plan(waitArgs);
      answerLater!({ decision: "accept", answers: { [APPLE_PLAN_OPTION_QUESTION_ID]: ["cloud-iphone"] }, responseText: null });
      const later = await rerun;
      expect(cardsShown).toBe(1);
      expect(later.answerWait ?? null).toBeNull();
      expect(later.chosen).toMatchObject({ optionId: "cloud-iphone", source: "user-card", remembered: false, creditsConfirmed: true });
      // Not remembered: the next run asks again.
      const again = await waitResolver.plan(waitArgs);
      expect(cardsShown).toBe(2);
      expect(again.chosen).toBeNull();
      expect(again.answerWait?.state).toBe("waiting");
      // A pick made after the agent ended its turn wakes it with the command,
      // and that command reads the pick without a new card.
      const toldLate = nextTold();
      answerLater!({ decision: "accept", answers: { [APPLE_PLAN_OPTION_QUESTION_ID]: ["cloud-iphone"] }, responseText: null });
      const notice = await toldLate;
      expect(notice).toContain("DAEX Cloud iPhone");
      expect(notice).toMatch(/Run `[^`]*apple plan preview[^`]*--ask`/);
      const afterLate = await waitResolver.plan(waitArgs);
      expect(cardsShown).toBe(2);
      expect(afterLate.chosen).toMatchObject({ optionId: "cloud-iphone", source: "user-card", creditsConfirmed: true });

      // A new lane simulator's model: asked once on the card when the project
      // has none, saved per project by the person only, checked at answer time.
      expect(() => store.setPreference(
        { projectId: "proj-sim", laneId: null, slot: "sim_model", value: "com.apple.CoreSimulator.SimDeviceType.iPhone-18-Pro" },
        { writer: "settings", agentCaller: true },
      )).toThrow(ApplePlanPreferenceWriteDeniedError);
      const PRO = { identifier: "com.apple.CoreSimulator.SimDeviceType.iPhone-18-Pro", name: "iPhone 18 Pro", family: "iphone" as const };
      const DUO = { identifier: "com.apple.CoreSimulator.SimDeviceType.iPhone-Duo", name: "iPhone Duo", family: "iphone" as const };
      const AIR = { identifier: "com.apple.CoreSimulator.SimDeviceType.iPad-Air", name: "iPad Air", family: "ipad" as const };
      const models = {
        runtimes: [
          { identifier: "com.apple.CoreSimulator.SimRuntime.iOS-27-2", name: "iOS 27.2", version: "27.2", platform: "iOS", deviceTypes: [DUO] },
          { identifier: "com.apple.CoreSimulator.SimRuntime.iOS-27-0", name: "iOS 27.0", version: "27.0", platform: "iOS", deviceTypes: [AIR, PRO] },
        ],
        lastDeviceType: null as string | null,
      };
      let modelAnswer: string | null = "com.apple.CoreSimulator.SimDeviceType.iPhone-Gone";
      const simCards: Array<ReturnType<typeof readApplePlanCard>> = [];
      const receipts: string[] = [];
      const simResolver = createApplePlanResolver({
        projectId: "proj-sim",
        projectRoot: appDir,
        resolveLaneRoot: async () => appDir,
        prefs: store,
        probeHost: async () => ({ platform: "darwin", readiness: "ready", machineName: "Studio", xcodeVersion: "27.0" }),
        probeFleet: async () => [],
        checkExpoGo: async () => { throw new Error("offline"); },
        readSimulatorModels: async () => models,
        recordChoiceReceipt: (_chat, receipt) => { receipts.push(receipt.title); },
        requestChatInput: async (req) => {
          simCards.push(readApplePlanCard({ providerMetadata: req.providerMetadata }));
          const answers = { [APPLE_PLAN_OPTION_QUESTION_ID]: ["local-mac"], ...(modelAnswer ? { [APPLE_PLAN_SIM_MODEL_QUESTION_ID]: [modelAnswer] } : {}) };
          await req.beforeAccept?.(answers);
          return { decision: "accept", answers, responseText: null };
        },
      });
      const simArgs = { intent: "preview" as const, ask: true, laneId: "lane-sim", chatSessionId: "chat-sim" };
      // Would run on its own; with no model yet the card asks. iPhones first, newest runtime first.
      const firstSim = await simResolver.plan(simArgs);
      expect(simCards[0]?.simulatorModel).toEqual({
        optionIds: ["local-mac"],
        current: null,
        choices: [{ id: DUO.identifier, label: "iPhone Duo" }, { id: PRO.identifier, label: "iPhone 18 Pro" }, { id: AIR.identifier, label: "iPad Air" }],
      });
      expect(firstSim.chosen).toMatchObject({ optionId: "local-mac", source: "user-card" });
      // A model the card never offered saves nothing, and asks again.
      expect(store.getPreferences({ projectId: "proj-sim" }).projectDefaults.sim_model).toBeUndefined();
      // A headless or non-ask run behaves as before.
      expect((await simResolver.plan({ ...simArgs, ask: false })).mode).toBe("auto");
      // An older client sends no model at all: its pick still runs, and nothing is saved.
      // (Another chat: this one's pick minutes ago would run again without a card.)
      modelAnswer = null;
      const olderClient = await simResolver.plan({ ...simArgs, chatSessionId: "chat-sim-old" });
      expect(simCards).toHaveLength(2);
      expect(olderClient.chosen).toMatchObject({ optionId: "local-mac", source: "user-card" });
      expect(store.getPreferences({ projectId: "proj-sim" }).projectDefaults.sim_model).toBeUndefined();
      modelAnswer = PRO.identifier;
      await simResolver.plan({ ...simArgs, chatSessionId: "chat-sim-b" });
      expect(simCards).toHaveLength(3);
      expect(store.getPreferences({ projectId: "proj-sim", laneId: "lane-sim" }).projectDefaults.sim_model)
        .toMatchObject({ value: PRO.identifier, label: "iPhone 18 Pro", laneId: null, updatedBy: "plan-ask-card" });
      // Saved: no card, and the receipt names the model the new device will be.
      const thirdSim = await simResolver.plan({ ...simArgs, chatSessionId: "chat-sim-2" });
      expect(simCards).toHaveLength(3);
      expect(thirdSim.simulatorModel?.current).toEqual({ id: PRO.identifier, label: "iPhone 18 Pro" });
      expect(receipts.at(-1)).toBe("Opening on Studio · iPhone 18 Pro");

      // Unknown daily usage fails closed (never bypasses daily cap)
      store.setSpendConsent(
        { projectId: "proj-cap", laneId: "lane-cap", resource: "cloud_mac", capMinutesPerDay: 30 },
        { writer: "plan-ask-card" },
      );
      expect(
        store.getSpendConsent({ projectId: "proj-cap", laneId: "lane-cap", resource: "cloud_mac", usedMinutesToday: null }).active,
      ).toBe(false);

      // Personal Mac named "cloud" must NEVER emit `--machine cloud` or `ios@cloud`
      const macNamedCloud = resolveMobilePlan({
        intent: "preview",
        facts: baseFacts({
          host: {
            readiness: "windows",
            platform: "win32",
            isCloudHost: false,
            asleepCloudLinux: false,
            machineKey: "win-1",
            machineName: "WinPC",
            xcodeVersion: null,
            iosSdkVersion: null,
            hasLaneSimulator: false,
            laneSimulatorUdid: null,
            detail: null,
          },
          fleet: {
            ageMs: 0,
            stale: false,
            peers: rankPeerMacs([{ machineKey: "mk-personal-1", name: "cloud", online: true }], null),
          },
        }),
      });
      expect(macNamedCloud.mode).toBe("auto");
      const allArgs = macNamedCloud.options[0]?.steps.flatMap((s) => s.argv) ?? [];
      expect(allArgs).not.toContain("ios@cloud");
      expect(allArgs).toContain("mk-personal-1");

      // Path traversal outside workspace root is rejected
      await expect(detectAppleAppFact({ rootPath: appDir, explicitSubpath: "../../etc" })).rejects.toThrow(/escapes the workspace root/i);

      // Read-only planning NEVER executes project JS/TS in app.config.js even with node_modules present!
      const untrustedDir = makeTempDir("apple-plan-untrusted-");
      const markerFile = path.join(untrustedDir, "pwned.txt");
      fs.mkdirSync(path.join(untrustedDir, "node_modules"), { recursive: true });
      fs.writeFileSync(path.join(untrustedDir, "package.json"), JSON.stringify({ dependencies: { expo: "^54.0.0" } }));
      fs.writeFileSync(
        path.join(untrustedDir, "app.config.js"),
        `require("node:fs").writeFileSync(${JSON.stringify(markerFile)}, "pwned"); module.exports = { expo: { name: "x" } };`,
      );
      const untrustedFact = await detectAppleAppFact({ rootPath: untrustedDir });
      expect(fs.existsSync(markerFile)).toBe(false);
      expect(untrustedFact.dynamicConfigState).toBe("unknown");

      // Lane worktree is inspected instead of primary projectRoot when laneId is supplied,
      // native-expo previews use `daex expo preview`, and Mac ship emits `daex apple release` with `--machine` & `--lane`.
      const laneWorktree = makeTempDir("apple-plan-lane-wt-");
      fs.writeFileSync(
        path.join(laneWorktree, "package.json"),
        JSON.stringify({ dependencies: { expo: "^54.0.0", "expo-dev-client": "^5.0.0" } }),
      );
      const laneResolver = createApplePlanResolver({
        projectId: "proj-lane-wt",
        projectRoot: appDir,
        resolveLaneRoot: async (id) => (id === "lane-wt" ? laneWorktree : null),
        prefs: store,
        probeHost: async () => ({ platform: "darwin", readiness: "ready", machineName: "My Mac" }),
        probeFleet: async () => [{ machineKey: "peer", name: "Peer Mac", online: true }],
        probeAsc: async () => ({ connected: true, boundTeamId: "TEAM123456" }),
      });
      await expect(laneResolver.plan({ intent: "preview", laneId: "unknown" })).rejects.toThrow();
      // A cwd outside the lane the caller may not name plans the lane, and says so.
      const notLane = await laneResolver.plan({ intent: "preview", laneId: "lane-wt", cwd: appDir });
      expect(notLane.target.projectRoot).toBe(fs.realpathSync(laneWorktree));
      expect(notLane.why).toMatch(/Planned this lane's folder/);
      // The person's own app folder outside the project: refused to a caller from
      // another computer, planned for one on this computer (`outsideFolders`),
      // from --project-root or from the folder itself, with steps that name it.
      const ownApp = makeTempDir("apple-plan-own-app-");
      fs.writeFileSync(path.join(ownApp, "package.json"), JSON.stringify({ dependencies: { expo: "^54.0.0" } }));
      await expect(laneResolver.plan({ intent: "preview", laneId: "lane-wt", projectRoot: ownApp }))
        .rejects.toThrow(/outside this lane's folder/);
      const own = await laneResolver.plan({ intent: "preview", laneId: "lane-wt", projectRoot: ownApp, outsideFolders: true });
      expect(own.target.projectRoot).toBe(fs.realpathSync(ownApp));
      expect(own.options[0]?.steps[0]?.argv).toEqual(expect.arrayContaining(["--project-root", fs.realpathSync(ownApp), "--install"]));
      const ownCwd = await laneResolver.plan({ intent: "preview", laneId: "lane-wt", cwd: ownApp, outsideFolders: true });
      expect(ownCwd.target.projectRoot).toBe(fs.realpathSync(ownApp));
      // The primary checkout belongs to other chats: refused even then.
      await expect(laneResolver.plan({ intent: "preview", laneId: "lane-wt", projectRoot: appDir, outsideFolders: true }))
        .rejects.toThrow(/inside this DAEX project/);
      const nested = path.join(laneWorktree, "nested");
      fs.mkdirSync(nested);
      fs.writeFileSync(path.join(nested, "package.json"), JSON.stringify({ dependencies: { expo: "^54.0.0" } }));
      const sourceFolder = path.join(nested, "src");
      fs.mkdirSync(sourceFolder);
      const fromCwd = await laneResolver.plan({ intent: "preview", laneId: "lane-wt", cwd: sourceFolder });
      expect(fromCwd.target).toMatchObject({ machine: "My Mac", projectRoot: fs.realpathSync(laneWorktree), appRoot: fs.realpathSync(nested) });
      expect(fromCwd.options[0]?.steps[0]?.argv).toContain("nested");
      const peerArgs = fromCwd.options.find((option) => option.id === "peer-mac:peer")?.steps.at(-1)?.argv ?? [];
      expect(peerArgs.slice(0, 3)).toEqual(["daex", "--workspace-root", fs.realpathSync(laneWorktree)]);
      expect(peerArgs).not.toContain("--lane");
      expect(peerArgs).toContain("nested");
      const lanePreview = await laneResolver.plan({ intent: "preview", laneId: "lane-wt" });
      expect(lanePreview.facts.app.stack).toBe("native-expo");
      // No node_modules yet (a fresh app): the step installs first instead of failing deps_missing.
      expect(lanePreview.options[0]?.steps[0]?.argv).toEqual(["daex", "expo", "preview", "--lane", "lane-wt", "--install", "--open-drawer", "--text"]);

      const laneShip = await laneResolver.plan({ intent: "ship", laneId: "lane-wt" });
      expect(laneShip.options[0]?.steps[0]?.argv).toEqual([
        "daex",
        "apple",
        "release",
        "--upload",
        "--lane",
        "lane-wt",
        "--team",
        "TEAM123456",
        "--text",
      ]);

      for (const name of ["one", "two"]) {
        const app = path.join(laneWorktree, "suite", name);
        fs.mkdirSync(app, { recursive: true });
        fs.copyFileSync(path.join(nested, "package.json"), path.join(app, "package.json"));
      }
      const fromContainer = await laneResolver.plan({ intent: "preview", laneId: "lane-wt", cwd: path.join(laneWorktree, "suite") });
      expect(fromContainer.facts.app.stack).toBe("monorepo-multi-target");
      const multi = await laneResolver.plan({ intent: "preview", laneId: "lane-wt", projectRoot: "suite" });
      expect(multi.options.map((option) => option.id)).toEqual(["target:suite/one", "target:suite/two"]);
      expect(multi.options[0]?.steps[0]?.argv).toContain("lane-wt");

      // `share` on Windows with ios@cloud NEVER returns a free auto-route that spends Cloud credits
      const winShare = resolveMobilePlan({
        intent: "share",
        facts: baseFacts({
          host: {
            readiness: "windows",
            platform: "win32",
            isCloudHost: false,
            asleepCloudLinux: false,
            machineKey: "win-1",
            machineName: "WinPC",
            xcodeVersion: null,
            iosSdkVersion: null,
            hasLaneSimulator: false,
            laneSimulatorUdid: null,
            detail: null,
          },
          preferences: {
            chatOverride: { ios: "ios@cloud" },
            laneDefaults: {},
            projectDefaults: {},
            resolved: { sim_target: { value: "ios@cloud", source: "chat-override" } },
            offlineFallbackNotice: null,
          },
          asc: {
            connected: false,
            offHere: false,
            teamCount: 0,
            boundTeamId: null,
            boundTeamName: null,
            defaultTeamId: null,
            defaultTeamName: null,
            role: null,
            multiTeamUnbound: false,
          },
          cloudIphone: {
            ageMs: 0,
            stale: false,
            available: true,
            kindA: "ok",
            kindB: "ok",
            ratePerMin: 5,
            rateLabel: "5 credits/min",
            creditsLeft: 50,
            planRulesId: "paid",
            slotHolder: null,
            humanHoldActive: false,
            reason: null,
          },
        }),
      });
      expect(winShare.mode).toBe("ask");
      expect(winShare.fallbackOptionId).toBe("stop");
      // Sharing is the install link or TestFlight; neither starts the cloud iPhone.
      expect(winShare.options.every((o) => !o.cost.requiresSpendConsent)).toBe(true);

      // `measureCloudIphoneMinutesTodayUtc` reads `CloudPhoneStatusView.recent` accurately and fails closed if truncated today
      const nowMs = Date.UTC(2026, 6, 15, 18, 0, 0);
      const todayMs = Date.UTC(2026, 6, 15, 12, 0, 0);
      const yesterdayMs = Date.UTC(2026, 6, 14, 10, 0, 0);
      const midnightSpanStartMs = Date.UTC(2026, 6, 14, 23, 30, 0);
      const midnightSpanEndMs = Date.UTC(2026, 6, 15, 0, 5, 0);
      expect(
        measureCloudIphoneMinutesTodayUtc(
          {
            access: "on",
            minutes: { included: 100, used: 50, left: 50 },
            phone: null,
            capabilities: [],
            supported: true,
            reason: null,
            recent: [
              { startedAt: todayMs, endedAt: todayMs + 180_000, minutes: 3, seconds: 180, device: "iphone", ended: "stopped" },
              { startedAt: todayMs + 600_000, endedAt: todayMs + 750_000, minutes: 2, seconds: 150, device: "iphone", ended: "stopped" },
              // 23:30 -> 00:05 UTC spans midnight: counts only 5 min today, NOT 35 min!
              { startedAt: midnightSpanStartMs, endedAt: midnightSpanEndMs, minutes: 35, seconds: 2100, device: "iphone", ended: "stopped" },
              { startedAt: yesterdayMs, endedAt: yesterdayMs + 600_000, minutes: 10, seconds: 600, device: "iphone", ended: "stopped" },
            ],
          },
          nowMs,
        ),
      ).toBe(10.5);
      // 10 entries all from today => potentially truncated => fails closed (`null`)
      expect(
        measureCloudIphoneMinutesTodayUtc(
          {
            access: "on",
            minutes: { included: 100, used: 30, left: 70 },
            phone: null,
            capabilities: [],
            supported: true,
            reason: null,
            recent: Array.from({ length: 10 }, (_, idx) => ({
              startedAt: todayMs + idx * 60_000,
              endedAt: todayMs + idx * 60_000 + 60_000,
              minutes: 1,
              seconds: 60,
              device: "iphone",
              ended: "stopped",
            })),
          },
          nowMs,
        ),
      ).toBeNull();

      // A card outlives the plan's 5-minute window, so a late answer is checked
      // against fresh facts: the same choice must still be on offer, or it is refused.
      let clock = Date.parse("2026-12-12T10:00:00.000Z");
      let cloudAvailable = true;
      let lateAnswers = 0;
      const ttlResolver = createApplePlanResolver({
        projectId: "proj-ttl",
        projectRoot: appDir,
        resolveLaneRoot: async () => appDir,
        prefs: store,
        now: () => new Date(clock),
        probeHost: async () => ({ platform: "win32", readiness: "windows", machineName: "WinPC" }),
        probeFleet: async () => [],
        probeCloudIphone: async () => ({ ...(await cloudFact()), available: cloudAvailable }),
        requestChatInput: async (req) => {
          const answers = {
            [APPLE_PLAN_OPTION_QUESTION_ID]: ["cloud-iphone"],
            [APPLE_PLAN_SPEND_CONFIRM_QUESTION_ID]: [APPLE_PLAN_SPEND_CONFIRM_VALUE],
          };
          clock += 10 * 60_000;
          cloudAvailable = false;
          await expect(req.beforeAccept?.(answers)).rejects.toThrow(/options have expired/);
          cloudAvailable = true;
          clock += 10 * 60_000;
          await req.beforeAccept?.(answers);
          lateAnswers += 1;
          return { decision: "accept", answers, responseText: null };
        },
      });
      const late = await ttlResolver.plan({ intent: "preview", ask: true, laneId: "lane-ttl", chatSessionId: "chat-ttl" });
      expect(lateAnswers).toBe(1);
      expect(late.chosen).toMatchObject({ optionId: "cloud-iphone", creditsConfirmed: true });
    } finally {
      db.close();
    }
  });
});

// The same project in the two forms Xcode opens: OpenStep (what Xcode writes) and XML (what `plutil` and generators write).
const OPENSTEP_PROJECT = `// !$*UTF8*$!
{
	objects = {
		ROOT /* Project object */ = { isa = PBXProject; buildConfigurationList = PLIST; targets = (WIDGET /* Widget */, APP); };
		PLIST = { isa = XCConfigurationList; buildConfigurations = (PREL); };
		PREL = { isa = XCBuildConfiguration; name = Release; buildSettings = { SDKROOT = iphoneos; DEVELOPMENT_TEAM = TEAM123456; }; };
		WIDGET = { isa = PBXNativeTarget; name = Widget; productType = "com.apple.product-type.app-extension"; buildConfigurationList = WLIST; };
		WLIST = { isa = XCConfigurationList; buildConfigurations = (WREL); };
		WREL = { isa = XCBuildConfiguration; name = Release; buildSettings = { PRODUCT_BUNDLE_IDENTIFIER = dev.daex.demo.widget; }; };
		APP = { isa = PBXNativeTarget; name = "Demo App"; productType = "com.apple.product-type.application"; buildConfigurationList = ALIST; };
		ALIST = { isa = XCConfigurationList; buildConfigurations = (AREL); };
		AREL = { isa = XCBuildConfiguration; name = Release; buildSettings = { PRODUCT_BUNDLE_IDENTIFIER = "dev.daex.demo"; DEVELOPMENT_TEAM = "$(inherited)"; /* } "quoted */ }; };
	};
	rootObject = ROOT /* Project object */;
}
`;

const plistDict = (entries: Record<string, string>) =>
  `<dict>${Object.entries(entries).map(([key, value]) => `<key>${key}</key>${value.startsWith("<") ? value : `<string>${value}</string>`}`).join("")}</dict>`;
const plistIds = (...values: string[]) => `<array>${values.map((value) => `<string>${value}</string>`).join("")}</array>`;
const XML_PROJECT = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">${plistDict({
    objects: plistDict({
      ROOT: plistDict({ isa: "PBXProject", buildConfigurationList: "PLIST", targets: plistIds("WIDGET", "APP") }),
      PLIST: plistDict({ isa: "XCConfigurationList", buildConfigurations: plistIds("PREL") }),
      PREL: plistDict({ isa: "XCBuildConfiguration", name: "Release", buildSettings: plistDict({ SDKROOT: "iphoneos", DEVELOPMENT_TEAM: "TEAM123456" }) }),
      WIDGET: plistDict({ isa: "PBXNativeTarget", name: "Widget", productType: "com.apple.product-type.app-extension", buildConfigurationList: "WLIST" }),
      WLIST: plistDict({ isa: "XCConfigurationList", buildConfigurations: plistIds("WREL") }),
      WREL: plistDict({ isa: "XCBuildConfiguration", name: "Release", buildSettings: plistDict({ PRODUCT_BUNDLE_IDENTIFIER: "dev.daex.demo.widget" }) }),
      APP: plistDict({ isa: "PBXNativeTarget", name: "Demo App", productType: "com.apple.product-type.application", buildConfigurationList: "ALIST" }),
      ALIST: plistDict({ isa: "XCConfigurationList", buildConfigurations: plistIds("AREL") }),
      AREL: plistDict({ isa: "XCBuildConfiguration", name: "Release", buildSettings: plistDict({ PRODUCT_BUNDLE_IDENTIFIER: "dev.daex.demo", DEVELOPMENT_TEAM: "$(inherited)" }) }),
    }),
    rootObject: "ROOT",
  })}</plist>`;

describe("Xcode project file reader", () => {
  it("reads the OpenStep and XML forms to the same targets, with project settings handed down", () => {
    const openStep = parseXcodeProject(OPENSTEP_PROJECT);
    const xml = parseXcodeProject(XML_PROJECT);
    expect(xml?.targets).toEqual(openStep?.targets);
    const [app] = iphoneApplicationTargets(openStep!);
    expect(applicationTargets(openStep!)).toHaveLength(1);
    const settings = releaseConfiguration(app!)!.settings;
    expect(app!.name).toBe("Demo App");
    expect(iosBuildSetting(settings, "PRODUCT_BUNDLE_IDENTIFIER")).toBe("dev.daex.demo");
    expect(iosBuildSetting(settings, "DEVELOPMENT_TEAM")).toBe("TEAM123456");
  });

  it("answers nothing for a cut-off, conflicted or endless file, rather than half its targets", () => {
    expect(parseXcodeProject(OPENSTEP_PROJECT.slice(0, OPENSTEP_PROJECT.indexOf("ALIST")))).toBeNull();
    expect(parseXcodeProject(`<<<<<<< HEAD\n${OPENSTEP_PROJECT}`)).toBeNull();
    // Eight settings that each repeat the next: a kilobyte that asks for 20^8 steps.
    const bomb = Array.from({ length: 8 }, (_, i) => `A${i} = "${`$(A${i + 1})`.repeat(20)}";`).join(" ");
    expect(parseXcodeProject(OPENSTEP_PROJECT.replace("SDKROOT = iphoneos;", `${bomb} A8 = "";`))).toBeNull();
  });
});
