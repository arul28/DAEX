import { describe, expect, it } from "vitest";
import {
  extractApplePlanSubArgs,
  formatApplePlanText,
  isApplePlanCommand,
  parseApplePlanArgs,
  stripApplePlanMachineFlags,
} from "./cliApplePlan";
import { expoCommandAsApple } from "./cli";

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
