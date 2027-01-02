import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApplePlanResolver } from "../../desktop/src/main/services/apple/applePlanResolver";
import { createApplePlanPrefsStore } from "../../desktop/src/main/services/apple/applePlanPrefs";
import { cloudAppleCall, cloudMachineAppleCommand } from "./cliCloudIphone";
import { extractMachineTargeting } from "./cliMachineTargeting";
import { withChatDeviceChoice } from "./cliDevices";
import { describe, expect, it, vi } from "vitest";
import {
  applePlanExitCode,
  extractApplePlanSubArgs,
  isApplePlanCommand,
  parseApplePlanArgs,
  stripApplePlanMachineFlags,
} from "./cliApplePlan";
import { buildCliPlan, expoArgsAsApple, expoCommandAsApple, parseCliArgs } from "./cli";
import { applePlanProjectFor } from "./cliFastPath";

describe("cliApplePlan", () => {
  it("detects apple plan and expo plan commands and strips --machine so planning never wakes a box", () => {
    expect(applePlanExitCode({ result: { mode: "wait", chosen: null } })).toBe(3);
    expect(isApplePlanCommand(["apple", "plan", "preview", "--ask"])).toBe(true);
    expect(isApplePlanCommand(["expo", "plan", "ship", "--ask"])).toBe(true);
    expect(isApplePlanCommand(["apple", "--lane", "lane-1", "plan", "test"])).toBe(true);
    expect(isApplePlanCommand(["apple", "launch", "--machine", "cloud"])).toBe(false);
    expect(isApplePlanCommand(["expo", "preview"])).toBe(false);
    expect(expoCommandAsApple(["plan", "preview", "--ask"])).toEqual({ verb: "plan", apple: "plan" });
    expect(stripApplePlanMachineFlags(["apple", "plan", "preview", "--machine", "cloud", "--ask"])).toEqual([
      "apple",
      "plan",
      "preview",
      "--target",
      "cloud",
      "--ask",
    ]);
    const command = ["apple", "plan", "test", "--machine", "Mac Studio"];
    expect(isApplePlanCommand(command)).toBe(true);
    const local = extractMachineTargeting(parseCliArgs(stripApplePlanMachineFlags(command)));
    expect(local.options.machine).toBeFalsy();
    const plan = buildCliPlan(local.command, local.options);
    if (plan.kind !== "execute") throw new Error("Expected a local plan action");
    expect(plan.steps[0]?.params).toMatchObject({ arguments: { action: "plan", args: { targetPreference: "Mac Studio", ask: false } } });
    const explicit = parseCliArgs(["apple", "plan", "test", "--target", "Mac Studio", "--ask"]);
    const ask = buildCliPlan(explicit.command, explicit.options);
    if (ask.kind !== "execute") throw new Error("Expected a local plan action");
    expect(ask.steps[0]?.params).toMatchObject({ arguments: { action: "plan", args: { targetPreference: "Mac Studio", ask: true } } });
    expect(() => plan.exitCodeFromResult?.({ result: { planId: "legacy", mode: "auto" } })).toThrow(/did not confirm/);
    expect(plan.exitCodeFromResult?.({ result: { planId: "current", targetPreference: "Mac Studio" } })).toBe(0);
    // An older planning machine ignores the scheme: its answer would release another build.
    const release = parseCliArgs(["apple", "plan", "ship", "--scheme", "Demo Beta", "--configuration=Beta", "--ask"]);
    const ship = buildCliPlan(release.command, release.options);
    if (ship.kind !== "execute") throw new Error("Expected a ship plan action");
    expect(ship.steps[0]?.params).toMatchObject({ arguments: { action: "plan", args: { intent: "ship", scheme: "Demo Beta", configuration: "Beta" } } });
    expect(() => ship.exitCodeFromResult?.({ result: { planId: "legacy", mode: "ask" } })).toThrow(/did not confirm/);
    expect(ship.exitCodeFromResult?.({ result: { planId: "current", build: { scheme: "Demo Beta", configuration: "Beta" } } })).toBe(0);
    expect(extractApplePlanSubArgs(["--lane", "lane-1", "plan", "test", "--ask"])).toEqual([
      "--lane",
      "lane-1",
      "test",
      "--ask",
    ]);
  });

  it("parses intents, flags, rejects missing flag values, and handles --plan staleness token", () => {
    expect(parseApplePlanArgs(["ship", "--ask", "--path", "apps/mobile", "--lane", "l1", "--plan", "ap_1234"])).toEqual({
      intent: "ship",
      ask: true,
      path: "apps/mobile",
      laneId: "l1",
      planId: "ap_1234",
      timeoutMs: null,
      change: false,
      why: null,
      help: false,
    });
    expect(parseApplePlanArgs(["preview", "--ask", "--change", "--why", "Check sign-in"])).toMatchObject({ change: true, why: "Check sign-in" });
    expect(() => parseApplePlanArgs(["preview", "--path", "--ask"])).toThrow(/requires a value/i);
    expect(() => parseApplePlanArgs(["bogus-intent"])).toThrow(/Unknown plan intent/i);
    expect(() => parseApplePlanArgs(["preview", "--scheme", "Demo Beta"])).toThrow(/plan ship/);
  });
});

describe("Apple plan execution contracts", () => {
  it("routes every generated step through the machine selector and the actual local, peer or cloud parser", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "plan-argv-"));
    const platform = vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    try {
      const native = path.join(dir, "native", "Demo.xcodeproj");
      fs.mkdirSync(native, { recursive: true });
      fs.writeFileSync(path.join(native, "project.pbxproj"), `{ objects = {
        APP = { isa = PBXNativeTarget; name = Demo; productType = "com.apple.product-type.application"; buildConfigurationList = LIST; };
        TESTS = { isa = PBXNativeTarget; name = DemoUITests; productType = "com.apple.product-type.bundle.ui-testing"; buildConfigurationList = LIST; };
        LIST = { isa = XCConfigurationList; buildConfigurations = (RELEASE); };
        RELEASE = { isa = XCBuildConfiguration; name = Release; buildSettings = { SDKROOT = iphoneos; }; };
      }; }`);
      fs.mkdirSync(path.join(dir, "mobile"));
      fs.writeFileSync(path.join(dir, "mobile", "package.json"), JSON.stringify({ dependencies: { expo: "^54.0.0" } }));
      const seen = new Set<string>();
      for (const host of ["mac", "peer", "cloud"] as const) {
        const resolver = createApplePlanResolver({
          projectId: "p", projectRoot: dir, resolveLaneRoot: async () => dir, prefs: createApplePlanPrefsStore({ db: null }),
          probeHost: async () => host === "mac" ? { platform: "darwin", readiness: "ready" } : { platform: "linux", readiness: "linux" },
          probeFleet: async () => host === "cloud" ? [] : [{ machineKey: "peer", name: "Peer Mac", online: true }],
          probeCloudIphone: async () => ({
            available: host !== "peer", kindA: "ok", kindB: "ok", ratePerMin: 0.5, rateLabel: "credits", creditsLeft: 10,
            planRulesId: "paid", slotHolder: null, humanHoldActive: false, reason: null,
          }),
          probeAsc: async () => ({ connected: true, defaultTeamId: "issuer-a" }),
          probePhysicalIphones: async () => [{ udid: "phone", name: "iPhone", transport: "wifi", paired: true, developerModeEnabled: true, osVersion: "18" }],
          checkExpoGo: async () => ({ compatible: true, projectSdk: 54, appStoreSdk: 54, reason: "", fromCache: true, offline: false, options: [] }),
        });
        for (const app of [null, "native", "mobile"]) {
          for (const intent of ["preview", "my-iphone", "share", "ship", "test"] as const) {
            // A scheme the person named is on each upload, or that route releases another build.
            const build = intent === "ship" ? { scheme: "Demo Beta", configuration: "Beta" } : undefined;
            const plan = await resolver.plan({ intent, path: app, laneId: "lane-a", build });
            expect(plan.build).toEqual(build);
            for (const option of plan.options) {
              seen.add(option.id);
              // No builder for an install link here: listed, not ready.
              if (host === "peer" && option.id === "appdrop") expect(option.unavailable).toBeTruthy();
              for (const step of option.steps) {
                const parsed = parseCliArgs(step.argv.slice(1));
                // The top-level preflight can reject flags before dispatch.
                isApplePlanCommand(parsed.command);
                const cloud = cloudMachineAppleCommand(parsed.command);
                if (cloud) {
                  const command = parsed.command[0] === "expo" ? expoArgsAsApple(cloud) : cloud;
                  const call = cloudAppleCall(command[0]!, command.slice(1), () => dir);
                  if (intent === "ship") expect(call).toMatchObject({ action: "release", args: build });
                  if (intent === "test") expect(call.action).toBe("runTests");
                } else {
                  const target = extractMachineTargeting(parsed.command.includes("--here") ? (await withChatDeviceChoice(parsed)).parsed : parsed);
                  const execution = buildCliPlan(target.command, target.options);
                  expect(execution.kind, step.argv.join(" ")).toBe("execute");
                  if (option.id.startsWith("release-") && execution.kind === "execute") {
                    expect(execution.steps[0]?.params).toMatchObject({ arguments: { args: build } });
                  }
                  if (option.id.startsWith("physical-iphone:") && execution.kind === "execute") {
                    expect(execution.steps[0]?.params).toMatchObject({ arguments: { action: "runOnPhysicalDevice", args: { target: "phone", path: app, rememberDevice: false } } });
                  }
                }
              }
            }
          }
        }
      }
      expect([...seen]).toEqual(expect.arrayContaining(["release-local-mac", "release-peer-mac:peer", "release-cloud",
        "appdrop", "physical-iphone:phone", "expo-go-phone", "target:mobile"]));
    } finally {
      platform.mockRestore();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it("keeps an explicit app in a chat lane through CLI root resolution and the runtime action", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "plan-root-"));
    const nested = path.join(root, "sub");
    try {
      fs.mkdirSync(nested);
      fs.writeFileSync(path.join(nested, "package.json"), JSON.stringify({ dependencies: { expo: "~54.0.0" } }));
      fs.mkdirSync(path.join(root, "Wrong.xcodeproj"));
      vi.stubEnv("ADE_WORKSPACE_ROOT", root);
      vi.stubEnv("ADE_LANE_ID", "lane");
      vi.stubEnv("ADE_CHAT_SESSION_ID", "chat");
      vi.spyOn(process, "cwd").mockReturnValue(nested);
      const resolver = createApplePlanResolver({
        projectId: "p", projectRoot: root, prefs: createApplePlanPrefsStore({ db: null }),
        resolveLaneRoot: async (id) => id === "lane" ? root : null,
        probeHost: async () => ({ platform: "darwin", readiness: "ready" }),
      });
      for (const [flag, value] of [["--path", "."], ["--path", "sub"], ["--project-root", "."]] as const) {
        const parsed = parseCliArgs(["apple", "plan", "preview", flag, value]);
        const plan = buildCliPlan(parsed.command, parsed.options);
        if (plan.kind !== "execute") throw new Error("Expected a plan action");
        const call = plan.steps[0]!.params as { arguments: { args: Parameters<typeof resolver.plan>[0] } };
        expect(call.arguments.args).toMatchObject({ laneId: "lane", chatSessionId: "chat" });
        const result = await resolver.plan(call.arguments.args);
        expect(result.target.appRoot).toBe(fs.realpathSync(nested));
        expect(result.options[0]?.steps[0]?.argv).toContain("sub");
      }
    } finally {
      vi.restoreAllMocks();
      vi.unstubAllEnvs();
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  // A repository can carry a stray `.ade` in an app folder (a tool's notes):
  // `apple plan` from there must reach the registered project above it,
  // while a folder holding a project's own database stays a project of its own.
  it("finds an app folder's registered project past a stray .ade, never past a nested project", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "ade-plan-home-"));
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "ade-plan-root-")));
    try {
      fs.mkdirSync(path.join(root, ".daex"), { recursive: true });
      fs.writeFileSync(path.join(root, ".daex", "ade.db"), "");
      fs.writeFileSync(path.join(home, "projects.json"), JSON.stringify({ version: 2, projects: [{ projectId: "project_r", rootPath: root }] }));
      const app = path.join(root, "apps", "ios");
      fs.mkdirSync(path.join(app, ".ade", "shipLane"), { recursive: true });
      const env = { ...process.env, ADE_HOME: home, DAEX_HOME: home };
      expect(applePlanProjectFor(app, null, env)).toEqual({ projectId: "project_r", rootPath: root, viaFolder: false });
      // From a shell outside every project, the named app folder picks its project.
      expect(applePlanProjectFor(home, app, env)).toEqual({ projectId: "project_r", rootPath: root, viaFolder: true });
      fs.writeFileSync(path.join(app, ".ade", "ade.db"), "");
      expect(applePlanProjectFor(app, null, env)).toBeNull();
    } finally {
      fs.rmSync(home, { recursive: true, force: true });
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("cloud apple test accepts --project as alias for --path and explains Mac-only flags clearly", () => {
    expect(cloudAppleCall("test", ["--project", "apps/ios", "--scheme", "App"], () => "/repo")).toMatchObject({
      action: "runTests",
      args: { root: "/repo", path: "apps/ios", scheme: "App" },
    });
    expect(() => cloudAppleCall("test", ["--build-only"], () => "/repo")).toThrow(/--build-only is Mac-only.*daex apple build --machine cloud/);
    expect(() => cloudAppleCall("test", ["--build-for-testing"], () => "/repo")).toThrow(/--build-only is Mac-only/);
    expect(() => cloudAppleCall("test", ["--timeout-ms", "120000"], () => "/repo")).toThrow(/--timeout-ms is Mac-only/);
    expect(() => cloudAppleCall("test", ["--onyl", "AppTests"], () => "/repo")).toThrow(/unknown flag "--onyl"/i);
  });
});
