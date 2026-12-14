import type { AdeRuntime } from "../../bootstrap";
import { afterEach, describe, expect, it, vi } from "vitest";

import { holdIdleReleaseAfterWake, noteDesktopQuitting, noteProjectsOpenedWithoutClient, noteUserClientClosed, noteUserClientOpened } from "./brainIdleMemory";

/**
 * The brain's unattended release (`brainIdleMemory.ts`): while no desktop
 * window and no other machine is connected, a pass asks every open project to
 * give back the provider processes of finished chats.
 *
 * What this pins is the switch, not the pass's internals: it runs while nobody
 * is connected, it keeps looking while a project is open (a scheduled wake or
 * a webhook can start a chat with no client attached), and a window that opens
 * stops it. The per-chat keep/release rules are the service's, pinned against
 * `releaseUnattendedRuntimes` in `agentChatServiceLifecycle.test.ts`.
 */
describe("unattended agent release", () => {
  afterEach(() => {
    vi.useRealTimers();
    vi.restoreAllMocks();
  });

  it("runs while nobody is connected and stops when a window opens", async () => {
    vi.useFakeTimers();
    const releaseUnattendedRuntimes = vi.fn(() => ({ released: 0, kept: 0 }));
    const runtime = {
      agentChatService: { releaseUnattendedRuntimes },
    } as unknown as AdeRuntime;
    const sources = { listRuntimes: vi.fn(() => [runtime]) };

    noteUserClientClosed("desktop", sources);
    // The documented delay: a window that reloads or a phone that reconnects
    // comes back before any of this runs.
    await vi.advanceTimersByTimeAsync(20_000);
    expect(releaseUnattendedRuntimes).toHaveBeenCalled();
    // The 15 s window balances rapid desktop relaunch against reclaiming idle
    // provider processes promptly after the last client leaves.
    expect(releaseUnattendedRuntimes).toHaveBeenLastCalledWith(15_000);

    // A project stays open with nobody attached, so the pass keeps looking:
    // a chat started later by a scheduled wake gets the same release.
    const passesWhileUnattended = releaseUnattendedRuntimes.mock.calls.length;
    await vi.advanceTimersByTimeAsync(60_000);
    expect(releaseUnattendedRuntimes.mock.calls.length).toBeGreaterThan(passesWhileUnattended);

    // A window opens. Nobody can finish a chat without a client, and the pass
    // must not keep waking the brain for it.
    noteUserClientOpened("desktop");
    const passesWhenTheWindowOpened = releaseUnattendedRuntimes.mock.calls.length;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(releaseUnattendedRuntimes.mock.calls.length).toBe(passesWhenTheWindowOpened);

    // It leaves again and the pass resumes.
    noteUserClientClosed("desktop", sources);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(releaseUnattendedRuntimes.mock.calls.length).toBeGreaterThan(passesWhenTheWindowOpened);
  });

  it("starts when a restarted brain reopens projects before any client connects", async () => {
    vi.useFakeTimers();
    // A fresh brain: no client has connected or left, so no timer runs.
    noteUserClientOpened("desktop");
    noteUserClientClosed("desktop", null);
    const releaseUnattendedRuntimes = vi.fn(() => ({ released: 0, kept: 0 }));
    const runtime = {
      agentChatService: { releaseUnattendedRuntimes },
    } as unknown as AdeRuntime;

    noteProjectsOpenedWithoutClient({ listRuntimes: vi.fn(() => [runtime]) });
    await vi.advanceTimersByTimeAsync(20_000);
    expect(releaseUnattendedRuntimes).toHaveBeenLastCalledWith(15_000);

    // A window that connects stops it, as after a disconnect.
    noteUserClientOpened("desktop");
    const passes = releaseUnattendedRuntimes.mock.calls.length;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(releaseUnattendedRuntimes.mock.calls.length).toBe(passes);
    noteUserClientClosed("desktop", null);
  });

  it("releases idle caches within 3 s after the last desktop window closes unless a window reconnects first", async () => {
    vi.useFakeTimers();
    const releaseQuietChatHistory = vi.fn();
    const releaseRetained = vi.fn();
    const releaseMemory = vi.fn();
    const releaseIdleStateCaches = vi.fn();
    const releaseIdleCaches = vi.fn();
    const runtime = {
      agentChatService: {
        hasActiveWorkloads: () => false,
        releaseQuietChatHistory,
        releaseIdleStateCaches,
        releaseUnattendedRuntimes: vi.fn(() => ({ released: 0, kept: 0 })),
      },
      ptyService: { list: () => [] },
      eventBuffer: { releaseRetained },
      db: { releaseMemory },
      fileService: { releaseIdleCaches },
    } as unknown as AdeRuntime;
    const sources = { listRuntimes: vi.fn(() => [runtime]) };

    // A quick reload (reconnect before 3 s) cancels idle release completely.
    noteUserClientOpened("desktop");
    noteUserClientClosed("desktop", sources);
    await vi.advanceTimersByTimeAsync(2_000);
    noteUserClientOpened("desktop");
    await vi.advanceTimersByTimeAsync(5_000);
    expect(releaseQuietChatHistory).not.toHaveBeenCalled();
    expect(releaseMemory).not.toHaveBeenCalled();

    // A real quit with no reconnect frees history + DB/state/file caches by 3 s.
    noteUserClientClosed("desktop", sources);
    await vi.advanceTimersByTimeAsync(3_100);
    expect(releaseQuietChatHistory).toHaveBeenCalledTimes(1);
    expect(releaseRetained).toHaveBeenCalledTimes(1);
    expect(releaseMemory).toHaveBeenCalledTimes(1);
    expect(releaseIdleStateCaches).toHaveBeenCalledTimes(1);
    expect(releaseIdleCaches).toHaveBeenCalledTimes(1);

    noteUserClientOpened("desktop");
    noteUserClientClosed("desktop", null);
  });

  it("reclaims idle provider runtimes and caches immediately on explicit desktop quit only when alone", () => {
    const releaseQuietChatHistory = vi.fn();
    const releaseMemory = vi.fn();
    const releaseAllDraftWarmups = vi.fn();
    const releaseUnattendedRuntimes = vi.fn(() => ({ released: 1, kept: 0 }));
    const runtime = {
      agentChatService: {
        hasActiveWorkloads: () => false,
        releaseQuietChatHistory,
        releaseIdleStateCaches: vi.fn(),
        releaseAllDraftWarmups,
        releaseUnattendedRuntimes,
      },
      ptyService: { list: () => [] },
      eventBuffer: { releaseRetained: vi.fn() },
      db: { releaseMemory },
      fileService: { releaseIdleCaches: vi.fn() },
    } as unknown as AdeRuntime;
    const sources = { listRuntimes: vi.fn(() => [runtime]) };

    // Two desktop windows open: quitting one must not tear down the shared Brain's idle runtimes.
    noteUserClientOpened("desktop");
    noteUserClientOpened("desktop");
    expect(noteDesktopQuitting(sources)).toEqual({ releasedAgents: 0, keptAgents: 0, releasedMemory: false });
    expect(releaseUnattendedRuntimes).not.toHaveBeenCalled();

    // Close the extra window so only the quitting window remains.
    noteUserClientClosed("desktop", null);
    const result = noteDesktopQuitting(sources);
    expect(result).toEqual({ releasedAgents: 1, keptAgents: 0, releasedMemory: true });
    expect(releaseAllDraftWarmups).toHaveBeenCalledWith("desktop_quit");
    expect(releaseUnattendedRuntimes).toHaveBeenCalledWith(0);
    expect(releaseQuietChatHistory).toHaveBeenCalledTimes(1);
    expect(releaseMemory).toHaveBeenCalledTimes(1);

    noteUserClientClosed("desktop", null);
  });

  it("gives nothing back for two minutes after a cloud computer wakes, then releases as usual", async () => {
    // The hold runs on the monotonic clock, so it is faked too.
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date", "performance"] });
    const releaseQuietChatHistory = vi.fn();
    const releaseMemory = vi.fn();
    const releaseAllDraftWarmups = vi.fn();
    const releaseUnattendedRuntimes = vi.fn(() => ({ released: 1, kept: 0 }));
    const runtime = {
      agentChatService: {
        hasActiveWorkloads: () => false,
        releaseQuietChatHistory,
        releaseIdleStateCaches: vi.fn(),
        releaseAllDraftWarmups,
        releaseUnattendedRuntimes,
      },
      ptyService: { list: () => [] },
      eventBuffer: { releaseRetained: vi.fn() },
      db: { releaseMemory },
      fileService: { releaseIdleCaches: vi.fn() },
    } as unknown as AdeRuntime;
    const sources = { listRuntimes: vi.fn(() => [runtime]) };

    // A wake: the person's links from before the sleep close as dead. Their
    // queued message is on its way, and its agent must still be there for it.
    noteUserClientOpened("desktop");
    holdIdleReleaseAfterWake();
    noteUserClientClosed("desktop", sources);
    await vi.advanceTimersByTimeAsync(110_000);
    expect(releaseAllDraftWarmups).not.toHaveBeenCalled();
    expect(releaseUnattendedRuntimes).not.toHaveBeenCalled();
    expect(releaseQuietChatHistory).not.toHaveBeenCalled();
    expect(releaseMemory).not.toHaveBeenCalled();

    // Nobody came back: once the hold ends, every release runs as it would have.
    // Note: when unattended agents are released (`released: 1`), a follow-up
    // idle memory compaction also runs to reclaim freed runtime heap pages.
    await vi.advanceTimersByTimeAsync(20_000);
    expect(releaseUnattendedRuntimes).toHaveBeenLastCalledWith(15_000);
    expect(releaseQuietChatHistory).toHaveBeenCalledTimes(1);
    expect(releaseMemory).toHaveBeenCalled();

    noteUserClientOpened("desktop");
    noteUserClientClosed("desktop", null);
  });

  it("gives back a kept turn's provider within seconds of its end after a quit, unless a client returns first", async () => {
    vi.useFakeTimers();
    // A fresh module: the wake hold an earlier test set runs on the real monotonic clock.
    vi.resetModules();
    const { noteAgentTurnSettled, noteDesktopQuitting, noteUserClientClosed, noteUserClientOpened, onDesktopQuitNoted } = await import("./brainIdleMemory");
    // At quit the turn still runs: its runtime is kept.
    let turnRunning = true;
    const releaseUnattendedRuntimes = vi.fn((_idleMs: number) => (turnRunning ? { released: 0, kept: 1 } : { released: 1, kept: 0 }));
    const runtime = {
      agentChatService: { hasActiveWorkloads: () => turnRunning, releaseUnattendedRuntimes },
      ptyService: { list: () => [] },
    } as unknown as AdeRuntime;
    const sources = { listRuntimes: vi.fn(() => [runtime]) };
    const exitLooks = vi.fn();
    const unsubscribe = onDesktopQuitNoted(exitLooks);

    noteUserClientOpened("desktop");
    expect(noteDesktopQuitting(sources)).toMatchObject({ releasedAgents: 0, keptAgents: 1 });
    noteUserClientClosed("desktop", sources);
    exitLooks.mockClear();

    // The turn ends: its provider goes well before the 15 s unattended pass,
    // and the clean idle exit looks again at once.
    turnRunning = false;
    noteAgentTurnSettled();
    await vi.advanceTimersByTimeAsync(2_000);
    const quick = releaseUnattendedRuntimes.mock.calls.filter(([idleMs]) => idleMs < 15_000);
    expect(quick.length).toBe(2);
    expect(exitLooks).toHaveBeenCalled();

    // Another quit with a turn kept; a desktop reconnects before it ends: nothing goes.
    turnRunning = true;
    noteUserClientOpened("desktop");
    noteDesktopQuitting(sources);
    noteUserClientClosed("desktop", sources);
    turnRunning = false;
    noteAgentTurnSettled();
    noteUserClientOpened("desktop");
    const before = releaseUnattendedRuntimes.mock.calls.length;
    await vi.advanceTimersByTimeAsync(20_000);
    expect(releaseUnattendedRuntimes.mock.calls.length).toBe(before);

    unsubscribe();
  });
});
