import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { renderDetachedSupervisorScript } from "../../serviceManager/detachedSupervisor";
import { renderLaunchdPlist } from "../../serviceManager/installLaunchd";
import { renderSystemdUnit } from "../../serviceManager/installSystemd";
import { renderWindowsServiceLauncher } from "../../serviceManager/windowsSupervisor";
import {
  BRAIN_CLEAN_IDLE_EXIT_GRACE_MS,
  BRAIN_IDLE_EXIT_FILE,
  type BrainCleanIdleExitBlocker,
  type BrainCleanIdleExitFacts,
  brainOrderlyExitCode,
  decideBrainCleanIdleExit,
} from "./brainCleanIdleExit";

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
  automations: 0,
  linearIngress: false,
  scouts: 0,
  updateInFlight: false,
};

describe("brain clean idle exit", () => {
  it("exits only when every fact is clear, and holds on each one, including one it could not read", () => {
    expect(decideBrainCleanIdleExit(CLEAR)).toEqual({ exit: true });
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
      [{ accountSignedIn: true }, "account_signed_in"],
      [{ accountSignedIn: null }, "account_signed_in"],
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
});
