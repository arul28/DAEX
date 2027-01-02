import { createAccountSentPromptHistory, SentPromptHistoryContext } from "../../components/chat/chatPromptHistory";
import { registerAccountOwnedCache } from "../../state/accountOwnedCaches";
import { accountScope } from "../../state/accountScopedStorage";
import { isRestingAdeCloudMachine } from "../../state/adeCloudLaneIndex";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { parseDeeplink, type DeeplinkOwnership, type DeeplinkTarget } from "../../../shared/deeplinks";
import type { WebClientEnvironmentRecord, WebRelayAccess, AdeSyncClient } from "../sync";
import type { OpenProjectBinding } from "../../../shared/types";
import { clearDpopSecretHashCache, sharedWebDomainCache, WebClientEnvStore } from "../sync";
import {
  browserAccountIsSignedIn,
  type BrowserAccountClient,
  type BrowserAccountSnapshot,
} from "../account/client";
import { browserAccountStatus } from "../adapter/account";
import type { AdeAccountStatus } from "../../../shared/types/account";
import {
  accountLeaseOwnerForActiveConnection,
  reconcileActiveAccountLease,
} from "../account/leaseMonitor";
import type { FederatedWebAdapter, RestoreRetryPolicy } from "../adapter/federated";
import {
  WebWorkspaceProvider,
  type WebWorkspaceContextValue,
} from "../workspace/WebWorkspaceContext";
import type { WebMachineEntry } from "../workspace/webWorkspaceModel";
import { WebMachineSessionManager, type WebMachineChoice } from "../workspace/WebMachineSessionManager";
import { mergeWebMachines, relayMachineKeyFromUrl, webMachineCatalogKeys } from "../workspace/webWorkspaceModel";
import { machineCatalogKey } from "../workspace/machineIdentity";
import { isAppRoute, isPlainStart, WELCOME_PATH } from "./appRoutes";
import { isActivityRoute } from "../../lib/legacyRoutes";
import { dropOwnedSitePrompts, waitingSitePrompt } from "../../lib/sitePromptArrival";
import { forgetPendingLinkSavedBy, pendingPageOf, pendingTargetAtAge, pendingTargetSavedAtMs, readPendingPage, readPendingTarget, stashPendingTarget, stripExpiredCallParam } from "./pendingTarget";
import { WEB_CLOUD_SETTINGS_PATH, peekCloudLink, takeCloudLink } from "./cloudPlanLink";
import { hasGithubCloudConnectIntent, peekGithubReturn } from "../../lib/githubCloudReturn";
import {
  chatOfTarget,
  findOwnerMachine,
  isOwnedOrAccountLink,
  matchOwnedProject,
  navigateMountedApp,
  ownedLinkStageText,
  ownershipOfTarget,
  projectDirectoryUnavailable,
  resolveChatLink,
  resolveOwnedLink,
  resolveWebAccountProjectLink,
  type OwnedLinkResult,
} from "./ownedLinkResolution";
import { accountProjectIdOfTarget } from "../../../shared/deeplinks";
import type { WebOwnedLinkState } from "../workspace/WebWorkspaceContext";
import { ProgressScreen, ScreenShell } from "./ScreenShell";
import { reportWebBootError } from "./WebBootErrorBoundary";
import { installSessionLifecycleChrome } from "./sessionLifecycleChrome";
import { primaryButton } from "./shellTokens";
import { requirePin } from "../../lib/requirePin";
import { clearWebAppNavigation } from "../adapter/appNavigation";
import { showCallNotStarted } from "../../components/app/callLinkNotice";
import { showToast } from "../../components/app/toast/toastStore";
import { isUpstreamRoute } from "../../../shared/upstreamRoutes";
import { isVerifyRoute } from "../../../shared/verify/verifyRoutes";
import { claimWindowStripForAccount } from "../../components/app/windowStripStorage";
import { BRAND } from "../../../shared/brand";
import {
  cancelPendingStaleChunkReload,
  getRecordedCssPreloadFailure,
  isChunkLoadFailure,
  reloadForStaleChunk,
  subscribeStaleChunkReloading,
  triggerManualChunkReload,
  withOptionalChunkImport,
} from "../../lib/staleChunkReload";
import {
  captureWebClientOpened,
  captureWebPreConnectStep,
  identifyWebClientAccount,
  resetWebClientAnalyticsIdentity,
} from "../preConnectAnalytics";

async function loadFederatedAdapter(
  manager: WebMachineSessionManager,
  accountClient: BrowserAccountClient,
  accountKey: string,
  fallbackClient: AdeSyncClient,
  openOwnedDeeplink: (url: string) => Promise<boolean>,
): Promise<FederatedWebAdapter> {
  const module = await import("../adapter/federated");
  return module.createFederatedWebAdapter({
    manager,
    accountClient,
    accountKey,
    fallbackClient,
    openOwnedDeeplink,
  });
}

/**
 * Loads the app's full stylesheet. The entry ships only `gate.css` (the boot
 * screens and the sign-in card), so the workspace waits for this before its
 * first render. Callers start it before the app's own modules: stylesheets
 * apply in the order their links are added, and the app's stylesheet came
 * ahead of every chunk stylesheet when the entry carried it.
 */
function loadAppStylesheet(): Promise<unknown> {
  return import("../../index.css");
}

/**
 * Target -> route mapping. It imports the settings manifest (with the MCP
 * catalogue), so it stays out of `./webRoutes`, which the signed-out page loads
 * to parse links.
 */
function loadTargetPaths(): Promise<typeof import("./webTargetPaths")> {
  return import("./webTargetPaths");
}

async function loadAppRoot(
  accountClient: BrowserAccountClient,
  options: { standaloneSettings?: boolean; workspacePreload?: Promise<void> } = {},
): Promise<{
  AppRoot: React.ComponentType;
  publishAccountStatus: (status: AdeAccountStatus) => void;
}> {
  const [, { App, preloadLaunchGate }, { RendererErrorBoundary }, { useAppStore }, { WebOwnedLinkBanner }, { WebCloudPlanLink }, { hydrateCloudTranscriptDiskCache }, { publishAccountStatus }] = await Promise.all([
    loadAppStylesheet(),
    import("../../components/app/App"),
    import("../../components/app/RendererErrorBoundary"),
    import("../../state/appStore"),
    import("./WebOwnedLinkBanner"),
    import("./WebCloudPlanLink"),
    import("../../state/cloudTranscriptDiskCache"),
    import("../../lib/account"),
    options.workspacePreload,
  ]);
  await preloadLaunchGate();
  // Vite marks failed CSS preloads as seen on the first attempt, so a failed
  // `preloadSignedInWorkspace()` stylesheet import would otherwise let the
  // second import here resolve with no styles. Throw so boot recovery reloads.
  const cssFailure = getRecordedCssPreloadFailure();
  if (cssFailure) throw cssFailure;
  publishAccountStatus(browserAccountStatus(accountClient.getSnapshot()));
  void hydrateCloudTranscriptDiskCache();
  try {
    useAppStore.getState().applyAutoSizeChatFontOnLargeScreenIfNotOverridden();
  } catch {
    // The persisted/default font size remains usable in hardened browsers.
  }
  // With no project open, /settings shows only when Settings is open on its own
  // (as the top bar's Settings button opens it); otherwise the welcome page stays in front.
  if (options.standaloneSettings) useAppStore.getState().setStandaloneSettingsOpen(true);
  return {
    publishAccountStatus,
    AppRoot: function MountedApp() {
      return (
        <RendererErrorBoundary>
          <WebOwnedLinkBanner />
          <App />
          <WebCloudPlanLink accountClient={accountClient} />
        </RendererErrorBoundary>
      );
    },
  };
}

const ACCOUNT_LEASE_CHECK_INTERVAL_MS = 30_000;

// The shell can open the new account's copy before this signal comes. A clear
// then would turn the saved lists off until the next load.
registerAccountOwnedCache("webDomainCache", () => {
  const cache = sharedWebDomainCache();
  if (cache.getActiveOwnerUserId() !== accountScope()) void cache.clearAll();
});

function accountEnvironmentOwner(snapshot: BrowserAccountSnapshot): string | null {
  return browserAccountIsSignedIn(snapshot.state) ? snapshot.userId : null;
}

function accountWorkspaceKey(snapshot: BrowserAccountSnapshot): string {
  return browserAccountIsSignedIn(snapshot.state) && snapshot.userId?.trim()
    ? snapshot.userId.trim()
    : "signed-out";
}

function environmentsVisibleToOwner(
  environments: WebClientEnvironmentRecord[],
  ownerUserId: string | null,
): WebClientEnvironmentRecord[] {
  if (!ownerUserId) return environments;
  return environments.filter((environment) => (
    environment.accountOwnerUserId == null
    || environment.accountOwnerUserId === ownerUserId
  ));
}

function relayAccessFromAccount(
  account: BrowserAccountSnapshot,
  getAccessToken: () => Promise<string>,
): WebRelayAccess {
  if (browserAccountIsSignedIn(account.state) && account.userId) {
    return {
      kind: "signed_in",
      userId: account.userId,
      hostDeviceIds: account.machines.flatMap((machine) => machine.deviceId ? [machine.deviceId] : []),
      getAccessToken,
    };
  }
  return { kind: "signed_out" };
}

type Phase =
  /** `done` lists the finished steps of a link that is opening, oldest first. */
  | { kind: "booting"; message: string; title?: string; done?: readonly string[] }
  | { kind: "updating"; message: string }
  | { kind: "ready"; AppRoot: React.ComponentType }
  | { kind: "error"; message: string };

/**
 * The signed-in workspace. `WebClientBoot` mounts it only after a session is
 * restored, so it has no sign-in screen of its own. A sign-out or an expired
 * session after that keeps it mounted with a signed-out account: the app's own
 * gate (`LaunchGate`) shows the sign-in card.
 */
export function WebClientRoot({
  client,
  accountClient,
  initialAccount,
  initialWasCallback,
  initialPendingTarget,
  workspacePreload,
}: {
  client: AdeSyncClient;
  accountClient: BrowserAccountClient;
  /** The signed-in snapshot `accountClient.bootstrap()` gave `WebClientBoot`. */
  initialAccount: BrowserAccountSnapshot;
  /** This page load is the return from the sign-in. */
  initialWasCallback: boolean;
  initialPendingTarget: DeeplinkTarget | null;
  workspacePreload?: Promise<void>;
}) {
  // The catalog cache is its own store instance: it holds no credentials, so it
  // must not wait behind the sync client's environment/trust bookkeeping.
  const [catalogStore] = useState(() => new WebClientEnvStore());
  const [sessionManager] = useState(
    () => new WebMachineSessionManager(client, accountClient, undefined, catalogStore),
  );
  const [phase, setPhase] = useState<Phase>({ kind: "booting", message: "Opening your projects…" });
  const [account, setAccount] = useState<BrowserAccountSnapshot>(initialAccount);
  const promptHistoryAccountId = accountEnvironmentOwner(account);
  const sentPromptHistory = useMemo(() => createAccountSentPromptHistory(promptHistoryAccountId), [promptHistoryAccountId]);
  const [workspaceSnapshot, setWorkspaceSnapshot] = useState(
    () => sessionManager.getSnapshot(),
  );
  const [directoryLoading, setDirectoryLoading] = useState(false);
  const [connectingMachineKey, setConnectingMachineKey] = useState<string | null>(null);
  const [workspaceNotice, setWorkspaceNotice] = useState<string | null>(null);
  const [ownedLink, setOwnedLink] = useState<WebOwnedLinkState | null>(null);
  const ownedLinkRunRef = useRef(0);
  const [federatedAdapter, setFederatedAdapter] = useState<FederatedWebAdapter | null>(null);
  const [activeAdapterGeneration, setActiveAdapterGeneration] = useState(0);
  // Remounting the app tree is reserved for a genuinely different workspace —
  // a new federated adapter, i.e. a different account, where `window.ade`
  // itself is replaced. Switching tabs swaps the adapter *behind* the stable
  // surface proxy, and the proxy re-attaches every unpinned subscription to the
  // newly displayed adapter (see `setCurrentAdapter` in adapter/federated.ts),
  // so the tree stays mounted and keeps its per-tab state.
  const [workspaceGeneration, setWorkspaceGeneration] = useState(0);
  const federatedAdapterRef = useRef<FederatedWebAdapter | null>(null);
  const federatedAccountKeyRef = useRef<string | null>(null);
  const federatedAdapterDisposeRef = useRef<() => void>(() => {});
  const federatedAdapterGenerationRef = useRef(0);
  const initialBootRef = useRef({
    account: initialAccount,
    wasCallback: initialWasCallback,
    pendingTarget: initialPendingTarget,
  });
  const accountRef = useRef(account);
  const publishAccountStatusRef = useRef<((status: AdeAccountStatus) => void) | null>(null);
  const pendingTargetRef = useRef<{
    target: DeeplinkTarget;
    resolvedCopy?: { accountKey: string; owner: DeeplinkOwnership };
  } | null>(null);
  const pendingTargetHeldAtRef = useRef(0);
  /** Stash a new link first: one that waited through the sign-in is as old as its stored copy. */
  const holdTarget = useCallback((target: DeeplinkTarget | null) => {
    pendingTargetRef.current = target ? { target } : null;
    pendingTargetHeldAtRef.current = pendingTargetSavedAtMs() ?? Date.now();
  }, []);
  /** The link that waits, as it may open now (a call link that waited long opens without calling). */
  const readHeldTarget = useCallback((): DeeplinkTarget | null => (
    pendingTargetRef.current
      ? pendingTargetAtAge(pendingTargetRef.current.target, Date.now() - pendingTargetHeldAtRef.current)
      : null
  ), []);
  const readHeldTargetSavedAtMs = useCallback((): number | null => (
    pendingTargetRef.current ? pendingTargetHeldAtRef.current : null
  ), []);
  // Set by the signed-in boot, before the workspace mounts.
  const targetPathRef = useRef<((target: DeeplinkTarget) => string) | null>(null);
  const workspaceSnapshotRef = useRef(workspaceSnapshot);
  accountRef.current = account;
  workspaceSnapshotRef.current = workspaceSnapshot;
  // A directory read anywhere (a repository tab connecting its copies in the
  // background) can bring new machines; the copies lists join a live
  // connection to its account machine through this list, so keep it current.
  // Pruning of removed/forgotten environments runs in the effect below after
  // `applyAccountPrivacy` is declared.
  useEffect(() => accountClient.onMachinesChanged(() => setAccount(accountClient.getSnapshot())), [accountClient]);
  useEffect(() => accountClient.onProfileChanged?.(() => setAccount(accountClient.getSnapshot())), [accountClient]);
  useEffect(() => {
    let disposed = false;
    const unsubscribe = accountClient.onSessionCleared((signedOut) => {
      // Only reset/rotate when leaving a signed-in session (sign-out, expiry, or
      // account switch). Initial anonymous -> signed-in bootstrap also clears
      // caches and must preserve pre-sign-in anonymous IDs for `$identify` stitching.
      if (browserAccountIsSignedIn(accountRef.current.state)) {
        resetWebClientAnalyticsIdentity();
        // A link this account left waiting must not open for the next one. After
        // an expiry, another tab may already hold a newer link for its sign-in.
        ownedLinkRunRef.current += 1;
        setOwnedLink(null);
        pendingTargetRef.current = null;
        if (signedOut) dropOwnedSitePrompts();
        forgetPendingLinkSavedBy(signedOut ? Number.POSITIVE_INFINITY : pendingTargetHeldAtRef.current);
        publishAccountStatusRef.current?.(browserAccountStatus({
          ...accountRef.current,
          state: signedOut ? "signed_out" : "auth_expired",
          userId: null,
          email: null,
          name: null,
          imageUrl: null,
          expiresAt: null,
          machines: [],
        }));
        // `clearSessionCaches` also runs right before `setSession` writes a new
        // user's signed-in snapshot on an account switch; reconcile on the next
        // microtask so explicit sign-out/expiry stays gated while an account
        // switch immediately publishes the new signed-in snapshot.
        queueMicrotask(() => {
          if (disposed) return;
          const latest = accountClient.getSnapshot();
          publishAccountStatusRef.current?.(browserAccountStatus(latest));
          if (latest.state !== accountRef.current.state || latest.userId !== accountRef.current.userId) {
            setAccount(latest);
          }
        });
      }
    });
    return () => {
      disposed = true;
      unsubscribe();
    };
  }, [accountClient]);
  useEffect(() => {
    publishAccountStatusRef.current?.(browserAccountStatus(account));
  }, [account]);
  useEffect(() => {
    const signedInUserId = browserAccountIsSignedIn(account.state) ? account.userId : null;
    if (signedInUserId) void identifyWebClientAccount(signedInUserId);
  }, [account.state, account.userId]);
  // Every surface's "Updating <machine>…" follows the directory's install
  // announcements from this list too (a machine updated from the phone).
  // Loaded after the first screen: the module brings the account and machine
  // state with it, which would put the first load past its size budget
  // (`scripts/check-webclient-entry.mjs`). The list goes with when this effect
  // saw it, so a list another screen read meanwhile isn't replaced. A load that
  // fails (a dropped connection) is tried again a few times. An empty list has
  // nothing to say until one with machines was noted, so an account with no
  // computer never downloads the module.
  const machinesNotedRef = useRef(false);
  useEffect(() => {
    const machines = account.machines;
    if (machines.length === 0 && !machinesNotedRef.current) return;
    machinesNotedRef.current = true;
    const readAtMs = Date.now();
    let current = true;
    let retry: ReturnType<typeof setTimeout> | null = null;
    const note = (attempt: number) => {
      void withOptionalChunkImport(() => import("../../components/remoteTargets/useMachineUpdatingState"))
        .then(({ noteAccountMachinesForUpdating }) => {
          if (current) noteAccountMachinesForUpdating(machines, readAtMs);
        })
        .catch((error: unknown) => {
          console.warn("[ade-web] couldn't load the machine update status", error);
          if (current && attempt < 3) retry = setTimeout(() => note(attempt + 1), 5_000 * 4 ** attempt);
        });
    };
    note(0);
    return () => {
      current = false;
      if (retry) clearTimeout(retry);
    };
  }, [account.machines]);

  const applyAccountPrivacy = useCallback(async (
    snapshot: BrowserAccountSnapshot,
    options?: { preserveOnError?: boolean },
  ): Promise<WebClientEnvironmentRecord[] | null> => {
    const ownerUserId = accountEnvironmentOwner(snapshot);
    // Cached project names and domain snapshots are account data too: drop
    // another account's before this one's recents or domains are allowed to paint.
    try {
      await Promise.all([
        catalogStore.pruneMachineCatalogs(ownerUserId),
        sharedWebDomainCache().hydrate(ownerUserId),
      ]);
    } catch {
      // Without browser storage there is nothing cached to leak.
    }
    await sessionManager.hydrateCatalogs(ownerUserId);
    try {
      const result = await client.pruneAccountOwnedEnvironments(ownerUserId);
      setWorkspaceNotice(null);
      // Prune environments and catalogs for computers removed or forgotten on
      // another device so they never linger as "Remembered in this browser".
      const activeKeys = new Set(snapshot.machines.map((machine) => machine.machineKey.trim().toLowerCase()));
      const activeDeviceIds = new Set(snapshot.machines.flatMap((machine) => (machine.deviceId?.trim() ? [machine.deviceId.trim()] : [])));
      const droppedEntries = [
        ...(snapshot.removed ?? []),
        ...(snapshot.forgotten ?? []),
      ].filter((entry) => {
        const key = entry.machineKey.trim().toLowerCase();
        const deviceId = entry.deviceId?.trim() || null;
        return !activeKeys.has(key) && !(deviceId && activeDeviceIds.has(deviceId));
      });
      let keptEnvironments = result.environments;
      if (droppedEntries.length > 0 && snapshot.state === "signed_in") {
        const droppedKeys = new Set(droppedEntries.map((entry) => entry.machineKey.trim().toLowerCase()));
        const droppedDeviceIds = new Set(droppedEntries.flatMap((entry) => (entry.deviceId?.trim() ? [entry.deviceId.trim()] : [])));
        const staleEnvs = keptEnvironments.filter((env) => {
          const deviceMatch = Boolean(env.hostDeviceId?.trim() && droppedDeviceIds.has(env.hostDeviceId.trim()));
          const relayKey = relayMachineKeyFromUrl(env.machineKeyUrl)?.toLowerCase() ?? null;
          const keyMatch = Boolean(relayKey && droppedKeys.has(relayKey));
          return deviceMatch || keyMatch;
        });
        for (const stale of staleEnvs) {
          await sessionManager.forgetEnvironment(stale.envId).catch((error: unknown) => {
            console.warn("[ade-web] couldn't forget removed machine environment", error);
          });
          sessionManager.forgetCatalog(machineCatalogKey(stale));
        }
        for (const entry of droppedEntries) {
          sessionManager.forgetCatalog(`account:${entry.machineKey}`);
          if (entry.deviceId?.trim()) {
            sessionManager.forgetCatalog(machineCatalogKey({ hostDeviceId: entry.deviceId.trim() }));
          }
        }
        if (staleEnvs.length > 0) {
          const staleIds = new Set(staleEnvs.map((env) => env.envId));
          keptEnvironments = keptEnvironments.filter((env) => !staleIds.has(env.envId));
        }
      }
      try {
        await client.adoptDirectoryTailnetRoutes(snapshot.machines, ownerUserId, snapshot.relayBaseUrls);
      } catch (error) {
        // The saved routes stay as they were; the next directory read tries again.
        console.warn("[ade-web] couldn't update saved Tailscale routes", error);
      }
      return environmentsVisibleToOwner(keptEnvironments, ownerUserId);
    } catch {
      setWorkspaceNotice(
        "Browser-saved machines are temporarily unavailable. Account machines can still connect.",
      );
      return options?.preserveOnError ? null : [];
    }
  }, [catalogStore, client, sessionManager]);

  const refreshVisibleEnvironments = useCallback(async () => {
    const environments = await sessionManager.refreshEnvironments();
    const visible = environmentsVisibleToOwner(
      environments,
      accountEnvironmentOwner(accountRef.current),
    );
    sessionManager.replaceEnvironments(visible);
    return visible;
  }, [sessionManager]);

  // Whenever the account directory reports newly removed or forgotten machines
  // (e.g. removed from another client while this browser tab is open), prune
  // any matching browser environments and catalogs immediately.
  const droppedSignature = useMemo(() => [
    ...(account.removed ?? []).map((entry) => `r:${entry.machineKey}:${entry.deviceId ?? ""}`),
    ...(account.forgotten ?? []).map((entry) => `f:${entry.machineKey}:${entry.deviceId ?? ""}`),
  ].join("|"), [account.forgotten, account.removed]);
  useEffect(() => {
    if (account.state !== "signed_in" || !droppedSignature) return;
    let cancelled = false;
    void applyAccountPrivacy(account, { preserveOnError: true }).then((visible) => {
      if (!cancelled && visible !== null) sessionManager.replaceEnvironments(visible);
    });
    return () => { cancelled = true; };
    // Keyed on droppedSignature + signed-in owner so unrelated state changes do not re-run privacy pruning.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [account.state, account.userId, droppedSignature, applyAccountPrivacy, sessionManager]);

  useEffect(() => sessionManager.subscribe(setWorkspaceSnapshot), [sessionManager]);

  const connectMachineEntry = useCallback(async (machine: WebMachineEntry, choice?: WebMachineChoice): Promise<string> => {
    if (machine.session?.state === "live") return machine.session.targetId;
    if (machine.environment) {
      await sessionManager.connectEnvironment(machine.environment.envId, { choice });
      return machine.environment.envId;
    }
    if (machine.accountMachine) {
      setConnectingMachineKey(machine.accountMachine.machineKey);
      try {
        const session = await sessionManager.connectAccountMachine(machine.accountMachine, { choice });
        await refreshVisibleEnvironments();
        return session.targetId;
      } finally {
        setConnectingMachineKey(null);
      }
    }
    throw new Error(`This machine has no connection ${BRAND.NAME} Web can dial.`);
  }, [refreshVisibleEnvironments, sessionManager]);

  /** The account's machines merged with the live sessions, read fresh. */
  const currentMachines = useCallback(() => mergeWebMachines({
    accountMachines: accountClient.getSnapshot().machines,
    snapshot: sessionManager.getSnapshot(),
    relayBaseUrls: accountClient.getRelayBaseUrls(),
    forgottenMachines: accountClient.getSnapshot().forgotten,
    removedMachines: accountClient.getSnapshot().removed,
  }), [accountClient, sessionManager]);

  const clearPendingTarget = useCallback(() => {
    pendingTargetRef.current = null;
    stashPendingTarget(null);
  }, []);

  /**
   * Record an owned link's outcome. Returns the route to land on (its item,
   * or its project when only the item is gone), or null to stay where the
   * person was with the link still pending.
   */
  const settleOwnedLink = useCallback((result: OwnedLinkResult, savedAtMs: number | null = null): string | null => {
    if (result.ok) {
      setOwnedLink(null);
      clearPendingTarget();
      const checked = stripExpiredCallParam(result.path, savedAtMs);
      if (checked.expired) showCallNotStarted("slow");
      return checked.path;
    }
    setOwnedLink({ status: "failed", failure: result.failure });
    if (!result.failure.projectPath) return null;
    clearPendingTarget();
    return result.failure.projectPath;
  }, [clearPendingTarget]);

  /**
   * Open an owned link on its machine and project (see ownedLinkResolution.ts).
   * `onStage` reports each step; the result is the route or the failure.
   */
  const resolveOwnedTarget = useCallback(async (
    linkTarget: DeeplinkTarget,
    adapter: FederatedWebAdapter,
    onStage: (message: string) => void,
  ): Promise<OwnedLinkResult> => {
    let target = linkTarget;
    const runId = ownedLinkRunRef.current;
    const held = pendingTargetRef.current;
    const accountKey = federatedAccountKeyRef.current;
    const current = () => held != null && ownedLinkRunRef.current === runId && pendingTargetRef.current === held
      && adapter === federatedAdapterRef.current && accountKey === accountWorkspaceKey(accountClient.getSnapshot());
    const linkOwnership = ownershipOfTarget(linkTarget);
    const laneMachineGone = linkOwnership
      ? !findOwnerMachine(currentMachines(), linkOwnership.accountMachineKey)
      : accountProjectIdOfTarget(linkTarget) != null;
    if (linkTarget.kind === "lane" && laneMachineGone) {
      // An ADE Cloud lane whose computer is gone: the account keeps it, with
      // New computer and Delete, on Settings › ADE Cloud, never "a computer
      // that isn't in your ADE account". This runs before the account-project
      // step, which would open the repository or another copy instead.
      const { cloudKeptLaneSettingsPath, isCloudLaneKeptWithoutComputer } = await import("../../components/cloudLane/cloudLaneActions");
      if (await isCloudLaneKeptWithoutComputer(linkTarget.laneId)) {
        return { ok: true, path: cloudKeptLaneSettingsPath(linkTarget.laneId), targetId: "", projectId: "" };
      }
    }
    if (accountProjectIdOfTarget(target)) {
      // The link names an account project (L33): the account list picks a
      // copy on a computer that is online, follows a merge, or says the
      // project is gone. With no copy online, the repository opens on ADE
      // Cloud, as on the desktop.
      const step = await resolveWebAccountProjectLink(target, accountClient);
      if (!current()) return { ok: false, failure: projectDirectoryUnavailable };
      // Remember the directory's choice only for a manual open of this link.
      // Retry still resolves the original account id afresh, including merges.
      if (held && !linkOwnership) {
        const owner = step.kind === "go" ? ownershipOfTarget(step.target) : null;
        held.resolvedCopy = owner && accountKey && accountKey !== "signed-out" ? { accountKey, owner } : undefined;
      }
      // A chat link with no copy online goes on to its own route below: its
      // saved copy, or why it can't open.
      const chatLinkGoesOn = step.kind === "stop" && step.noCopy != null && chatOfTarget(linkTarget) != null && linkOwnership != null;
      if (step.kind === "stop" && !chatLinkGoesOn) {
        if (step.noCopy) {
          const { useAppStore } = await import("../../state/appStore");
          const { adeCloudProjectForTabId } = await import("../../state/adeCloudTabs");
          if (!current()) return { ok: false, failure: projectDirectoryUnavailable };
          await useAppStore.getState().openAdeCloudProject(adeCloudProjectForTabId(step.noCopy.id, step.noCopy.name)).catch(() => undefined);
          return { ok: false, failure: { ...step.failure, projectPath: WELCOME_PATH } };
        }
        return { ok: false, failure: step.failure };
      }
      if (step.kind === "go") target = step.target;
    }
    const ownership = ownershipOfTarget(target);
    if (!ownership) return { ok: false, failure: projectDirectoryUnavailable };
    // The binding the link opened; the existence checks ask that machine.
    let openedBinding: OpenProjectBinding | null = null;
    const ownedTarget = target;
    const openOwned = () => resolveOwnedLink(ownedTarget, ownership, {
      machines: currentMachines,
      directoryUnavailable: () => accountClient.getSnapshot().state === "directory_unavailable",
      connect: connectMachineEntry,
      catalog: (targetId) => sessionManager.getSession(targetId)?.projects ?? [],
      // The manager skips the switch when the project is already the open
      // one, and the adapter still has to bind the tab to it.
      openProject: async (targetId, projectId) => {
        if (!current()) throw new Error("Link no longer pending.");
        openedBinding = await adapter.openProject(targetId, projectId);
      },
      sessionExists: async (sessionId) => {
        // The owning project was just opened. Authoritative, so null is "gone"
        // and a host that cannot answer rejects instead.
        const pin = requirePin(openedBinding);
        return await answerWithin(
          adapter.ade.sessions.get(sessionId, pin, { authoritative: true }).then((detail) => detail != null),
        );
      },
      laneExists: async (laneId) => {
        const pin = requirePin(openedBinding);
        return await answerWithin(
          adapter.ade.lanes.list({ includeArchived: true, includeStatus: false }, pin).then((lanes) => {
            // A project always has its primary lane; an empty list is a read
            // that fell back, not an answer.
            if (!Array.isArray(lanes) || lanes.length === 0) return null;
            return lanes.some((lane) => lane.id === laneId);
          }),
        );
      },
      onStage: (stage) => onStage(ownedLinkStageText(stage)),
    });
    const chat = chatOfTarget(ownedTarget);
    if (!chat) return await openOwned();
    // A chat link takes the shared saved-chat route, as Activity rows do.
    const { openSavedChatOnWeb, webSavedChatReads } = await import("../adapter/savedChatOnWeb");
    let readFailed = false;
    const ownerMachine = findOwnerMachine(currentMachines(), ownership.accountMachineKey);
    const ownerRestingCloud = isRestingAdeCloudMachine(ownership.accountMachineKey, ownerMachine?.status === "offline");
    return await resolveChatLink(chat, ownership, {
      ...webSavedChatReads(accountClient, () => { readFailed = true; }),
      machineOnline: !ownerRestingCloud && (ownerMachine?.status ?? "offline") !== "offline",
      openOwned,
      openSavedChat: async (copy) => {
        if (!current()) return;
        await openSavedChatOnWeb(accountClient, copy, { laneId: chat.laneId ?? null, source: "deeplink" });
        if (ownedTarget.kind === "call") showCallNotStarted("computer_away");
      },
      readFailed: () => readFailed,
    });
  }, [accountClient, connectMachineEntry, currentMachines, sessionManager]);

  /** Filled once `retryOwnedLink` exists; the adapter is built before it is. */
  const openOwnedDeeplinkRef = useRef<(url: string) => Promise<boolean>>(async () => false);

  const reconnectLastActiveMachine = useCallback(async () => {
    const machineKey = sessionManager.getLastActiveMachineKey();
    if (!machineKey) return;
    const machine = mergeWebMachines({
      accountMachines: accountRef.current.machines,
      snapshot: sessionManager.getSnapshot(),
      relayBaseUrls: accountClient.getRelayBaseUrls(),
      forgottenMachines: accountRef.current.forgotten,
      removedMachines: accountRef.current.removed,
    }).find((entry) => entry.key === machineKey);
    if (!machine || machine.session) return;
    // The background refresh must also respect a Disconnect that stopped restore.
    const targetId = machine.environment?.envId;
    if (targetId && sessionManager.getConnectionSnapshot().connections.some(
      (entry) => entry.target.id === targetId && entry.reconnectBlocked === "disconnected",
    )) return;
    const accountKey = machine.accountMachine?.machineKey ?? machineKey;
    // Never auto-dial a resting/offline DAEX Cloud computer on page reload.
    if (isRestingAdeCloudMachine(accountKey, machine.status === "offline")) {
      return;
    }
    try {
      await connectMachineEntry(machine);
    } catch {
      // The welcome surface still lists this machine's cached projects, and
      // opening one dials it again with the failure in view.
    }
  }, [accountClient, connectMachineEntry, sessionManager]);

  const installFederatedAdapter = useCallback(async (
    snapshot: BrowserAccountSnapshot,
    options: { restore?: boolean; retryPolicy?: RestoreRetryPolicy } = {},
  ): Promise<{
    adapter: FederatedWebAdapter;
    restored: "project" | "chats" | null;
  }> => {
    const accountKey = accountWorkspaceKey(snapshot);
    const existing = federatedAdapterRef.current;
    if (existing && federatedAccountKeyRef.current === accountKey) {
      return { adapter: existing, restored: null };
    }
    // Another account's workspace: a saved chat the last one asked to open
    // (its app never mounted to take it) is not this one's.
    clearWebAppNavigation();

    const generation = ++federatedAdapterGenerationRef.current;
    federatedAdapterDisposeRef.current();
    federatedAdapterDisposeRef.current = () => {};
    federatedAdapterRef.current?.dispose();
    federatedAdapterRef.current = null;
    federatedAccountKeyRef.current = null;
    setFederatedAdapter(null);

    const adapter = await loadFederatedAdapter(
      sessionManager,
      accountClient,
      accountKey,
      client,
      (url) => openOwnedDeeplinkRef.current(url),
    );
    if (federatedAdapterGenerationRef.current !== generation) {
      adapter.dispose();
      throw new Error("The browser account changed while restoring its workspace.");
    }

    federatedAdapterRef.current = adapter;
    federatedAccountKeyRef.current = accountKey;
    federatedAdapterDisposeRef.current = adapter.subscribeActiveAdapter(() => {
      setActiveAdapterGeneration((current) => current + 1);
    });
    setFederatedAdapter(adapter);
    setWorkspaceGeneration((current) => current + 1);
    window.ade = adapter.ade;
    // A link owned by another machine or project skips the restore: dialing the
    // last machine and reopening its project would only be undone.
    const restored = options.restore === false ? null : await adapter.restore(options.retryPolicy ?? "none");
    // The last project could not reopen (its computer did not wake or answer): say so on the page it falls back to.
    const restoreFailure = adapter.takeRestoreFailure();
    if (restoreFailure) {
      showToast({ tone: "error", title: `Couldn't reopen ${restoreFailure.projectName}`, message: `${restoreFailure.message.trim().replace(/[.!?…]?$/, ".")} Open it again from its tab or project page.` });
    }
    return { adapter, restored };
  }, [accountClient, client, sessionManager]);

  const relayAccess = useMemo(
    () => relayAccessFromAccount(account, () => accountClient.getAccessToken()),
    [account, accountClient],
  );
  const relayAccessRef = useRef(relayAccess);
  relayAccessRef.current = relayAccess;

  useEffect(() => {
    sessionManager.setRelayAccess(relayAccess);
  }, [relayAccess, sessionManager]);

  useEffect(() => accountClient.onSessionCleared(() => {
    clearDpopSecretHashCache();
    void sharedWebDomainCache().clearAll();
  }), [accountClient]);

  useEffect(() => {
    let disposed = false;
    let checkInFlight = false;
    const checkLeases = async () => {
      if (disposed || checkInFlight) return;
      checkInFlight = true;
      try {
        const checkedOwners = new Set<string>();
        const activeSessions = workspaceSnapshotRef.current.sessions;
        const currentRelayAccess = relayAccessRef.current;
        for (const session of activeSessions) {
          if (session.state !== "live" && session.state !== "reconnecting") continue;
          const expectedOwnerUserId = accountLeaseOwnerForActiveConnection({
            environment: session.environment,
            endpoint: session.status.endpoint,
            relayAccess: currentRelayAccess,
          });
          const syncClient = sessionManager.getClient(session.targetId);
          if (!expectedOwnerUserId || !syncClient || checkedOwners.has(expectedOwnerUserId)) continue;
          checkedOwners.add(expectedOwnerUserId);
          const result = await reconcileActiveAccountLease({
            accountClient,
            syncClient,
            expectedOwnerUserId,
          });
          if (result.state !== "revoked") continue;
          // Disconnect any sibling sessions owned by the same revoked account.
          for (const sibling of activeSessions) {
            if (sibling.targetId === session.targetId) continue;
            if (sibling.state !== "live" && sibling.state !== "reconnecting") continue;
            const siblingOwner = accountLeaseOwnerForActiveConnection({
              environment: sibling.environment,
              endpoint: sibling.status.endpoint,
              relayAccess: currentRelayAccess,
            });
            if (siblingOwner === expectedOwnerUserId) {
              sessionManager.getClient(sibling.targetId)?.disconnect();
            }
          }
          setAccount(result.snapshot);
          const visible = (await applyAccountPrivacy(result.snapshot)) ?? [];
          sessionManager.replaceEnvironments(visible);
          await installFederatedAdapter(result.snapshot);
          break;
        }
      } catch {
        // A transient refresh/storage failure is retried on the next lease check.
      } finally {
        checkInFlight = false;
      }
    };
    void checkLeases();
    const interval = window.setInterval(
      () => void checkLeases(),
      ACCOUNT_LEASE_CHECK_INTERVAL_MS,
    );
    return () => {
      disposed = true;
      window.clearInterval(interval);
    };
  }, [
    account.state,
    account.userId,
    accountClient,
    applyAccountPrivacy,
    installFederatedAdapter,
    sessionManager,
  ]);

  const displayedTargetId = federatedAdapter?.getDisplayedTargetId() ?? null;
  const activeLifecycleClient = displayedTargetId
    ? sessionManager.getClient(displayedTargetId)
    : null;
  useEffect(() => {
    if (!activeLifecycleClient) return;
    return installSessionLifecycleChrome(activeLifecycleClient);
  }, [activeLifecycleClient, displayedTargetId]);

  const retryDirectory = useCallback(async () => {
    setDirectoryLoading(true);
    try {
      const snapshot = await accountClient.loadMachines();
      setAccount(snapshot);
      const visible = await applyAccountPrivacy(snapshot, { preserveOnError: true });
      if (visible !== null) sessionManager.replaceEnvironments(visible);
      await installFederatedAdapter(snapshot);
    } finally {
      setDirectoryLoading(false);
    }
  }, [accountClient, applyAccountPrivacy, installFederatedAdapter, sessionManager]);

  useEffect(() => {
    let disposed = false;
    let bootUpdating = false;
    const unsubscribeReloading = subscribeStaleChunkReloading((active) => {
      if (disposed || !bootUpdating) return;
      if (active) {
        setPhase({ kind: "updating", message: "Loading the latest version now." });
        return;
      }
      const offline = typeof navigator !== "undefined" && navigator.onLine === false;
      setPhase({
        kind: "error",
        message: offline
          ? `You're offline. Reconnect to the internet to load ${BRAND.NAME}.`
          : `A new version of ${BRAND.NAME} is available. Reload this tab to continue.`,
      });
    });

    void (async () => {
      const { account: snapshot, wasCallback, pendingTarget } = initialBootRef.current;
      const path = window.location.pathname;
      holdTarget(pendingTarget ?? readPendingTarget());
      setAccount(snapshot);
      const signedInUserId = snapshot.userId;
      // Sent from this page itself: no computer may be connected yet (`preConnectAnalytics.ts`).
      void identifyWebClientAccount(signedInUserId);
      captureWebClientOpened(signedInUserId);
      if (wasCallback && signedInUserId) captureWebPreConnectStep("signed_in", signedInUserId);
      setPhase({ kind: "booting", message: "Opening your projects…" });

      const environments = (await applyAccountPrivacy(snapshot)) ?? [];
      if (disposed) return;
      sessionManager.replaceEnvironments(environments);
      if (signedInUserId && snapshot.state === "signed_in" && snapshot.machines.length === 0 && environments.length === 0) {
        captureWebPreConnectStep("no_machine", signedInUserId);
      }
      sessionManager.setRelayAccess(
        relayAccessFromAccount(snapshot, () => accountClient.getAccessToken()),
      );

      // This tab's strip of project tabs reopens only for the account that kept it.
      claimWindowStripForAccount(snapshot.userId);
      const linkTarget = readHeldTarget();
      const linkSavedAtMs = readHeldTargetSavedAtMs();
      const runId = ++ownedLinkRunRef.current;
      const ownedLinkTarget = isOwnedOrAccountLink(linkTarget) ? linkTarget : null;
      const targetPathsLoad = loadTargetPaths();
      // Awaited below; a failure there reaches the error screen with Retry.
      targetPathsLoad.catch(() => undefined);
      // The next load spends the one retry. A different route wins even if
      // the person returns to Home later, so it can never trigger a late jump.
      let retryPolicy: RestoreRetryPolicy = "none";
      if (!linkTarget && !wasCallback && !window.location.search && !window.location.hash
        && !readPendingPage() && !peekCloudLink() && !peekGithubReturn()) {
        if (isPlainStart(path, window.location.search)) retryPolicy = "home";
        else if (path === "/bots" || path === "/chats") retryPolicy = "chats";
      }
      const installed = await installFederatedAdapter(snapshot, {
        // A prompt from daex.dev starts a new project from Home: the last project stays as it is, in its tab.
        restore: !ownedLinkTarget && !(signedInUserId && waitingSitePrompt(signedInUserId)),
        retryPolicy,
      });
      if (disposed) return;
      const { targetToWebPath } = await targetPathsLoad;
      if (disposed) return;
      targetPathRef.current = targetToWebPath;
      let restored = installed.restored;
      let initialPath: string;
      // A chat, lane or PR link goes first: a plan link waiting beside it would start a checkout away from it.
      if (ownedLinkTarget) takeCloudLink();
      const cloudLink = ownedLinkTarget ? null : peekCloudLink();
      const githubReturn = peekGithubReturn();
      // Back from GitHub to Home after a free-plan cloud hold: Home's cloud-launch
      // card. A connect started anywhere else (a chat's draft, Settings) comes back
      // there through the usual restore, with its toast.
      const githubCloudReturn = githubReturn?.status === "ok" && hasGithubCloudConnectIntent()
        && isPlainStart(path, window.location.search);
      if (githubCloudReturn) {
        clearPendingTarget();
        initialPath = WELCOME_PATH;
      } else if (ownedLinkTarget) {
        // A chat, lane or PR link names its machine and project: go there, not
        // to whatever this browser had open last.
        // Each step stays on screen, ticked, so a slow one is plain to see.
        const steps: string[] = [];
        const result = await resolveOwnedTarget(ownedLinkTarget, installed.adapter, (message) => {
          if (disposed || ownedLinkRunRef.current !== runId) return;
          const done = [...steps];
          steps.push(finishedStepText(message));
          setPhase({ kind: "booting", title: "Opening your link", message, done });
        });
        if (disposed) return;
        // A session that ended while the link was opening already dropped it.
        const current = ownedLinkRunRef.current === runId;
        const landing = current ? settleOwnedLink(result, linkSavedAtMs) : null;
        if (landing) {
          initialPath = landing;
        } else {
          // Say what went wrong over where the person was, and keep the link
          // pending: opening its project from the welcome page still lands on it.
          if (current) restored = await installed.adapter.restore("none");
          if (disposed) return;
          initialPath = WELCOME_PATH;
        }
      } else if (cloudLink) {
        // ADE's website or Stripe sent the person to ADE Cloud: Settings ›
        // ADE Cloud, over whatever project came back. `WebCloudPlanLink`
        // finishes the link once the app is up. A pending link stays pending.
        initialPath = WEB_CLOUD_SETTINGS_PATH;
      } else {
        const restoredTarget = readHeldTarget();
        // A lane shared with this account needs no machine of its own.
        // So does Settings (a Settings deep link, a kept lane's DAEX Cloud page,
        // or Integrations › GitHub from an error link).
        const settingsVisit = !restoredTarget && path === "/settings";
        // So are Scouts: the list and a resting cloud scout read from the account.
        const scoutsVisit = !restoredTarget && (path === "/bots" || path.startsWith("/bots/"));
        // And DAEX Upstream, DAEX Verify and Activity: all read from the account.
        // After a sign-in, the page the person first asked for waits in storage.
        // It opens only from the plain start address: any other address is where
        // this tab was, and goes first.
        const plainStart = isPlainStart(path, window.location.search);
        const accountPage = restoredTarget
          ? null
          // A Verify address also names a settings tab.
          : isVerifyRoute(path) ? pendingPageOf(`${path}${window.location.search}`)
          : isUpstreamRoute(path) || isActivityRoute(path) ? path : plainStart ? readPendingPage() : null;
        const machineFreeTarget = restoredTarget?.kind === "lane-share"
          || restoredTarget?.kind === "lane-share-link"
          || restoredTarget?.kind === "bot"
          || restoredTarget?.kind === "verify"
          || (restoredTarget?.kind === "call" && restoredTarget.targetKind === "bot")
          || restoredTarget?.kind === "settings"
          || (!restoredTarget && path === "/shared") || settingsVisit || scoutsVisit || accountPage != null;
        initialPath = restored || machineFreeTarget
          ? restoredTarget
            ? targetToWebPath(restoredTarget)
            : accountPage ?? (isAppRoute(path)
              ? `${path}${window.location.search}${settingsVisit ? window.location.hash : ""}`
              : WELCOME_PATH)
          : WELCOME_PATH;
        if (restored || machineFreeTarget) clearPendingTarget();
      }
      window.history.replaceState(null, "", initialPath);
      // Settings (a plan link, a Settings deep link, or a reloaded Settings tab) shows on its own with no project.
      const settingsLanding = cloudLink != null
        || initialPath === "/settings"
        || initialPath.startsWith("/settings?")
        || initialPath.startsWith("/settings#");
      const { AppRoot, publishAccountStatus } = await loadAppRoot(accountClient, {
        standaloneSettings: settingsLanding && restored !== "project",
        workspacePreload,
      });
      if (!disposed) {
        publishAccountStatusRef.current = publishAccountStatus;
        setPhase({ kind: "ready", AppRoot });
      }
      // The Sentry session starts with the workspace, not on the signed-out page.
      if (!disposed) void withOptionalChunkImport(() => import("../sentry")).then((module) => module.startWebClientSentrySession()).catch(() => undefined);
      // Nothing to restore means the welcome surface is what the user sees, and
      // it has already painted from the persisted catalogs. Bringing the last
      // machine back is a background refresh, never a gate on first paint.
      if (!restored && !disposed) void reconnectLastActiveMachine();
    })().catch((error) => {
      if (disposed) return;
      if (reloadForStaleChunk(error, { allowDelayed: true })) {
        bootUpdating = true;
        setPhase({ kind: "updating", message: "Loading the latest version now." });
        return;
      }
      const offline = typeof navigator !== "undefined" && navigator.onLine === false;
      const isChunk = isChunkLoadFailure(error);
      if (!(isChunk && offline)) {
        reportWebBootError(error, { boundary: "web_root_async" });
      }
      setPhase({
        kind: "error",
        message: isChunk
          ? (offline
              ? `You're offline. Reconnect to the internet to load ${BRAND.NAME}.`
              : `A new version of ${BRAND.NAME} is available. Reload this tab to continue.`)
          : (error instanceof Error ? error.message : String(error)),
      });
    });

    return () => {
      disposed = true;
      unsubscribeReloading();
      if (bootUpdating) cancelPendingStaleChunkReload();
      federatedAdapterGenerationRef.current += 1;
      federatedAdapterDisposeRef.current();
      federatedAdapterDisposeRef.current = () => {};
      federatedAdapterRef.current?.dispose();
      federatedAdapterRef.current = null;
      federatedAccountKeyRef.current = null;
      sessionManager.dispose();
    };
  }, [
    accountClient,
    applyAccountPrivacy,
    clearPendingTarget,
    holdTarget,
    installFederatedAdapter,
    readHeldTarget,
    readHeldTargetSavedAtMs,
    reconnectLastActiveMachine,
    resolveOwnedTarget,
    sessionManager,
    settleOwnedLink,
    workspacePreload,
  ]);

  /**
   * Whether the project tab just opened is where a pending link belongs. A link
   * with no project identity opens in any project. An account-only link must
   * wait for the directory to identify a copy before it can open.
   */
  const pendingTargetBelongsToActiveProject = useCallback((target: DeeplinkTarget): boolean => {
    const accountKey = accountWorkspaceKey(accountClient.getSnapshot());
    if (accountKey !== federatedAccountKeyRef.current) return false;
    const explicit = ownershipOfTarget(target);
    if (!explicit && !accountProjectIdOfTarget(target)) return true;
    const copy = pendingTargetRef.current?.resolvedCopy;
    const ownership = explicit ?? (copy?.accountKey === accountKey ? copy.owner : null);
    if (!ownership) return false;
    const binding = federatedAdapterRef.current?.getActiveBinding() ?? null;
    if (!binding) return false;
    const machine = currentMachines().find((entry) => (
      entry.session?.targetId === binding.targetId || entry.environment?.envId === binding.targetId
    ));
    if (machine?.accountMachine?.machineKey !== ownership.accountMachineKey) return false;
    if (!explicit) return binding.projectId === ownership.projectId;
    const match = matchOwnedProject(sessionManager.getSession(binding.targetId)?.projects ?? [], ownership, target);
    return match.kind === "found" && match.project.id === binding.projectId;
  }, [accountClient, currentMachines, sessionManager]);

  const dismissOwnedLink = useCallback(() => {
    ownedLinkRunRef.current += 1;
    setOwnedLink(null);
    clearPendingTarget();
  }, [clearPendingTarget]);

  /**
   * Try the pending link again with the app up: progress and failure ride the
   * app banner, and success moves the mounted router to the link's route.
   */
  const retryOwnedLink = useCallback(() => {
    const target = readHeldTarget();
    const savedAtMs = readHeldTargetSavedAtMs();
    const adapter = federatedAdapterRef.current;
    if (!target || !adapter || !isOwnedOrAccountLink(target)) {
      setOwnedLink(null);
      return;
    }
    const runId = ++ownedLinkRunRef.current;
    const current = () => ownedLinkRunRef.current === runId && adapter === federatedAdapterRef.current
      && federatedAccountKeyRef.current === accountWorkspaceKey(accountClient.getSnapshot());
    setOwnedLink({ status: "resolving", message: "Checking your computers…" });
    void (async () => {
      try {
        // The machine may have come online, or joined the account, since the
        // last try: read the directory again before deciding.
        const snapshot = await accountClient.loadMachines();
        if (!current()) return;
        setAccount(snapshot);
        sessionManager.setRelayAccess(
          relayAccessFromAccount(snapshot, () => accountClient.getAccessToken()),
        );
      } catch {
        // The cached directory still answers; a stale one is retried next time.
      }
      if (!current()) return;
      const result = await resolveOwnedTarget(target, adapter, (message) => {
        if (current()) setOwnedLink({ status: "resolving", message });
      });
      if (!current()) return;
      const landing = settleOwnedLink(result, savedAtMs);
      if (!landing) return;
      if (landing.startsWith("/settings")) {
        // As a settings link does in the app: leave the new-tab page, and
        // with no project open, show Settings on its own (a kept lane's link).
        const { useAppStore } = await import("../../state/appStore");
        if (!current()) return;
        const shell = useAppStore.getState();
        shell.cancelNewTab();
        if (!shell.project?.rootPath) shell.setStandaloneSettingsOpen(true);
      }
      navigateMountedApp(landing);
    })().catch((error) => {
      if (!current()) return;
      setOwnedLink({
        status: "failed",
        failure: {
          kind: "open-failed",
          title: "Couldn't open this link.",
          detail: error instanceof Error ? error.message : String(error),
          retryable: true,
          offerComputers: true,
        },
      });
    });
  }, [accountClient, readHeldTarget, readHeldTargetSavedAtMs, resolveOwnedTarget, sessionManager, settleOwnedLink]);

  // A link inside the app (a moved chat's "Open on …") takes the same route as
  // one the visitor arrived with; progress and failure ride the app banner.
  useEffect(() => {
    openOwnedDeeplinkRef.current = async (url) => {
      const parsed = parseDeeplink(url);
      if (!parsed.ok || !isOwnedOrAccountLink(parsed.target)) return false;
      stashPendingTarget(parsed.target);
      holdTarget(parsed.target);
      retryOwnedLink();
      return true;
    };
  }, [holdTarget, retryOwnedLink]);

  const signIn = useCallback(() => {
    void accountClient.startSignIn().catch((error) => {
      setWorkspaceNotice(error instanceof Error ? error.message : String(error));
    });
  }, [accountClient]);

  const workspaceContext = useMemo<WebWorkspaceContextValue | null>(() => {
    const adapter = federatedAdapter;
    if (!adapter) return null;
    return {
      account,
      snapshot: workspaceSnapshot,
      manager: sessionManager,
      adapter,
      connectingMachineKey,
      directoryLoading,
      notice: workspaceNotice,
      dismissNotice: () => setWorkspaceNotice(null),
      consumePendingProjectPath() {
        const target = readHeldTarget();
        const toPath = targetPathRef.current;
        if (!target || !toPath || adapter !== federatedAdapterRef.current) return null;
        if (!pendingTargetBelongsToActiveProject(target)) return null;
        dismissOwnedLink();
        return toPath(target);
      },
      ownedLink,
      retryOwnedLink,
      dismissOwnedLink,
      signIn,
      async signOut() {
        resetWebClientAnalyticsIdentity();
        dismissOwnedLink();
        clearDpopSecretHashCache();
        const snapshot = await accountClient.signOut();
        setAccount(snapshot);
        for (const session of sessionManager.getSnapshot().sessions) {
          await sessionManager.park(session.targetId);
        }
        const visible = (await applyAccountPrivacy(snapshot)) ?? [];
        sessionManager.replaceEnvironments(visible);
        await installFederatedAdapter(snapshot);
      },
      retryDirectory,
      async connectAccountMachine(machine) {
        setConnectingMachineKey(machine.machineKey);
        try {
          const session = await sessionManager.connectAccountMachine(machine);
          await refreshVisibleEnvironments();
          captureWebPreConnectStep("machine_picked", accountRef.current.userId);
          return session.targetId;
        } finally {
          setConnectingMachineKey(null);
        }
      },
      async connectEnvironment(targetId) {
        await sessionManager.connectEnvironment(targetId);
        captureWebPreConnectStep("machine_picked", accountRef.current.userId);
      },
      // A person's pick from the workspace; the boot's own reconnect calls `connectMachineEntry` directly and is not counted.
      async connectMachineEntry(machine, choice) {
        const targetId = await connectMachineEntry(machine, choice);
        captureWebPreConnectStep("machine_picked", accountRef.current.userId);
        return targetId;
      },
      forgetMachineCatalog(machineKeys) {
        for (const machineKey of machineKeys) sessionManager.forgetCatalog(machineKey);
      },
      async renameMachine(machineKey, customName) {
        await accountClient.renameMachine(machineKey, customName);
        setAccount(accountClient.getSnapshot());
      },
      async removeAccountMachine(machineKey) {
        const entry = mergeWebMachines({
          accountMachines: accountRef.current.machines,
          snapshot: sessionManager.getSnapshot(),
          relayBaseUrls: accountClient.getRelayBaseUrls(),
        }).find((machine) => machine.accountMachine?.machineKey === machineKey) ?? null;
        let removalError: Error | null = null;
        try {
          await accountClient.removeMachine(machineKey);
        } catch (cause) {
          removalError = cause instanceof Error ? cause : new Error(String(cause));
          if (accountClient.getSnapshot().machines.some((machine) => machine.machineKey === machineKey)) {
            throw removalError;
          }
        }
        const snapshot = accountClient.getSnapshot();
        setAccount(snapshot);
        if (entry?.environment) {
          await adapter.forgetEnvironment(entry.environment.envId);
        }
        if (entry) {
          for (const catalogKey of webMachineCatalogKeys(entry)) {
            sessionManager.forgetCatalog(catalogKey);
          }
        }
        const visible = (await applyAccountPrivacy(snapshot)) ?? [];
        sessionManager.replaceEnvironments(visible);
        if (removalError) throw removalError;
      },
      // "Forget": the account hides it on every device (it stays signed in);
      // this browser drops its saved environment and catalogs for it, as
      // Remove does. One account call, no pin.
      async forgetAccountMachine(machineKey) {
        const entry = mergeWebMachines({
          accountMachines: accountRef.current.machines,
          snapshot: sessionManager.getSnapshot(),
          relayBaseUrls: accountClient.getRelayBaseUrls(),
        }).find((machine) => machine.accountMachine?.machineKey === machineKey) ?? null;
        await accountClient.forgetMachine(machineKey);
        const snapshot = accountClient.getSnapshot();
        setAccount(snapshot);
        if (entry?.environment) {
          await adapter.forgetEnvironment(entry.environment.envId);
        }
        if (entry) {
          for (const catalogKey of webMachineCatalogKeys(entry)) {
            sessionManager.forgetCatalog(catalogKey);
          }
        }
        const visible = (await applyAccountPrivacy(snapshot)) ?? [];
        sessionManager.replaceEnvironments(visible);
      },
      async showForgottenMachine(machineKey) {
        await accountClient.unforgetMachine(machineKey);
        setAccount(accountClient.getSnapshot());
      },
      forgottenMachines: account.forgotten ?? [],
      async forgetEnvironment(targetId) {
        await adapter.forgetEnvironment(targetId);
        await refreshVisibleEnvironments();
      },
    };
  }, [
    account,
    accountClient,
    // Not read here on purpose: consumers call imperative getters on `adapter`
    // (`getDisplayedTargetId`, `getActiveBinding`). The adapter object is stable
    // across tab switches, so without a revision in this dependency list the
    // context value would keep its identity and memoized consumers would go on
    // showing the previous tab. The full remount used to hide that.
    activeAdapterGeneration,
    applyAccountPrivacy,
    connectMachineEntry,
    connectingMachineKey,
    directoryLoading,
    dismissOwnedLink,
    federatedAdapter,
    installFederatedAdapter,
    ownedLink,
    pendingTargetBelongsToActiveProject,
    readHeldTarget,
    refreshVisibleEnvironments,
    retryDirectory,
    retryOwnedLink,
    sessionManager,
    signIn,
    workspaceNotice,
    workspaceSnapshot,
  ]);

  const retryBoot = () => {
    // Never navigate an offline tab onto the browser's dead offline page.
    if (typeof navigator !== "undefined" && navigator.onLine === false) {
      cancelPendingStaleChunkReload();
      setPhase({
        kind: "error",
        message: `You're offline. Reconnect to the internet to load ${BRAND.NAME}.`,
      });
      return;
    }
    triggerManualChunkReload();
  };

  switch (phase.kind) {
    case "booting":
      return <ProgressScreen title={phase.title ?? `Starting ${BRAND.NAME}`} message={phase.message} done={phase.done} />;
    case "updating":
      return (
        <ScreenShell title={`Updating ${BRAND.NAME}…`} subtitle={phase.message}>
          <button
            type="button"
            style={primaryButton({ height: 36 })}
            onClick={retryBoot}
          >
            Reload now
          </button>
        </ScreenShell>
      );
    case "error":
      return (
        <ScreenShell title={`${BRAND.NAME} Web couldn't start`} subtitle={phase.message}>
          <button
            type="button"
            style={primaryButton({ height: 36 })}
            onClick={retryBoot}
          >
            Retry
          </button>
        </ScreenShell>
      );
    case "ready": {
      if (!workspaceContext) {
        return <ProgressScreen title={`Starting ${BRAND.NAME}`} message="Preparing your workspace…" />;
      }
      const AppRoot = phase.AppRoot;
      return (
        <WebWorkspaceProvider value={workspaceContext}>
          <SentPromptHistoryContext.Provider value={sentPromptHistory}>
            <AppRoot key={workspaceGeneration} />
          </SentPromptHistoryContext.Provider>
        </WebWorkspaceProvider>
      );
    }
  }
}

/**
 * How long an owned link waits to learn whether its chat or lane still exists.
 * The check only decides between "open it" and "it is gone"; with no answer
 * the link opens anyway, so a project that is still starting on the computer
 * must not hold the page for the full request timeout (6 s before; a
 * project still starting there held "Finding the chat" for all of it).
 */
const OWNED_LINK_CHECK_MS = 3_000;

/** The check's answer, or null (could not say) when it takes too long. */
function answerWithin(check: Promise<boolean | null>): Promise<boolean | null> {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      console.warn("[ade-web] the link's chat or lane check got no answer in time; opening the link anyway");
      resolve(null);
    }, OWNED_LINK_CHECK_MS);
    check.then(
      (answer) => {
        clearTimeout(timer);
        resolve(answer);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/** "Connecting to Studio…" once it is over: "Connecting to Studio". */
function finishedStepText(message: string): string {
  return message.replace(/…$/, "");
}
