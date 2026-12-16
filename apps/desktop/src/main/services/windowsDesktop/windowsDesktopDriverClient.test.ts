import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";

const binary = vi.hoisted(() => ({ path: "" }));
vi.mock("../native/nativeHelperPaths", () => ({
  resolveWindowsDesktopDriverBinary: () => binary.path,
}));

import { acquireSharedWindowsDesktopDriverClient } from "./windowsDesktopDriverClient";

const logger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };
const settle = () => new Promise<void>((resolve) => setImmediate(resolve));

function createChild(pid: number) {
  const emitter = new EventEmitter();
  const child = {
    pid,
    stdin: new PassThrough(),
    stdout: new PassThrough(),
    stderr: new PassThrough(),
    killed: false,
    exitCode: null as number | null,
    kill: vi.fn(() => {
      child.killed = true;
      child.exitCode = 0;
      process.nextTick(() => emitter.emit("close", 0, null));
      return true;
    }),
    on: emitter.on.bind(emitter),
    once: emitter.once.bind(emitter),
    off: emitter.off.bind(emitter),
  };
  process.nextTick(() => emitter.emit("spawn"));
  return child;
}

describe("the Windows driver shared by every open project", () => {
  const tempDirs: string[] = [];
  afterEach(() => {
    for (const dir of tempDirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  function setup(log = logger) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "win-driver-shared-"));
    tempDirs.push(dir);
    binary.path = path.join(dir, "ade-desktop-driver.exe");
    fs.writeFileSync(binary.path, "");
    const children: Array<ReturnType<typeof createChild>> = [];
    const spawnProcess = vi.fn(() => {
      const next = createChild(700 + children.length);
      children.push(next);
      return next;
    });
    const attach = (liveLaneIds: string[]) => {
      const events: Array<Record<string, unknown>> = [];
      const lost: string[] = [];
      const client = acquireSharedWindowsDesktopDriverClient({
        logger: log,
        platform: "win32",
        adeHome: path.join(dir, "home"),
        onHealthChanged: () => {},
        onDriverLost: (reason) => lost.push(reason),
        liveLaneIds: () => liveLaneIds,
        spawnProcess: spawnProcess as unknown as typeof import("node:child_process").spawn,
      });
      client.onEvent((event) => events.push(event));
      return { client, events, lost };
    };
    return { children, spawnProcess, attach };
  }

  it("keeps screen contents and untrusted driver errors out of telemetry", async () => {
    const info = vi.fn();
    const warn = vi.fn();
    const { children, attach } = setup({ ...logger, info, warn });
    const { client } = attach([]);
    await client.ensureStarted();
    const child = children[0]!;
    const privateData = "private-window-text";
    const reply = async (response: Record<string, unknown>) => {
      await settle();
      const { id } = JSON.parse(child.stdin.read()!.toString());
      child.stdout.write(`${JSON.stringify({ id, ...response })}\n`);
    };
    try {
      const observe = client.request("observe", { laneId: privateData });
      await reply({ ok: true, result: {
        elements: [{ title: privateData }], frameHash: privateData, screenshotPath: privateData,
        captureBackend: "dxgi", captureMs: 2, frameChanged: false, uiaWalkMs: privateData,
      } });
      await observe;
      const wait = client.request("input", { command: "wait", payload: { text: privateData } });
      await reply({ ok: false, error: {
        code: privateData, message: privateData, errorCode: privateData, captureBackend: privateData,
        fallbackReason: privateData, waitMs: 10,
      } });
      await expect(wait).rejects.toMatchObject({ code: privateData });
      expect(info).toHaveBeenCalledWith("windows_desktop.performance", {
        operation: "observe", captureBackend: "dxgi", captureMs: 2, frameChanged: false,
      });
      expect(warn).toHaveBeenCalledWith("windows_desktop.performance", {
        operation: "wait", waitMs: 10, errorCode: "driver_error",
      });
      expect(JSON.stringify([info.mock.calls, warn.mock.calls])).not.toContain(privateData);
    } finally {
      client.dispose();
    }
  });

  it("starts one host for two projects, and keeps each project's lanes its own", async () => {
    const { children, spawnProcess, attach } = setup();
    const liveA: string[] = [];
    const projectA = attach(liveA);
    const projectB = attach([]);
    await projectA.client.ensureStarted();
    await projectB.client.ensureStarted();
    expect(spawnProcess).toHaveBeenCalledTimes(1);
    const host = children[0]!;
    const sent = async () => {
      await settle();
      return JSON.parse(host.stdin.read()!.toString());
    };
    const reply = (id: unknown, result: unknown) => host.stdout.write(`${JSON.stringify({ id, ok: true, result })}\n`);
    const reconcileFromB = async () => {
      const reconcile = projectB.client.request("display.reconcile", { liveLaneIds: [] });
      const message = await sent();
      reply(message.id, { destroyed: [] });
      await reconcile;
      return message.liveLaneIds;
    };

    // A's create still waits on sign-in when B reconciles on its first start.
    const create = projectA.client.request("display.create", { laneId: "lane-a" });
    const createSent = await sent();
    // B's cleanup must not destroy the screen A is still making.
    expect(await reconcileFromB()).toEqual(["lane-a"]);
    reply(createSent.id, {});
    await create;
    liveA.push("lane-a");
    expect(await reconcileFromB()).toEqual(["lane-a"]);

    host.stdout.write(`${JSON.stringify({ event: "windows-changed", laneId: "lane-a", windows: [] })}\n`);
    host.stdout.write(`${JSON.stringify({ event: "windows-state-changed", locked: true })}\n`);
    await settle();
    expect(projectA.events.map((event) => event.event)).toEqual(["windows-changed", "windows-state-changed"]);
    // B gets the PC-wide event, never A's lane.
    expect(projectB.events.map((event) => event.event)).toEqual(["windows-state-changed"]);

    // B takes over the PC by closing A's private display. Only A owns
    // the viewer that must be retired when the helper confirms destruction.
    const destroy = projectB.client.request("display.destroy", { laneId: "lane-a" });
    const destroySent = await sent();
    host.stdout.write(`${JSON.stringify({ event: "display-destroyed", laneId: "lane-a", reason: "stopped" })}\n`);
    reply(destroySent.id, {});
    await destroy;
    expect(projectA.events.at(-1)?.event).toBe("display-destroyed");
    expect(projectB.events.map((event) => event.event)).toEqual(["windows-state-changed"]);
    liveA.splice(0);
    expect(await reconcileFromB()).toEqual([]);
  });

  it("keeps the host while any project holds it, and stops it after the last one leaves", async () => {
    const { children, spawnProcess, attach } = setup();
    const projectA = attach(["lane-a"]);
    const projectB = attach(["lane-b"]);
    await projectA.client.ensureStarted();
    const host = children[0]!;
    const create = projectA.client.request("display.create", { laneId: "lane-a" });
    await settle();
    host.stdout.write(`${JSON.stringify({ id: JSON.parse(host.stdin.read()!.toString()).id, ok: true, result: {} })}\n`);
    await create;

    // A closes without destroying its screen; the host must not keep it.
    projectA.client.dispose();
    await settle();
    const cleanup = JSON.parse(host.stdin.read()!.toString());
    expect(cleanup.op).toBe("display.reconcile");
    expect(cleanup.liveLaneIds).toEqual(["lane-b"]);
    expect(projectB.client.isRunning()).toBe(true);
    expect(host.killed).toBe(false);

    projectB.client.dispose();
    await settle();
    // A project opened after that gets a host of its own, not the stopped one.
    const projectC = attach([]);
    await projectC.client.ensureStarted();
    expect(spawnProcess).toHaveBeenCalledTimes(2);
    expect(projectC.client.isRunning()).toBe(true);
    projectC.client.dispose();
  });
});
