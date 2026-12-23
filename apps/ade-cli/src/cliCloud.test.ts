import { afterEach, expect, it, vi } from "vitest";
import { followCloudMake } from "./cliCloud";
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

const job = { requestId: "req", status: "needs_approval", approvalUrl: "https://example.test/device?user_code=A" };
const initial = { domain: "cloud", action: "copy", result: job };

it("returns a pollable job immediately to JSON and MCP callers", async () => {
  const poll = vi.fn();
  await expect(followCloudMake(initial, { wait: false, json: true }, poll)).resolves.toEqual(initial);
  vi.stubEnv("ADE_REMOTE_MCP_CONNECTION_ID", "mcp");
  await expect(followCloudMake(initial, { wait: true, json: false }, poll)).resolves.toEqual(initial);
  expect(poll).not.toHaveBeenCalled();
});

it("shows the link before polling and unwraps the completed make", async () => {
  vi.useFakeTimers();
  const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  const poll = vi.fn(async () => ({ structuredContent: {
    domain: "cloud", action: "make_status", result: { requestId: "req", done: true, result: { instanceId: "new" } },
  } }));
  vi.stubEnv("ADE_REMOTE_MCP_CONNECTION_ID", "");
  const terminal = followCloudMake(initial, { wait: true, json: false }, poll);
  expect(stderr).toHaveBeenCalledWith(expect.stringContaining(job.approvalUrl));
  expect(poll).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(2_000);
  await expect(terminal).resolves.toEqual({ instanceId: "new" });
  expect(poll).toHaveBeenCalledWith("req");
});

it("stops polling after rejection and reports the job failure", async () => {
  vi.useFakeTimers();
  vi.stubEnv("ADE_REMOTE_MCP_CONNECTION_ID", "");
  vi.spyOn(process.stderr, "write").mockReturnValue(true);
  const poll = vi.fn(async () => ({ requestId: "req", done: true, error: "Owner declined" }));
  const rejected = expect(followCloudMake(initial, { wait: true, json: false }, poll)).rejects.toThrow("Owner declined");
  await vi.advanceTimersByTimeAsync(2_000);
  await rejected;
  expect(poll).toHaveBeenCalledTimes(1);
});
