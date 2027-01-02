import { describe, expect, it, vi } from "vitest";
import { CLOUD_SIGN_IN_CODE_REFUSED, CLOUD_SIGN_IN_CODE_RETRY } from "../../../../account-directory/src/cloud/contract";
import type { AntigravitySignInState } from "../../../../desktop/src/shared/types/config";
import { createRemoteProviderSignIn } from "./remoteProviderSignIn";

const url = "https://accounts.google.com/o/oauth2/auth";
const flowId = "google-flow";
const jobId = "a_" + flowId;
function fixture() {
  const flow: AntigravitySignInState = {
    flowId, method: "oauth-personal", transport: "paste", phase: "waiting", authorizationUrl: url,
    acceptsCallbackUrl: true, licensePickerUrl: null, recordedMethod: null,
    signedIn: false, message: null, expiresAt: null, agentPlatform: { project: null, location: null },
  };
  const runner = {
    startOrJoinAntigravityPasteSignIn: vi.fn(async () => ({ flow, joined: true })),
    getAntigravitySignInState: vi.fn(async () => flow),
    completeAntigravitySignIn: vi.fn(async () => ({ ...flow, acceptsCallbackUrl: false })),
    cancelAntigravitySignIn: vi.fn(async () => flow),
  };
  const sleep = vi.fn(async (_ms: number) => {});
  const remote = createRemoteProviderSignIn({
    agentClis: async () => { throw new Error("Unexpected generic runner"); },
    antigravity: async () => runner, sleep,
  });
  return { remote, flow, runner, sleep };
}

it("returns the Grok Build approval link without waiting for a separate code", async () => {
  const link = "https://cursor.com/api/auth/login";
  const start = vi.fn(async () => ({ loginId: "build", state: "running" as const, url: link, awaitingCode: false }));
  const remote = createRemoteProviderSignIn({
    agentClis: async () => ({ start, status: vi.fn(), submitCode: vi.fn() }),
    antigravity: async () => { throw new Error("Unexpected Antigravity runner"); },
    sleep: async () => { throw new Error("Grok Build already supplied its link"); },
  });
  expect(await remote.start("grok")).toMatchObject({ state: "pending", url: link, userCode: null });
  expect(start).toHaveBeenCalledWith({ provider: "grok", deviceAuth: true });
});

describe("Antigravity remote sign-in", () => {
  it("waits for the paste link, isolates jobs across replacements and cancels by flow id", async () => {
    const { remote, runner, flow } = fixture();
    runner.startOrJoinAntigravityPasteSignIn.mockResolvedValueOnce({ flow: { ...flow, phase: "starting", authorizationUrl: null }, joined: false });
    expect(await remote.start("antigravity", { timeoutMs: 120_000 })).toMatchObject({
      jobId, state: "running", url, userCode: null, needsPastedCode: true,
    });
    expect(runner.startOrJoinAntigravityPasteSignIn).toHaveBeenCalledWith(120_000);
    flow.phase = "cancelled";
    flow.message = "Cancelled";
    expect(await remote.status(jobId)).toMatchObject({ state: "failed", reason: "Cancelled" });
    flow.flowId = "replacement";
    flow.phase = "waiting";
    for (const result of [await remote.status(jobId), await remote.submitCode(jobId, "old-code")]) {
      expect(result).toMatchObject({ state: "failed", url: null, needsPastedCode: false, reason: expect.stringMatching(/no longer running/) });
    }
    expect(runner.completeAntigravitySignIn).not.toHaveBeenCalled();
    await remote.cancel(jobId);
    expect(runner.cancelAntigravitySignIn).toHaveBeenCalledWith({ flowId });
  });

  it("shares one paste link across simultaneous starts and stops only after the final waiter", async () => {
    const { runner, remote, flow } = fixture();
    runner.startOrJoinAntigravityPasteSignIn.mockResolvedValueOnce({ flow: { ...flow, phase: "starting", authorizationUrl: null }, joined: false });
    const jobs = await Promise.all([remote.start("antigravity"), remote.start("antigravity")]);
    expect(jobs[0]).toMatchObject({ jobId, url, state: "running" });
    expect(jobs[1]).toEqual(jobs[0]);
    expect(await remote.start("antigravity")).toEqual(jobs[0]);
    expect(runner.startOrJoinAntigravityPasteSignIn).toHaveBeenCalledTimes(2);
    await remote.cancel(jobId);
    await remote.cancel(jobId);
    expect(runner.cancelAntigravitySignIn).not.toHaveBeenCalled();
    await remote.cancel(jobId);
    expect(runner.cancelAntigravitySignIn).toHaveBeenCalledOnce();
  });

  it("releases a retried start with one cancel after the original response was lost", async () => {
    const { runner, remote, flow } = fixture();
    runner.startOrJoinAntigravityPasteSignIn.mockResolvedValueOnce({ flow: { ...flow, phase: "starting", authorizationUrl: null }, joined: false });
    const waiterId = "launch-1";
    await remote.start("antigravity", { waiterId });
    const retry = await remote.start("antigravity", { waiterId });
    expect(runner.startOrJoinAntigravityPasteSignIn).toHaveBeenCalledTimes(2);
    await remote.cancel(retry.jobId, waiterId);
    expect(runner.cancelAntigravitySignIn).toHaveBeenCalledOnce();
    expect(runner.cancelAntigravitySignIn).toHaveBeenCalledWith({ flowId });
  });

  it("joins a paste flow owned by Settings without replacing or cancelling it", async () => {
    const { runner, remote } = fixture();
    expect(await remote.start("antigravity")).toMatchObject({ jobId, url, state: "running" });
    await remote.cancel(jobId);
    expect(runner.getAntigravitySignInState).not.toHaveBeenCalled();
    expect(runner.cancelAntigravitySignIn).not.toHaveBeenCalled();
  });

  it("waits after stdin delivery until verification before acknowledging a code", async () => {
    const { remote, runner, flow, sleep } = fixture();
    sleep.mockImplementationOnce(async () => { flow.acceptsCallbackUrl = false; })
      .mockImplementationOnce(async () => { flow.phase = "verifying"; });
    expect(await remote.submitCode(jobId, " GoogleCode1234 ")).toMatchObject({
      state: "verifying", verdict: "accepted", codeSent: true, needsPastedCode: false,
    });
    expect(runner.completeAntigravitySignIn).toHaveBeenCalledWith({ flowId, callbackUrl: "GoogleCode1234" });
    flow.phase = "succeeded";
    expect(await remote.status(jobId)).toMatchObject({ state: "done", url: null });
  });

  it("returns a refusal for validation, expiry or Google rejection without echoing the code", async () => {
    const { remote, runner, flow, sleep } = fixture();
    const refused = { state: "failed", verdict: "refused", reason: CLOUD_SIGN_IN_CODE_REFUSED };
    runner.completeAntigravitySignIn.mockRejectedValueOnce(new Error("Paste the code."));
    expect(await remote.submitCode(jobId, "bad")).toMatchObject({
      state: "running", verdict: "refused", reason: CLOUD_SIGN_IN_CODE_RETRY, needsPastedCode: true, url,
    });
    sleep.mockImplementationOnce(async () => {
      flow.phase = "failed";
      flow.message = "Google did not accept that code.";
    });
    expect(await remote.submitCode(jobId, "GoogleCode1234")).toMatchObject(refused);
    flow.message = "Google sign-in expired.";
    expect(await remote.submitCode(jobId, "old")).toMatchObject(refused);
  });

  it("leaves a slow code pending at the verdict deadline", async () => {
    const { remote, flow, sleep } = fixture();
    let now = 1_000;
    const clock = vi.spyOn(Date, "now").mockImplementation(() => now);
    try {
      sleep.mockImplementation(async ms => { now += ms; flow.acceptsCallbackUrl = false; });
      expect(await remote.submitCode(jobId, "GoogleCode1234")).toMatchObject({ state: "running", codeSent: true, verdict: null });
      expect(now).toBe(7_000);
    } finally {
      clock.mockRestore();
    }
  });
});
