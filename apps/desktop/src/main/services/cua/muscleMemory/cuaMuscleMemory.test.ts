import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CuaFlowStepInput, CuaLiveElement } from "../../../../shared/types/cuaMuscleMemory";
import type { ProductAnalyticsCapture } from "../../../../shared/types/productAnalytics";
import { connectCuaAnalytics, flushCuaAnalytics, resetCuaAnalyticsForTesting } from "../../analytics/cuaProductAnalytics";
import {
  fingerprintElement, lookupFlow, matchStep, pruneStaleFlows, recordFlow, recordHealedStep, recordReplayOutcome,
} from "./cuaMuscleMemory";

const DAY_MS = 24 * 60 * 60_000;
const key = { surface: "windows_desktop", scopeKey: "com.example.settings", goalKey: "Turn on dark mode" } as const;

let home: string;
let sent: ProductAnalyticsCapture[];
const previousHome = process.env.ADE_HOME;
const cacheDir = () => path.join(home, "cache", "cua-muscle-memory");
const files = () => fs.readdirSync(cacheDir());
const onDisk = () => files().map((name) => name + fs.readFileSync(path.join(cacheDir(), name), "utf8")).join("\n");
const outcomes = () => {
  flushCuaAnalytics();
  return sent.map(({ properties }) => properties?.outcome);
};

const button = (label: string, extra: Partial<CuaLiveElement> = {}): CuaLiveElement => ({ role: "Button", title: label, handle: `live:${label}`, ...extra });
const saveFlow = (goalKey: string, steps: CuaFlowStepInput[] = [{ action: "click", target: { role: "button", label: "Save" } }]) =>
  recordFlow({ ...key, goalKey, steps });

beforeEach(() => {
  home = fs.mkdtempSync(path.join(os.tmpdir(), "cua-muscle-memory-"));
  process.env.ADE_HOME = home;
  sent = [];
  connectCuaAnalytics({
    captureInternal: (event) => {
      sent.push(event);
      return { accepted: true };
    },
    getExportConsentSince: () => new Date(0).toISOString(),
  }, "api");
});

afterEach(() => {
  resetCuaAnalyticsForTesting();
  if (previousHome === undefined) delete process.env.ADE_HOME;
  else process.env.ADE_HOME = previousHome;
  fs.rmSync(home, { recursive: true, force: true });
});

describe("cua muscle memory", () => {
  it("replays a flow, refuses a renamed button, and replays all of it after the heal", () => {
    const settings = button("Settings");
    const appearance = button("Appearance");
    const darkMode = button("Dark Mode", { role: "CheckBox" });
    const before = [settings, appearance, darkMode];
    const steps = before.map((element, index): CuaFlowStepInput => {
      const action = index === 2 ? "toggle" : "click";
      const made = fingerprintElement(action, element, before);
      if (!made.ok) throw new Error(made.reason);
      return { action, target: made.fingerprint };
    });
    expect(recordFlow({ ...key, steps }).recorded).toBe(true);

    const nightTheme = button("Night Theme", { role: "CheckBox" });
    const after = [nightTheme, button("Language"), appearance, settings];
    const first = lookupFlow(key)!;
    expect(first.steps.map((step) => matchStep(step, after))).toEqual([
      { matched: true, element: settings, ref: "live:Settings" },
      { matched: true, element: appearance, ref: "live:Appearance" },
      { matched: false, reason: "missing_target" },
    ]);
    const healed = fingerprintElement("toggle", nightTheme, after);
    if (!healed.ok) throw new Error(healed.reason);
    const heal = { flowId: first.flowId, stepIndex: 2, newFingerprint: healed.fingerprint, healMs: 800 };
    expect(recordHealedStep(heal).recorded).toBe(true);

    const second = lookupFlow(key)!;
    expect(second.steps.map((step) => matchStep(step, after).matched)).toEqual([true, true, true]);
    recordReplayOutcome({ flowId: second.flowId, outcome: "hit", savedMs: 4_000 });
    expect(outcomes()).toEqual(["healed", "hit"]);

    // A newer recording of the same goal has other steps: an old heal must not land in them.
    saveFlow(key.goalKey, [steps[0]!, steps[1]!, { action: "click", target: { role: "button", label: "Delete" } }]);
    expect(recordHealedStep(heal)).toEqual({ recorded: false, reason: "flow_replaced" });
  });

  it.each<[string, CuaLiveElement[], string]>([
    ["a dialog on top", [button("Delete", { context: "Alice" }), { role: "AXSheet", title: "Are you sure?" }], "unexpected_modal"],
    ["a Windows dialog on top", [button("Delete", { context: "Alice" }), { role: "Window", title: "Confirm", parentIndex: 0 }], "unexpected_modal"],
    ["two targets that fit", [button("Delete", { context: "Alice" }), button("Delete", { context: "Alice" })], "ambiguous_target"],
    ["only another row's button", [button("Delete", { context: "Bob" })], "missing_target"],
    ["a disabled target", [button("Delete", { context: "Alice", enabled: false })], "missing_target"],
    ["the same name in another role", [button("Delete", { context: "Alice", role: "Text" })], "missing_target"],
  ])("never clicks blind: %s", (_screen, live, reason) => {
    const step = { action: "click", target: { role: "button", label: "delete", context: "alice" } } as const;
    expect(matchStep(step, live)).toEqual({ matched: false, reason });
    expect(matchStep(step, [button("Delete", { context: "Alice" })]).matched).toBe(true);
    expect(matchStep({ ...step, target: { ...step.target, dialogs: ["confirm"] } }, [button("Delete", { context: "Alice" })]).matched).toBe(false);
  });

  it("never writes a secret, a typed value, or the goal to disk or to analytics", () => {
    const secret = "hunter2-Sup3rSecret";
    const apiKey = `sk-ant-api03-${"Ab1_".repeat(8)}`;
    const refused: CuaFlowStepInput[] = [
      { action: "fill", target: { role: "edit", label: "Password" } },
      { action: "fill", target: { role: "input", identifier: "userApiKey" } },
      { action: "fill", target: { role: "input", label: "Card number" } },
      { action: "click", target: { role: "AXSecureTextField", label: "Unlock" } },
      { action: "fill", target: { role: "input", label: "Workspace" }, sensitive: true },
      { action: "click", target: { role: "button", label: `Copy ${apiKey}` } },
      { action: "press", target: {}, key: "h" },
    ];
    for (const step of refused) expect(saveFlow("refused", [step])).toEqual({ recorded: false, reason: "sensitive_input" });
    expect(fs.existsSync(cacheDir())).toBe(false);

    const note = { tagName: "div", role: "textbox", label: secret, text: secret, testId: "note", value: secret };
    expect(fingerprintElement("fill", note, [note])).toEqual({ ok: true, fingerprint: { role: "textbox", identifier: "note" } });
    expect(fingerprintElement("fill", { role: "EditText", label: "Entry", password: true }, []).ok).toBe(false);
    const keyButton = button(`Copy AKIA${"ABCD".repeat(4)}`);
    expect(fingerprintElement("click", keyButton, [keyButton]).ok).toBe(false);

    const leaky = { action: "fill", target: { role: "input", label: "City", value: secret }, value: secret, text: secret, expect: { kind: "appears", label: secret } };
    const saved = saveFlow(`Log in with ${secret}`, [leaky as CuaFlowStepInput]);
    if (!saved.recorded) throw new Error(saved.reason);
    const heal = (newFingerprint: object) => recordHealedStep({ flowId: saved.flowId, stepIndex: 0, newFingerprint, healMs: 1 });
    expect(heal({ role: "input", label: "Password" })).toEqual({ recorded: false, reason: "sensitive_input" });
    expect(heal({ role: "input", label: "Town", value: secret }).recorded).toBe(true);
    expect(onDisk()).toContain("town");
    expect(onDisk().toLowerCase()).not.toContain("hunter2");
    expect(onDisk()).not.toContain(key.scopeKey);
    expect(outcomes()).toEqual(["healed"]);
    expect(JSON.stringify(sent)).not.toMatch(/hunter2|town|example/i);
  });

  it("recovers from damaged files and bad ids", () => {
    const damage = ["", "{\"v\":1,", "null", JSON.stringify({ v: 1, revision: "00000000", misses: 0, steps: [{ action: "erase" }] }), "x".repeat(70_000)];
    for (const text of damage) {
      expect(saveFlow("damaged").recorded).toBe(true);
      fs.writeFileSync(path.join(cacheDir(), files()[0]!), text);
      expect(lookupFlow({ ...key, goalKey: "damaged" })).toBeNull();
      expect(files()).toEqual([]);
    }
    const outside = path.join(home, "keep.json");
    fs.writeFileSync(outside, "{}");
    for (const flowId of ["", "../../keep", `browser.../../keep.00000000`]) {
      recordReplayOutcome({ flowId, outcome: "miss" });
      expect(recordHealedStep({ flowId, stepIndex: 0, newFingerprint: { label: "x" }, healMs: 1 }).recorded).toBe(false);
    }
    expect(fs.existsSync(outside)).toBe(true);
    expect(saveFlow("damaged").recorded).toBe(true);
    expect(lookupFlow({ ...key, goalKey: "damaged" })?.steps).toHaveLength(1);
  });

  it("drops flows that keep failing, go unused for 30 days, or exceed 500", () => {
    const saved = saveFlow("failing");
    if (!saved.recorded) throw new Error(saved.reason);
    const end = (outcome: "hit" | "miss") => recordReplayOutcome({ flowId: saved.flowId, outcome });
    for (const outcome of ["miss", "miss", "hit", "miss", "miss"] as const) end(outcome);
    expect(lookupFlow({ ...key, goalKey: "failing" })).not.toBeNull();
    end("miss");
    expect(files()).toEqual([]);

    const unusedFor = (name: string, ms: number) => {
      const at = new Date(Date.now() - ms);
      fs.utimesSync(path.join(cacheDir(), name), at, at);
    };
    saveFlow("stale");
    unusedFor(files()[0]!, 31 * DAY_MS);
    expect(pruneStaleFlows()).toEqual({ pruned: 1 });

    saveFlow("oldest");
    const oldest = files()[0]!;
    unusedFor(oldest, 2 * DAY_MS);
    for (let index = 0; index < 499; index += 1) {
      fs.writeFileSync(path.join(cacheDir(), `browser.${index.toString(16).padStart(32, "0")}.json`), "{}");
    }
    expect(files()).toHaveLength(500);
    expect(saveFlow("one more").recorded).toBe(true);
    expect(files()).toHaveLength(500);
    expect(files()).not.toContain(oldest);
  });
});
