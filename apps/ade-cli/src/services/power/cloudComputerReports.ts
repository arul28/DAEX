/**
 * What an ADE Cloud computer's brain tells ADE Cloud about itself at its idle
 * step (`ade serve`, wired in `runServe`): its lanes' work for the dashboard
 * (unpushed work, the pull request's state), its disk use, the files git
 * ignores that a delete would lose (the idle cleanup's warning lists them),
 * an update when it is idle and behind its channel, that it booted, and hours
 * near full CPU with no chat turn running.
 */

import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { CloudBrainAccess } from "../../../../desktop/src/main/services/adeCloud/cloudBrainAccess";
import { CLOUD_LANE_WORK_MAX_PRS, type CloudDiskUsageReport, type CloudIgnoredFiles, type CloudLaneWork, type CloudSustainedCpuReport } from "../../../../desktop/src/shared/adeCloud";
import { branchNameFromLaneRef } from "../../../../desktop/src/shared/laneBaseResolution";
import { readUnownedBranches } from "../../../../desktop/src/main/services/git/unownedBranches";
import { readCloudIgnoredFiles } from "./cloudIgnoredFiles";
import { withScopeSnapshot } from "../projects/scopeSnapshot";
import type { AdeRuntime } from "../../bootstrap";
import type { ProjectScopeRegistry } from "../projects/projectScope";
import type { ProjectRegistry } from "../projects/projectRegistry";
import { BRAND } from "../../../../desktop/src/shared/brand";
import { isAdeCloudMac } from "../../../../desktop/src/main/services/adeCloud/cloudComputerRules";
import { compareUpdateVersions } from "../../../../desktop/src/shared/updateVersions";
import { DB_COMPAT_LEVEL } from "../../../../desktop/src/shared/releaseCompat";
import { scrubFreeTextThenCut } from "../../../../desktop/src/shared/sentry/scrub";
import { probeLocalDatabaseHealth } from "../../../../desktop/src/main/services/updates/updateTransaction";
import { listLocalDatabases } from "../../../../desktop/src/main/services/startupRecovery/databaseCopies";

/**
 * After a failed update check or start, the idle step waits this long before
 * it asks again: the same wait the server's own automatic retry keeps
 * (`AUTO_RETRY_AFTER_MS` in the account directory).
 */
const UPDATE_RETRY_AFTER_MS = 60 * 60_000;

/**
 * A DAEX Cloud Mac's idle update handshake with its drive's supervisor
 * (`infra/ade-cloud-mac/drive/update.sh`): the supervisor starts the brain at
 * once (only a drive below the server's floor updates first) and writes a newer
 * release of the channel to `runtime/mac-update-due` beside it; at an idle
 * moment the brain names it in `runtime/mac-update-now` and stops, and the
 * supervisor installs it before the next brain starts.
 */
const MAC_UPDATE_DUE_FILE = "mac-update-due";
const MAC_UPDATE_NOW_FILE = "mac-update-now";
const RELEASE_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?$/;

/** Where a cloud computer's Docker keeps its data (`infra/ade-cloud/template/ade-entrypoint.sh`): made when Docker first starts. */
const DOCKER_DATA_DIR = ".docker-data";
const DOCKER_LIST_TIMEOUT_MS = 10_000;

/** Whether Docker here holds containers or volumes, which no saved copy has; null when that can't be read. */
async function readDockerData(): Promise<boolean | null> {
  // A Mac's containers sit in a virtual machine this check doesn't open.
  if (isAdeCloudMac()) return null;
  if (!fs.existsSync(path.join(os.homedir(), DOCKER_DATA_DIR))) return false;
  const lists = await Promise.all([["container", "ls", "--all", "--quiet"], ["volume", "ls", "--quiet"]].map((args) =>
    new Promise<string | null>((resolve) => {
      // Docker that isn't running answers with an error: its data stays unknown, which the page never calls safe.
      execFile("docker", args, { timeout: DOCKER_LIST_TIMEOUT_MS }, (error, stdout) => resolve(error ? null : stdout));
    })));
  if (lists.some((list) => list?.trim())) return true;
  return lists.includes(null) ? null : false;
}

export function createCloudComputerReports(deps: {
  /** This computer's ADE Cloud id (`ADE_CLOUD_INSTANCE_ID`), read once; empty when unknown. */
  instanceId: string;
  projectRegistry: Pick<ProjectRegistry, "list">;
  /** Read at call time: the registry is made after these reports are. */
  scopeRegistry: () => Pick<ProjectScopeRegistry, "getIfBooted">;
  getCloudBrainAccess: () => Promise<CloudBrainAccess>;
  version: string;
  /** `$ADE_HOME`: where a Mac's supervisor and this brain leave the update handshake. */
  adeHome: string;
  /** Stops this brain for the supervisor's update (a Mac's `SIGTERM` to itself); its loop starts the next one. */
  stopForUpdate: () => void;
  logger?: { warn(event: string, data?: unknown): void; info(event: string, data?: unknown): void };
}) {
  const { instanceId, projectRegistry, getCloudBrainAccess } = deps;
  let updateRetryAt = 0;
  // Only projects already open: the idle step never boots one to look.
  // `unread` counts projects that aren't open or whose lookup threw: what they hold wasn't read.
  // Release each snapshot before waiting for another boot or scanning disk.
  const forEachOpenRuntime = async (visit: (runtime: AdeRuntime) => Promise<void>) => {
    const scopeRegistry = deps.scopeRegistry();
    const records = projectRegistry.list();
    let read = 0;
    for (const { projectId } of records) {
      await withScopeSnapshot(async (until) => {
        const pending = scopeRegistry.getIfBooted(projectId, until);
        if (!pending) return;
        const scope = await pending.catch((error: unknown) => {
          deps.logger?.warn("cloud.project_lookup_failed", { projectId, error: error instanceof Error ? error.message : String(error) });
          return null;
        });
        if (!scope || scopeRegistry.getIfBooted(projectId, "peek") !== pending) return;
        await visit(scope.runtime);
        read++;
      });
    }
    return { read, unread: records.length - read };
  };
  /** A Mac at an idle moment: the drive's newer build, noted at start, is installed now between two brain runs. */
  const updateMacWhenIdle = (stillIdle: () => boolean): boolean => {
    const runtimeDir = path.join(deps.adeHome, "runtime");
    let target: string;
    try {
      target = fs.readFileSync(path.join(runtimeDir, MAC_UPDATE_DUE_FILE), "utf8").trim();
    } catch (error) {
      // No file: nothing newer was found at start.
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") deps.logger?.warn("cloud.mac_idle_update_unreadable", { error: error instanceof Error ? error.message : String(error) });
      return false;
    }
    if (!RELEASE_VERSION.test(target) || compareUpdateVersions(target, deps.version) <= 0 || !stillIdle()) return false;
    const asked = path.join(runtimeDir, MAC_UPDATE_NOW_FILE);
    fs.writeFileSync(`${asked}.tmp`, `${target}\n`);
    fs.renameSync(`${asked}.tmp`, asked);
    deps.logger?.info("cloud.mac_idle_update", { from: deps.version, to: target });
    deps.stopForUpdate();
    return true;
  };
  return {
    /**
     * "Work not on GitHub yet": an uncommitted file, one Archive & Reclaim set aside, or a commit no remote has
     * (`readUnsavedWork`), not commits past the lane's base. A pushed branch
     * is saved, so is what a pull request on GitHub holds, and
     * the main checkout's own commits count, as do those on a branch no lane
     * names (`readUnownedBranches`). A lane git can't read counts as
     * unsaved, so a broken read never reads "all on GitHub". Local refs first,
     * no fetch (commits they lack are looked for in GitHub's own list of
     * branches and pull requests): a branch deleted on GitHub unmerged reads as saved until the
     * next fetch prunes it. A delete fetches with prune before it reads
     * (`cloudPushWork.ts`), so no work is lost.
     */
    readWork: async (): Promise<CloudLaneWork | null> => {
      let unpushed = false;
      const prs: NonNullable<CloudLaneWork["prs"]> = [];
      const { read, unread } = await forEachOpenRuntime(async (runtime) => {
        const lanes = await runtime.laneService.list({ includeArchived: true, includeStatus: false });
        for (const lane of lanes) {
          const pr = lane.laneType === "primary" ? null : runtime.prService?.getForLane(lane.id) ?? null;
          // `getForLane` falls back to the pull request of a branch the lane had before: that one says nothing of its work now.
          if (pr && branchNameFromLaneRef(pr.headBranch) === branchNameFromLaneRef(lane.branchRef)) prs.push({ laneId: lane.id, state: pr.state, number: pr.githubPrNumber });
          if (unpushed) continue;
          try {
            const work = await runtime.laneService.readUnsavedWork(lane.id, { forDisplay: true });
            unpushed = work.dirty || work.setAside || work.unpushedCommits > 0;
          } catch (error) {
            unpushed = true;
            deps.logger?.warn("cloud.lane_work_unreadable", { laneId: lane.id, error: error instanceof Error ? error.message : String(error) });
          }
        }
        if (unpushed) return;
        try {
          unpushed = (await readUnownedBranches({ cwd: runtime.projectRoot, laneRefs: lanes.map((lane) => lane.branchRef) })).length > 0;
        } catch (error) {
          unpushed = true;
          deps.logger?.warn("cloud.branch_work_unreadable", { error: error instanceof Error ? error.message : String(error) });
        }
      });
      if (!read) return null;
      const dockerData = await readDockerData();
      return {
        checkedAt: Date.now(),
        unpushed: unpushed || unread > 0,
        prState: prs[0]?.state ?? null,
        prs: prs.slice(0, CLOUD_LANE_WORK_MAX_PRS),
        ...(dockerData != null ? { dockerData } : {}),
      };
    },
    /**
     * Every lane's files git ignores, archived lanes included (their worktrees
     * go with the computer too), summed up. Marked incomplete when a lane or a
     * project couldn't be read; null with no lane.
     */
    readIgnored: async (): Promise<CloudIgnoredFiles | null> => {
      const lanes: Array<{ worktreePath: string }> = [];
      const { unread } = await forEachOpenRuntime(async (runtime) => {
        for (const lane of await runtime.laneService.list({ includeArchived: true, includeStatus: false })) {
          if (lane.worktreePath) lanes.push({ worktreePath: lane.worktreePath });
        }
      });
      return lanes.length ? await readCloudIgnoredFiles(lanes, { logger: deps.logger, incomplete: unread > 0 }) : null;
    },
    send: async (report: CloudDiskUsageReport) => {
      const client = await (await getCloudBrainAccess()).client();
      if (!client?.reportDiskUsage) throw new Error(`no ${BRAND.CLOUD_NAME} access`);
      await client.reportDiskUsage(instanceId, report);
    },
    // Idle and behind its channel's checked image: update now (it restarts), not sleep.
    updateIfBehind: async (stillIdle: () => boolean) => {
      // A Mac has no template update: its drive's DAEX moves to the channel's newest build here, at an idle moment.
      if (isAdeCloudMac()) return updateMacWhenIdle(stillIdle);
      if (Date.now() < updateRetryAt) return false;
      const client = instanceId ? await (await getCloudBrainAccess()).client() : null;
      if (!client) return false;
      try {
        const check = await client.checkForUpdate(instanceId);
        // An update restarts the computer, and work may have started during that read.
        if (!check.behind || !stillIdle()) return false;
        await client.updateInstance(instanceId, { reason: "idle", computerIdle: true });
        return true;
      } catch (error) {
        updateRetryAt = Date.now() + UPDATE_RETRY_AFTER_MS;
        throw error;
      }
    },
    // Hours near full CPU with no chat turn or agent working (`cloudSustainedCpu.ts`): a line in the owner's daily report.
    reportSustainedCpu: async (report: CloudSustainedCpuReport) => {
      if (!instanceId) return;
      const client = await (await getCloudBrainAccess()).client();
      if (!client?.reportSustainedCpu) throw new Error(`no ${BRAND.CLOUD_NAME} access`);
      await client.reportSustainedCpu(instanceId, report);
    },
    // A DAEX Cloud Mac's busy brain, every few minutes: NoMac's idle stop counts commands, which the server runs (`touchMac`).
    reportBusy: async () => {
      if (!instanceId) return;
      const client = await (await getCloudBrainAccess()).client();
      if (!client?.reportComputerUse) throw new Error(`no ${BRAND.CLOUD_NAME} access`);
      await client.reportComputerUse(instanceId);
    },
    reportBooted: async () => {
      if (!instanceId) return { sleepWhenIdle: false };
      const access = await getCloudBrainAccess();
      // A cloud computer reporting its own boot calls the server directly:
      // `/booted` validates the instance and token itself, so a transient
      // startup `/cloud/access` failure must not lock it out for 60 s.
      const client = access.server();
      if (!client) throw new Error(`no ${BRAND.CLOUD_NAME} access`);
      const health = probeCloudBootDatabaseHealth(deps.adeHome, deps.logger);
      return await client.reportBooted(instanceId, deps.version, health);
    },
  };
}

function probeCloudBootDatabaseHealth(
  adeHome: string,
  logger?: { warn(event: string, data?: unknown): void },
): { dbHealthy: boolean; dbCompatLevel: number; dbHealthError: string | null } {
  let dbCompatLevel = DB_COMPAT_LEVEL;
  const failures: string[] = [];
  let databases: ReturnType<typeof listLocalDatabases> = [];
  try {
    databases = listLocalDatabases({ ...process.env, ADE_HOME: adeHome });
  } catch (error) {
    const detail = scrubFreeTextThenCut(error instanceof Error ? error.message : String(error), 200);
    logger?.warn("cloud.boot_db_list_failed", { error: detail });
    return { dbHealthy: false, dbCompatLevel, dbHealthError: `Database list failed: ${detail}` };
  }
  for (const database of databases) {
    if (!fs.existsSync(database.dbPath)) continue;
    const probed = probeLocalDatabaseHealth(database.dbPath, DB_COMPAT_LEVEL);
    if (probed.compat != null && probed.compat > dbCompatLevel) {
      dbCompatLevel = probed.compat;
    }
    if (!probed.ok) {
      failures.push(`${database.label}: ${scrubFreeTextThenCut(probed.error ?? "unhealthy", 120)}`);
    }
  }
  if (failures.length > 0) {
    const dbHealthError = scrubFreeTextThenCut(failures.join("; "), 450);
    logger?.warn("cloud.boot_db_unhealthy", { dbCompatLevel, dbHealthError, failedCount: failures.length });
    return { dbHealthy: false, dbCompatLevel, dbHealthError };
  }
  return { dbHealthy: true, dbCompatLevel, dbHealthError: null };
}
