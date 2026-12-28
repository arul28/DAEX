import { describe, expect, it } from "vitest";
import { createAccountAppTokenClient, type AccountAppTokenStore } from "./accountAppTokenClient";

/**
 * The account App token client. The account directory is faked at the
 * network boundary (`fetchImpl`); the cache lives in memory.
 */
describe("account App token client", () => {
  it("never hands a token that was asked for one ADE account to a caller after a switch to another", async () => {
    let accountUserId = "user_a";
    const pending: Array<{ account: string; answer: () => void }> = [];
    let arrived: () => void = () => undefined;
    /** Resolves when the next request reaches the fake directory. */
    const nextRequest = () => new Promise<void>((resolve) => {
      arrived = resolve;
    });
    const client = createAccountAppTokenClient({
      // Each request waits until the test answers it, with the token of the
      // account whose bearer it carried.
      fetchImpl: (async (_input: unknown, init?: RequestInit) => {
        const account = String(new Headers(init?.headers).get("authorization")).replace("Bearer bearer-", "");
        return await new Promise<Response>((resolve) => {
          queueMicrotask(arrived);
          pending.push({
            account,
            answer: () => resolve(Response.json({
              accessToken: `ghu_token_of_${account}`,
              useForSec: 3600,
              expiresAt: Date.now() + 3_600_000,
              githubLogin: `login-${account}`,
              githubUserId: 1,
              generation: 1,
            })),
          });
        });
      }) as typeof fetch,
      getAccountAccessToken: async () => `bearer-${accountUserId}`,
      getAccountUserId: () => accountUserId,
      getDirectoryBaseUrl: () => "https://directory.test",
      store: null,
      holderId: "test",
      clientKind: "desktop",
    });

    const firstRequest = nextRequest();
    const askedByA = client.getToken();
    await firstRequest;
    expect(pending).toHaveLength(1);
    // The person switches to account B while A's request is still out.
    accountUserId = "user_b";
    const secondRequest = nextRequest();
    const askedByB = client.getToken();
    pending[0]!.answer();

    const answerToA = await askedByA;
    expect(answerToA.ok).toBe(false);
    await secondRequest;
    expect(pending).toHaveLength(2);
    expect(pending[1]!.account).toBe("user_b");
    pending[1]!.answer();
    const answerToB = await askedByB;
    expect(answerToB).toMatchObject({ ok: true, token: "ghu_token_of_user_b" });
    expect(JSON.stringify([answerToA, answerToB])).not.toContain("ghu_token_of_user_a");
  });

  function withStore(name: string, firstError?: Error, initial: string | null = null,
    hooks?: { onRequest?: () => Promise<void>; onReceived?: () => void }) {
    let value = initial;
    let locks = 0;
    let requests = 0;
    let polls = 0;
    const warnings: unknown[] = [];
    const store: AccountAppTokenStore = {
      identity: () => name,
      read: () => value,
      update(mutator) {
        locks++;
        if (locks === 1 && firstError) throw firstError;
        const next = mutator(value);
        if (next !== undefined) value = next;
      },
      async updateAsync(mutator) { this.update(mutator); },
    };
    const client = createAccountAppTokenClient({
      store,
      holderId: "local",
      clientKind: "desktop",
      getAccountAccessToken: async () => "test-bearer",
      getAccountUserId: () => "account",
      getDirectoryBaseUrl: () => name === "unconfigured" ? null : "https://directory.test",
      now: () => 1_000_000,
      sleep: async () => { polls++; },
      logger: {
        warn: (event, data) => warnings.push({ event, data }),
        info: (event) => { if (event === "github.account_app_token_received") hooks?.onReceived?.(); },
      },
      fetchImpl: async () => {
        requests++;
        if (hooks?.onRequest) await hooks.onRequest();
        return name === "negative"
          ? Response.json({ error: { code: "not_connected" } }, { status: 404 })
          : Response.json({ accessToken: "replacement", useForSec: 3600 });
      },
    });
    return { client, store, warnings, counts: () => ({ locks, requests, polls }) };
  }

  const timeout = () => Object.assign(new Error("store busy"), { name: "CredentialFileLockTimeoutError" });

  it.each(["positive", "negative"])("shares a %s answer without waiting on the same timed-out lock again", async (name) => {
    const { client, warnings, counts } = withStore(name, timeout());
    const expected = name === "positive" ? { ok: true, token: "replacement" } : { ok: false, state: "not_connected" };
    const answers = await Promise.all([client.getToken(), client.getToken()]);
    expect(answers).toMatchObject([expected, expected]);
    expect(counts()).toMatchObject({ locks: 1, requests: 1 });
    expect(warnings).toEqual([{ event: "github.account_app_cache_write_failed", data: { error: "store busy" } }]);
    expect(client.peek().state).toBe("unknown");

    // Once the lock clears, both token caching and negative backoff resume.
    await expect(client.getToken()).resolves.toMatchObject(expected);
    await expect(client.getToken()).resolves.toMatchObject(expected);
    expect(counts().requests).toBe(2);
    expect(client.peek().state).toBe(name === "positive" ? "active" : "not_connected");
  });

  it.each(["request", "receipt"])("persists a shared answer once when refresh joins at %s", async (when) => {
    let release!: () => void;
    let arrived!: () => void;
    const waiting = new Promise<void>((resolve) => { release = resolve; });
    const started = new Promise<void>((resolve) => { arrived = resolve; });
    const forced: Promise<unknown>[] = [];
    const { client, counts, warnings } = withStore(when, timeout(), null, {
      onRequest: () => { arrived(); return waiting; },
      onReceived: () => { if (when === "receipt") join(); },
    });
    function join() {
      forced.push(client.getToken({ force: true }), client.getToken({ force: true }));
    }
    const ordinary = client.getToken();
    await started;
    if (when === "request") join();
    release();
    const expected = { ok: true, token: "replacement" };
    await expect(ordinary).resolves.toMatchObject(expected);
    expect(await Promise.all(forced)).toMatchObject([expected, expected]);
    expect(counts()).toMatchObject({ requests: 1, locks: 2 });
    expect(client.peek().usableToken).toBe("replacement");
    expect(warnings).toHaveLength(when === "receipt" ? 1 : 0);
  });

  it.each(["rejected", "forced", "other error"])("still attempts the cache write after a failed lease (%s)", async (name) => {
    const rejected = name === "rejected";
    const { client, counts } = withStore(name, name === "other error" ? new Error("store busy") : timeout(),
      rejected ? JSON.stringify({
        v: 1, accountUserId: "account", state: "active", accessToken: "old", useUntilEpochMs: 2_000_000,
      }) : null);
    await expect(client.getToken({ afterRejected: rejected ? "old" : null, force: name === "forced" }))
      .resolves.toMatchObject({ ok: true, token: "replacement" });
    expect(counts().locks).toBe(2);
    expect(client.peek().usableToken).toBe("replacement");
  });

  it("releases an acquired lease even when no request could be made", async () => {
    const { client, store } = withStore("unconfigured");
    await expect(client.getToken()).resolves.toMatchObject({ ok: false, reason: "no_directory" });
    expect(JSON.parse(store.read()!)).not.toHaveProperty("fetchLeaseHolder");
  });

  it("preserves a slow peer's lease without taking a release lock", async () => {
    const { client, counts, store } = withStore("peer", undefined, JSON.stringify({
      v: 1, accountUserId: "account", state: "unavailable", fetchLeaseHolder: "peer", fetchLeaseUntil: 1_020_000,
    }));
    await expect(client.getToken()).resolves.toMatchObject({ ok: true, token: "replacement" });
    expect(counts().polls).toBeGreaterThan(0);
    expect(counts().locks).toBe(counts().polls + 2); // Initial attempt, polls and one write.
    expect(JSON.parse(store.read()!)).toMatchObject({ fetchLeaseHolder: "peer", accessToken: "replacement" });
  });
});
