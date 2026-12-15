import { PNG } from "pngjs";
import { afterEach, expect, it, vi } from "vitest";
import { BACKGROUND_UTILITY_CODEX_MODEL_ID } from "../../../../shared/backgroundUtilityModel";
import { connectCuaAnalytics, flushCuaAnalytics, resetCuaAnalyticsForTesting } from "../../analytics/cuaProductAnalytics";
import { createJevService } from "../../jev/jevService";
import { imageDimensions } from "../../shared/imageDimensions";
import { runReflexGoal, type ReflexFrame, type ReflexGoal, type ReflexSurfaceDriver } from "./index";

const captureProblem = vi.hoisted(() => vi.fn());
vi.mock("../../../../shared/sentry/capture", async (original) => ({ ...await original<object>(), captureProblem }));

afterEach(() => {
  resetCuaAnalyticsForTesting();
  captureProblem.mockReset();
  vi.unstubAllGlobals();
});

function service(create = createJevService) {
  return create({
    logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    isEnabled: () => true,
    bonus: { baseUrl: () => "https://directory.test", accountToken: async () => "test-account" },
  });
}

function frame(width: number, height: number): ReflexFrame {
  return { width, height, bytes: PNG.sync.write(new PNG({ width, height })) };
}

const noul = (value: number) => ({ type: "noul", noul: value });
function answer(target: object, risky = 0, visible = 1) {
  return Response.json({ answers: { target, risky: noul(risky), done: noul(0), visible: noul(visible) }, usage: { input_tokens: 123 } });
}

const button = { type: "choice", choice: "e1", confidence: 0.96 };
const box = { type: "box", box: { left: 0.59, right: 0.61, top: 0.49, bottom: 0.51 }, confidence: null };
const base = { surface: "ios_sim", scopeKey: "private-scope", goal: "Go back", maxSteps: 1 } as const;

it("heals a stale replay only after a guarded click, grounding a missed icon through OCR and two bonus images", async () => {
  type RequestBody = {
    questions: { target: { criteria: Record<string, string> } };
    assets: Record<string, { format: string }>;
    state: string | { screen: string };
  };
  const calls: Array<{ url: string; headers: Headers; body: RequestBody }> = [];
  const replies = [
    answer({ ...button, confidence: 0.69 }), answer(button),
    answer(box), answer({ ...box, box: { left: 0.2, right: 0.3, top: 0.4, bottom: 0.6 } }),
  ];
  vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
    calls.push({ url, headers: new Headers(init.headers), body: JSON.parse(String(init.body)) });
    return replies.shift();
  });
  const act = vi.fn<Parameters<ReflexSurfaceDriver["act"]>, ReturnType<ReflexSurfaceDriver["act"]>>().mockResolvedValue("done");
  const recordHealedStep = vi.fn();
  const cropZoomRegion = vi.fn(async () => frame(720, 560));
  const jev = service();
  const args: ReflexGoal = {
    ...base, jev,
    memory: { match: () => ({ status: "hit", ref: "stale", label: "Back", risky: 0 }), recordHealedStep },
    driver: {
      act, observe: async () => ({ revision: "v1", elements: Array.from({ length: 300 }, (_, i) => ({ ref: String(i), label: "Home" })) }),
      captureFrame: async () => frame(1000, 800),
    },
    perception: { ocr: async () => [{ text: "Bark", cx: 40, cy: 50, confidence: 0.4 }], cropZoomRegion },
  };
  expect(await runReflexGoal(args)).toMatchObject({ status: "done", steps: 1, tier: "jev_vision" });
  expect(jev.status().today).toMatchObject({ sent: 4, inputTokens: 492, answeredByRoute: { free: 2, bonus: 2 } });
  expect(Object.keys(calls[0]!.body.questions.target.criteria)).toHaveLength(181);
  expect(calls[1]!.body.state).toContain("Bark");
  expect(calls).toHaveLength(4);
  for (const call of calls.slice(0, 2)) {
    expect(call.url).toContain("opencode.ai/");
    expect(call.headers.has("authorization")).toBe(false);
    expect(call.body.assets).toBeUndefined();
  }
  for (const call of calls.slice(2)) {
    expect(call.url).toBe("https://directory.test/jev/systemone");
    expect(call.headers.get("TypeSafe-Danger-Zone-Images")).toBe("true");
    expect(call.body).toMatchObject({ model: "jev-latest", questions: { target: { type: "box" }, visible: { type: "noul" }, risky: { type: "noul" } } });
    if (typeof call.body.state === "string") throw new Error("Image reference missing");
    expect(call.body.assets[call.body.state.screen].format).toBe("png");
  }
  expect(cropZoomRegion).toHaveBeenCalledWith(expect.anything(), { x: 420, y: 260, width: 360, height: 280 });
  expect(act).toHaveBeenCalledWith({ kind: "click", point: { x: 510, y: 400 } }, "v1");
  expect(recordHealedStep).toHaveBeenCalledWith(expect.objectContaining({ step: 0 }), act.mock.calls[0]![0], "", 0);
  replies.push(answer(button, 0, 1), answer(box, 0, 0.69));
  const invisible = { ...args, driver: { ...args.driver, observe: async () => ({ revision: "v2", elements: [] }) } };
  expect(await runReflexGoal(invisible)).toMatchObject({ status: "escalate", steps: 0 });
  replies.push(answer(button), Response.json({ answers: { done: noul(1), risky: noul(0), visible: noul(0) } }));
  expect(await runReflexGoal(invisible)).toMatchObject({ status: "done", steps: 0, tier: "jev_vision" });
  expect(act).toHaveBeenCalledTimes(1);
  expect(recordHealedStep).toHaveBeenCalledTimes(1);
});

it("rejects ambiguous picks and maps a wire-budgeted desktop image back to original pixels", async () => {
  const width = 1920;
  const height = 1080;
  const png = new PNG({ width, height });
  png.data.fill(255);
  const bytes = PNG.sync.write(png, { deflateLevel: 0 });
  expect(bytes.length).toBeGreaterThan(512 * 1024);
  const requests: string[] = [];
  vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
    requests.push(String(init.body));
    return requests.length <= 2 ? answer(button) : answer(box);
  });
  const act = vi.fn().mockResolvedValue("done");
  const elements = [{ ref: "a", label: "Open" }, { ref: "b", label: " Open " }];
  const result = await runReflexGoal({
    ...base, surface: "windows_desktop", jev: service(), goal: "Open the second project",
    driver: {
      act, observe: async () => ({ revision: "desktop", elements }),
      captureFrame: async () => ({ bytes, width, height }),
    },
    perception: { ocr: async () => [50, 150].map((cy) => ({ text: "Open", cx: 90, cy, confidence: 1 })) },
  });
  expect(result).toMatchObject({ status: "done", tier: "jev_vision" });
  expect(requests).toHaveLength(3);
  expect(Buffer.byteLength(requests[2]!)).toBeLessThanOrEqual(512 * 1024);
  const payload = JSON.parse(requests[2]!);
  const encoded = Buffer.from(payload.assets[payload.state.screen].data_base64, "base64");
  expect(imageDimensions(encoded)).toEqual({ width: 1568, height: 882 });
  expect(act.mock.calls).toEqual([[{ kind: "click", point: { x: 1152, y: 540 } }, "desktop"]]);
});

it.each([
  ["Delete draft", "Delete Workspace", 0.01],
  ["Delete old draft", "Delete Workspace", 0.01],
  ["Do not delete workspace", "Delete Workspace", 0],
  ["Open plans", "Upgrade $500/mo", 0],
  ["Read settings", "Allow full access", 0],
  ["Continue", "Continue", 0.60],
] as const)("freezes both replay and model picks for %s → %s", async (goal, label, risky) => {
  const act = vi.fn();
  const captureFrame = vi.fn();
  const fetch = vi.fn(async () => answer(button, risky));
  vi.stubGlobal("fetch", fetch);
  const args = {
    ...base, goal, jev: service(),
    driver: { act, captureFrame, observe: async () => ({ revision: "v", elements: [{ ref: "x", label }] }) },
  };
  const memory = { match: () => ({ status: "hit" as const, ref: "x", label, risky }), recordHealedStep: vi.fn() };
  const blocked = { status: "blocked_safety", candidateLabel: label, steps: 0 };
  expect(await runReflexGoal({ ...args, memory })).toMatchObject(blocked);
  expect(fetch).not.toHaveBeenCalled();
  expect(await runReflexGoal(args)).toMatchObject(blocked);
  expect(act).not.toHaveBeenCalled();
  expect(captureFrame).not.toHaveBeenCalled();
});

it("backs off both capped routes, keeps fallback on the session provider and sends only closed telemetry", async () => {
  // This scenario opens process-wide breakers. Keep them out of other cases.
  vi.resetModules();
  const jev = service((await import("../../jev/jevService")).createJevService);
  const sent: unknown[] = [];
  connectCuaAnalytics({
    getExportConsentSince: () => new Date(0).toISOString(),
    captureInternal: (event) => { sent.push(event); return { accepted: true, reason: "accepted" }; },
  }, "api");
  const urls: string[] = [];
  vi.stubGlobal("fetch", async (url: string) => {
    urls.push(url);
    return new Response("private-error", { status: 429, headers: { "retry-after": "3600" } });
  });
  const runPrompt = vi.fn(async () => ({ text: JSON.stringify({ choice: "e1", confidence: 0.82, done: 0, risky: 0 }), inputTokens: 57 }));
  const act = vi.fn<Parameters<ReflexSurfaceDriver["act"]>, ReturnType<ReflexSurfaceDriver["act"]>>().mockResolvedValue("done");
  const args: ReflexGoal = {
    ...base, jev, goal: "Open private-goal", surface: "windows_desktop",
    modelFallback: { provider: "codex", availableModels: [], runPrompt },
    driver: {
      act, observe: async () => ({ revision: "private-revision", elements: [{ ref: "private-ref", label: "https://private-screen.test/" }] }),
    },
  };
  for (let i = 0; i < 5; i++) expect(await runReflexGoal(args)).toMatchObject({ status: "done", tier: "cheap_model" });
  expect(urls).toEqual(["https://opencode.ai/inference/systemone/v1/systemone", "https://directory.test/jev/systemone"]);
  expect(runPrompt).toHaveBeenCalledWith(expect.objectContaining({ modelId: BACKGROUND_UTILITY_CODEX_MODEL_ID }));
  expect(act).toHaveBeenCalledWith({ kind: "click", ref: "private-ref" }, "private-revision");
  flushCuaAnalytics();
  expect(sent).toEqual(expect.arrayContaining([
    expect.objectContaining({ event: "cua_jev_route", properties: expect.objectContaining({ route: "opencode_free", cap_hit_reason: "free_spent" }) }),
    expect.objectContaining({ event: "cua_jev_route", properties: expect.objectContaining({ route: "daex_bonus", cap_hit_reason: "key_spent" }) }),
    expect.objectContaining({ event: "cua_jev_route", properties: expect.objectContaining({ route: "fallback_cheap_model", mode: "text", input_tokens: 57 }) }),
    expect.objectContaining({ event: "cua_action", properties: expect.objectContaining({ execution_tier: "cheap_model", confidence_bucket: "80_95" }) }),
  ]));
  expect(captureProblem).toHaveBeenCalledTimes(1);
  expect(JSON.stringify([sent, captureProblem.mock.calls])).not.toMatch(/private-|https:|test-account/);
});
