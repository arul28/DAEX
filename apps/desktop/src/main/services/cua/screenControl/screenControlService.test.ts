import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { SessionInputOrigin } from "../../../../shared/sessionInputOrigin";
import type { ToolHold } from "../../../../shared/types/toolHolds";
import { authorizeLocalScoutScreenControl } from "./authorizeLocalScoutScreenControl";
import { createScreenControlService, type ScreenControlService } from "./screenControlService";
import type { ScreenControlNative, ScreenControlNativeEvent, ScreenControlNativeHandlers, ScreenControlReply } from "./screenControlNative";

/**
 * The two native processes as the service sees them, with their real rule: a
 * stopped epoch never posts again. `posts` is what reached the screen.
 */
class FakeNative implements ScreenControlNative {
  readonly folder = mkdtempSync(path.join(os.tmpdir(), "screen-control-test-"));
  readonly sent: ScreenControlNativeEvent[] = [];
  readonly posts: string[] = [];
  control: Record<string, unknown> = { owner: "com.example.app", role: "AXButton", label: "Next" };
  elements: Record<string, unknown>[] = [];
  idleMs = 60_000;
  /** How the person answers a countdown. Unset: nobody does. */
  answer: string | null = "expired";
  touchedAt: number | null = null;
  beforeReply: (command: ScreenControlNativeEvent) => void = () => undefined;
  private armed = 0;
  private gate = 0;
  private stopped = 0;

  constructor(private readonly handlers: ScreenControlNativeHandlers) {}

  /** A hand on the mouse: the latch first, then the line that tells DAEX. */
  touch(cause = "mouse_move"): void {
    if (!this.armed || this.stopped >= this.armed) return;
    const epoch = this.armed;
    this.stopped = epoch;
    this.touchedAt = this.posts.length;
    setImmediate(() => this.handlers.onEvent({ type: "human_takeover", epoch, cause }));
  }

  brake(command: ScreenControlNativeEvent): void {
    this.sent.push(command);
    if (command.type !== "arm") return;
    this.armed = Number(command.epoch);
    // Lines of one pipe arrive in order, so a stop before this `arm` is heard before its answer.
    setImmediate(() => this.handlers.onEvent({ type: "armed", epoch: command.epoch, idleMs: this.idleMs }));
  }

  stage(command: ScreenControlNativeEvent): void {
    this.sent.push(command);
    if (command.type === "gate") this.gate = Number(command.epoch);
    if (command.type === "gate_close") this.gate = 0;
    if (command.type === "countdown" && this.answer) {
      const choice = this.answer;
      setImmediate(() => this.handlers.onEvent({ type: "decision", id: command.id, choice }));
    }
  }

  async ask(command: ScreenControlNativeEvent): Promise<ScreenControlReply> {
    this.sent.push(command);
    this.beforeReply(command);
    await new Promise((resolve) => setImmediate(resolve));
    if (command.type === "tree") return { ok: true, complete: true, owner: "com.example.app", elements: this.elements };
    if (command.type === "look") {
      writeFileSync(String(command.path), `frame ${this.posts.length}`);
      return { ok: true, displayId: 1, imageWidth: 1_000, imageHeight: 500, x: 0, y: 0, width: 2_000, height: 1_000 };
    }
    if (command.type === "inspect") return { ok: true, ...this.control };
    if (command.type !== "act") return { ok: true };
    for (const part of command.op === "type" ? String(command.text) : "x") {
      await new Promise((resolve) => setImmediate(resolve));
      if (!this.gate || this.gate !== Number(command.epoch) || this.stopped >= this.gate) return { ok: false, code: "human_hold_active" };
      this.posts.push(part);
    }
    return { ok: true };
  }

  dispose(): void {
    rmSync(this.folder, { recursive: true, force: true });
  }
}

const SCOUT = "scout-chat";
let native: FakeNative;
let service: ScreenControlService;
let holds: ToolHold[];
let origin: SessionInputOrigin | null;
let say: (chat: string, origin: SessionInputOrigin | null) => void;

let lastTakeOverArgs: Record<string, unknown>[] = [];

function build(overrides: { cloud?: boolean; skipReview?: boolean } = {}): ScreenControlService {
  return createScreenControlService({
    holds: {
      takeOver: (input) => {
        lastTakeOverArgs.push(input as unknown as Record<string, unknown>);
        const { chatSessionId } = input;
        const open = holds.find((hold) => hold.chatSessionId === chatSessionId);
        if (open) return open;
        const hold = { holdId: `h${holds.length}`, kind: "screen", chatSessionId, laneId: null, origin: "person", quiet: input.quiet } as unknown as ToolHold;
        holds.push(hold);
        return hold;
      },
      handBack: ({ holdId }) => {
        holds = holds.filter((hold) => hold.holdId !== holdId);
        return null;
      },
      list: () => holds,
    },
    isScout: (chat) => chat.startsWith("scout"),
    inputOrigin: () => origin,
    onPersonMessage: (listener) => {
      say = listener;
      return () => undefined;
    },
    cloud: overrides.cloud ?? false,
    ...(overrides.skipReview ? { skipReview: true } : {}),
    platform: "darwin",
    startNative: async (handlers) => (native = new FakeNative(handlers)),
    ocr: async () => ({
      ok: true, available: true, ocrMs: 1, imgW: 1_000, imgH: 500,
      boxes: [{ text: "Next", cx: 100, cy: 100, w: 40, h: 20, confidence: 1 }],
    }),
  });
}

beforeEach(() => {
  holds = [];
  lastTakeOverArgs.length = 0;
  origin = { clientId: "desk", local: true };
  service = build();
  for (const chat of [SCOUT, "scout-other"]) service.noteTurnStarted(chat);
});
afterEach(() => service.dispose());

describe("who may use the person's own screen", () => {
  const here = { sessionId: SCOUT, isScout: true, callerMachineId: "mac", hostMachineId: "mac", cloud: false, platform: "darwin" as const };

  it("lets only a Scout on the person's own computer through", () => {
    expect(() => authorizeLocalScoutScreenControl(here)).not.toThrow();
    for (const [change, code] of [
      [{ isScout: false }, "screen_control_scout_only"],
      [{ sessionId: null }, "screen_control_scout_only"],
      [{ callerMachineId: "macbook" }, "screen_control_local_only"],
      [{ callerMachineId: null }, "screen_control_local_only"],
      [{ cloud: true }, "screen_control_cloud_refused"],
      [{ platform: "linux" as const }, "screen_control_unsupported_platform"],
    ] as const) {
      expect(() => authorizeLocalScoutScreenControl({ ...here, ...change }), code).toThrow(code);
    }
  });

  it("asks the brain, for every action, and not only at the start", async () => {
    await expect(service.start({ chatSessionId: "lane-chat" }, { mode: "drive" })).rejects.toThrow("screen_control_scout_only");
    await expect(service.start({ chatSessionId: SCOUT, remote: true }, { mode: "drive" })).rejects.toThrow("screen_control_local_only");
    // A client chooses its own id, so no id may pass for this computer.
    for (const stranger of [null, { clientId: "this-computer", local: false }]) {
      origin = stranger;
      await expect(service.start({ chatSessionId: SCOUT }, { mode: "drive" })).rejects.toThrow("screen_control_local_only");
    }
    origin = { clientId: "desk", local: true };
    await service.start({ chatSessionId: SCOUT }, { mode: "drive" });
    await expect(service.start({ chatSessionId: "scout-other" }, { mode: "teach" })).rejects.toThrow("screen_control_busy");

    // The person moved to a laptop in the middle of the session.
    origin = { clientId: "laptop", local: false };
    expect(() => service.look({ chatSessionId: SCOUT }, {})).toThrow("screen_control_local_only");
    expect(() => service.input({ chatSessionId: SCOUT }, { op: "press", key: "tab" })).toThrow("screen_control_local_only");
    expect(native.posts).toEqual([]);
  });

  it("stops the step in progress when the next message comes from a phone", async () => {
    const call = { chatSessionId: SCOUT };
    await service.start(call, { mode: "drive" });
    native.control = { owner: "com.example.app", role: "AXTextField", label: "Note" };
    const steps = [service.input(call, { op: "type", text: "twelve chars" }), service.input(call, { op: "press", key: "tab" })];
    const refused = Promise.all(steps.map((step) => expect(step).rejects.toThrow("screen_control_local_only")));
    while (native.posts.length < 4) await new Promise((resolve) => setImmediate(resolve));
    origin = null;
    say(SCOUT, null);
    const { length } = native.posts;
    await refused;
    expect(native.posts).toHaveLength(length);
    expect(service.status(call).active).toBe(false);
    expect(holds).toEqual([]);
  });

  it("does nothing after the Scout's turn, for a command that the turn left running", async () => {
    const call = { chatSessionId: SCOUT };
    await service.start(call, { mode: "teach" });
    service.noteTurnEnded(SCOUT);
    // The lesson's drawings stay, but nothing looks at the screen or acts on it.
    expect(service.status(call).active).toBe(true);
    expect(() => service.look(call, {})).toThrow("screen_control_not_started");
    await expect(service.start(call, { mode: "drive" })).rejects.toThrow("screen_control_not_started");
    service.noteTurnStarted(SCOUT);
    await expect(service.start(call, { mode: "drive" })).resolves.toMatchObject({ mode: "drive" });
    service.noteTurnEnded(SCOUT);
    expect(service.status(call).active).toBe(false);
  });

  it("never starts on a DAEX Cloud computer", async () => {
    await expect(build({ cloud: true }).start({ chatSessionId: SCOUT }, { mode: "teach" })).rejects.toThrow("screen_control_cloud_refused");
  });
});

describe("what screen control may do", () => {
  const call = { chatSessionId: SCOUT };

  it("posts nothing while it teaches, and never opens the gate", async () => {
    await service.start(call, { mode: "teach" });
    await service.annotate(call, { kind: "ring", target: { text: "Next" }, label: "Press this" });
    for (const step of [{ op: "click", target: { text: "Next" } }, { op: "type", text: "a" }, { op: "press", key: "tab" }, { op: "scroll", target: { x: 1, y: 1 }, dy: 3 }] as const) {
      await expect(service.input(call, step)).rejects.toThrow("screen_control_teach_no_input");
    }
    expect(() => service.do(call, { goal: "press Next", maxSteps: 1 }, {})).toThrow("screen_control_teach_no_input");
    expect(native.sent.filter((command) => command.type === "gate" || command.type === "act")).toEqual([]);
    expect(native.sent.find((command) => command.type === "ring")).toMatchObject({ label: "Press this" });
  });

  it("binds a direct or Reflex click to the accessible control and preserves review on risky paths", async () => {
    await service.start(call, { mode: "drive" });
    const button = { role: "AXButton", enabled: true, label: "Edit profile", x: 924, y: 428, width: 164, height: 44 };
    native.elements = [button, { ...button, role: "AXStaticText", width: 90 }];
    native.control = { owner: "com.example.app", ...button };
    const goal = { goal: "click Edit profile", maxSteps: 1 };
    const original = native.elements;
    native.beforeReply = (command) => {
      if (command.type === "act") native.elements = [{ ...button, label: "Save profile" }];
    };
    const modelFallback = vi.fn(async () => null);
    await expect(service.do(call, goal, { modelFallback })).resolves.toMatchObject({ status: "done", tier: "local", steps: 1 });
    expect(modelFallback).not.toHaveBeenCalled();
    expect(native.sent.some((c) => c.type === "look" || c.type === "countdown")).toBe(false);
    expect(native.sent.find((c) => c.type === "act")).toMatchObject({ x: 924, y: 428, op: "click" });

    native.elements = original;
    native.beforeReply = () => undefined;
    await service.look(call, {});
    native.control = { ...native.control, owner: "com.example.other" };
    await expect(service.do(call, goal, {})).rejects.toThrow("screen_control_target_changed");
    native.elements = [{ ...button, label: "Send" }];
    native.control = { ...button, label: "Send", owner: "com.example.app" };
    native.answer = "cancel";
    await expect(service.do(call, { goal: "Send -> Next", maxSteps: 2 }, {})).rejects.toThrow("screen_control_cancelled");
    expect(native.sent.find((c) => c.type === "countdown")).toBeTruthy();
    expect(native.posts).toHaveLength(1);
  });

  it("keeps app commands and background field bindings inside the existing authorization and takeover gates", async () => {
    await service.start(call, { mode: "teach" });
    await expect(service.window(call, { op: "open", app: "Grokbot" })).rejects.toThrow("screen_control_teach_no_input");
    await service.start(call, { mode: "drive" });
    for (const app of ["1Password", "Bitwarden", "KeePassXC", "ade-notch-helper"]) {
      await expect(service.window(call, { op: "focus", app })).rejects.toThrow("screen_control_target_refused");
    }
    await expect(service.window(call, { op: "focus", app: "DAEX" })).resolves.toMatchObject({ app: "DAEX" });
    await expect(service.window(call, { op: "open", app: "/tmp/file" })).rejects.toThrow("screen_control_invalid");
    native.control = { owner: "com.ade.desktop" };
    await expect(service.do(call, { goal: "open Grokbot", maxSteps: 1 }, {})).resolves.toMatchObject({ steps: 1, tier: "local" });
    expect(native.sent.filter((c) => c.type === "act").at(-1)).toMatchObject({ op: "window", action: "open", app: "Grokbot" });

    await service.start(call, { mode: "background" });
    native.control = { owner: "com.example.app", role: "AXTextField", label: "Search", pid: 42 };
    await service.input(call, { op: "click", target: { text: "Next" } });
    native.control.pid = 43;
    await expect(service.input(call, { op: "type", text: "private" })).rejects.toThrow("screen_control_target_changed");
    await expect(service.input(call, { op: "press", key: "return" })).rejects.toThrow("screen_control_target_refused");
    expect(native.sent.filter((c) => c.type === "act").map((c) => c.op)).toEqual(["window", "window", "background"]);
    native.touch("click");
    await expect(service.input(call, { op: "click", target: { text: "Next" } })).rejects.toThrow("human_hold_active");
    expect(native.posts).toHaveLength(3);
  });

  it("drops a risky click when the person cancels, and waits for Allow when nobody is there", async () => {
    await service.start(call, { mode: "drive" });
    native.control = { owner: "com.example.mail", role: "AXButton", label: "Send" };
    native.answer = "cancel";
    await expect(service.input(call, { op: "click", target: { text: "Next" } })).rejects.toThrow("screen_control_cancelled");
    expect(native.posts).toEqual([]);

    expect(native.sent.find((command) => command.type === "countdown")).toMatchObject({ hideTarget: false });
    await expect(service.input(call, { op: "press", key: "tab", modifiers: ["cmd"] })).rejects.toThrow("screen_control_cancelled");
    expect(native.sent.filter((command) => command.type === "countdown").at(-1)).toMatchObject({ hideTarget: true });
    expect(native.posts).toEqual([]);

    // Away for ten minutes: a countdown that runs out is not a yes.
    native.idleMs = 10 * 60_000;
    native.answer = "expired";
    await expect(service.input(call, { op: "click", target: { text: "Next" } })).rejects.toThrow("screen_control_cancelled");
    expect(native.sent.filter((command) => command.type === "countdown").at(-1)).toMatchObject({ requireAllow: true });
    expect(native.posts).toEqual([]);

    native.answer = "allow";
    await expect(service.input(call, { op: "click", target: { text: "Next" } })).resolves.toMatchObject({ reviewed: true });
    expect(native.posts).toHaveLength(1);
  });

  it("does not click when the control changed during the countdown", async () => {
    await service.start(call, { mode: "drive" });
    native.control = { owner: "com.example.mail", role: "AXButton", label: "Archive and delete" };
    native.beforeReply = (command) => {
      if (command.type === "inspect" && native.sent.some((sent) => sent.type === "countdown")) native.control = { ...native.control, label: "Delete all" };
    };
    await expect(service.input(call, { op: "click", target: { text: "Next" } })).rejects.toThrow("screen_control_target_changed");
    expect(native.posts).toEqual([]);
  });

  it("refuses own overlay helpers and the system's security questions while allowing DAEX desktop", async () => {
    await service.start(call, { mode: "drive" });
    for (const owner of ["ade-notch-helper", "dev.daex.notch", "com.apple.SecurityAgent", "consent.exe"]) {
      native.control = { owner, role: "AXButton", label: "OK" };
      await expect(service.input(call, { op: "press", key: "tab" }), owner).rejects.toThrow("screen_control_target_refused");
    }
    expect(native.posts).toEqual([]);
    native.control = { owner: "com.ade.desktop", role: "AXButton", label: "OK" };
    await expect(service.input(call, { op: "press", key: "tab" })).resolves.toMatchObject({ reviewed: false });
  });

  it("ends a step that takes too long, so a second try cannot mix with it", async () => {
    await service.start(call, { mode: "drive" });
    native.control = { owner: "com.example.app", role: "AXTextField", label: "Note" };
    const ask = native.ask.bind(native);
    let late: Promise<unknown> = Promise.resolve();
    native.ask = async (command) => {
      if (command.type !== "act") return ask(command);
      native.ask = ask;
      late = ask(command);
      while (native.posts.length < 4) await new Promise((resolve) => setImmediate(resolve));
      return { ok: false, code: "timeout" };
    };
    await expect(service.input(call, { op: "type", text: "twelve chars" })).rejects.toThrow("screen_control_native_failed");
    await service.input(call, { op: "type", text: "ok" });
    await expect(late).resolves.toMatchObject({ ok: false });
    expect(native.posts.join("")).toBe("twelok");
  });

  it("sends keys only to the control it checked", async () => {
    await service.start(call, { mode: "drive" });
    for (const step of [{ op: "type", text: "a" }, { op: "press", key: "tab" }] as const) {
      await expect(service.input(call, { ...step, target: { x: 1, y: 1 } })).rejects.toThrow("screen_control_invalid");
    }
    expect(native.posts).toEqual([]);
  });

  it("refuses a click in a password field, and not only the keys", async () => {
    await service.start(call, { mode: "drive" });
    native.control = { owner: "com.example.app", role: "AXTextField", subrole: "AXSecureTextField", label: "Password" };
    await expect(service.input(call, { op: "click", target: { text: "Next" } })).rejects.toThrow("screen_control_target_refused");
    expect(native.posts).toEqual([]);
  });

  it("gives the screen back when the person writes from this computer, and not from another one", async () => {
    await service.start(call, { mode: "drive" });
    native.control = { owner: "com.example.app", role: "AXTextField", label: "Note" };
    await service.input(call, { op: "press", key: "tab" });
    // A look that waits behind this step must not see the screen after the stop.
    const step = service.input(call, { op: "type", text: "twelve chars" });
    const waiting = service.look(call, {});
    const refused = Promise.all([expect(step).rejects.toThrow("human_hold_active"), expect(waiting).rejects.toThrow("human_hold_active")]);
    const before = native.posts.length;
    while (native.posts.length < before + 4) await new Promise((resolve) => setImmediate(resolve));
    const looks = native.sent.filter((command) => command.type === "look").length;
    // A finger on a Windows touch screen reaches DAEX as a lost brake, and is a hand too.
    native.touch("brake_lost");
    await vi.waitFor(() => expect(holds).toHaveLength(1));
    await refused;
    expect(native.sent.filter((command) => command.type === "look")).toHaveLength(looks);
    expect(() => service.input(call, { op: "press", key: "tab" })).toThrow("human_hold_active");
    say(SCOUT, { clientId: "desk", local: true });
    expect(holds).toHaveLength(0);
    await expect(service.input(call, { op: "press", key: "tab" })).resolves.toMatchObject({ done: true });

    native.touch();
    await vi.waitFor(() => expect(holds).toHaveLength(1));
    say(SCOUT, { clientId: "laptop", local: false });
    expect(holds).toHaveLength(1);
    expect(service.status(call).active).toBe(false);
  });

  it("refines drive risk, requires explicit Allow for unverified non-editable typing, and settles via reviewDecision", async () => {
    const started = await service.start(call, { mode: "drive", targetContext: { app: "Notes", owner: "com.example.app", profile: "work" } });
    expect(started.capabilities?.modes.background.windowControl).toBe(false);
    expect(started.capabilities?.modes.drive.drag).toBe(true);
    expect(started.targetContext).toMatchObject({ app: "Notes", owner: "com.example.app", profile: "work" });

    // Non-editable target: typing MUST require explicit Allow (never auto-execute on countdown expiry).
    native.control = { owner: "com.example.app", role: "AXButton", label: "Next" };
    native.answer = "expired";
    await expect(service.input(call, { op: "type", text: "hello" })).rejects.toThrow("screen_control_cancelled");
    expect(native.sent.filter((c) => c.type === "countdown").at(-1)).toMatchObject({ requireAllow: true });
    expect(native.posts).toEqual([]);

    // Explicit reviewDecision("allow") resolves a pending review without needing native click.
    native.answer = null;
    const pending = service.input(call, { op: "type", text: "ok" });
    await vi.waitFor(() => expect(service.status(call).pendingReview).not.toBeNull());
    expect(service.reviewDecision(call, { decision: "allow" })).toMatchObject({ decided: true, decision: "allow" });
    await expect(pending).resolves.toMatchObject({ done: true, reviewed: true });

    // Safe navigation shortcuts ([ , ] , r) and editable AXWebArea go through without review.
    native.control = { owner: "com.example.app", role: "AXWebArea", editable: true, label: "Editor" };
    for (const key of ["[", "]", "r"]) {
      await expect(service.input(call, { op: "press", key, modifiers: ["cmd"] })).resolves.toMatchObject({ reviewed: false });
    }
    await expect(service.input(call, { op: "type", text: "draft" })).resolves.toMatchObject({ reviewed: false });

    // Clean control.label is not poisoned by stray neighbor OCR in seenText.
    await service.look(call, {});
    native.control = { owner: "com.example.app", role: "AXButton", label: "Next" };
    await expect(service.input(call, { op: "click", target: { text: "Next" } })).resolves.toMatchObject({ reviewed: false });

    // Preserved targetContext rejects actions if another owner is focused.
    const escalated = await service.start(call, { mode: "assist" });
    expect(escalated.targetContext).toMatchObject({ app: "Notes", owner: "com.example.app", profile: "work" });
    native.control = { owner: "com.example.other", role: "AXButton", label: "Next" };
    await expect(service.input(call, { op: "press", key: "tab" })).rejects.toThrow("screen_control_target_changed");
  });

  it("releases 30-min person holds cleanly on stop and turn-end without emitting screen cards, and handles URL/ambiguity/motion/bounds", async () => {
    await service.start(call, { mode: "drive" });
    // URL targets redirect clearly to `daex browser` instead of falling into Reflex.
    await expect(service.window(call, { op: "open", app: "https://example.com" })).rejects.toThrow("daex browser");
    await expect(service.do(call, { goal: "open github.com in Safari", maxSteps: 2 }, {})).rejects.toThrow("daex browser");

    // Structured app_ambiguous surfaces candidate list.
    const baseAsk = native.ask.bind(native);
    native.ask = async (cmd) => {
      if (cmd.type === "act" && cmd.op === "window") {
        return { ok: false, code: "app_ambiguous", candidates: [{ name: "Chrome", bundleId: "com.google.Chrome" }, { name: "Chrome", bundleId: "com.google.Chrome.canary" }] };
      }
      return baseAsk(cmd);
    };
    await expect(service.window(call, { op: "focus", app: "Chrome" })).rejects.toThrow("screen_control_app_ambiguous");
    native.ask = baseAsk;

    // Clamped annotate result & strokes + drag dispatch.
    await service.look(call, {});
    const edgeRing = await service.annotate(call, { kind: "ring", target: { x: 1, y: 1 }, width: 40, height: 20 });
    expect(edgeRing).toMatchObject({ visible: true, clipped: true, state: "clipped" });
    expect(edgeRing.rect!.x).toBeGreaterThanOrEqual(10);
    const drawnStrokes = await service.annotate(call, { kind: "strokes", strokes: [[{ x: 10, y: 10 }, { x: 50, y: 50 }]] });
    expect(drawnStrokes).toMatchObject({ visible: true, state: "visible" });
    await expect(service.input(call, { op: "drag", points: [{ x: 10, y: 10 }, { x: 80, y: 80 }] })).resolves.toMatchObject({ op: "drag", done: true });

    // Takeover sets `quiet: true` (no bogus "Open screen" card) and `stop` releases the hold.
    native.control = { owner: "com.example.app", role: "AXTextField", label: "Note" };
    const typing = service.input(call, { op: "type", text: "twelve chars" });
    const rejected = expect(typing).rejects.toThrow("human_hold_active");
    while (native.posts.length < 2) await new Promise((resolve) => setImmediate(resolve));
    native.touch("mouse_move");
    await vi.waitFor(() => expect(holds).toHaveLength(1));
    await rejected;
    expect(lastTakeOverArgs.at(-1)?.quiet).toBe(true);
    service.stop(call, { person: true });
    expect(holds).toHaveLength(0);
  });

  it("runs OCR at native resolution on ultrawide displays while keeping the 1568 model image and persisting look PNGs past stop", async () => {
    let ultrawideNative!: FakeNative;
    const ocrPaths: string[] = [];
    const customService = createScreenControlService({
      holds: {
        takeOver: () => ({ holdId: "h0", kind: "screen", chatSessionId: SCOUT, laneId: null, origin: "person" } as unknown as ToolHold),
        handBack: () => null,
        list: () => [],
      },
      isScout: (chat) => chat.startsWith("scout"),
      inputOrigin: () => ({ clientId: "desk", local: true }),
      cloud: false,
      platform: "darwin",
      startNative: async (handlers) => {
        ultrawideNative = new FakeNative(handlers);
        const origAsk = ultrawideNative.ask.bind(ultrawideNative);
        ultrawideNative.ask = async (command) => {
          if (command.type === "look") {
            ultrawideNative.sent.push(command);
            const maxSide = Number(command.maxSide ?? 1_568);
            const scale = Math.min(1, maxSide / 5_120);
            const imageWidth = Math.round(5_120 * scale);
            const imageHeight = Math.round(1_440 * scale);
            writeFileSync(String(command.path), `png-${imageWidth}x${imageHeight}`);
            const ocrPath = typeof command.ocrPath === "string" ? command.ocrPath : null;
            if (ocrPath) {
              writeFileSync(ocrPath, "png-5120x1440");
              return {
                ok: true, displayId: 1, imageWidth, imageHeight,
                ocrImageWidth: 5_120, ocrImageHeight: 1_440,
                x: 0, y: 0, width: 5_120, height: 1_440,
              };
            }
            return { ok: true, displayId: 1, imageWidth, imageHeight, x: 0, y: 0, width: 5_120, height: 1_440 };
          }
          return origAsk(command);
        };
        return ultrawideNative;
      },
      ocr: async (file) => {
        ocrPaths.push(file);
        return {
          ok: true,
          available: true,
          ocrMs: 2,
          imgW: 5_120,
          imgH: 1_440,
          boxes: [{ text: "Deploy", cx: 2_560, cy: 720, w: 320, h: 64, confidence: 0.99 }],
        };
      },
    });
    customService.noteTurnStarted(SCOUT);
    const call = { chatSessionId: SCOUT };
    let lookPath = "";
    try {
      await customService.start(call, { mode: "teach" });
      const look = await customService.look(call, {});
      lookPath = look.screenshotPath;
      // Model-facing screenshot stays capped at 1568, while OCR ran on native 5120x1440 and projected back.
      expect(look.width).toBe(1_568);
      expect(look.height).toBe(441);
      expect(look.textsRead).toBe(true);
      expect(look.texts).toContainEqual({ text: "Deploy", x: 784, y: 221, width: 98, height: 20 });
      // Single capture produces both the 1568 model image and the native 5120x1440 OCR image.
      expect(ultrawideNative.sent.filter((c) => c.type === "look").map((c) => c.maxSide)).toEqual([1_568]);
      expect(ocrPaths).toHaveLength(1);
      expect(existsSync(ocrPaths[0]!)).toBe(false);

      customService.stop(call);
      expect(existsSync(look.screenshotPath)).toBe(true);
    } finally {
      customService.dispose();
      if (lookPath) rmSync(path.dirname(lookPath), { recursive: true, force: true });
    }
  });

  it("clears targetContext on close and never reopens a closed app when scrolling in another window", async () => {
    await service.start(call, { mode: "drive" });
    const baseAsk = native.ask.bind(native);
    native.ask = async (cmd) => {
      if (cmd.type === "look") {
        writeFileSync(String(cmd.path), `frame ${native.posts.length}`);
        return {
          ok: true,
          displayId: 1,
          windowId: 12826,
          owner: "com.ade.desktop",
          imageWidth: 1_000,
          imageHeight: 500,
          x: 0,
          y: 0,
          width: 2_000,
          height: 1_000,
          windows: [
            { windowId: 12826, pid: 100, app: "DAEX", owner: "com.ade.desktop", title: "DAEX", x: 0, y: 0, width: 2_000, height: 1_000, region: "full", focused: true, fullScreen: false },
          ],
        };
      }
      if (cmd.type === "tree") return { ok: true, complete: true, owner: "com.ade.desktop", elements: [] };
      return baseAsk(cmd);
    };

    // Open then close Safari -> targetContext must be cleared, not stuck on Safari.
    await service.window(call, { op: "open", app: "Safari" });
    expect(service.status(call).targetContext?.app).toBe("Safari");
    await service.window(call, { op: "close", app: "Safari" });
    expect(service.status(call).targetContext).toBeNull();

    // Scrolling inside focused DAEX must NOT call window focus on Safari.
    native.sent.length = 0;
    native.control = { owner: "com.ade.desktop", role: "AXScrollArea", label: "Chat" };
    const batchRes = await service.batch(call, {
      steps: [{ op: "scroll", target: { x: 500, y: 250 }, dy: -12, autoFocus: true }],
    });
    expect(batchRes.ok).toBe(true);
    const windowFocusCalls = native.sent.filter((c) => c.type === "act" && c.op === "window" && c.action === "focus");
    expect(windowFocusCalls).toEqual([]);
  });

  it("enforces unconditional OS power, self-quit, and catastrophic terminal refusals even with skipReview, and refreshes stale copy_screenshot frames", async () => {
    const driveService = build({ skipReview: true });
    const call = { chatSessionId: SCOUT };
    try {
      await driveService.start(call, { mode: "drive" });
      await driveService.look(call, { scope: "display" });

      // 1) Refuses quitting DAEX itself via window op OR Cmd+Q even when skipReview=true.
      await expect(driveService.window(call, { op: "quit", app: "DAEX" })).rejects.toThrow("screen_control_target_refused");
      native.control = { owner: "com.ade.desktop", role: "AXWindow", label: "DAEX" };
      await expect(driveService.input(call, { op: "press", key: "q", modifiers: ["cmd"] })).rejects.toThrow("screen_control_target_refused");

      // 2) Refuses OS Apple Menu power items, while allowing normal app buttons like "Restart Server".
      native.control = { owner: "com.apple.Safari", role: "AXMenuItem", label: "Shut Down…" };
      await expect(driveService.input(call, { op: "click", target: { x: 40, y: 120 } })).rejects.toThrow("screen_control_target_refused");
      native.control = { owner: "com.apple.Safari", role: "AXButton", label: "Restart Server" };
      await expect(driveService.input(call, { op: "click", target: { x: 40, y: 120 } })).resolves.toMatchObject({ done: true });

      // 3) Refuses catastrophic Terminal commands, while allowing normal shell commands.
      native.control = { owner: "com.apple.Terminal", role: "AXTextArea", label: "zsh", editable: true };
      await expect(driveService.input(call, { op: "type", text: "rm -rf /" })).rejects.toThrow("screen_control_target_refused");
      await expect(driveService.input(call, { op: "type", text: "sudo shutdown -h now" })).rejects.toThrow("screen_control_target_refused");
      await expect(driveService.input(call, { op: "type", text: "ls -la" })).resolves.toMatchObject({ done: true });

      // 4) copy_screenshot after a prior mutating step in the same batch MUST capture a fresh frame before cropping!
      await driveService.look(call, { scope: "display" });
      native.sent.length = 0;
      native.control = { owner: "com.apple.Safari", role: "AXScrollArea", label: "Page" };
      const copyAfterScroll = await driveService.batch(call, {
        steps: [
          { op: "scroll", target: { x: 400, y: 400 }, dy: 12 },
          { op: "copy_screenshot", region: { x: 100, y: 100, width: 200, height: 150 } },
        ],
        finalLook: false,
      });
      expect(copyAfterScroll.ok).toBe(true);
      const copyIdx = native.sent.findIndex((c) => c.type === "copy_screenshot");
      const capturesBeforeCopy = native.sent.slice(0, copyIdx).filter((c) => c.type === "look");
      expect(capturesBeforeCopy.length).toBeGreaterThanOrEqual(2);

      // 5) Wide AXLink ref clicks snap to the contained OCR heading instead of dead whitespace at geometric center!
      native.elements = [{ role: "AXLink", label: "Next Next https://next.example", x: 600, y: 200, width: 1_000, height: 80, enabled: true }];
      await driveService.look(call, { scope: "display" });
      native.sent.length = 0;
      native.control = { owner: "com.apple.Safari", role: "AXLink", label: "Next Next https://next.example" };
      await driveService.input(call, { op: "click", target: { ref: 0 } });
      const clickCmd = native.sent.find((c) => c.type === "act" && c.op === "click");
      expect(clickCmd).toMatchObject({ x: 200, y: 200 });
    } finally {
      driveService.stop(call);
    }
  });
});

it("posts nothing after the person takes over, in 200 random rounds", async () => {
  // A fixed seed: a failure comes back with the same round.
  let seed = 20_261_215;
  const random = () => (seed = (seed * 48_271) % 2_147_483_647) / 2_147_483_647;
  let interrupted = 0;
  for (let round = 0; round < 200; round++) {
    await service.start({ chatSessionId: SCOUT }, { mode: "drive" });
    native.answer = "allow";
    native.control = random() < 0.3
      ? { owner: "com.example.mail", role: "AXButton", label: "Send" }
      : { owner: "com.example.app", role: "AXTextField", label: "Name" };
    const steps = Array.from({ length: 3 }, () => service.input({ chatSessionId: SCOUT }, random() < 0.5
      ? { op: "type", text: "twelve chars" }
      : { op: "click", target: { text: "Next" } }));
    const outcomes = Promise.allSettled(steps);
    for (let turns = Math.floor(random() * 60); turns > 0; turns--) await new Promise((resolve) => setImmediate(resolve));
    native.touch();
    const touched = native.touchedAt;
    const settled = await outcomes;
    await new Promise((resolve) => setImmediate(resolve));

    if (touched != null) {
      expect(native.posts.length, `round ${round}`).toBe(touched);
      expect(holds).toHaveLength(1);
      const acts = native.sent.length;
      expect(() => service.input({ chatSessionId: SCOUT }, { op: "press", key: "tab" })).toThrow("human_hold_active");
      expect(native.sent.length).toBe(acts);
    }
    const failed = settled.filter((outcome) => outcome.status === "rejected");
    for (const outcome of failed) expect(String(outcome.reason), `round ${round}`).toContain("human_hold_active");
    if (failed.length) interrupted += 1;
    say(SCOUT, { clientId: "desk", local: true });
    service.stop({ chatSessionId: SCOUT });
  }
  // The rounds must hit steps in progress, or they prove nothing.
  expect(interrupted).toBeGreaterThan(100);
});
