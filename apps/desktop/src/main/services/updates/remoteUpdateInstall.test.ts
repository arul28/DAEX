import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { UpdateTrack } from "../../../shared/updateTrack";
import type { AutoUpdateSnapshot } from "../../../shared/types";
import { parseUpdateBlockedReport } from "../../../../../ade-cli/src/lib/hostUpdateFacts";
import { describeMachineUpdateAttempt } from "../../../renderer/components/remoteTargets/machineUpdateStatus";
import { readHostUpdateBlock } from "../remoteRuntime/remoteBootstrap";
import { createRemoteUpdateInstaller } from "./remoteUpdateInstall";
import { createUpdateBlockReportWriter } from "./updateBlockReport";

/**
 * Stands in for the auto-update service, which wraps electron-updater (the
 * network feed and the native installer). `onCheck` scripts what the feed does.
 */
function createUpdateService(
  initial: Partial<AutoUpdateSnapshot>,
  onCheck: (set: (patch: Partial<AutoUpdateSnapshot>) => void) => Promise<void> | void = () => {},
) {
  let snapshot = {
    status: "idle",
    currentVersion: "1.2.90",
    latestKnownVersion: null,
    version: null,
    error: null,
    ...initial,
  } as AutoUpdateSnapshot;
  const listeners = new Set<(next: AutoUpdateSnapshot) => void>();
  const set = (patch: Partial<AutoUpdateSnapshot>) => {
    snapshot = { ...snapshot, ...patch };
    for (const listener of [...listeners]) listener(snapshot);
  };
  const quitAndInstall = vi.fn(async () => true);
  return {
    set,
    quitAndInstall,
    service: {
      getSnapshot: () => snapshot,
      checkForUpdates: vi.fn(async () => {
        await onCheck(set);
      }),
      quitAndInstall,
      cancelTrackSwitch: vi.fn(),
      startTrackSwitch: vi.fn((target: UpdateTrack) => ({ ok: true as const, target })),
      onStateChange: (cb: (next: AutoUpdateSnapshot) => void) => {
        listeners.add(cb);
        return () => listeners.delete(cb);
      },
    },
  };
}

const logger = { info: vi.fn(), warn: vi.fn() };
const allowTrackSwitch = async (target: UpdateTrack) => ({ allowed: true as const, target, targetVersion: null });

afterEach(() => {
  vi.useRealTimers();
});

describe("createRemoteUpdateInstaller", () => {
  it("replaces a queued install for a different build and gives the new reply time to arrive", async () => {
    vi.useFakeTimers();
    const updates = createUpdateService({ status: "ready", version: "1.2.91" });
    const installer = createRemoteUpdateInstaller({
      getService: () => updates.service,
      supported: true,
      checkTrackSwitch: allowTrackSwitch,
      logger,
      installDelayMs: 1_500,
    });

    const answer = await installer.install({ targetVersion: "1.2.91" });

    expect(answer).toMatchObject({ outcome: "installing", version: "1.2.91" });
    // The service uninstall inside the install kills the brain that asked.
    await vi.advanceTimersByTimeAsync(1_000);
    expect(updates.quitAndInstall).not.toHaveBeenCalled();
    updates.set({ status: "ready", version: "1.2.92" });
    expect(await installer.install({ targetVersion: "1.2.92" })).toMatchObject({ outcome: "installing", version: "1.2.92" });
    await vi.advanceTimersByTimeAsync(500);
    expect(updates.quitAndInstall).not.toHaveBeenCalled();
    expect((await installer.install({ targetVersion: "1.2.92" })).outcome).toBe("installing");
    await vi.advanceTimersByTimeAsync(1_000);
    expect(updates.quitAndInstall).toHaveBeenCalledTimes(1);
    // Marked as remote, so the updated machine does not open "What's new" for nobody.
    expect(updates.quitAndInstall).toHaveBeenCalledWith(true, { requestedRemotely: true });
  });

  it("downloads first and installs once the download lands", async () => {
    vi.useFakeTimers();
    const updates = createUpdateService({ status: "idle" }, (set) => {
      set({ status: "downloading", version: "1.2.91" });
    });
    const installer = createRemoteUpdateInstaller({
      getService: () => updates.service,
      supported: true,
      checkTrackSwitch: allowTrackSwitch,
      logger,
      installDelayMs: 1_000,
    });

    const answer = await installer.install({ targetVersion: "1.2.91" });
    expect(answer.outcome).toBe("downloading");

    updates.set({ status: "ready", version: "1.2.91" });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(updates.quitAndInstall).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["1.2.90", "1.2.90", "installing", 1],
    ["1.2.91", "1.2.90", "no_update", 0],
    ["1.3.0-beta.3", "1.2.90", "no_update", 0],
    ["1.2.90", null, "failed", 0],
  ] as const)("enforces the approved version during a switch from Beta with %s offered and %s approved", async (version, approved, outcome, installs) => {
    vi.useFakeTimers();
    const updates = createUpdateService({ currentVersion: "1.3.0-beta.2" }, (set) => {
      set({ status: "ready", version });
    });
    const installer = createRemoteUpdateInstaller({
      getService: () => updates.service,
      supported: true,
      checkTrackSwitch: async (target) => ({ allowed: true, target, targetVersion: approved }),
      logger,
      installDelayMs: 1_000,
    });

    expect((await installer.switchTrack({ track: "stable" })).outcome).toBe(outcome);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(updates.quitAndInstall).toHaveBeenCalledTimes(installs);
  });

  it("does not install a download that failed", async () => {
    vi.useFakeTimers();
    const updates = createUpdateService({ status: "downloading", version: "1.2.91" });
    const installer = createRemoteUpdateInstaller({
      getService: () => updates.service,
      supported: true,
      checkTrackSwitch: allowTrackSwitch,
      logger,
      installDelayMs: 1_000,
    });

    expect((await installer.install({ targetVersion: "1.2.91" })).outcome).toBe("downloading");
    updates.set({ status: "error", error: "network" });
    updates.set({ status: "ready", version: "1.2.91" });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(updates.quitAndInstall).not.toHaveBeenCalled();
  });

  it.each([
    ["the app already runs the target", { status: "idle", currentVersion: "1.2.91" }, true, () => {}, "already_current"],
    ["this build cannot update itself", { status: "ready", version: "1.2.91" }, false, () => {}, "unsupported"],
    ["the feed has nothing newer", { status: "idle" }, true, () => {}, "no_update"],
    ["the feed only has an older build", { status: "idle" }, true,
      (set: (patch: Partial<AutoUpdateSnapshot>) => void) => set({ status: "ready", version: "1.2.90" }), "no_update"],
    ["the check fails", { status: "idle" }, true,
      (set: (patch: Partial<AutoUpdateSnapshot>) => void) => set({ status: "error", error: "offline" }), "failed"],
  ] as const)("declines without installing when %s", async (_label, initial, supported, onCheck, outcome) => {
    vi.useFakeTimers();
    const updates = createUpdateService(initial as Partial<AutoUpdateSnapshot>, onCheck);
    const installer = createRemoteUpdateInstaller({
      getService: () => updates.service,
      supported,
      checkTrackSwitch: allowTrackSwitch,
      logger,
      installDelayMs: 1_000,
    });

    const answer = await installer.install({ targetVersion: "1.2.91" });
    expect(answer.outcome).toBe(outcome);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(updates.quitAndInstall).not.toHaveBeenCalled();
  });
});

/**
 * An update another computer asked for, stopped after this app answered
 * "downloading". The asking computer must hear why from the brain's next read
 * of `update-blocked.json` (`hostUpdateFacts` -> `runtimeInfo.lastUpdateBlock`
 * -> `readHostUpdateBlock` -> the update card), not after its 35-minute grace.
 */
describe("remote update stopped after the answer", () => {
  let runtimeDir: string;

  beforeEach(() => {
    runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), "ade-update-block-"));
  });

  afterEach(() => {
    fs.rmSync(runtimeDir, { recursive: true, force: true });
  });

  function reportingInstaller(
    updates: ReturnType<typeof createUpdateService>,
    preflightInstall: () => Promise<{ ok: true } | { ok: false; message: string }>,
  ) {
    const writer = createUpdateBlockReportWriter({ runtimeDir, logger });
    let written: Promise<void> = Promise.resolve();
    const installer = createRemoteUpdateInstaller({
      getService: () => updates.service,
      supported: true,
      checkTrackSwitch: allowTrackSwitch,
      preflightInstall,
      blockReport: {
        write: (report) => (written = writer.write(report)),
        clear: () => writer.clear(),
      },
      logger,
      installDelayMs: 1_000,
    });
    return { installer, written: () => written };
  }

  /** What the asking computer's card says once the brain passes the file on. */
  function askingComputerSees(sentAtMs: number, pendingVersion: string, options: { sendTimeKnown?: boolean } = {}) {
    const raw: unknown = JSON.parse(fs.readFileSync(path.join(runtimeDir, "update-blocked.json"), "utf8"));
    const block = readHostUpdateBlock(parseUpdateBlockedReport(raw, Date.now(), () => "1.2.90"));
    return describeMachineUpdateAttempt(
      {
        ok: true,
        message: "Downloading…",
        pendingVersion,
        downloading: true,
        startedAtMs: sentAtMs,
        ...(options.sendTimeKnown ? { sentAtMs } : {}),
      },
      // The brain never restarted: it has been up for an hour.
      { version: "1.2.90", hostStartedAt: sentAtMs - 3_600_000, hostUpdateBlock: block, connected: true },
      Date.now(),
    );
  }

  it("refuses at once, never \"downloading\", when the install would refuse", async () => {
    vi.useFakeTimers();
    const updates = createUpdateService({ status: "idle" }, (set) => set({ status: "downloading", version: "1.2.91" }));
    const preflight = vi.fn(async () => ({ ok: false as const, message: "Voice dictation is running on that computer. Retry when it finishes." }));
    const { installer } = reportingInstaller(updates, preflight);

    const answer = await installer.install({ targetVersion: "1.2.91" });

    expect(answer).toMatchObject({ outcome: "failed", version: "1.2.91" });
    expect(answer.message).toContain("Voice dictation is running");
    // The download goes on; finishing it installs nothing on its own.
    updates.set({ status: "ready", version: "1.2.91" });
    await vi.advanceTimersByTimeAsync(5_000);
    expect(updates.quitAndInstall).not.toHaveBeenCalled();
  });

  it.each([
    ["dictation starts before the download finishes", "Voice dictation is running", (updates: ReturnType<typeof createUpdateService>) => {
      updates.set({ status: "ready", version: "1.2.91" });
    }],
    ["the download fails", "network down", (updates: ReturnType<typeof createUpdateService>) => {
      updates.set({ status: "error", error: "network down" });
    }],
    ["the install does not start", "didn't start installing", (updates: ReturnType<typeof createUpdateService>) => {
      updates.quitAndInstall.mockResolvedValueOnce(false);
      updates.set({ status: "ready", version: "1.2.91" });
    }],
  ] as const)("tells the asking computer why when %s", async (label, reason, stop) => {
    vi.useFakeTimers();
    const updates = createUpdateService({ status: "idle" }, (set) => set({ status: "downloading", version: "1.2.91" }));
    const dictationStartsLater = label.startsWith("dictation");
    const preflight = vi.fn(async () => ({ ok: true as const }));
    const { installer, written } = reportingInstaller(updates, preflight);

    const sentAtMs = Date.now();
    expect((await installer.install({ targetVersion: "1.2.91" })).outcome).toBe("downloading");
    if (dictationStartsLater) preflight.mockResolvedValue({ ok: false, message: "Voice dictation is running on that computer. Retry when it finishes." } as never);
    stop(updates);
    await vi.advanceTimersByTimeAsync(1_500);
    await written();

    const seen = askingComputerSees(sentAtMs, "1.2.91");
    expect(seen).toMatchObject({ ok: false, inFlight: false });
    expect(seen.message).toContain(reason);
    expect(updates.quitAndInstall).toHaveBeenCalledTimes(label.startsWith("the install") ? 1 : 0);
    // A retry sent just after it (the brain still serves this report from its
    // cache) never takes this reason as its own.
    expect(askingComputerSees(Date.now() + 1, "1.2.91", { sendTimeKnown: true })).toMatchObject({ inFlight: true });

    // A retry that takes the update over clears the old reason before it
    // answers; one refused at once answers with the reason itself.
    const retry = await installer.install({ targetVersion: "1.2.91" });
    if (dictationStartsLater) {
      expect(retry.outcome).toBe("failed");
      expect(retry.message).toContain(reason);
    } else {
      expect(retry.outcome).not.toBe("failed");
      expect(fs.existsSync(path.join(runtimeDir, "update-blocked.json"))).toBe(false);
    }
  });
});
