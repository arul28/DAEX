/**
 * Shared Computers + Projects scope data for Settings › Integrations:
 * - Every computer on the account (with platform, keptSeparate flag, and
 *   DAEX Cloud folded into one logical computer), backed by the shared cached
 *   and coalesced `fetchAccountMachines` read plus explicit error/retry state
 *   so a failed load never pretends DAEX Cloud is the only computer.
 * - Every project on the account (keyed by canonical `repo:<host>/<owner>/<repo>`
 *   or `local:<key>` plus rename aliases), with the currently open project
 *   marked and sorted first.
 * - Smart defaults for new connections (per-project tools default to the open
 *   project; general tools default to All projects; keptSeparate computers
 *   default to Only this computer).
 */

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { isAdeCloudBinding } from "../../../../shared/adeCloud/binding";
import { useRemoteConnectionSnapshot } from "../../../state/projectMachines";
import { readWebAccountMachineKeys, subscribeWebAccountMachineKeys } from "../../../state/webAccountMachineKeys";
import type { AdeAccountMachine } from "../../../../shared/types";
import {
  DAEX_CLOUD_WHERE_KEY,
  DEFAULT_PROJECTS_SCOPE,
  DEFAULT_WHERE_SCOPE,
  normalizeLocalProjectKey,
  normalizeProjectScopeKey,
  normalizeProjectsScope,
  normalizeWhereScope,
  projectsAllowsProject,
  projectsScopeAllowsPersonalChats,
  whereAllowsMachine,
  type DefaultAppProjectScope,
  type ProjectScopeOption,
  type ProjectsScope,
  type WhereMachineOption,
  type WhereScope,
} from "../../../../shared/whereScope";
import { BRAND } from "../../../../shared/brand";
import { compareTextInsensitive } from "../../../../shared/formatting";
import { accountRepoScopeKey } from "../../../../shared/accountSettingsScope";
import { captureError } from "../../../../shared/sentry/capture";
import {
  accountMachinesGeneration,
  cachedAccountMachinesNow,
  cachedAccountMachinesReadAtMs,
  fetchAccountMachines,
  invalidateAccountMachines,
  onAccountMachinesRead,
  subscribeAccountStatus,
} from "../../../lib/account";
import { isWebClientMode } from "../../../lib/webClientMode";
import { accountScope } from "../../../state/accountScopedStorage";
import {
  isAdeCloudComputer,
  useAdeCloudLaneComputers,
  type AdeCloudIndexState,
} from "../../../state/adeCloudLaneIndex";
import { useAppStore } from "../../../state/appStore";
import { useAccountProjectList, useThisMachineKey } from "../../../state/useRepositoryCopies";
import { accountProjectForOrigin } from "../../projects/useHomeAccountProjects";
import { originUrlForBinding } from "../../lanes/laneMachines";
import { machinePlatform } from "../../remoteTargets/MachineIdentity";

export type IntegrationScopesState = {
  machines: WhereMachineOption[];
  machinesLoading: boolean;
  machinesError: string | null;
  retryMachines: () => void;
  thisMachineKey: string | null;
  thisComputerKeptSeparate: boolean;
  projects: ProjectScopeOption[];
  projectsLoading: boolean;
  projectsError: string | null;
  currentProject: ProjectScopeOption | null;
  currentProjectKeys: string[];
  defaultWhereForNewConnection: () => WhereScope;
  defaultProjectsForApp: (kind: DefaultAppProjectScope) => ProjectsScope;
};

export type UseIntegrationScopesOptions = {
  /** When false, skips account-directory machine fetches and subscriptions. Default: true. */
  enabled?: boolean;
};

/** An unsynced folder may have only a display path in the renderer. For
 * direct MCP use the launcher's machine + checkout key, never create a new
 * path-only grant that can match an unrelated folder on a second computer. */
export function mcpIntegrationScopes(scopes: IntegrationScopesState, keys: readonly string[]): IntegrationScopesState {
  const current = scopes.currentProject;
  if (!current?.key.startsWith("local:") || /^local:[^:]+:project_/.test(current.key)) return scopes;
  const primary = keys.find((key) => key.startsWith("repo:") || /^local:[^:]+:project_/.test(key));
  const existing = scopes.projects.find((option) => option.key === primary);
  const other = scopes.projects.filter((option) => option !== current && option !== existing);
  const resolved = primary ? {
    ...(existing ?? current), key: primary, isCurrent: true,
    aliases: [...new Set([...(existing?.aliases ?? []), ...keys.filter((key) => key !== primary)])],
  } : null;
  return {
    ...scopes,
    currentProject: resolved,
    currentProjectKeys: [...keys],
    projects: resolved ? [resolved, ...other] : other,
    defaultProjectsForApp: (kind) => kind === "current_project" && resolved
      ? { mode: "only", projects: [resolved.key], personalChats: false }
      : DEFAULT_PROJECTS_SCOPE,
  };
}

const MACHINES_FRESH_MS = 15_000;
const EMPTY_ACCOUNT_MACHINES: readonly AdeAccountMachine[] = [];

function unnamedComputerLabel(platform: WhereMachineOption["platform"]): string {
  if (platform === "mac") return "Unnamed Mac";
  if (platform === "windows") return "Unnamed Windows PC";
  if (platform === "linux") return "Unnamed Linux computer";
  return "Unnamed computer";
}

export function cloudRunnerMachineKeys(cloudIndex: Pick<AdeCloudIndexState, "runners">): Set<string> {
  const keys = new Set<string>();
  for (const runner of cloudIndex.runners) {
    const key = runner.machineKey?.trim();
    if (key) keys.add(key);
  }
  return keys;
}

export function isCloudAccountMachine(
  machine: AdeAccountMachine,
  cloudIndex: Pick<AdeCloudIndexState, "computers" | "cloudComputers">,
  runnerMachineKeys: ReadonlySet<string>,
): boolean {
  if (machine.cloud != null) return true;
  if (machine.deviceType?.trim().toLowerCase() === "cloud") return true;
  const key = machine.machineKey?.trim();
  if (!key || key === DAEX_CLOUD_WHERE_KEY) return true;
  if (runnerMachineKeys.has(key)) return true;
  return isAdeCloudComputer({ machineKey: key, hostname: machine.name }, cloudIndex);
}

export function whereScopeHint(where: WhereScope): string {
  return where.mode === "only" ? "New computers don't get it." : "New computers get it.";
}

export function projectsScopeHint(projects: ProjectsScope, defaultKind?: DefaultAppProjectScope, appName?: string): string {
  if (projects.mode === "only") return "New projects don't get it.";
  if (defaultKind === "current_project" && appName) {
    return `${appName} usually fits one project. New projects get it.`;
  }
  return "New projects get it.";
}

/**
 * Describe where two accounts of the same app overlap (same computer AND same
 * project/personal-chats context), or null when they are cleanly separated.
 */
export function describeScopeOverlap(
  first: { where: WhereScope; projects: ProjectsScope },
  second: { where: WhereScope; projects: ProjectsScope },
  machines: readonly WhereMachineOption[],
  projects: readonly ProjectScopeOption[],
): string | null {
  const overlappingMachines = machines.filter((m) => {
    const isCloud = m.key === DAEX_CLOUD_WHERE_KEY;
    const keptSeparate = Boolean(m.keptSeparate);
    return (
      whereAllowsMachine(first.where, m.key, isCloud, keptSeparate)
      && whereAllowsMachine(second.where, m.key, isCloud, keptSeparate)
    );
  });
  if (overlappingMachines.length === 0) return null;

  const overlappingProjects = projects.filter((p) => {
    const keys = [p.key, ...(p.aliases ?? [])];
    return (
      projectsAllowsProject(first.projects, keys, false)
      && projectsAllowsProject(second.projects, keys, false)
    );
  });
  const overlapPersonal =
    projectsScopeAllowsPersonalChats(first.projects)
    && projectsScopeAllowsPersonalChats(second.projects);

  if (overlappingProjects.length === 0 && !overlapPersonal) return null;

  const machinePart =
    overlappingMachines.length === machines.length && machines.length > 1
      ? "all computers"
      : overlappingMachines.length === 1
        ? overlappingMachines[0]!.name
        : `${overlappingMachines.length} computers`;

  let projectPart: string;
  if (projects.length > 0 && overlappingProjects.length === projects.length) {
    projectPart = "all projects";
  } else if (overlappingProjects.length === 1) {
    projectPart = `in ${overlappingProjects[0]!.name}`;
  } else if (overlappingProjects.length > 1) {
    projectPart = `in ${overlappingProjects.length} projects`;
  } else {
    projectPart = "in personal chats";
  }

  return `${machinePart}, ${projectPart}`;
}

export function useIntegrationScopes(options?: UseIntegrationScopesOptions): IntegrationScopesState {
  const enabled = options?.enabled !== false;
  const isWeb = isWebClientMode();
  const thisMachineKey = useThisMachineKey(enabled && !isWeb);
  const accountProjectsState = useAccountProjectList();
  const cloudIndex = useAdeCloudLaneComputers();
  const openProjectOrigin = useAppStore((s) => originUrlForBinding(s.projectBinding));
  const openProjectRoot = useAppStore((s) => s.project?.rootPath ?? s.projectBinding?.rootPath ?? null);
  const openProjectName = useAppStore((s) => s.project?.displayName?.trim() || s.projectBinding?.displayName?.trim() || null);
  const remoteBinding = useAppStore((s) => s.projectBinding?.kind === "remote" ? s.projectBinding : null);
  const openProjectIsRemote = remoteBinding != null;
  const remoteFolder = remoteBinding && !openProjectOrigin && !isAdeCloudBinding(remoteBinding) ? remoteBinding : null;
  const { snapshot } = useRemoteConnectionSnapshot(enabled && remoteFolder != null);
  const webKeys = useSyncExternalStore(subscribeWebAccountMachineKeys, readWebAccountMachineKeys, readWebAccountMachineKeys);
  const remoteMachineKey = remoteFolder
    ? snapshot?.connections.find((c) => c.target.id === remoteFolder.targetId)?.target.pairedMachine?.machineKey
      ?? webKeys.get(remoteFolder.targetId)
    : null;
  const checkoutMachineKey = openProjectIsRemote ? remoteMachineKey : thisMachineKey;
  const checkoutId = remoteFolder?.projectId;

  const [rawAccountMachines, setRawAccountMachines] = useState<readonly AdeAccountMachine[]>(() => (
    enabled ? (cachedAccountMachinesNow() ?? EMPTY_ACCOUNT_MACHINES) : EMPTY_ACCOUNT_MACHINES
  ));
  const [machinesLoading, setMachinesLoading] = useState(() => (
    enabled
    && typeof window.ade?.account?.listMachines === "function"
    && cachedAccountMachinesNow() === null
  ));
  const [machinesError, setMachinesError] = useState<string | null>(null);
  const [retryTick, setRetryTick] = useState(0);
  const handledRetryTickRef = useRef(0);
  const lastAccountKeyRef = useRef<string | null | undefined>(accountScope());

  const retryMachines = useCallback(() => {
    setRetryTick((n) => n + 1);
  }, []);

  useEffect(() => {
    if (!enabled) {
      setMachinesLoading(false);
      return undefined;
    }
    let active = true;
    const listMachines = window.ade?.account?.listMachines;
    if (typeof listMachines !== "function") {
      setRawAccountMachines(EMPTY_ACCOUNT_MACHINES);
      setMachinesLoading(false);
      setMachinesError(null);
      return undefined;
    }

    const load = ({ force, showLoading }: { force: boolean; showLoading: boolean }) => {
      const startedFor = accountMachinesGeneration();
      if (showLoading) setMachinesLoading(true);
      void fetchAccountMachines({ force })
        .then((res) => {
          if (!active || startedFor !== accountMachinesGeneration()) return;
          if (!res || res.state !== "ok") {
            if (res?.state === "signed_out") {
              lastAccountKeyRef.current = null;
            }
            setRawAccountMachines(EMPTY_ACCOUNT_MACHINES);
            setMachinesError(res?.state === "signed_out" ? null : "Couldn't load your computers.");
            setMachinesLoading(false);
            return;
          }
          setRawAccountMachines(res.machines ?? EMPTY_ACCOUNT_MACHINES);
          setMachinesError(null);
          setMachinesLoading(false);
        })
        .catch((err: unknown) => {
          if (!active || startedFor !== accountMachinesGeneration()) return;
          captureError(err, {
            tags: { feature: "integrations_scopes", action: "list_machines" },
            fingerprint: ["integrations_scopes", "list_machines"],
            handled: true,
          });
          setMachinesError("Couldn't load your computers.");
          setMachinesLoading(false);
        });
    };

    const unsubMachines = onAccountMachinesRead((next) => {
      if (!active) return;
      setRawAccountMachines(next);
      setMachinesError(null);
      setMachinesLoading(false);
    });

    const isRetry = retryTick !== handledRetryTickRef.current;
    handledRetryTickRef.current = retryTick;
    if (isRetry) {
      load({ force: true, showLoading: true });
    } else {
      const cached = cachedAccountMachinesNow();
      const readAt = cachedAccountMachinesReadAtMs();
      if (cached !== null) {
        setRawAccountMachines(cached);
        setMachinesError(null);
        setMachinesLoading(false);
        if (readAt === null || Date.now() - readAt >= MACHINES_FRESH_MS) {
          load({ force: false, showLoading: false });
        }
      } else {
        load({ force: false, showLoading: true });
      }
    }

    const unsubAccount = subscribeAccountStatus((status) => {
      if (!active) return;
      const nextKey = status.signedIn ? (status.userId?.trim() || "__signed_in__") : null;
      if (lastAccountKeyRef.current === nextKey) return;
      const prevKey = lastAccountKeyRef.current;
      lastAccountKeyRef.current = nextKey;
      if (!status.signedIn) {
        invalidateAccountMachines();
        setRawAccountMachines(EMPTY_ACCOUNT_MACHINES);
        setMachinesError(null);
        setMachinesLoading(false);
      } else if (prevKey !== undefined) {
        setRawAccountMachines(EMPTY_ACCOUNT_MACHINES);
        setMachinesError(null);
        load({ force: true, showLoading: true });
      }
    });

    return () => {
      active = false;
      unsubMachines();
      unsubAccount();
    };
  }, [enabled, retryTick]);

  const machines = useMemo<WhereMachineOption[]>(() => {
    const runnerMachineKeys = cloudRunnerMachineKeys(cloudIndex);
    const seen = new Set<string>();
    const tagged: WhereMachineOption[] = [];
    for (const m of rawAccountMachines) {
      if (isCloudAccountMachine(m, cloudIndex, runnerMachineKeys)) continue;
      const key = m.machineKey.trim();
      if (seen.has(key)) continue;
      seen.add(key);
      const platform = machinePlatform(m.platform);
      // Optional: a directory from before this field never sends it.
      const keptSeparate = (m as AdeAccountMachine & { keptSeparate?: boolean | null }).keptSeparate === true;
      const rawName = m.customName?.trim() || m.name?.trim() || "";
      tagged.push({
        key,
        deviceId: m.deviceId ?? null,
        name: rawName || unnamedComputerLabel(platform),
        platform,
        isThisMachine: Boolean(thisMachineKey && key === thisMachineKey),
        ...(keptSeparate ? { keptSeparate } : {}),
      });
    }
    // This computer first, then the rest alphabetically, then one logical DAEX Cloud option.
    tagged.sort((a, b) => {
      if (a.isThisMachine !== b.isThisMachine) return a.isThisMachine ? -1 : 1;
      return compareTextInsensitive(a.name, b.name);
    });
    return [...tagged, { key: DAEX_CLOUD_WHERE_KEY, name: BRAND.CLOUD_NAME, platform: "cloud" }];
  }, [cloudIndex, rawAccountMachines, thisMachineKey]);

  const thisComputerKeptSeparate = useMemo(
    () => machines.some((m) => m.isThisMachine && m.keptSeparate),
    [machines],
  );

  const { projects, currentProject, currentProjectKeys } = useMemo(() => {
    const accountList = accountProjectsState.state === "ready" ? accountProjectsState.projects : [];
    const matchedOpen = openProjectOrigin ? accountProjectForOrigin(accountList, openProjectOrigin) : null;
    const openRepoKeyRaw = openProjectOrigin ? accountRepoScopeKey(openProjectOrigin) : null;
    const openRepoKey = openRepoKeyRaw ? normalizeProjectScopeKey(openRepoKeyRaw) : null;
    const openLocalKey = openProjectRoot ? normalizeLocalProjectKey(openProjectRoot) : null;
    const seen = new Set<string>();
    const options: ProjectScopeOption[] = [];

    for (const proj of accountList) {
      const key = normalizeProjectScopeKey(proj.repoKey);
      if (!key || seen.has(key)) continue;
      seen.add(key);
      const aliases = [...new Set(
        (proj.aliases ?? [])
          .map((alias) => normalizeProjectScopeKey(alias))
          .filter((alias) => Boolean(alias) && alias !== key),
      )];
      const matchesOpenLocalCopy = Boolean(
        !openRepoKey
        && checkoutMachineKey
        && openLocalKey
        && proj.copies.some((copy) =>
          copy.machineKey === checkoutMachineKey
          && (!openProjectIsRemote || copy.checkoutId === checkoutId)
          && normalizeLocalProjectKey(copy.rootPath) === openLocalKey,
        ),
      );
      const isCurrent = Boolean(
        (matchedOpen && (matchedOpen.id === proj.id || matchedOpen.repoKey === proj.repoKey))
        || (openRepoKey && (key === openRepoKey || aliases.includes(openRepoKey)))
        || (!openProjectIsRemote && !openRepoKey && openLocalKey && (key === openLocalKey || aliases.includes(openLocalKey)))
        || matchesOpenLocalCopy,
      );
      options.push({
        key,
        name: proj.displayName?.trim() || proj.name?.trim() || key.replace(/^repo:/, ""),
        subtitle: key.startsWith("local:")
          ? (isCurrent && !openProjectIsRemote ? "This computer only" : "Local folder")
          : key.replace(/^repo:/, ""),
        aliases,
        isCurrent,
      });
    }

    // If an open project has a git remote not yet in the account list, or is local-only, still include it!
    let current = options.find((p) => p.isCurrent) ?? null;
    if (!current && openProjectName) {
      const fallbackKey = openRepoKey ?? openLocalKey;
      if (fallbackKey && !seen.has(fallbackKey)) {
        current = {
          key: fallbackKey,
          name: openProjectName,
          subtitle: openRepoKey
            ? openRepoKey.replace(/^repo:/, "")
            : openProjectIsRemote
              ? "Local folder"
              : "This computer only",
          aliases: [],
          isCurrent: true,
        };
        options.unshift(current);
      }
    }

    options.sort((a, b) => {
      if (a.isCurrent !== b.isCurrent) return a.isCurrent ? -1 : 1;
      return compareTextInsensitive(a.name, b.name);
    });

    const includeLocalKey = Boolean(openLocalKey && (!openProjectIsRemote || !openRepoKey));
    const keys = current
      ? [...new Set([
          current.key,
          ...(current.aliases ?? []),
          ...(openRepoKey ? [openRepoKey] : []),
          ...(includeLocalKey && openLocalKey ? [openLocalKey] : []),
        ])]
      : [...new Set([
          ...(openRepoKey ? [openRepoKey] : []),
          ...(includeLocalKey && openLocalKey ? [openLocalKey] : []),
        ])];

    return { projects: options, currentProject: current, currentProjectKeys: keys };
  }, [accountProjectsState, checkoutId, checkoutMachineKey, openProjectIsRemote, openProjectName, openProjectOrigin, openProjectRoot]);

  const defaultWhereForNewConnection = useCallback((): WhereScope => {
    if (thisComputerKeptSeparate && thisMachineKey) {
      return normalizeWhereScope({ mode: "only", machines: [thisMachineKey] });
    }
    return DEFAULT_WHERE_SCOPE;
  }, [thisComputerKeptSeparate, thisMachineKey]);

  const defaultProjectsForApp = useCallback((kind: DefaultAppProjectScope): ProjectsScope => {
    if (kind === "current_project" && currentProject) {
      return normalizeProjectsScope({
        mode: "only",
        projects: [currentProject.key],
        personalChats: false,
      });
    }
    return DEFAULT_PROJECTS_SCOPE;
  }, [currentProject]);

  const projectsFailed = accountProjectsState.state === "unknown" && accountProjectsState.loadFailed === true;
  const projectsLoading = accountProjectsState.state === "unknown" && !projectsFailed;
  const projectsError = accountProjectsState.state === "signed_out"
    ? "Sign in to load your projects."
    : projectsFailed
      ? "Couldn't load your projects."
      : null;

  return useMemo(() => ({
    machines,
    machinesLoading,
    machinesError,
    retryMachines,
    thisMachineKey,
    thisComputerKeptSeparate,
    projects,
    projectsLoading,
    projectsError,
    currentProject,
    currentProjectKeys,
    defaultWhereForNewConnection,
    defaultProjectsForApp,
  }), [
    currentProject,
    currentProjectKeys,
    defaultProjectsForApp,
    defaultWhereForNewConnection,
    machines,
    machinesError,
    machinesLoading,
    projects,
    projectsError,
    projectsLoading,
    retryMachines,
    thisComputerKeptSeparate,
    thisMachineKey,
  ]);
}
