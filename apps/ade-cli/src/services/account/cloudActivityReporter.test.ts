import { describe, expect, it, vi } from "vitest";
import type { CloudComputerActivityReport, CloudComputerResourcesReport } from "../../../../account-directory/src/cloud/contract";
import { createCloudActivityReporter } from "./cloudActivityReporter";

describe("createCloudActivityReporter resources telemetry", () => {
  it("piggybacks resources on Linux without triggering extra requests when only CPU/RAM changes", async () => {
    let clock = 1_700_000_000_000;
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

    reporter.noteIdle({ busy: true, idleSince: null, sleepsAt: null, awakeSince: clock - 60_000 });
    await Promise.resolve();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.resources).toEqual(sample);

    // Big CPU/RAM jump 5 minutes later with no activity state change -> zero extra POST on Linux.
    clock += 5 * 60_000;
    sample = { cpuPercent: 85, memoryUsedBytes: 6 * 1024 ** 3, memoryTotalBytes: 8 * 1024 ** 3, at: clock };
    reporter.noteIdle({ busy: true, idleSince: null, sleepsAt: null, awakeSince: clock - 6 * 60_000 });
    await Promise.resolve();
    expect(sent).toHaveLength(1);
  });

  it("rate-limits quantized CPU/RAM updates on Cloud Mac", async () => {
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
  });
});
