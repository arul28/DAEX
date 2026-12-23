import fs from "node:fs";
import path from "node:path";

import type { MachineAdeLayout } from "../../../../../ade-cli/src/services/projects/machineLayout";
import { deriveProjectId, ProjectRegistry, type ProjectRegistry as ProjectRegistryType } from "../../../../../ade-cli/src/services/projects/projectRegistry";
import { isCodedError, PROJECT_PRIVATE_FILES_CODE } from "../../../shared/codedError";
import { assertDataFolderIsOwnNow, isInRepository } from "../config/dataFolderCheck";
import type { RecentProject } from "../state/globalState";
import { defaultHomeSpellings, resolveDefaultAdeHome, resolveProjectAdeDir } from "../../../shared/adeDirNames";

export const MACHINE_STATE_MIGRATION_MARKER = ".migrated-v2";

export type MachineStateMigrationResult = {
  didRun: boolean;
  /** Git could not say whose a secret is, so it was left where it is: the next launch has to run this again. */
  isUndecided: boolean;
  shouldShowNotice: boolean;
  markerPath: string;
};

type MachineStateMigrationArgs = {
  layout: MachineAdeLayout;
  recentProjects: RecentProject[];
  projectRegistry?: Pick<ProjectRegistryType, "add" | "databaseUse">;
};

function buildMachineLayout(adeDir: string): MachineAdeLayout {
  const secretsDir = path.join(adeDir, "secrets");
  const sockDir = path.join(adeDir, "sock");
  return {
    adeDir,
    projectsPath: path.join(adeDir, "projects.json"),
    secretsDir,
    sockDir,
    socketPath: path.join(sockDir, "ade.sock"),
    desktopBridgeSocketPath: path.join(sockDir, "desktop-bridge.sock"),
    binDir: path.join(adeDir, "bin"),
    runtimeDir: path.join(adeDir, "runtime"),
  };
}

function stableLayoutForChannelHome(layout: MachineAdeLayout): MachineAdeLayout | null {
  const homeName = path.basename(layout.adeDir);
  if (!defaultHomeSpellings("alpha", path.dirname(layout.adeDir)).some((home) => path.basename(home) === homeName)) return null;
  const stableAdeDir = resolveDefaultAdeHome(null, path.dirname(layout.adeDir));
  if (path.resolve(stableAdeDir) === path.resolve(layout.adeDir)) return null;
  return buildMachineLayout(stableAdeDir);
}

function readObjectFile(filePath: string): Record<string, unknown> {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8")) as unknown;
    return parsed && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : {};
  } catch {
    return {};
  }
}

function markerPath(layout: MachineAdeLayout): string {
  return path.join(layout.adeDir, MACHINE_STATE_MIGRATION_MARKER);
}

type LegacySecrets = {
  layout: MachineAdeLayout;
  registry: Pick<ProjectRegistryType, "databaseUse">;
  recentProjects: RecentProject[];
  /** Whether git could not say whose one of them is. */
  isUndecided: boolean;
};

/**
 * A project's own copy of one of this computer's sync secrets, or null: none,
 * or one its repository may have brought, which must not pair a device here.
 */
function legacySecretIn(from: LegacySecrets, { rootPath }: RecentProject, fileName: string): string | null {
  const adeDir = resolveProjectAdeDir(rootPath);
  const source = path.join(adeDir, "secrets", fileName);
  if (!fs.existsSync(source)) return null;
  let isTheirs: boolean | null;
  try {
    assertDataFolderIsOwnNow(rootPath, () => from.registry.databaseUse(deriveProjectId(rootPath), rootPath));
    isTheirs = isInRepository(adeDir, `secrets/${fileName}`);
  } catch (error) {
    isTheirs = isCodedError(error, PROJECT_PRIVATE_FILES_CODE) ? true : null;
  }
  from.isUndecided ||= isTheirs === null;
  return isTheirs === false ? source : null;
}

function copyFirstLegacySecret(from: LegacySecrets, fileName: string): void {
  const target = path.join(from.layout.secretsDir, fileName);
  if (fs.existsSync(target)) return;
  for (const project of from.recentProjects) {
    const source = legacySecretIn(from, project, fileName);
    if (!source) continue;
    try {
      fs.copyFileSync(source, target, fs.constants.COPYFILE_EXCL);
      fs.chmodSync(target, 0o600);
    } catch {
      // Best effort migration; the project-local copy remains for rollback.
    }
    return;
  }
}

function mergePairedDevices(from: LegacySecrets): void {
  const pairedDevicesPath = path.join(from.layout.secretsDir, "sync-paired-devices.json");
  const pairedDevices = fs.existsSync(pairedDevicesPath)
    ? readObjectFile(pairedDevicesPath)
    : {};
  let pairedDevicesChanged = false;
  for (const project of from.recentProjects) {
    const source = legacySecretIn(from, project, "sync-paired-devices.json");
    if (!source) continue;
    const legacy = readObjectFile(source);
    for (const [deviceId, record] of Object.entries(legacy)) {
      if (!deviceId.trim() || Object.prototype.hasOwnProperty.call(pairedDevices, deviceId)) continue;
      pairedDevices[deviceId] = record;
      pairedDevicesChanged = true;
    }
  }
  if (pairedDevicesChanged || !fs.existsSync(pairedDevicesPath)) {
    fs.writeFileSync(pairedDevicesPath, `${JSON.stringify(pairedDevices, null, 2)}\n`, { mode: 0o600 });
  }
}

function stableRegistryProjectsForChannelHome(layout: MachineAdeLayout): RecentProject[] {
  const stableLayout = stableLayoutForChannelHome(layout);
  if (!stableLayout || !fs.existsSync(stableLayout.projectsPath)) return [];
  try {
    return new ProjectRegistry(stableLayout).listRecent().map((project) => ({
      rootPath: project.rootPath,
      displayName: project.displayName,
      lastOpenedAt: new Date(project.lastOpenedAt).toISOString(),
    }));
  } catch {
    return [];
  }
}

export function readMachineRegistryRecentProjects(
  layout: MachineAdeLayout,
  legacyRecentProjects: RecentProject[] = [],
): RecentProject[] {
  const projects = [
    ...registryProjectsAsRecent(layout, legacyRecentProjects),
    ...stableRegistryProjectsForChannelHome(layout),
  ];
  return uniqueProjects(projects);
}

function registryProjectsAsRecent(
  layout: MachineAdeLayout,
  legacyRecentProjects: RecentProject[],
): RecentProject[] {
  try {
    const registry = new ProjectRegistry(layout, {
      legacyRecentProjectRoots: legacyRecentProjects
        .filter((project) => !project.remote)
        .map((project) => project.rootPath),
    });
    registry.list();
    for (const project of legacyRecentProjects) {
      if (project.remote) continue;
      const existing = registry.findByRootPath(project.rootPath);
      if (existing) {
        registry.setCatalogVisibilityByRootPath(
          project.rootPath,
          "recent",
          "desktop",
        );
        continue;
      }
      if (!fs.existsSync(path.join(project.rootPath, ".git"))) continue;
      try {
        registry.add(project.rootPath, {
          catalogVisibility: "recent",
          registrationSource: "desktop",
        });
      } catch {
        // One project that is refused leaves the others in the list.
      }
    }
    return registry.listRecent().map((project) => ({
      rootPath: project.rootPath,
      displayName: project.displayName,
      lastOpenedAt: new Date(project.lastOpenedAt).toISOString(),
    }));
  } catch {
    return [];
  }
}

function uniqueProjects(projects: RecentProject[]): RecentProject[] {
  const seen = new Set<string>();
  const unique: RecentProject[] = [];
  for (const project of projects) {
    const rootPath = path.resolve(project.rootPath);
    if (seen.has(rootPath)) continue;
    seen.add(rootPath);
    unique.push({ ...project, rootPath });
  }
  return unique;
}

export function runMachineStateMigration(args: MachineStateMigrationArgs): MachineStateMigrationResult {
  const marker = markerPath(args.layout);
  if (fs.existsSync(marker)) {
    return { didRun: false, isUndecided: false, shouldShowNotice: false, markerPath: marker };
  }

  // Only this computer's projects. A recent project on another computer keeps
  // that computer's folder, which can exist here too (the same path on two
  // Macs, a shared disk): it is not this computer's project.
  const migrationProjects = uniqueProjects([
    ...args.recentProjects.filter((project) => !project.remote),
    ...readMachineRegistryRecentProjects(args.layout, args.recentProjects),
  ]);
  const hadExistingUserState =
    migrationProjects.length > 0 || fs.existsSync(args.layout.secretsDir);
  fs.mkdirSync(args.layout.secretsDir, { recursive: true, mode: 0o700 });

  const projectRegistry = args.projectRegistry ?? new ProjectRegistry(args.layout);
  const from: LegacySecrets = { layout: args.layout, registry: projectRegistry, recentProjects: migrationProjects, isUndecided: false };
  copyFirstLegacySecret(from, "sync-bootstrap-token");
  copyFirstLegacySecret(from, "sync-pin.json");
  mergePairedDevices(from);

  for (const project of migrationProjects) {
    if (!fs.existsSync(resolveProjectAdeDir(project.rootPath))) continue;
    try {
      projectRegistry.add(project.rootPath, {
        catalogVisibility: "recent",
        registrationSource: "desktop",
      });
    } catch {
      // Ignore projects that disappeared or became unreadable during startup.
    }
  }

  return { didRun: true, isUndecided: from.isUndecided, shouldShowNotice: hadExistingUserState, markerPath: marker };
}

export function markMachineStateMigrationComplete(args: {
  layout: MachineAdeLayout;
  completedAt?: Date;
}): void {
  const marker = markerPath(args.layout);
  fs.mkdirSync(args.layout.adeDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(marker, `${(args.completedAt ?? new Date()).toISOString()}\n`, { mode: 0o600 });
}
