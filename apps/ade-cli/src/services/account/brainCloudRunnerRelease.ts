/**
 * The brain's one releaser of borrowed DAEX Cloud computers
 * (`cloudRunnerRelease.ts`): its queue file, the account it works for, and the
 * cloud computers it lists, sleeps and deletes. Started once by a brain with
 * its own machine authority; an embedded guest has none.
 */

import path from "node:path";
import { cloudNoProviderSentence, onCloudAccessAnswerChanged, readCloudAccessState } from "../../../../desktop/src/main/services/adeCloud/cloudAccess";
import { cloudAccessKey } from "../../../../desktop/src/main/services/adeCloud/cloudAccessMemory";
import type { CloudBrainAccess } from "../../../../desktop/src/main/services/adeCloud/cloudBrainAccess";
import {
  createCloudRunnerReleaser,
  setCloudRunnerReleaser,
  type CloudRunnerReleaseMachines,
} from "../../../../desktop/src/main/services/adeCloud/cloudRunnerRelease";
import type { AccountAuthService } from "./accountAuthService";

type Logger = {
  debug: (event: string, data?: Record<string, unknown>) => void;
  info: (event: string, data?: Record<string, unknown>) => void;
  warn: (event: string, data?: Record<string, unknown>) => void;
  error: (event: string, data?: Record<string, unknown>) => void;
};

export function startBrainCloudRunnerRelease(args: {
  adeDir: string;
  appVersion: string;
  auth: AccountAuthService;
  cloudAccess: () => Promise<CloudBrainAccess>;
  directoryBaseUrl: () => string | null;
  logger: Logger;
}): { stop(): void } {
  const { auth, logger } = args;

  let machines: Promise<CloudRunnerReleaseMachines> | null = null;
  const getMachines = (): Promise<CloudRunnerReleaseMachines> => {
    machines ??= Promise.all([
      import("../../../../desktop/src/main/services/adeCloud/cloudMachines"),
      import("./accountMachineDirectoryService"),
      args.cloudAccess(),
    ]).then(([{ createCloudMachines }, { AccountMachineDirectoryService }, access]) => createCloudMachines({
      client: () => access.client(),
      whyNoClient: () => cloudNoProviderSentence(access.credentials),
      accountId: () => auth.getStatus().userId ?? null,
      removeAccountMachine: async (machineKey) => await new AccountMachineDirectoryService(auth, {
        appVersion: args.appVersion,
        directoryBaseUrl: args.directoryBaseUrl,
      }).deleteMachine(machineKey),
      logger,
    })).catch((error) => {
      // Built again on the next use.
      machines = null;
      throw error;
    });
    return machines;
  };

  /** The queue's account key, or null: never one without the directory, which would hide the account's waiting deletes. */
  const accountId = (): string | null => {
    const status = auth.getStatus();
    const userId = status.signedIn === true ? status.userId?.trim() : null;
    if (!userId) return null;
    try {
      const directory = args.directoryBaseUrl();
      return directory ? cloudAccessKey(directory, userId) : null;
    } catch (error) {
      logger.warn("cloud.runner_release_directory_unreadable", { error: error instanceof Error ? error.message : String(error) });
      return null;
    }
  };

  const releaser = createCloudRunnerReleaser({
    filePath: path.join(args.adeDir, "cloud", "runner-releases.json"),
    accountId,
    accessState: async () => await readCloudAccessState((await args.cloudAccess()).credentials),
    machines: getMachines,
    logger,
  });
  setCloudRunnerReleaser(releaser);
  const stopAccessWatch = onCloudAccessAnswerChanged(() => releaser.kick());
  // Signed out, nothing is due and no timer runs; the access answer does not always change at the next sign-in.
  const stopSignInWatch = auth.onSignedIn(() => releaser.kick());
  releaser.kick();

  return {
    stop() {
      stopAccessWatch();
      stopSignInWatch();
      releaser.dispose();
      setCloudRunnerReleaser(null);
    },
  };
}
