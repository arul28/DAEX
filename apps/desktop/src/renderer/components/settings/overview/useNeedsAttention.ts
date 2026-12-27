import React from "react";
import type { AppInfo, AutoUpdateSnapshot } from "../../../../shared/types";
import type { DiskPressureSnapshot, RuntimeHealthSnapshot } from "../../../../shared/types/storage";
import type { ProjectHealthIssue, ProjectHealthReport } from "../../../../shared/types/projectHealth";
import type { UsageSnapshot } from "../../../../shared/types/usage";
import type { AiProviderConnectionStatus } from "../../../../shared/types/config";
import { isBackgroundItemBlocked } from "../../../../shared/types/core";
import { cloudMachineResting, selfUpdatingCloudMachineKeys } from "../../../../shared/adeCloud";
import { adeCloudEnabled } from "../../../state/cloudAccess";
import type { AiConfig } from "../../../../shared/types/config";
import type { ProviderInstance } from "../../../../shared/types/providerInstances";
import type { LinearConnectionStatus } from "../../../../shared/types/linearSync";
import type { JiraConnectionStatus } from "../../../../shared/types/jira";
import { isProviderDisabled } from "../../../../shared/providerEnablement";
import { THIS_MACHINE_ID, THIS_MACHINE_NAME } from "../../../../shared/machineIdentity";
import { RELAY_HELD_BY_OTHER_ADE_APP } from "../../../../shared/connectionDiagnosis";
import { ACCOUNT_SCOPE_ALL } from "../../../../shared/accountSettingsScope";
import { MCP_SERVERS_SETTING_KEY, normalizeMcpRegistry } from "../../../../shared/mcpRegistry";
import { humanizeProvider } from "../../usage/usageProviderNames";
import {
  driftedRemoteMachines,
  knownAdeVersions,
} from "../../remoteTargets/remoteMachineModel";
import { cloudBoxForMachine } from "../../remoteTargets/cloudMachineModel";
import {
  canUpdateOtherMachines,
  isMachineUpdateBusy,
  machineUpdateIsManual,
  readSelfUpdatingCloudKeys,
  requestMachineUpdates,
  useMachineUpdates,
  type MachineUpdatesState,
} from "../../remoteTargets/machineUpdates";
import { watchedCloudMachines } from "../../remoteTargets/useCloudMachines";
import { machineUpdatingVerdictNow } from "../../remoteTargets/useMachineUpdatingState";
import { missingMcpSecrets } from "../mcp/useMcpRegistry";
import { settingsRouteFor } from "../settingsManifest";
import { formatStorageBytes } from "../../../../shared/formatting";
import { rendererRuntimeTarget } from "../../../lib/platform";
import { useSettingsMachines } from "../machines/settingsMachinesContext";
import { localDiskRoute } from "../storage/localDisk";
import { accountBalanceIssueRoute } from "../../app/AccountBalanceIndicator";
import { isAdeAvailable } from "../../../lib/adeAvailability";
import { isDegradedSyncSnapshot } from "../../../lib/localSyncStatusReader";
import { githubStatusPin, onlineCopyPin, settingsCopyScope, useAccountProjectPage, useProjectCopyPage } from "../ProjectCopyScope";
import { useThisComputerCopyPin } from "../../../state/repositoryScope";
import { BRAND } from "../../../../shared/brand";
import { isStoppedByCanary } from "../../remoteTargets/canaryFleetUpdate";

/**
 * Settings → General's "Needs attention": every problem ADE can see, from
 * the open project and from this computer, in one list.
 *
 * Read once when the page opens and again on "Check again"; never polled.
 * The cheap reads run at once and each lands on its own, so a card fills as
 * soon as its read answers; the ones that reach the network or spawn a
 * process (MCP sign-ins, Linear, Jira) run after the cheap ones settle. A read
 * missing on this build contributes nothing; a read that fails or runs past
 * READ_SLOW_MS adds one "couldn't check" row, so a failure never reads as
 * "Nothing needs attention" (a late answer still lands and clears it).
 *
 * Remote machines: the project's reads are unpinned, which is the tab's own
 * binding, i.e. the machine that owns the open project. Everything about
 * "this computer" (service, updates, the ade command, disk, sync, other
 * machines) is plain IPC to the computer ADE runs on, so its rows say so.
 */

export type AttentionSeverity = "problem" | "warning" | "note";

export type AttentionItem = {
  id: string;
  severity: AttentionSeverity;
  title: string;
  /** One line under the title, also handed to the agent. */
  detail?: string;
  /** What the row counts, one line each (the failing calls, the folders). */
  items?: string[];
  /** Where it lives, before the detail: "Project", "This computer", "Providers"… */
  where: string;
  /** The settings page that holds it. */
  route: string;
  /** ADE's own fix, when there is one. */
  /**
   * `refreshes`: the fix is the check itself, so the list is fresh once it
   * ends; nothing reloads after it. Its run answers "superseded" when a newer
   * check took over (the copy changed), and throws when the check still failed.
   */
  fix?: { label: string; run: () => Promise<void | "superseded">; confirm?: string; refreshes?: boolean };
  /** The project check behind the row, when it is one. */
  projectIssue?: ProjectHealthIssue;
  /**
   * What "it changed" means for hiding, when not the row's words: a row whose
   * words carry a live number (free space) would otherwise come back with
   * every tick of it.
   */
  hideFingerprint?: string;
  /**
   * The copy a row is about, for a row the same on every project (Linear
   * signed out): a hide in one project must not hide it in another.
   */
  hideScope?: string;
};

export type OverviewSources = {
  info: AppInfo | null;
  update: AutoUpdateSnapshot | null;
  pressure: DiskPressureSnapshot | null;
  runtimeHealth: RuntimeHealthSnapshot | null;
  report: ProjectHealthReport | null;
  usage: UsageSnapshot | null;
  providers: AiProviderConnectionStatus[];
  /** GitHub, Linear and Jira, by name: which are connected and which need you. */
  integrations: { connected: string[]; need: string[]; pending: boolean };
  /** Each read's state, so a card shows "checking" until its own read answers. */
  status: Readonly<Record<ReadKey, ReadStatus>>;
};

const SEVERITY_ORDER: Record<AttentionSeverity, number> = { problem: 0, warning: 1, note: 2 };

/** Rows read from the project's integrations copy: a hide covers that copy only. */
const SCOPED_TO_COPY: ReadonlySet<string> = new Set(["github-auth", "linear-auth", "jira-auth"]);

/**
 * Rows from outside the project that the person hid on this computer, each
 * until it reads differently. A project's own rows are ignored in the project
 * instead (`projectHealth.ignore`), so every computer agrees on those.
 */
const HIDDEN_STORAGE_KEY = "ade.settings.attention.hidden.v1";

export type HiddenAttention = { id: string; fingerprint: string; title: string; where: string };

/** The id a hide is stored under: the row's, scoped to its copy when it has one. */
export function attentionHideId(item: Pick<AttentionItem, "id" | "hideScope">): string {
  return item.hideScope ? `${item.hideScope}|${item.id}` : item.id;
}

/** What "it changed" means for a row: its words and the lines under it. */
export function attentionFingerprint(item: Pick<AttentionItem, "title" | "detail" | "items" | "hideFingerprint">): string {
  return item.hideFingerprint ?? [item.title, item.detail ?? "", ...(item.items ?? [])].join("\n");
}

/**
 * A row this computer can hide. Never a problem (a broken service must stay
 * in view), never a read that failed, and never a project row: those are
 * ignored in the project.
 */
export function canHideAttention(item: AttentionItem): boolean {
  return !item.projectIssue && item.severity !== "problem" && item.id !== "overview-read-failed";
}

function readHidden(): HiddenAttention[] {
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(HIDDEN_STORAGE_KEY) ?? "[]");
    if (!Array.isArray(parsed)) return [];
    return parsed.filter((entry): entry is HiddenAttention => (
      !!entry && typeof entry === "object"
      && typeof (entry as HiddenAttention).id === "string"
      && typeof (entry as HiddenAttention).fingerprint === "string"
      && typeof (entry as HiddenAttention).title === "string"
    )).map((entry) => ({ ...entry, where: typeof entry.where === "string" ? entry.where : "" }));
  } catch {
    return [];
  }
}

function writeHidden(entries: HiddenAttention[]): void {
  try {
    if (entries.length === 0) window.localStorage.removeItem(HIDDEN_STORAGE_KEY);
    else window.localStorage.setItem(HIDDEN_STORAGE_KEY, JSON.stringify(entries.slice(-100)));
  } catch {
    // Storage full or blocked: the row stays hidden for this session only.
  }
}

/**
 * How long one read may take before its row says "couldn't check". The read
 * keeps going: a late answer still fills its card and drops the row. Without
 * a bound one slow read (the project check walks every lane's git and may run
 * for many minutes on a big project) held every card and the list on
 * "Checking…".
 */
const READ_SLOW_MS = 20_000;

type ConnectionSnapshot = Awaited<ReturnType<typeof window.ade.remoteRuntime.getConnectionSnapshot>>;

type ReadValues = {
  info: AppInfo | null;
  update: AutoUpdateSnapshot | null;
  pressure: DiskPressureSnapshot | null;
  runtimeHealth: RuntimeHealthSnapshot | null;
  report: ProjectHealthReport | null;
  usage: UsageSnapshot | null;
  ai: Awaited<ReturnType<typeof window.ade.ai.getStatus>> | null;
  cli: Awaited<ReturnType<typeof window.ade.adeCli.getStatus>> | null;
  machines: ConnectionSnapshot | null;
  sync: Awaited<ReturnType<typeof window.ade.sync.getStatus>> | null;
  github: Awaited<ReturnType<typeof window.ade.github.getStatus>> | null;
  projectConfig: Awaited<ReturnType<typeof window.ade.projectConfig.get>> | null;
  providerAccounts: ProviderInstance[] | null;
  mcp: AttentionItem[] | null;
  linear: LinearConnectionStatus | null;
  jira: JiraConnectionStatus | null;
};

export type ReadKey = keyof ReadValues;
/** A read still out, answered (or missing on this build), or failed / out of time. */
export type ReadStatus = "pending" | "ready" | "failed";

/** Every read, in the order the "couldn't check" row names them. */
const READ_KEYS: readonly ReadKey[] = [
  "info", "update", "pressure", "runtimeHealth", "report", "usage", "ai", "cli",
  "machines", "sync", "github", "projectConfig", "providerAccounts", "mcp", "linear", "jira",
];

type Reads = {
  values: ReadValues;
  status: Record<ReadKey, ReadStatus>;
  /** What the "couldn't check" row calls each read that failed or ran out of time. */
  failed: Partial<Record<ReadKey, string>>;
};

const INITIAL_READS: Reads = {
  values: Object.fromEntries(READ_KEYS.map((key) => [key, null])) as ReadValues,
  status: Object.fromEntries(READ_KEYS.map((key) => [key, "pending"])) as Record<ReadKey, ReadStatus>,
  failed: {},
};

function withRead<K extends ReadKey>(prev: Reads, key: K, value: ReadValues[K]): Reads {
  const failed = { ...prev.failed };
  delete failed[key];
  return { values: { ...prev.values, [key]: value }, status: { ...prev.status, [key]: "ready" }, failed };
}

function withFailure(prev: Reads, key: ReadKey, label: string): Reads {
  if (prev.status[key] === "failed" && prev.failed[key] === label) return prev;
  return { ...prev, status: { ...prev.status, [key]: "failed" }, failed: { ...prev.failed, [key]: label } };
}

/** Reads that belong to one computer's copy: a new copy starts them over as pending. */
const READS_BY_PIN = {
  project: ["report"],
  connections: ["github", "linear", "jira"],
  providers: ["ai", "projectConfig", "providerAccounts"],
} as const satisfies Record<string, readonly ReadKey[]>;

function withPendingReads(prev: Reads, keys: readonly ReadKey[]): Reads {
  if (keys.length === 0) return prev;
  const values = { ...prev.values };
  const status = { ...prev.status };
  const failed = { ...prev.failed };
  for (const key of keys) {
    (values as Record<ReadKey, unknown>)[key] = null;
    status[key] = "pending";
    delete failed[key];
  }
  return { values, status, failed };
}

/** What one load ended with: whether it is still the newest, and the reads that failed in it. */
export type LoadOutcome = { current: boolean; failed: string[] };

function joinNames(failed: readonly string[]): string {
  return failed.length === 1 ? failed[0]! : `${failed.slice(0, -1).join(", ")} and ${failed[failed.length - 1]}`;
}

function readFailureItem(failed: string[], recheck: () => Promise<LoadOutcome>): AttentionItem[] {
  if (failed.length === 0) return [];
  const names = joinNames(failed);
  return [{
    id: "overview-read-failed",
    severity: "warning",
    title: failed.length === 1 ? `${BRAND.NAME} couldn't check ${names}` : `${BRAND.NAME} couldn't check ${failed.length} things`,
    detail: `Couldn't read ${names}, so this list may be missing something.`,
    where: "General",
    route: settingsRouteFor("overview.attention"),
    fix: {
      label: "Check again",
      refreshes: true,
      run: async () => {
        const outcome = await recheck();
        if (!outcome.current) return "superseded";
        if (outcome.failed.length > 0) throw new Error(`Still couldn't check ${joinNames(outcome.failed)}.`);
      },
    },
  }];
}

// ── What each source says is wrong ────────────────────────────────────────

function serviceItems(info: AppInfo | null, health: RuntimeHealthSnapshot | null): AttentionItem[] {
  const runtime = info?.localRuntime;
  const route = settingsRouteFor("storage.diagnostics");
  const items: AttentionItem[] = [];
  const restart = isAdeAvailable(window.ade?.app?.restartBackgroundService)
    ? { label: "Restart service", run: () => window.ade.app.restartBackgroundService!() }
    : undefined;
  if (runtime) {
    if (isBackgroundItemBlocked(runtime)) {
      items.push({
        id: "service-blocked",
        severity: "problem",
        title: `macOS is blocking ${BRAND.NAME}'s background service`,
        detail: `Turn on ${BRAND.NAME} in System Settings → General → Login Items → Allow in the Background.`,
        where: THIS_MACHINE_NAME,
        route,
      });
    } else if (runtime.connectionState !== "connected" || runtime.runtimeMode !== "primary" || runtime.serviceHealth.state === "error") {
      items.push({
        id: "service-down",
        severity: "problem",
        title: runtime.runtimeMode === "primary" ? "The background service isn't answering" : `${BRAND.NAME} is running without its background service`,
        detail: runtime.serviceHealth.message ?? runtime.serviceInstall.message ?? "Chats and terminals may not start, and other devices can't reach this computer.",
        where: THIS_MACHINE_NAME,
        route,
        fix: restart,
      });
    } else if (runtime.versionSkew.state === "runtime_older" || runtime.versionSkew.state === "runtime_newer" || runtime.versionSkew.state === "build_mismatch") {
      items.push({
        id: "service-version",
        severity: "warning",
        title: `The background service runs a different ${BRAND.NAME} version`,
        detail: runtime.versionSkew.message ?? "Restart the service so it matches this app.",
        where: THIS_MACHINE_NAME,
        route,
        fix: restart,
      });
    }
  }
  const failed = health?.failedActions24h ?? 0;
  if (failed > 0) {
    const top = health?.failedActionsTop ?? [];
    const [first] = top;
    items.push({
      id: "service-failures",
      severity: "warning",
      title: failed === 1 ? "1 background service call failed today" : `${failed} background service calls failed today`,
      detail: first
        ? `Most often ${first.action}${first.count > 1 ? ` (${first.count} times)` : ""}. Errors and timeouts in the last 24 hours.`
        : "Errors and timeouts in the last 24 hours.",
      items: top.map((entry) => `${entry.action} × ${entry.count}${entry.lastError ? ` — ${entry.lastError}` : ""}`),
      where: THIS_MACHINE_NAME,
      route,
    });
  }
  return items;
}

function updateItems(update: AutoUpdateSnapshot | null): AttentionItem[] {
  if (!update) return [];
  const route = settingsRouteFor("general.auto-updates");
  if (update.installMode !== "manual" && update.lastInstallFailed && update.status === "ready" && update.lastInstallFailed.targetVersion === update.version) {
    return [{
      id: "update-install-failed",
      severity: "warning",
      title: `${BRAND.NAME} ${update.lastInstallFailed.targetVersion} didn't install`,
      detail: `${BRAND.NAME} restarted on the old version. Try again from ${BRAND.NAME} service.`,
      where: THIS_MACHINE_NAME,
      route,
    }];
  }
  if (update.installMode !== "manual" && update.parked) {
    return [{
      id: "update-parked",
      severity: "warning",
      title: "An update is waiting and couldn't start",
      detail: `Open ${BRAND.NAME} service to install it.`,
      where: THIS_MACHINE_NAME,
      route,
    }];
  }
  if (update.status === "error" || update.error) {
    return [{
      id: "update-error",
      severity: "warning",
      title: `${BRAND.NAME} couldn't check for updates`,
      detail: update.error ?? undefined,
      where: THIS_MACHINE_NAME,
      route,
      fix: { label: "Check again", run: () => window.ade.updateCheckForUpdates() },
    }];
  }
  return [];
}

function pressureItems(pressure: DiskPressureSnapshot | null, name: string | null, hasProject: boolean): AttentionItem[] {
  if (!pressure || (pressure.state !== "warning" && pressure.state !== "critical" && pressure.state !== "exhausted")) return [];
  const urgent = pressure.state !== "warning";
  const free = formatStorageBytes(pressure.freeBytes, rendererRuntimeTarget().platform);
  return [{
    id: "disk-pressure",
    severity: urgent ? "problem" : "warning",
    title: urgent ? "The disk is almost full" : "The disk is getting full",
    detail: `${free} free.${urgent ? ` ${BRAND.NAME} is pausing heavy work here.` : ""}`,
    where: name ?? THIS_MACHINE_NAME,
    route: hasProject ? localDiskRoute() : settingsRouteFor("machines.list", THIS_MACHINE_ID),
    // Hidden while the disk stays in this state, however the free space moves.
    hideFingerprint: `disk-pressure:${pressure.state}`,
  }];
}

/**
 * A provider is a problem only when you use it and it can't start chats.
 * "You use it" means you are signed in to it here, or ADE has a Claude or
 * Codex account of yours on this machine that names someone (an email or a
 * plan), that usage found signed out, or whose saved login broke. Only those
 * accounts (the ones with an `instanceId`) track ADE's own login: usage lists
 * a Cursor account from the Cursor editor's session, which says nothing about
 * ADE's Cursor key. Usage always lists each default account, named or not, so
 * an unnamed one is not "used". A login that left no trace reads the same as
 * one never made. A blocker alone
 * is not a problem: a provider you never set up has one ("not signed in"), so
 * does one whose runtime is still on its way ("downloads the first time it is
 * used"), and so does one that runs fine with a side note (a Codex token too
 * old for usage polling, a Muse login the Keychain hides). A provider you
 * switched off is your choice.
 */
function providerItems(
  providers: readonly AiProviderConnectionStatus[],
  ai: Pick<AiConfig, "disabledProviders"> | null | undefined,
  usage: UsageSnapshot | null,
  accounts: readonly ProviderInstance[],
): AttentionItem[] {
  // A provider whose signed-out account usage already lists (`usageItems`) is not listed twice.
  const listedByUsage = new Set<string>((usage?.balanceIssues ?? []).filter((issue) => issue.kind === "signed_out").map((issue) => issue.provider));
  const usedHere = new Set<string>([
    ...(usage?.accounts ?? [])
      .filter((account) => account.instanceId && !account.notSignedInHere
        && (account.email || account.plan || account.login === "signed_out"))
      .map((account) => account.provider),
    ...accounts.filter((account) => account.loginBroken).map((account) => account.provider),
  ].filter((provider) => !listedByUsage.has(provider)));
  return providers.flatMap((provider): AttentionItem[] => {
    if (provider.runtimeAvailable || provider.runtimeDownloadPending || isProviderDisabled(ai, provider.provider)) return [];
    const lostLogin = !provider.authAvailable && usedHere.has(provider.provider);
    if (!provider.authAvailable && !lostLogin) return [];
    const name = humanizeProvider(provider.provider);
    // A provider without its own page (Devin, for one) opens the Providers grid.
    const ownRoute = settingsRouteFor(`agents.provider.${provider.provider}`, THIS_MACHINE_ID);
    const route = ownRoute === "/settings" ? settingsRouteFor("agents.providers", THIS_MACHINE_ID) : ownRoute;
    return [{
      id: `provider-${provider.provider}`,
      severity: "warning",
      title: lostLogin ? `${name} is signed out` : `${name} can't start chats`,
      detail: provider.blocker ?? (lostLogin ? "Sign in again to use it here." : `You're signed in, but ${BRAND.NAME} couldn't start it.`),
      where: "Providers",
      route,
    }];
  });
}

function usageItems(usage: UsageSnapshot | null): AttentionItem[] {
  if (!usage) return [];
  const route = settingsRouteFor("stats.usage");
  const items: AttentionItem[] = (usage.balanceIssues ?? [])
    .filter((issue) => issue.kind === "signed_out")
    .map((issue, index) => ({
      id: `usage-balance-${issue.provider}-${index}`,
      severity: "warning" as const,
      title: issue.title,
      detail: issue.detail,
      where: "Providers",
      route: accountBalanceIssueRoute(issue, THIS_MACHINE_ID),
    }));
  if (usage.spendControlReached) {
    items.push({
      id: "usage-spend-cap",
      severity: "warning",
      title: "Your spend cap is reached",
      detail: "New agent work waits until the cap resets or you raise it.",
      where: "Usage",
      route,
    });
  }
  return items;
}

function cliItems(status: Awaited<ReturnType<typeof window.ade.adeCli.getStatus>> | null): AttentionItem[] {
  if (!status || !status.isPackaged) return [];
  if (status.agentPathReady) return [];
  return [{
    id: "ade-cli",
    severity: "warning",
    title: `Agents can't find the ${BRAND.CLI} command`,
    detail: status.nextAction ?? status.message,
    where: THIS_MACHINE_NAME,
    route: settingsRouteFor("general.ade-cli"),
    fix: status.installAvailable
      ? { label: "Install", run: async () => { await window.ade.adeCli.installForUser(); } }
      : undefined,
  }];
}

const machineItemId = (targetId: string) => `machine-${targetId}`;

function unreachableConnections(snapshot: ConnectionSnapshot | null) {
  return snapshot?.connections.filter((connection) => connection.state === "error" || connection.state === "parked") ?? [];
}

/**
 * The "Can't reach" rows that are a cloud box resting
 * (`cloudMachineResting`): it can't answer by design, and wakes when it is
 * used. The
 * box list is a network read, so it runs after first paint and only when
 * something is unreachable; the rows show meanwhile and drop when it answers.
 */
async function restingCloudItemIds(snapshot: ConnectionSnapshot | null): Promise<Set<string>> {
  const unreachable = unreachableConnections(snapshot);
  const listMachines = window.ade?.cloud?.listMachines;
  if (unreachable.length === 0 || !adeCloudEnabled() || !isAdeAvailable(listMachines)) return new Set();
  const listed = await listMachines().catch((error: unknown) => {
    console.warn("[needs-attention] reading ADE Cloud boxes failed", error);
    return null;
  });
  const boxes = listed?.state === "ok" ? listed.machines : [];
  return new Set(unreachable
    .filter((connection) => {
      const box = cloudBoxForMachine(boxes, {
        machineKey: connection.target.pairedMachine?.machineKey,
        hostname: connection.target.hostname,
      });
      return box != null && cloudMachineResting(box.state);
    })
    .map((connection) => machineItemId(connection.target.id)));
}

/**
 * Quiet drift notice for connected remote machines that have updates available
 * on their own track (`driftedRemoteMachines`), excluding actively updating
 * machines and self-updating cloud boxes. Auto-updating machines 1 release
 * behind stay quiet so they can catch up on their own; manual-update machines
 * and machines >1 release behind surface right away with clean copy.
 */
function machinesBehindItem(
  snapshot: ConnectionSnapshot | null,
  update: AutoUpdateSnapshot | null,
  selfUpdating: ReadonlySet<string>,
  updates: MachineUpdatesState & { nowMs: number },
): AttentionItem | null {
  if (!snapshot) return null;
  const nowMs = updates.nowMs;
  const drifted = driftedRemoteMachines(snapshot, knownAdeVersions(update), {
    selfUpdatingCloudKeys: selfUpdating,
    nowMs,
    isUpdating: (machine, connection) =>
      isMachineUpdateBusy(updates, machine, nowMs) || machineUpdatingVerdictNow(connection).updating,
  });
  if (drifted.length === 0) return null;
  const updatable = canUpdateOtherMachines()
    ? drifted.filter((machine) => !machineUpdateIsManual(machine, updates.attempts[machine.id]))
    : [];
  const single = drifted.length === 1 ? drifted[0]! : null;
  return {
    id: MACHINES_BEHIND_ITEM_ID,
    severity: "note",
    title: single
      ? `Update available on ${single.name}`
      : `${drifted.length} computers have updates`,
    detail: single
      ? (single.automaticInstall === false || machineUpdateIsManual(single, updates.attempts[single.id])
          ? "Automatic updates are off on this computer."
          : "Ready to update in Every machine.")
      : drifted.map((machine) => machine.name).join(", "),
    where: single ? single.name : "Your computers",
    route: settingsRouteFor("general.update-other-machines"),
    ...(updatable.length > 0
      ? {
          fix: {
            label: updatable.length === 1 ? "Update" : "Update all",
            run: async () => {
              const run = await requestMachineUpdates(updatable);
              // Nothing asked, a no, or a rollout the person cancelled.
              if (!run || run.sent.length === 0 || run.final.outcome === "cancelled") return "superseded";
              // A canary that did not come back healthy stopped the rest: not
              // "done". Its dialog already said why (and the rollout sent its
              // own scrubbed warning), so no error toast repeats the names.
              if (run.untouched.length > 0 && isStoppedByCanary(run.final)) return "superseded";
              const results = run.sent;
              const failed = results.filter((entry) => !entry.attempt.ok);
              if (failed.length > 0) {
                const detail = failed.length === 1
                  ? failed[0]!.attempt.message
                  : `${failed.length} of ${results.length} updates failed: ${failed.map((entry) => entry.machine.name).join(", ")}.`;
                throw new Error(detail);
              }
            },
          },
        }
      : {}),
  };
}

const MACHINES_BEHIND_ITEM_ID = "machines-behind";

function machineItems(
  snapshot: ConnectionSnapshot | null,
  update: AutoUpdateSnapshot | null,
  selfUpdating: ReadonlySet<string>,
  updates: MachineUpdatesState & { nowMs: number },
): AttentionItem[] {
  if (!snapshot) return [];
  const items: AttentionItem[] = [];
  for (const connection of unreachableConnections(snapshot)) {
    // Installing an update is not "Can't reach" (`resolveMachineUpdatingState`, fail-closed).
    if (machineUpdatingVerdictNow(connection).updating) continue;
    items.push({
      id: machineItemId(connection.target.id),
      severity: "warning",
      title: `Can't reach ${connection.target.name}`,
      detail: connection.lastError ?? undefined,
      where: connection.target.name,
      route: settingsRouteFor("machines.list"),
    });
  }
  const behind = machinesBehindItem(snapshot, update, selfUpdating, updates);
  if (behind) items.push(behind);
  return items;
}

function syncItems(status: Awaited<ReturnType<typeof window.ade.sync.getStatus>> | null): AttentionItem[] {
  const health = status?.routeHealth;
  if (!health) return [];
  const route = settingsRouteFor("machines.list");
  if (health.relay.relayControlSuppressed) {
    return [{
      id: "sync-relay",
      severity: "warning",
      title: RELAY_HELD_BY_OTHER_ADE_APP.title,
      detail: health.relay.relayControlSuppressedReason ?? "Phones and other machines may reach the other one instead.",
      where: "Sync",
      route,
    }];
  }
  if (health.tailscale.enabled && health.tailscale.tailscalePublished && !health.tailscale.tailscaleReachable) {
    return [{
      id: "sync-tailscale",
      severity: "note",
      title: "Other devices can't reach this computer over Tailscale",
      detail: health.tailscale.reason ?? undefined,
      where: "Sync",
      route,
    }];
  }
  return [];
}

function githubItems(status: Awaited<ReturnType<typeof window.ade.github.getStatus>> | null): AttentionItem[] {
  const failure = status?.authFailure;
  if (!failure || (failure.kind !== "invalid_token" && failure.kind !== "permission_denied")) return [];
  return [{
    id: "github-auth",
    severity: "problem",
    title: failure.kind === "invalid_token" ? "GitHub sign-in stopped working" : `GitHub refuses ${BRAND.NAME}'s access`,
    detail: failure.message,
    where: "Integrations",
    route: settingsRouteFor("integrations.github"),
  }];
}

function projectItems(report: ProjectHealthReport | null): AttentionItem[] {
  if (!report) return [];
  return report.issues.flatMap((issue): AttentionItem[] => {
    const lanes = issue.id === "stale-lanes" || issue.id === "stuck-sessions" || issue.id === "git-leftovers" || issue.id === "lane-folders";
    const route = lanes ? settingsRouteFor("lanes-git.lanes") : settingsRouteFor("storage.project-health");
    if (issue.id === "stale-lanes") {
      // A note, not a problem: done lanes take space. The Lanes page is the fix.
      // The service's sentence is long for a one-line row; the lane list it
      // describes says the same in a few words.
      const stale = report.lanes?.filter((lane) => lane.stale) ?? [];
      const safe = stale.filter((lane) => lane.safeToArchive).length;
      const detail = stale.length > 0
        ? `PR merged or closed, or idle. ${safe === stale.length ? "All" : safe} safe to archive.`
        : issue.detail;
      return [{ id: `project-${issue.id}`, severity: "note", title: issue.title, detail, where: "Project", route, projectIssue: issue }];
    }
    if (issue.severity === "info") return [];
    return [{
      id: `project-${issue.id}`,
      severity: issue.severity === "problem" ? "problem" : "warning",
      title: issue.title,
      detail: issue.detail,
      where: "Project",
      route,
      projectIssue: issue,
    }];
  });
}

async function mcpItems(): Promise<AttentionItem[]> {
  const settings = window.ade?.accountSettings;
  const registry = window.ade?.mcpRegistry;
  if (!isAdeAvailable(settings) || !isAdeAvailable(registry)) return [];
  const stored = await settings.get({ scope: ACCOUNT_SCOPE_ALL, key: MCP_SERVERS_SETTING_KEY });
  if (!stored.ok) return [];
  const servers = normalizeMcpRegistry(stored.value);
  if (servers.length === 0) return [];
  const checked = await registry.check({ servers });
  if (!checked.ok) return [];
  const route = settingsRouteFor("mcp.servers");
  const held = new Set(checked.value.heldSecretKeys);
  const items: AttentionItem[] = [];
  for (const signIn of checked.value.signIns) {
    if (signIn.state === "valid") continue;
    items.push({
      id: `mcp-signin-${signIn.server}`,
      severity: "warning",
      title: signIn.state === "expired" ? `${signIn.server}: sign-in expired` : `${signIn.server} needs you to sign in`,
      where: "MCP",
      route,
    });
  }
  for (const name of checked.value.missingCommands) {
    items.push({ id: `mcp-command-${name}`, severity: "warning", title: `${name}: its command isn't installed here`, where: "MCP", route });
  }
  for (const server of servers) {
    const missing = missingMcpSecrets(server, held);
    if (missing.length === 0) continue;
    items.push({
      id: `mcp-secret-${server.name}`,
      severity: "warning",
      title: `${server.name} is missing ${missing.length === 1 ? "a secret" : `${missing.length} secrets`} on this computer`,
      detail: missing.map((entry) => entry.name).join(", "),
      where: "MCP",
      route,
    });
  }
  return items;
}

/** Read from the copy Settings › Integrations shows, so a row agrees with the page it opens. */
function linearItems(linear: LinearConnectionStatus | null): AttentionItem[] {
  if (!linear || !linear.tokenStored || linear.connected) return [];
  return [{
    id: "linear-auth",
    severity: "warning",
    title: "Linear isn't connected",
    // The reason as it was read: Linear refused it, or it could not be reached.
    detail: linear.message?.trim() || `${BRAND.NAME} has a Linear sign-in for this project, but Linear refused it.`,
    where: "Integrations",
    route: settingsRouteFor("integrations.linear"),
  }];
}

function jiraItems(jira: JiraConnectionStatus | null): AttentionItem[] {
  if (!jira?.error) return [];
  return [{
    id: "jira-auth",
    severity: "warning",
    title: "Jira sign-in stopped working",
    detail: jira.error.message,
    where: "Integrations",
    route: settingsRouteFor("integrations.jira"),
  }];
}

function integrationNames({ values, status }: Reads): OverviewSources["integrations"] {
  const rows = [
    { name: "GitHub", connected: values.github?.connected === true, need: githubItems(values.github).length > 0 },
    { name: "Linear", connected: values.linear?.connected === true, need: linearItems(values.linear).length > 0 },
    { name: "Jira", connected: values.jira?.connected === true, need: jiraItems(values.jira).length > 0 },
  ];
  return {
    connected: rows.filter((row) => row.connected && !row.need).map((row) => row.name),
    need: rows.filter((row) => row.need).map((row) => row.name),
    pending: status.github === "pending" || status.linear === "pending" || status.jira === "pending",
  };
}

function connectedProviders(status: Awaited<ReturnType<typeof window.ade.ai.getStatus>> | null): AiProviderConnectionStatus[] {
  const connections = status?.providerConnections;
  if (!connections) return [];
  return Object.values(connections).filter((entry): entry is AiProviderConnectionStatus => entry != null);
}

export function sortAttention(items: readonly AttentionItem[]): AttentionItem[] {
  return items
    .map((item, index) => ({ item, index }))
    .sort((left, right) => SEVERITY_ORDER[left.item.severity] - SEVERITY_ORDER[right.item.severity] || left.index - right.index)
    .map((entry) => entry.item);
}

/** The lines a row lists under its detail: its own, else its project check's. */
export function attentionLines(item: AttentionItem): readonly string[] {
  return item.items?.length ? item.items : item.projectIssue?.items ?? [];
}

/** The prompt "Ask an agent" starts from: every row, where it lives, and the ask-first rule. */
export function attentionAgentPrompt(items: readonly AttentionItem[], projectRoot: string | null): string {
  const lines = items.map((item, index) => {
    const head = `${index + 1}. [${item.where}] ${item.title}`;
    const detail = item.detail ? `\n   ${item.detail}` : "";
    const entries = attentionLines(item);
    const list = entries.length ? `\n${entries.slice(0, 15).map((entry) => `   - ${entry}`).join("\n")}` : "";
    const fix = item.fix ? `\n   ${BRAND.NAME}'s own fix: "${item.fix.label}" in Settings.` : item.projectIssue?.fix ? `\n   ${BRAND.NAME}'s own fix: "${item.projectIssue.fix.label}": ${item.projectIssue.fix.description}` : "";
    return `${head}${detail}${list}${fix}`;
  });
  return [
    `${BRAND.NAME}'s Settings lists ${items.length === 1 ? "one thing" : `${items.length} things`} that need attention${projectRoot ? ` (project at \`${projectRoot}\`)` : ""}. Go through ${items.length === 1 ? "it" : "them"} with me: explain what each means and what happens if it is left, check it yourself, and offer a fix. Ask me before you change anything.`,
    "",
    ...lines,
    "",
    "Rules:",
    `- Where ${BRAND.NAME} has its own fix, say so; I can press it in Settings. Do it by hand only if I ask.`,
    "- Don't delete files, branches or lanes, sign anything out, or run installs without my OK.",
    "- Keep the report short: what you checked, what you fixed (only with my OK), what I need to do.",
  ].join("\n");
}

/**
 * What Settings › General lists. Project rows read the copy each project page
 * shows (Location for the checks and provider settings, Integrations for the
 * connections), so a row and the page it opens agree. Provider rows read this
 * computer's copy when it has one, the machine General is about.
 */
export function useNeedsAttention({ hasProject }: { hasProject: boolean }) {
  const { thisMachineName } = useSettingsMachines();
  // Only a copy whose computer is online: an offline one is not called.
  const locationPin = onlineCopyPin(useProjectCopyPage(settingsCopyScope("location"), hasProject));
  const integrationsCopyPin = onlineCopyPin(useProjectCopyPage(settingsCopyScope("integrations"), hasProject));
  // With no copy online the account still answers for Linear and Jira, as on their pages.
  const accountPin = useAccountProjectPage(hasProject)?.pin ?? null;
  const integrationsPin = integrationsCopyPin ?? accountPin;
  const thisComputerPin = useThisComputerCopyPin(hasProject);
  const projectPin = hasProject ? locationPin : null;
  const connectionsPin = hasProject ? integrationsPin : null;
  // Null (no copy here) keeps the machine-global route for this computer.
  const providersPin = hasProject ? thisComputerPin : null;
  const projectKey = projectPin?.key ?? null;
  const connectionsKey = connectionsPin?.key ?? null;
  const providersKey = providersPin?.key ?? null;
  const pinsRef = React.useRef({ projectPin, connectionsPin, providersPin });
  pinsRef.current = { projectPin, connectionsPin, providersPin };
  const [reads, setReads] = React.useState<Reads>(INITIAL_READS);
  /** The cloud boxes resting among the "Can't reach" rows, once the box list answers. */
  const [resting, setResting] = React.useState<ReadonlySet<string>>(() => new Set());
  /** Self-updating cloud machine keys once the account box list answers; null falls back to in-memory watched list. */
  const [selfUpdatingKeys, setSelfUpdatingKeys] = React.useState<ReadonlySet<string> | null>(null);
  const machineUpdates = useMachineUpdates();
  /** The copy GitHub, Linear and Jira were read from: their hides belong to it. */
  const [copyKey, setCopyKey] = React.useState<string | null>(null);
  const [loading, setLoading] = React.useState(true);
  const [checking, setChecking] = React.useState(false);
  const request = React.useRef(0);
  /** The copy each pinned read came from on the last load. */
  const lastPinKeys = React.useRef<{ project: string | null; connections: string | null; providers: string | null } | null>(null);
  /** The "still running" timers of the reads out now, cleared when the page closes. */
  const slowTimers = React.useRef(new Set<number>());

  const load = React.useCallback(async (opts: { force?: boolean } = {}): Promise<LoadOutcome> => {
    const current = ++request.current;
    const live = () => current === request.current;
    for (const timer of slowTimers.current) window.clearTimeout(timer);
    slowTimers.current.clear();
    if (opts.force) setChecking(true);
    const ade = window.ade;
    const { projectPin: reportPin, connectionsPin: githubPin, providersPin: aiPin } = pinsRef.current;
    const gitHubStatusPin = githubStatusPin(githubPin);
    // A different computer's copy: its answers never show under the new one,
    // and a failure there never keeps the old copy's answer.
    const pinKeys = { project: reportPin?.key ?? null, connections: githubPin?.key ?? null, providers: aiPin?.key ?? null };
    const previousPins = lastPinKeys.current;
    lastPinKeys.current = pinKeys;
    if (previousPins) {
      const stale = (Object.keys(READS_BY_PIN) as Array<keyof typeof READS_BY_PIN>)
        .filter((pin) => previousPins[pin] !== pinKeys[pin])
        .flatMap((pin) => READS_BY_PIN[pin]);
      if (stale.length > 0) setReads((prev) => withPendingReads(prev, stale));
    }
    setCopyKey(githubPin?.key ?? null);
    /** The reads that failed or ran out of time in this load; a late answer takes its read back off. */
    const failedNow = new Map<ReadKey, string>();
    // Each read lands on its own, so a card fills the moment its read answers.
    // Resolves when the read answers, fails, or runs past READ_SLOW_MS; a late
    // answer still lands and clears its "couldn't check".
    const track = <K extends ReadKey>(key: K, label: string, read: (() => Promise<ReadValues[K]>) | null): Promise<void> => {
      if (!read) {
        // Missing on this build, or nothing to read here: contributes nothing.
        if (live()) setReads((prev) => withRead(prev, key, null as ReadValues[K]));
        return Promise.resolve();
      }
      return new Promise<void>((done) => {
        const timer = window.setTimeout(() => {
          slowTimers.current.delete(timer);
          failedNow.set(key, label);
          if (live()) {
            console.warn(`[needs-attention] ${key} read still running after ${READ_SLOW_MS / 1000}s`);
            setReads((prev) => withFailure(prev, key, label));
          }
          done();
        }, READ_SLOW_MS);
        void Promise.resolve()
          .then(read)
          .then(
            (value) => {
              failedNow.delete(key);
              if (live()) setReads((prev) => withRead(prev, key, value));
            },
            () => {
              failedNow.set(key, label);
              if (live()) setReads((prev) => withFailure(prev, key, label));
            },
          )
          .finally(() => {
            window.clearTimeout(timer);
            slowTimers.current.delete(timer);
            done();
          });
        slowTimers.current.add(timer);
      });
    };
    // The project check walks every lane and can take long on a big or moved
    // project: it lands on its own and never holds the list or the late reads.
    // "Check again" shows it as checking (its last answer stays) until it lands.
    if (opts.force && reportPin) setReads((prev) => ({ ...prev, status: { ...prev.status, report: "pending" } }));
    const reportRead = track("report", "this project", reportPin && isAdeAvailable(ade.projectHealth?.getReport)
      ? () => ade.projectHealth.getReport({ forceRefresh: opts.force }, reportPin)
      : null);
    await Promise.all([
      track("info", `${BRAND.NAME}'s service`, () => ade.app.getInfo()),
      track("update", "updates", ade.updateGetState ? () => ade.updateGetState() : null),
      track("pressure", "disk space", isAdeAvailable(ade.storage?.getPressure) ? () => ade.storage.getPressure() : null),
      track("runtimeHealth", `${BRAND.NAME}'s service health`, isAdeAvailable(ade.app?.getRuntimeHealth) ? () => ade.app.getRuntimeHealth() : null),
      track("usage", "usage", ade.usage?.getSnapshot ? () => ade.usage.getSnapshot() : null),
      track("ai", "providers", ade.ai?.getStatus ? () => ade.ai.getStatus(undefined, aiPin) : null),
      track("cli", "the ade command", ade.adeCli?.getStatus ? () => ade.adeCli.getStatus() : null),
      track("machines", "other machines", ade.remoteRuntime?.getConnectionSnapshot ? () => ade.remoteRuntime.getConnectionSnapshot() : null),
      track("sync", "sync", ade.sync?.getStatus ? async () => {
        const snapshot = await ade.sync.getStatus({ includeTransferReadiness: false });
        // A synthesized snapshot is a read that did not finish, not a healthy one.
        if (isDegradedSyncSnapshot(snapshot)) throw new Error(snapshot.degradedReason);
        return snapshot;
      } : null),
      track("github", "GitHub", gitHubStatusPin && ade.github?.getStatus ? () => ade.github.getStatus({}, gitHubStatusPin) : null),
      // Only for the providers you switched off on the computer `ai.getStatus`
      // reads; without it they show, and the list says it couldn't check.
      track("projectConfig", "provider settings", aiPin && ade.projectConfig?.get ? () => ade.projectConfig.get(aiPin) : null),
      // Same machine as `ai.getStatus`, so the two describe one provider set.
      // With a project open but no copy on this computer, a call with no pin
      // would go to the tab's computer, so the accounts are not read.
      track("providerAccounts", "provider accounts", !(hasProject && !aiPin) && ade.providerInstances?.list
        ? () => ade.providerInstances.list(undefined, aiPin)
        : null),
    ]);
    if (!live()) return { current: false, failed: [] };
    setLoading(false);
    // "Check again" spins until the project check is back too (or out of time).
    void reportRead.then(() => {
      if (live()) setChecking(false);
    });
    // The slow ones, after the list is on screen: they reach the network or
    // spawn a process, and each lands on its own.
    await Promise.all([
      reportRead,
      track("mcp", "MCP servers", mcpItems),
      track("linear", "Linear", githubPin && window.ade.cto?.getLinearConnectionStatus
        ? () => window.ade.cto!.getLinearConnectionStatus(githubPin)
        : null),
      track("jira", "Jira", githubPin ? () => window.ade.jira.getConnectionStatus(githubPin) : null),
    ]);
    return { current: live(), failed: [...failedNow.values()] };
    // The pins are read from the ref; the keys restart the read when a copy changes.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hasProject, projectKey, connectionsKey, providersKey]);

  React.useEffect(() => {
    void load();
  }, [load]);

  // The cloud follow-ups read the machine snapshot on screen, again whenever
  // it (or the update state) changes, also when it lands late; an answer for
  // a snapshot that has since changed is dropped.
  const machinesSnapshot = reads.status.machines === "failed" ? null : reads.values.machines;
  const updateSnapshot = reads.status.update === "failed" ? null : reads.values.update;
  React.useEffect(() => {
    let stale = false;
    setResting(new Set());
    setSelfUpdatingKeys(null);
    void restingCloudItemIds(machinesSnapshot).then((ids) => {
      if (!stale && ids.size > 0) setResting(ids);
    });
    // A cloud computer that updates itself never counts as behind: fetch the
    // full account list only when at least one connected machine is drifted.
    if (machinesSnapshot && driftedRemoteMachines(machinesSnapshot, knownAdeVersions(updateSnapshot)).length > 0) {
      void readSelfUpdatingCloudKeys().then((keys) => {
        if (!stale && keys.size > 0) setSelfUpdatingKeys(keys);
      });
    }
    return () => {
      stale = true;
    };
  }, [machinesSnapshot, updateSnapshot]);

  // Closing the page: answers still on their way are dropped, and no timer outlives it.
  React.useEffect(() => {
    const timers = slowTimers.current;
    return () => {
      request.current += 1;
      for (const timer of timers) window.clearTimeout(timer);
      timers.clear();
    };
  }, []);

  const setReport = React.useCallback((report: ProjectHealthReport) => {
    setReads((prev) => withRead(prev, "report", report));
  }, []);

  const sources = React.useMemo<OverviewSources>(() => ({
    info: reads.values.info,
    update: reads.values.update,
    pressure: reads.values.pressure,
    runtimeHealth: reads.values.runtimeHealth,
    report: reads.values.report,
    usage: reads.values.usage,
    providers: connectedProviders(reads.values.ai).filter((entry) => !isProviderDisabled(reads.values.projectConfig?.effective.ai, entry.provider)),
    integrations: integrationNames(reads),
    status: reads.status,
  }), [reads]);

  const all = React.useMemo(() => {
    const { status } = reads;
    // A read that failed this time keeps its last answer for the cards, but
    // the list goes only by what the current check confirmed (or is still
    // re-reading), and says it couldn't check the rest.
    const values = Object.fromEntries(READ_KEYS.map((key) => [key, status[key] === "failed" ? null : reads.values[key]])) as ReadValues;
    const scoped = (rows: AttentionItem[]) => rows.map((item) => (copyKey && SCOPED_TO_COPY.has(item.id) ? { ...item, hideScope: copyKey } : item));
    // A provider row reads four answers together; one alone could list a provider you switched off.
    const providerReads: ReadKey[] = ["ai", "projectConfig", "usage", "providerAccounts"];
    const providersIn = providerReads.every((key) => status[key] !== "pending");
    const effectiveSelfUpdating = selfUpdatingKeys ?? selfUpdatingCloudMachineKeys(watchedCloudMachines());
    const rows = [
      ...projectItems(values.report),
      ...serviceItems(values.info, values.runtimeHealth),
      ...updateItems(values.update),
      ...pressureItems(values.pressure, thisMachineName, hasProject),
      ...cliItems(values.cli),
      ...(providersIn ? providerItems(connectedProviders(values.ai), values.projectConfig?.effective.ai, values.usage, values.providerAccounts ?? []) : []),
      ...usageItems(values.usage),
      ...scoped(githubItems(values.github)),
      ...machineItems(values.machines, values.update, effectiveSelfUpdating, machineUpdates).filter((item) => !resting.has(item.id)),
      ...syncItems(values.sync),
      ...(values.mcp ?? []),
      ...scoped([...linearItems(values.linear), ...jiraItems(values.jira)]),
    ];
    const failed = READ_KEYS.flatMap((key) => (reads.failed[key] ? [reads.failed[key]!] : []));
    return sortAttention([...rows, ...readFailureItem(failed, () => load({ force: true }))]);
  }, [copyKey, hasProject, load, machineUpdates, reads, resting, selfUpdatingKeys, thisMachineName]);

  const [hidden, setHidden] = React.useState<HiddenAttention[]>(readHidden);
  // A hidden row that now reads differently shows again, and its entry goes.
  // Only after the reads settle: a row still loading is not a changed row.
  React.useEffect(() => {
    if (loading || checking) return;
    const byId = new Map(all.map((item) => [attentionHideId(item), item]));
    const kept = hidden.filter((entry) => {
      const item = byId.get(entry.id);
      return !item || attentionFingerprint(item) === entry.fingerprint;
    });
    if (kept.length !== hidden.length) {
      setHidden(kept);
      writeHidden(kept);
    }
  }, [all, checking, hidden, loading]);
  const hide = React.useCallback((item: AttentionItem) => {
    if (!canHideAttention(item)) return;
    const id = attentionHideId(item);
    setHidden((current) => {
      const next = [...current.filter((entry) => entry.id !== id), { id, fingerprint: attentionFingerprint(item), title: item.title, where: item.where }];
      writeHidden(next);
      return next;
    });
  }, []);
  const unhide = React.useCallback((id: string) => {
    setHidden((current) => {
      const next = current.filter((entry) => entry.id !== id);
      writeHidden(next);
      return next;
    });
  }, []);
  const visible = React.useMemo(() => {
    if (hidden.length === 0) return all;
    const hiddenPrints = new Map(hidden.map((entry) => [entry.id, entry.fingerprint]));
    return all.filter((item) => hiddenPrints.get(attentionHideId(item)) !== attentionFingerprint(item));
  }, [all, hidden]);
  // Only the hidden rows that are still there: one that went away has nothing to show again.
  const hiddenNow = React.useMemo(() => {
    const present = new Set(all.map((item) => attentionHideId(item)));
    return hidden.filter((entry) => present.has(entry.id));
  }, [all, hidden]);

  // Any read still out: an empty list then isn't "nothing needs attention" yet.
  const pending = READ_KEYS.some((key) => reads.status[key] === "pending");

  return { items: visible, hidden: hiddenNow, hide, unhide, sources, loading, checking, pending, reload: load, setReport, projectPin };
}
