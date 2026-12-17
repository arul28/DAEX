import { describe, expect, it } from "vitest";
import type { DemoAnalysis, DemoTrack } from "./demoContract";
import { planDemo, planPlainDemo } from "./demoPlanner";

const analysis: DemoAnalysis = {
  version: 1,
  width: 1170,
  height: 2532,
  durationSeconds: 12,
  frames: [
    { t: 0, changed: 1 },
    { t: 12, changed: 0.2, box: [0.4, 0.4, 0.2, 0.2] },
  ],
};

describe("demo planner recording modes", () => {
  it("keeps a plain recording free of demo overlays", () => {
    const plan = planPlainDemo(analysis);

    expect(plan.segments).toEqual([
      { outputStart: 0, outputEnd: 12, sourceStart: 0, sourceEnd: 12 },
    ]);
    expect(plan.camera).toEqual([{ t: 0, zoom: 1, cx: 0.5, cy: 0.5 }]);
    expect(plan.cursor).toEqual([]);
    expect(plan.rings).toEqual([]);
    expect(plan.captions).toEqual([]);
    expect(plan.badges).toEqual([]);
  });

  it("keeps an Apple recording at one steady camera key unless zoom is requested", () => {
    const track: DemoTrack = {
      version: 1,
      surface: "apple",
      durationSeconds: 12,
      events: [{ t: 5, kind: "tap", x: 0.5, y: 0.5, by: "user" }],
      agentSpans: [],
      loadSpans: [],
    };

    const plan = planDemo({ track, analysis });

    expect(plan.camera).toEqual([{ t: 0, zoom: 1, cx: 0.5, cy: 0.5 }]);
  });

  it("badges named keys and shortcuts but never a typed character, so a password typed key by key stays off the video", () => {
    const keys = ["s", "3", "Shift+Q", "Enter", "Meta+k", "Tab", "Tab"];
    const track: DemoTrack = {
      version: 1,
      surface: "browser",
      durationSeconds: 12,
      events: keys.map((label, index) => ({ t: 2 + index * 1.5, kind: "key" as const, label, by: "agent" as const })),
      agentSpans: [],
      loadSpans: [],
    };

    const texts = planDemo({ track, analysis }).badges.map((badge) => badge.text);

    expect(texts.length).toBeGreaterThanOrEqual(3);
    // A bare character, with or without Shift, is what was typed.
    for (const typed of ["S", "3", "Q", "Shift + Q"]) expect(texts.some((text) => text === typed || text.startsWith(`${typed} `))).toBe(false);
    expect(texts.some((text) => text.includes("Enter"))).toBe(true);
    expect(texts.some((text) => text.includes("K") && text.includes("+"))).toBe(true);
    expect(texts.some((text) => text.includes("Tab"))).toBe(true);
  });

  it("preserves real-time playback for sustained small moving-sprite gameplay even with agentSpans, while cutting idle and speeding up stationary spinners", () => {
    // 16s Pong-like rally: small moving ball (changed=0.002, box=2%x2%) bouncing
    // across the screen while the agent is thinking/waiting/running tools,
    // followed by 8s of idle with a 2Hz caret blink, followed by 8s of a
    // stationary spinner in one corner.
    const frames: DemoAnalysis["frames"] = [{ t: 0, changed: 1 }];
    for (let step = 1; step <= 160; step += 1) {
      const t = step * 0.1;
      const phase = (t % 2) / 2;
      const x = phase < 0.5 ? 0.1 + phase * 1.4 : 0.8 - (phase - 0.5) * 1.4;
      const y = 0.25 + 0.4 * Math.abs(Math.sin(t * 0.9));
      frames.push({ t, changed: 0.002, box: [x, y, 0.02, 0.02] });
    }
    // 16s..24s: stationary 2 Hz caret blink (tiny < 0.1% change) -> level 0 (cut)
    for (let step = 0; step < 16; step += 1) {
      frames.push({ t: 16.5 + step * 0.5, changed: 0.0004, box: [0.2, 0.2, 0.005, 0.02] });
    }
    // 24s..32s: stationary 10 Hz spinner in one corner -> level 1 (sped up)
    for (let step = 0; step < 80; step += 1) {
      frames.push({ t: 24.1 + step * 0.1, changed: 0.002, box: [0.9, 0.9, 0.03, 0.03] });
    }

    const gameplayAnalysis: DemoAnalysis = {
      version: 1,
      width: 1280,
      height: 720,
      durationSeconds: 32,
      frames,
    };
    const track: DemoTrack = {
      version: 1,
      surface: "browser",
      durationSeconds: 32,
      events: [{ t: 0.2, kind: "click", x: 0.5, y: 0.5, by: "agent" }],
      agentSpans: [
        { start: 0, end: 6, state: "thinking" },
        { start: 6, end: 12, state: "tool" },
        { start: 12, end: 32, state: "thinking" },
      ],
      loadSpans: [],
    };

    const plan = planDemo({ track, analysis: gameplayAnalysis });

    // The entire 16s gameplay stretch must play at 1x real time (not crushed to 2.5s or 4.7s).
    const gameplaySegments = plan.segments.filter((s) => s.sourceStart < 15.8 && s.sourceEnd > 0.2);
    const gameplayOutputSeconds = gameplaySegments.reduce((sum, s) => sum + (s.outputEnd - s.outputStart), 0);
    const gameplaySourceSeconds = gameplaySegments.reduce((sum, s) => sum + (s.sourceEnd - s.sourceStart), 0);
    expect(gameplaySourceSeconds).toBeGreaterThanOrEqual(15.5);
    expect(gameplayOutputSeconds).toBeGreaterThanOrEqual(15.5);
    expect(gameplayOutputSeconds / gameplaySourceSeconds).toBeCloseTo(1, 1);

    // The 16s of post-gameplay idle + stationary spinner while agent thinks must be crushed.
    expect(plan.durationSeconds).toBeLessThan(20);
  });
});
