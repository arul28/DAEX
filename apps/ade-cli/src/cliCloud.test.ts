import { afterEach, expect, it, vi } from "vitest";
import { followCloudMake } from "./cliCloud";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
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
