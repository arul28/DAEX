import { afterEach, describe, expect, it, vi } from "vitest";
import type { DaexVoiceUsageReportArgs } from "../../../shared/types";
import { createDaexVoiceMainService } from "./daexVoiceMainService";

const store = vi.hoisted(() => ({ key: null as string | null }));
vi.mock("../ai/apiKeyStore", () => ({
  getApiCredentialKey: () => store.key,
  getApiCredentialSummary: () => null,
  removeApiCredential: () => {},
  storeApiCredential: () => {},
}));

type Account = { userId: string; token: string } | null;
type Sent = { path: string; bearer: string | null };

function createHarness(answer: (path: string) => Response | Promise<Response> = () => Response.json({ ok: true })) {
  const state = { account: { userId: "first", token: "first-old" } as Account };
  const sent: Sent[] = [];
  const service = createDaexVoiceMainService({
    getDirectoryBaseUrl: () => "https://directory.example",
    getAccountToken: async () => state.account?.token ?? null,
    getAccountUserId: () => state.account?.userId ?? null,
    isSignedIn: () => state.account !== null,
    getMachineKey: () => null,
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    fetchImpl: (async (input: string, init: RequestInit) => {
      const path = new URL(input).pathname;
      sent.push({ path, bearer: new Headers(init.headers).get("authorization") });
      return path === "/voice/session"
        ? Response.json({ interactionId: "call-1", authToken: "auth_tokens/abc", expiresAt: "" })
        : await answer(path);
    }) as typeof fetch,
  });
  const startCall = () => service.mintSession({ systemInstruction: "", tools: [], voice: "Fola" });
  const reportUsage = () => service.reportUsage({
    source: "daex", engine: "daex", interactionId: "call-1", durationSeconds: 4, lookupCount: 0, handoffCount: 0,
    inputAudioTokens: 0, inputVideoTokens: 0, inputTextTokens: 0, cachedInputTokens: 0, outputAudioTokens: 0, outputTextTokens: 0,
  } as DaexVoiceUsageReportArgs);
  return { service, state, sent, startCall, reportUsage };
}

afterEach(() => {
  store.key = null;
  vi.useRealTimers();
});

/** Who is signed in when the call ends, and the token that must settle it. */
const HANG_UPS: Array<[string, Account, string]> = [
  ["still signed in with a newer token", { userId: "first", token: "first-new" }, "Bearer first-new"],
  ["signed out", null, "Bearer first-old"],
  ["another account", { userId: "second", token: "second" }, "Bearer first-old"],
];

describe("createDaexVoiceMainService", () => {
  it.each(HANG_UPS)("settles a call as the account that started it: %s", async (_name, accountAtHangup, bearer) => {
    const { service, state, sent, startCall, reportUsage } = createHarness();
    expect((await startCall()).ok).toBe(true);
    state.account = accountAtHangup;
    await service.revokeToken({ interactionId: "call-1", authToken: `auth_tokens/${"a".repeat(32)}`, source: "daex" });
    await reportUsage();
    expect(sent.slice(1)).toEqual([{ path: "/voice/revoke", bearer }, { path: "/voice/usage", bearer }]);
  });

  it("retries /voice/revoke on transient 503 with the call's original account token", async () => {
    vi.useFakeTimers();
    let revokeAttempts = 0;
    const { service, state, sent, startCall } = createHarness((path) => {
      if (path === "/voice/revoke") {
        revokeAttempts += 1;
        return revokeAttempts === 1 ? Response.json({ error: "unavailable" }, { status: 503 }) : Response.json({ ok: true });
      }
      return Response.json({ ok: true });
    });
    expect((await startCall()).ok).toBe(true);
    state.account = null;
    const done = service.revokeToken({ interactionId: "call-1", authToken: `auth_tokens/${"a".repeat(32)}`, source: "daex" });
    await vi.advanceTimersByTimeAsync(500);
    await done;
    expect(sent.slice(1)).toEqual([
      { path: "/voice/revoke", bearer: "Bearer first-old" },
      { path: "/voice/revoke", bearer: "Bearer first-old" },
    ]);
  });

  it("holds a sign-out until the live call has revoked and reported its usage, and no longer than three seconds", async () => {
    vi.useFakeTimers();
    let releaseRevoke = (): void => {};
    const { service, startCall, reportUsage } = createHarness((path) => {
      if (path === "/voice/revoke") {
        return new Promise<Response>((resolve) => {
          releaseRevoke = () => resolve(Response.json({ ok: true }));
        });
      }
      return Response.json({ ok: true });
    });
    await startCall();
    const order: string[] = [];
    const signOut = service.endCallsBeforeSignOut(() => {
      order.push("hang up");
      void service.revokeToken({ interactionId: "call-1", authToken: `auth_tokens/${"a".repeat(32)}`, source: "daex" })
        .then(() => order.push("revoked"));
      void reportUsage().then(() => order.push("reported"));
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(order).toEqual(["hang up", "reported"]);
    releaseRevoke();
    await signOut;
    expect(order).toEqual(["hang up", "reported", "revoked"]);

    await startCall();
    const stuck = service.endCallsBeforeSignOut(() => {}).then(() => order.push("gave up"));
    await vi.advanceTimersByTimeAsync(3_000);
    await stuck;
    expect(order).toContain("gave up");
  });

  it("does not call a paying customer Free when the plan cannot be read", async () => {
    let online = false;
    const { service, state } = createHarness(() => {
      if (!online) throw new TypeError("fetch failed");
      return Response.json({ eligible: true, planId: "pro", configured: true, capped: false });
    });
    expect(await service.getStatus()).toMatchObject({ signedIn: true, unknown: true });
    online = true;
    expect(await service.getStatus()).toMatchObject({ planId: "pro", eligible: true });
    online = false;
    const kept = await service.getStatus({ forceRefresh: true });
    expect(kept).toMatchObject({ planId: "pro", eligible: true, unknown: true });
    state.account = { userId: "second", token: "second" };
    expect(await service.getStatus({ forceRefresh: true })).toMatchObject({ unknown: true, eligible: false });
  });
});
