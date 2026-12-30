import * as capture from "../../../../desktop/src/shared/sentry/capture";
import os from "node:os";
import { EventEmitter } from "node:events";
import { WebSocket } from "ws";
import type { SyncCloudRelayStore } from "./syncCloudRelayStore";
import { createSyncTunnelClientService } from "./syncTunnelClientService";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_ADE_TUNNEL_RELAY_URL } from "../../../../desktop/src/shared/accountDirectory";
import { createRelayOutageReporter, type RelayOutageReport } from "./relayOutageReport";

const SECOND = 1_000;
const MINUTE = 60 * SECOND;
const TICK = 5 * SECOND;

describe("relay outage report", () => {
  let reports: RelayOutageReport[];
  let networkUp: boolean;
  let reporter: ReturnType<typeof createRelayOutageReporter>;
  // A machine in the reporting sample (one in four by its key's hash).
  const SAMPLED_KEY = "machine-1";
  const start = (options: { machineKey?: string | null; cloudComputer?: boolean } = {}) => {
    const created = createRelayOutageReporter({
      report: (report) => reports.push(report),
      isNetworkUp: () => networkUp,
      machineKey: () => (options.machineKey === undefined ? SAMPLED_KEY : options.machineKey),
      isCloudComputer: () => options.cloudComputer ?? false,
    });
    // The tunnel client's account-status heartbeat.
    setInterval(() => created.check(), TICK);
    return created;
  };

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    reports = [];
    networkUp = true;
    reporter = start();
    // The control socket reached relay once this run.
    reporter.noteUp();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  const down = (ms: number, failure = "Relay control closed (1006)."): void => {
    reporter.noteDown({
      closeCode: failure.startsWith("Relay control closed") ? 1006 : null,
      failure,
      relayUrl: "https://relay.example.dev/host/secret-machine-key",
    });
    vi.advanceTimersByTime(ms);
  };
  const up = (ms: number): void => {
    reporter.noteUp();
    vi.advanceTimersByTime(ms);
  };

  it("reports one outage after five minutes down, with no path in it", () => {
    down(5 * MINUTE - SECOND);
    expect(reports).toEqual([]);
    down(SECOND);
    // Still down past the hourly cap: the same outage never reports twice.
    down(90 * MINUTE);
    expect(reports).toEqual([
      { phase: "close", outageMs: 5 * MINUTE, closeCode: 1006, failureKind: "closed", relayHost: "custom" },
    ]);
  });

  it("names only the default relay's host", () => {
    reporter.noteDown({ closeCode: 1006, failure: "Relay control closed (1006).", relayUrl: `${DEFAULT_ADE_TUNNEL_RELAY_URL}/host/key` });
    vi.advanceTimersByTime(5 * MINUTE);
    expect(reports.map((report) => report.relayHost)).toEqual([new URL(DEFAULT_ADE_TUNNEL_RELAY_URL).host]);
  });

  it("never reports from a run whose control socket never opened (a portal, proxy or firewall)", () => {
    vi.clearAllTimers();
    reporter = start();
    down(30 * MINUTE, "Relay control upgrade failed with HTTP 403: blocked by policy");
    expect(reports).toEqual([]);
    // Once it reached relay, a later outage reports.
    up(TICK);
    down(5 * MINUTE);
    expect(reports).toHaveLength(1);
  });

  it("never reports from a DAEX Cloud computer", () => {
    vi.clearAllTimers();
    reporter = start({ cloudComputer: true });
    reporter.noteUp();
    down(30 * MINUTE);
    expect(reports).toEqual([]);
  });

  it("reports from about one machine in four, the same machines on every run", () => {
    const reportingKeys = () => {
      const keys: string[] = [];
      for (let index = 0; index < 400; index += 1) {
        vi.clearAllTimers();
        reports = [];
        const key = `machine-key-${index}`;
        reporter = start({ machineKey: key });
        reporter.noteUp();
        down(5 * MINUTE);
        if (reports.length) keys.push(key);
      }
      return keys;
    };
    const first = reportingKeys();
    expect(first.length).toBeGreaterThan(70);
    expect(first.length).toBeLessThan(130);
    expect(reportingKeys()).toEqual(first);
    // No key, no sample.
    vi.clearAllTimers();
    reports = [];
    reporter = start({ machineKey: null });
    reporter.noteUp();
    down(5 * MINUTE);
    expect(reports).toEqual([]);
  });

  it.each([
    ["Relay control upgrade failed with HTTP 503: {\"error\":\"EOVERLOADED\"}", null, "http_503"],
    ["Unexpected server response: 502", null, "http_502"],
    ["Relay control closed (1011): HTTP 401 EPRIVATE", 1011, "closed"],
    ["connect EPRIVATE", null, "other"],
    ["relay control socket connect timed out", null, "timeout"],
    ["self signed certificate", null, "tls"],
    ["Relay control closed (1011): ESHUTDOWN in progress", 1011, "closed"],
    ["Relay control upgrade failed with HTTP 0: EBUSY", null, "other"],
    ["connect ECONNREFUSED 203.0.113.7:443", null, "ECONNREFUSED"],
  ])("names the failure %j (close code %s) as %s, never a word the relay wrote", (failure, closeCode, kind) => {
    reporter.noteDown({ closeCode, failure, relayUrl: "https://relay.example.dev" });
    vi.advanceTimersByTime(5 * MINUTE);
    expect(reports.map((report) => report.failureKind)).toEqual([kind]);
  });

  it("stays quiet through a link that drops and comes back every minute", () => {
    for (let i = 0; i < 30; i += 1) {
      down(MINUTE);
      up(SECOND);
    }
    expect(reports).toEqual([]);
  });

  it("reports a second outage only once the hourly cap allows it", () => {
    down(5 * MINUTE);
    expect(reports).toHaveLength(1);
    up(MINUTE);
    down(10 * MINUTE);
    expect(reports).toHaveLength(1);
    down(50 * MINUTE);
    expect(reports).toHaveLength(2);
    expect(reports[1]!.outageMs).toBeGreaterThanOrEqual(5 * MINUTE);
  });

  it.each([
    ["dials find no route", () => down(4 * MINUTE, "getaddrinfo ENOTFOUND relay.example.dev")],
    ["the machine sleeps", () => { reporter.pause(); vi.advanceTimersByTime(4 * MINUTE); }],
  ])("never counts the time while %s", (_case, interrupt) => {
    down(4 * MINUTE);
    interrupt();
    down(4 * MINUTE);
    interrupt();
    down(4 * MINUTE);
    expect(reports).toEqual([]);
  });

  it("waits while the OS lists no network, and counts from when it is back", () => {
    networkUp = false;
    down(20 * MINUTE);
    expect(reports).toEqual([]);
    networkUp = true;
    down(5 * MINUTE);
    expect(reports).toHaveLength(1);
  });

  it("does not count a freeze of the process as outage time", () => {
    down(4 * MINUTE);
    // A sleep the power monitor has not reported: the heartbeat stalls, then resumes.
    vi.setSystemTime(Date.now() + 2 * MINUTE);
    down(4 * MINUTE);
    expect(reports).toEqual([]);
  });
});

describe("sustained relay outage attribution", () => {
  it.each(["claim", "socket", "liveness"])("reports one %s failure after a healthy socket and resets on recovery", async (phase) => {
    vi.useFakeTimers();
    class Control extends EventEmitter {
      readyState: number = WebSocket.CONNECTING;
      open() { this.readyState = WebSocket.OPEN; this.emit("open"); }
      ping() {}
      send() {}
      terminate() { this.close(); }
      close() {
        this.readyState = WebSocket.CLOSED;
        this.emit("close", 1006, Buffer.from("private-marker"));
      }
    }
    const sockets: Control[] = [];
    const originalFetch = globalThis.fetch;
    let failing = false;
    let origin = "https://private.invalid";
    globalThis.fetch = async () => new Response(null, { status: failing ? 503 : 204 });
    const network = vi.spyOn(os, "networkInterfaces").mockReturnValue({
      test: [{ internal: false, family: "IPv4", address: "192.0.2.1", netmask: "", mac: "", cidr: null }],
    });
    const report = vi.spyOn(capture, "captureProblem").mockImplementation(() => { throw new Error("offline"); });
    const warn = vi.fn();
    const service = createSyncTunnelClientService({
      logger: { warn },
      getSyncPort: () => 8787,
      accountStatusPollMs: 5_000,
      configStore: {
        getRelayUrl: () => origin,
        getMachineIdentity: () => ({ machineKey: "machine-1", secret: "b".repeat(48) }),
      } as unknown as SyncCloudRelayStore,
      controlPingIntervalMs: 100,
      controlPongDeadlineMs: 100,
      reconnectBackoffMs: () => phase === "claim" ? 30_000 : 360_000,
      createWebSocket: () => {
        const socket = new Control();
        sockets.push(socket);
        return socket as unknown as WebSocket;
      },
    });
    try {
      await service.start();
      sockets[0]!.open();
      // A new relay needs a fresh claim. A socket error alone must not
      // start the clock until the socket actually closes.
      if (phase === "claim") {
        // A deliberate stop clears outage time. Only the failed claims
        // after the restart can start it again.
        await service.stop();
        origin = "https://other-private.invalid";
        failing = true;
        await service.start();
        expect(warn).toHaveBeenCalledWith("sync_tunnel.claim_failed", expect.objectContaining({
          phase: "claim", failureClass: "http_503", retryBucket: "initial",
        }));
      } else if (phase === "liveness") {
        await vi.advanceTimersByTimeAsync(200);
        expect(warn).toHaveBeenCalledWith("sync_tunnel.control_pong_timeout");
        expect(service.getStatus().lastControlError).toContain("Relay control closed");
      } else {
        sockets[0]!.emit("error", new Error("read ECONNRESET private-marker"));
        expect(warn).toHaveBeenCalledWith("sync_tunnel.control_error", expect.objectContaining({
          phase: "socket", failureClass: "ECONNRESET",
        }));
        expect(report).not.toHaveBeenCalled();
        sockets[0]!.close();
      }
      await vi.advanceTimersByTimeAsync(295_000);
      expect(report).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(10_000);
      expect(report).toHaveBeenCalledOnce();
      const context = report.mock.calls[0]?.[1];
      expect(context?.level).toBe("warning");
      expect(context?.fingerprint).toEqual(["sync_tunnel.relay_outage"]);
      expect(context?.tags).toMatchObject({
        "relay.phase": phase,
        "relay.failure": phase === "claim" ? "http_503" : phase === "socket" ? "ECONNRESET" : "liveness",
        "relay.retry": phase === "claim" ? "6_plus" : "1_2",
        "relay.recovery": "reconnect",
        "relay.host": "custom",
      });
      expect(JSON.stringify(context)).not.toMatch(/private|machine-1/);
      failing = false;
      await vi.advanceTimersByTimeAsync(phase === "claim" ? 25_000 : 55_000);
      expect(sockets).toHaveLength(2);
      sockets[1]!.open();
      expect(service.getStatus()).toMatchObject({ connected: true, controlFailingSinceMs: null });
      expect(report).toHaveBeenCalledOnce();
    } finally {
      await service.stop();
      globalThis.fetch = originalFetch;
      network.mockRestore();
      report.mockRestore();
      vi.useRealTimers();
    }
  });
});
