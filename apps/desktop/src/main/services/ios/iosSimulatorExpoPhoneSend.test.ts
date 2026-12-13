import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AppleExpoPreviewServer } from "../../../shared/types/iosSimulator";
import type { Logger } from "../logging/logger";

// The lane's Metros, as the preview service reports them; the test starts and replaces them.
const servers: AppleExpoPreviewServer[] = [];
const compat = { compatible: true, projectSdk: 54 as number | null, appStoreSdk: 54, offline: false, reason: "", options: [], fromCache: false };

vi.mock("../expo/expoPreviewService", () => ({
  createExpoPreviewService: () => ({
    status: ({ laneId }: { laneId?: string | null }) => ({ servers: servers.filter((server) => server.laneId === laneId) }),
    startMetroOnly: async () => {
      const server = servers[0]!;
      return { projectDir: server.projectDir, port: server.port, pid: server.pid, supportsExpoGo: true, reused: true };
    },
    stop: async () => ({ stopped: [] }),
    stopServer: async () => true,
    stopForLane: async () => {},
    dispose: async () => {},
  }),
}));
vi.mock("../expo/expoGoPhysicalCompat", () => ({
  checkExpoGoPhysicalCompatibility: async () => ({ ...compat }),
}));

const { createIosSimulatorService } = await import("./iosSimulatorService");

const noopLogger: Logger = { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} };

/** An in-memory relay: one link per lane, bound to its Metro's pid. */
function fakeRelay() {
  const links = new Map<string, { port: number; metroPid: number | null }>();
  let opened = 0;
  return {
    get opened() { return opened; },
    links,
    bridge: {
      openTunnel: (args: { laneId: string; port: number; metroPid?: number | null }) => {
        opened += 1;
        links.set(args.laneId, { port: args.port, metroPid: args.metroPid ?? null });
        return { url: `https://relay.test/e/k/${opened}`, expUrl: `exps://relay.test/e/k/${opened}`, token: String(opened) };
      },
      closeLane: (laneId: string) => links.delete(laneId),
      closeLaneIfPid: (laneId: string, pid: number) => {
        const link = links.get(laneId);
        if (!link || (link.metroPid !== null && link.metroPid !== pid)) return false;
        return links.delete(laneId);
      },
      getLaneTunnelTarget: (laneId: string) => links.get(laneId) ?? null,
      setLaneAppDropShare: () => {},
    },
  };
}

describe("expoSendToPhone (the person's Open on this iPhone)", () => {
  const dirs: string[] = [];
  afterEach(() => {
    servers.length = 0;
    compat.compatible = true;
    for (const dir of dirs.splice(0)) fs.rmSync(dir, { recursive: true, force: true });
  });

  it("shares one publish between concurrent taps, keeps the live link, refuses a restarted preview, and takes down an unfit app's link", async () => {
    const lane = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "daex-expo-phone-")));
    dirs.push(lane);
    const relay = fakeRelay();
    const service = createIosSimulatorService({
      projectRoot: lane,
      logger: noopLogger,
      resolveLaneWorktreePath: () => lane,
      expoTunnelBridge: relay.bridge,
    });
    try {
      servers.push({ laneId: "lane-1", projectDir: lane, port: 8081, pid: 100, url: "http://127.0.0.1:8081", startedAt: "2026-12-12T10:00:00.000Z" });
      // An agent's `expo-tunnel-start` brings the preview service up and publishes once.
      const agentResult = await service.expoTunnelStart({ laneId: "lane-1", port: 8081, agentCaller: true });
      expect(JSON.stringify(agentResult)).not.toContain("relay.test");
      expect(relay.opened).toBe(1);
      relay.links.clear();

      // Two taps at once (phone and desktop): one publish, the same answer.
      const [first, second] = await Promise.all([
        service.expoSendToPhone({ laneId: "lane-1", previewId: "100-8081" }),
        service.expoSendToPhone({ laneId: "lane-1", previewId: "100-8081" }),
      ]);
      expect(first).toMatchObject({ ready: true, previewId: "100-8081" });
      expect(second).toEqual(first);
      expect(relay.opened).toBe(2);
      expect(JSON.stringify(first)).not.toContain("relay.test");

      // A repeat tap keeps the live link, so an open Expo Go keeps working.
      await expect(service.expoSendToPhone({ laneId: "lane-1", previewId: "100-8081" })).resolves.toMatchObject({ ready: true });
      expect(relay.opened).toBe(2);

      // The preview restarted (same port, new Metro): the old request publishes nothing.
      servers[0] = { ...servers[0]!, pid: 200, startedAt: "2026-12-12T10:05:00.000Z" };
      await expect(service.expoSendToPhone({ laneId: "lane-1", previewId: "100-8081" }))
        .resolves.toMatchObject({ ready: false, reason: "stopped", previewId: "200-8081" });
      expect(relay.opened).toBe(2);

      // Its SDK turns out to need a development build: nothing new is published, and a link to it goes.
      relay.links.set("lane-1", { port: 8081, metroPid: 200 });
      compat.compatible = false;
      compat.projectSdk = 51;
      await expect(service.expoSendToPhone({ laneId: "lane-1", previewId: "200-8081" }))
        .resolves.toMatchObject({ ready: false, reason: "needs-dev-build", sdkMajor: 51 });
      expect(relay.opened).toBe(2);
      expect(relay.links.has("lane-1")).toBe(false);
    } finally {
      await service.dispose?.();
    }
  });
});
