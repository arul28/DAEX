import { afterEach, describe, expect, it, vi } from "vitest";
import type { UsageAccount, UsageSnapshot, UsageWindow } from "../../../shared/types/usage";
import type { PeerLiveQuota } from "../../../shared/usageLiveQuota";
import { boundPeerQuota } from "./accountUsageLiveRefresh";
import { createPeerLiveQuota, PENDING_FOLLOW_UP_MS } from "./peerLiveQuota";

const studioQuota = (count: number) => ({
  machineKey: "studio",
  label: "studio",
  windows: [],
  accounts: [{
    id: "claude:x",
    provider: "claude",
    email: "a@example.com",
    login: "ok",
    machines: [{ label: "studio" }],
    resetCredits: { availableCount: count },
  } satisfies UsageAccount],
});

afterEach(() => {
  vi.useRealTimers();
});

describe("createPeerLiveQuota", () => {
  it("never lets a pull that started before a spend bring the spent credit back", () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    const onChanged = vi.fn();
    const store = createPeerLiveQuota({ logger: { warn: vi.fn() }, localMachineKey: () => "laptop", timeoutMs: 1_000, onChanged });
    const credits = () => store.get("studio")?.accounts[0]?.resetCredits?.availableCount;

    store.set(studioQuota(2), 999_000);
    expect(credits()).toBe(2);

    // A pull starts, the user spends one credit there, then the pull answers
    // with the count it read before the spend.
    const pullStartedAt = Date.now();
    vi.advanceTimersByTime(10);
    store.forgetResetCredits("studio", "claude:x");
    expect(credits()).toBeUndefined();
    expect(onChanged).toHaveBeenCalledTimes(1);
    store.set(studioQuota(2), pullStartedAt);
    expect(credits()).toBeUndefined();

    // A pull that started after the spend is the new truth.
    vi.advanceTimersByTime(10);
    store.set(studioQuota(1), Date.now());
    expect(credits()).toBe(1);

    // The other feed's older pull can still finish last; the newer count stands.
    store.set(studioQuota(2), pullStartedAt);
    expect(credits()).toBe(1);
  });
});

describe("cross-machine Antigravity accounts", () => {
  const resetsAt = new Date(Date.now() + 3 * 24 * 60 * 60_000).toISOString();
  const pacing = {
    status: "far-ahead", projectedWeeklyPercent: 180, weekElapsedPercent: 40, expectedPercent: 40,
    deltaPercent: 32, etaHours: 20, willLastToReset: false, resetsInHours: 72,
  } as const;
  const agyWindow = (accountId: string, percentUsed: number, extra: Partial<UsageWindow> = {}): UsageWindow => ({
    provider: "antigravity", windowType: "weekly", label: "Weekly · Gemini", accountId, percentUsed, resetsAt,
    resetsInMs: 0, windowDurationMs: 7 * 24 * 60 * 60_000, ...extra,
  });

  it("pools two Google accounts on two machines as two logins, and keeps the peer's pacing", () => {
    vi.useFakeTimers();
    const store = createPeerLiveQuota({ logger: { warn: vi.fn() }, localMachineKey: () => "laptop", timeoutMs: 1_000, onChanged: vi.fn() });
    // The peer's answer as it arrives over the wire: through the same bound as a real pull.
    const wire = JSON.parse(JSON.stringify({
      windows: [
        agyWindow("antigravity:b@example.com", 72, { pacing, readAt: new Date().toISOString() }),
        agyWindow("antigravity:b@example.com", 10, { label: "5-hour · Gemini", windowType: "five_hour", pacing: { ...pacing, status: "warp" as never } }),
      ],
      accounts: [{ id: "antigravity:b@example.com", provider: "antigravity", email: "b@example.com", login: "ok",
        machines: [{ label: "studio", checkedAt: new Date().toISOString() }] }],
      pending: ["antigravity", "not-a-provider"],
    }));
    const bounded = boundPeerQuota(wire);
    expect(bounded.pending).toEqual(["antigravity"]);
    const workspace = { id: "codex:codex", provider: "codex", accountId: "work", machines: [] };
    expect(boundPeerQuota({ accounts: [workspace] }).accounts).toEqual([workspace]);
    store.set({ machineKey: "studio", label: "studio", ...bounded }, Date.now());

    const local = {
      windows: [agyWindow("antigravity:a@example.com", 20)],
      accounts: [{ id: "antigravity:a@example.com", provider: "antigravity", email: "a@example.com", login: "ok", machines: [{ label: "laptop" }] }],
    } as unknown as UsageSnapshot;
    const { forDisplay, forPicking } = store.views(local);

    expect(forPicking.accounts?.map((account) => account.email)).toEqual(["a@example.com"]);
    expect(forDisplay.accounts?.map((account) => [account.email, account.notSignedInHere ?? false])).toEqual([
      ["a@example.com", false],
      ["b@example.com", true],
    ]);
    const remote = forDisplay.windows.filter((window) => window.accountId === "antigravity:elsewhere:b@example.com");
    expect(remote.find((window) => window.windowType === "weekly")?.pacing).toEqual(pacing);
    expect(remote.find((window) => window.windowType === "weekly")?.readAt).toBeTruthy();
    // A malformed pacing is dropped, never passed through.
    expect(remote.find((window) => window.windowType === "five_hour")?.pacing).toBeUndefined();
    expect(forDisplay.windows.find((window) => window.accountId === "antigravity:a@example.com")?.percentUsed).toBe(20);
  });

  it("pulls once more after a peer answers pending, never stacking follow-ups, and stops on dispose", async () => {
    vi.useFakeTimers();
    const answer: PeerLiveQuota = { machineKey: "studio", label: "studio", windows: [], accounts: [], pending: ["antigravity"] };
    const fetcher = vi.fn(async () => [answer]);
    const store = createPeerLiveQuota({ logger: { warn: vi.fn() }, localMachineKey: () => "laptop", timeoutMs: 1_000, onChanged: vi.fn() });
    store.setFetcher(fetcher);

    await store.refreshNow();
    await store.refreshNow();
    expect(fetcher).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(PENDING_FOLLOW_UP_MS);
    // Two pending answers, one follow-up.
    expect(fetcher).toHaveBeenCalledTimes(3);

    store.dispose();
    await vi.advanceTimersByTimeAsync(PENDING_FOLLOW_UP_MS * 2);
    expect(fetcher).toHaveBeenCalledTimes(3);
  });
});
