import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { CuaFlowStepInput, CuaLiveElement } from "../../../../shared/types/cuaMuscleMemory";
import type { ProductAnalyticsCapture } from "../../../../shared/types/productAnalytics";
import { connectCuaAnalytics, flushCuaAnalytics, resetCuaAnalyticsForTesting } from "../../analytics/cuaProductAnalytics";
import {
  fingerprintElement,
  generalizeGoalTemplate,
  lookupFlow,
  lookupParameterizedFlow,
  matchParameterizedStep,
  matchStep,
  pruneStaleFlows,
  recordFlow,
  recordHealedStep,
  recordParameterizedFlow,
  recordParameterizedOutcome,
  recordReplayOutcome,
} from "./cuaMuscleMemory";
import {
  learnFromLiveRun,
  planToScreenControlBatchSteps,
  tryMatchLiveTemplate,
} from "../live/paramTemplateMemory";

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

  it("generalizes spoken goals into zero-secret parameterized templates and replays with live slot values", () => {
    const gen = generalizeGoalTemplate("Search Kanye.", ["Kanye"]);
    expect(gen.ok).toBe(true);
    if (!gen.ok) return;
    expect(gen.pattern).toBe("search {slot0}");
    expect(gen.slotCount).toBe(1);
    expect(gen.regex.exec("search Drake")?.groups?.slot0).toBe("Drake");

    const searchBox: CuaLiveElement = { role: "AXSearchField", label: "Search", handle: "live:search" };
    const fp = fingerprintElement("fill", searchBox, [searchBox], opts);
    if (!fp.ok) throw new Error(fp.reason);

    const saved = recordParameterizedFlow({
      surface: "windows_desktop",
      scopeKey: "com.apple.Music",
      goal: "Search Kanye.",
      typed: ["Kanye"],
      steps: [
        { action: "click", target: fp.fingerprint, risky: 0 },
        { action: "fill", target: fp.fingerprint, risky: 0 },
        { action: "press", target: {}, key: "Return", risky: 0 },
      ],
    });
    expect(saved).toMatchObject({ recorded: true, pattern: "search {slot0}", slotCount: 1 });
    if (!saved.recorded) return;

    const tplFiles = files().filter((name) => name.startsWith("tpl.windows_desktop."));
    expect(tplFiles).toHaveLength(1);
    if (process.platform !== "win32") {
      const mode = fs.statSync(path.join(cacheDir(), tplFiles[0]!)).mode & 0o777;
      expect(mode).toBe(0o600);
    }
    expect(onDisk()).toContain("search {slot0}");
    expect(onDisk().toLowerCase()).not.toContain("kanye");
    expect(onDisk()).not.toContain("com.apple.Music");

    const hit = lookupParameterizedFlow({
      surface: "windows_desktop",
      scopeKey: "com.apple.Music",
      goal: "Okay, um, search Drake.",
    });
    expect(hit).not.toBeNull();
    expect(hit?.slots).toEqual({ slot0: "Drake" });
    expect(hit?.steps.map((step) => matchParameterizedStep(step, [searchBox], { ...opts, slots: hit.slots }))).toEqual([
      { matched: true, element: searchBox, ref: "live:search" },
      { matched: true, element: searchBox, ref: "live:search", fillValue: "Drake" },
      { matched: true, element: null, ref: null },
    ]);

    // Caps templates at 24 per scope and respects 30-day TTL pruning.
    for (let i = 0; i < 26; i += 1) {
      expect(recordParameterizedFlow({
        surface: "windows_desktop",
        scopeKey: "com.apple.Music",
        goal: `Filter track${i} Kanye`,
        typed: ["Kanye"],
        steps: [{ action: "fill", target: fp.fingerprint, risky: 0 }],
      }).recorded).toBe(true);
    }
    const stored = JSON.parse(fs.readFileSync(path.join(cacheDir(), tplFiles[0]!), "utf8")) as { templates: unknown[] };
    expect(stored.templates).toHaveLength(24);

    const oldDate = new Date(Date.now() - 31 * DAY_MS);
    fs.utimesSync(path.join(cacheDir(), tplFiles[0]!), oldDate, oldDate);
    expect(pruneStaleFlows()).toEqual({ pruned: 1 });
    expect(files()).toEqual([]);
  });

  it("refuses password, secret, destructive, send, payment, and ungrounded parameterized templates", () => {
    const searchTarget = { role: "searchfield", label: "search" };
    const apiKey = `sk-ant-api03-${"Ab1_".repeat(8)}`;

    expect(recordParameterizedFlow({
      surface: "windows_desktop",
      scopeKey: "Slack",
      goal: "Send the billing question to CFO.",
      steps: [{ action: "click", target: { role: "button", label: "Send" } }],
    })).toEqual({ recorded: false, reason: "destructive_goal" });

    expect(recordParameterizedFlow({
      surface: "windows_desktop",
      scopeKey: "Mail",
      goal: "Reply to NoMac saying Thursday works.",
      typed: ["Thursday"],
      steps: [{ action: "fill", target: searchTarget }],
    })).toEqual({ recorded: false, reason: "destructive_goal" });

    expect(recordParameterizedFlow({
      surface: "windows_desktop",
      scopeKey: "Store",
      goal: "Pay $45 for Kanye.",
      typed: ["Kanye"],
      steps: [{ action: "fill", target: searchTarget }],
    })).toEqual({ recorded: false, reason: "destructive_goal" });

    expect(recordParameterizedFlow({
      surface: "windows_desktop",
      scopeKey: "Safari",
      goal: "Fill password hunter2.",
      typed: ["hunter2"],
      steps: [{ action: "fill", target: { role: "AXSecureTextField", label: "Password" } }],
    })).toEqual({ recorded: false, reason: "sensitive_input" });

    expect(recordParameterizedFlow({
      surface: "windows_desktop",
      scopeKey: "Safari",
      goal: "Search mypass123.",
      typed: ["mypass123"],
      steps: [{ action: "fill", target: { role: "AXSecureTextField", label: "Password" } }],
    })).toEqual({ recorded: false, reason: "sensitive_input" });

    expect(recordParameterizedFlow({
      surface: "windows_desktop",
      scopeKey: "Safari",
      goal: `Search ${apiKey}`,
      typed: [apiKey],
      steps: [{ action: "fill", target: searchTarget }],
    })).toEqual({ recorded: false, reason: "sensitive_input" });

    expect(recordParameterizedFlow({
      surface: "windows_desktop",
      scopeKey: "Slack",
      goal: "Draft an update about our Expo call.",
      typed: ["Hey team, quick note from today's Expo integration call..."],
      steps: [{ action: "fill", target: searchTarget }],
    })).toEqual({ recorded: false, reason: "typed_text_not_parameterizable" });

    expect(recordParameterizedFlow({
      surface: "windows_desktop",
      scopeKey: "Music",
      goal: "Kanye",
      typed: ["Kanye"],
      steps: [{ action: "fill", target: searchTarget }],
    })).toEqual({ recorded: false, reason: "pattern_too_broad" });

    expect(fs.existsSync(cacheDir())).toBe(false);

    // A saved read-only template must still refuse destructive goals and password live targets at replay time.
    const saved = recordParameterizedFlow({
      surface: "windows_desktop",
      scopeKey: "Slack",
      goal: "Find the Expo channel.",
      typed: ["Expo"],
      steps: [{ action: "fill", target: { role: "textfield", label: "Search" }, risky: 0 }],
    });
    expect(saved.recorded).toBe(true);
    expect(lookupParameterizedFlow({
      surface: "windows_desktop",
      scopeKey: "Slack",
      goal: "Find the Expo channel and send them a message saying hi.",
    })).toBeNull();
    const matched = lookupParameterizedFlow({
      surface: "windows_desktop",
      scopeKey: "Slack",
      goal: "Find the billing channel.",
    });
    expect(matched?.slots).toEqual({ slot0: "billing" });
    const nowPassword: CuaLiveElement = { role: "TextField", label: "Search", password: true };
    expect(matchParameterizedStep(matched!.steps[0]!, [nowPassword], { ...opts, slots: matched!.slots }))
      .toEqual({ matched: false, reason: "sensitive_target" });
  });

  it("fails closed on UI drift, ambiguity, and unexpected modals, and auto-prunes after 3 consecutive misses", () => {
    const searchBox: CuaLiveElement = { role: "AXSearchField", label: "Search", handle: "am_search" };
    const saved = recordParameterizedFlow({
      surface: "windows_desktop",
      scopeKey: "Music",
      goal: "Search Kanye.",
      typed: ["Kanye"],
      steps: [
        { action: "click", target: { role: "searchfield", label: "Search" }, risky: 0 },
        { action: "fill", target: { role: "searchfield", label: "Search" }, risky: 0 },
      ],
    });
    if (!saved.recorded) throw new Error(saved.reason);

    const hit = lookupParameterizedFlow({ surface: "windows_desktop", scopeKey: "Music", goal: "Okay, search Drake." });
    expect(hit).not.toBeNull();
    const step = hit!.steps[1]!;

    expect(matchParameterizedStep(step, [button("Home")], { ...opts, slots: hit!.slots }))
      .toEqual({ matched: false, reason: "missing_target" });
    expect(matchParameterizedStep(step, [searchBox, { ...searchBox, handle: "am_search_2" }], { ...opts, slots: hit!.slots }))
      .toEqual({ matched: false, reason: "ambiguous_target" });
    expect(matchParameterizedStep(step, [searchBox, { role: "AXSheet", title: "Confirm" }], { ...opts, slots: hit!.slots }))
      .toEqual({ matched: false, reason: "unexpected_modal" });
    expect(matchParameterizedStep(step, [searchBox], opts))
      .toEqual({ matched: false, reason: "missing_slot_value" });

    // 2 misses + 1 hit resets counter; 3 consecutive misses auto-prune the template.
    expect(recordParameterizedOutcome({ templateId: hit!.templateId, outcome: "miss" })).toEqual({ pruned: false, misses: 1 });
    expect(recordParameterizedOutcome({ templateId: hit!.templateId, outcome: "miss" })).toEqual({ pruned: false, misses: 2 });
    expect(recordParameterizedOutcome({ templateId: hit!.templateId, outcome: "hit", savedMs: 5_200 })).toEqual({ pruned: false, misses: 0 });
    expect(recordParameterizedOutcome({ templateId: hit!.templateId, outcome: "miss" })).toEqual({ pruned: false, misses: 1 });
    expect(recordParameterizedOutcome({ templateId: hit!.templateId, outcome: "miss" })).toEqual({ pruned: false, misses: 2 });
    expect(lookupParameterizedFlow({ surface: "windows_desktop", scopeKey: "Music", goal: "Search Drake." })).not.toBeNull();
    expect(recordParameterizedOutcome({ templateId: hit!.templateId, outcome: "miss" })).toEqual({ pruned: true, misses: 3 });
    expect(lookupParameterizedFlow({ surface: "windows_desktop", scopeKey: "Music", goal: "Search Drake." })).toBeNull();
    expect(files()).toEqual([]);
  });

  it("bridges live voice runs via paramTemplateMemory with Mode 1 local and fail-closed Mode 2 semantic match", async () => {
    const musicElements = [
      { id: "am_search", role: "AXSearchField", label: "Search", enabled: true, x: 100, y: 40, width: 180, height: 28 },
      { id: "am_home", role: "AXButton", label: "Home", enabled: true, x: 40, y: 80, width: 60, height: 24 },
    ];
    const learned = learnFromLiveRun({
      appScope: "Music",
      goal: "Search Kanye.",
      steps: [
        { op: "click", target: { ref: 0 } },
        { op: "type", text: "Kanye" },
        { op: "press", key: "Return" },
      ],
      look: { elements: musicElements },
    });
    expect(learned).toMatchObject({ recorded: true, pattern: "search {slot0}", slotCount: 1 });
    expect(onDisk().toLowerCase()).not.toContain("kanye");

    // Mode 1: pure local regex (<1ms, $0 API).
    const localHit = await tryMatchLiveTemplate({
      appScope: "Music",
      goal: "Okay, search Drake.",
      liveElements: musicElements,
    });
    expect(localHit.matched).toBe(true);
    if (!localHit.matched) return;
    expect(localHit.mode).toBe("local");
    expect(localHit.slots).toEqual({ slot0: "Drake" });
    expect(planToScreenControlBatchSteps(localHit.plan)).toEqual([
      { op: "click", target: { ref: 0 } },
      { op: "type", text: "Drake" },
      { op: "press", key: "Return" },
    ]);

    // Mode 2: optional Decision 2 semantic match for paraphrased single-slot goals.
    const fakeDecisionFetch = (choice: string, confidence: number, safeProb: number) =>
      async () =>
        new Response(JSON.stringify({
          answers: {
            template_pick: { choice, confidence },
            safe_replay: { noul: safeProb },
          },
          usage: { total_input_tokens: 42 },
        }), { status: 200, headers: { "Content-Type": "application/json" } });

    const semanticHit = await tryMatchLiveTemplate({
      appScope: "Music",
      goal: "Can you pull up Kendrick Lamar?",
      liveElements: musicElements,
      apiKey: "test-key",
      fetchImpl: fakeDecisionFetch("T0", 0.96, 0.98) as unknown as typeof fetch,
    });
    expect(semanticHit.matched).toBe(true);
    if (semanticHit.matched) {
      expect(semanticHit.mode).toBe("decision2_semantic");
      expect(semanticHit.slots).toEqual({ slot0: "Kendrick Lamar" });
    }

    // Mode 2 fails closed when safe_replay is low or when utterance cannot yield a slot.
    const unsafeReject = await tryMatchLiveTemplate({
      appScope: "Music",
      goal: "Can you pull up Kendrick Lamar?",
      liveElements: musicElements,
      apiKey: "test-key",
      fetchImpl: fakeDecisionFetch("T0", 0.96, 0.30) as unknown as typeof fetch,
    });
    expect(unsafeReject.matched).toBe(false);

    const questionReject = await tryMatchLiveTemplate({
      appScope: "Music",
      goal: "Which album on screen has the most tracks?",
      liveElements: musicElements,
      apiKey: "test-key",
      fetchImpl: fakeDecisionFetch("T0", 0.95, 0.99) as unknown as typeof fetch,
    });
    expect(questionReject).toMatchObject({ matched: false, reason: "slot_extraction_failed" });

    // Live AX drift/ambiguity fails closed and auto-prunes after 3 misses.
    const drift1 = await tryMatchLiveTemplate({ appScope: "Music", goal: "Search Travis.", liveElements: [musicElements[1]!] });
    const drift2 = await tryMatchLiveTemplate({ appScope: "Music", goal: "Search Frank.", liveElements: [musicElements[0]!, { ...musicElements[0]!, id: "am_search_2" }] });
    const drift3 = await tryMatchLiveTemplate({ appScope: "Music", goal: "Search SZA.", liveElements: [] });
    expect(drift1).toMatchObject({ matched: false, reason: "missing_target", pruned: false });
    expect(drift2).toMatchObject({ matched: false, reason: "ambiguous_target", pruned: false });
    expect(drift3).toMatchObject({ matched: false, reason: "missing_target", pruned: true });
    expect((await tryMatchLiveTemplate({ appScope: "Music", goal: "Search Drake.", liveElements: musicElements })).matched).toBe(false);
  });
});
