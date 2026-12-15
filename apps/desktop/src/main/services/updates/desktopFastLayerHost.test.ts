import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, expect, it, vi } from "vitest";

import { kickstartLaunchdServiceImmediateAsync } from "../../../../../ade-cli/src/serviceManager";
import {
  clearBrainStopIntent,
  closeLiveTurnProjectsRecord,
  enableLiveTurnProjectsRecord,
  noteBrainStopIntent,
  noteLiveTurn,
  recordPlannedBrainStop,
  type PlannedBrainStopSummary,
} from "../runtime/liveTurnProjects";
import { createDesktopFastLayerHost } from "./desktopFastLayerHost";

const OLD_PID = 2_000_000_001;
const NEW_PID = 2_000_000_002;
const tempDirs: string[] = [];

afterEach(() => {
  closeLiveTurnProjectsRecord();
  while (tempDirs.length > 0) fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

/** Restarts a fake launchd Brain with one chat at work, through the real host, launchd restart and stop record. */
async function restartMacBrain(brain: { onSigterm: "exits" | "respawned" | "hangs" | "signal_fails" }) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "ade-fast-layer-host-"));
  tempDirs.push(root);
  const projectRoot = path.join(root, "project");
  fs.mkdirSync(projectRoot);
  const endpoint = { runtimeDir: path.join(root, "runtime"), socketPath: path.join(root, "ade.sock") };
  enableLiveTurnProjectsRecord(endpoint);
  noteLiveTurn(projectRoot, "chat:at-work", true);

  const events: string[] = [];
  let jobPid: number | null = OLD_PID;
  let plannedStop: PlannedBrainStopSummary | null = null;
  const host = createDesktopFastLayerHost({
    logger: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never,
    platform: "darwin",
    shellVersion: "1.0.0",
    effectiveVersion: () => "1.0.0",
    bootHandle: null,
    layersRootDir: path.join(root, "layers"),
    layerRuntime: {} as never,
    trafficCopBaseUrl: () => null,
    brainIsManagedService: true,
    prepareRelaunch: async () => [],
    noteBrainUpdateStop: () => noteBrainStopIntent("accepted_update", endpoint),
    clearBrainUpdateStop: () => clearBrainStopIntent(endpoint),
    reloadWindows: vi.fn(),
    relaunchApp: vi.fn(),
    kickstartBrain: () => kickstartLaunchdServiceImmediateAsync({
      runAsync: async (_command, args) => {
        if (args[0] === "print") {
          return { status: 0, stdout: jobPid ? `state = running\npid = ${jobPid}\n` : "state = not running\n", stderr: "" };
        }
        events.push(args.slice(0, 2).join(" "));
        jobPid = NEW_PID;
        return { status: 0, stdout: "", stderr: "" };
      },
      terminateDeps: {
        graceTimeoutMs: 1,
        pidAlive: (pid) => pid === jobPid,
        onForcedStop: () => {},
        kill: (_pid, signal) => {
          events.push(String(signal));
          if (signal !== "SIGTERM" || brain.onSigterm === "hangs") return;
          if (brain.onSigterm === "signal_fails") throw new Error("EPERM");
          plannedStop = recordPlannedBrainStop(endpoint);
          jobPid = brain.onSigterm === "respawned" ? NEW_PID : null;
        },
      },
    }),
  });
  await host.revertRunningLayer!({ components: ["brain"], reason: "revoked", userInitiated: false });
  return { events, jobPid, plannedStop };
}

it("lets the running Brain record an accepted update and its chats before launchd replaces it", async () => {
  const restarted = await restartMacBrain({ onSigterm: "exits" });
  expect(restarted.events).toEqual(["SIGTERM", "kickstart -k"]);
  expect(restarted.plannedStop).toMatchObject({ intent: "accepted_update", chats: 1, failed: 0 });
  expect(restarted.jobPid).toBe(NEW_PID);
});

it("leaves the replacement alone when KeepAlive already started it", async () => {
  const restarted = await restartMacBrain({ onSigterm: "respawned" });
  expect(restarted.events).toEqual(["SIGTERM"]);
  expect(restarted.plannedStop).toMatchObject({ intent: "accepted_update", chats: 1 });
});

it.each([
  { onSigterm: "hangs" as const, events: ["SIGTERM", "SIGKILL", "kickstart -k"] },
  { onSigterm: "signal_fails" as const, events: ["SIGTERM", "kickstart -k"] },
])("still restarts a Brain whose graceful stop $onSigterm", async ({ onSigterm, events }) => {
  const restarted = await restartMacBrain({ onSigterm });
  expect(restarted.events).toEqual(events);
  expect(restarted.jobPid).toBe(NEW_PID);
});
