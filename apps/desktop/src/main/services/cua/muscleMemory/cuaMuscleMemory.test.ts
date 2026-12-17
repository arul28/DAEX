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
const opts = { surface: "windows_desktop" } as const;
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
      return { accepted: true, reason: "accepted" };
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
      const made = fingerprintElement(index === 2 ? "toggle" : "click", element, before, opts);
      if (!made.ok) throw new Error(made.reason);
      return index === 2 ? { action: "toggle", to: true, target: made.fingerprint } : { action: "click", target: made.fingerprint };
    });
    expect(recordFlow({ ...key, steps }).recorded).toBe(true);

    const nightTheme = button("Night Theme", { role: "CheckBox", checked: false });
    const after = [nightTheme, button("Language"), appearance, settings];
    const first = lookupFlow(key)!;
    expect(first.steps.map((step) => matchStep(step, after, opts))).toEqual([
      { matched: true, element: settings, ref: "live:Settings" },
      { matched: true, element: appearance, ref: "live:Appearance" },
      { matched: false, reason: "missing_target" },
    ]);
    const healed = fingerprintElement("toggle", nightTheme, after, opts);
    if (!healed.ok) throw new Error(healed.reason);
    const heal = { flowId: first.flowId, stepIndex: 2, newFingerprint: healed.fingerprint, healMs: 800 };
    expect(recordHealedStep(heal).recorded).toBe(true);

    const second = lookupFlow(key)!;
    expect(second.steps.map((step) => matchStep(step, after, opts).matched)).toEqual([true, true, true]);
    // The goal is "on". A switch that is on already must not be flipped back.
    expect(matchStep(second.steps[2]!, after, opts)).toMatchObject({ toggle: "needed" });
    expect(matchStep(second.steps[2]!, [{ ...nightTheme, checked: true }], opts)).toMatchObject({ toggle: "already_set" });
    // A web checkbox's value is "on" in both states, so it says nothing.
    const web = { ...nightTheme, tagName: "input", checked: null, value: "on" };
    expect(matchStep({ ...second.steps[2]!, target: { label: "night theme" } }, [web], opts)).toMatchObject({ toggle: "unknown" });
    recordReplayOutcome({ flowId: second.flowId, outcome: "hit", savedMs: 4_000 });
    expect(outcomes()).toEqual(["healed", "hit"]);

    // A newer recording of the same goal has other steps: an old heal must not land in them.
    saveFlow(key.goalKey, [steps[0]!, steps[1]!, { action: "click", target: { role: "button", label: "Delete" } }]);
    expect(recordHealedStep(heal)).toEqual({ recorded: false, reason: "flow_replaced" });
  });

  it.each<[string, CuaLiveElement[], string]>([
    ["a sheet on top", [button("Delete", { context: "Alice" }), { role: "AXSheet", title: "Are you sure?" }], "unexpected_modal"],
    ["a Windows dialog on top", [button("Delete", { context: "Alice" }), { role: "Window", title: "Confirm", parentIndex: 0 }], "unexpected_modal"],
    ["two targets that fit", [button("Delete", { context: "Alice" }), button("Delete", { context: "Alice" })], "ambiguous_target"],
    ["two targets the Mac could not place", [1, 2].map(() => button("Delete", { context: "Alice", frame: { x: 0, y: 0, width: 0, height: 0 } })), "ambiguous_target"],
    ["only another row's button", [button("Delete", { context: "Bob" })], "missing_target"],
    ["a disabled target", [button("Delete", { context: "Alice", enabled: false })], "missing_target"],
    ["the same name in another role", [button("Delete", { context: "Alice", role: "Text" })], "missing_target"],
  ])("never clicks blind: %s", (_screen, live, reason) => {
    const step = { action: "click", target: { role: "button", label: "delete", context: "alice" } } as const;
    expect(matchStep(step, live, opts)).toEqual({ matched: false, reason });
    expect(matchStep(step, [button("Delete", { context: "Alice" })], opts).matched).toBe(true);
    // A row the recording did not have, too.
    expect(matchStep({ action: "click", target: { role: "button", label: "delete" } }, live, opts).matched).toBe(false);
  });

  it("tells dialogs, long names and doubled Windows elements apart", () => {
    const box = { x: 0, y: 0, width: 300, height: 200 };
    const app: CuaLiveElement = { role: "Window", title: "Editor", parentIndex: null, frame: { x: 0, y: 0, width: 1920, height: 1080 } };
    const confirm: CuaLiveElement = { role: "Window", title: "Confirm", parentIndex: 0, frame: box };
    const ok = button("OK", { parentIndex: 1, frame: { x: 10, y: 10, width: 80, height: 24 } });
    // The driver lists an owned dialog under its owner and on its own.
    const twice = [app, confirm, ok, { ...confirm, subrole: "dialog", parentIndex: null }, { ...ok, parentIndex: 3 }];
    const made = fingerprintElement("click", ok, twice, opts);
    if (!made.ok) throw new Error(made.reason);
    const step = { action: "click", target: made.fingerprint } as const;
    expect(matchStep(step, [app, confirm, ok], opts).matched).toBe(true);
    const second = { ...confirm, frame: { x: 40, y: 40, width: 300, height: 200 } };
    expect(matchStep(step, [app, confirm, ok, second], opts)).toEqual({ matched: false, reason: "unexpected_modal" });
    expect(matchStep(step, [app, confirm, ok, { ...confirm }], opts)).toEqual({ matched: false, reason: "unexpected_modal" });
    expect(matchStep(step, [ok], opts)).toEqual({ matched: false, reason: "missing_target" });
    // Two maximized windows fill the same box, and each has its own button.
    const okInApp = { action: "click", target: { role: "button", label: "ok" } } as const;
    const maximized = [app, { ...ok, parentIndex: 0 }, { ...app }, { ...ok, parentIndex: 2 }];
    expect(matchStep(okInApp, maximized, opts)).toEqual({ matched: false, reason: "ambiguous_target" });
    // A web page's list leaves dialogs out, so silence there is not "none".
    expect(matchStep(step, [ok], { surface: "browser" })).toEqual({ matched: false, reason: "dialogs_unknown" });
    expect(matchStep(step, [ok], { surface: "browser", dialogs: ["Confirm"] }).matched).toBe(true);

    const row = (who: string) => button("Delete", { context: `${who} ${"invoice ".repeat(400)}` });
    expect(fingerprintElement("click", row("Alice"), [row("Alice")], opts).ok).toBe(false);
    expect(matchStep({ action: "click", target: { role: "button", label: "delete" } }, [row("Bob")], opts).matched).toBe(false);

    const long = "Quarterly report ".repeat(20);
    const longName = fingerprintElement("click", button(`${long}A`), [button(`${long}A`)], opts);
    if (!longName.ok) throw new Error(longName.reason);
    const longStep = { action: "click", target: longName.fingerprint } as const;
    expect(matchStep(longStep, [button(`${long}B`)], opts).matched).toBe(false);
    expect(matchStep(longStep, [button(`${long}A`)], opts).matched).toBe(true);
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
      { action: "press", target: {}, key: "Shift+H" },
      { action: "fill", target: { role: "input", identifier: "userPin" } },
      { action: "fill", target: { role: "input", label: "Enter the 6-digit code" } },
    ];
    for (const step of refused) expect(saveFlow("refused", [step])).toEqual({ recorded: false, reason: "sensitive_input" });
    const keypad = ["1", "9", "8", "4"].map((label): CuaFlowStepInput => ({ action: "click", target: { role: "button", label } }));
    expect(recordFlow({ ...key, steps: keypad })).toEqual({ recorded: false, reason: "sensitive_input" });
    expect(fs.existsSync(cacheDir())).toBe(false);

    const web = { surface: "browser", dialogs: [] } as const;
    const note: CuaLiveElement = { tagName: "h1", role: null, label: secret, text: secret, testId: "note" };
    expect(fingerprintElement("click", note, [note], web)).toEqual({ ok: true, fingerprint: { role: "h1", identifier: "note" } });
    const labelled: CuaLiveElement = { tagName: "div", role: null, label: `Note ${secret}`, text: secret };
    expect(fingerprintElement("click", labelled, [labelled], web).ok).toBe(false);
    const editor: CuaLiveElement = { role: "AXTextArea", title: "Note", value: secret };
    const typed: CuaLiveElement = { role: "AXStaticText", value: secret, parentIndex: 0 };
    const keyDialog: CuaLiveElement = { role: "AXSheet", title: `Your key AKIA${"ABCD".repeat(4)}` };
    const unlock: CuaLiveElement = { role: "TextField", label: "Unlock", metadata: { role_description: "secure text field" } };
    for (const [element, live] of [
      [typed, [editor, typed]],
      [button("OK"), [button("OK"), keyDialog]],
      [{ ...typed, role: "AXLink", title: secret }, [editor]],
      [unlock, [unlock]],
      [{ ...unlock, metadata: { accessibility: unlock.metadata } }, [unlock]],
      [{ role: "EditText", label: "Entry", password: true }, []],
      [{ role: "AppCompatAutoCompleteTextView", text: secret }, []],
    ] as Array<[CuaLiveElement, CuaLiveElement[]]>) {
      expect(fingerprintElement("click", element, live, opts).ok).toBe(false);
    }

    const leaky = { action: "fill", target: { role: "input", label: "City", value: secret }, value: secret, text: secret, expect: { kind: "appears", label: secret } };
    const message = "Please move my appointment with the doctor to next Tuesday ".repeat(3);
    for (const [label, typed] of [[message, message], [`${message.slice(0, 60)}…`, message.repeat(20)], ["(555) 123-4567", "5551234567"]] as const) {
      const row = { role: "listitem", title: label };
      const made = fingerprintElement("click", row, [row], opts);
      if (!made.ok) throw new Error(made.reason);
      expect(fingerprintElement("click", row, [row], { ...opts, typed: [typed] }).ok).toBe(false);
      expect(recordFlow({ ...key, steps: [{ action: "click", target: made.fingerprint }], typed: [typed] }).recorded).toBe(false);
    }
    const result = { action: "click", target: { role: "listitem", label: `Results for ${secret}` } } as const;
    expect(recordFlow({ ...key, steps: [result], typed: [secret] })).toEqual({ recorded: false, reason: "sensitive_input" });
    const saved = saveFlow(`Log in with ${secret}`, [
      leaky as CuaFlowStepInput,
      { action: "press", target: {}, key: "Enter", expect: { kind: "appears", label: secret } },
    ]);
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

  it("refuses replay when row context recycles or document timeOrigin changes", () => {
    const aliceRow = { role: "button", label: "Open", identifier: "slot-0", context: "Alice Rivera alice@example.com" };
    const bobRow = { role: "button", label: "Open", identifier: "slot-0", context: "Bob Chen bob@example.com" };
    const fp = fingerprintElement("click", aliceRow, [aliceRow], { surface: "browser", dialogs: [] });
    expect(fp.ok).toBe(true);
    if (!fp.ok) return;
    const step = { action: "click" as const, target: fp.fingerprint, risky: 0 };

    // Exact match succeeds when context and timeOrigin agree.
    expect(matchStep(step, [aliceRow], {
      surface: "browser",
      dialogs: [],
      timeOrigin: 1000,
      expectedTimeOrigin: 1000,
    })).toMatchObject({ matched: true });

    // Recycled row at the exact same slot/identifier/label refuses with context_changed.
    expect(matchStep(step, [bobRow], {
      surface: "browser",
      dialogs: [],
      timeOrigin: 1000,
      expectedTimeOrigin: 1000,
    })).toEqual({ matched: false, reason: "context_changed" });

    // Document reload refuses with document_reloaded.
    expect(matchStep(step, [aliceRow], {
      surface: "browser",
      dialogs: [],
      timeOrigin: 2000,
      expectedTimeOrigin: 1000,
    })).toEqual({ matched: false, reason: "document_reloaded" });
  });
});
