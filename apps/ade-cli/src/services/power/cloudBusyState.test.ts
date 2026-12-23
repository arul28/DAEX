import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it, vi } from "vitest";
import { createMultiProjectRpcRequestHandler } from "../../multiProjectRpcServer";
import { ProjectRegistry } from "../projects/projectRegistry";
import { ProjectScopeRegistry } from "../projects/projectScope";
import { cloudKeepAwakePaths, createCloudKeepAwake } from "./cloudKeepAwake";

describe("cloud busy-state freshness & live RPC", () => {
  it("persists keep-awake.json before maintenance awaits and refreshes updatedAt on steady ticks", async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "ade-cloud-write-order-"));
    const paths = cloudKeepAwakePaths(home);
    let clock = 2_000_000;
    let busy = true;
    let fileDuringPrune: { busy?: boolean; reasons?: string[]; updatedAt?: number } | null = null;
    const keepAwake = createCloudKeepAwake({
      env: { ADE_CLOUD_INSTANCE_ID: "thisbox001" },
      adeHome: home,
      intervalMs: 60_000,
      now: () => clock,
      readBusy: async () => ({ busy, reasons: busy ? ["chat"] : [], waitingOnPerson: false }),
      pruneDiskCachesIfNeeded: async () => {
        fileDuringPrune = JSON.parse(fs.readFileSync(paths.state, "utf8"));
        return false;
      },
    });
    try {
      await keepAwake.tick();
      expect(JSON.parse(fs.readFileSync(paths.state, "utf8"))).toMatchObject({ busy: true, reasons: ["chat"], updatedAt: 2_000_000 });

      // Steady busy state after one interval still refreshes updatedAt so freshness checks never treat it as stale.
      clock += 60_000;
      await keepAwake.tick();
      expect(JSON.parse(fs.readFileSync(paths.state, "utf8"))).toMatchObject({ busy: true, reasons: ["chat"], updatedAt: 2_060_000 });

      // Transition busy -> idle hits disk BEFORE slow maintenance awaits run.
      busy = false;
      clock += 60_000;
      await keepAwake.tick();
      expect(fileDuringPrune).toMatchObject({ busy: false, reasons: [], updatedAt: 2_120_000 });
    } finally {
      keepAwake.dispose();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("refreshState updates keep-awake.json within the debounce window even during slow maintenance, with zero pings or sleeps", async () => {
    vi.useFakeTimers();
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "ade-cloud-refresh-state-"));
    const paths = cloudKeepAwakePaths(home);
    fs.mkdirSync(paths.dir, { recursive: true });
    fs.writeFileSync(paths.wakeUrl, JSON.stringify({ instanceId: "thisbox001", url: "https://wake-abc.agent37.app" }));
    let clock = 3_000_000;
    let busy = true;
    let waitingOnPerson = false;
    let releasePrune!: () => void;
    const pinged: string[] = [];
    const sleepAsks: number[] = [];
    const keepAwake = createCloudKeepAwake({
      env: { ADE_CLOUD_INSTANCE_ID: "thisbox001" },
      adeHome: home,
      intervalMs: 60_000,
      refreshDebounceMs: 200,
      now: () => clock,
      readBusy: async () => ({ busy, reasons: busy ? ["chat"] : [], waitingOnPerson }),
      pruneDiskCachesIfNeeded: async () => {
        await new Promise<void>((resolve) => { releasePrune = resolve; });
        return false;
      },
      requestIdleSleep: async () => { sleepAsks.push(clock); },
      fetch: async (url) => {
        pinged.push(url);
        return { status: 502 };
      },
    });
    try {
      await keepAwake.tick();
      expect(pinged).toHaveLength(1);
      expect(JSON.parse(fs.readFileSync(paths.state, "utf8"))).toMatchObject({ busy: true, reasons: ["chat"] });

      // Turn ends 5s later (long before 60s interval): refreshState writes idle within 200ms with zero pings/sleeps.
      busy = false;
      clock += 5_000;
      keepAwake.refreshState();
      keepAwake.refreshState();
      await vi.advanceTimersByTimeAsync(200);
      expect(JSON.parse(fs.readFileSync(paths.state, "utf8"))).toMatchObject({ busy: false, reasons: [], updatedAt: 3_005_000 });
      expect(pinged).toHaveLength(1);
      expect(sleepAsks).toEqual([]);

      // While a full tick awaits slow maintenance, refreshState still writes live busy state immediately.
      clock += 60_000;
      const inFlightTick = keepAwake.tick();
      await vi.advanceTimersByTimeAsync(0);
      busy = true;
      waitingOnPerson = true;
      clock += 1_000;
      keepAwake.refreshState();
      await vi.advanceTimersByTimeAsync(200);
      expect(JSON.parse(fs.readFileSync(paths.state, "utf8"))).toMatchObject({
        busy: true,
        reasons: ["chat"],
        waitingOnPerson: true,
        updatedAt: 3_066_000,
      });
      expect(pinged).toHaveLength(1);
      releasePrune();
      await inFlightTick;
    } finally {
      keepAwake.dispose();
      vi.useRealTimers();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it("serves live read-only cloud.busyState RPC when wired and null on non-cloud brains", async () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "ade-cloud-busy-rpc-"));
    try {
      const home = path.join(root, "home");
      const registry = new ProjectRegistry({
        adeDir: home,
        projectsPath: path.join(home, "projects.json"),
        secretsDir: path.join(home, "secrets"),
        sockDir: path.join(home, "sock"),
        socketPath: path.join(home, "sock", "ade.sock"),
        desktopBridgeSocketPath: path.join(home, "sock", "desktop-bridge.sock"),
        binDir: path.join(home, "bin"),
        runtimeDir: path.join(home, "runtime"),
      });
      const scopes = new ProjectScopeRegistry(registry);
      const readCloudBusyState = vi.fn(async () => ({
        busy: false,
        reasons: [],
        updatedAt: 1_750_000_000_000,
      }));

      const cloudHandler = createMultiProjectRpcRequestHandler({
        serverVersion: "0.0.0-test",
        projectRegistry: registry,
        scopeRegistry: scopes,
        readCloudBusyState,
      });
      await cloudHandler({ jsonrpc: "2.0", id: 1, method: "ade/initialize", params: {} });
      expect(await cloudHandler({ jsonrpc: "2.0", id: 2, method: "cloud.busyState", params: {} })).toEqual({
        busy: false,
        reasons: [],
        updatedAt: 1_750_000_000_000,
      });
      expect(readCloudBusyState).toHaveBeenCalledTimes(1);
      cloudHandler.dispose();

      const localHandler = createMultiProjectRpcRequestHandler({
        serverVersion: "0.0.0-test",
        projectRegistry: registry,
        scopeRegistry: scopes,
      });
      await localHandler({ jsonrpc: "2.0", id: 1, method: "ade/initialize", params: {} });
      expect(await localHandler({ jsonrpc: "2.0", id: 2, method: "cloud.busyState", params: {} })).toBeNull();
      localHandler.dispose();
    } finally {
      fs.rmSync(root, { recursive: true, force: true });
    }
  });

  it("prevents an older tick awaiting ping from overwriting a newer refreshState idle write and aligns Mac waiting_on_person grace", async () => {
    vi.useFakeTimers();
    const home = fs.mkdtempSync(path.join(os.tmpdir(), "ade-cloud-seq-race-"));
    const paths = cloudKeepAwakePaths(home);
    fs.mkdirSync(paths.dir, { recursive: true });
    fs.writeFileSync(paths.wakeUrl, JSON.stringify({ instanceId: "thisbox001", url: "https://wake-abc.agent37.app" }));
    let clock = 4_000_000;
    let busy = true;
    let releasePing!: () => void;
    const keepAwake = createCloudKeepAwake({
      env: { ADE_CLOUD_INSTANCE_ID: "thisbox001" },
      adeHome: home,
      intervalMs: 60_000,
      refreshDebounceMs: 200,
      now: () => clock,
      readBusy: async () => ({ busy, reasons: busy ? ["chat"] : [] }),
      fetch: async () => {
        await new Promise<void>((resolve) => { releasePing = resolve; });
        return { status: 502 };
      },
    });
    const macHome = fs.mkdtempSync(path.join(os.tmpdir(), "ade-cloud-mac-rpc-"));
    const macKeepAwake = createCloudKeepAwake({
      env: { ADE_CLOUD_INSTANCE_ID: `mac${"a".repeat(32)}` },
      adeHome: macHome,
      intervalMs: 60_000,
      now: () => clock,
      readBusy: async () => ({ busy: false, reasons: [], waitingOnPerson: true }),
    });
    try {
      // tick() starts while busy=true and pauses inside ping().
      const slowTick = keepAwake.tick();
      await vi.advanceTimersByTimeAsync(0);

      // Turn ends mid-ping -> refreshState() reads busy=false and writes idle to disk.
      busy = false;
      clock += 1_000;
      keepAwake.refreshState();
      await vi.advanceTimersByTimeAsync(200);
      expect(JSON.parse(fs.readFileSync(paths.state, "utf8"))).toMatchObject({ busy: false, reasons: [] });

      // Slow tick's ping resolves: its stale busy=true read MUST NOT overwrite the newer idle file.
      releasePing();
      await slowTick;
      expect(JSON.parse(fs.readFileSync(paths.state, "utf8"))).toMatchObject({ busy: false, reasons: [] });

      // On Cloud Mac, readBusyState() applies the same waiting_on_person grace reason as keep-awake.json.
      expect(await macKeepAwake.readBusyState()).toMatchObject({
        busy: true,
        reasons: ["waiting_on_person"],
        waitingOnPerson: true,
      });
    } finally {
      keepAwake.dispose();
      macKeepAwake.dispose();
      vi.useRealTimers();
      fs.rmSync(home, { recursive: true, force: true });
      fs.rmSync(macHome, { recursive: true, force: true });
    }
  });
});
