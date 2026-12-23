import { afterEach, expect, it, vi } from "vitest";
import { runMachineHealth } from "./cliCloudHealth";
import { cloudDeleteFreezeRefusal, freezeCloudComputerForSleep, liftCloudSleepFreeze } from "./services/power/cloudDeleteFreeze";

afterEach(() => {
  liftCloudSleepFreeze();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it("waits past an outgoing brain and a read-only resume without issuing another wake", async () => {
  let clock = 0;
  const states = ["asleep", "starting", "running"];
  const wake = vi.fn(() => ({ ok: true }));
  const probe = vi.fn(() => ({ result: { pid: 42, workRefusal: cloudDeleteFreezeRefusal() } }));
  const report = await runMachineHealth({
    kind: "machine-health", machine: "test", source: "cloud-wake", waitMs: 12_000,
  }, {
    now: () => clock,
    unwrap: value => value,
    sleep: async ms => {
      clock += ms;
      if (states.length === 1) freezeCloudComputerForSleep();
      else expect(liftCloudSleepFreeze()).toBe(true);
    },
    request: async (method, params) => {
      if (method === "machines.call") return probe();
      return params.action === "wake" ? wake() : { state: states.shift() ?? "running" };
    },
  });
  expect(report.ready).toBe(true);
  expect(wake).toHaveBeenCalledTimes(1);
  expect(probe).toHaveBeenCalledTimes(2);
});
