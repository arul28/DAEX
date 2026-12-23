import path from "node:path";
import { SETTINGS_COPY } from "../config/dataFolderCheck";
import type { Logger } from "../logging/logger";
import type { AdeProjectEvent, AdeProjectSnapshot } from "../../../shared/types";
import { watchFileSet, type FileSetWatcher } from "../shared/fileSetWatcher";
import { nowIso } from "../shared/utils";

type ConfigReloadServiceArgs = {
  paths: {
    sharedPath: string;
    localPath: string;
    secretPath: string;
  };
  projectConfigService: {
    get: () => unknown;
    waitsForGit?: () => boolean;
  };
  adeProjectService: {
    getSnapshot: () => AdeProjectSnapshot;
  };
  automationService?: {
    reloadFromConfig?: () => void;
  } | null;
  secretService?: {
    reload?: () => unknown;
  } | null;
  logger?: Logger | null;
  onEvent?: (event: AdeProjectEvent) => void;
};

const WAIT_FOR_GIT_MS = 1_000;

export function createConfigReloadService(args: ConfigReloadServiceArgs) {
  let watcher: FileSetWatcher | null = null;
  let starting = false;
  let disposed = false;
  let debounceTimer: ReturnType<typeof setTimeout> | null = null;
  let pendingPaths = new Set<string>();

  const flushChanges = (): void => {
    debounceTimer = null;
    const paths = pendingPaths;
    pendingPaths = new Set();
    for (const filePath of paths) {
      handleChange(filePath);
    }
  };

  const scheduleChange = (filePath: string, delayMs = 300): void => {
    pendingPaths.add(filePath);
    if (debounceTimer) clearTimeout(debounceTimer);
    debounceTimer = setTimeout(flushChanges, delayMs);
  };

  const handleChange = (filePath: string): void => {
    try {
      args.projectConfigService.get();
    } catch (error) {
      args.logger?.warn("project.config_reload.validation_failed", {
        filePath,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    // Nothing is reloaded yet: git is still writing in the project.
    if (args.projectConfigService.waitsForGit?.()) return scheduleChange(filePath, WAIT_FOR_GIT_MS);

    if (filePath === args.paths.secretPath) {
      try {
        args.secretService?.reload?.();
      } catch (error) {
        args.logger?.warn("project.config_reload.secret_reload_failed", {
          filePath,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }

    try {
      args.automationService?.reloadFromConfig?.();
    } catch (error) {
      args.logger?.warn("project.config_reload.automation_reload_failed", {
        filePath,
        error: error instanceof Error ? error.message : String(error),
      });
    }

    // A half-written or malformed local.yaml makes the snapshot read throw.
    // Inside this timer that would escape as an uncaught error and skip the
    // other changed paths; the next write reloads it.
    let snapshot: AdeProjectSnapshot;
    try {
      snapshot = args.adeProjectService.getSnapshot();
    } catch (error) {
      args.logger?.warn("project.config_reload.snapshot_failed", {
        filePath,
        error: error instanceof Error ? error.message : String(error),
      });
      return;
    }
    args.onEvent?.({
      type: "config-changed",
      at: nowIso(),
      filePath,
      snapshot,
    });
  };

  return {
    async start(): Promise<void> {
      if (watcher || starting) return;
      starting = true;
      disposed = false;
      try {
        // A native watch on each file, with a slow poll only for a file that
        // is missing or refused a watch (`fileSetWatcher.ts`). The debounce
        // below waits for a write to go quiet before the reload reads it.
        const { sharedPath, localPath, secretPath } = args.paths;
        // The person's settings are in this one when the repository has its own `local.yaml`.
        const copy = path.join(path.dirname(localPath), SETTINGS_COPY);
        const next = await watchFileSet([sharedPath, localPath, secretPath, copy], (file) => scheduleChange(file === copy ? localPath : file));
        if (disposed) {
          next.close();
          return;
        }
        watcher = next;
        // Opened while git was writing: the rest of the settings is not in use yet.
        if (args.projectConfigService.waitsForGit?.()) scheduleChange(localPath, WAIT_FOR_GIT_MS);
      } finally {
        starting = false;
      }
    },

    async dispose(): Promise<void> {
      if (debounceTimer) { clearTimeout(debounceTimer); debounceTimer = null; }
      pendingPaths.clear();
      disposed = true;
      watcher?.close();
      watcher = null;
    },
  };
}

export type ConfigReloadService = ReturnType<typeof createConfigReloadService>;
