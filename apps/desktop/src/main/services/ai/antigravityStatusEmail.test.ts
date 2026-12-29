/**
 * The Antigravity account name from `agy login --status`: which login an
 * answer belongs to, and when open pages hear about it. Answers race with
 * sign-ins and sign-outs here (a generation bump), and a status read only
 * waits a moment for agy.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ReapedCommandResult } from "../shared/runReapedCommand";

type Deferred = { resolve: (result: ReapedCommandResult) => void };

const mockState = vi.hoisted(() => ({
  generation: 1,
  itemAt: null as number | null,
  method: "oauth-personal",
  fingerprint: null as string | null,
  unlock: "unlocked",
  calls: [] as Deferred[],
  notify: vi.fn(),
}));

vi.mock("../shared/runReapedCommand", () => ({
  runReapedCommand: () => new Promise<ReapedCommandResult>((resolve) => mockState.calls.push({ resolve })),
}));
vi.mock("./acpExecutables", () => ({
  resolveAcpExecutable: () => ({ source: "pinned", path: "/tools/agy", args: [] }),
}));
vi.mock("./providerLoginChanged", () => ({ noteProviderIdentityChanged: vi.fn() }));
vi.mock("./providerCredentialSources", () => ({ probeMacosLoginKeychainUnlockState: async () => mockState.unlock }));
vi.mock("./antigravityAuth", async (original) => ({
  ...await original<typeof import("./antigravityAuth")>(),
  peekAntigravityKeyringPresent: () => true,
  readAntigravityTokenFileEmail: () => ({ exists: false, email: null }),
  antigravityTokenFileFingerprint: () => mockState.fingerprint,
  antigravityAuthGeneration: () => mockState.generation,
  peekAntigravityKeyringCreatedAtMs: () => mockState.itemAt,
  readAntigravitySettings: () => ({ method: mockState.method }),
  antigravityCredentialEnv: (env: NodeJS.ProcessEnv) => env,
  antigravityKeyringReadsQuietly: async () => true,
}));
vi.mock("../providerLogins/providerLoginHooks", () => ({
  notifyProviderLoginsChanged: () => mockState.notify(),
}));

const signedInAs = (email: string): ReapedCommandResult => ({
  exitCode: 0, stdout: `Signed in as ${email} (Google OAuth).\n`, stderr: "", timedOut: false, error: null,
});
const noAnswer: ReapedCommandResult = { exitCode: null, stdout: "", stderr: "", timedOut: true, error: new Error("timed out") };

async function load() {
  vi.resetModules();
  return (await import("./antigravityStatusEmail")).antigravityStatusEmail;
}

describe("antigravityStatusEmail", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    mockState.generation = 1;
    mockState.itemAt = null;
    mockState.method = "oauth-personal";
    mockState.fingerprint = null;
    mockState.unlock = "unlocked";
    mockState.calls.length = 0;
    mockState.notify.mockReset();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it.each(["locked", "unreadable"])("never starts agy while the login keychain is %s", async (lock) => {
    mockState.unlock = lock;
    const lookup = await load();
    expect(await lookup({ fresh: true })).toBeNull();
    const { canProbeAntigravityLogin } = await import("./antigravityStatusEmail");
    for (const method of ["gemini-api-key", "agent-platform"]) {
      mockState.method = method;
      expect(await canProbeAntigravityLogin()).toBe(true);
    }
    expect(mockState.calls).toHaveLength(0);
  });

  it("warms once, announces the first address and invalidates it on external changes", async () => {
    mockState.itemAt = 123;
    const lookup = await load();
    const { warmAntigravityStatusEmail: warm, peekAntigravityStatusEmailCache: peek } = await import("./antigravityStatusEmail");
    expect(peek()).toBeNull();
    warm();
    warm();
    await vi.advanceTimersByTimeAsync(0);
    expect(mockState.calls).toHaveLength(1);
    mockState.calls[0].resolve({ ...signedInAs(""), stdout: "Logged in as: first@example.com." });
    await vi.advanceTimersByTimeAsync(0);
    expect(mockState.notify).toHaveBeenCalledTimes(1);
    expect(peek()).toBe("first@example.com");
    const fresh = lookup({ fresh: true });
    await vi.advanceTimersByTimeAsync(0);
    mockState.calls[1].resolve(signedInAs("second@example.com"));
    expect(await fresh).toBe("second@example.com");
    mockState.method = "gemini-api-key";
    expect(peek()).toBeNull();
    expect(await lookup()).toBeNull();
    mockState.method = "oauth-personal";
    mockState.fingerprint = "another-token";
    expect(peek()).toBeNull();
    expect(mockState.calls).toHaveLength(2);
  });

  it("drops an answer about a login that a sign-in here replaced while agy ran", async () => {
    const antigravityStatusEmail = await load();
    const first = antigravityStatusEmail();
    // agy starts once the keyring's lock is checked.
    await vi.advanceTimersByTimeAsync(0);
    expect(mockState.calls).toHaveLength(1);
    mockState.generation = 2;
    mockState.calls[0].resolve(signedInAs("old@example.com"));
    expect(await first).toBeNull();

    // Not cached for the new login: the next read asks agy again and gets the new account.
    const second = antigravityStatusEmail();
    await vi.advanceTimersByTimeAsync(0);
    expect(mockState.calls).toHaveLength(2);
    mockState.calls[1].resolve(signedInAs("new@example.com"));
    expect(await second).toBe("new@example.com");
    expect(mockState.notify).toHaveBeenCalledTimes(1);
  });

  it("tells open pages once when agy answers after a read stopped waiting", async () => {
    const antigravityStatusEmail = await load();
    const first = antigravityStatusEmail();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(await first).toBeNull();

    // A second read joins the same lookup instead of starting another agy.
    const second = antigravityStatusEmail();
    await vi.advanceTimersByTimeAsync(3_000);
    expect(await second).toBeNull();
    expect(mockState.calls).toHaveLength(1);

    mockState.calls[0].resolve(signedInAs("ada@example.com"));
    await vi.advanceTimersByTimeAsync(0);
    expect(mockState.notify).toHaveBeenCalledTimes(1);
    expect(await antigravityStatusEmail()).toBe("ada@example.com");
    expect(mockState.calls).toHaveLength(1);
  });

  it("doesn't hold a status read again once agy gave no answer for this login", async () => {
    const antigravityStatusEmail = await load();
    const { antigravityAccountLabel } = await import("./antigravityStatusEmail");
    const label = () => antigravityAccountLabel(true, "oauth-personal", true);
    expect(label().accountEmailPending).toBe(true);
    const first = antigravityStatusEmail();
    await vi.advanceTimersByTimeAsync(0);
    mockState.calls[0].resolve(noAnswer);
    expect(await first).toBeNull();
    expect(label()).toEqual({ accountEmail: null, accountEmailPending: false });
    expect(mockState.notify).toHaveBeenCalledOnce();
    mockState.notify.mockClear();

    // Past the short retry time: agy is asked again, and the read answers at once.
    await vi.advanceTimersByTimeAsync(61_000);
    let settled = false;
    const second = antigravityStatusEmail().then((email) => {
      settled = true;
      return email;
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toBe(true);
    expect(await second).toBeNull();
    expect(mockState.calls).toHaveLength(2);

    mockState.calls[1].resolve(signedInAs("ada@example.com"));
    await vi.advanceTimersByTimeAsync(0);
    expect(mockState.notify).toHaveBeenCalledTimes(1);
  });

  it("fresh mode awaits agy and returns null rather than a stale email when keyring creation time is absent", async () => {
    const antigravityStatusEmail = await load();
    const first = antigravityStatusEmail();
    await vi.advanceTimersByTimeAsync(0);
    mockState.calls[0].resolve(signedInAs("old@example.com"));
    expect(await first).toBe("old@example.com");

    // External CLI switch without a generation bump: fresh lookup re-asks agy
    // immediately instead of attributing the new account's quota to old@example.com.
    const second = antigravityStatusEmail({ fresh: true });
    await vi.advanceTimersByTimeAsync(0);
    expect(mockState.calls).toHaveLength(2);
    mockState.calls[1].resolve(signedInAs("new@example.com"));
    expect(await second).toBe("new@example.com");

    // When agy fails to answer on a fresh lookup without itemAt, return null (unattributed).
    const third = antigravityStatusEmail({ fresh: true });
    await vi.advanceTimersByTimeAsync(0);
    mockState.calls[2].resolve(noAnswer);
    expect(await third).toBeNull();

    // A fresh caller joins the same login’s active lookup without reusing its cached answer.
    await vi.advanceTimersByTimeAsync(61_000);
    const older = antigravityStatusEmail();
    await vi.advanceTimersByTimeAsync(0);
    expect(mockState.calls).toHaveLength(4);
    const fourth = antigravityStatusEmail({ fresh: true });
    mockState.calls[3].resolve(signedInAs("switched@example.com"));
    await vi.advanceTimersByTimeAsync(0);
    expect(await older).toBe("new@example.com");
    expect(await fourth).toBe("switched@example.com");
    expect(mockState.calls).toHaveLength(4);
  });
});
