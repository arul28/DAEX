import { spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

import { MAC_DESKTOP_DRIVER_UNAVAILABLE_CODE, type MacDesktopObservation, type MacDesktopWindow } from "../../../shared/types/macDesktop";
import { withPurchaseGuard } from "../../../shared/purchaseGuard";
import { createMacDesktopHandoff, type MacDesktopHandoffDeps } from "./macDesktopHandoff";
import { createMacDesktopInput } from "./macDesktopInput";
import { createMacDesktopLeaseRegistry } from "./macDesktopLease";
import { createMacDesktopObservations } from "./macDesktopObservations";
import { createMacDesktopOwnershipRegistry } from "./macDesktopOwnership";

const logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
};

const handoffNow = 1_800_000_000_000;
const handoffMaxAgeMs = 15 * 60_000;
let tempDir: string | null = null;
let liveChild: ChildProcess | null = null;

afterEach(async () => {
  vi.useRealTimers();
  if (liveChild && liveChild.exitCode === null && liveChild.signalCode === null) {
    const exited = once(liveChild, "exit");
    liveChild.kill("SIGTERM");
    await exited;
  }
  liveChild = null;
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  tempDir = null;
});

function handoffPath(): string {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "mac-desktop-handoff-test-"));
  return path.join(tempDir, "handoff.json");
}

function app(pid: number, laneId = "lane-a", handedOffAt = handoffNow) {
  return {
    laneId,
    pid,
    handedOffAt,
    appName: `pid ${pid}`,
    bundleId: null,
    launchedAt: null,
    launched: false,
    windows: [],
  };
}

function lane(laneId = "lane-a") {
  return { laneId, width: 1280, height: 720 };
}

function writeHandoff(file: string, apps: ReturnType<typeof app>[], lanes = [lane()]): void {
  fs.writeFileSync(file, JSON.stringify({ apps, lanes }), "utf8");
}

function makeHandoff(
  file: string,
  now: () => number,
  overrides: Partial<MacDesktopHandoffDeps> = {},
) {
  const deps: MacDesktopHandoffDeps = {
    logger,
    now,
    handoffPath: file,
    isDisposed: () => false,
    hasDisplay: vi.fn(() => true),
    startLane: vi.fn(async () => undefined),
    adopt: vi.fn(async () => true),
    ...overrides,
  };
  return { handoff: createMacDesktopHandoff(deps), deps };
}

type Adopt = MacDesktopHandoffDeps["adopt"];

/** A second live process, for a handoff that names two running apps. */
async function startLivePid(): Promise<number> {
  const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
  await once(child, "spawn");
  liveChild = child;
  expect(child.pid, "setup precondition: the child has a pid").toBeTypeOf("number");
  return child.pid as number;
}

function assertDeadPid(pid: number): void {
  let error: NodeJS.ErrnoException | null = null;
  try {
    process.kill(pid, 0);
  } catch (caught) {
    error = caught as NodeJS.ErrnoException;
  }
  expect(error?.code).toBe("ESRCH");
}

describe("createMacDesktopHandoff", () => {
  it("lets only one scheduled instance claim and restore a shared file", async () => {
    const file = handoffPath();
    const childPid = await startLivePid();
    const now = () => handoffNow;
    const adopt = vi.fn<Parameters<Adopt>, ReturnType<Adopt>>(async () => true);
    writeHandoff(file, [app(process.pid), app(childPid)]);
    const first = makeHandoff(file, now, { adopt });
    const second = makeHandoff(file, now, { adopt });
    vi.useFakeTimers();

    first.handoff.schedule(1_000);
    second.handoff.schedule(1_000);
    await vi.advanceTimersByTimeAsync(1_000);

    expect(adopt).toHaveBeenCalledTimes(2);
    expect(adopt.mock.calls.map(([restored]) => restored.pid).sort((a, b) => a - b))
      .toEqual([process.pid, childPid].sort((a, b) => a - b));
    expect(fs.existsSync(file)).toBe(false);
    first.handoff.dispose();
    second.handoff.dispose();
  });

  it("merges a transient requeue with another writer and preserves per-app expiry", async () => {
    const file = handoffPath();
    const childPid = await startLivePid();
    const deadPid = 2_147_483_647;
    assertDeadPid(deadPid);
    let nowMs = handoffNow;
    const originalHandedOffAt = handoffNow - 5_000;
    let firstAttempt = true;
    const adopt = vi.fn<Parameters<Adopt>, ReturnType<Adopt>>(async () => {
      if (firstAttempt) {
        firstAttempt = false;
        writeHandoff(file, [
          app(childPid, "lane-b", nowMs),
          app(deadPid, "lane-expired", nowMs - handoffMaxAgeMs - 1),
        ], [lane("lane-b"), lane("lane-expired")]);
        throw Object.assign(new Error("driver disappeared"), { code: MAC_DESKTOP_DRIVER_UNAVAILABLE_CODE });
      }
      return true;
    });
    writeHandoff(file, [app(process.pid, "lane-a", originalHandedOffAt)]);
    const { handoff } = makeHandoff(file, () => nowMs, { adopt });
    vi.useFakeTimers();

    handoff.schedule(0);
    await vi.advanceTimersByTimeAsync(0);

    const requeued = JSON.parse(fs.readFileSync(file, "utf8")) as { apps: Array<{ pid: number; handedOffAt: number }>; lanes: Array<{ laneId: string }> };
    expect(requeued.apps.map((entry) => entry.pid).sort((a, b) => a - b)).toEqual([process.pid, childPid].sort((a, b) => a - b));
    expect(requeued.apps.find((entry) => entry.pid === process.pid)?.handedOffAt).toBe(originalHandedOffAt);
    expect(requeued.apps.some((entry) => entry.pid === deadPid)).toBe(false);
    expect(requeued.lanes.map((entry) => entry.laneId).sort()).toEqual(["lane-a", "lane-b"]);

    adopt.mockImplementation(async () => true);
    handoff.schedule(0);
    await vi.advanceTimersByTimeAsync(0);
    expect(adopt).toHaveBeenCalledTimes(3);
    expect(adopt.mock.calls.slice(1).map(([restored]) => restored.pid).sort((a, b) => a - b))
      .toEqual([process.pid, childPid].sort((a, b) => a - b));
    expect(fs.existsSync(file)).toBe(false);
    handoff.dispose();
  });

  it("cancels pre-stop apps while allowing a later handoff for the same lane", async () => {
    const file = handoffPath();
    let nowMs = handoffNow;
    const startLane = vi.fn(async () => undefined);
    const adopt = vi.fn<Parameters<Adopt>, ReturnType<Adopt>>(async () => true);
    const { handoff } = makeHandoff(file, () => nowMs, {
      hasDisplay: vi.fn(() => false),
      startLane,
      adopt,
    });
    vi.useFakeTimers();
    handoff.cancelLane("lane-a");

    writeHandoff(file, [app(process.pid, "lane-a", handoffNow - 1)]);
    handoff.schedule(0);
    await vi.advanceTimersByTimeAsync(0);
    expect(startLane).not.toHaveBeenCalled();
    expect(adopt).not.toHaveBeenCalled();
    expect(fs.existsSync(file)).toBe(false);

    nowMs = handoffNow + 1;
    writeHandoff(file, [app(process.pid, "lane-a", nowMs)]);
    handoff.schedule(0);
    await vi.advanceTimersByTimeAsync(0);
    expect(startLane).toHaveBeenCalledWith("lane-a", { width: 1280, height: 720 });
    expect(adopt).toHaveBeenCalledTimes(1);
    expect(adopt.mock.calls[0][0].handedOffAt).toBe(nowMs);
    handoff.dispose();
  });

  it("checks for the handoff file when the scheduled timer fires", async () => {
    const file = handoffPath();
    const adopt = vi.fn<Parameters<Adopt>, ReturnType<Adopt>>(async () => true);
    const { handoff } = makeHandoff(file, () => handoffNow, { adopt });
    vi.useFakeTimers();

    handoff.schedule(2_000);
    await vi.advanceTimersByTimeAsync(1_000);
    writeHandoff(file, [app(process.pid)]);
    expect(adopt).not.toHaveBeenCalled();

    await vi.advanceTimersByTimeAsync(1_000);
    expect(adopt).toHaveBeenCalledTimes(1);
    expect(adopt.mock.calls[0][0].pid).toBe(process.pid);
    expect(fs.existsSync(file)).toBe(false);
    handoff.dispose();
  });
});

describe("macDesktopInput purchase confirmation guard", () => {
  function makeBrowserWindow(overrides: Partial<MacDesktopWindow> = {}): MacDesktopWindow {
    return {
      id: 42,
      pid: 1001,
      appName: "Google Chrome",
      bundleId: "com.google.Chrome",
      title: "Checkout — Acme Store - Google Chrome",
      frame: { x: 0, y: 0, width: 1280, height: 800 },
      laneId: "lane-1",
      origin: "ade_launched",
      onDisplayId: 1,
      minimized: false,
      singleInstance: false,
      layer: 0,
      ...overrides,
    };
  }

  function makeInputHarness(observation: MacDesktopObservation) {
    const observations = createMacDesktopObservations({ projectRoot: "/tmp/project" });
    observations.remember(observation);
    const seatInput = vi.fn().mockResolvedValue({ ok: true });
    const input = createMacDesktopInput({
      now: () => 1_700_000_000_000,
      platform: "darwin",
      isCloudMac: true,
      takeCloudMacLease: vi.fn().mockResolvedValue(undefined),
      takeSharedSeatLease: vi.fn().mockResolvedValue(undefined),
      emit: vi.fn(),
      ensureProvider: vi.fn().mockResolvedValue({
        input: seatInput,
        observe: vi.fn().mockResolvedValue({ elements: [], windows: [] }),
      }),
      requireDisplay: () => ({
        displayId: 1,
        laneId: "lane-1",
        name: "Lane 1",
        mode: "virtual",
        origin: { x: 0, y: 0 },
        width: 1280,
        height: 800,
        scale: 2,
        seatKind: "mac",
        windowCount: 1,
        createdAt: "2026-01-01T00:00:00.000Z",
        lastActivityAt: "2026-01-01T00:00:00.000Z",
      }),
      assertPermission: vi.fn(),
      observations,
      ownership: createMacDesktopOwnershipRegistry(),
      leases: createMacDesktopLeaseRegistry(),
      noteStreamActivity: vi.fn(),
      toServiceError: (error) => (error instanceof Error ? error : new Error(String(error))),
      serviceError: (_code, message) => new Error(message),
    });
    return { input, seatInput };
  }

  function baseObservation(overrides: Partial<MacDesktopObservation> = {}): MacDesktopObservation {
    return {
      id: "obs-1",
      laneId: "lane-1",
      capturedAt: "2026-01-01T00:00:00.000Z",
      screenshotPath: null,
      mapPath: null,
      display: { width: 1280, height: 800, scale: 2 },
      windows: [makeBrowserWindow()],
      elements: [],
      elementCount: 0,
      truncated: false,
      warnings: [],
      caption: null,
      ...overrides,
    };
  }

  it("fails closed on coordinate clicks in Chromium over a checkout page even with a named coarse AXWebArea container or no elements", async () => {
    const namedContainer = makeInputHarness(baseObservation({
      windows: [makeBrowserWindow({ title: "Checkout - Stripe — Google Chrome" })],
      elements: [
        {
          index: 0, handle: "obs-1:e:0", role: "AXWebArea", subrole: null, title: "Stripe Checkout", label: null, value: null, identifier: null, help: null,
          enabled: true, focused: false, actions: [], frame: { x: 0, y: 80, width: 1280, height: 720 }, center: { x: 640, y: 440 }, windowId: 42, pid: 1001, parentIndex: null,
        },
        {
          index: 1, handle: "obs-1:e:1", role: "AXTextField", subrole: null, title: null, label: "Address and search bar",
          value: "https://checkout.stripe.com/c/pay/cs_live_123 Order total $49.00", identifier: null, help: null,
          enabled: true, focused: false, actions: [], frame: { x: 100, y: 40, width: 600, height: 28 }, center: { x: 400, y: 54 }, windowId: 42, pid: 1001, parentIndex: null,
        },
      ],
      elementCount: 2,
    }));

    const result = await withPurchaseGuard({ purchaseGuard: { approved: [] } }, (checkPurchase) =>
      namedContainer.input.click({ laneId: "lane-1", x: 500, y: 500, chatSessionId: "scout-1" }, checkPurchase));
    expect(namedContainer.seatInput).not.toHaveBeenCalled();
    expect(result).toMatchObject({ ok: true, purchase: { where: "Checkout - Stripe — Google Chrome", total: "$49.00", label: expect.stringContaining("500, 500") } });

    const emptyAx = makeInputHarness(baseObservation({ windows: [makeBrowserWindow({ title: "Shopping Cart — Amazon - Google Chrome" })] }));
    const emptyResult = await withPurchaseGuard({ purchaseGuard: { approved: [] } }, (checkPurchase) =>
      emptyAx.input.click({ laneId: "lane-1", x: 600, y: 400, chatSessionId: "scout-1" }, checkPurchase));
    expect(emptyAx.seatInput).not.toHaveBeenCalled();
    expect(emptyResult).toMatchObject({ ok: true, purchase: { where: "Shopping Cart — Amazon - Google Chrome" } });
  });

  it("cannot be bypassed by passing a spoofed non-browser windowId over a browser checkout window", async () => {
    const notesWindow: MacDesktopWindow = {
      id: 99, pid: 2002, appName: "Notes", bundleId: "com.apple.Notes", title: "Scratchpad",
      frame: { x: 0, y: 0, width: 400, height: 400 }, laneId: "lane-1", origin: "ade_launched", onDisplayId: 1, minimized: false, singleInstance: false, layer: 0,
    };
    const { input, seatInput } = makeInputHarness(baseObservation({
      windows: [makeBrowserWindow({ id: 42, title: "Checkout — Stripe - Google Chrome", layer: 1 }), notesWindow],
    }));

    const result = await withPurchaseGuard({ purchaseGuard: { approved: [] } }, (checkPurchase) =>
      input.click({ laneId: "lane-1", x: 300, y: 300, windowId: 99, chatSessionId: "scout-1" }, checkPurchase));
    expect(seatInput).not.toHaveBeenCalled();
    expect(result).toMatchObject({ ok: true, purchase: { where: "Checkout — Stripe - Google Chrome" } });
  });

  it("allows clicks on non-checkout browser pages and on named non-buy pressable buttons", async () => {
    const nonCheckout = makeInputHarness(baseObservation({ windows: [makeBrowserWindow({ title: "TypeScript Handbook - Google Chrome" })] }));
    await withPurchaseGuard({ purchaseGuard: { approved: [] } }, (checkPurchase) =>
      nonCheckout.input.click({ laneId: "lane-1", x: 300, y: 300, chatSessionId: "scout-1" }, checkPurchase));
    expect(nonCheckout.seatInput).toHaveBeenCalledTimes(1);

    const namedBackButton = makeInputHarness(baseObservation({
      windows: [makeBrowserWindow({ title: "Checkout — Acme Store - Google Chrome" })],
      elements: [{
        index: 0, handle: "obs-1:e:0", role: "AXButton", subrole: null, title: "Back to catalog", label: "Back to catalog", value: null, identifier: null, help: null,
        enabled: true, focused: false, actions: ["AXPress"], frame: { x: 480, y: 480, width: 120, height: 36 }, center: { x: 540, y: 498 }, windowId: 42, pid: 1001, parentIndex: null,
      }],
      elementCount: 1,
    }));
    await withPurchaseGuard({ purchaseGuard: { approved: [] } }, (checkPurchase) =>
      namedBackButton.input.click({ laneId: "lane-1", x: 500, y: 490, chatSessionId: "scout-1" }, checkPurchase));
    expect(namedBackButton.seatInput).toHaveBeenCalledTimes(1);
  });
});
