import { describe, expect, it } from "vitest";
import type {
  RemoteRuntimeConnectionSnapshot,
  RemoteRuntimeConnectionStatus,
} from "../../../shared/types";
import {
  driftedRemoteMachines,
  isMoreThanOneReleaseBehind,
  isRemoteMachineDrifted,
} from "./remoteMachineModel";

function makeConnection(
  id: string,
  name: string,
  overrides: Partial<RemoteRuntimeConnectionStatus> = {},
): RemoteRuntimeConnectionStatus {
  return {
    target: {
      id,
      name,
      hostname: `${id}.local`,
      sshUser: null,
      port: null,
      sshKeyPath: null,
      lastSeenArch: "win32-x64",
      runtimeBinaryVersion: overrides.version ?? "1.2.144",
      lastConnectedAt: 1_000,
    },
    state: "connected",
    arch: "win32-x64",
    version: "1.2.144",
    projects: [],
    lastError: null,
    lastAttemptedAt: 1_000,
    connectedAt: 1_000,
    ...overrides,
  };
}

describe("remote machine drift visibility", () => {
  // Drift filtering governs both Settings › General "Needs attention" and the
  // top-bar Connections indicator: auto-updating machines one release behind
  // must stay quiet while catching up, whereas manual-update machines, older
  // hosts, blocked installs, compat warnings, and >1-release drift must surface
  // without false alarms on actively updating or self-updating cloud machines.
  it("surfaces drifted remote machines accurately without nagging auto-updating or in-flight machines", () => {
    expect(isMoreThanOneReleaseBehind("1.2.144", "1.2.145")).toBe(false);
    expect(isMoreThanOneReleaseBehind("1.2.143", "1.2.145")).toBe(true);
    expect(isMoreThanOneReleaseBehind("1.2.145-beta.1", "1.2.145-beta.2")).toBe(false);
    expect(isMoreThanOneReleaseBehind("1.2.145-beta.1", "1.2.145-beta.3")).toBe(true);
    expect(isMoreThanOneReleaseBehind("1.2.144-beta.1", "1.2.145-beta.1")).toBe(true);
    expect(isMoreThanOneReleaseBehind("1.2.144", "1.3.0")).toBe(true);

    expect(isRemoteMachineDrifted({ version: "1.2.144", automaticInstall: true }, "1.2.145")).toBe(false);
    expect(isRemoteMachineDrifted({ version: "1.2.144", automaticInstall: false }, "1.2.145")).toBe(true);
    expect(isRemoteMachineDrifted({ version: "1.2.144", automaticInstall: undefined }, "1.2.145")).toBe(true);
    expect(isRemoteMachineDrifted({ version: "1.2.143", automaticInstall: true }, "1.2.145")).toBe(true);
    expect(isRemoteMachineDrifted({ version: "1.2.144", automaticInstall: true, hasCompatibilityWarning: true }, "1.2.145")).toBe(true);
    expect(isRemoteMachineDrifted({
      version: "1.2.144",
      automaticInstall: true,
      hostUpdateBlock: { at: 1_000, targetVersion: "1.2.145", holders: [] },
    }, "1.2.145")).toBe(true);

    const nowMs = 10_000;
    const snapshot: RemoteRuntimeConnectionSnapshot = {
      updatedAt: nowMs,
      connectedCount: 7,
      connections: [
        // Auto-updating, only 1 release behind -> stays quiet.
        makeConnection("auto-fresh", "Mac Studio", { version: "1.2.144", automaticInstall: true }),
        // Manual updates, 1 release behind -> surfaces immediately.
        makeConnection("manual-1", "Windows PC", { version: "1.2.144", automaticInstall: false }),
        // Auto-updating, >1 release behind -> surfaces.
        makeConnection("auto-stale", "Linux Box", { version: "1.2.142", automaticInstall: true }),
        // Legacy host (automaticInstall omitted), 1 release behind -> surfaces.
        makeConnection("legacy-host", "Old Mac", { version: "1.2.144" }),
        // Actively updating right now -> excluded (zero false alarm).
        makeConnection("updating-now", "Busy PC", {
          version: "1.2.144",
          automaticInstall: false,
          hostUpdating: { startedAt: nowMs - 5_000, targetVersion: "1.2.145", platform: "win32" },
        }),
        // Self-updating DAEX Cloud box -> excluded.
        makeConnection("cloud-1", "DAEX Cloud", { version: "1.2.142", automaticInstall: false }),
        // Stable machine must not be flagged against a newer Beta build.
        makeConnection("beta-up-to-date", "Beta Mac", { version: "1.2.145-beta.2", automaticInstall: false }),
      ],
    };

    const drifted = driftedRemoteMachines(
      snapshot,
      ["1.2.145", "1.2.145-beta.2"],
      {
        selfUpdatingCloudKeys: new Set(["cloud-1"]),
        nowMs,
      },
    );

    expect(drifted.map((m) => m.id)).toEqual(["manual-1", "auto-stale", "legacy-host"]);
    expect(drifted.map((m) => m.targetVersion)).toEqual(["1.2.145", "1.2.145", "1.2.145"]);
  });
});
