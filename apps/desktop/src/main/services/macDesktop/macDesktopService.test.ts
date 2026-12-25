import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

import type {
  ComputerUseArtifactIngestionRequest,
  ComputerUseArtifactIngestionResult,
} from "../../../shared/types/computerUseArtifacts";
import {
  MAC_DESKTOP_USER_CLI_HOLDER_ID,
  type MacDesktopEventPayload,
} from "../../../shared/types/macDesktop";
import {
  MAC_DESKTOP_DRIVER_OPS,
  MacDesktopDriverError,
  type MacDesktopDriverClient,
} from "./macDesktopDriverClient";
import { createMacDesktopService } from "./macDesktopService";
import type { DesktopSeatAdapter } from "./macDesktopSeatProvider";
import type { MacDesktopRequestChatInput } from "./macDesktopLeaseFlow";
import {
  MAC_DESKTOP_INPUT_LEASE_UNANSWERED_MESSAGE,
  MAC_DESKTOP_INPUT_LEASE_WAIT_MS,
} from "./macDesktopLeaseFlow";
import { createWindowsDesktopSeatAdapter } from "../windowsDesktop/windowsDesktopSeatProvider";
import { MAC_DESKTOP_STREAM_STALE_MS } from "./macDesktopStreaming";
import type { DemoEngine } from "../../../shared/demoVideo/demoContract";

const logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

/**
 * A driver client that records what it was asked for and never spawns a
 * process. Every unit test here drives the service through this, because the
 * real helper needs a window server and a signed binary.
 */
function createFakeDriver(overrides: Record<string, (payload: Record<string, unknown>) => unknown> = {}) {
  const calls: Array<{ op: string; payload: Record<string, unknown>; options?: { timeoutMs?: number } }> = [];
  const listeners = new Set<(event: { event: string } & Record<string, unknown>) => void>();
  let resolveCreate: (() => void) | null = null;
  const client = {
    calls,
    /** Lets a test swap an op's answer after the driver was built. */
    overrides,
    listeners,
    /** How many times `restart` was asked for. */
    restartCalls: 0,
    /** How many times the service started or disposed this client. */
    ensureStartedCalls: 0,
    disposeCalls: 0,
    /** Requests the helper has not answered yet. */
    pending: 0,
    /** Lets a test hold `display.create` open to force a race. */
    blockCreate() {
      return new Promise<void>((resolve) => {
        resolveCreate = resolve;
      });
    },
    releaseCreate() {
      resolveCreate?.();
      resolveCreate = null;
    },
    async ensureStarted() {
      client.ensureStartedCalls += 1;
    },
    isRunning: () => true,
    isBusy: () => client.pending > 0,
    async restart() {
      client.restartCalls += 1;
      calls.push({ op: "restart", payload: {} });
    },
    async request(op: string, payload: Record<string, unknown> = {}, options?: { timeoutMs?: number }) {
      calls.push({ op, payload, ...(options ? { options } : {}) });
      const override = overrides[op];
      if (override) {
        const result = override(payload);
        if (op === MAC_DESKTOP_DRIVER_OPS.stopRecording && result && typeof result === "object") {
          const started = calls.filter((call) => call.op === MAC_DESKTOP_DRIVER_OPS.startRecording).at(-1);
          const rawPath = started?.payload.filePath;
          if (typeof rawPath === "string") {
            fs.mkdirSync(path.dirname(rawPath), { recursive: true });
            const { rawBytes, ...values } = result as Record<string, unknown>;
            // `rawBytes`: what the recorder really wrote, for a test of the file itself.
            fs.writeFileSync(rawPath, Buffer.isBuffer(rawBytes) ? rawBytes : String(values.wallDurationMs ?? values.durationMs ?? 1_200));
            return { ...values, filePath: rawPath };
          }
        }
        return result;
      }
      switch (op) {
        case MAC_DESKTOP_DRIVER_OPS.health:
          return { version: "1.0.0", permissions: { screenRecording: "granted", accessibility: "granted" }, displayMode: "virtual" };
        case MAC_DESKTOP_DRIVER_OPS.createDisplay:
          if (resolveCreate) await new Promise((resolve) => setTimeout(resolve, 5));
          return {
            displayId: 7,
            name: payload.name,
            mode: "virtual",
            width: payload.width,
            height: payload.height,
            scale: 2,
            origin: { x: 0, y: 0 },
            createdAt: new Date(0).toISOString(),
          };
        case MAC_DESKTOP_DRIVER_OPS.listWindows:
          return { windows: [] };
        case MAC_DESKTOP_DRIVER_OPS.destroyDisplay:
          return { destroyed: true, releasedWindows: 0 };
        case MAC_DESKTOP_DRIVER_OPS.reconcileDisplays:
          return { destroyed: [] };
        case MAC_DESKTOP_DRIVER_OPS.startRecording:
          if (typeof payload.filePath === "string") {
            fs.mkdirSync(path.dirname(payload.filePath), { recursive: true });
            fs.writeFileSync(payload.filePath, "1200");
          }
          return {};
        case MAC_DESKTOP_DRIVER_OPS.stopRecording: {
          const started = calls.filter((call) => call.op === MAC_DESKTOP_DRIVER_OPS.startRecording).at(-1);
          return { filePath: started?.payload.filePath, durationMs: 1_200 };
        }
        default:
          return {};
      }
    },
    onEvent(listener: (event: { event: string } & Record<string, unknown>) => void) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    getHealth: () => ({
      state: "running" as const,
      title: "Mac Desktop is ready",
      message: "The native desktop driver is running.",
      recovery: null,
      version: "1.0.0",
    }),
    setVersion: () => {},
    retry: () => client.getHealth(),
    dispose: () => {
      client.disposeCalls += 1;
    },
  };
  return client;
}

function makeService(options: {
  platform?: NodeJS.Platform;
  seat?: DesktopSeatAdapter;
  hostIsLocal?: () => boolean;
  driver?: ReturnType<typeof createFakeDriver>;
  projectRoot?: string;
  now?: () => number;
  ingestArtifacts?: (request: ComputerUseArtifactIngestionRequest) => ComputerUseArtifactIngestionResult;
  captureAnalytics?: (properties: { action: "mac_desktop"; outcome: "started" | "agent_drove" | "recorded" }) => void;
  requestChatInput?: MacDesktopRequestChatInput;
  isCloudMac?: boolean;
  /** Replaces the fake demo engine; `[]` is a host with none. */
  demoEngines?: DemoEngine[];
} = {}) {
  const events: MacDesktopEventPayload[] = [];
  const driver = options.driver ?? createFakeDriver();
  const demoEngine: DemoEngine = {
    id: "chromium",
    canRead: (filePath) => filePath.endsWith(".mp4"),
    async analyze(filePath) {
      const durationSeconds = Number(fs.readFileSync(filePath, "utf8")) / 1000;
      return { version: 1, width: 640, height: 480, durationSeconds, frames: [{ t: 0, changed: 1 }] };
    },
    async render({ input, output, plan }) {
      fs.copyFileSync(input, output);
      return { bytes: fs.statSync(output).size, durationSeconds: plan.durationSeconds, frames: 1 };
    },
  };
  const service = createMacDesktopService({
    projectRoot: options.projectRoot ?? fs.mkdtempSync(path.join(os.tmpdir(), "mac-desktop-test-")),
    logger,
    platform: options.platform ?? "darwin",
    ...(options.seat ? { seat: options.seat } : {}),
    ...(options.hostIsLocal ? { hostIsLocal: options.hostIsLocal } : {}),
    ...(options.now ? { now: options.now } : {}),
    ...(options.ingestArtifacts ? { ingestArtifacts: options.ingestArtifacts } : {}),
    ...(options.captureAnalytics ? { captureAnalytics: options.captureAnalytics } : {}),
    ...(options.requestChatInput ? { requestChatInput: options.requestChatInput } : {}),
    ...(options.isCloudMac != null ? { isCloudMac: options.isCloudMac } : {}),
    demoEngines: { engines: () => options.demoEngines ?? [demoEngine] },
    onEvent: (event) => events.push(event),
    createDriverClient: () => driver as unknown as MacDesktopDriverClient,
  });
  return { service, driver, events };
}

describe("Windows Desktop seats, consent and window verbs", () => {
  const readyHost = { state: "ready", locked: false, childSessionsEnabled: true, remoteDesktopAllowed: true, passwordSaved: true, consoleSessionId: 1, sessionId: 1, inConsoleSession: true, holderLaneId: null, childSessionId: null, edition: "Professional" };
  function windowsService(options: Omit<NonNullable<Parameters<typeof makeService>[0]>, "platform" | "seat" | "driver"> & {
    ops?: Record<string, (payload: Record<string, unknown>) => unknown>;
  } = {}) {
    const { ops, ...rest } = options;
    const driver = createFakeDriver({
      [MAC_DESKTOP_DRIVER_OPS.windowsStatus]: () => readyHost,
      [MAC_DESKTOP_DRIVER_OPS.health]: () => ({ version: "1.0.0", windowsDesktop: readyHost }),
      ...ops,
    });
    const seat = { ...createWindowsDesktopSeatAdapter({ logger, adeHome: "C:\\ADE" }), createDriverClient: null };
    return makeService({ platform: "win32", seat, driver, ...rest });
  }
  /** A chat host that answers the one question it is asked with `picked`. */
  function answering(response: { decision: string; picked: string[]; responseText?: string | null }) {
    const asked: string[] = [];
    const requestChatInput: MacDesktopRequestChatInput = async (input) => {
      asked.push(input.chatSessionId);
      return {
        decision: response.decision,
        answers: { [input.questions?.[0]?.id ?? "q"]: response.picked },
        responseText: response.responseText ?? null,
      };
    };
    return { asked, requestChatInput };
  }
  const inputOps = (driver: ReturnType<typeof createFakeDriver>, laneId: string) =>
    driver.calls.filter((call) => call.op === MAC_DESKTOP_DRIVER_OPS.input && call.payload.laneId === laneId);

  it.each([
    ["the Allow option", { decision: "accept", picked: ["allow"] }, true],
    ["Allow in another case, with spaces", { decision: "accept", picked: ["  Allow "] }, true],
    ["typed 'no'", { decision: "accept", picked: ["no"] }, false],
    ["typed 'disallow'", { decision: "accept", picked: ["disallow"] }, false],
    ["typed 'I do not want to allow'", { decision: "accept", picked: ["I do not want to allow"] }, false],
    ["both options at once", { decision: "accept", picked: ["allow", "deny"] }, false],
    ["an accept with only free text", { decision: "accept", picked: [], responseText: "allow" }, false],
    ["a decline", { decision: "decline", picked: ["allow"] }, false],
    ["a cancel", { decision: "cancel", picked: ["allow"] }, false],
  ])("a consent card grants only on the Allow option: %s", async (_name, response, grants) => {
    // The Mac input lease.
    const mac = makeService({ requestChatInput: answering(response).requestChatInput });
    await mac.service.start({ laneId: "lane-1" });
    const lease = await mac.service.requestInputLease({ laneId: "lane-1", chatSessionId: "chat-1" });
    expect(lease.granted).toBe(grants);
    // A refusal says it was the user's no, not a card nobody answered.
    expect(lease.outcome).toBe(grants ? "granted" : "declined");
    expect((await mac.service.getStatus({ laneId: "lane-1" })).lease?.holderId ?? null).toBe(grants ? "chat-1" : null);
    mac.service.dispose();

    // The Windows main desktop.
    const windows = windowsService({ requestChatInput: answering(response).requestChatInput });
    const shared = windows.service.requestSharedDesktop({ laneId: "lane-1", chatSessionId: "chat-1", reason: "check the tray" });
    if (grants) {
      await expect(shared).resolves.toMatchObject({ display: { laneId: "lane-1", seatMode: "shared" } });
    } else {
      await expect(shared).rejects.toMatchObject({ code: "WINDOWS_DESKTOP_CONSENT_REQUIRED" });
      expect(windows.driver.calls.some((call) => call.op === MAC_DESKTOP_DRIVER_OPS.createDisplay)).toBe(false);
    }
    windows.service.dispose();
  });

  it("asks for the main desktop once per chat, forgets it with the chat, and never asks without a chat", async () => {
    const card = answering({ decision: "accept", picked: ["allow"] });
    const { service, driver } = windowsService({ requestChatInput: card.requestChatInput });
    try {
      await service.requestSharedDesktop({ laneId: "lane-1", chatSessionId: "chat-1", reason: null });
      await service.stop({ laneId: "lane-1" });
      // The same chat, after the screen stopped: no second card.
      await expect(service.requestSharedDesktop({ laneId: "lane-1", chatSessionId: "chat-1", reason: null }))
        .resolves.toMatchObject({ display: { seatMode: "shared" } });
      expect(card.asked).toEqual(["chat-1"]);
      await service.stop({ laneId: "lane-1" });

      // The chat closed: its consent went with it.
      await service.releaseIfOwnedBy("chat-1");
      await service.requestSharedDesktop({ laneId: "lane-1", chatSessionId: "chat-1", reason: null });
      expect(card.asked).toEqual(["chat-1", "chat-1"]);
      await service.stop({ laneId: "lane-1" });

      // No chat, or an automation's synthetic holder: nobody to ask, no card.
      const creates = driver.calls.filter((call) => call.op === MAC_DESKTOP_DRIVER_OPS.createDisplay).length;
      for (const chatSessionId of [null, "automation:rule-1"]) {
        await expect(service.requestSharedDesktop({ laneId: "lane-2", chatSessionId, reason: null }))
          .rejects.toMatchObject({ code: "WINDOWS_DESKTOP_CONSENT_REQUIRED" });
      }
      expect(card.asked).toHaveLength(2);
      expect(driver.calls.filter((call) => call.op === MAC_DESKTOP_DRIVER_OPS.createDisplay)).toHaveLength(creates);
    } finally { service.dispose(); }
  });

  it("starts nothing when the card is overtaken: a private start while it is open, or its deadline", async () => {
    // The card stays open until answered or withdrawn, as the real one does.
    const open: Array<{ allow: () => void }> = [];
    let cardShown: () => void = () => {};
    const shown = new Promise<void>((resolve) => { cardShown = resolve; });
    const requestChatInput: MacDesktopRequestChatInput = (input) => new Promise((resolve, reject) => {
      input.signal?.addEventListener("abort", () => reject(new Error("withdrawn")));
      open.push({ allow: () => resolve({ decision: "accept", answers: { [input.questions?.[0]?.id ?? "q"]: ["allow"] }, responseText: null }) });
      cardShown();
    });
    const { service, driver } = windowsService({ requestChatInput });
    try {
      const shared = service.requestSharedDesktop({ laneId: "lane-1", chatSessionId: "chat-1", reason: null });
      await shown;
      await service.start({ laneId: "lane-1" });
      open[0]!.allow();
      await expect(shared).rejects.toMatchObject({ code: "WINDOWS_DESKTOP_CONSENT_REQUIRED" });
      expect((await service.getStatus({ laneId: "lane-1" })).display?.seatMode).toBe("private");
    } finally { service.dispose(); }

    vi.useFakeTimers();
    const late = windowsService({ requestChatInput });
    try {
      let settled: unknown = null;
      const shared = late.service.requestSharedDesktop({ laneId: "lane-2", chatSessionId: "chat-2", reason: null })
        .then(() => "started", (error: { code?: string }) => error.code);
      void shared.then((value) => { settled = value; });
      await vi.advanceTimersByTimeAsync(169_000);
      expect(settled).toBeNull();
      await vi.advanceTimersByTimeAsync(1_000);
      expect(settled).toBe("WINDOWS_DESKTOP_CONSENT_REQUIRED");
      // The user's Allow arrives after the card was withdrawn.
      open.at(-1)!.allow();
      await vi.advanceTimersByTimeAsync(0);
      expect(late.driver.calls.some((call) => call.op === MAC_DESKTOP_DRIVER_OPS.createDisplay)).toBe(false);
      expect(driver.calls.filter((call) => call.op === MAC_DESKTOP_DRIVER_OPS.createDisplay)).toHaveLength(1);
    } finally {
      late.service.dispose();
      vi.useRealTimers();
    }
  });

  it("opens a page on a private screen only: with no private screen it starts nothing and never takes the main desktop", async () => {
    // A page a lane's agent opens lands on the lane's own screen. When Windows
    // cannot open a private one, the caller gets null and sends the person a
    // consent card; this path must never fall back to the person's desktop.
    for (const blocked of [{ passwordSaved: false }, { state: "setup_required", childSessionsEnabled: false }]) {
      const host = { ...readyHost, ...blocked };
      const card = answering({ decision: "accept", picked: ["allow"] });
      const { service, driver } = windowsService({
        requestChatInput: card.requestChatInput,
        ops: {
          [MAC_DESKTOP_DRIVER_OPS.windowsStatus]: () => host,
          [MAC_DESKTOP_DRIVER_OPS.health]: () => ({ version: "1.0.0", windowsDesktop: host }),
        },
      });
      try {
        await expect(service.openOnLaneScreen({ laneId: "lane-1", url: "http://localhost:3000", chatSessionId: "chat-1" })).resolves.toBeNull();
        expect(driver.calls.some((call) => call.op === MAC_DESKTOP_DRIVER_OPS.createDisplay)).toBe(false);
        expect(card.asked).toEqual([]);
        expect((await service.getStatus({ laneId: "lane-1" })).display).toBeNull();
      } finally { service.dispose(); }
    }

    // A host that can open a private screen gets one, with the page on it.
    const { service } = windowsService();
    try {
      await expect(service.openOnLaneScreen({ laneId: "lane-1", url: "localhost:3000", chatSessionId: "chat-1" }))
        .resolves.toMatchObject({ laneId: "lane-1" });
      expect((await service.getStatus({ laneId: "lane-1" })).display?.seatMode).toBe("private");
    } finally { service.dispose(); }
  });

  it("withdraws the real-input card at its deadline, so a caller that gave up cannot block the chat", async () => {
    // The owner's 2026-10-24 run: an agent asked for the lease, its CLI call
    // timed out, and the card stayed open for hours, refusing every later
    // message and scheduled wake. The card must go when the caller's budget
    // does, and the caller must be told why.
    vi.useFakeTimers();
    const open: Array<{ allow: () => void }> = [];
    let cardShown: () => void = () => {};
    const shown = new Promise<void>((resolve) => { cardShown = resolve; });
    const requestChatInput: MacDesktopRequestChatInput = (input) => new Promise((resolve, reject) => {
      input.signal?.addEventListener("abort", () => reject(new Error("withdrawn")));
      open.push({
        allow: () => resolve({
          decision: "accept",
          answers: { [input.questions?.[0]?.id ?? "q"]: ["allow"] },
          responseText: null,
        }),
      });
      cardShown();
    });
    const mac = makeService({ requestChatInput });
    try {
      await mac.service.start({ laneId: "lane-1" });
      let settled: unknown = null;
      const lease = mac.service.requestInputLease({ laneId: "lane-1", chatSessionId: "chat-1", reason: "drag a file" })
        .then((value: unknown) => value, (error: { message?: string }) => error);
      void lease.then((value) => { settled = value; });
      await shown;
      await vi.advanceTimersByTimeAsync(MAC_DESKTOP_INPUT_LEASE_WAIT_MS - 1_000);
      expect(settled).toBeNull();
      await vi.advanceTimersByTimeAsync(1_000);
      // Refused, with the sentence that says the card was withdrawn, not denied.
      expect(settled).toMatchObject({ granted: false, outcome: "unanswered", message: MAC_DESKTOP_INPUT_LEASE_UNANSWERED_MESSAGE });
      // The user's late Allow changes nothing: the lease was already refused.
      open.at(-1)!.allow();
      await vi.advanceTimersByTimeAsync(0);
      expect((await mac.service.getStatus({ laneId: "lane-1" })).lease?.holderId ?? null).toBeNull();
    } finally {
      mac.service.dispose();
      vi.useRealTimers();
    }
  });

  it("authorizes real input per seat: private needs no lease, shared takes it once, the user and the first lane win", async () => {
    const { service, driver } = windowsService();
    try {
      await service.start({ laneId: "private" });
      await service.start({ laneId: "shared-1", seatMode: "shared", sharedDesktopConsent: true });
      await service.start({ laneId: "shared-2", seatMode: "shared", sharedDesktopConsent: true });
      const real = (laneId: string, chatSessionId?: string | null) =>
        service.click({ laneId, x: 10, y: 10, mode: "real", ...(chatSessionId ? { chatSessionId } : {}) });

      // Private: its own session, its own pointer. No lease is taken or needed.
      await expect(real("private", "chat-p")).resolves.toMatchObject({ ok: true });
      expect((await service.getStatus({ laneId: "private" })).lease).toBeNull();

      // Shared: the user's consent covers this lane's chats; the lease is taken.
      await expect(real("shared-1", "chat-1")).resolves.toMatchObject({ ok: true });
      expect((await service.getStatus({ laneId: "shared-1" })).lease?.holderId).toBe("chat-1");
      // A second shared lane cannot drive the user's one pointer meanwhile.
      await expect(real("shared-2", "chat-2")).rejects.toMatchObject({ code: "MAC_DESKTOP_LEASE_HELD_BY_OTHER" });
      expect(inputOps(driver, "shared-2")).toHaveLength(0);
      // A caller with no chat is nobody's consent.
      await expect(real("shared-1", null)).rejects.toMatchObject({ code: "MAC_DESKTOP_INPUT_LEASE_REQUIRED" });

      // A point with no mode stays real input on a Windows seat: its driver
      // has no background path, and the private seat has its own pointer.
      await expect(service.click({ laneId: "private", x: 20, y: 20, chatSessionId: "chat-p" }))
        .resolves.toMatchObject({ ok: true, mode: "real" });
      expect(inputOps(driver, "private").at(-1)?.payload.mode).toBe("real");

      // A person who took control keeps it, on either seat.
      await service.takeControl({ laneId: "private", controllerId: "ade-window:user" });
      await expect(real("private", "chat-p")).rejects.toMatchObject({ code: "MAC_DESKTOP_USER_HAS_CONTROL" });
      expect(inputOps(driver, "private")).toHaveLength(2);
    } finally { service.dispose(); }

    // A Mac still needs the chat's own lease.
    const mac = makeService();
    await mac.service.start({ laneId: "lane-1" });
    await expect(mac.service.click({ laneId: "lane-1", x: 1, y: 1, mode: "real", chatSessionId: "chat-1" }))
      .rejects.toMatchObject({ code: "MAC_DESKTOP_INPUT_LEASE_REQUIRED" });
    mac.service.dispose();

    // The user's own trusted `ade` with no chat (`ade --role cto screen …`)
    // arrives under its stable holder and drives the shared seat it started;
    // an agent's `ade` shell with no chat arrives as nobody and is refused.
    const cli = windowsService({
      ops: { [MAC_DESKTOP_DRIVER_OPS.launch]: () => ({ pid: 900, appName: "Notepad", windows: [] }) },
    });
    try {
      await cli.service.start({ laneId: "shared-1", seatMode: "shared", sharedDesktopConsent: true });
      await cli.service.start({ laneId: "shared-2", seatMode: "shared", sharedDesktopConsent: true });
      const trusted = { holderId: MAC_DESKTOP_USER_CLI_HOLDER_ID };
      await expect(cli.service.open({ laneId: "shared-1", target: "notepad" }))
        .rejects.toMatchObject({ code: "MAC_DESKTOP_INPUT_LEASE_REQUIRED" });
      await expect(cli.service.click({ laneId: "shared-1", x: 10, y: 10, mode: "real" }))
        .rejects.toMatchObject({ code: "MAC_DESKTOP_INPUT_LEASE_REQUIRED" });
      expect(inputOps(cli.driver, "shared-1")).toHaveLength(0);

      await expect(cli.service.open({ laneId: "shared-1", target: "notepad", ...trusted })).resolves.toBeTruthy();
      await expect(cli.service.click({ laneId: "shared-1", x: 10, y: 10, mode: "real", ...trusted }))
        .resolves.toMatchObject({ ok: true });
      expect((await cli.service.getStatus({ laneId: "shared-1" })).lease?.holderId).toBe(MAC_DESKTOP_USER_CLI_HOLDER_ID);
      // Still one pointer per host: another shared lane waits.
      await expect(cli.service.click({ laneId: "shared-2", x: 10, y: 10, mode: "real", ...trusted }))
        .rejects.toMatchObject({ code: "MAC_DESKTOP_LEASE_HELD_BY_OTHER" });
      // And a person who takes control in the pane wins.
      await cli.service.takeControl({ laneId: "shared-1", controllerId: "ade-window:user" });
      await expect(cli.service.click({ laneId: "shared-1", x: 10, y: 10, mode: "real", ...trusted }))
        .rejects.toMatchObject({ code: "MAC_DESKTOP_USER_HAS_CONTROL" });
    } finally { cli.service.dispose(); }
  });

  it("acts only on the lane's own windows, and refuses the window verbs on a Mac", async () => {
    const notepad = { id: 501, pid: 900, appName: "Notepad", title: "a.txt", laneId: "lane-2" };
    const { service, driver } = windowsService({
      ops: {
        [MAC_DESKTOP_DRIVER_OPS.launch]: () => ({ pid: 900, appName: "Notepad", windows: [notepad] }),
        // The driver lists a lane's windows (and every window for no lane).
        [MAC_DESKTOP_DRIVER_OPS.listWindows]: (payload) => ({
          windows: payload.laneId == null || payload.laneId === "lane-2" ? [notepad] : [],
        }),
      },
    });
    try {
      await service.start({ laneId: "lane-1", seatMode: "shared", sharedDesktopConsent: true });
      await service.start({ laneId: "lane-2" });
      await service.open({ laneId: "lane-2", target: "notepad", chatSessionId: "chat-2" });
      const verbs = new Set<string>([MAC_DESKTOP_DRIVER_OPS.windowFocus, MAC_DESKTOP_DRIVER_OPS.windowMinimize, MAC_DESKTOP_DRIVER_OPS.windowClose]);
      const windowOps = () => driver.calls.filter((call) => verbs.has(call.op));

      await expect(service.focusWindow({ laneId: "lane-1", windowId: 501, chatSessionId: "chat-1" }))
        .rejects.toMatchObject({ code: "MAC_DESKTOP_APP_OWNED_BY_OTHER_LANE" });
      await expect(service.closeWindow({ laneId: "lane-1", windowId: 501, chatSessionId: "chat-1" }))
        .rejects.toMatchObject({ code: "MAC_DESKTOP_APP_OWNED_BY_OTHER_LANE" });
      await expect(service.minimizeWindow({ laneId: "lane-1", windowId: 999, chatSessionId: "chat-1" }))
        .rejects.toMatchObject({ code: "MAC_DESKTOP_WINDOW_NOT_FOUND" });
      expect(windowOps()).toEqual([]);

      await expect(service.minimizeWindow({ laneId: "lane-2", windowId: 501, chatSessionId: "chat-2" }))
        .resolves.toMatchObject({ laneId: "lane-2", windowId: 501, action: "minimize" });
      expect(windowOps().map(({ op, payload }) => ({ op, payload }))).toEqual([{ op: "window.minimize", payload: { laneId: "lane-2", windowId: 501 } }]);
    } finally { service.dispose(); }

    const mac = makeService();
    await mac.service.start({ laneId: "lane-1" });
    for (const verb of ["focusWindow", "minimizeWindow", "closeWindow"] as const) {
      await expect(mac.service[verb]({ laneId: "lane-1", windowId: 1 }))
        .rejects.toMatchObject({ code: "MAC_DESKTOP_UNSUPPORTED_PLATFORM" });
    }
    expect(mac.driver.calls.some((call) => /^window\.(focus|minimize|close)$/.test(call.op))).toBe(false);
    mac.service.dispose();
  });

  // The service-to-driver contract for background input on the main desktop:
  // which sends may be refused and retried as real input under the lease, and
  // which are posted anyway (`forceBackground`) with the table row in the reply.
  it.each([
    ["a key with no mode is refused, then sent as real input under the lease", "press", {}, ["accessibility", "real"], { mode: "real" }],
    ["text with no mode is refused, then sent as real input", "type", {}, ["accessibility", "real"], { mode: "real" }],
    ["a key named accessibility is kept as asked: posted, not retried", "press", { mode: "accessibility" }, ["accessibility"], { mode: "accessibility" }],
    ["a click at a point is posted anyway", "click", {}, ["real"], { mode: "real" }],
    ["a scroll at a point is posted anyway", "scroll", {}, ["real"], { mode: "real" }],
  ] as const)("main desktop, an app that ignores background input: %s", async (_name, action, extra, modes, result) => {
    const row = { app: "chrome.exe", windowClass: "Chrome_WidgetWin_1", input: "keys" };
    const { service, driver } = windowsService({
      ops: {
        // The driver's table: a posted send to this app is refused unless the
        // service asked to post anyway; real keys go through.
        [MAC_DESKTOP_DRIVER_OPS.input]: (payload) => {
          if (payload.mode === "real" && (payload.command === "press" || payload.command === "type")) return {};
          const body = payload.payload as Record<string, unknown>;
          if (body.forceBackground !== true) {
            throw new MacDesktopDriverError("WINDOWS_DESKTOP_BACKGROUND_UNAVAILABLE", "chrome.exe ignores background keys on the main desktop.", row);
          }
          return { backgroundRow: row };
        },
      },
    });
    try {
      await service.start({ laneId: "shared", seatMode: "shared", sharedDesktopConsent: true });
      const base = { laneId: "shared", chatSessionId: "chat-1", ...extra };
      const sent = action === "press" ? service.press({ ...base, key: "a" })
        : action === "type" ? service.type({ ...base, text: "hi" })
          : action === "click" ? service.click({ ...base, x: 10, y: 10 })
            : service.scroll({ ...base, x: 10, y: 10, direction: "down" });
      await expect(sent).resolves.toMatchObject({ ok: true, ...result });
      const calls = inputOps(driver, "shared");
      expect(calls.map((call) => call.payload.mode)).toEqual(modes);
      // Only a send that cannot be retried as real input asks to post anyway.
      const retried = modes.length > 1;
      expect((calls[0]!.payload.payload as Record<string, unknown>).forceBackground).toBe(retried ? undefined : true);
      // Real input on the user's desktop always carries the lease the chat now holds.
      for (const call of calls.filter((entry) => entry.payload.mode === "real")) {
        expect(call.payload.lease).toEqual({ holderId: "chat-1" });
      }
      if (retried) expect((await service.getStatus({ laneId: "shared" })).lease?.holderId).toBe("chat-1");
    } finally { service.dispose(); }
  });

  it("main desktop: a key named accessibility that the app ignores and cannot be posted stays refused", async () => {
    const { service, driver } = windowsService({
      ops: {
        [MAC_DESKTOP_DRIVER_OPS.input]: () => {
          throw new MacDesktopDriverError("WINDOWS_DESKTOP_BACKGROUND_UNAVAILABLE", "A key chord on the main desktop needs real input (--real).");
        },
      },
    });
    try {
      await service.start({ laneId: "shared", seatMode: "shared", sharedDesktopConsent: true });
      await expect(service.press({ laneId: "shared", key: "s", modifiers: ["control"], mode: "accessibility", chatSessionId: "chat-1" }))
        .rejects.toMatchObject({ code: "WINDOWS_DESKTOP_BACKGROUND_UNAVAILABLE" });
      expect(inputOps(driver, "shared").map((call) => call.payload.mode)).toEqual(["accessibility"]);
      // With no mode named, the chord goes as real input at once.
      driver.overrides[MAC_DESKTOP_DRIVER_OPS.input] = () => ({});
      await expect(service.press({ laneId: "shared", key: "s", modifiers: ["control"], chatSessionId: "chat-1" }))
        .resolves.toMatchObject({ ok: true, mode: "real" });
      expect(inputOps(driver, "shared").map((call) => call.payload.mode)).toEqual(["accessibility", "real"]);
    } finally { service.dispose(); }
  });
});

describe("macDesktopService usage analytics", () => {
  it("emits one coarse fact per outcome and no id", async () => {
    const clip = writeCapture("clip.mp4", 128);
    const driver = createFakeDriver({
      [MAC_DESKTOP_DRIVER_OPS.stopRecording]: () => ({ filePath: clip, durationMs: 1_000 }),
    });
    const broker = createFakeBroker();
    const captures: Array<{ action: "mac_desktop"; outcome: "started" | "agent_drove" | "recorded" }> = [];
    const { service } = makeService({
      driver,
      ingestArtifacts: broker.ingest,
      captureAnalytics: (properties) => captures.push(properties),
    });

    await service.start({ laneId: "lane-1", laneName: "Login fix" });
    await service.start({ laneId: "lane-1" });
    await service.click({ laneId: "lane-1", text: "OK", chatSessionId: "chat-1" });
    await service.click({ laneId: "lane-1", text: "OK", controllerId: "ade-window:user" });
    await service.startRecording({ laneId: "lane-1", caption: "the fix", chatSessionId: "chat-1" });
    await service.stopRecording({ laneId: "lane-1" });

    expect(captures).toEqual([
      { action: "mac_desktop", outcome: "started" },
      { action: "mac_desktop", outcome: "agent_drove" },
      { action: "mac_desktop", outcome: "recorded" },
    ]);
    const serialized = JSON.stringify(captures);
    expect(serialized).not.toContain("lane-1");
    expect(serialized).not.toContain("chat-1");
    expect(serialized).not.toContain("Login");
    expect(serialized).not.toContain("clip");
    expect(serialized).not.toContain("ade-window");
    service.dispose();

    // A Windows lane screen reports through the same closed taxonomy, and its
    // setup, saved password and main-desktop consent are never product events.
    const ready = { state: "ready", locked: false, childSessionsEnabled: true, remoteDesktopAllowed: true, passwordSaved: true, consoleSessionId: 1, sessionId: 1, inConsoleSession: true, holderLaneId: null, edition: "Professional" };
    const windowsCaptures: typeof captures = [];
    const windows = makeService({
      platform: "win32",
      seat: { ...createWindowsDesktopSeatAdapter({ logger, adeHome: "C:\\ADE" }), createDriverClient: null },
      driver: createFakeDriver({
        [MAC_DESKTOP_DRIVER_OPS.windowsStatus]: () => ready,
        [MAC_DESKTOP_DRIVER_OPS.health]: () => ({ version: "1.0.0", windowsDesktop: ready }),
        [MAC_DESKTOP_DRIVER_OPS.setupWindows]: () => ({ status: ready }),
      }),
      captureAnalytics: (properties) => windowsCaptures.push(properties),
    });
    await windows.service.setupWindowsDesktop({ allowPrompt: true, savePassword: true });
    await windows.service.start({ laneId: "lane-w", laneName: "Tray fix" });
    await windows.service.click({ laneId: "lane-w", x: 5, y: 5, mode: "real", chatSessionId: "chat-w" });
    expect(windowsCaptures).toEqual([
      { action: "mac_desktop", outcome: "started" },
      { action: "mac_desktop", outcome: "agent_drove" },
    ]);
    windows.service.dispose();
  });
});

describe("macDesktopService idle helper release", () => {
  it("stops the helper only when no screen or request uses it, and the next read starts a new one", async () => {
    const driver = createFakeDriver();
    const { service } = makeService({ driver });
    // No helper yet: nothing to stop.
    expect(service.releaseIdleDriver()).toBe(false);

    await service.start({ laneId: "lane-1" });
    expect(service.releaseIdleDriver()).toBe(false);
    await service.stop({ laneId: "lane-1" });

    driver.pending = 1;
    expect(service.releaseIdleDriver()).toBe(false);
    driver.pending = 0;
    expect(driver.disposeCalls).toBe(0);

    expect(service.releaseIdleDriver()).toBe(true);
    expect(driver.disposeCalls).toBe(1);
    expect(service.releaseIdleDriver()).toBe(false);

    // A read that comes back starts a new helper. A release while it starts
    // keeps it, so the read gets the helper it waited for.
    let finishStart: () => void = () => {};
    driver.ensureStarted = async () => {
      driver.ensureStartedCalls += 1;
      await new Promise<void>((resolve) => {
        finishStart = resolve;
      });
    };
    const startsBefore = driver.ensureStartedCalls;
    const reading = service.getStatus({});
    await vi.waitFor(() => expect(driver.ensureStartedCalls).toBe(startsBefore + 1));
    expect(service.releaseIdleDriver()).toBe(false);
    finishStart();
    const status = await reading;
    expect(status.driver.state).toBe("running");
    expect(driver.disposeCalls).toBe(1);
    service.dispose();
  });
});

describe("macDesktopService start", () => {
  it("rejects off-display input before dispatch and clears a stopped lane's reason only on restart", async () => {
    const driver = createFakeDriver({
      [MAC_DESKTOP_DRIVER_OPS.createDisplay]: () => ({
        displayId: 7, mode: "virtual", width: 1440, height: 900, scale: 2, origin: { x: -2600, y: -500 },
      }),
    });
    const { service } = makeService({ driver });
    const laneId = "lane-1";
    try {
      await service.start({ laneId });
      await expect(service.click({ laneId, x: 12, y: 34 })).rejects.toThrow(/--local/);
      expect(driver.calls.some((call) => call.op === MAC_DESKTOP_DRIVER_OPS.input)).toBe(false);
      await service.stop({ laneId });
      await expect(service.observe({ laneId, includeScreenshot: false })).rejects.toThrow(/stopped/);
      await service.start({ laneId });
      expect(await service.getStatus({ laneId })).not.toHaveProperty("lastCloseReason");
    } finally {
      service.dispose();
    }
  });

  it("is idempotent and serialised: two racing starts create one display", async () => {
    const driver = createFakeDriver();
    const { service, events } = makeService({ driver });
    void driver.blockCreate();
    const [first, second] = await Promise.all([
      service.start({ laneId: "lane-1", laneName: "Login fix" }),
      service.start({ laneId: "lane-1", laneName: "Login fix" }),
    ]);
    driver.releaseCreate();
    expect(first.display?.displayId).toBe(7);
    expect(second.display?.displayId).toBe(7);
    const creates = driver.calls.filter((call) => call.op === MAC_DESKTOP_DRIVER_OPS.createDisplay);
    expect(creates).toHaveLength(1);
    expect(events.filter((event) => event.type === "display-created")).toHaveLength(1);
    service.dispose();
  });

  it("a stop during a start waits for it, so the lane ends stopped", async () => {
    let finishCreate: () => void = () => {};
    const created = new Promise<void>((resolve) => {
      finishCreate = resolve;
    });
    const driver = createFakeDriver();
    const { service, events } = makeService({ driver });
    driver.overrides[MAC_DESKTOP_DRIVER_OPS.createDisplay] = async (payload) => {
      await created;
      return { displayId: 7, name: payload.name, mode: "virtual", width: payload.width, height: payload.height, scale: 2 };
    };
    const starting = service.start({ laneId: "lane-1" });
    await vi.waitFor(() => {
      expect(driver.calls.some((call) => call.op === MAC_DESKTOP_DRIVER_OPS.createDisplay)).toBe(true);
    });
    const stopping = service.stop({ laneId: "lane-1" });
    await new Promise((resolve) => setTimeout(resolve, 0));
    // The stop has not reached the driver while the create is still open.
    expect(driver.calls.some((call) => call.op === MAC_DESKTOP_DRIVER_OPS.destroyDisplay)).toBe(false);
    finishCreate();
    await starting;
    await expect(stopping).resolves.toMatchObject({ stopped: true });
    expect(service.hasDisplaySync("lane-1")).toBe(false);
    expect(events.map((event) => event.type).filter((type) => type.startsWith("display-")))
      .toEqual(["display-created", "display-destroyed"]);

    // A start queued behind a stop does not join the start before it: it
    // makes a new display once the stop is done.
    const again = service.start({ laneId: "lane-1" });
    const stopAgain = service.stop({ laneId: "lane-1" });
    const third = service.start({ laneId: "lane-1" });
    await again;
    await stopAgain;
    await third;
    expect(service.hasDisplaySync("lane-1")).toBe(true);
    expect(driver.calls.filter((call) => call.op === MAC_DESKTOP_DRIVER_OPS.createDisplay)).toHaveLength(3);
    service.dispose();
  });
});

describe("macDesktopService idle release", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("drops every lease when the wall clock jumps, as a sleeping Mac does", async () => {
    let clock = Date.parse("2026-01-01T00:00:00.000Z");
    const driver = createFakeDriver();
    const { service, events } = makeService({ driver, now: () => clock });
    await service.start({ laneId: "lane-1" });
    await service.takeControl({ laneId: "lane-1", controllerId: "window-7" });
    expect((await service.getStatus({ laneId: "lane-1" })).lease).not.toBeNull();

    // Four sweep intervals of wall clock passed while one timer tick fired.
    clock += 30_000 * 8;
    await vi.advanceTimersByTimeAsync(30_000);
    expect((await service.getStatus({ laneId: "lane-1" })).lease).toBeNull();
    expect(events.some((event) => event.type === "lease-changed" && event.lease === null)).toBe(true);
    service.dispose();
  });
});

describe("macDesktopService lease", () => {
  it("asks the pending-input card once per chat, then re-grants silently", async () => {
    const driver = createFakeDriver();
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mac-desktop-test-"));
    const asked: string[] = [];
    const service = createMacDesktopService({
      projectRoot,
      logger,
      platform: "darwin",
      createDriverClient: () => driver as unknown as MacDesktopDriverClient,
      requestChatInput: async (input) => {
        asked.push(input.chatSessionId);
        return { decision: "accept", answers: { mac_desktop_input_lease: ["allow"] }, responseText: null };
      },
    });
    await service.start({ laneId: "lane-1" });
    const first = await service.requestInputLease({ laneId: "lane-1", chatSessionId: "chat-1" });
    expect(first.granted).toBe(true);
    const second = await service.requestInputLease({ laneId: "lane-1", chatSessionId: "chat-1" });
    expect(second.granted).toBe(true);
    expect(asked).toEqual(["chat-1"]);
    service.dispose();
  });

  it("a refused card grants nothing", async () => {
    const driver = createFakeDriver();
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mac-desktop-test-"));
    const service = createMacDesktopService({
      projectRoot,
      logger,
      platform: "darwin",
      createDriverClient: () => driver as unknown as MacDesktopDriverClient,
      requestChatInput: async () => ({ decision: "decline", answers: {}, responseText: "don't allow" }),
    });
    await service.start({ laneId: "lane-1" });
    const result = await service.requestInputLease({ laneId: "lane-1", chatSessionId: "chat-1" });
    expect(result.granted).toBe(false);
    expect(result.code).toBe("MAC_DESKTOP_INPUT_LEASE_REQUIRED");
    service.dispose();
  });

  it("refuses an automation's synthetic holder without emitting a request card", async () => {
    const driver = createFakeDriver();
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mac-desktop-test-"));
    let asked = 0;
    const service = createMacDesktopService({
      projectRoot,
      logger,
      platform: "darwin",
      createDriverClient: () => driver as unknown as MacDesktopDriverClient,
      // `automation:<ruleId>` is not a chat id, so the real host throws
      // "chat not found" here.
      requestChatInput: async () => {
        asked += 1;
        throw new Error("chat not found");
      },
    });
    const seen: MacDesktopEventPayload[] = [];
    const unsubscribe = service.subscribe((event) => seen.push(event));
    await service.start({ laneId: "lane-1" });
    const result = await service.requestInputLease({ laneId: "lane-1", chatSessionId: "automation:rule-1" });
    expect(result.granted).toBe(false);
    expect(result.code).toBe("MAC_DESKTOP_INPUT_LEASE_REQUIRED");
    expect(asked).toBe(0);
    // No card was promised, so none is left dangling in the UI.
    expect(seen.some((event) => event.type === "lease-requested")).toBe(false);
    unsubscribe();
    service.dispose();
  });

  it("a chat that vanished mid-prompt grants nothing instead of throwing", async () => {
    const driver = createFakeDriver();
    const projectRoot = fs.mkdtempSync(path.join(os.tmpdir(), "mac-desktop-test-"));
    const service = createMacDesktopService({
      projectRoot,
      logger,
      platform: "darwin",
      createDriverClient: () => driver as unknown as MacDesktopDriverClient,
      requestChatInput: async () => { throw new Error("chat not found"); },
    });
    await service.start({ laneId: "lane-1" });
    const result = await service.requestInputLease({ laneId: "lane-1", chatSessionId: "chat-gone" });
    expect(result.granted).toBe(false);
    expect(result.code).toBe("MAC_DESKTOP_INPUT_LEASE_REQUIRED");
    service.dispose();
  });

  it("releaseIfOwnedBy drops the chat's lease", async () => {
    const driver = createFakeDriver();
    const { service } = makeService({ driver });
    await service.start({ laneId: "lane-1" });
    await service.takeControl({ laneId: "lane-1", controllerId: "chat-1" });
    await expect(service.releaseIfOwnedBy("chat-1")).resolves.toEqual({ released: true });
    expect((await service.getStatus({ laneId: "lane-1" })).lease).toBeNull();
    service.dispose();
  });
});

describe("macDesktopService real input and the lease", () => {
  it("refuses real input while Accessibility is off, naming the grant, before the driver sees it", async () => {
    const driver = createFakeDriver();
    const { service } = makeService({ driver });
    await service.start({ laneId: "lane-1" });
    await service.takeControl({ laneId: "lane-1", controllerId: "ade-window:abc" });
    driver.overrides[MAC_DESKTOP_DRIVER_OPS.health] = () => ({
      version: "1.0.0",
      permissions: { screenRecording: "granted", accessibility: "denied" },
      displayMode: "virtual",
    });
    await service.recheckPermissions({ restartDriver: false });
    expect((await service.getStatus({ laneId: "lane-1" })).lease).not.toBeNull();

    // macOS drops a synthetic event posted without Accessibility silently; the
    // service says so instead of letting the takeover look like a dead screen.
    await expect(service.click({
      laneId: "lane-1",
      x: 10,
      y: 10,
      mode: "real",
      chatSessionId: "chat-1",
      controllerId: "ade-window:abc",
    })).rejects.toMatchObject({
      code: "MAC_DESKTOP_PERMISSION_REQUIRED",
      message: expect.stringContaining("Accessibility"),
    });
    expect(driver.calls.some((call) => call.op === MAC_DESKTOP_DRIVER_OPS.input)).toBe(false);
    service.dispose();
  });

  it.each(["screenRecording", "accessibility"] as const)(
    "refuses takeover while %s is denied, without leasing the display",
    async (permission) => {
      const driver = createFakeDriver();
      const { service } = makeService({ driver });
      try {
        await service.start({ laneId: "lane-1" });
        driver.overrides[MAC_DESKTOP_DRIVER_OPS.health] = () => ({
          version: "1.0.0",
          permissions: {
            screenRecording: permission === "screenRecording" ? "denied" : "granted",
            accessibility: permission === "accessibility" ? "denied" : "granted",
          },
          displayMode: "virtual",
        });
        await service.recheckPermissions({ restartDriver: false });
        driver.calls.length = 0;

        await expect(service.takeControl({ laneId: "lane-1", controllerId: "ade-window:abc" }))
          .rejects.toMatchObject({
            code: "MAC_DESKTOP_PERMISSION_REQUIRED",
            message: expect.stringContaining(permission === "screenRecording" ? "Screen Recording" : "Accessibility"),
          });
        expect((await service.getStatus({ laneId: "lane-1" })).lease).toBeNull();
        expect(driver.calls.filter((call) => call.op === MAC_DESKTOP_DRIVER_OPS.setLease)).toEqual([]);
      } finally {
        service.dispose();
      }
    },
  );

  it("lets the controller who took over drive, and refuses a chat id that did not", async () => {
    const driver = createFakeDriver();
    const { service } = makeService({ driver });
    await service.start({ laneId: "lane-1" });
    // The human takeover holds the lease under the window's controller id.
    await service.takeControl({ laneId: "lane-1", controllerId: "ade-window:abc" });

    const result = await service.click({
      laneId: "lane-1",
      x: 10,
      y: 10,
      mode: "real",
      chatSessionId: "chat-1",
      controllerId: "ade-window:abc",
    });
    expect(result.ok).toBe(true);
    const input = driver.calls.find((call) => call.op === MAC_DESKTOP_DRIVER_OPS.input);
    // The helper keeps its own lease; it is told which holder we authorized.
    expect(input?.payload.lease).toEqual({ holderId: "ade-window:abc" });

    // The holder id is readable by anyone who can read the lane's status —
    // including an agent, which is why the RPC scope strips `controllerId` on
    // the way in rather than hiding it here.
    expect((await service.getStatus({ laneId: "lane-1" })).lease?.holderId).toBe("ade-window:abc");

    // Without the controller id the same panel looks like an agent chat, and
    // the user's own takeover refuses it.
    const inputCallsBefore = driver.calls.filter((call) => call.op === MAC_DESKTOP_DRIVER_OPS.input).length;
    await expect(service.click({
      laneId: "lane-1",
      x: 10,
      y: 10,
      mode: "real",
      chatSessionId: "chat-1",
    })).rejects.toMatchObject({ code: "MAC_DESKTOP_USER_HAS_CONTROL" });
    // Refused before the driver: no second input op was posted.
    expect(driver.calls.filter((call) => call.op === MAC_DESKTOP_DRIVER_OPS.input).length)
      .toBe(inputCallsBefore);
    service.dispose();
  });

  it("acts without looking when a takeover asks for silence", async () => {
    const driver = createFakeDriver();
    const { service, events } = makeService({ driver });
    await service.start({ laneId: "lane-1" });
    await service.takeControl({ laneId: "lane-1", controllerId: "ade-window:abc" });
    driver.calls.length = 0;
    events.length = 0;

    const result = await service.move({
      laneId: "lane-1",
      x: 12,
      y: 34,
      controllerId: "ade-window:abc",
      chatSessionId: "chat-1",
    });

    // The event reached the driver...
    const input = driver.calls.find((call) => call.op === MAC_DESKTOP_DRIVER_OPS.input);
    expect(input?.payload).toMatchObject({
      command: "move",
      mode: "real",
      lease: { holderId: "ade-window:abc" },
      payload: expect.objectContaining({ restoreCursor: true }),
    });
    // ...and nothing looked at the screen afterwards. No capture, no AX walk.
    expect(driver.calls.some((call) => call.op === MAC_DESKTOP_DRIVER_OPS.observe)).toBe(false);
    // And nothing narrated the user's own pointer back into the chat.
    expect(events.some((event) => event.type === "observation")).toBe(false);
    expect(result).toMatchObject({ ok: true, silent: true, observation: null, trace: null });
    service.dispose();
  });

  it("holds a takeover's button only under its lease, on the lane's last pixel at the edge", async () => {
    const driver = createFakeDriver();
    const { service } = makeService({ driver });
    const status = await service.start({ laneId: "lane-1" });
    const display = status.display!;
    const inputs = () => driver.calls.filter((call) => call.op === MAC_DESKTOP_DRIVER_OPS.input);

    await expect(service.pointerButton!({
      laneId: "lane-1", state: "down", x: display.origin!.x + 10, y: display.origin!.y + 10, controllerId: "ade-window:abc",
    })).rejects.toThrow();
    expect(inputs()).toHaveLength(0);

    await service.takeControl({ laneId: "lane-1", controllerId: "ade-window:abc" });
    await service.pointerButton!({
      laneId: "lane-1",
      state: "down",
      x: display.origin!.x + display.width,
      y: display.origin!.y + display.height,
      modifiers: ["cmd"],
      controllerId: "ade-window:abc",
    });
    await service.pointerButton!({ laneId: "lane-1", state: "up", x: display.origin!.x + 5, y: display.origin!.y + 5, controllerId: "ade-window:abc" });
    expect(inputs().map((call) => call.payload)).toEqual([
      expect.objectContaining({
        command: "mouseDown",
        mode: "real",
        lease: { holderId: "ade-window:abc" },
        payload: expect.objectContaining({
          at: { x: display.origin!.x + display.width - 1, y: display.origin!.y + display.height - 1 },
          button: "left",
          modifiers: ["cmd"],
        }),
      }),
      expect.objectContaining({ command: "mouseUp", payload: expect.objectContaining({ at: { x: display.origin!.x + 5, y: display.origin!.y + 5 } }) }),
    ]);
    service.dispose();
  });

  it("ignores `silent` from a caller that is not a human takeover", async () => {
    const driver = createFakeDriver();
    const { service, events } = makeService({ driver });
    await service.start({ laneId: "lane-1" });
    // An agent chat with its own lease, asking to skip the observation.
    await service.takeControl({ laneId: "lane-1", controllerId: "ade-window:abc" });
    await service.returnControl({ laneId: "lane-1", controllerId: "ade-window:abc" });
    driver.calls.length = 0;
    events.length = 0;

    // No controller id: `silent` is not a thing this caller may ask for, and
    // the observation happens exactly as it always did.
    const result = await service.click({
      laneId: "lane-1",
      text: "OK",
      silent: true,
      chatSessionId: "chat-1",
    });
    expect(driver.calls.some((call) => call.op === MAC_DESKTOP_DRIVER_OPS.observe)).toBe(true);
    expect(events.some((event) => event.type === "observation")).toBe(true);
    expect(result.observation).not.toBeNull();
    service.dispose();
  });

  it.each([
    { isCloudMac: true, usePrimaryDisplay: true },
    { isCloudMac: false, usePrimaryDisplay: undefined },
  ])("asks the driver for the primary display only on a DAEX Cloud Mac (cloud: $isCloudMac)", async ({ isCloudMac, usePrimaryDisplay }) => {
    const driver = createFakeDriver();
    driver.overrides[MAC_DESKTOP_DRIVER_OPS.createDisplay] = (payload) => ({
      displayId: 1,
      name: payload.name,
      mode: payload.usePrimaryDisplay === true ? "primary-display" : "virtual",
      width: payload.usePrimaryDisplay === true ? 1440 : payload.width,
      height: payload.usePrimaryDisplay === true ? 900 : payload.height,
      scale: 2,
      origin: { x: 0, y: 0 },
      createdAt: new Date(0).toISOString(),
    });
    const { service } = makeService({ driver, isCloudMac });
    const status = await service.start({ laneId: "lane-1" });
    const create = driver.calls.find((call) => call.op === MAC_DESKTOP_DRIVER_OPS.createDisplay);
    expect(create?.payload.usePrimaryDisplay).toBe(usePrimaryDisplay);
    // The lane's own screen either way: the Cloud Mac's VM is the lane's.
    expect(status.display?.mode).toBe("virtual");
    expect(status.display?.width).toBe(isCloudMac ? 1440 : 2560);
    service.dispose();
  });

  it("allows real input and hover without a user card on a DAEX Cloud Mac, while still honouring human takeover", async () => {
    const driver = createFakeDriver();
    const requestChatInput = vi.fn();
    const { service } = makeService({ driver, isCloudMac: true, requestChatInput });
    await service.start({ laneId: "lane-1" });

    const status = await service.getStatus({ laneId: "lane-1" });
    expect(status.cloudMac).toBe(true);
    expect(status.seat?.realInputNeedsLease).toBe(false);

    // Real pointer move (hover) auto-grants and pushes the lease to the driver with no card.
    const moved = await service.move({
      laneId: "lane-1",
      x: 200,
      y: 120,
      silent: false,
      chatSessionId: "chat-cloud-1",
    });
    expect(moved.ok).toBe(true);
    expect(moved.observation).not.toBeNull();
    expect(requestChatInput).not.toHaveBeenCalled();
    expect(driver.calls.some((call) => call.op === MAC_DESKTOP_DRIVER_OPS.setLease)).toBe(true);
    expect(driver.calls.find((call) => call.op === MAC_DESKTOP_DRIVER_OPS.input)?.payload).toMatchObject({
      command: "move",
      mode: "real",
      lease: { holderId: "chat-cloud-1" },
    });

    // Explicit requestInputLease also succeeds immediately as not_required with no card.
    const lease = await service.requestInputLease({
      laneId: "lane-1",
      chatSessionId: "chat-cloud-1",
      reason: "hover",
    });
    expect(lease).toMatchObject({ granted: true, notRequired: true, outcome: "not_required" });
    expect(requestChatInput).not.toHaveBeenCalled();

    // A remote viewer taking control still blocks agent real input.
    await service.takeControl({ laneId: "lane-1", controllerId: "web:viewer-1" });
    await expect(service.move({
      laneId: "lane-1",
      x: 210,
      y: 130,
      silent: false,
      chatSessionId: "chat-cloud-1",
    })).rejects.toMatchObject({ code: "MAC_DESKTOP_USER_HAS_CONTROL" });
    service.dispose();
  });

  it("delivers a Mac point click, scroll and drag as background input, with no lease and no card", async () => {
    const driver = createFakeDriver({
      // The driver answers with the path it took; a handle click it had to
      // deliver at the element's centre says so.
      [MAC_DESKTOP_DRIVER_OPS.input]: (payload) => (
        payload.mode === "accessibility" && payload.command === "click"
          ? { resolvedIndex: null, deliveredMode: "background" }
          : { resolvedIndex: null }
      ),
    });
    const { service } = makeService({ driver });
    await service.start({ laneId: "lane-1" });
    const modeOf = () => {
      const input = driver.calls.filter((call) => call.op === MAC_DESKTOP_DRIVER_OPS.input).at(-1);
      return { mode: input?.payload.mode, lease: input?.payload.lease };
    };

    await expect(service.click({ laneId: "lane-1", x: 10, y: 10, button: "right", chatSessionId: "chat-1" }))
      .resolves.toMatchObject({ ok: true, mode: "background" });
    expect(modeOf()).toEqual({ mode: "background", lease: undefined });
    await service.scroll({ laneId: "lane-1", x: 10, y: 10, direction: "down", chatSessionId: "chat-1" });
    expect(modeOf().mode).toBe("background");
    await service.drag({ laneId: "lane-1", from: { x: 10, y: 10 }, to: { x: 60, y: 10 }, chatSessionId: "chat-1" });
    expect(modeOf().mode).toBe("background");
    // `background` means nothing to a key: it is the accessibility path.
    await service.press({ laneId: "lane-1", key: "return", mode: "background", chatSessionId: "chat-1" });
    expect(modeOf().mode).toBe("accessibility");
    // The reported mode is the path the driver actually took.
    await expect(service.click({ laneId: "lane-1", text: "Canvas", chatSessionId: "chat-1" }))
      .resolves.toMatchObject({ mode: "background" });

    // `--real` still means the user's pointer, and still needs the lease.
    await expect(service.drag({ laneId: "lane-1", from: { x: 10, y: 10 }, to: { x: 60, y: 10 }, mode: "real", chatSessionId: "chat-1" }))
      .rejects.toMatchObject({ code: "MAC_DESKTOP_INPUT_LEASE_REQUIRED" });
    service.dispose();
  });

  it("refuses an agent's background and accessibility input while a person has control", async () => {
    const driver = createFakeDriver();
    const { service } = makeService({ driver });
    await service.start({ laneId: "lane-1" });
    await service.takeControl({ laneId: "lane-1", controllerId: "ade-window:abc" });
    const inputs = () => driver.calls.filter((call) => call.op === MAC_DESKTOP_DRIVER_OPS.input).length;

    await expect(service.click({ laneId: "lane-1", x: 10, y: 10, chatSessionId: "chat-1" }))
      .rejects.toMatchObject({ code: "MAC_DESKTOP_USER_HAS_CONTROL" });
    await expect(service.click({ laneId: "lane-1", text: "OK", chatSessionId: "chat-1" }))
      .rejects.toMatchObject({ code: "MAC_DESKTOP_USER_HAS_CONTROL" });
    // A controller id that does not hold the lease is nobody in particular.
    await expect(service.click({ laneId: "lane-1", x: 10, y: 10, controllerId: "ade-window:other" }))
      .rejects.toMatchObject({ code: "MAC_DESKTOP_USER_HAS_CONTROL" });
    expect(inputs()).toBe(0);
    // The person holding control still drives.
    await expect(service.click({ laneId: "lane-1", text: "OK", controllerId: "ade-window:abc" }))
      .resolves.toMatchObject({ ok: true });
    expect(inputs()).toBe(1);
    service.dispose();
  });
});

/**
 * A broker that remembers what it was asked to file and answers with one
 * record per input, the way `computerUseArtifactBrokerService.ingest` does.
 */
function createFakeBroker() {
  const requests: ComputerUseArtifactIngestionRequest[] = [];
  const ingest = (request: ComputerUseArtifactIngestionRequest): ComputerUseArtifactIngestionResult => {
    requests.push(request);
    return {
      artifacts: request.inputs.map((input, index) => ({
        id: `artifact-${requests.length}-${index}`,
        kind: input.kind,
        title: input.title ?? "",
      })) as unknown as ComputerUseArtifactIngestionResult["artifacts"],
      links: [],
    };
  };
  return { requests, ingest };
}

/** A real file for the driver to "finish", so the size can be read back. */
function writeCapture(name: string, bytes: number): string {
  const filePath = path.join(fs.mkdtempSync(path.join(os.tmpdir(), "mac-desktop-capture-")), name);
  fs.writeFileSync(filePath, Buffer.alloc(bytes));
  return filePath;
}

describe("macDesktopService streaming", () => {
  it("startStream is the only call that hands out the token", async () => {
    const driver = createFakeDriver({
      [MAC_DESKTOP_DRIVER_OPS.startStream]: () => ({ port: 65_000, codec: "avc1.640032", width: 2560, height: 1440 }),
    });
    const { service } = makeService({ driver });
    await service.start({ laneId: "lane-1" });
    const started = await service.startStream({ laneId: "lane-1" });
    expect(started.transport?.token).toBeTruthy();
    expect(started.transport?.url).toContain("token=");

    const read = await service.getStreamStatus({ laneId: "lane-1" });
    expect(read.running).toBe(true);
    expect(read.transport?.token).toBeNull();
    expect(read.transport?.url).toBeNull();

    // The redacted half of `getStatus` carries no transport at all.
    const status = await service.getStatus({ laneId: "lane-1" });
    expect(status.stream).toMatchObject({ running: true });
    expect(status.stream).not.toHaveProperty("transport");
    service.dispose();
  });

  it("a second startStream on a running lane keeps the same token", async () => {
    const driver = createFakeDriver({
      [MAC_DESKTOP_DRIVER_OPS.startStream]: () => ({ port: 65_000, codec: "avc1.640032", width: 2560, height: 1440 }),
    });
    const { service } = makeService({ driver });
    await service.start({ laneId: "lane-1" });
    const first = await service.startStream({ laneId: "lane-1" });
    // A reconnecting viewer asks again. Minting a second token would evict
    // every client holding the first one.
    const second = await service.startStream({ laneId: "lane-1" });
    expect(second.transport?.token).toBe(first.transport?.token);
    expect(second.transport?.url).toBe(first.transport?.url);
    expect(driver.calls.filter((call) => call.op === MAC_DESKTOP_DRIVER_OPS.startStream)).toHaveLength(1);

    // Only a stopped stream mints one.
    await service.stopStream({ laneId: "lane-1" });
    const third = await service.startStream({ laneId: "lane-1" });
    expect(third.transport?.token).not.toBe(first.transport?.token);
    service.dispose();
  });

  it("regression: two starts in flight for one lane share one encoder and one token", async () => {
    // Coming back to a chat mounted two viewers of the lane a beat apart, and
    // both asked while the first start was still waiting on the driver. Each
    // saw no running stream and started one, so the driver built two encoders
    // on two ports and the viewer holding the first address read a dead one.
    const releases: Array<() => void> = [];
    const driver = createFakeDriver({
      [MAC_DESKTOP_DRIVER_OPS.startStream]: async () => {
        await new Promise<void>((resolve) => {
          releases.push(resolve);
        });
        return { port: 65_000, codec: "avc1.640032", width: 2560, height: 1440 };
      },
    });
    const { service, events } = makeService({ driver });
    await service.start({ laneId: "lane-1" });
    const first = service.startStream({ laneId: "lane-1", chatSessionId: "chat-a" });
    const second = service.startStream({ laneId: "lane-1", chatSessionId: "chat-b" });
    await vi.waitFor(() => expect(releases.length).toBeGreaterThan(0));
    // Let both callers reach the driver if they are going to.
    await new Promise((resolve) => setTimeout(resolve, 20));
    for (const release of releases) release();
    const [a, b] = await Promise.all([first, second]);
    expect(driver.calls.filter((call) => call.op === MAC_DESKTOP_DRIVER_OPS.startStream)).toHaveLength(1);
    expect(b.transport?.token).toBe(a.transport?.token);
    expect(events.filter((event) => event.type === "stream-started")).toHaveLength(1);
    // The second chat still joined the viewer list.
    expect((await service.getStreamStatus({ laneId: "lane-1" })).viewerChatSessionIds.sort())
      .toEqual(["chat-a", "chat-b"]);
    service.dispose();
  });

  it("regression: Reconnect on a stream that delivers nothing starts a new one", async () => {
    // Reconnect asked `startStream` again and was handed the same dead run
    // every time, so it never recovered. A `fresh` ask on a stream that has
    // carried no bytes for a while stops it and opens a new one.
    let clock = 1_000_000;
    let port = 65_000;
    const driver = createFakeDriver({
      [MAC_DESKTOP_DRIVER_OPS.startStream]: () => ({ port: port++, codec: "avc1.640032", width: 2560, height: 1440 }),
    });
    const { service } = makeService({ driver, now: () => clock });
    await service.start({ laneId: "lane-1" });
    const first = await service.startStream({ laneId: "lane-1", chatSessionId: "chat-a" });
    const starts = () => driver.calls.filter((call) => call.op === MAC_DESKTOP_DRIVER_OPS.startStream).length;

    // Just started: a fresh ask is still a read, not a restart.
    clock += 500;
    const early = await service.startStream({ laneId: "lane-1", chatSessionId: "chat-a", fresh: true });
    expect(early.transport?.token).toBe(first.transport?.token);
    expect(starts()).toBe(1);

    // Nothing arrived for longer than a still desktop's keep-alive allows.
    clock += MAC_DESKTOP_STREAM_STALE_MS;
    const restarted = await service.startStream({ laneId: "lane-1", chatSessionId: "chat-a", fresh: true });
    expect(starts()).toBe(2);
    expect(driver.calls.some((call) => call.op === MAC_DESKTOP_DRIVER_OPS.stopStream)).toBe(true);
    expect(restarted.transport?.token).toBeTruthy();
    expect(restarted.transport?.token).not.toBe(first.transport?.token);
    service.dispose();
  });

  it("keeps a shared stream alive when one of its two chats ends", async () => {
    // The idempotent arm used to hand back the live stream without recording
    // who asked, so the first chat to end took down a stream the second chat
    // was still watching.
    const driver = createFakeDriver({
      [MAC_DESKTOP_DRIVER_OPS.startStream]: () => ({ port: 65_000, codec: "avc1.640032", width: 2560, height: 1440 }),
    });
    const { service } = makeService({ driver });
    await service.start({ laneId: "lane-1" });
    await service.startStream({ laneId: "lane-1", chatSessionId: "chat-a" });
    await service.startStream({ laneId: "lane-1", chatSessionId: "chat-b" });
    // The redacted viewer list names both askers as ids, so the floating
    // preview can tell which chat may show the lane's screen.
    expect((await service.getStreamStatus({ laneId: "lane-1" })).viewerChatSessionIds.sort())
      .toEqual(["chat-a", "chat-b"]);

    await service.releaseIfOwnedBy("chat-a");
    const shared = await service.getStreamStatus({ laneId: "lane-1" });
    expect(shared.running).toBe(true);
    expect(shared.viewerChatSessionIds).toEqual(["chat-b"]);

    // The last asker leaving is what stops it.
    await service.releaseIfOwnedBy("chat-b");
    const stopped = await service.getStreamStatus({ laneId: "lane-1" });
    expect(stopped.running).toBe(false);
    expect(stopped.viewerChatSessionIds).toEqual([]);
    service.dispose();
  });

  it("shares the stream with a sync subscription without calling it a chat", async () => {
    // The web/phone live view asks through the same start path but is a
    // subscription, not a chat: it must keep the encoder up for a chat that is
    // watching while staying out of `viewerChatSessionIds`, which the floating
    // preview reads as "the chat you are looking at is watching this lane".
    const driver = createFakeDriver({
      [MAC_DESKTOP_DRIVER_OPS.startStream]: () => ({ port: 65_000, codec: "avc1.640032", width: 2560, height: 1440 }),
    });
    const { service } = makeService({ driver });
    await service.start({ laneId: "lane-1" });
    await service.startStream({ laneId: "lane-1", chatSessionId: "chat-a" });

    const started = await service.startStreamForSubscription({ laneId: "lane-1", subscriptionId: "sub-1" });
    expect(started.running).toBe(true);
    expect((await service.getStreamStatus({ laneId: "lane-1" })).viewerChatSessionIds).toEqual(["chat-a"]);

    // Either kind of last owner leaving is what stops it.
    await service.releaseIfOwnedBy("chat-a");
    expect((await service.getStreamStatus({ laneId: "lane-1" })).running).toBe(true);
    await service.releaseStreamSubscription("sub-1");
    expect((await service.getStreamStatus({ laneId: "lane-1" })).running).toBe(false);
    service.dispose();
  });

  it("regression: the desktop's last viewer leaving does not cut off a phone reading the same capture", async () => {
    // The desktop's stop used to clear every chat and every sync subscription,
    // so closing the pane ended the stream the phone was watching.
    const driver = createFakeDriver({
      [MAC_DESKTOP_DRIVER_OPS.startStream]: () => ({ port: 65_000, codec: "avc1.640032", width: 2560, height: 1440 }),
    });
    const { service } = makeService({ driver });
    const streamStops = () => driver.calls.filter((call) => call.op === MAC_DESKTOP_DRIVER_OPS.stopStream).length;
    await service.start({ laneId: "lane-1" });
    await service.startStream({ laneId: "lane-1", chatSessionId: "chat-a" });
    await service.startStreamForSubscription({ laneId: "lane-1", subscriptionId: "sub-1" });

    const kept = await service.stopStream({ laneId: "lane-1", chatSessionId: "chat-a", localViewer: true });
    expect(kept.running).toBe(true);
    expect(kept.viewerChatSessionIds).toEqual([]);
    expect(streamStops()).toBe(0);

    // The phone leaving is what stops it now.
    await service.releaseStreamSubscription("sub-1");
    expect((await service.getStreamStatus({ laneId: "lane-1" })).running).toBe(false);
    expect(streamStops()).toBe(1);

    // With nobody else watching, the viewer's stop stops.
    await service.startStream({ laneId: "lane-1", chatSessionId: "chat-a" });
    await service.stopStream({ laneId: "lane-1", chatSessionId: "chat-a", localViewer: true });
    expect((await service.getStreamStatus({ laneId: "lane-1" })).running).toBe(false);
    expect(streamStops()).toBe(2);
    service.dispose();
  });

  it("a viewer's stop drops only its own chat and republishes the viewer list", async () => {
    // The floating card authorizes a chat by this list, so a chat whose viewer
    // left must come off it while the other chat keeps watching.
    const driver = createFakeDriver({
      [MAC_DESKTOP_DRIVER_OPS.startStream]: () => ({ port: 65_000, codec: "avc1.640032", width: 2560, height: 1440 }),
    });
    const { service, events } = makeService({ driver });
    await service.start({ laneId: "lane-1" });
    await service.startStream({ laneId: "lane-1", chatSessionId: "chat-a" });
    await service.startStream({ laneId: "lane-1", chatSessionId: "chat-b" });
    const published = () => events
      .filter((event): event is Extract<MacDesktopEventPayload, { type: "stream-status" }> => event.type === "stream-status")
      .map((event) => [...event.status.viewerChatSessionIds].sort());
    // A chat joining a running capture is news for the list too.
    expect(published().at(-1)).toEqual(["chat-a", "chat-b"]);

    await service.stopStream({ laneId: "lane-1", chatSessionId: "chat-a", localViewer: true });
    const status = await service.getStreamStatus({ laneId: "lane-1" });
    expect(status.running).toBe(true);
    expect(status.viewerChatSessionIds).toEqual(["chat-b"]);
    expect(published().at(-1)).toEqual(["chat-b"]);

    // An explicit stop, an agent's `stream-stop`, still ends it for everyone.
    await service.startStreamForSubscription({ laneId: "lane-1", subscriptionId: "sub-1" });
    await service.stopStream({ laneId: "lane-1" });
    expect((await service.getStreamStatus({ laneId: "lane-1" })).running).toBe(false);
    service.dispose();
  });
});

describe("macDesktopService teardown", () => {
  it("destroyForLane destroys the lane's display and says so", async () => {
    const driver = createFakeDriver();
    const { service, events } = makeService({ driver });
    await service.start({ laneId: "lane-1" });
    await expect(service.destroyForLane("lane-1")).resolves.toEqual({ destroyed: true });
    expect(events.some((event) => event.type === "display-destroyed" && event.reason === "lane_removed")).toBe(true);
    await expect(service.destroyForLane("lane-1")).resolves.toEqual({ destroyed: false });
    service.dispose();
  });

  it("a lost driver destroys every lane's display and says why", async () => {
    const driver = createFakeDriver();
    const events: MacDesktopEventPayload[] = [];
    const driverLost: Array<(reason: string) => void> = [];
    const service = createMacDesktopService({
      projectRoot: fs.mkdtempSync(path.join(os.tmpdir(), "mac-desktop-test-")),
      logger,
      platform: "darwin",
      onEvent: (event) => events.push(event),
      createDriverClient: (args) => {
        driverLost.push(args.onDriverLost);
        return driver as unknown as MacDesktopDriverClient;
      },
    });
    await service.start({ laneId: "lane-1" });
    await service.start({ laneId: "lane-2" });
    driverLost[0]?.("signal SIGKILL");
    const destroyed = events.filter((event) => event.type === "display-destroyed");
    expect(destroyed).toHaveLength(2);
    expect(destroyed.every((event) => event.type === "display-destroyed" && event.reason === "driver_lost")).toBe(true);

    // A retirement while a lane has a screen is a lost driver like any other.
    await service.start({ laneId: "lane-3" });
    driverLost[0]!("retired");
    expect(events.filter((event) => event.type === "display-destroyed").at(-1)).toMatchObject({ laneId: "lane-3", reason: "driver_lost" });
    service.dispose();
  });

  it("publishes exactly one display-destroyed when the driver echoes our own destroy", async () => {
    const driver = createFakeDriver();
    const { service, events } = makeService({ driver });
    await service.start({ laneId: "lane-1" });
    // The helper emits `display-destroyed` for the destroy ADE asked for. Both
    // copies reaching clients meant a second, vaguer reason overwrote the real
    // one, so the echo is dropped while our own destroy is in flight.
    driver.overrides[MAC_DESKTOP_DRIVER_OPS.destroyDisplay] = () => {
      for (const listener of driver.listeners) {
        listener({ event: "display-destroyed", laneId: "lane-1" });
      }
      return { destroyed: true, releasedWindows: 0 };
    };
    await service.stop({ laneId: "lane-1" });
    const destroyed = events.filter((event) => event.type === "display-destroyed");
    expect(destroyed).toHaveLength(1);
    expect(destroyed[0]).toMatchObject({ laneId: "lane-1", reason: "stopped" });
    service.dispose();
  });

  it("stop names the apps the lane opened that quit, and the ones that stayed to save", async () => {
    const driver = createFakeDriver();
    const { service, events } = makeService({ driver });
    await service.start({ laneId: "lane-1" });
    const message = "TextEdit did not quit, even when forced. It moved to your screen.";
    driver.overrides[MAC_DESKTOP_DRIVER_OPS.destroyDisplay] = () => ({
      destroyed: true,
      releasedWindows: 1,
      quitApps: ["Safari", 7],
      appsLeftOpen: [{ pid: 88, appName: "TextEdit", message }, { pid: 3 }],
    });
    const result = await service.stop({ laneId: "lane-1" });
    // Malformed rows are dropped rather than shown as blank names.
    expect(result).toEqual({
      stopped: true,
      releasedWindows: 1,
      quitApps: ["Safari"],
      appsLeftOpen: [{ pid: 88, appName: "TextEdit", message }],
    });
    // Every surface hears it, not only the caller of `stop`: idle release has no caller.
    expect(events.filter((event) => event.type === "display-destroyed")).toEqual([
      { type: "display-destroyed", laneId: "lane-1", reason: "stopped", appsLeftOpen: [{ pid: 88, appName: "TextEdit", message }] },
    ]);
    service.dispose();
  });

  it("stop against an older driver answers with empty app lists", async () => {
    const { service } = makeService();
    await service.start({ laneId: "lane-1" });
    await expect(service.stop({ laneId: "lane-1" })).resolves.toEqual({
      stopped: true,
      releasedWindows: 0,
      quitApps: [],
      appsLeftOpen: [],
    });
    service.dispose();
  });

  it("forwards a window the driver could not park", async () => {
    const driver = createFakeDriver();
    const { service, events } = makeService({ driver });
    await service.start({ laneId: "lane-1" });
    for (const listener of driver.listeners) {
      listener({ event: "window-not-parked", laneId: "lane-1", windowId: 42, reason: "window_not_ready" });
    }
    // The window is on the user's own screen until something moves it; only the
    // surface watching the lane can say so.
    expect(events).toContainEqual({
      type: "window-not-parked",
      laneId: "lane-1",
      windowId: 42,
      reason: "window_not_ready",
    });
    service.dispose();
  });

  it("subscribers see the same events the runtime stream does", async () => {
    const { service } = makeService();
    const seen: MacDesktopEventPayload[] = [];
    const unsubscribe = service.subscribe((event) => seen.push(event));
    await service.start({ laneId: "lane-1" });
    expect(seen.some((event) => event.type === "display-created")).toBe(true);
    unsubscribe();
    await service.stop({ laneId: "lane-1" });
    expect(seen.some((event) => event.type === "display-destroyed")).toBe(false);
    service.dispose();
  });
});

describe("macDesktopService stale display state", () => {
  const window = (laneId: string) => ({
    id: 501,
    pid: 77,
    appName: "TextEdit",
    bundleId: "com.apple.TextEdit",
    title: "Untitled",
    frame: { x: 8000, y: 0, width: 800, height: 600 },
    laneId,
    origin: "ade_launched",
    onDisplayId: 7,
    minimized: false,
    singleInstance: false,
  });

  const healthWith = (displays: string[]) => () => ({
    version: "1.0.0",
    permissions: { screenRecording: "granted", accessibility: "granted" },
    displayMode: "virtual",
    displays,
  });

  it("a lost driver releases the lane's windows, lease and recording before the display, so every surface goes Off", async () => {
    const driver = createFakeDriver();
    const events: MacDesktopEventPayload[] = [];
    const driverLost: Array<(reason: string) => void> = [];
    const service = createMacDesktopService({
      projectRoot: fs.mkdtempSync(path.join(os.tmpdir(), "mac-desktop-test-")),
      logger,
      platform: "darwin",
      onEvent: (event) => events.push(event),
      createDriverClient: (args) => {
        driverLost.push(args.onDriverLost);
        return driver as unknown as MacDesktopDriverClient;
      },
    });
    await service.start({ laneId: "lane-1" });
    driver.overrides[MAC_DESKTOP_DRIVER_OPS.listWindows] = () => ({ windows: [window("lane-1")] });
    for (const listener of driver.listeners) {
      listener({ event: "windows-changed", laneId: "lane-1", windows: [window("lane-1")] });
    }
    await service.takeControl({ laneId: "lane-1", controllerId: "ade-window:1" });
    await service.startRecording({ laneId: "lane-1" });
    expect((await service.getStatus({ laneId: "lane-1" })).lanes[0]?.windowCount).toBe(1);
    events.length = 0;

    driverLost[0]?.("signal SIGKILL");

    // The tool tile read "Mac Desktop active · 1 window" from these, not from
    // `display-destroyed`, and kept reading it after the screen was gone.
    expect(events.map((event) => event.type)).toEqual([
      "recording-changed",
      "lease-changed",
      "windows-changed",
      "display-destroyed",
    ]);
    expect(events[0]).toMatchObject({ status: { laneId: "lane-1", running: false } });
    expect(events[1]).toEqual({ type: "lease-changed", laneId: "lane-1", lease: null });
    expect(events[2]).toEqual({ type: "windows-changed", laneId: "lane-1", windows: [] });
    expect(events[3]).toEqual({ type: "display-destroyed", laneId: "lane-1", reason: "driver_lost" });
    const status = await service.getStatus({ laneId: "lane-1" });
    expect(status.display).toBeNull();
    expect(status.lanes).toEqual([]);
    expect(status.lease).toBeNull();
    service.dispose();
  });

  it("drops a display the driver no longer reports, on the next status read", async () => {
    const driver = createFakeDriver({ [MAC_DESKTOP_DRIVER_OPS.health]: healthWith([]) });
    const { service, events } = makeService({ driver });
    driver.overrides[MAC_DESKTOP_DRIVER_OPS.health] = healthWith(["lane-1", "lane-2"]);
    await service.start({ laneId: "lane-1" });
    await service.start({ laneId: "lane-2" });
    expect((await service.getStatus({ laneId: "lane-1" })).display?.laneId).toBe("lane-1");

    // The helper was replaced behind the service's back, and only lane-2's
    // display came back with it.
    driver.overrides[MAC_DESKTOP_DRIVER_OPS.health] = healthWith(["lane-2"]);
    const status = await service.getStatus({ laneId: "lane-1" });

    expect(status.display).toBeNull();
    expect(status.lanes.map((lane) => lane.laneId)).toEqual(["lane-2"]);
    expect(events.filter((event) => event.type === "display-destroyed")).toEqual([
      { type: "display-destroyed", laneId: "lane-1", reason: "driver_lost" },
    ]);
    service.dispose();
  });

  it("never reconciles against an older driver that sends no display list", async () => {
    const driver = createFakeDriver();
    const { service, events } = makeService({ driver });
    await service.start({ laneId: "lane-1" });
    await service.getStatus({ laneId: "lane-1" });
    expect((await service.getStatus({ laneId: "lane-1" })).display?.laneId).toBe("lane-1");
    expect(events.some((event) => event.type === "display-destroyed")).toBe(false);
    service.dispose();
  });

  it("start after the display was lost creates a new one instead of answering with the old", async () => {
    const driver = createFakeDriver({ [MAC_DESKTOP_DRIVER_OPS.health]: healthWith(["lane-1"]) });
    const { service } = makeService({ driver });
    await service.start({ laneId: "lane-1" });
    driver.overrides[MAC_DESKTOP_DRIVER_OPS.health] = healthWith([]);

    const status = await service.start({ laneId: "lane-1" });

    expect(driver.calls.filter((call) => call.op === MAC_DESKTOP_DRIVER_OPS.createDisplay)).toHaveLength(2);
    expect(status.display?.laneId).toBe("lane-1");
    service.dispose();
  });

  it("publishes a display the window server ended as lost, and forgets its windows", async () => {
    const driver = createFakeDriver();
    const { service, events } = makeService({ driver });
    await service.start({ laneId: "lane-1" });
    for (const listener of driver.listeners) {
      listener({ event: "windows-changed", laneId: "lane-1", windows: [window("lane-1")] });
    }
    events.length = 0;
    for (const listener of driver.listeners) {
      listener({ event: "display-destroyed", laneId: "lane-1", reason: "terminated" });
    }
    expect(events).toEqual([
      { type: "windows-changed", laneId: "lane-1", windows: [] },
      { type: "display-destroyed", laneId: "lane-1", reason: "driver_lost" },
    ]);
    expect(service.hasDisplaySync("lane-1")).toBe(false);
    service.dispose();
  });

  it("answers a status read when the driver never answers the window list", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    try {
      const driver = createFakeDriver();
      const { service } = makeService({ driver });
      await service.start({ laneId: "lane-1" });
      driver.overrides[MAC_DESKTOP_DRIVER_OPS.listWindows] = () => new Promise(() => {});
      let settled = false;
      const read = service.getStatus({ laneId: "lane-1" }).then((status) => {
        settled = true;
        return status;
      });
      await vi.advanceTimersByTimeAsync(3_900);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(200);
      const status = await read;
      // "Checking Mac Desktop…" waits on exactly this read.
      expect(status.display?.laneId).toBe("lane-1");
      expect(status.windows).toEqual([]);
      service.dispose();
    } finally {
      vi.useRealTimers();
    }
  });
});
