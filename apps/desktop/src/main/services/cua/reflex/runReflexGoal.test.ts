import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { encode } from "jpeg-js";
import { PNG } from "pngjs";
import { afterEach, expect, it, vi } from "vitest";
import { runCuaAction } from "../../../../../../ade-cli/src/services/cuaActions";
import { localPerceptionService } from "../perception";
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
  vi.restoreAllMocks();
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
    answer({ ...button, confidence: 0.69 }), answer({ ...button, confidence: 0.69 }),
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
  replies.push(answer({ ...button, choice: "none" }), answer(box, 0, 0.69));
  const invisible = { ...args, driver: { ...args.driver, observe: async () => ({ revision: "v2", elements: [] }) } };
  expect(await runReflexGoal(invisible)).toMatchObject({ status: "escalate", steps: 0 });
  replies.push(answer({ ...button, choice: "none" }), Response.json({ answers: { done: noul(1), risky: noul(0), visible: noul(0) } }));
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

type Fields = Record<string, unknown>;
function drive(domain: string, goal: string, invoke: (method: string, args: Fields) => unknown,
  decide?: (state: string) => { choice: string; confidence?: number; done?: number }, replay = false) {
  const runtime = { sessionService: { get: () => ({ laneId: "lane" }) } };
  const args = { goal, noReplay: !replay, laneId: domain === "ios_simulator" ? undefined : "lane" };
  return runCuaAction(runtime, "caller", { domain, action: "do", args },
    async ({ action, args }) => ({ action, result: invoke(String(action), args as Fields) }), undefined, {
      projectId: "fixture", chatId: "chat", scout: false,
      fallback: decide && (async (_, lane) => lane !== "lane" ? null : ({ provider: "codex", availableModels: [], runPrompt: async ({ prompt }) => ({
        text: JSON.stringify({ confidence: 1, risky: 0, done: 0, ...decide(JSON.parse(prompt).state) }),
      }) })),
    });
}

it("grounds a missing canvas control in mobile pixels and stops on unsafe OCR or a changed target", async () => {
  const image = (width: number, marker: number, jpeg: boolean) => {
    const png = new PNG({ width, height: 360 });
    png.data.fill(255);
    for (let row = marker; row < marker + 10; row++) {
      for (let col = marker; col < marker + 10; col++) png.data.writeUInt32BE(0x000000ff, (row * width + col) * 4);
    }
    const bytes = jpeg ? encode(png, 85).data : PNG.sync.write(png);
    return "data:image/" + (jpeg ? "jpeg" : "png") + ";base64," + bytes.toString("base64");
  };
  const ocr = vi.spyOn(localPerceptionService, "ocr");
  for (const mode of ["ios", "android", "canvas", "no-effect", "risk", "low", "moved", "resized", "dialog", "app", "revision", "viewport"]) {
    const android = mode === "android";
    const original = image(360, 4, android);
    const live = image(mode === "resized" ? 380 : 360, mode === "moved" ? 180 : 40, android);
    const taps: Fields[] = [];
    const states: string[] = [];
    const reads: unknown[] = [];
    let captures = 0;
    ocr.mockResolvedValue({ ok: true, available: true, imgW: 360, imgH: 360, ocrMs: 1, boxes: [
      { text: "Noise", confidence: 0, cx: 70, cy: 70, w: 40, h: 20 },
      { text: mode === "risk" ? "Delete workspace" : "Unscored", confidence: null, cx: 180, cy: 180, w: 50, h: 30 },
      { text: "Draw", confidence: android ? 0.3 : 0.5, cx: 180, cy: 180, w: 40, h: 20 },
    ] });
    const output = await drive(android ? "android_emulator" : "ios_simulator", "Draw", (method, args) => {
      const late = captures === 2;
      if (method === "getForegroundApp") return { bundleId: late && mode === "app" ? "other" : "canvas" };
      if (method === "getScreenSnapshot") {
        reads.push(args.fresh);
        return { deviceUdid: "device", viewport: { width: late && mode === "viewport" ? 320 : 180, height: 180 },
          revision: late && mode === "revision" ? 2 : 1,
          elements: [{ role: late && mode === "dialog" ? "Alert" : "Button", ref: "tab",
            label: taps.length && mode !== "canvas" && mode !== "no-effect" ? "Drawn" : "Canvas" }] };
      }
      if (method === "frame") {
        const dataUrl = taps.length && mode === "canvas" ? image(360, 180, false) : captures++ ? live : original;
        return { dataUrl, width: 1, height: 1 };
      }
      taps.push({ method, ...args });
      return { ok: true };
    }, (state) => {
      states.push(state);
      if (taps.length) return { choice: "none", done: 1 };
      return state.includes('"e1":"Canvas"') ? { choice: "none" } : { choice: "e1", confidence: mode === "low" ? 0.69 : 0.7 };
    });
    expect(states[1], mode).toContain('"e1":"Draw"');
    expect(states[1]).not.toMatch(/Noise|Unscored|Delete workspace/);
    expect(reads[0]).toBeUndefined();
    expect(reads.slice(1).every((read) => read === true)).toBe(true);
    if (mode === "ios" || android || mode === "canvas" || mode === "no-effect") {
      const outcome = mode === "no-effect" ? { status: "escalate", reason: "unconfirmed" } : { status: "done" };
      expect(output).toMatchObject({ result: { ...outcome, steps: 1 } });
      expect(taps).toEqual([expect.objectContaining({ method: "tap", x: 90, y: 90 })]);
    } else {
      expect(taps, mode).toEqual([]);
      expect(output).toMatchObject({ result: { status: mode === "low" ? "escalate" : "blocked_safety" } });
    }
  }
});

it("uses enabled iOS refs in order and stops after the Electron status confirms the last click", async () => {
  const refs: string[] = [];
  const states: string[] = [];
  const result = await drive("ios_simulator", "Open General then About", (method, args) => {
    if (method === "getForegroundApp") return { bundleId: "com.apple.Preferences" };
    if (method === "getScreenSnapshot") return {
      deviceUdid: "iphone", screen: { width: 390, height: 844, scale: 3 },
      elements: [{ elementType: "Button", label: "General", ref: "disabled", metadata: { accessibility: { enabled: false } } },
        { elementType: "Button", label: ["General", "About", "Back"][refs.length], ref: "id:" + refs.length,
          frame: { x: 5, y: 15, width: 80, height: 40 }, metadata: { enabled: true } }],
    };
    refs.push((args.query as { ref: string }).ref);
    return { ok: true };
  }, (state) => {
    states.push(state);
    return { choice: "e1", done: refs.length === 2 ? 1 : 0 };
  });
  expect(result).toMatchObject({ result: { status: "done", steps: 2 } });
  expect(refs).toEqual(["id:0", "id:1"]);
  expect(JSON.parse(states[2].split("\n")[0]).history).toEqual([
    { step: 0, kind: "click", label: "General" }, { step: 1, kind: "click", label: "About" },
  ]);
  const url = "https://settings.test/";
  const session = { id: "session", cdpTargetId: "window" };
  let saves = 0;
  const observation = () => ({ sessionId: session.id, cdpTargetId: session.cdpTargetId, url,
    batchGuard: JSON.stringify([1, url, []]), dom: { textKey: String(saves), elements: [{ handle: "save", label: "Save Appearance" }] } });
  const saved = await drive("app_control", "Save Appearance", (method) => {
    if (method === "observe") return observation();
    if (method === "getSnapshot") return { url, session, elements: [
      { role: "textbox", value: "private-input" },
      { role: "status", label: saves ? "Appearance updated" : "Appearance pending" },
      { role: null, tagName: "div", value: null, label: saves ? "Saved: Dark Mode On" : "Unsaved changes" },
    ] };
    saves++;
    return { ok: true, observation: observation() };
  }, (state) => {
    states.push(state);
    return { choice: "e1", done: state.includes("Saved: Dark Mode On") ? 1 : 0 };
  });
  expect(saved).toMatchObject({ result: { status: "done", steps: 1 } });
  expect(saves).toBe(1);
  expect(states.at(-1)).toContain("Appearance updated");
  expect(states.at(-1)).not.toContain("private-input");
});

it("rebinds a mobile tap after a clock tick only when the same control is uniquely actionable", async () => {
  const target = { ref: "row:1", role: "Switch", text: "Wi-Fi", identifier: "wifi", enabled: true, checked: false };
  const live = { ...target, ref: "row:2" };
  const clock = { role: "TextView", packageName: "com.android.systemui", identifier: "clock", text: "10:00" };
  const run = async (rows: object[], app = "settings") => {
    let reads = 0;
    const taps: unknown[] = [];
    const reply = await drive("android_emulator", "Turn on Wi-Fi", (method, args) => {
      if (method === "getForegroundApp") return { packageName: reads === 1 ? "settings" : app };
      if (method === "tapElement") {
        taps.push((args.query as Fields).ref);
        return { ok: true };
      }
      const elements = ++reads === 1 ? [target, clock] : reads === 2
        ? [{ ...clock, text: "10:01" }, ...rows] : [{ ...live, checked: true }];
      return { elements };
    }, () => ({ choice: "e1", done: taps.length ? 1 : 0 }));
    return { taps, reply };
  };
  expect(await run([live])).toMatchObject({ taps: ["row:2"], reply: { result: { steps: 1, status: "done" } } });
  const blocked = { taps: [], reply: { result: { status: "blocked_safety", steps: 0 } } };
  for (const rows of [
    [], [live, target], [live, { role: "Modal" }], [live, { role: "Sheet" }], [live, { ...clock, ref: live.ref }],
    [{ ...live, identifier: "other" }], [{ ...live, role: "Button" }], [{ ...live, text: "Delete" }],
    [{ ...live, enabled: false }], [{ ...live, checked: true }], [{ ...live, visible: false }],
  ]) expect(await run(rows)).toMatchObject(blocked);
  expect(await run([live], "other")).toMatchObject(blocked);
});

it("binds a recycled Android Open button to the item outside its Actions wrapper", async () => {
  for (const [before, after] of [["Document A", "Document B"], ["12:00", "13:00"], ["Document A", "Document A"]]) {
    const changed = before !== after;
    let reads = 0;
    const taps: unknown[] = [];
    const result = await drive("android_emulator", "Open " + before, (method, args) => {
      if (method === "getForegroundApp") return { packageName: "files" };
      if (method === "tapElement") {
        taps.push((args.query as Fields).ref);
        return { ok: true };
      }
      if (taps.length) return { elements: [{ role: "TextView", text: before + " opened" }] };
      const fresh = ++reads > 1;
      const row = fresh ? "0.2" : "0.1";
      return { elements: [
        { role: "TextView", path: "0.0", packageName: "com.android.systemui", identifier: "battery", text: fresh ? "87%" : "88%" },
        { role: "TextView", path: row + ".0", packageName: "files", text: fresh ? after : before },
        { role: "ViewGroup", path: row + ".1", label: "Actions" },
        { role: "Button", path: row + ".1.0", identifier: "open", text: "Open", ref: fresh ? "live" : "old" },
      ] };
    }, () => ({ choice: "e1", done: taps.length ? 1 : 0 }));
    expect(taps).toEqual(changed ? [] : ["live"]);
    expect(result).toMatchObject({ result: { status: changed ? "blocked_safety" : "done" } });
  }
});

it("keeps Electron context optional while refusing a changed target before the next click", async () => {
  for (const changed of [false, true]) {
    const clicks: unknown[] = [];
    let switched = false;
    const url = "https://app.test";
    const reply = await drive("app_control", "Open settings and view details", (method, args) => {
      if (method === "getSnapshot") {
        if (!changed) throw new Error("Renderer temporarily unavailable");
        if (clicks.length > 0) {
          switched = true;
          return { session: { id: "s", cdpTargetId: "other" }, url };
        }
        return { session: { id: "s", cdpTargetId: "window" }, url, elements: [] };
      }
      if (method === "agentClick") {
        clicks.push(args.handle);
        return { ok: true };
      }
      const label = ["Settings", "Details", "Back"][clicks.length];
      return {
        sessionId: "s", cdpTargetId: switched ? "other" : "window", url,
        batchGuard: JSON.stringify([1, url, []]),
        dom: { elements: [{ handle: label, label, role: "button", selector: "#open" }] },
      };
    }, () => ({ choice: "e1", done: clicks.length === 2 ? 1 : 0 }));
    expect(clicks).toEqual(changed ? ["Settings"] : ["Settings", "Details"]);
    expect(reply).toMatchObject({ result: changed ? { status: "blocked_safety" } : { status: "done", steps: 2 } });
  }
});

it("rechecks a cached Android switch before replay can skip the only tap", async () => {
  const home = mkdtempSync(join(tmpdir(), "reflex-toggle-"));
  vi.stubEnv("ADE_HOME", home);
  try {
    let checked = false, enabled = true, taps = 0;
    const model = vi.fn(() => ({ choice: "e1", done: checked ? 1 : 0 }));
    const run = () => drive("android_emulator", "Turn on Dark Mode", (method, args) => {
      if (method === "getForegroundApp") return { packageName: "settings" };
      if (method === "getScreenSnapshot") {
        const cached = taps > 0 && !args.fresh;
        return { cached, elements: [{ ref: "dark", role: "switch", label: "Dark Mode",
          enabled: cached || enabled, checked: cached || checked }] };
      }
      if (method !== "tapElement") throw new Error(method);
      checked = !checked;
      taps++;
      return { ok: true };
    }, model, true);
    expect(await run()).toMatchObject({ result: { status: "done", steps: 1 } });
    model.mockClear();
    checked = false;
    expect(await run()).toMatchObject({ result: { status: "done", tier: "replay", steps: 1 } });
    expect(await run()).toMatchObject({ result: { status: "done", tier: "replay", steps: 0 } });
    enabled = false;
    expect(await run()).toMatchObject({ result: { status: "escalate", steps: 0 } });
    expect(taps).toBe(2);
    expect(model).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  }
});

it("chains confirmed AX buttons with native checks and stops the chain on a sheet", async () => {
  const home = mkdtempSync(join(tmpdir(), "reflex-chain-"));
  vi.stubEnv("ADE_HOME", home);
  try {
    let value = 0, reads = 0, sheet = false;
    const presses: Fields[] = [];
    const model = vi.fn(() => ({ choice: "e" + (value + 1), done: value === 3 ? 1 : 0 }));
    const observe = () => ({
      id: ++reads, guardedPress: true, windows: [{ id: 7, bundleId: "calc" }],
      elements: [...["Eight", "Plus", "Four"].map((label) => ({
        label, handle: label, windowId: 7, enabled: true, role: "AXButton", actions: ["AXPress"],
      })), { role: sheet && value === 2 ? "AXSheet" : "AXStaticText", value: String(value) }],
    });
    const run = () => {
      value = reads = presses.length = 0;
      return drive("mac_desktop", "Click Eight, Plus and Four", (method, args) => {
        if (method === "observe") return observe();
        presses.push(args);
        value++;
        return args.guardedPress ? { silent: true } : { observation: observe() };
      }, model, true);
    };
    expect(await run()).toMatchObject({ result: { status: "done", steps: 3 } });
    expect(reads).toBe(7);
    model.mockClear();
    expect(await run()).toMatchObject({ result: { status: "done", tier: "replay", steps: 3 } });
    expect(presses.map(({ handle, guardedPress }) => [handle, guardedPress])).toEqual([
      ["Eight", undefined], ["Plus", true], ["Four", true],
    ]);
    expect(reads).toBe(5);
    sheet = true;
    expect(await run()).toMatchObject({ result: { status: "blocked_safety" } });
    expect(presses).toHaveLength(2);
    expect(model).not.toHaveBeenCalled();
  } finally {
    vi.unstubAllEnvs();
    rmSync(home, { recursive: true, force: true });
  }
});

it("falls back to OCR on a truncated accessibility tree, retries stale dispatches up to 2x, settles slow step-0 pages, and reports driver cause", async () => {
  // 1. O-04: truncated accessibility tree falls through to OCR instead of aborting at 0 steps.
  const png = new PNG({ width: 360, height: 360 });
  png.data.fill(255);
  const dataUrl = "data:image/png;base64," + PNG.sync.write(png).toString("base64");
  const ocr = vi.spyOn(localPerceptionService, "ocr").mockResolvedValue({
    ok: true, available: true, imgW: 360, imgH: 360, ocrMs: 1,
    boxes: [{ text: "Continue", confidence: 0.9, cx: 180, cy: 180, w: 80, h: 30 }],
  });
  const taps: Fields[] = [];
  const truncatedResult = await drive("ios_simulator", "Continue", (method, args) => {
    if (method === "getForegroundApp") return { bundleId: "com.example.app" };
    if (method === "getScreenSnapshot") {
      return {
        deviceUdid: "device",
        truncated: true,
        viewport: { width: 180, height: 180 },
        elements: taps.length ? [{ role: "Button", ref: "done", label: "Finished" }] : [],
      };
    }
    if (method === "frame") return { dataUrl, width: 360, height: 360 };
    taps.push({ method, ...args });
    return { ok: true };
  }, (state) => (taps.length ? { choice: "none", done: 1 } : state.includes('"e1":"Continue"') ? { choice: "e1", confidence: 0.95 } : { choice: "none" }));
  expect(truncatedResult).toMatchObject({ result: { status: "done", steps: 1 } });
  expect(taps).toHaveLength(1);
  ocr.mockRestore();

  // 2. Stale vs blocked: stale retries up to 2x and succeeds; exhausted stale escalates (not blocked_safety).
  vi.stubGlobal("fetch", async () => answer(button));
  let staleCount = 0;
  const staleDriver: ReflexSurfaceDriver = {
    observe: async () => ({ revision: "v" + staleCount, elements: [{ ref: "ok", label: "Go back" }] }),
    act: async () => (++staleCount <= 2 ? "stale" : "done"),
  };
  expect(await runReflexGoal({ ...base, jev: service(), driver: staleDriver }))
    .toMatchObject({ status: "done", steps: 1 });
  expect(staleCount).toBe(3);

  const alwaysStale: ReflexSurfaceDriver = {
    observe: async () => ({ revision: "v", elements: [{ ref: "ok", label: "Go back" }] }),
    act: async () => "stale",
  };
  expect(await runReflexGoal({ ...base, jev: service(), driver: alwaysStale }))
    .toMatchObject({ status: "escalate", reason: "unconfirmed", steps: 0, detail: expect.stringMatching(/retries/i) });

  // 3. Step-0 settle retry recovers when an initially empty page hydrates.
  let step0Reads = 0;
  const slowDriver: ReflexSurfaceDriver = {
    observe: async () => (++step0Reads === 1
      ? { revision: "loading", elements: [] }
      : { revision: "ready", elements: [{ ref: "btn", label: "Go back" }] }),
    act: async () => "done",
  };
  expect(await runReflexGoal({ ...base, jev: service(), driver: slowDriver }))
    .toMatchObject({ status: "done", steps: 1 });
  expect(step0Reads).toBe(2);

  // 4. Structured cause/detail returned on driver_failed instead of swallowed error.
  const failingDriver: ReflexSurfaceDriver = {
    observe: async () => { throw new Error("CDP target closed unexpectedly"); },
    act: async () => "done",
  };
  expect(await runReflexGoal({ ...base, jev: service(), driver: failingDriver }))
    .toMatchObject({ status: "escalate", reason: "driver_failed", cause: "CDP target closed unexpectedly", detail: "CDP target closed unexpectedly" });

  // 5. Direct single-control goal completes on replay without looping to a missing step 1.
  let replayedClicked = false;
  const replayDriver: ReflexSurfaceDriver = {
    observe: async () => ({
      revision: replayedClicked ? "r2" : "r1",
      elements: replayedClicked ? [] : [{ ref: "ready", label: "Continue to Drafts" }],
    }),
    act: async () => { replayedClicked = true; return "observed"; },
  };
  const replayMemory: NonNullable<ReflexGoal["memory"]> = {
    match: () => ({ status: "hit", ref: "ready", label: "Continue to Drafts", risky: 0 }),
    recordHealedStep: async () => {},
  };
  expect(await runReflexGoal({
    ...base,
    goal: "click Continue to Drafts",
    jev: service(),
    driver: replayDriver,
    memory: replayMemory,
  })).toMatchObject({ status: "done", steps: 1, tier: "replay" });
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
  const answer = JSON.stringify({ choice: "e1", confidence: 0.82, done: 0, risky: 0 });
  const runPrompt = vi.fn(async () => ({ text: answer, inputTokens: 57 }))
    .mockResolvedValueOnce({ text: "Here is my pick:\n```json\n" + answer + "\n```", inputTokens: 57 })
    .mockResolvedValueOnce({ text: answer + "\nThis matches the goal.", inputTokens: 57 });
  const act = vi.fn<Parameters<ReflexSurfaceDriver["act"]>, ReturnType<ReflexSurfaceDriver["act"]>>().mockResolvedValue("done");
  const args: ReflexGoal = {
    ...base, jev, goal: "Open private-goal", surface: "windows_desktop",
    modelFallback: { provider: "codex", availableModels: [], runPrompt },
    driver: {
      act, observe: async () => ({ revision: "private-revision", elements: [{ ref: "private-ref", label: "https://private-screen.test/" }] }),
    },
  };
  for (let i = 0; i < 5; i++) expect(await runReflexGoal(args)).toMatchObject({ status: "done", tier: "cheap_model" });
  for (const invalid of [answer.replace("0.82", "1.1"), answer.replace("e1", "e9"), "[" + answer + "]", answer + answer]) {
    runPrompt.mockResolvedValueOnce({ text: "```json\n" + invalid + "\n```", inputTokens: 57 });
    expect(await runReflexGoal(args)).toMatchObject({ status: "escalate", reason: "uncertain" });
  }
  expect(act).toHaveBeenCalledTimes(5);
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

it("resolves multi-step deterministic fill/select/click goals locally with zero LLM calls and refuses recycled-row replay", async () => {
  const fetchSpy = vi.fn();
  vi.stubGlobal("fetch", fetchSpy);
  const dispatched: unknown[] = [];
  let rev = 1;
  const driver: ReflexSurfaceDriver = {
    observe: async () => ({
      revision: "r" + rev++,
      timeOrigin: 1000,
      elements: [
        { ref: "e-email", label: "Email", tagName: "input", editable: true },
        {
          ref: "e-cat",
          label: "Category",
          tagName: "select",
          options: [
            { value: "alerts", label: "Alerts" },
            { value: "billing", label: "Billing" },
          ],
        },
        { ref: "e-date", label: "Date", tagName: "input", editable: true },
        { ref: "e-save", label: "Save", tagName: "button" },
        { ref: "e-submit", label: "Submit", tagName: "button" },
      ],
    }),
    act: async (action) => {
      dispatched.push(action);
      return "observed";
    },
  };

  // 1. Two-step fill + click completes locally with zero model/vision calls.
  expect(await runReflexGoal({
    ...base,
    maxSteps: 6,
    surface: "browser",
    goal: "fill Email with ada@test.com and click Submit",
    driver,
  })).toMatchObject({ status: "done", steps: 2, tier: "local" });
  expect(dispatched).toEqual([
    { kind: "fill", ref: "e-email", value: "ada@test.com" },
    { kind: "click", ref: "e-submit" },
  ]);
  expect(fetchSpy).not.toHaveBeenCalled();

  // 2. Three-step pick + fill date + click Save completes locally with zero model calls.
  dispatched.length = 0;
  expect(await runReflexGoal({
    ...base,
    maxSteps: 6,
    surface: "browser",
    goal: "pick alerts, fill date 2026-12-25, and click Save",
    driver,
  })).toMatchObject({ status: "done", steps: 3, tier: "local" });
  expect(dispatched).toEqual([
    { kind: "select", ref: "e-cat", option: "Alerts", optionValue: "alerts" },
    { kind: "fill", ref: "e-date", value: "2026-12-25" },
    { kind: "click", ref: "e-save" },
  ]);
  expect(fetchSpy).not.toHaveBeenCalled();

  // 3. Replay mismatch (recycled row context_changed) triggers fresh observe and never clicks the stale slot.
  let observeCalls = 0;
  const mismatchActs: unknown[] = [];
  const mismatchDriver: ReflexSurfaceDriver = {
    observe: async () => {
      observeCalls += 1;
      return {
        revision: "m" + observeCalls,
        timeOrigin: 2000,
        elements: observeCalls === 1
          ? [{ ref: "slot0", label: "Open", context: "Bob Chen bob@example.com" }]
          : [
              { ref: "slot0", label: "Open", context: "Bob Chen bob@example.com" },
              { ref: "slot1", label: "Continue", context: "Alice Rivera alice@example.com" },
            ],
      };
    },
    act: async (action) => {
      mismatchActs.push(action);
      return "done";
    },
  };
  const mismatchMemory: NonNullable<ReflexGoal["memory"]> = {
    match: () => ({ status: "mismatch", reason: "context_changed" }),
    recordHealedStep: async () => {},
  };
  expect(await runReflexGoal({
    ...base,
    surface: "browser",
    goal: "click Continue",
    driver: mismatchDriver,
    memory: mismatchMemory,
  })).toMatchObject({ status: "done", steps: 1, tier: "local" });
  expect(observeCalls).toBe(2);
  expect(mismatchActs).toEqual([{ kind: "click", ref: "slot1" }]);
});
