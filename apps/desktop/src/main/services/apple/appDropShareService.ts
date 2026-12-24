import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { BRAND } from "../../../shared/brand";
import { markExpected } from "../../../shared/expectedError";
import type { Logger } from "../logging/logger";
import { resolvePathWithinRoot } from "../shared/utils";
import { createAppDropShareProvider, type AppDropVaultStore } from "./appDropShareProvider";
import { appleWorkspacePath, entersDaexData } from "./appleWorkspace";
import { buildAppDropScopeKeys, resolveAppDropProjectIdentity } from "./appDropVault";
import { buildUnsignedIpa, planUnsignedIpaBuild, type CloudUnsignedIpaFn } from "./unsignedIpaBuilder";

/**
 * `daex apple share` for one project: build (or take) an unsigned `.ipa`,
 * publish or update the lane's AppDrop link, dry-run it, revoke it, and read
 * its crash reports. Holds the account pinning, the vault scope and the lane
 * fences; the HTTP protocol lives in `appDropShareProvider.ts`, the key
 * storage in `appDropVault.ts`.
 */

export type ShareTargetArgs = {
  laneId?: string | null;
  projectRoot?: string | null;
  ipaPath?: string | null;
  path?: string | null;
  preferCloud?: boolean;
  updateLink?: string | null;
  manageKey?: string | null;
  forceNewLink?: boolean;
  agentCaller?: boolean;
  /** Set by the brain for an agent on this computer: it may name the person's own app folder outside its lane. */
  localCaller?: boolean;
};

export type ShareAppArgs = ShareTargetArgs & {
  scheme?: string | null;
  configuration?: string | null;
  clean?: boolean;
  xcode?: string | null;
  label?: string | null;
  force?: boolean;
  chatSessionId?: string | null;
};

export type AppDropShareServiceDeps = {
  projectRoot: string;
  logger: Pick<Logger, "info" | "warn">;
  /** Ends a local build when the project closes. */
  signal?: AbortSignal;
  /**
   * The build root: for an agent, its `projectRoot` inside its lane's worktree,
   * or (an agent on this computer) the person's own app folder outside it as
   * `resolveAppleNamedFolder` allows; for a person, as given.
   */
  resolveRoot: (scope: { laneId?: string | null; projectRoot?: string | null; agentCaller?: boolean; localCaller?: boolean }) => Promise<string>;
  /**
   * The resolved root is the person's own app folder, outside the lane and
   * this project: its link is saved under that folder, never the lane's (two
   * apps with one bundle ID would update each other's link), and the lane's
   * badge is left alone.
   */
  isStandaloneRoot?: (root: string, laneId: string | null) => boolean | Promise<boolean>;
  vault?: AppDropVaultStore | null;
  deviceVault?: AppDropVaultStore | null;
  getAccountId?: () => string | null;
  cloudUnsignedIpa?: ((args: Parameters<CloudUnsignedIpaFn>[0] & { laneId?: string | null; chatSessionId?: string | null; standaloneRoot?: string | null }) => ReturnType<CloudUnsignedIpaFn>) | null;
  /** One closed product fact per outcome (`APPLE_DEVICE_ANALYTICS_OUTCOMES`); deduplicated by the caller. */
  captureAnalytics?: (outcome: "appdrop_shared" | "appdrop_revoked") => void;
  /** DAEX Mobile's per-lane AppDrop badge. */
  badges?: {
    setLaneAppDropShare(laneId: string, share: { shareUrl: string; dropId: string; appName: string | null; version: string | null; updatedAt: string }): void;
    clearLaneAppDropShare?(laneId: string): void;
  } | null;
};

/** `folder` relative to the repository it is in (`.` at its top, or with no repository): stable across computers. */
function repoRelativeFolder(folder: string): string {
  for (let cursor = folder; ; cursor = path.dirname(cursor)) {
    if (fs.existsSync(path.join(cursor, ".git"))) return path.relative(cursor, folder).split(path.sep).join("/") || ".";
    if (path.dirname(cursor) === cursor) return ".";
  }
}

export function createAppDropShareService(deps: AppDropShareServiceDeps) {
  /** Lanes whose AppDrop badge this project's service published, and the drop each shows (cleared on dispose). */
  const badgeDropByLane = new Map<string, string>();
  /** Bumped when a lane is archived or deleted; a share started before then stops before its next request. */
  const laneGenerations = new Map<string, number>();
  let disposed = false;

  /**
   * The provider for one call, its stores pinned to the account signed in when
   * it started: after a switch, reads find nothing and writes are refused.
   * `writable: false` for the read-only verbs. The device store's keys carry
   * the account, so two accounts on one computer never see each other's links.
   */
  const providerFor = (writable: boolean) => {
    const startAccountId = deps.getAccountId?.() ?? null;
    const isSameAccount = (): boolean => (deps.getAccountId?.() ?? null) === startAccountId;
    const pin = (store: AppDropVaultStore | null | undefined, prefix: string): AppDropVaultStore | null => (store
      ? {
        ...(!prefix && startAccountId && store.listKeys
          ? { listKeys: () => isSameAccount() ? store.listKeys!() : { keys: [], incomplete: true } }
          : {}),
        get: (key) => (isSameAccount() ? store.get(`${prefix}${key}`) : null),
        set: (key, value) => (writable && isSameAccount() ? store.set(`${prefix}${key}`, value) : false),
      }
      : null);
    const accountTag = createHash("sha256").update(startAccountId ?? "signed-out").digest("hex").slice(0, 16);
    const provider = createAppDropShareProvider({ vault: pin(deps.vault, ""), deviceVault: pin(deps.deviceVault, `device:${accountTag}:`) });
    return { provider, isSameAccount, signedIn: startAccountId !== null };
  };

  /**
   * The vault keys for this project + lane: origin-keyed so every computer
   * finds the same link, plus the older path key. The person's own app folder
   * (`standaloneRoot`) is keyed by that folder instead.
   */
  const scopeFor = async (laneId: string | null | undefined, standaloneRoot: string | null = null) => {
    const owner = standaloneRoot ?? deps.projectRoot;
    const identity = await resolveAppDropProjectIdentity(owner);
    // Two app folders in one repository share its origin: the folder's place
    // in that repository tells them apart, the same on every computer.
    const keys = buildAppDropScopeKeys(owner, standaloneRoot ? `folder:${repoRelativeFolder(standaloneRoot)}` : laneId?.trim() || "default", identity);
    return { vaultScopeKey: keys.primary, legacyVaultScopeKeys: keys.legacy };
  };

  /** A named root's own scope: the person's own app folder when it is one, else the lane's. */
  const scopeForRoot = async (target: { laneId?: string | null; projectRoot?: string | null; agentCaller?: boolean; localCaller?: boolean }) => {
    if (!target.projectRoot?.trim() || !deps.isStandaloneRoot) return scopeFor(target.laneId);
    const root = await deps.resolveRoot({
      laneId: target.laneId ?? null, projectRoot: target.projectRoot, agentCaller: target.agentCaller === true, localCaller: target.localCaller === true,
    });
    return scopeFor(target.laneId, await deps.isStandaloneRoot(root, target.laneId ?? null) ? root : null);
  };

  /** The build root, the app folder and the `.ipa`, each confined to the caller's lane (an agent never names another root). */
  const resolveShareTarget = async (target: ShareTargetArgs) => {
    const scopedRoot = await deps.resolveRoot({
      laneId: target.laneId ?? null,
      projectRoot: target.projectRoot ?? null,
      agentCaller: target.agentCaller === true,
      localCaller: target.localCaller === true,
    });
    let safeSubPath = target.path != null ? appleWorkspacePath(scopedRoot, target.path) : null;
    const ipaPath = target.ipaPath != null ? appleWorkspacePath(scopedRoot, target.ipaPath, "file") : null;
    // An app's folder or `.ipa` never lives in DAEX's own data, where other lanes nest.
    for (const [flag, inside] of [["--path", safeSubPath], ["the .ipa", ipaPath]] as const) {
      if (inside && entersDaexData(path.relative(scopedRoot, inside))) {
        throw markExpected(new Error(`${flag} ${path.relative(scopedRoot, inside)} is inside ${BRAND.NAME}'s own data, where other lanes work; nothing was built or shared. Name the app's own folder.`), "user");
      }
    }
    if (!ipaPath && !/\.(xcodeproj|xcworkspace)$/i.test(safeSubPath ?? "")) {
      const supplied = safeSubPath ?? scopedRoot;
      const { detectAppleAppFact } = await import("./applePlanAppDetect");
      const { candidateTargets } = await detectAppleAppFact({ rootPath: supplied });
      if (candidateTargets.length === 1) {
        safeSubPath = appleWorkspacePath(supplied, candidateTargets[0]!.path);
      }
    }
    const standaloneRoot = deps.isStandaloneRoot && await deps.isStandaloneRoot(scopedRoot, target.laneId ?? null) ? scopedRoot : null;
    return {
      scopedRoot,
      safeSubPath,
      subPath: safeSubPath ? path.relative(scopedRoot, safeSubPath) || null : null,
      ipaPath,
      standaloneRoot,
      scope: await scopeFor(target.laneId, standaloneRoot),
    };
  };

  /** `--dry-run`: what a share would do, read from disk only. No build, no cloud job, no request to AppDrop, nothing saved. */
  async function dryRun(target: ShareTargetArgs = {}) {
    const { provider, signedIn } = providerFor(false);
    const { scopedRoot, safeSubPath, subPath, ipaPath, scope } = await resolveShareTarget(target);
    const buildPlan = ipaPath
      ? null
      : await planUnsignedIpaBuild(
        { projectRoot: scopedRoot, subPath, preferCloud: target.preferCloud ?? false },
        { cloudAvailable: Boolean(deps.cloudUnsignedIpa) && signedIn },
      );
    const inspected = await provider.dryRun({
      ipaPath,
      allowedRoot: scopedRoot,
      projectRoot: safeSubPath ?? scopedRoot,
      ...scope,
      updateLink: target.updateLink ?? null,
      manageKey: target.manageKey ?? null,
      forceNewLink: target.forceNewLink ?? false,
    });
    const blockers = [...(buildPlan?.blockers ?? []), ...inspected.blockers];
    const source = buildPlan?.buildsOn === "cloud"
      ? `Your source goes to ${BRAND.CLOUD_NAME}. AppDrop gets the app.`
      : "Your source stays here. AppDrop gets only the app.";
    const install = "Open the link in Safari on iPhone. First install needs Developer Mode, AppDrop’s VPN profile and a free Apple ID.";
    const link = inspected.linkAction === "update"
      ? `Update ${inspected.existingShareUrl ?? "the saved link"}.`
      : inspected.linkAction === "unknown"
        ? "Reuse the saved link for the same app, otherwise create a public link."
        : "Create a public link anyone can use.";
    return {
      ...inspected,
      ipaSource: ipaPath ? "prebuilt" : "build",
      build: buildPlan,
      ready: blockers.length === 0,
      blockers,
      wouldDo: [source, install, link],
    };
  }

  async function share(shareArgs: ShareAppArgs = {}) {
    const laneKey = shareArgs.laneId?.trim() || null;
    const startGeneration = laneKey ? laneGenerations.get(laneKey) ?? 0 : 0;
    const { provider, isSameAccount } = providerFor(true);
    const stillCurrent = (): boolean => !disposed
      && isSameAccount()
      && (!laneKey || (laneGenerations.get(laneKey) ?? 0) === startGeneration);
    const { scopedRoot, safeSubPath, subPath, ipaPath: givenIpa, scope, standaloneRoot } = await resolveShareTarget(shareArgs);

    let ipaPath = givenIpa;
    let builtOn: "prebuilt" | "local-mac" | "cloud" = "prebuilt";
    let buildJob: string | null = null;
    let buildSeconds: number | null = null;
    let ownedTempIpaPath: string | null = null;
    if (!ipaPath) {
      const cloudBuild: CloudUnsignedIpaFn | undefined = deps.cloudUnsignedIpa
        ? (cloudArgs) => deps.cloudUnsignedIpa!({ ...cloudArgs, laneId: shareArgs.laneId ?? null, chatSessionId: shareArgs.chatSessionId ?? null, standaloneRoot })
        : undefined;
      const built = await buildUnsignedIpa(
        {
          projectRoot: scopedRoot,
          subPath,
          scheme: shareArgs.scheme ?? null,
          configuration: shareArgs.configuration ?? "Release",
          clean: shareArgs.clean ?? false,
          preferCloud: shareArgs.preferCloud ?? false,
          xcode: shareArgs.xcode ?? null,
        },
        {
          cloudBuild,
          signal: deps.signal,
          onBuildWaiting: (active) => deps.logger.info("apple.xcode_build_waiting", { build: "share", laneId: shareArgs.laneId ?? null, behind: active.label }),
        },
      );
      ipaPath = built.ipaPath;
      builtOn = built.builtOn;
      buildJob = built.job ?? null;
      buildSeconds = built.seconds;
      ownedTempIpaPath = built.ipaPath;
    }

    try {
      // Always scoped by project + lane (not label), so `share` and `share crashes` read the same saved link.
      const shared = await provider.share({
        ipaPath,
        projectRoot: safeSubPath ?? scopedRoot,
        allowedRoot: ownedTempIpaPath ? null : scopedRoot,
        ...scope,
        beforeUpload: () => {
          if (!stillCurrent()) {
            throw markExpected(new Error(
              `The AppDrop share stopped before uploading: the lane was archived, the account changed, or ${BRAND.NAME} is shutting down. Nothing more was published.`,
            ), "user");
          }
        },
        label: shareArgs.label ?? null,
        forceNewLink: shareArgs.forceNewLink ?? false,
        force: shareArgs.force ?? false,
        updateLink: shareArgs.updateLink ?? null,
        manageKey: shareArgs.manageKey ?? null,
      });
      if (laneKey && !standaloneRoot && deps.badges && stillCurrent()) {
        badgeDropByLane.set(laneKey, shared.dropId);
        deps.badges.setLaneAppDropShare(laneKey, {
          shareUrl: shared.shareUrl,
          dropId: shared.dropId,
          appName: shared.appName,
          version: shared.shortVersion ? `${shared.shortVersion} (${shared.version})` : shared.version,
          updatedAt: new Date().toISOString(),
        });
      }
      deps.captureAnalytics?.("appdrop_shared");
      return {
        ...shared,
        builtOn,
        ...(buildJob ? { buildJob } : {}),
        ...(buildSeconds != null ? { buildSeconds } : {}),
      };
    } finally {
      if (ownedTempIpaPath) removeBuiltIpa(ownedTempIpaPath, deps.logger);
    }
  }

  /** `daex apple share revoke`: ask AppDrop to delete a link and drop DAEX's saved key for it. */
  async function revoke(revokeArgs: { laneId?: string | null; projectRoot?: string | null; agentCaller?: boolean; localCaller?: boolean; link?: string | null; all?: boolean; forget?: boolean; dryRun?: boolean } = {}) {
    const { provider, isSameAccount } = providerFor(revokeArgs.dryRun !== true);
    const result = await provider.revoke({
      beforeRevoke: () => {
        if (disposed || !isSameAccount()) throw markExpected(new Error("AppDrop account changed. Retry revocation."), "user");
      },
      linkOrId: revokeArgs.link ?? null,
      ...(await scopeForRoot(revokeArgs)),
      all: revokeArgs.all === true,
      forget: revokeArgs.forget === true,
      dryRun: revokeArgs.dryRun === true,
    });
    if (result.revoked.some((item) => item.remote === "deleted")) deps.captureAnalytics?.("appdrop_revoked");
    // The badge goes only when the link it shows is the one revoked.
    const laneKey = revokeArgs.laneId?.trim() || null;
    const badgeDrop = laneKey ? badgeDropByLane.get(laneKey) : undefined;
    if (!result.dryRun && laneKey && badgeDrop && result.revoked.some((item) => item.forgotten && item.dropId === badgeDrop)) {
      deps.badges?.clearLaneAppDropShare?.(laneKey);
      badgeDropByLane.delete(laneKey);
    }
    return result;
  }

  /** Crash reports for the lane's link (or a named one). Read-only: never writes the vault or the disk. */
  async function crashes(crashArgs: { laneId?: string | null; projectRoot?: string | null; agentCaller?: boolean; localCaller?: boolean; link?: string | null; manageKey?: string | null } = {}) {
    const { provider } = providerFor(false);
    return provider.fetchCrashLogs({
      linkOrId: crashArgs.link ?? null,
      ...(await scopeForRoot(crashArgs)),
      manageKey: crashArgs.manageKey ?? null,
      outDir: null,
    });
  }

  /** The same, with each report saved under `outDir` (confined to the caller's lane). */
  async function crashesDownload(crashArgs: {
    laneId?: string | null;
    projectRoot?: string | null;
    link?: string | null;
    manageKey?: string | null;
    outDir?: string | null;
    agentCaller?: boolean;
    localCaller?: boolean;
  } = {}) {
    const requestedOutDir = crashArgs.outDir?.trim();
    if (!requestedOutDir) throw new Error("shareCrashesDownload requires outDir.");
    const { provider } = providerFor(false);
    const scopedRoot = await deps.resolveRoot({
      laneId: crashArgs.laneId ?? null,
      projectRoot: crashArgs.projectRoot ?? null,
      agentCaller: crashArgs.agentCaller === true,
      localCaller: crashArgs.localCaller === true,
    });
    return provider.fetchCrashLogs({
      linkOrId: crashArgs.link ?? null,
      ...(await scopeForRoot(crashArgs)),
      manageKey: crashArgs.manageKey ?? null,
      outDir: resolvePathWithinRoot(scopedRoot, requestedOutDir, { allowMissing: true }),
      allowedRoot: scopedRoot,
    });
  }

  return {
    share,
    dryRun,
    revoke,
    crashes,
    crashesDownload,
    /** A lane was archived or deleted: its badge goes, and a share still building for it stops before uploading. */
    onLaneRemoved(laneId: string): void {
      laneGenerations.set(laneId, (laneGenerations.get(laneId) ?? 0) + 1);
      deps.badges?.clearLaneAppDropShare?.(laneId);
      badgeDropByLane.delete(laneId);
    },
    /** Clears only the badges this project's service published, never another project's on the shared host. */
    dispose(): void {
      disposed = true;
      for (const laneId of [...badgeDropByLane.keys()]) {
        deps.badges?.clearLaneAppDropShare?.(laneId);
        badgeDropByLane.delete(laneId);
      }
    },
  };
}

export type AppDropShareService = ReturnType<typeof createAppDropShareService>;

/** Deletes a share's own temporary `.ipa` and its `ade-unsigned-ipa-*` folder; a failure is logged, never thrown. */
function removeBuiltIpa(ipaPath: string, logger: Pick<Logger, "warn">): void {
  try {
    fs.rmSync(ipaPath, { force: true, maxRetries: 3, retryDelay: 50 });
  } catch (cleanupError) {
    logger.warn("apple.share_temp_ipa_cleanup_failed", { path: ipaPath, error: cleanupError instanceof Error ? cleanupError.message : String(cleanupError) });
  }
  const parentDir = path.dirname(ipaPath);
  if (!path.basename(parentDir).startsWith("ade-unsigned-ipa-")) return;
  try {
    fs.rmSync(parentDir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  } catch (cleanupError) {
    logger.warn("apple.share_temp_dir_cleanup_failed", { path: parentDir, error: cleanupError instanceof Error ? cleanupError.message : String(cleanupError) });
  }
}
