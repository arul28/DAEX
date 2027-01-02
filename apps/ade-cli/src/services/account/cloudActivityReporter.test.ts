import { describe, expect, it, vi } from "vitest";
import type { CloudComputerActivityReport, CloudComputerResourcesReport } from "../../../../account-directory/src/cloud/contract";
import { decideCloudBusy } from "../power/cloudKeepAwake";
import { createCloudActivityReporter, createSystemResourceReader } from "./cloudActivityReporter";

it("charges only raw shell agents and automations at full price, excluding private sign-ins from activity", async () => {
  const sent: CloudComputerActivityReport[] = [];
  const reporter = createCloudActivityReporter({
    instanceId: "cloud", now: () => 10_000,
    send: async (_id, report) => { sent.push(report); },
  });
  const shell = { kind: "shell" as const, state: "running", foreground: "codex", atPrompt: false, lastInputAt: 1, lastOutputAt: 2 };
  const tracked = { ...shell, kind: "agent_cli" as const };
  const idle = { busy: true, idleSince: null, sleepsAt: null, awakeSince: 1 };
  const login = { ...shell, authOnly: true, foreground: null };
  expect(decideCloudBusy({ chats: [], terminals: [login], setupRunning: false, holds: [] }, 10_000))
    .toMatchObject({ busy: true, reasons: ["provider_sign_in"] });
  reporter.noteAgents({ chats: [], terminals: [tracked, { ...tracked, state: "idle" }, login, { ...tracked, authOnly: true }] });
  reporter.noteIdle(idle);
  expect(sent[0]).toMatchObject({ runningAgents: 1, openTerminals: 2, fullPriceWork: [] });
  await Promise.resolve();
  reporter.noteAgents({ chats: [{ automation: true, waitingOnPerson: false, lastActivityAt: 1 }], terminals: [tracked, shell] });
  reporter.noteIdle(idle);
  await Promise.resolve();
  expect(sent[1]).toMatchObject({ runningAgents: 3, fullPriceWork: ["cli_session", "automation"] });
});

describe("createCloudActivityReporter resources telemetry", () => {
  it("piggybacks resources on Linux without triggering extra requests when only CPU/RAM changes, and tracks numeric openTerminals", async () => {
    let clock = 1_700_000_000_000;
    const awakeSince = clock - 60_000;
    let sample: CloudComputerResourcesReport = {
      cpuPercent: 12,
      memoryUsedBytes: 2 * 1024 ** 3,
      memoryTotalBytes: 8 * 1024 ** 3,
      at: clock,
    };
    const sent: CloudComputerActivityReport[] = [];
    const reporter = createCloudActivityReporter({
      instanceId: "inst-linux-1",
      now: () => clock,
      readResources: () => sample,
      trackResourceChanges: false,
      send: async (_id, report) => { sent.push(report); },
    });

    const flush = async () => {
      await Promise.resolve();
      await Promise.resolve();
    };

    reporter.noteAgents({ chats: [], terminals: [{ kind: "shell", state: "running", lastOutputAt: clock, lastInputAt: clock, foreground: null, atPrompt: false }] });
    reporter.noteIdle({ busy: true, idleSince: null, sleepsAt: null, awakeSince });
    await flush();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.resources).toEqual(sample);
    expect(sent[0]?.openTerminals).toBe(1);

    // Big CPU/RAM jump 5 minutes later with no activity state change -> zero extra POST on Linux.
    clock += 5 * 60_000;
    sample = { cpuPercent: 85, memoryUsedBytes: 6 * 1024 ** 3, memoryTotalBytes: 8 * 1024 ** 3, at: clock };
    reporter.noteIdle({ busy: true, idleSince: null, sleepsAt: null, awakeSince });
    await flush();
    expect(sent).toHaveLength(1);

    // Opening a 2nd terminal (1 -> 2) triggers a fresh report with the numeric count.
    reporter.noteAgents({
      chats: [],
      terminals: [
        { kind: "shell", state: "running", lastOutputAt: clock, lastInputAt: clock, foreground: null, atPrompt: false },
        { kind: "shell", state: "running", lastOutputAt: clock, lastInputAt: clock, foreground: null, atPrompt: false },
      ],
    });
    reporter.noteIdle({ busy: true, idleSince: null, sleepsAt: null, awakeSince });
    await flush();
    expect(sent).toHaveLength(2);
    expect(sent[1]?.openTerminals).toBe(2);

    // 10 minutes later with unchanged state, an unconditional liveness heartbeat refreshes `reportedAt`.
    clock += 10 * 60_000;
    reporter.noteIdle({ busy: true, idleSince: null, sleepsAt: null, awakeSince });
    await flush();
    expect(sent).toHaveLength(3);
    expect(sent[2]?.reportedAt).toBe(clock);
  });

  it("rate-limits quantized CPU/RAM updates on Cloud Mac and uses darwin memorystatus level when available", async () => {
    let clock = 1_700_000_000_000;
    const awakeSince = clock - 60_000;
    let sample: CloudComputerResourcesReport = {
      cpuPercent: 15,
      memoryUsedBytes: 3 * 1024 ** 3,
      memoryTotalBytes: 8 * 1024 ** 3,
      at: clock,
    };
    const send = vi.fn(async (_id: string, _report: CloudComputerActivityReport) => undefined);
    const reporter = createCloudActivityReporter({
      instanceId: "inst-mac-1",
      now: () => clock,
      readResources: () => sample,
      trackResourceChanges: true,
      send,
    });

    const flushMicrotasks = async () => {
      await Promise.resolve();
      await Promise.resolve();
    };

    // Initial report lands with resources.
    reporter.noteIdle({ busy: true, idleSince: null, sleepsAt: null, awakeSince });
    await flushMicrotasks();
    expect(send).toHaveBeenCalledTimes(1);

    // Tiny jitter inside same 10% CPU / 5% RAM bucket even after 3 min -> no extra POST.
    clock += 3 * 60_000;
    sample = { ...sample, cpuPercent: 17, at: clock };
    reporter.noteIdle({ busy: true, idleSince: null, sleepsAt: null, awakeSince });
    await flushMicrotasks();
    expect(send).toHaveBeenCalledTimes(1);

    // Large CPU jump after >=2 min triggers one fresh report.
    sample = { ...sample, cpuPercent: 65, at: clock };
    reporter.noteIdle({ busy: true, idleSince: null, sleepsAt: null, awakeSince });
    await flushMicrotasks();
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1]?.[1].resources?.cpuPercent).toBe(65);

    // Immediate next jump within 1 min is throttled by the 2-minute floor.
    clock += 60_000;
    sample = { ...sample, cpuPercent: 95, at: clock };
    reporter.noteIdle({ busy: true, idleSince: null, sleepsAt: null, awakeSince });
    await flushMicrotasks();
    expect(send).toHaveBeenCalledTimes(2);

    // macOS reader computes used bytes from kern.memorystatus_level (60% available -> ~40% used).
    const readMac = createSystemResourceReader({
      now: () => clock,
      platform: "darwin",
      readDarwinLevel: () => 60,
    });
    const macSnap = readMac();
    expect(macSnap).not.toBeNull();
    expect(macSnap!.memoryUsedBytes).toBe(Math.round(macSnap!.memoryTotalBytes * 0.4));
  });
});
