import { describe, expect, it, vi } from "vitest";
import { AccountRefreshUnavailableError } from "./accountAuthService";
import { accountTokenFingerprint, getBrokeredAccountToken } from "./brokeredAccountToken";
import {
  createCliRefreshBroker,
  type CliRefreshBrokerClient,
} from "./cliRefreshBroker";
import { createAccountRefreshBroker } from "./accountRefreshBroker";

function fakeClient(
  handle: (method: string, params?: unknown) => Promise<unknown>,
): CliRefreshBrokerClient & { closed: number } {
  return {
    closed: 0,
    request: (method: string, params?: unknown) =>
      handle(method, params) as Promise<never>,
    close() {
      this.closed += 1;
    },
  } as CliRefreshBrokerClient & { closed: number };
}

describe("createCliRefreshBroker", () => {
  it("returns the brain's token and forwards forceRefresh only with the refused token", async () => {
    const calls: unknown[] = [];
    const broker = await createCliRefreshBroker({
      connect: async () =>
        fakeClient(async (method, params) => {
          calls.push({ method, params });
          return { domain: "account", action: "getToken", result: " brain-token " };
        }),
    });
    expect(broker).not.toBeNull();
    await expect(
      broker!.getAccessToken({ forceRefresh: true }),
    ).resolves.toBe("brain-token");
    // The probe connect plus the refresh connect; only the refresh call is RPC.
    expect(calls).toEqual([
      {
        method: "account.call",
        params: { action: "getToken", args: {} },
      },
    ]);
    expect(JSON.stringify(calls)).not.toContain("forceRefresh");

    // Refused by the relay: the brain is asked to replace exactly that token,
    // named by fingerprint. The token itself never travels back.
    calls.length = 0;
    await broker!.getAccessToken({ forceRefresh: true, rejectedToken: "refused-token" });
    expect(calls).toEqual([
      {
        method: "account.call",
        params: {
          action: "getToken",
          args: { forceRefresh: true, rejectedTokenSha256: accountTokenFingerprint("refused-token") },
        },
      },
    ]);
    expect(JSON.stringify(calls)).not.toContain("refused-token");
  });

  it("returns null per request when no brain is reachable, so the service keeps its local exchange", async () => {
    const broker = await createCliRefreshBroker({ connect: async () => null });
    await expect(broker.getAccessToken({ forceRefresh: false })).resolves.toBeNull();

    const refusedBroker = await createCliRefreshBroker({
      connect: async () => {
        throw new Error("connect ECONNREFUSED");
      },
    });
    await expect(refusedBroker.getAccessToken({ forceRefresh: false })).resolves.toBeNull();
  });

  it("notices a brain that starts after broker installation", async () => {
    let listening = false;
    const broker = await createCliRefreshBroker({
      connect: async () => {
        if (!listening) return null;
        return fakeClient(async () => ({
          domain: "account",
          action: "getToken",
          result: "token-after-start",
        }));
      },
    });

    await expect(broker.getAccessToken({ forceRefresh: false })).resolves.toBeNull();
    listening = true;
    await expect(broker.getAccessToken({ forceRefresh: false })).resolves.toBe("token-after-start");
  });

  it("maps a brain-side failure to transient unavailability, not a dead session", async () => {
    const broker = await createCliRefreshBroker({
      connect: async () =>
        fakeClient(async () => {
          throw new Error("account.getToken failed: brain is busy");
        }),
    });
    const error = await broker!
      .getAccessToken({ forceRefresh: false })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(AccountRefreshUnavailableError);
    expect((error as AccountRefreshUnavailableError).transient).toBe(true);
    expect(String((error as Error).message)).not.toContain("brain is busy");
  });

  it("treats an empty or unreadable brain answer as unavailable", async () => {
    const broker = await createCliRefreshBroker({
      connect: async () =>
        fakeClient(async () => ({ domain: "account", action: "getToken", result: "   " })),
    });
    await expect(broker!.getAccessToken({ forceRefresh: false })).rejects.toBeInstanceOf(
      AccountRefreshUnavailableError,
    );
  });

  it("reports unavailable — never a local exchange — when the brain goes away mid-session", async () => {
    let first = true;
    const broker = await createCliRefreshBroker({
      connect: async () => {
        if (first) {
          first = false;
          return fakeClient(async () => ({ result: "unused" }));
        }
        return null;
      },
    });
    expect(broker).not.toBeNull();
    await expect(broker!.getAccessToken({ forceRefresh: false })).rejects.toBeInstanceOf(
      AccountRefreshUnavailableError,
    );
  });

  it("closes every connection it opens", async () => {
    const opened: Array<CliRefreshBrokerClient & { closed: number }> = [];
    const broker = await createCliRefreshBroker({
      connect: async () => {
        const client = fakeClient(async () => ({
          domain: "account",
          action: "getToken",
          result: "token",
        }));
        opened.push(client);
        return client;
      },
    });
    await broker!.getAccessToken({ forceRefresh: false });
    expect(opened).toHaveLength(2);
    expect(opened.every((client) => client.closed === 1)).toBe(true);
  });
});

describe("account refresh broker policy", () => {
  it("unwraps and trims a token, forwarding a forced refresh only with a refused token", async () => {
    const requestToken = vi.fn(async () => ({
      domain: "account",
      action: "getToken",
      result: "  token-from-brain  ",
    }));
    const broker = createAccountRefreshBroker({ requestToken });

    await expect(broker.getAccessToken({ forceRefresh: true })).resolves.toBe("token-from-brain");
    expect(requestToken).toHaveBeenCalledWith(undefined);
  });

  it("returns null when the transport probe cannot reach the brain", async () => {
    const requestToken = vi.fn(async () => "must-not-run");
    const broker = createAccountRefreshBroker({
      isReachable: async () => false,
      requestToken,
    });

    await expect(broker.getAccessToken({ forceRefresh: false })).resolves.toBeNull();
    expect(requestToken).not.toHaveBeenCalled();
  });

  it("maps transport and empty-token failures to transient unavailability", async () => {
    const broker = createAccountRefreshBroker({
      requestToken: async () => {
        throw new Error("socket closed");
      },
    });
    await expect(broker.getAccessToken({ forceRefresh: false })).rejects.toMatchObject({
      name: "AccountRefreshUnavailableError",
      transient: true,
    });

    const empty = createAccountRefreshBroker({ requestToken: async () => "  " });
    await expect(empty.getAccessToken({ forceRefresh: false })).rejects.toBeInstanceOf(
      AccountRefreshUnavailableError,
    );
  });
});

/**
 * The brain's half: after an account removal the relay refuses every older
 * token, and only the brain may refresh. It must replace a refused token once,
 * not hand the same one back (every retry failed) and not rotate per caller.
 */
describe("getBrokeredAccountToken", () => {
  function brainService(initial: string) {
    let current = initial;
    let rotations = 0;
    return {
      get rotations() { return rotations; },
      signInAs(token: string) { current = token; },
      getAccessToken: vi.fn(async (options?: { forceRefresh?: boolean }) => {
        if (options?.forceRefresh) {
          rotations += 1;
          current = `fresh-${rotations}`;
        }
        return current;
      }),
    };
  }

  it("refreshes a refused current token once, shares it, and rate-limits repeat refusals", async () => {
    let clock = 1_000_000;
    const now = () => clock;
    const service = brainService("stale");
    const refused = { forceRefresh: true, rejectedTokenSha256: accountTokenFingerprint("stale") };

    // Two processes refused at once: one rotation, both get the new token.
    const [a, b] = await Promise.all([
      getBrokeredAccountToken(service, refused, now),
      getBrokeredAccountToken(service, refused, now),
    ]);
    expect([a, b]).toEqual(["fresh-1", "fresh-1"]);
    expect(service.rotations).toBe(1);

    // A late caller still naming the replaced token gets the current one.
    await expect(getBrokeredAccountToken(service, refused, now)).resolves.toBe("fresh-1");
    // A plain ask never rotates.
    await expect(getBrokeredAccountToken(service, undefined, now)).resolves.toBe("fresh-1");

    // The relay refuses the fresh token too: no rotation inside the floor...
    const refusedFresh = { forceRefresh: true, rejectedTokenSha256: accountTokenFingerprint("fresh-1") };
    await expect(getBrokeredAccountToken(service, refusedFresh, now)).resolves.toBe("fresh-1");
    expect(service.rotations).toBe(1);
    // An account switch inside the floor: the answer is the token current
    // now, never the earlier session's refresh result.
    service.signInAs("other-account");
    const refusedOther = { forceRefresh: true, rejectedTokenSha256: accountTokenFingerprint("other-account") };
    await expect(getBrokeredAccountToken(service, refusedOther, now)).resolves.toBe("other-account");
    service.signInAs("fresh-1");
    // ...and one more rotation once the floor has passed.
    clock += 30_001;
    await expect(getBrokeredAccountToken(service, refusedFresh, now)).resolves.toBe("fresh-2");
    expect(service.rotations).toBe(2);
  });
});
