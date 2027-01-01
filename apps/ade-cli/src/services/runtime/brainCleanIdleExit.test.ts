import { spawnSync } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ADE_DIR_NAME } from "../../../../desktop/src/shared/adeDirNames";
import type { AdeAccountMachine } from "../../../../desktop/src/shared/types/account";
import { renderDetachedSupervisorScript } from "../../serviceManager/detachedSupervisor";
import { renderLaunchdPlist } from "../../serviceManager/installLaunchd";
import { renderSystemdUnit } from "../../serviceManager/installSystemd";
import { renderWindowsServiceLauncher } from "../../serviceManager/windowsSupervisor";
import { removeTestTree } from "../../test/filesystem";
import { countHostedLaneSharesOnDisk } from "../sync/headlessHostedLaneShares";
import {
  BRAIN_CLEAN_IDLE_EXIT_GRACE_MS,
  BRAIN_IDLE_EXIT_FILE,
  type BrainCleanIdleExitBlocker,
  type BrainCleanIdleExitFacts,
  brainOrderlyExitCode,
  decideBrainCleanIdleExit,
  readBrainCleanIdleExitFacts,
  startBrainCleanIdleExitMonitor,
} from "./brainCleanIdleExit";
import {
  noteDesktopQuitting,
  noteUserClientClosed,
  noteUserClientOpened,
  onDesktopQuitNoted,
  readBrainClientPresence,
} from "./brainIdleMemory";
import { countOtherAccountMachines } from "../account/accountOtherMachines";

/**
 * The clean idle exit (`brainCleanIdleExit.ts`) is the one stop after which no
 * supervisor restarts the brain. What is pinned: it happens only when every
 * fact is clear, a fact that could not be read holds it like a positive one,
 * only it exits 0, and every supervisor reads exit 0 that way and no other.
 */

const QUIT_AT = 1_000;
const CLEAR: BrainCleanIdleExitFacts = {
  supervised: true,
  embedded: false,
  cloudComputer: false,
  desktopQuitNotedAtMs: QUIT_AT,
  nowMs: QUIT_AT + BRAIN_CLEAN_IDLE_EXIT_GRACE_MS,
  desktopClients: 0,
  remoteClients: 0,
  openConnections: false,
  wakeHoldLeftMs: 0,
  activityIdle: true,
  activeAgentCliSessions: 0,
  nextScheduledWakeAtMs: null,
  scheduledWakeUnknown: false,
  activeRemoteRuns: 0,
  commandIdle: true,
  syncPeersConnected: false,
  pairedDevices: 0,
  accountSignedIn: false,
  accountOtherMachines: 0,
  laneShares: 0,
  automations: 0,
  linearIngress: false,
  scouts: 0,
  updateInFlight: false,
};

describe("brain clean idle exit", () => {
  it("exits only when every fact is clear, and holds on each one, including one it could not read", () => {
    expect(decideBrainCleanIdleExit(CLEAR)).toEqual({ exit: true });
    // A signed-in account whose directory lists only this machine exits like a signed-out one.
    expect(decideBrainCleanIdleExit({ ...CLEAR, accountSignedIn: true, accountOtherMachines: 0 })).toEqual({ exit: true });
    const holds: Array<[Partial<BrainCleanIdleExitFacts>, BrainCleanIdleExitBlocker]> = [
      [{ supervised: null }, "not_supervised"],
      [{ supervised: false }, "not_supervised"],
      [{ embedded: true }, "embedded"],
      [{ cloudComputer: true }, "cloud_computer"],
      [{ desktopQuitNotedAtMs: null }, "no_desktop_quit"],
      [{ nowMs: QUIT_AT + BRAIN_CLEAN_IDLE_EXIT_GRACE_MS - 1 }, "grace"],
      [{ desktopClients: 1 }, "client_connected"],
      [{ remoteClients: 1 }, "client_connected"],
      [{ openConnections: true }, "client_connected"],
      [{ wakeHoldLeftMs: 1 }, "wake_hold"],
      [{ updateInFlight: true }, "update_in_flight"],
      [{ accountSignedIn: null }, "account_unknown"],
      [{ accountSignedIn: true, accountOtherMachines: null }, "account_unknown"],
      [{ accountSignedIn: true, accountOtherMachines: 1 }, "account_other_devices"],
      [{ laneShares: 1 }, "lane_shares"],
      [{ laneShares: null }, "lane_shares"],
      [{ pairedDevices: 1 }, "paired_devices"],
      [{ pairedDevices: null }, "paired_devices"],
      [{ syncPeersConnected: true }, "sync_peer_connected"],
      [{ syncPeersConnected: null }, "sync_peer_connected"],
      [{ automations: 1 }, "automations"],
      [{ automations: null }, "automations"],
      [{ linearIngress: true }, "linear_ingress"],
      [{ linearIngress: null }, "linear_ingress"],
      [{ scouts: 1 }, "scouts"],
      [{ scouts: null }, "scouts"],
      [{ activityIdle: false }, "work_running"],
      [{ activityIdle: null }, "work_running"],
      [{ activeAgentCliSessions: 1 }, "work_running"],
      [{ activeAgentCliSessions: null }, "work_running"],
      [{ activeRemoteRuns: 1 }, "remote_run"],
      [{ activeRemoteRuns: null }, "remote_run"],
      [{ commandIdle: false }, "remote_run"],
      [{ nextScheduledWakeAtMs: QUIT_AT + 3_600_000 }, "scheduled_wake"],
      [{ scheduledWakeUnknown: true }, "scheduled_wake"],
    ];
    for (const [patch, blocker] of holds) {
      expect(decideBrainCleanIdleExit({ ...CLEAR, ...patch }), JSON.stringify(patch)).toMatchObject({ exit: false, blocker });
    }
    // A link row ages out with no client event: a share is always looked at again.
    expect(decideBrainCleanIdleExit({ ...CLEAR, laneShares: 1 })).toMatchObject({ blocker: "lane_shares", retry: true });
    // A confirmed setting stops the polling; one that could not be read is looked at again.
    for (const [confirmed, unknown] of [
      [{ accountSignedIn: true, accountOtherMachines: 1 }, { accountSignedIn: true, accountOtherMachines: null }],
      [{ pairedDevices: 1 }, { pairedDevices: null }],
      [{ automations: 1 }, { automations: null }],
      [{ linearIngress: true }, { linearIngress: null }],
      [{ scouts: 1 }, { scouts: null }],
    ] as Array<[Partial<BrainCleanIdleExitFacts>, Partial<BrainCleanIdleExitFacts>]>) {
      expect(decideBrainCleanIdleExit({ ...CLEAR, ...confirmed }), JSON.stringify(confirmed)).toMatchObject({ retry: false });
      expect(decideBrainCleanIdleExit({ ...CLEAR, ...unknown }), JSON.stringify(unknown)).toMatchObject({ retry: true });
    }
  });

  it("counts hosted shares before and after share links were introduced and rejects unreadable counts", async () => {
    const { DatabaseSync } = createRequire(import.meta.url)("node:sqlite") as typeof import("node:sqlite");
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "daex-idle-shares-"));
    try {
      const dir = path.join(root, ADE_DIR_NAME);
      fs.mkdirSync(dir);
      const db = new DatabaseSync(path.join(dir, "ade.db"));
      try {
        db.exec("create table lane_share_rights (grant_id text primary key)");
        await expect(countHostedLaneSharesOnDisk([root])).resolves.toBe(0);
        db.exec("insert into lane_share_rights values ('grant')");
        await expect(countHostedLaneSharesOnDisk([root])).resolves.toBe(1);

        db.exec("create table lane_share_link_rights (created_at integer)");
        db.prepare("insert into lane_share_link_rights values (0), (?)").run(Date.now());
        await expect(countHostedLaneSharesOnDisk([root])).resolves.toBe(2);
        db.exec("drop table lane_share_rights");
        await expect(countHostedLaneSharesOnDisk([root])).resolves.toBe(1);
        db.exec("alter table lane_share_link_rights rename column created_at to invalid_time");
        await expect(countHostedLaneSharesOnDisk([root])).rejects.toThrow();
      } finally {
        db.close();
      }
    } finally {
      await removeTestTree(root);
    }
  });

  it("counts a signed-in machine as alone only from a good directory list naming nothing else, and asks only when it decides", async () => {
    const row = (machineKey: string) => ({ machineKey }) as AdeAccountMachine;
    expect(countOtherAccountMachines({ state: "ok", machines: [row(" MK_Local ")] }, "mk_local")).toBe(0);
    // An empty or partial reply that leaves this machine out proves nothing.
    expect(countOtherAccountMachines({ state: "ok", machines: [] }, "mk_local")).toBeNull();
    expect(countOtherAccountMachines({ state: "ok", machines: [row("mk_cloud")] }, "mk_local")).toBeNull();
    expect(countOtherAccountMachines({ state: "ok", machines: [row("mk_local"), row("mk_cloud")] }, "mk_local")).toBe(1);
    expect(countOtherAccountMachines({ state: "unavailable", machines: [] }, "mk_local")).toBeNull();
    expect(countOtherAccountMachines({ state: "ok", machines: [row("mk_local")] }, null)).toBeNull();

    const accountOtherMachines = vi.fn(async (): Promise<number | null> => 0);
    const sources = (patch: { pairedDevices?: number; machines?: () => Promise<number | null> }) => ({
      supervised: () => true,
      embedded: false,
      cloudComputer: () => false,
      presence: () => ({ desktopClients: 0, remoteClients: 0, desktopQuitNotedAtMs: -BRAIN_CLEAN_IDLE_EXIT_GRACE_MS * 2, wakeHoldLeftMs: 0 }),
      openConnections: () => false,
      bootedRuntimes: async () => [],
      readyProjectRuntimes: () => [],
      readActivity: async () => ({ idle: true, activeAgentCliSessions: 0, nextScheduledWakeAtMs: null }) as never,
      activeRemoteRuns: () => 0,
      commandIdle: () => true,
      pairedDevices: () => patch.pairedDevices ?? 0,
      accountSignedIn: () => true,
      accountOtherMachines: patch.machines ?? accountOtherMachines,
      hostedLaneShares: async () => 0,
      scouts: () => 0,
      updateInFlight: () => false,
    });
    // A paired phone holds it already: the account directory is never asked.
    const held = await readBrainCleanIdleExitFacts(sources({ pairedDevices: 1 }));
    expect(decideBrainCleanIdleExit(held)).toMatchObject({ exit: false, blocker: "paired_devices" });
    expect(accountOtherMachines).not.toHaveBeenCalled();
    // A project that opened during the activity read already has a pending wake.
    const idle = sources({});
    let ready = false;
    const opened = await readBrainCleanIdleExitFacts({
      ...idle,
      readActivity: async () => {
        ready = true;
        return idle.readActivity();
      },
      readyProjectRuntimes: () => ready
        ? [{ automationService: { eventWaits: { hasActive: () => true }, list: () => [] } } as never]
        : [],
    });
    expect(decideBrainCleanIdleExit(opened)).toMatchObject({ exit: false, blocker: "scheduled_wake" });
    expect(accountOtherMachines).not.toHaveBeenCalled();
    // Everything else clear: asked once, and alone on the account it exits.
    expect(decideBrainCleanIdleExit(await readBrainCleanIdleExitFacts(sources({})))).toEqual({ exit: true });
    expect(accountOtherMachines).toHaveBeenCalledTimes(1);
    // A directory that could not be asked holds it, and is asked again.
    expect(decideBrainCleanIdleExit(await readBrainCleanIdleExitFacts(sources({ machines: async () => { throw new Error("offline"); } }))))
      .toMatchObject({ exit: false, blocker: "account_unknown", retry: true });
  });

  it("exits 0 only from the clean idle exit; every other stop of a service brain asks for a restart", () => {
    expect(brainOrderlyExitCode({ cleanIdleExit: true, supervised: true })).toBe(0);
    expect(brainOrderlyExitCode({ cleanIdleExit: false, supervised: true })).toBe(75);
    // A service manager that did not answer: restarting is the safe side.
    expect(brainOrderlyExitCode({ cleanIdleExit: false, supervised: null })).toBe(75);
    // A hand-run or app-owned brain has no supervisor to read the code.
    expect(brainOrderlyExitCode({ cleanIdleExit: false, supervised: false })).toBe(0);
  });

  it("every supervisor leaves only the clean idle exit stopped", () => {
    const command = { command: "/opt/daex/node", args: ["/opt/daex/cli.cjs", "serve"] };
    expect(renderLaunchdPlist(command, os.tmpdir()))
      .toMatch(/<key>KeepAlive<\/key>\s*<dict>\s*<key>SuccessfulExit<\/key>\s*<false\/>\s*<\/dict>/);
    const unit = renderSystemdUnit(command);
    expect(unit).toContain("Restart=always");
    expect(unit).toContain("RestartPreventExitStatus=0");
    expect(unit).toContain("SuccessExitStatus=75");
    // Windows: exit 0 alone is not enough; the record must name the pid that exited.
    const launcher = renderWindowsServiceLauncher(command, {
      pidPath: "C:\\daex\\runtime\\supervisor.json",
      idleExitPath: `C:\\daex\\runtime\\${BRAIN_IDLE_EXIT_FILE}`,
    });
    expect(launcher).toContain("if ($lastExitCode -eq 0 -and (Test-CleanIdleExit -brainPid $process.Id)) {");
    expect(launcher).toContain("return ([int]$record.pid -eq $brainPid)");
  });

  // The supervisor is a generated PowerShell script: a syntax slip leaves
  // Windows with no brain at all, and only PowerShell's own parser can tell.
  it.runIf(process.platform === "win32")("the Windows supervisor with the clean idle exit check is a valid PowerShell script", () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "daex-supervisor-"));
    const launcherPath = path.join(dir, "brain.ps1");
    fs.writeFileSync(launcherPath, `\uFEFF${renderWindowsServiceLauncher({ command: "C:\\daex\\node.exe", args: ["C:\\daex\\cli.cjs", "serve"] }, {
      pidPath: path.join(dir, "supervisor.json"),
      logPath: path.join(dir, "supervisor.log"),
      heartbeatPath: path.join(dir, "heartbeat.json"),
      lastFailurePath: path.join(dir, "last-failure.json"),
      idleExitPath: path.join(dir, BRAIN_IDLE_EXIT_FILE),
    })}`, "utf8");
    const parse = [
      "$errors = $null",
      `[void][System.Management.Automation.Language.Parser]::ParseFile('${launcherPath.replace(/'/g, "''")}', [ref]$null, [ref]$errors)`,
      "if ($errors.Count -gt 0) { $errors | ForEach-Object { $_.Message }; exit 1 }",
      "exit 0",
    ].join("; ");
    const run = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", parse], { encoding: "utf8", timeout: 60_000 });
    expect(run.error).toBeUndefined();
    expect(run.stdout.trim()).toBe("");
    expect(run.status).toBe(0);
  });

  it.runIf(process.platform !== "win32")("the detached supervisor stops after a clean idle exit naming its brain", () => {
    const runtimeDir = fs.mkdtempSync(path.join(os.tmpdir(), "daex-idle-exit-"));
    const record = path.join(runtimeDir, BRAIN_IDLE_EXIT_FILE);
    // A "brain" that makes the clean idle exit: it writes the record with its own pid, then exits 0.
    const brain = { command: "/bin/sh", args: ["-c", `printf '{"pid":%s,"ts":1,"reason":"clean_idle_exit"}' $$ > '${record}'; exit 0`] };
    const scriptPath = path.join(runtimeDir, "supervisor.sh");
    fs.writeFileSync(scriptPath, renderDetachedSupervisorScript(brain, { runtimeDir, brainPidPath: path.join(runtimeDir, "brain.pid") }));
    // Without the stop the loop restarts the brain forever, and the timeout ends it with a signal.
    const run = spawnSync("/bin/sh", [scriptPath], { timeout: 15_000 });
    expect(run.signal).toBeNull();
    expect(run.status).toBe(0);
    expect(fs.readFileSync(path.join(runtimeDir, "systemd.err.log"), "utf8")).toContain("exited cleanly while idle");
  });

  describe("monitor", () => {
    afterEach(() => {
      vi.useRealTimers();
    });

    /** The gate's facts with this module's live client presence; everything else clear. */
    const startMonitor = (onExit: () => boolean, report?: (outcome: string) => void) => startBrainCleanIdleExitMonitor({
      readFacts: async () => {
        const presence = readBrainClientPresence();
        return { ...CLEAR, ...presence, openConnections: false, nowMs: performance.now() };
      },
      onDesktopQuitNoted,
      readQuitNotedAtMs: () => readBrainClientPresence().desktopQuitNotedAtMs,
      stillClear: () => {
        const presence = readBrainClientPresence();
        return presence.desktopQuitNotedAtMs != null && presence.desktopClients === 0 && presence.remoteClients === 0;
      },
      onExit,
      report,
      logger: { info: () => {} },
    });
    const sources = { listRuntimes: () => [] };

    it("arms on a quit while the quitting app still has a second socket, and exits as soon as it drains", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
      const onExit = vi.fn(() => true);
      const report = vi.fn();
      const stop = startMonitor(onExit, report);
      noteUserClientOpened("desktop"); // the app's runtime connection
      noteUserClientOpened("desktop"); // a probe of the same app, still open at Cmd+Q
      noteDesktopQuitting(sources);
      expect(readBrainClientPresence().desktopQuitNotedAtMs).not.toBeNull();
      noteUserClientClosed("desktop", null);
      // The probe outlives the grace window: held, not given up on.
      await vi.advanceTimersByTimeAsync(BRAIN_CLEAN_IDLE_EXIT_GRACE_MS + 1_000);
      expect(onExit).not.toHaveBeenCalled();
      // It closes: the exit follows at once, not at the next 30 s look.
      noteUserClientClosed("desktop", null);
      await vi.advanceTimersByTimeAsync(10);
      expect(onExit).toHaveBeenCalledTimes(1);
      // One analytics fact per quit, closed and content-free; the transient
      // "client still connected" hold before it is not reported.
      expect(report.mock.calls).toEqual([["completed"]]);
      stop();
    });

    it("counts a quit that came while the brain was still starting, before the monitor", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
      noteUserClientOpened("desktop");
      noteDesktopQuitting(sources);
      noteUserClientClosed("desktop", null);
      const onExit = vi.fn(() => true);
      const stop = startMonitor(onExit);
      await vi.advanceTimersByTimeAsync(BRAIN_CLEAN_IDLE_EXIT_GRACE_MS + 100);
      expect(onExit).toHaveBeenCalledTimes(1);
      stop();
    });

    it("never exits while a separate client stays, and a reconnect disarms it", async () => {
      vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
      const onExit = vi.fn(() => true);
      const stop = startMonitor(onExit);
      noteUserClientOpened("desktop"); // the quitting app
      noteUserClientOpened("desktop"); // another app instance that keeps running
      noteDesktopQuitting(sources);
      noteUserClientClosed("desktop", null);
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(onExit).not.toHaveBeenCalled();
      // That app reloads (a new connection): the quit no longer stands.
      noteUserClientOpened("desktop");
      noteUserClientClosed("desktop", null);
      noteUserClientClosed("desktop", null);
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      expect(onExit).not.toHaveBeenCalled();
      stop();
    });
  });
});
