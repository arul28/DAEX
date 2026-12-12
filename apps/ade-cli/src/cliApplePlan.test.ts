import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createApplePlanResolver } from "../../desktop/src/main/services/apple/applePlanResolver";
import { createApplePlanPrefsStore } from "../../desktop/src/main/services/apple/applePlanPrefs";
import { cloudAppleCall, cloudMachineAppleCommand } from "./cliCloudIphone";
import { extractMachineTargeting } from "./cliMachineTargeting";
import { describe, expect, it, vi } from "vitest";
import {
  extractApplePlanSubArgs,
  formatApplePlanText,
  isApplePlanCommand,
  parseApplePlanArgs,
  stripApplePlanMachineFlags,
} from "./cliApplePlan";
import { buildCliPlan, expoArgsAsApple, expoCommandAsApple, parseCliArgs } from "./cli";

describe("cliApplePlan", () => {
  it("detects apple plan and expo plan commands and strips --machine so planning never wakes a box", () => {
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
      "--ask",
    ]);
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
      help: false,
    });
    expect(() => parseApplePlanArgs(["preview", "--path", "--ask"])).toThrow(/requires a value/i);
    expect(() => parseApplePlanArgs(["bogus-intent"])).toThrow(/Unknown plan intent/i);
  });

  it("formats stale notices, chosen argv steps, and blocked responses cleanly", () => {
    const out = formatApplePlanText({
      mode: "auto",
      intent: "preview",
      planId: "ap_new",
      why: "Running on Mac Studio (free).",
      stale: { code: "plan_stale", requestedPlanId: "ap_old", message: "Facts changed." },
      chosen: { optionId: "local-mac", source: "auto", remembered: true },
      options: [
        {
          id: "local-mac",
          label: "Mac Studio · Free",
          subtitle: "Runs locally",
          recommended: true,
          cost: { kind: "free", label: "Free", requiresSpendConsent: false },
          caveats: [],
          requires: [],
          steps: [{ label: "Launch", argv: ["daex", "apple", "launch", "--open-drawer", "--text"] }],
        },
      ],
    });
    expect(out).toContain("Plan stale (ap_old)");
    expect(out).toContain("daex apple launch --open-drawer --text");
  });
});

describe("Apple plan execution contracts", () => {
  it("routes every generated step through the machine selector and the actual local, peer or cloud parser", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "plan-argv-"));
    const platform = vi.spyOn(process, "platform", "get").mockReturnValue("darwin");
    try {
      const native = path.join(dir, "native", "Demo.xcodeproj");
      fs.mkdirSync(native, { recursive: true });
      fs.writeFileSync(path.join(native, "project.pbxproj"), 'productType = "com.apple.product-type.bundle.ui-testing"; SDKROOT = iphoneos;');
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
            const plan = await resolver.plan({ intent, path: app, laneId: "lane-a" });
            for (const option of plan.options) {
              seen.add(option.id);
              if (option.id === "appdrop" && host === "peer") {
                const [preview, upload] = option.steps;
                expect(preview!.argv).toContain("peer");
                expect(preview!.argv.filter((arg) => arg !== "--dry-run")).toEqual(upload!.argv);
              }
              for (const step of option.steps) {
                const parsed = parseCliArgs(step.argv.slice(1));
                const cloud = cloudMachineAppleCommand(parsed.command);
                if (cloud) {
                  const command = parsed.command[0] === "expo" ? expoArgsAsApple(cloud) : cloud;
                  const call = cloudAppleCall(command[0]!, command.slice(1), () => dir);
                  if (intent === "ship") expect(call.action).toBe("release");
                  if (intent === "test") expect(call.action).toBe("runTests");
                } else {
                  const target = extractMachineTargeting(parsed);
                  const execution = buildCliPlan(target.command, target.options);
                  expect(execution.kind, step.argv.join(" ")).toBe("execute");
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
        "share-static-proof-cloud", "share-static-proof", "appdrop", "physical-iphone:phone", "expo-go-phone", "target:mobile"]));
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
});
