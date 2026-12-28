import { describe, expect, it, vi } from "vitest";
import { createProviderReady, waitForSignIn } from "./cloudLaunchSignInWait";

const logger = { info: () => {}, warn: () => {} };

describe("waitForSignIn: waits for initial provider-login sync before showing a sign-in card", () => {
  it("fails a missing Claude route before opening a billable sign-in wait", async () => {
    const show = vi.fn(async () => true);
    const sleep = vi.fn(async () => { throw new Error("unexpected wait"); });
    const outcome = await waitForSignIn({
      logger, providerReady: createProviderReady(async () => []),
    }, "claude", { show, logMeta: {}, route: { cli: true, presetId: "deleted-test-preset" } }, sleep);
    expect(outcome).toMatchObject({ kind: "failed", reasonCode: expect.stringMatching(/^preset-(not-found|unreadable)$/), error: expect.any(String) });
    expect(show).not.toHaveBeenCalled();
    expect(sleep).not.toHaveBeenCalled();
  });

  it("skips the sign-in card when the initial provider-login sync supplies the login", async () => {
    let synced = false;
    const shown: unknown[] = [];
    const started: string[] = [];

    const outcome = await waitForSignIn({
      logger,
      providerReady: async () => (synced ? "ready" : "missing"),
      waitForProviderLoginSync: async () => { synced = true; },
      remoteSignIn: {
        start: async (provider) => { started.push(provider); throw new Error("unexpected sign-in"); },
        status: async () => { throw new Error("unexpected poll"); },
      },
    }, "codex", {
      show: async signIn => { shown.push(signIn); return true; },
      logMeta: { chatId: "chat-1" },
    }, async () => {});
    expect(outcome).toEqual({ kind: "ready", waited: false });
    expect(shown).toHaveLength(0);
    expect(started).toHaveLength(0);
  });

  it("lets a saved API connection's launch go on when no project has bound the account's connections yet", async () => {
    const outcome = await waitForSignIn({
      logger,
      providerReady: createProviderReady(async () => [], {}),
      waitForProviderLoginSync: async () => { throw new Error("unexpected wait"); },
    }, "opencode", { show: async () => { throw new Error("unexpected sign-in"); }, logMeta: {} }, async () => {},
    "opencode/daex-11111111-1111-4111-8111-111111111111/gpt-4o");
    expect(outcome).toEqual({ kind: "ready", waited: false });
  });

  it("resumes a Grok launch when its newly saved login cannot be probed", async () => {
    const outcome = await waitForSignIn({
      logger,
      providerReady: async (_provider, options) => options?.fresh ? "missing" : "unknown",
    }, "grok", { show: async () => true, logMeta: {} }, vi.fn().mockResolvedValueOnce(undefined).mockRejectedValue(new Error("unexpected second poll")));
    expect(outcome).toEqual({ kind: "ready", waited: true });
  });

  it.each([
    ["claude", "missing"], ["claude", "unknown"], ["claude", "failed"], ["codex", "missing"], ["codex", "unknown"],
  ] as const)("%s waits for a native terminal login after a %s first probe", async (provider, first) => {
    const shown: unknown[] = [];
    let checks = 0;
    const isCancelled = vi.fn(async () => false);
    const now = vi.spyOn(Date, "now").mockReturnValue(0);
    let elapsed = 0;

    const outcome = await waitForSignIn(
      {
        logger,
        providerReady: async () => {
          if (++checks > 1) return checks >= 8 ? "ready" : "unknown";
          if (first === "failed") throw new Error("Probe unavailable");
          return first;
        },
        ...(provider === "claude" ? { waitForProviderLoginSync: async () => { throw new Error("Unexpected login sync"); } } : {}),
      },
      provider,
      {
        show: async (signIn) => {
          shown.push(signIn);
          return true;
        },
        isCancelled,
        logMeta: { chatId: "chat-2" }, route: { instanceId: `${provider}-2` },
      },
      async (ms) => {
        elapsed += ms;
        now.mockReturnValue(elapsed);
      },
    ).finally(() => now.mockRestore());

    expect(elapsed).toBe(14_000);
    expect(isCancelled).toHaveBeenCalledTimes(1);

    expect(outcome).toEqual({ kind: "ready", waited: true });
    expect(shown).toEqual([expect.objectContaining({ kind: "terminal", provider, providerInstanceId: `${provider}-2`, jobId: null, url: null, needsPastedCode: false })]);
  });
});
