import { afterEach, expect, it, vi } from "vitest";
import { followCloudMake } from "./cliCloud";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

it("returns a pollable job to JSON and MCP and shows the link before a waiting terminal polls", async () => {
  vi.useFakeTimers();
  const stderr = vi.spyOn(process.stderr, "write").mockReturnValue(true);
  const job = { requestId: "req", status: "needs_approval", approvalUrl: "https://example.test/device?user_code=A" };
  const initial = { domain: "cloud", action: "copy", result: job };
  const poll = vi.fn(async () => ({ structuredContent: {
    domain: "cloud", action: "make_status", result: { requestId: "req", done: true, result: { instanceId: "new" } },
  } }));
  await expect(followCloudMake(initial, { wait: false, json: true }, poll)).resolves.toEqual(initial);
  vi.stubEnv("ADE_REMOTE_MCP_CONNECTION_ID", "mcp");
  await expect(followCloudMake(initial, { wait: true, json: false }, poll)).resolves.toEqual(initial);
  vi.stubEnv("ADE_REMOTE_MCP_CONNECTION_ID", "");
  const terminal = followCloudMake(initial, { wait: true, json: false }, poll);
  expect(stderr).toHaveBeenCalledWith(expect.stringContaining(job.approvalUrl));
  expect(poll).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(2_000);
  await expect(terminal).resolves.toEqual({ instanceId: "new" });
  expect(poll).toHaveBeenCalledWith("req");
});
