/**
 * The real seat behind Machine Desktop sessions: one desktop seat service
 * (the lane screens' `createMacDesktopService`) built for the machine, apart
 * from every project runtime's and the scouts'.
 *
 * - The service owns its session files and scratch directories. Linux keeps
 *   its X server sweep separate. Windows uses the machine's shared helper for
 *   its one private child session, just like each attached project. Its driver
 *   routes events by owner and reconciles the union of all owners' displays.
 * - Never the primary display: `isCloudMac: false` keeps even a DAEX Cloud
 *   Mac on a virtual display (the host refuses a session that is not one).
 * - No chat to ask (`requestChatInput` absent: no agent lease can be
 *   granted), no proof filing, no App Control link, no lane, no PR.
 * - No hand-off on exit: a brain restart ends machine sessions.
 */
import fs from "node:fs";
import path from "node:path";
import type { Logger } from "../../../../desktop/src/main/services/logging/logger";
import type { MacDesktopRuntimeService } from "../../../../desktop/src/main/services/macDesktop/macDesktopService";
import { createMachineDesktopInbox } from "./machineDesktopInbox";
import { createMachineDesktopHost, type MachineDesktopHost } from "./machineDesktopHost";
import { createMachineDesktopPhysical } from "./machineDesktopPhysical";
import { readPhysicalConsent } from "./machineDesktopPhysicalConsent";
import { physicalDriverBinary } from "../../../../desktop/src/main/services/shared/shareScreen";
import { startPhysicalDriver } from "./machineDesktopPhysicalDriver";

/** Where machine sessions keep their state: `<ADE home>/machine-desktop`. */
export function machineDesktopRoot(adeDir: string): string {
  return path.join(adeDir, "machine-desktop");
}

/** Loaded on the first session, so a brain that never opens one never loads the seat code. */
export async function createMachineDesktopSeat(args: {
  adeDir: string;
  logger: Logger;
  platform?: NodeJS.Platform;
}): Promise<MacDesktopRuntimeService> {
  const [{ createMacDesktopService }, { createWindowsDesktopSeatAdapter }, { createLinuxDesktopSeatAdapter }] = await Promise.all([
    import("../../../../desktop/src/main/services/macDesktop/macDesktopService"),
    import("../../../../desktop/src/main/services/windowsDesktop/windowsDesktopSeatProvider"),
    import("../../../../desktop/src/main/services/linuxDesktop/linuxDesktopSeatProvider"),
  ]);
  const platform = args.platform ?? process.platform;
  const root = machineDesktopRoot(args.adeDir);
  const seatHome = path.join(root, "seat");
  const projectRoot = path.join(root, "root");
  for (const dir of [root, seatHome, projectRoot]) {
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    } catch {
      // The service reports its own failure on first use.
    }
  }
  const settings = new Map<string, unknown>();
  return createMacDesktopService({
    projectRoot,
    logger: args.logger,
    platform,
    seat: platform === "win32"
      ? createWindowsDesktopSeatAdapter({ logger: args.logger, adeHome: args.adeDir })
      : platform === "linux"
        ? createLinuxDesktopSeatAdapter({ logger: args.logger, adeHome: seatHome })
        : null,
    adeHome: seatHome,
    isCloudMac: false,
    handOffAppsOnExit: false,
    // A session's apps start in its own scratch folder, never a project.
    resolveLaneWorktreePath: (laneId: string): string | null => {
      if (!/^mdesk-[0-9a-f]{16}$/.test(laneId)) return null;
      const dir = path.join(root, "sessions", laneId);
      try {
        fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
      } catch {
        return null;
      }
      return dir;
    },
    resolveLaneName: () => null,
    resolvePrimaryPrUrl: () => null,
    ingestArtifacts: null,
    requestChatInput: null,
    appControlLaneForProcess: null,
    // Session settings (resolution) live in memory: nothing here outlives the brain.
    readSetting: <T,>(key: string): T | null => (settings.has(key) ? settings.get(key) as T : null),
    writeSetting: (key: string, value: unknown) => {
      settings.set(key, value);
    },
  });
}

/** The brain's one Machine Desktop host, on this machine's real seat. */
export function createMachineDesktopHostForMachine(args: {
  adeDir: string;
  logger: Logger;
  machineLabel?: () => string | null;
  signedInUserId: () => string | null;
}): MachineDesktopHost {
  let service: MacDesktopRuntimeService | null = null;
  let streamFor: typeof import("../../../../desktop/src/main/services/macDesktop/macDesktopSyncStream").createMacDesktopSyncStreamFor | null = null;
  return createMachineDesktopHost({
    logger: args.logger,
    createSeat: async () => {
      const [created, streamModule] = await Promise.all([
        createMachineDesktopSeat({ adeDir: args.adeDir, logger: args.logger }),
        import("../../../../desktop/src/main/services/macDesktop/macDesktopSyncStream"),
      ]);
      service = created;
      streamFor = streamModule.createMacDesktopSyncStreamFor;
      return created;
    },
    // Called only after `createSeat` resolved, with the same service.
    createStream: () => {
      if (!service || !streamFor) throw new Error("The machine desktop seat is not ready.");
      return streamFor(service, args.logger);
    },
    inbox: createMachineDesktopInbox({ adeDir: args.adeDir }),
    physical: createMachineDesktopPhysical({
      platform: process.platform,
      available: () => physicalDriverBinary() !== null,
      consent: () => readPhysicalConsent(args.adeDir),
      signedInUserId: args.signedInUserId,
      startDriver: () => startPhysicalDriver({ adeDir: args.adeDir, logger: args.logger }),
      logger: args.logger,
    }),
    ...(args.machineLabel ? { machineLabel: args.machineLabel } : {}),
  });
}
