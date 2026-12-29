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
  calls: [] as Deferred[],
  notify: vi.fn(),
}));

vi.mock("../shared/runReapedCommand", () => ({
  runReapedCommand: () => new Promise<ReapedCommandResult>((resolve) => mockState.calls.push({ resolve })),
}));
vi.mock("./acpExecutables", () => ({
  resolveAcpExecutable: () => ({ source: "pinned", path: "/tools/agy", args: [] }),
}));
vi.mock("./antigravityAuth", () => ({
  antigravityAuthGeneration: () => mockState.generation,
  peekAntigravityKeyringCreatedAtMs: () => null,
  readAntigravitySettings: () => ({ method: "google-oauth" }),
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
    mockState.calls.length = 0;
    mockState.notify.mockReset();
  });
  afterEach(() => {
    vi.useRealTimers();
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
    expect(mockState.notify).not.toHaveBeenCalled();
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
    const first = antigravityStatusEmail();
    await vi.advanceTimersByTimeAsync(0);
    mockState.calls[0].resolve(noAnswer);
    expect(await first).toBeNull();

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

    // Fresh lookup must not reuse an older in-flight call started before an external switch.
    await vi.advanceTimersByTimeAsync(61_000);
    const older = antigravityStatusEmail();
    await vi.advanceTimersByTimeAsync(0);
    expect(mockState.calls).toHaveLength(4);
    const fourth = antigravityStatusEmail({ fresh: true });
    mockState.calls[3].resolve(signedInAs("stale@example.com"));
    await vi.advanceTimersByTimeAsync(0);
    expect(await older).toBe("new@example.com");
    expect(mockState.calls).toHaveLength(5);
    mockState.calls[4].resolve(signedInAs("switched@example.com"));
    expect(await fourth).toBe("switched@example.com");
  });
});
