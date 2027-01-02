import { globalVoiceRecorder } from "../../services/globalVoiceRecorder";
import { logRendererDebugEvent } from "../../lib/debugLog";
import { sameRepositoryNow } from "../../state/accountProjectListStore";
import React from "react";
import { useAccountSettingsSync } from "../../lib/useAccountSettingsSync";
import {
  BrowserRouter,
  HashRouter,
  type Location,
  Navigate,
  parsePath,
  Route,
  Routes,
  UNSAFE_LocationContext as RouterLocationContext,
  UNSAFE_RouteContext as RouterRouteContext,
  useLocation,
  useNavigate,
  useNavigationType
} from "react-router-dom";
import { openLaneShareByGrantId } from "../laneShare/guest/laneShareOpen";
import { shallow } from "zustand/shallow";
import { useShallow } from "zustand/react/shallow";

import { isAdeAvailable } from "../../lib/adeAvailability";
import { landSearchResult, waitForSearchProject } from "./searchResultNavigation";
import { AppShell } from "./AppShell";
import {
  ACCOUNT_SETTINGS_ROUTE,
  isMachineSelectableSettingsTab,
  resolveSettingsLink,
  resolveSettingsTab,
  settingsLinkRoute,
  settingsLinkTab,
} from "../settings/settingsManifest";
import { openPlaceById } from "../../../shared/openPlaces";
import { THIS_MACHINE_ID } from "../../../shared/machineIdentity";
import { openConnectionsPanel } from "../../lib/connectionsPanel";
import type {
  InboundDeeplinkDispatchOptions,
  InboundDeeplinkTarget,
  InboundLinkMiss,
} from "./InboundDeeplinkModal";
import { DialogHost } from "../ui/dialog/confirm";
import { SponsoredWhyModalHost } from "../chat/sponsored/SponsoredWhyModal";
import { CrossRepoPrBanner } from "./CrossRepoPrBanner";
const ProjectRecoveryScreen = React.lazy(() => import("./ProjectRecoveryScreen").then((module) => ({ default: module.ProjectRecoveryScreen })));
const ProjectHostRecoveryScreen = React.lazy(() => import("./ProjectHostRecoveryScreen").then((module) => ({ default: module.ProjectHostRecoveryScreen })));
const ProjectHostStartingBanner = React.lazy(() => import("./ProjectHostRecoveryScreen").then((module) => ({ default: module.ProjectHostStartingBanner })));
import { PageErrorBoundary } from "./PageErrorBoundary";
import { SilentErrorBoundary } from "./SilentErrorBoundary";
import { ProjectSidebar } from "./projectSidebar/ProjectSidebar";
import { isCtoPathname } from "./projectSidebar/projectSidebarTabs";
import { ProjectSidebarHold, ProjectSidebarSlotProvider } from "./projectSidebar/ProjectSidebarSlot";
import { useAppBannerAnchorRef } from "../ui/notice/appBannerAnchor";
// Home loads when a window has no project, not with every launch (its tool
// logos alone are a few hundred KB).
const ProjectWelcomePage = React.lazy(() => import("../projects/ProjectWelcomePage").then((module) => ({ default: module.ProjectWelcomePage })));
// Modals, overlays, and desktop-only hosts load on demand so the initial
// signed-in bundle stays lean.
const AppleRenderHost = React.lazy(() => import("../apple/AppleRenderHost").then((module) => ({ default: module.AppleRenderHost })));
const InboundDeeplinkModal = React.lazy(() => import("./InboundDeeplinkModal").then((module) => ({ default: module.InboundDeeplinkModal })));
const PendingInviteRedeemer = React.lazy(() => import("../settings/cloudDashboard/PendingInviteRedeemer").then((module) => ({ default: module.PendingInviteRedeemer })));
const LazyInviteFriendsDialogHost = React.lazy(() => import("../settings/cloudDashboard/InviteFriendsDialogHost").then((module) => ({ default: module.InviteFriendsDialogHost })));
import { ActionDialogErrorBoundary } from "./ActionDialogErrorBoundary";
import { handleActionChunkFailure } from "../../lib/actionChunkImport";
import { closeInviteDialog, useInviteDialogSource } from "../../lib/invitePill";
import { closeLaneShareSheet, useLaneShareStore } from "../laneShare/laneShareStore";
import { useHarnessArtifactPreviewRequest } from "../chat/harnessArtifactPreviewStore";
import { HELD_CALL_TTL_MS, showCallNotStarted, targetAfterHold } from "./callLinkNotice";
import { requestPendingVoiceCall } from "../chat/pendingVoiceCallRequests";
import { useCopyToResourceRequest } from "../files/v2/copyToResourceStore";
const LazyLaneShareSheetHost = React.lazy(() => import("../laneShare/LaneShareSheetHost").then((module) => ({ default: module.LaneShareSheetHost })));
const HarnessArtifactPreviewModal = React.lazy(() => import("../chat/HarnessArtifactPreviewModal").then((module) => ({ default: module.HarnessArtifactPreviewModal })));
const CopyToResourceDialog = React.lazy(() => import("../files/v2/CopyToResourceDialog").then((module) => ({ default: module.CopyToResourceDialog })));

function InviteFriendsDialogHost() {
  const source = useInviteDialogSource();
  if (!source) return null;
  return (
    <ActionDialogErrorBoundary key={source} name="invite_friends_dialog" onRecover={closeInviteDialog}>
      <React.Suspense fallback={null}>
        <LazyInviteFriendsDialogHost />
      </React.Suspense>
    </ActionDialogErrorBoundary>
  );
}

class LaneShareHostChunkBoundary extends React.Component<
  { onHostError: (error: unknown) => void; children: React.ReactNode },
  { hasError: boolean }
> {
  state = { hasError: false };
  private reported = false;

  static getDerivedStateFromError(): { hasError: boolean } {
    return { hasError: true };
  }

  componentDidCatch(error: unknown, info: React.ErrorInfo): void {
    this.props.onHostError(error);
    if (isExpectedWebChunkNoise(error)) {
      return;
    }
    if (this.reported) return;
    this.reported = true;
    captureError(error, {
      handled: true,
      level: "warning",
      tags: { boundary: "silent_shell", component: "lane_share_sheet_host" },
      extra: { componentStack: info.componentStack ?? null },
      fingerprint: ["silent_shell", "lane_share_sheet_host"],
    });
  }

  render(): React.ReactNode {
    return this.state.hasError ? null : this.props.children;
  }
}

function LaneShareSheetHost() {
  const sheet = useLaneShareStore((s) => s.sheet);
  const [hostError, setHostError] = React.useState<unknown>(null);

  React.useEffect(() => {
    if (!hostError || !sheet) return;
    if (!handleActionChunkFailure(hostError)) {
      showToast({
        id: "ade-lane-share-unavailable",
        tone: "warning",
        title: "Couldn't open Share",
        message: "Reload this window and try again.",
        durationMs: READABLE_TOAST_DURATION_MS,
      });
    }
    closeLaneShareSheet();
  }, [hostError, sheet]);

  return (
    <LaneShareHostChunkBoundary onHostError={setHostError}>
      <React.Suspense fallback={null}>
        <LazyLaneShareSheetHost />
      </React.Suspense>
    </LaneShareHostChunkBoundary>
  );
}

function CopyToResourceDialogHost() {
  const request = useCopyToResourceRequest();
  if (!request) return null;
  const dialogKey = `${request.sourcePin.key}:${request.sourceWorkspaceId}:${request.sourcePath}:${request.isDirectory ? "d" : "f"}`;
  return (
    <React.Suspense fallback={null}>
      <CopyToResourceDialog key={dialogKey} />
    </React.Suspense>
  );
}

function HarnessArtifactPreviewHost() {
  const request = useHarnessArtifactPreviewRequest();
  if (!request) return null;
  return (
    <React.Suspense fallback={null}>
      <HarnessArtifactPreviewModal />
    </React.Suspense>
  );
}
const BrowserAgentAccessPromptHost = React.lazy(() => import("./BrowserAgentAccessPrompt").then((module) => ({ default: module.BrowserAgentAccessPromptHost })));
const CloudExternalApprovalHost = React.lazy(() => import("./CloudExternalApprovalHost").then((module) => ({ default: module.CloudExternalApprovalHost })));
const QuitPromptHost = React.lazy(() => import("./QuitPromptHost").then((module) => ({ default: module.QuitPromptHost })));
const GitFolderTrustPromptHost = React.lazy(() => import("./GitFolderTrustPrompt").then((module) => ({ default: module.GitFolderTrustPromptHost })));
const LeftoverWorktreeDialogHost = React.lazy(() => import("../lanes/LeftoverWorktreeDialogHost").then((module) => ({ default: module.LeftoverWorktreeDialogHost })));
const ClipboardDeeplinkBanner = React.lazy(() => import("./ClipboardDeeplinkBanner").then((module) => ({ default: module.ClipboardDeeplinkBanner })));
const onboardingBootstrapRoute = createPreloadableRoute<NonNullable<React.ComponentProps<typeof import("../onboarding/OnboardingBootstrap").OnboardingBootstrap>>>(() =>
  import("../onboarding/OnboardingBootstrap").then((module) => ({ default: module.OnboardingBootstrap })),
);
const OnboardingBootstrap = onboardingBootstrapRoute.Component;
const preloadOnboardingBootstrap = onboardingBootstrapRoute.preload;
const OnboardingTourHost = React.lazy(() => import("../onboarding/tour/OnboardingTourHost").then((module) => ({ default: module.OnboardingTourHost })));
const OnboardingHintHost = React.lazy(() => import("../onboarding/hints/OnboardingHintHost").then((module) => ({ default: module.OnboardingHintHost })));
import { AdeTipsDialogHost } from "../onboarding/tips/AdeTipsDialogHost";
import {
  isHintOpen,
  isTourOpen,
  ONBOARDING_HINT_IDS,
  readOnboardingProgress,
  subscribeOnboardingProgress,
} from "../../onboarding/onboardingProgress";
import { useOnboardingSync } from "../../onboarding/onboardingSync";
const SpotlightHost = React.lazy(() => import("../onboarding/spotlight/SpotlightHost").then((module) => ({ default: module.SpotlightHost })));
const FoundFeatureToastHost = React.lazy(() => import("../onboarding/tips/FoundFeatureToasts").then((module) => ({ default: module.FoundFeatureToastHost })));
let resolvedLaunchGate: React.ComponentType<{ children: React.ReactNode }> | null = null;
let launchGateLoadPromise: Promise<{ default: React.ComponentType<{ children: React.ReactNode }> }> | null = null;
function loadLaunchGateModule(): Promise<{ default: React.ComponentType<{ children: React.ReactNode }> }> {
  launchGateLoadPromise ??= import("../onboarding/LaunchGate")
    .then((module) => {
      resolvedLaunchGate = module.LaunchGate;
      return { default: module.LaunchGate };
    })
    .catch((error: unknown) => {
      launchGateLoadPromise = null;
      throw error;
    });
  return launchGateLoadPromise;
}
/** Preloads `LaunchGate` before mounting `<App />` on hosted web so signed-in boot never flashes `RouteLoadingFallback`. */
export function preloadLaunchGate(): Promise<unknown> {
  return loadLaunchGateModule();
}
const PendingLaunchGate = React.lazy(loadLaunchGateModule);
import { UpdateRequiredGate } from "./UpdateRequiredGate";
import { subscribeWhatsNewRequests, whatsNewRequested } from "../announcements/whatsNewEvents";
import { isTabSwitchRestore, serializeProjectRoute, useProjectRouteOwnership } from "./useProjectRouteOwnership";
import { linearIssueRef } from "../../../shared/issueRefs";
import { openIssueRef } from "../../lib/issueNavigation";
import { openLaneInLanesTabPath, openLaneOnMachinePath } from "../../lib/laneNavigation";
import { isWebClientMode } from "../../lib/webClientMode";
import { isExpectedWebChunkNoise, withOptionalChunkImport } from "../../lib/staleChunkReload";
import { captureError } from "../../../shared/sentry/capture";
import { whenBootPriorityOpen } from "../../webclient/adapter/infra/bootPriority";
import { getProjectHostRecoveryState, subscribeProjectHostRecovery } from "../../webclient/sync/projectHostRecoveryStore";
import { createRouteChunkLoader, preloadRoute, registerRoutePreload, scheduleQuietRoutePreload } from "../../lib/routePreload";
import { hydrateFastModeEnabled } from "../../lib/fastModePolicy";
import { cn } from "../ui/cn";
import { isInParkedSurface, parkedSurfaceProps, useParkedSurfaceFocus } from "../../lib/parkedSurface";
import { ProjectPageScope, usePageReadGateOwner } from "./pageReadGate";
import { useRemoteOpenStillConnecting } from "./useRemoteOpenWait";
import { AppearanceRoot } from "./AppearanceRoot";
import { AppearanceScheduleHost } from "./AppearanceScheduleHost";
import { fgTint } from "../lanes/laneDesignTokens";
import { notifyDesktopWindowReady, scheduleDesktopWindowReadyFallback } from "../../lib/windowReady";
import { scheduleAfterIdleAndTyping } from "../../lib/composerTypingActivity";
import { POST_BOOT_IDLE_OPTIONS, useAfterIdleAndTyping } from "../../hooks/useAfterIdleAndTyping";
import { ADE_WELCOME_VIDEO_REPLAY_EVENT } from "../../../shared/welcomeVideo";
import {
  originUrlForBinding,
  rememberedLocalOrigin,
  subscribeProjectOriginMemory,
} from "../lanes/laneMachines";

// Vite fires preloadError before the import rejects. A speculative download
// must not reload the page while someone is working on a different screen.
function warmRouteChunk<T>(load: () => Promise<T>, hasLoadJoined?: () => boolean): Promise<T> {
  if (!isWebClientMode()) return load();
  return withOptionalChunkImport(load).catch((error) => {
    // Stale deploy chunks during speculative route warmup must not flood Sentry;
    // if a foreground route opens and still fails, PageErrorBoundary reloads or
    // reports `stale_chunk_after_reload` once recovery is exhausted.
    if (!isExpectedWebChunkNoise(error)) {
      // A hidden surface can also request the pending module. This only describes the loader at capture time.
      captureError(error, {
        handled: true,
        level: "warning",
        tags: { area: "route_preload" },
        ...(hasLoadJoined ? { extra: { routeLoadState: hasLoadJoined() ? "load_joined" : "preload_only" } } : {}),
      });
    }
    throw error;
  });
}

function createPreloadableRoute<TProps extends object>(
  loadModule: () => Promise<{ default: React.ComponentType<TProps> }>,
) {
  let resolved: React.ComponentType<TProps> | null = null;
  const { load, preload } = createRouteChunkLoader(() => loadModule().then((module) => {
    resolved = module.default;
    return module;
  }), warmRouteChunk);
  const LazyComponent = React.lazy(load);
  const Component = (props: TProps) => {
    const Resolved = resolved;
    const routeProps = props as object;
    return Resolved
      ? React.createElement(Resolved as React.ComponentType<object>, routeProps)
      : React.createElement(LazyComponent as unknown as React.ComponentType<object>, routeProps);
  };
  return { Component, preload };
}

// "What's new" (its pages and the bundled release notes) loads after the first
// paint settles, or at once when something asks for it (`whatsNewEvents`).
const { Component: AnnouncementsHost, preload: preloadAnnouncementsHost } = createPreloadableRoute<Record<string, never>>(() =>
  import("../announcements/AnnouncementsHost").then((m) => ({ default: m.AnnouncementsHost }))
);

function AnnouncementsHostLoader() {
  const [load, setLoad] = React.useState(() => whatsNewRequested());
  React.useEffect(() => {
    if (load) return undefined;
    const unsubscribe = subscribeWhatsNewRequests(() => setLoad(true));
    // A request made between the first render and this subscription.
    if (whatsNewRequested()) {
      setLoad(true);
      return unsubscribe;
    }
    const idleWindow = window as Window & {
      requestIdleCallback?: (callback: () => void, options?: { timeout?: number }) => number;
      cancelIdleCallback?: (handle: number) => void;
    };
    let cancelled = false;
    const mount = () => {
      if (!cancelled) setLoad(true);
    };
    const onIdle = () => {
      // A failed idle download stays unmounted. An explicit request can
      // still mount the host and invoke the normal chunk recovery path.
      if (isWebClientMode()) void preloadAnnouncementsHost().then(mount, () => undefined);
      else mount();
    };
    let cancelScheduled: () => void;
    if (typeof idleWindow.requestIdleCallback === "function") {
      const handle = idleWindow.requestIdleCallback(onIdle, { timeout: 3_000 });
      cancelScheduled = () => idleWindow.cancelIdleCallback?.(handle);
    } else {
      const handle = window.setTimeout(onIdle, 1_500);
      cancelScheduled = () => window.clearTimeout(handle);
    }
    return () => {
      cancelled = true;
      unsubscribe();
      cancelScheduled();
    };
  }, [load]);
  if (!load) return null;
  return (
    <React.Suspense fallback={null}>
      <AnnouncementsHost />
    </React.Suspense>
  );
}

const lanesRoute = createPreloadableRoute<{ active?: boolean }>(() =>
  import("../lanes/LanesPage").then((m) => ({ default: m.LanesPage }))
);
const LanesPage = lanesRoute.Component;
const preloadLanesPage = lanesRoute.preload;
const filesRoute = createPreloadableRoute<{ active?: boolean }>(() =>
  import("../files/FilesTab").then((m) => ({ default: m.FilesTab }))
);
const FilesTab = filesRoute.Component;
const preloadFilesTab = filesRoute.preload;
const workRoute = createPreloadableRoute<React.ComponentProps<typeof import("../terminals/TerminalsPage").TerminalsPage>>(() =>
  import("../terminals/TerminalsPage").then((m) => ({ default: m.TerminalsPage }))
);
const TerminalsPage = workRoute.Component;
const preloadTerminalsPage = workRoute.preload;
const prsRoute = createPreloadableRoute<{ active?: boolean }>(() =>
  import("../prs/PRsPage").then((m) => ({ default: m.PRsPage }))
);
const PRsPage = prsRoute.Component;
const preloadPrsPage = prsRoute.preload;
const historyRoute = createPreloadableRoute<{ active?: boolean }>(() =>
  import("../history/HistoryPage").then((m) => ({ default: m.HistoryPage }))
);
const HistoryPage = historyRoute.Component;
const preloadHistoryPage = historyRoute.preload;
const automationsRoute = createPreloadableRoute<{ active?: boolean }>(() =>
  import("../automations/AutomationsPage").then((m) => ({ default: m.AutomationsPage }))
);
const AutomationsPage = automationsRoute.Component;
const preloadAutomationsPage = automationsRoute.preload;
const settingsRoute = createPreloadableRoute<{ active?: boolean; standalone?: boolean; onClose?: () => void }>(() =>
  import("./SettingsPage").then((m) => ({ default: m.SettingsPage }))
);
const SettingsPage = settingsRoute.Component;
const preloadSettingsPage = settingsRoute.preload;
const LaneShareGuestPage = React.lazy(() =>
  import("../laneShare/guest/LaneShareGuestPage").then((m) => ({ default: m.LaneShareGuestPage }))
);
// The Scouts tab: DAEX Scouts and the chats with no project (it replaced the Chats tab).
const BotsPage = React.lazy(() =>
  import("../bots/BotsPage").then((m) => ({ default: m.BotsPage }))
);
const BrowserPage = React.lazy(() =>
  import("../browser/BrowserPage").then((m) => ({ default: m.BrowserPage }))
);
const MusicPage = React.lazy(() =>
  import("../music/MusicPage").then((m) => ({ default: m.MusicPage }))
);
const UpstreamPage = React.lazy(() =>
  import("../upstream/UpstreamPage").then((m) => ({ default: m.UpstreamPage }))
);
const VerifyPage = React.lazy(() =>
  import("../verify/VerifyPage").then((m) => ({ default: m.VerifyPage }))
);
const AccountPage = React.lazy(() =>
  import("../account/AccountPage").then((m) => ({ default: m.AccountPage }))
);
const ctoRoute = createPreloadableRoute<{ active?: boolean; warm?: boolean }>(() =>
  import("../cto/CtoPage").then((m) => ({ default: m.CtoPage }))
);
const CtoPage = ctoRoute.Component;
const preloadCtoPage = ctoRoute.preload;
// The tab buttons load these on hover or focus (`preloadRoute`).
registerRoutePreload("/work", preloadTerminalsPage);
registerRoutePreload("/lanes", preloadLanesPage);
registerRoutePreload("/files", preloadFilesTab);
registerRoutePreload("/prs", preloadPrsPage);
registerRoutePreload("/cto", preloadCtoPage);
registerRoutePreload("/automations", preloadAutomationsPage);
registerRoutePreload("/history", preloadHistoryPage);
registerRoutePreload("/settings", preloadSettingsPage);
/** The tabs whose code loads after launch, when the person stops for a moment. */
const OTHER_TAB_ROUTE_PATHS = ["/lanes", "/files", "/prs", "/cto"] as const;
/** Once per window: the quiet-time load of `OTHER_TAB_ROUTE_PATHS`. */
let otherTabRoutesPreload: "waiting" | "scheduled" | "done" = "waiting";
import { isBotsTabRoute, isLegacyChatsRoute } from "../../lib/botsRoute";
import {
  AppStoreProvider,
  createProjectAppStore,
  hasKnownProjectInfo,
  hydrateProjectAppStore,
  projectSurfacePreferences,
  releaseProjectAppStore,
  retainProjectAppStoreState,
  selectActiveProjectRoot,
  selectActiveProjectStateKey,
  rootAppStoreApi,
  useAppStore,
  type AppStoreApi,
} from "../../state/appStore";
import { adeCloudProjectForTabId, adeCloudProjectOf } from "../../state/adeCloudTabs";
import { adeCloudAccountProjectId, adeCloudBinding, isAdeCloudBinding, openAdeCloudTabFor, type AdeCloudBindingProject } from "../../../shared/adeCloud/binding";
import { normalizeGitRemoteIdentity } from "../../../shared/crossMachineHandoff";
import { getDirtyFileTextForWindow } from "../../lib/dirtyWorkspaceBuffers";
import { markFoundHere } from "../../onboarding/foundFeatures";
import { filesProjectCacheKey, releaseFilesProjectCaches } from "../files/v2/filesTreeCache";
import { getAiStatusCached } from "../../lib/aiDiscoveryCache";
import { dispatchWorkSurfaceRevealed } from "../terminals/workSurfaceVisibility";
import { requestWorkTool } from "../terminals/workToolRequests";
import { holdAgentBrowserOpens } from "../../lib/agentBrowserOpens";
import { useWorkToolShowRequestListener } from "../../lib/workToolShowRequests";
import {
  ADE_NAVIGATE_TARGET_EVENT,
  ADE_OPEN_BUILT_IN_BROWSER_EVENT,
  ADE_OPEN_DEEPLINK_EVENT,
  openExternalUrl,
  setLinkOpenModePin,
  setWindowRuntimeBinding,
  type NavigateTargetDetail,
  type OpenBuiltInBrowserDetail,
  type OpenDeeplinkDetail,
} from "../../lib/openExternal";
import { isBrowserTabRoute } from "../browser/browserTab";
import { isMusicTabRoute } from "../music/musicTab";
import { isUpstreamRoute, upstreamChatOfRoute, upstreamChatRouteOf } from "../../../shared/upstreamRoutes";
import { isVerifyRoute, verifyChatRouteOf } from "../../../shared/verify/verifyRoutes";
import { verifyRunOfChat } from "../../state/verifyLanes";
import { openTargetBesideUpstreamChat } from "../upstream/upstreamChatLinks";
import { cloudAccountNow } from "../../state/cloudAccountStore";
import {
  githubRepoSlugsEqual,
  parseGithubRemoteUrl,
  type GithubRepoSlug,
} from "../../../shared/githubRemote";
import {
  deeplinkNamesItsPlace,
  deeplinkToNavigationTarget,
  isValidRepoRelativePath,
  parseDeeplink,
} from "../../../shared/deeplinks";
import { dismissToast, READABLE_TOAST_DURATION_MS, showToast } from "./toast/toastStore";
import { cloudKeptLaneSettingsPath, isCloudLaneKeptWithoutComputer } from "../cloudLane/cloudLaneActions";
import { buildPrsRouteSearch } from "../prs/prsRouteState";
import { CloudViewsShownContext, accountMachineKeyForTargetId, requestCloudSavedChatsRead, useCrossMachineLaneSync } from "../../state/crossMachineLanes";
import { useTabCopyPin, useThisComputerCopyPin } from "../../state/repositoryScope";
import { useTabLaneListFollowsLifecycle } from "../../hooks/useLaneListInvalidation";
import { runFirstLoadWithRetry } from "../../lib/firstLoadRetry";
import { useHomeAppEffects } from "../home/useHomeAppEffects";
import { StartupProgress } from "./StartupProgress";
import { BootSplashReveal, skipBootSplash, useBootSplashHold } from "./BootSplashReveal";
import { accountProjectForRepo, savedChatOnItsRepository } from "../../lib/accountProjectForRepo";
import { connectOnlineUnconnectedMachinesForTarget, findOnOtherMachines, lookupSavedCopyForSession, readOtherMachines, waitForSavedCopyListing, type OtherMachines } from "../../lib/otherMachineNavigation";
import { scoutsByChatId } from "../../state/botsStore";
import { scoutRoute } from "../bots/useMainScout";
import { beginSavedChatRead, currentSavedChatsAccountGeneration, hydrateSavedChatRowInUnion, routedSavedChatMachineKey } from "../../state/cloudSavedChatsSync";
import { accountReadStamp, isAccountReadCurrent, type AccountReadStamp } from "../../state/accountScopedStorage";
import { sameMachineKey } from "../../../shared/machineAddress";
import { machineIdForBinding } from "../../../shared/machineIdentity";
import { savedChatsMachineKey, type CloudSavedChatRow } from "../../../shared/cloudSavedChats";
import { useThisMachineKey } from "../../state/accountProjectListStore";
import { SAVED_CHAT_OPEN_FAILED_MESSAGE } from "../../../shared/savedChatRoute";
import type {
  AppNavigationFailure,
  AppNavigationRequest,
  AppNavigationTarget,
  OpenProjectBinding,
  ProjectFindForRepoResult,
  ProjectInfo,
} from "../../../shared/types";
import { parseApiKeyConnectTarget } from "../../../shared/types/apiCredentials";
import { BRAND } from "../../../shared/brand";

// Use path-based routes on http(s) (Vite in Chrome, Cursor Simple Browser, etc.).
// Use hash routes for non-http(s) surfaces (e.g. packaged Electron `file://`) where
// the history API is not tied to a normal origin.
// Relying only on `__adeBrowserMock` breaks when the flag is not set at module-eval
// time, which can strand Cursor's embedded browser on a single path.
// A build served from a sub-path (the public demo at `/demo/`) also uses hash
// routes, so in-app paths never leave that sub-path.
const usesBrowserRouter =
  typeof window !== "undefined" &&
  (window.location.protocol === "http:" || window.location.protocol === "https:") &&
  import.meta.env.BASE_URL === "/";
const Router = usesBrowserRouter ? BrowserRouter : HashRouter;

function StartupSplashScreen({ launching }: { launching: boolean }) {
  return (
    <div className="flex h-full w-full flex-col items-center justify-center relative overflow-hidden" style={{ background: "var(--color-bg)" }}>
      <div className="relative z-10 flex flex-col items-center animate-fade-in-up">
        {/* The canvas paints the page colour itself, so no glow sits behind it. */}
        <BootSplashReveal tileSize={300} className="mb-2 h-[460px] w-[520px] max-h-[58vh] max-w-[80vw]" />
        <div className="flex flex-col items-center gap-2">
          <div className="text-xl font-bold tracking-tight text-fg">Starting {BRAND.NAME}</div>
          {launching ? <StartupProgress /> : <div className="h-5" />}
        </div>
      </div>
    </div>
  );
}

const RouteLoadingFallback = (
  <div
    className="flex h-full min-h-0 w-full flex-col"
    style={{ background: "var(--color-bg)" }}
    role="status"
    aria-label="Loading tab"
  >
    <div
      className="flex h-14 shrink-0 items-center gap-3 px-5"
      style={{ borderBottom: "1px solid var(--color-border)", background: fgTint(3) }}
    >
      <div className="h-4 w-28 animate-pulse rounded bg-muted/40" />
      <div className="h-4 w-16 animate-pulse rounded bg-muted/30" />
      <div className="ml-auto h-7 w-24 animate-pulse rounded-md bg-muted/30" />
    </div>
    <div className="grid min-h-0 flex-1 grid-cols-[minmax(180px,260px)_minmax(0,1fr)]">
      <div className="min-h-0 space-y-2 border-r border-border p-3">
        {[0, 1, 2, 3, 4].map((index) => (
          <div
            key={`route-fallback-list-${index}`}
            className="h-10 animate-pulse rounded-md"
            style={{ background: fgTint(5) }}
          />
        ))}
      </div>
      <div className="grid min-h-0 grid-cols-2 gap-3 p-4">
        {[0, 1, 2, 3].map((index) => (
          <div
            key={`route-fallback-panel-${index}`}
            className="animate-pulse rounded-lg border border-border"
            style={{ background: fgTint(4) }}
          />
        ))}
      </div>
    </div>
  </div>
);

/**
 * Used by React.lazy Suspense boundaries while route chunks load. The web
 * client has its own start screens, so the logo reveal and startup
 * progress never appear there. Neither does the public demo on the
 * website: it is a mock with nothing to start, and the reveal would hold the
 * splash for seconds after the page's poster has faded.
 */
function StartupFallback({ launching = false }: { launching?: boolean }) {
  return isWebClientMode() || import.meta.env.MODE === "demo" || skipBootSplash()
    ? RouteLoadingFallback
    : <StartupSplashScreen launching={launching} />;
}
const GuardLoadingFallback = <StartupFallback />;

const LazyFallback = RouteLoadingFallback;

/** How long a window that just opened for a link waits for its project. */
const LINK_WINDOW_BINDING_WAIT_MS = 8_000;

/** A request that names its computer (and project), or a file in a project: main sent it to a window for that project. */
function namesOwner(target: AppNavigationTarget): boolean {
  if (target.kind === "files-external") return target.inProject === true;
  return "ownership" in target && Boolean(target.ownership?.accountMachineKey);
}

/**
 * Main sends a link that names its computer to a window it has just bound to
 * that project, and the binding can reach this window a beat after the link.
 * The link waits for it (briefly), so it opens in that project, not in none.
 */
function whenWindowBoundFor(target: AppNavigationTarget): Promise<void> {
  if (!namesOwner(target) || useAppStore.getState().projectBinding) return Promise.resolve();
  return new Promise((resolve) => {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      window.clearTimeout(timer);
      unsubscribe();
      resolve();
    };
    const timer = window.setTimeout(finish, LINK_WINDOW_BINDING_WAIT_MS);
    const unsubscribe = useAppStore.subscribe((state) => {
      if (state.projectBinding) finish();
    });
  });
}

/** Routes a window starts on and redirects away from by itself (to Work). */
const SHELL_START_PATHS: ReadonlySet<string> = new Set(["/", "/startup", "/onboarding"]);

function isWorkRoutePath(pathname: string): boolean {
  return pathname === "/work" || pathname.startsWith("/work/") || isCtoPathname(pathname);
}

function isLanesRoutePath(pathname: string): boolean {
  return pathname === "/lanes" || pathname.startsWith("/lanes/");
}

/** History fills the main area while the previous page holds the sidebar. */
function isOverlayRoutePath(pathname: string): boolean {
  return pathname === "/history" || pathname.startsWith("/history/");
}

const WARM_PROJECT_SURFACE_LIMIT = 8;
const EMPTY_PROJECT_TAB_ROOTS: string[] = [];
const EMPTY_PROJECT_INFO_BY_ROOT: Record<string, ProjectInfo> = {};

/**
 * The binding of a project folder on this computer. `ProjectInfo` has no git
 * origin, so the binding takes the one the recents remember for the folder.
 * Without it, a local GitHub repository reads as "this computer only" and its
 * copies on other computers do not show.
 */
function localProjectBindingForProject(project: ProjectInfo): OpenProjectBinding {
  const binding: OpenProjectBinding = {
    kind: "local",
    key: `local:${project.rootPath}`,
    rootPath: project.rootPath,
    displayName: project.displayName,
  };
  const gitOriginUrl = originUrlForBinding(binding);
  return gitOriginUrl ? { ...binding, gitOriginUrl } : binding;
}


function serializeRouterLocation(location: Pick<Location, "pathname" | "search" | "hash">): string {
  return `${location.pathname || "/work"}${location.search ?? ""}${location.hash ?? ""}`;
}

/** The router's location context with a location built from `route` (no state, key "default", as `<Routes location="…">` builds one). */
function locationContextForRoute(
  base: React.ContextType<typeof RouterLocationContext>,
  route: string,
): React.ContextType<typeof RouterLocationContext> {
  const parsed = parsePath(route);
  const location: Location = {
    pathname: parsed.pathname || "/work",
    search: parsed.search ?? "",
    hash: parsed.hash ?? "",
    state: null,
    key: "default",
  };
  return { ...base, location };
}

type ProjectSurfaceEntry = {
  surfaceKey: string;
  project: ProjectInfo;
  binding: OpenProjectBinding;
};

function browserEventProjectRoot(value: unknown): string | null | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if ("collectionProjectRoot" in record) {
    const root = record.collectionProjectRoot;
    return typeof root === "string" && root.trim().length > 0 ? root : null;
  }
  return browserEventProjectRoot(record.status);
}

function browserEventMatchesProject(event: unknown, projectRoot: string | null): boolean {
  const root = browserEventProjectRoot(event);
  if (root === undefined) return projectRoot == null;
  if (!projectRoot) return root === null;
  return root === projectRoot;
}

function hideBuiltInBrowserView(projectRoot: string | null): void {
  const browser = window.ade?.builtInBrowser;
  if (!browser) return;
  const scope = projectRoot ? { projectRoot } : {};
  void browser.stopInspect(scope).catch(() => {});
  void browser.setBounds({
    ...scope,
    x: 0,
    y: 0,
    width: 0,
    height: 0,
    visible: false,
  }).catch(() => {});
}

function projectNameFromRoot(rootPath: string | null | undefined): string | null {
  if (!rootPath) return null;
  const segments = rootPath.split(/[\\/]/).filter(Boolean);
  return segments[segments.length - 1] ?? rootPath;
}

/** `onCancel`: a first remote open that is taking long gives it up (`cancelRemoteOpen`). */
function ProjectTransitionVeil({ label, onCancel }: { label: string; onCancel?: () => void }) {
  return (
    <div
      data-testid="project-transition-veil"
      className="absolute inset-0 z-30 flex items-center justify-center bg-bg/95 text-fg backdrop-blur-sm"
      aria-live="polite"
      aria-busy="true"
    >
      <div className="flex items-center gap-2 rounded-md border border-border/70 bg-card/95 px-3 py-2 text-[12px] font-medium shadow-2xl">
        <span
          aria-hidden="true"
          className="h-3 w-3 shrink-0 animate-spin rounded-full border border-muted-fg/40 border-t-accent"
        />
        <span className="max-w-[320px] truncate">{label}</span>
        {onCancel ? (
          <button
            type="button"
            className="ade-shell-control ml-1 rounded px-2 py-0.5 text-[12px] font-medium"
            data-variant="ghost"
            onClick={onCancel}
          >
            Cancel
          </button>
        ) : null}
      </div>
    </div>
  );
}

/**
 * The pages that stay mounted (parked) while their project is not in front, so
 * a switch back shows them as they were: same nodes, scroll and selection, and
 * a quiet revalidate instead of an empty list that refills.
 *
 * A page joins only once it is inert while parked: with `active` false (and
 * `ProjectPageShownContext` false) it makes no call, keeps no timer, poll,
 * subscription or global key handler, opens no portal, and every call it makes
 * when shown again carries its own project's pin. That is the bug the old
 * `active &&` gate was added for: a hidden surface calling the front tab's
 * machine. A kept page keys its reads on `pageReadGate.tsx` (a show inside
 * `PARKED_FRESH_MS` reads nothing) and its menus and dialogs on
 * `ProjectPageShownContext`.
 */
const KEPT_PARKED_PAGE_PATHS: ReadonlySet<string> = new Set([
  "/prs",
  "/lanes",
  "/files",
  "/settings",
  "/automations",
  "/history",
]);

function isAutomationsRoutePath(pathname: string): boolean {
  return pathname === "/automations" || pathname.startsWith("/automations/");
}

function isKeptParkedPagePath(pagePath: string | null): boolean {
  if (pagePath == null) return false;
  // Lanes (`/lanes/<id>`) and Automations (`/automations/templates`) share one page.
  return KEPT_PARKED_PAGE_PATHS.has(pagePath)
    || isLanesRoutePath(pagePath)
    || isAutomationsRoutePath(pagePath);
}

/** The front project and the three shown most recently keep their page. */
const KEPT_PAGE_SURFACE_LIMIT = 4;

function ProjectRouteContent({ active, keepPage, route }: { active: boolean; keepPage: boolean; route: string }) {
  const bannerAnchorRef = useAppBannerAnchorRef(active);
  const navigate = useNavigate();
  const projectRoot = useAppStore(selectActiveProjectRoot);
  const setWorkViewState = useAppStore((s) => s.setWorkViewState);
  const workSurfaceRef = React.useRef<HTMLDivElement | null>(null);
  const lanesSurfaceRef = React.useRef<HTMLDivElement | null>(null);
  const pageSurfaceRef = React.useRef<HTMLDivElement | null>(null);
  const pathname = route.split(/[?#]/, 1)[0] || "/work";
  const isWorkRoute = isWorkRoutePath(pathname);
  const isLanesRoute = isLanesRoutePath(pathname);
  const overlayOpen = isOverlayRoutePath(pathname);
  // History holds the previous page's sidebar. A direct link starts with Lanes.
  const [heldRoute, setHeldRoute] = React.useState<string>(() => overlayOpen ? "/lanes" : route);
  const pageRoute = overlayOpen ? heldRoute : route;
  const pagePath = pageRoute ? pageRoute.split(/[?#]/, 1)[0] || "/work" : null;
  // `<Routes location="…">` gives every page under it a location built from
  // that string: no `state`, and the key "default". A navigation's `state` (the
  // file a click wants open, a draft to show) only reaches the page when the
  // real location goes in, so it does whenever it is the route on screen.
  const liveLocation = useLocation();
  const pageLocation = pageRoute && serializeProjectRoute(liveLocation) === pageRoute ? liveLocation : pageRoute;
  const heldWork = overlayOpen && pagePath != null && isWorkRoutePath(pagePath);
  const heldLanes = overlayOpen && pagePath != null && isLanesRoutePath(pagePath);
  const [workRoute, setWorkRoute] = React.useState(() => isWorkRoute ? route : "/work");
  const [workMounted, setWorkMounted] = React.useState(isWorkRoute);
  const [lanesRoute, setLanesRoute] = React.useState(() => isLanesRoute ? route : "/lanes");
  const pageActive = active && !overlayOpen;
  // Parked with another project (or a machine page) in front: the page this
  // project shows stays mounted when it is one of the kept pages.
  const keepParkedPage = !active && keepPage && isKeptParkedPagePath(pagePath);
  const pageMounted = active || keepParkedPage;
  const overlayMounted = (active || keepPage) && overlayOpen;
  // CTO stays mounted (parked) once opened, like Work: leaving it for a chat
  // or switching to another project and coming back shows its thread where it
  // was, with no reload. Background pre-warming (`ctoWarm`) only runs while
  // this project is in front.
  const isCtoRoute = isCtoPathname(pathname);
  const [ctoMounted, setCtoMounted] = React.useState(isCtoRoute);
  React.useEffect(() => {
    if (isCtoRoute) setCtoMounted(true);
  }, [isCtoRoute]);
  // The new-chat page's start switch opens the CTO, so the CTO's page is built
  // behind that page while it is idle: the switch then only shows it. It goes
  // when the project leaves the front, so switching projects never waits for it.
  const [ctoWarm, setCtoWarm] = React.useState(false);
  const ctoRendered = (active && (ctoMounted || ctoWarm || isCtoRoute))
    || (!active && keepPage && (ctoMounted || isCtoRoute));
  const onNewChatPage = useAppStore((s) => {
    const key = selectActiveProjectStateKey(s);
    return key != null && s.workViewByProject[key]?.activeItemId == null;
  }) && active && isWorkRoute && !isCtoRoute;
  React.useEffect(() => {
    if (!onNewChatPage) setCtoWarm(false);
  }, [onNewChatPage]);
  React.useEffect(() => {
    if (!onNewChatPage) return undefined;
    let cancelled = false;
    const timer = window.setTimeout(() => {
      if (!ctoWarm) {
        const mount = () => {
          if (!cancelled) React.startTransition(() => setCtoWarm(true));
        };
        // The hidden Scout mounts before the idle route preloads. Let the
        // optional loader own its import, leaving recovery to an explicit open.
        if (isWebClientMode()) void preloadCtoPage().then(mount, () => undefined);
        else mount();
      } else {
        const root = workSurfaceRef.current?.querySelector("[data-work-draft-surface]") ?? null;
        void warmRouteChunk(() => import("../work/startModeCarry").then((m) => {
          if (root?.isConnected && !isInParkedSurface(root)) m.rehearseStartModeSwitch(root);
        })).catch(() => {
          // The optional rehearsal failed. Web already reported it in warmRouteChunk.
        });
      }
    }, ctoWarm ? 1_000 : 1_500);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [ctoWarm, onNewChatPage]);
  // A control in a held list that opens something on its page (a new chat, the
  // new-lane dialog) brings that page back first, the way a chat row does.
  // Stable, so the parked Work surface below does not render again on a
  // switch between two other tabs.
  const heldPageNavRef = React.useRef({ pagePath, navigate });
  heldPageNavRef.current = { pagePath, navigate };
  const showHeldPage = React.useCallback(() => {
    const { pagePath: path, navigate: go } = heldPageNavRef.current;
    if (path) go(path);
  }, []);
  const shouldRenderWork = workMounted || isWorkRoute || heldWork;
  const shouldRenderLanes = pageMounted && (isLanesRoute || heldLanes);
  const currentWorkRoute = isWorkRoute ? route : workRoute;
  // Keep the Work route match and its session list mounted across the /cto link.
  const visibleWorkRoute = isCtoPathname(currentWorkRoute.split(/[?#]/, 1)[0]) ? "/work" : currentWorkRoute;
  const visibleLanesRoute = isLanesRoute ? route : lanesRoute;
  // `ade ui show` for this project's runtime. Answered here even when this
  // project tab is inactive (`active === false`), so an agent in another tab
  // hears "held" instead of "no_desktop" while the user is on a different tab;
  // the pane showing the chat takes it when it mounts.
  const showRequestPin = useTabCopyPin();
  useWorkToolShowRequestListener(Boolean(projectRoot && showRequestPin), showRequestPin);
  // A lane made while this tab is in front (by the CTO, an agent, the CLI)
  // reaches the sidebar's list on Work, CTO and every other page. The Lanes
  // page reads it deeper itself.
  const refreshLanes = useAppStore((s) => s.refreshLanes);
  useTabLaneListFollowsLifecycle({ active: Boolean(active && projectRoot && !isLanesRoute), pin: showRequestPin, refreshLanes });

  // The account's Fast-mode permission, once per window and again whenever the
  // window regains focus (another machine may have turned it on or off). The
  // value starts locked, so a slow or missing brain never unlocks a paid tier.
  React.useEffect(() => {
    void hydrateFastModeEnabled();
    const onFocus = () => {
      void hydrateFastModeEnabled();
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, []);

  React.useEffect(() => {
    if (!isWorkRoute) return;
    setWorkRoute(route);
    setWorkMounted(true);
  }, [isWorkRoute, route]);

  React.useEffect(() => {
    if (!isLanesRoute) return;
    setLanesRoute(route);
  }, [isLanesRoute, route]);

  React.useEffect(() => {
    if (!overlayOpen) setHeldRoute(isCtoRoute ? "/work" : route);
  }, [isCtoRoute, overlayOpen, route]);

  React.useEffect(() => {
    if (active && isWorkRoute && !isCtoRoute) return;
    hideBuiltInBrowserView(projectRoot);
  }, [active, isCtoRoute, isWorkRoute, projectRoot]);

  React.useEffect(() => {
    if (!active || !projectRoot) return;
    const revealWorkBrowser = (event?: Event) => {
      const detail = (event as CustomEvent<OpenBuiltInBrowserDetail> | undefined)?.detail;
      if (detail?.keepChatVisible && (!isWorkRoute || isCtoRoute)) {
        // A card's link (an agent's sign-in) must not take the person off the
        // chat that waits for them: off Work, the system browser opens it.
        if (event?.defaultPrevented) return;
        event?.preventDefault();
        openExternalUrl(detail.url);
        return;
      }
      // Openness is project-wide, so the shell can set it directly. WHICH tool
      // is open is per lane, and only the Work page knows the lane its tools
      // pane is following — so that half is a request the page drains, whether
      // it is already mounted or arrives after this navigate.
      setWorkViewState(projectRoot, { workSidebarOpen: true });
      requestWorkTool("browser");
      if (!isWorkRoute || isCtoRoute) navigate("/work");
      // The web client's pane only shows what the desktop's browser does.
      if (detail && !isWebClientMode()) detail.workPaneOpening = true;
    };
    const handleBrowserEvent = (event: unknown) => {
      if (
        event
        && typeof event === "object"
        && (event as { type?: unknown }).type === "open-request"
        // An agent's request never takes the person to another page: the Work
        // page answers it, for the chat it shows (`useAgentBrowserOpens`).
        && !(event as { chatSessionId?: unknown }).chatSessionId
        && !(event as { laneId?: unknown }).laneId
        && browserEventMatchesProject(event, projectRoot)
      ) {
        revealWorkBrowser();
      }
    };
    window.addEventListener(ADE_OPEN_BUILT_IN_BROWSER_EVENT, revealWorkBrowser);
    const unsubscribeBrowserEvents = window.ade?.builtInBrowser?.onEvent?.(handleBrowserEvent) ?? null;
    return () => {
      window.removeEventListener(ADE_OPEN_BUILT_IN_BROWSER_EVENT, revealWorkBrowser);
      unsubscribeBrowserEvents?.();
    };
  }, [active, isCtoRoute, isWorkRoute, navigate, projectRoot, setWorkViewState]);

  useParkedSurfaceFocus(workSurfaceRef, !isWorkRoute, shouldRenderWork);
  useParkedSurfaceFocus(lanesSurfaceRef, !isLanesRoute, shouldRenderLanes);
  useParkedSurfaceFocus(pageSurfaceRef, overlayOpen, pagePath);

  // The Work surface stays mounted behind every other tab. While it is parked
  // its element is the same object and the router values above it are held,
  // so a switch between two other tabs renders nothing in it (not the session
  // list, the open chat or its composer).
  const workShown = active && isWorkRoute;
  const workSurface = React.useMemo(() => (shouldRenderWork ? (
    <ProjectSurfaceRouterScope active={workShown}>
      <Routes location={visibleWorkRoute}>
        <Route path="/work/*" element={
          <div
            ref={workSurfaceRef}
            className="h-full min-h-0 w-full"
            data-ade-work-route=""
            {...parkedSurfaceProps(!isWorkRoute)}
          >
            <PageErrorBoundary active={workShown}>
              <React.Suspense fallback={<div className="h-full w-full bg-bg" role="status" aria-label="Loading Work" />}>
                <ProjectSidebarHold held={heldWork} onShowPage={showHeldPage}>
                  <CloudViewsShownContext.Provider value={workShown}>
                    <TerminalsPage
                      active={workShown}
                      scoutOpen={workShown && isCtoRoute}
                      scout={ctoRendered ? (
                        <PageErrorBoundary active={workShown && isCtoRoute}>
                          <React.Suspense fallback={isCtoRoute ? LazyFallback : null}>
                            <ProjectPageScope shown={workShown && isCtoRoute}>
                              <CtoPage active={workShown && isCtoRoute} warm={active && ctoWarm && onNewChatPage} />
                            </ProjectPageScope>
                          </React.Suspense>
                        </PageErrorBoundary>
                      ) : null}
                    />
                  </CloudViewsShownContext.Provider>
                </ProjectSidebarHold>
              </React.Suspense>
            </PageErrorBoundary>
          </div>
        } />
      </Routes>
    </ProjectSurfaceRouterScope>
  ) : null), [active, ctoRendered, ctoWarm, heldWork, isCtoRoute, isWorkRoute, onNewChatPage, shouldRenderWork, showHeldPage, visibleWorkRoute, workShown]);

  const lanesShown = active && isLanesRoute;
  const lanesSurface = React.useMemo(() => (shouldRenderLanes ? (
    <ProjectSurfaceRouterScope active={lanesShown}>
      <Routes location={visibleLanesRoute}>
        <Route path="/lanes/*" element={
          <div
            ref={lanesSurfaceRef}
            className="ade-project-page h-full min-h-0 w-full"
            {...parkedSurfaceProps(!isLanesRoute)}
          >
            <PageErrorBoundary active={lanesShown}>
              <React.Suspense fallback={LazyFallback}>
                <ProjectSidebarHold held={heldLanes} onShowPage={showHeldPage}>
                  <CloudViewsShownContext.Provider value={lanesShown}>
                    <ProjectPageScope shown={lanesShown}>
                      <LanesPage active={lanesShown} />
                    </ProjectPageScope>
                  </CloudViewsShownContext.Provider>
                </ProjectSidebarHold>
              </React.Suspense>
            </PageErrorBoundary>
          </div>
        } />
      </Routes>
    </ProjectSurfaceRouterScope>
  ) : null), [heldLanes, isLanesRoute, lanesShown, shouldRenderLanes, showHeldPage, visibleLanesRoute]);

  return (
    <ProjectSidebarSlotProvider>
      <div className="relative flex h-full min-h-0 w-full">
        <ProjectSidebar active={active} route={route} heldRoute={overlayOpen ? heldRoute : null} />
        {/* App banners draw in the slot at the top of this column (see
            `appBannerAnchor.ts`), so they start to the right of the sidebar. */}
        <div className="ade-project-main relative flex h-full min-h-0 min-w-0 flex-1 flex-col">
          <div ref={bannerAnchorRef} className="relative shrink-0" data-testid="app-banner-slot" />
          <div className="relative min-h-0 w-full flex-1">
            {workSurface}
            {lanesSurface}
            {pageMounted && pageRoute && pagePath && !isWorkRoutePath(pagePath) && !isLanesRoutePath(pagePath) ? (
              <div
                ref={pageSurfaceRef}
                className="ade-project-page h-full min-h-0 w-full"
                {...parkedSurfaceProps(overlayOpen)}
              >
                <ProjectSidebarHold held={overlayOpen}>
                  <ProjectPageScope shown={pageActive}>
                  <Routes location={pageLocation ?? undefined}>
                    <Route path="/" element={<Navigate to="/work" replace />} />
                    <Route path="/onboarding" element={<Navigate to="/work" replace />} />
                    <Route path="/files" element={
                      <PageErrorBoundary active={pageActive}>
                        <React.Suspense fallback={LazyFallback}><FilesTab active={pageActive} /></React.Suspense>
                      </PageErrorBoundary>
                    } />
                    <Route path="/prs" element={
                      <PageErrorBoundary active={pageActive}>
                        <React.Suspense fallback={LazyFallback}><PRsPage active={pageActive} /></React.Suspense>
                      </PageErrorBoundary>
                    } />
                    <Route path="/automations/*" element={
                      <PageErrorBoundary active={pageActive}>
                        <React.Suspense fallback={LazyFallback}><AutomationsPage active={pageActive} /></React.Suspense>
                      </PageErrorBoundary>
                    } />
                    <Route path="/settings" element={
                      <PageErrorBoundary active={pageActive}>
                        <React.Suspense fallback={LazyFallback}><SettingsPage active={pageActive} /></React.Suspense>
                      </PageErrorBoundary>
                    } />
                    <Route path="*" element={<Navigate to="/work" replace />} />
                  </Routes>
                  </ProjectPageScope>
                </ProjectSidebarHold>
              </div>
            ) : null}
            {overlayMounted ? (
              <div className="ade-project-page h-full min-h-0 w-full">
                <ProjectPageScope shown={active && overlayOpen}>
                  <Routes location={route}>
                    <Route path="/history" element={
                      <PageErrorBoundary active={active && overlayOpen}>
                        <React.Suspense fallback={LazyFallback}><HistoryPage active={active && overlayOpen} /></React.Suspense>
                      </PageErrorBoundary>
                    } />
                    <Route path="*" element={<Navigate to="/work" replace />} />
                  </Routes>
                </ProjectPageScope>
              </div>
            ) : null}
          </div>
        </div>
      </div>
    </ProjectSidebarSlotProvider>
  );
}

/**
 * Holds the router's location and route match still for a parked project
 * surface. Every mounted project sits under the one router, and most of a Work
 * surface reads them (`useLocation`, `useNavigate`, each nested `<Routes>`),
 * so without this one switch between two projects renders the Work surface
 * of every mounted project several times. A parked surface keeps what it last
 * had while it was on screen (until then, what it mounted with), which is also its own
 * location and not the visible project's. It gets the live values again in
 * the render that shows it.
 */
type HeldRouterValues = {
  location: React.ContextType<typeof RouterLocationContext>;
  route: React.ContextType<typeof RouterRouteContext>;
  /** The values were the live ones in the last render. */
  live: boolean;
  /** The live location this scope read in its last render, shown or not. */
  seenLiveLocation: React.ContextType<typeof RouterLocationContext>;
};

/** Same path, query and hash, and neither carries navigation `state`. */
function sameRouterPlace(a: Location, b: Location): boolean {
  return a.pathname === b.pathname && a.search === b.search && a.hash === b.hash && a.state == null && b.state == null;
}

/**
 * The same route match for everything below a surface reads of it (params,
 * matched paths and route ids: `useParams`, `useResolvedPath`, nested `<Routes>`).
 * `outlet` is left out: nothing below a project surface renders an outlet.
 */
function sameRouteMatch(
  a: React.ContextType<typeof RouterRouteContext>,
  b: React.ContextType<typeof RouterRouteContext>,
): boolean {
  if (a === b) return true;
  if (a.isDataRoute !== b.isDataRoute || a.matches.length !== b.matches.length) return false;
  return a.matches.every((match, index) => {
    const other = b.matches[index];
    // `<Routes>` builds its route objects from its children on every render;
    // their ids (the position in that tree) are what stays the same.
    return match.route.id === other.route.id
      && match.pathname === other.pathname
      && match.pathnameBase === other.pathnameBase
      && shallow(match.params, other.params);
  });
}

function ProjectSurfaceRouterScope({ active, route, children }: {
  active: boolean;
  /**
   * The surface's own route. When given, `active` says the live location is
   * this surface's; otherwise (another project's URL, as in the render that
   * switches projects, or before this surface was ever shown) the surface
   * reads a location built from its own route, never the live one.
   */
  route?: string;
  children: React.ReactNode;
}) {
  const liveLocation = React.useContext(RouterLocationContext);
  const liveRoute = React.useContext(RouterRouteContext);
  const held = React.useRef<HeldRouterValues | null>(null);
  const prev = held.current;
  if (active) {
    // Keep the location it holds when the router has not moved since the last
    // render and the place is the same: while shown (no navigation), and in
    // the render that confirms the live URL as this surface's own after a
    // switch. A new object there re-rendered every row of the surface a second
    // time. Any navigation (a new live value, even to the same URL) and any
    // navigation `state` still reach the page.
    const keepLocation = prev != null
      && liveLocation === prev.seenLiveLocation
      && (prev.live || sameRouterPlace(prev.location.location, liveLocation.location));
    held.current = {
      location: keepLocation ? prev.location : liveLocation,
      route: prev != null && sameRouteMatch(prev.route, liveRoute) ? prev.route : liveRoute,
      live: true,
      seenLiveLocation: liveLocation,
    };
  } else if (route != null && (!prev || serializeRouterLocation(prev.location.location) !== route)) {
    held.current = { location: locationContextForRoute(liveLocation, route), route: prev?.route ?? liveRoute, live: false, seenLiveLocation: liveLocation };
  } else if (!prev) {
    held.current = { location: liveLocation, route: liveRoute, live: false, seenLiveLocation: liveLocation };
  } else {
    held.current = { ...prev, live: false, seenLiveLocation: liveLocation };
  }
  const shown = held.current;
  return (
    <RouterLocationContext.Provider value={shown.location}>
      <RouterRouteContext.Provider value={shown.route}>
        {children}
      </RouterRouteContext.Provider>
    </RouterLocationContext.Provider>
  );
}

const ProjectSurface = React.memo(function ProjectSurface({
  active,
  keepPage,
  project,
  projectBinding,
  route,
  routeIsLive,
  store,
}: {
  active: boolean;
  keepPage: boolean;
  project: ProjectInfo;
  projectBinding: OpenProjectBinding;
  route: string;
  /** `route` is the window's live URL, and that URL is this project's. */
  routeIsLive: boolean;
  store: AppStoreApi;
}) {
  const surfaceRef = React.useRef<HTMLDivElement | null>(null);
  const remoteTargetId = projectBinding.kind === "remote" ? projectBinding.targetId : null;

  React.useEffect(() => {
    hydrateProjectAppStore(store, {
      project,
      projectBinding,
      projectHydrated: true,
      showWelcome: false,
    });
  }, [project, projectBinding, store]);

  React.useEffect(() => {
    const pathname = route.split(/[?#]/, 1)[0] || "/work";
    if (!active || !isWorkRoutePath(pathname) || isCtoPathname(pathname)) return;
    const raf = window.requestAnimationFrame(() => {
      dispatchWorkSurfaceRevealed();
    });
    const settleTimer = window.setTimeout(() => {
      dispatchWorkSurfaceRevealed();
    }, 120);
    return () => {
      window.cancelAnimationFrame(raf);
      window.clearTimeout(settleTimer);
    };
  }, [active, route]);

  // A surface whose lanes were never read reads them on every show, retrying
  // a first read that fails.
  React.useEffect(() => {
    if (!active || store.getState().lanes.length > 0) return undefined;
    return runFirstLoadWithRetry({
      surface: "lanes",
      targetId: remoteTargetId,
      load: () => store.getState().refreshLanes({ includeStatus: false }),
    });
  }, [active, remoteTargetId, store]);

  // The surface's own reads on a show follow the kept-page rules
  // (`usePageReadGateOwner`): its first show reads; a show back inside the
  // fresh window reads nothing; a later one revalidates behind the view. A
  // re-run while it stays in front (a new store, the tab's machine named
  // again) is no show, so the effect keys on the gate's epoch alone.
  const readGate = usePageReadGateOwner(active);
  const showReadsRef = React.useRef({ store, remote: projectBinding.kind === "remote" });
  showReadsRef.current = { store, remote: projectBinding.kind === "remote" };
  React.useEffect(() => {
    if (!readGate.shownRef.current) return;
    const { store: surfaceStore, remote } = showReadsRef.current;
    const state = surfaceStore.getState();
    if (state.lanes.length > 0 && remote) {
      void state.refreshLanes({ includeStatus: false }).catch(() => {});
    }
    // A surface seeded from the lane cache shows whatever status that cache
    // held, from any age. Measure it on this machine before anyone reads it.
    state.requestLaneStatusRead();
    // Cheap (a local read); keeps a surface created before a save in step.
    void state.refreshKeybindings().catch(() => {});
    void state.refreshProviderMode().catch(() => {});
  }, [readGate.epoch, readGate.shownRef]);

  useParkedSurfaceFocus(surfaceRef, !active);

  return (
    <AppStoreProvider store={store}>
      <div
        ref={surfaceRef}
        className="h-full min-h-0 w-full"
        {...parkedSurfaceProps(!active)}
        data-project-binding-key={projectBinding.key}
        data-project-root={project.rootPath}
      >
        <ProjectSurfaceRouterScope active={active && routeIsLive} route={route}>
          <ProjectRouteContent active={active} keepPage={keepPage} route={route} />
        </ProjectSurfaceRouterScope>
      </div>
      {/* `ade apple render` for this project's lanes when no Apple pane is
          open: idle until a request comes, then an off-screen 3D view. Desktop only. */}
      {!isWebClientMode() ? (
        <React.Suspense fallback={null}>
          <AppleRenderHost binding={projectBinding} />
        </React.Suspense>
      ) : null}
    </AppStoreProvider>
  );
});

/**
 * Keeps link routing on this computer's copy of the open project, which holds
 * the "Open links in" setting. A leaf, so a change to the copies list does not
 * render the project host again.
 */
function LinkOpenModeFollowsCopy(): null {
  // A tab on this computer is that copy; only one elsewhere looks for it.
  const tabIsElsewhere = useAppStore((s) => s.projectBinding?.kind === "remote");
  const pin = useThisComputerCopyPin(tabIsElsewhere);
  const pinKey = pin?.key ?? null;
  const pinRef = React.useRef(pin);
  pinRef.current = pin;
  React.useEffect(() => {
    setLinkOpenModePin(pinRef.current);
  }, [pinKey]);
  return null;
}

function ProjectHostRecoveryOverlay() {
  const { phase, snapshot } = React.useSyncExternalStore(subscribeProjectHostRecovery, getProjectHostRecoveryState);
  const onAdeCloud = useAppStore((state) => isAdeCloudBinding(state.projectBinding));
  // Only a real takeover needs foreground chunk recovery. Otherwise this
  // import would bypass the silent boundary around the banner in the same file.
  if (phase === "ready" || phase === "retrying" || !snapshot || onAdeCloud) return null;
  return <React.Suspense fallback={null}><ProjectHostRecoveryScreen /></React.Suspense>;
}

function ProjectTabHost() {
  const location = useLocation();
  const navigate = useNavigate();
  const webMode = isWebClientMode();
  const activeProject = useAppStore((s) => s.project);
  const activeProjectBinding = useAppStore((s) => s.projectBinding);
  // A `localhost` link means the bound machine's port; link routing reads this.
  React.useEffect(() => {
    setWindowRuntimeBinding(activeProjectBinding ?? null);
  }, [activeProjectBinding]);
  const projectHydrated = useAppStore((s) => s.projectHydrated);
  // The splash stays while its logo reveal is still playing, never longer.
  const bootSplashHeld = useBootSplashHold(!projectHydrated && !activeProject);
  const showWelcome = useAppStore((s) => s.showWelcome);
  const standaloneSettingsOpen = useAppStore((s) => s.standaloneSettingsOpen);
  const setStandaloneSettingsOpen = useAppStore((s) => s.setStandaloneSettingsOpen);
  const projectTransition = useAppStore((s) => s.projectTransition);
  const projectTransitionError = useAppStore((s) => s.projectTransitionError);
  const remoteOpenStillConnecting = useRemoteOpenStillConnecting();
  const cancelRemoteOpen = useAppStore((s) => s.cancelRemoteOpen);
  // The project's .ade folder or database disappeared (or was swapped) while
  // it was open: show the recovery screen instead of letting every panel fail.
  // Asked once when the window loads (the project that could not reopen at
  // launch) and whenever its project changes, so a reload or a second window
  // learns what the main process already knows. A window that later goes
  // back to the welcome screen does not bring the launch problem back.
  const activeProjectRoot = useAppStore((s) => s.project?.rootPath ?? null);
  React.useEffect(() => {
    void window.ade?.recovery?.projectDataStatus?.().then((problem) => {
      if (!problem || useAppStore.getState().project) return;
      useAppStore.getState().reportProjectDataProblem(problem.projectRoot, problem.status);
    }).catch(() => undefined);
  }, []);
  React.useEffect(() => {
    if (!activeProjectRoot) return;
    void window.ade?.recovery?.projectDataStatus?.(activeProjectRoot).then((problem) => {
      // Dropped if the window moved to another project while this was asked.
      if (!problem || useAppStore.getState().project?.rootPath !== activeProjectRoot) return;
      useAppStore.getState().reportProjectDataProblem(problem.projectRoot, problem.status);
    }).catch(() => undefined);
  }, [activeProjectRoot]);
  React.useEffect(() => window.ade?.recovery?.onProjectDataMissing?.(({ projectRoot, status }) => {
    if (useAppStore.getState().project?.rootPath !== projectRoot) return;
    useAppStore.getState().reportProjectDataProblem(projectRoot, status);
  }), []);
  const openRemoteProjectTabs = useAppStore((s) => s.openRemoteProjectTabs);
  const openProjectTabRoots = useAppStore((s) => s.openProjectTabRoots ?? EMPTY_PROJECT_TAB_ROOTS);
  const projectInfoByRoot = useAppStore((s) => s.projectInfoByRoot ?? EMPTY_PROJECT_INFO_BY_ROOT);
  const rootPrefs = useAppStore(useShallow(projectSurfacePreferences));
  const storesRef = React.useRef(new Map<string, AppStoreApi>());
  const bindingsRef = React.useRef(new Map<string, OpenProjectBinding>());
  const filesCacheKeysRef = React.useRef(new Map<string, string>());
  const lruRef = React.useRef<string[]>([]);
  const isPersonalChatsRoute = isBotsTabRoute(location.pathname);
  // The Browser top tab is machine-level like Chats: no project surface under it.
  const isBrowserRoute = !webMode && isBrowserTabRoute(location.pathname);
  // Music is machine-level too: Apple Music has nothing to do with a project.
  const isMusicRoute = !webMode && isMusicTabRoute(location.pathname);
  // Lanes other accounts share with me: an account page, not a project's.
  const isSharedLanesRoute = location.pathname === "/shared";
  // DAEX Upstream: other people's open source projects, not the open one.
  const isUpstream = isUpstreamRoute(location.pathname);
  // DAEX Verify: every repository of the account it reviews, not the open project.
  const isVerify = isVerifyRoute(location.pathname);
  const isMachineRoute = isPersonalChatsRoute || isBrowserRoute || isMusicRoute || isUpstream || isVerify || isSharedLanesRoute;
  const isAccountRoute = location.pathname === "/account" || location.pathname.startsWith("/account/");
  // Settings with no project open: the welcome screen's own Settings entry
  // sends you here, and the machine-scoped sections of the page are the only
  // ones that can render, so `SettingsPage` runs in its standalone mode.
  const isSettingsRoute = location.pathname === "/settings";
  // The Hub is retired: the hosted client's landing surface is the shared
  // project welcome page. Old links and restored tabs still arrive here.
  const isLegacyHubRoute = location.pathname === "/hub";
  const isExternalFilesRoute = location.pathname === "/files" && new URLSearchParams(location.search).has("externalPath");
  // The origin memory fills from the recents after a tab opens, so a local
  // binding is built again when its folder's origin changes (same key, origin
  // added). Other changes to the memory do not render the app again.
  const activeRootPath = activeProject?.rootPath ?? null;
  const readActiveLocalOrigin = React.useCallback(() => rememberedLocalOrigin(activeRootPath), [activeRootPath]);
  const activeLocalOrigin = React.useSyncExternalStore(
    subscribeProjectOriginMemory,
    readActiveLocalOrigin,
    readActiveLocalOrigin,
  );
  const localBindingsRef = React.useRef(new Map<string, OpenProjectBinding>());
  // Same fields, same object: a new binding object for a project that did not
  // change re-renders everything in it that reads the binding.
  const stableLocalBinding = React.useCallback((project: ProjectInfo): OpenProjectBinding => {
    const built = localProjectBindingForProject(project);
    const known = localBindingsRef.current.get(built.key);
    const binding = known && shallow(known, built) ? known : built;
    localBindingsRef.current.set(binding.key, binding);
    return binding;
  }, []);
  // A tab on another machine: the store keeps one binding object per unchanged
  // binding (`reuseTabBinding`), so its project info is built once per binding
  // object. A new one on every switch re-rendered that tab's whole surface.
  const remoteProjectByBindingRef = React.useRef(new WeakMap<OpenProjectBinding, ProjectInfo>());
  const stableRemoteEntry = React.useCallback((binding: OpenProjectBinding): { project: ProjectInfo; binding: OpenProjectBinding } => {
    let project = remoteProjectByBindingRef.current.get(binding);
    if (!project) {
      project = { rootPath: binding.rootPath, displayName: binding.displayName, baseRef: "main" };
      remoteProjectByBindingRef.current.set(binding, project);
    }
    return { project, binding };
  }, []);
  const activeBinding = React.useMemo(
    () => {
      if (showWelcome || !activeProject?.rootPath) return null;
      if (activeProjectBinding?.kind === "remote" && activeProjectBinding.rootPath === activeProject.rootPath) {
        return activeProjectBinding;
      }
      return stableLocalBinding(activeProject);
    },
    // activeLocalOrigin: the folder's origin changed, so build the binding again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [activeProject, activeProjectBinding, activeLocalOrigin, showWelcome, stableLocalBinding],
  );
  const activeSurfaceKey = activeBinding?.key ?? null;

  React.useEffect(() => {
    for (const store of storesRef.current.values()) {
      hydrateProjectAppStore(store, rootPrefs);
    }
  }, [rootPrefs]);

  React.useEffect(() => {
    if (!activeSurfaceKey) return;
    lruRef.current = [
      activeSurfaceKey,
      ...lruRef.current.filter((key) => key !== activeSurfaceKey),
    ];
  }, [activeSurfaceKey]);

  React.useEffect(() => {
    if (!activeSurfaceKey) return;
    // Local chunks are available on disk. Warm a desktop tab on hover or
    // focus instead of keeping all four routes resident in every chat window.
    // The hosted client still warms them over the network after a quiet spell.
    const preloadWork = () => {
      void preloadTerminalsPage().catch(() => undefined);
    };
    const idleWindow = window as Window & {
      requestIdleCallback?: (callback: () => void, options?: { timeout?: number }) => number;
      cancelIdleCallback?: (handle: number) => void;
    };
    let cancelled = false;
    let cancelScheduled: (() => void) | null = null;
    let cancelQuietPreload: (() => void) | null = null;
    const schedule = () => {
      if (cancelled) return;
      if (isWebClientMode() && otherTabRoutesPreload === "waiting") {
        otherTabRoutesPreload = "scheduled";
        cancelQuietPreload = scheduleQuietRoutePreload(() => {
          otherTabRoutesPreload = "done";
          for (const path of OTHER_TAB_ROUTE_PATHS) preloadRoute(path);
        });
      }
      if (typeof idleWindow.requestIdleCallback === "function") {
        const handle = idleWindow.requestIdleCallback(preloadWork, { timeout: 900 });
        cancelScheduled = () => idleWindow.cancelIdleCallback?.(handle);
        return;
      }
      const handle = window.setTimeout(preloadWork, 150);
      cancelScheduled = () => window.clearTimeout(handle);
    };
    // ADE Web downloads this code over the network: on a page that opens on a
    // chat, it waits until the chat has painted (bootPriority.ts).
    if (isWebClientMode()) void whenBootPriorityOpen().then(schedule);
    else schedule();
    return () => {
      cancelled = true;
      cancelScheduled?.();
      if (cancelQuietPreload && otherTabRoutesPreload === "scheduled") {
        // Not run yet: the next surface schedules it again.
        cancelQuietPreload();
        otherTabRoutesPreload = "waiting";
      }
    };
  }, [activeSurfaceKey]);

  React.useEffect(() => {
    if (!isLegacyHubRoute) return;
    navigate("/work", { replace: true });
  }, [isLegacyHubRoute, navigate]);

  // The origins of the open local tabs, as one string: a change to another
  // folder's origin in the memory does not render the app again.
  const readOpenLocalOrigins = React.useCallback(
    () => openProjectTabRoots.map((root) => rememberedLocalOrigin(root) ?? "").join("\n"),
    [openProjectTabRoots],
  );
  const openLocalOrigins = React.useSyncExternalStore(
    subscribeProjectOriginMemory,
    readOpenLocalOrigins,
    readOpenLocalOrigins,
  );
  const projectEntries = React.useMemo<ProjectSurfaceEntry[]>(() => {
    const entries: ProjectSurfaceEntry[] = [];
    const activeRemoteRoot =
      activeProjectBinding?.kind === "remote" ? activeProjectBinding.rootPath : null;
    const rootsFromTabs = openProjectTabRoots.length > 0
      ? openProjectTabRoots
      : activeProject?.rootPath && !activeRemoteRoot
        ? [activeProject.rootPath]
        : [];
    for (const root of rootsFromTabs) {
      const project = projectInfoByRoot[root] ?? (
        activeProject?.rootPath === root && !activeRemoteRoot ? activeProject : null
      );
      if (!project) continue;
      const binding = stableLocalBinding(project);
      entries.push({ surfaceKey: binding.key, project, binding });
    }
    for (const tab of openRemoteProjectTabs) {
      const { project, binding } = stableRemoteEntry(tab);
      entries.push({ surfaceKey: binding.key, project, binding });
    }
    if (activeProject && activeBinding && !entries.some((entry) => entry.surfaceKey === activeBinding.key)) {
      entries.unshift({
        surfaceKey: activeBinding.key,
        project: activeProject,
        binding: activeBinding,
      });
    }
    return entries;
    // openLocalOrigins: a folder's origin changed, so build the local bindings again.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [
    activeBinding,
    activeProject,
    activeProjectBinding,
    openLocalOrigins,
    openProjectTabRoots,
    openRemoteProjectTabs,
    projectInfoByRoot,
    stableLocalBinding,
    stableRemoteEntry,
  ]);

  // Which project owns the window's URL, and the route each surface shows.
  const openSurfaceKeys = React.useMemo(() => projectEntries.map((entry) => entry.surfaceKey), [projectEntries]);
  const { routeFor } = useProjectRouteOwnership({
    location,
    navigate,
    activeSurfaceKey,
    openSurfaceKeys,
    // Machine-level routes (personal chats, browser, account) are no project's
    // route; restoring one over them would clobber them on load.
    restorePaused: isMachineRoute || isAccountRoute || isLegacyHubRoute,
  });

  const mountedProjects = React.useMemo(() => {
    const lru = lruRef.current;
    const openSet = new Set(projectEntries.map((entry) => entry.surfaceKey));
    const ordered = [...projectEntries].sort((left, right) => {
      const leftIndex = lru.indexOf(left.surfaceKey);
      const rightIndex = lru.indexOf(right.surfaceKey);
      return (leftIndex < 0 ? Number.MAX_SAFE_INTEGER : leftIndex)
        - (rightIndex < 0 ? Number.MAX_SAFE_INTEGER : rightIndex);
    });
    const warm = ordered.slice(0, WARM_PROJECT_SURFACE_LIMIT);
    if (activeSurfaceKey && openSet.has(activeSurfaceKey) && !warm.some((entry) => entry.surfaceKey === activeSurfaceKey)) {
      warm.pop();
      const activeEntry = projectEntries.find((entry) => entry.surfaceKey === activeSurfaceKey);
      if (activeEntry) warm.unshift(activeEntry);
    }
    // Recency picks WHICH surfaces stay warm; it must not set their DOM
    // order. Rendered in recency order, every switch moved the surfaces'
    // nodes, and a moved node is detached and re-attached: its whole tree
    // was restyled and laid out again, and every scroll container in it came
    // back at the top. Tab order is stable across switches.
    const tabOrder = new Map(projectEntries.map((entry, index) => [entry.surfaceKey, index]));
    return warm.sort((left, right) => (tabOrder.get(left.surfaceKey) ?? 0) - (tabOrder.get(right.surfaceKey) ?? 0));
  }, [activeSurfaceKey, projectEntries]);

  // Of the warm surfaces, the ones that also keep their current page mounted
  // while parked: the front project and the ones shown most recently. A surface
  // that drops out of this set keeps its Work surface and loses only the page.
  // `lruRef` names the previous front project first during the render that
  // switches, so the project being left is still in the set.
  const keptPageSurfaceKeys = React.useMemo(() => {
    const mounted = new Set(mountedProjects.map((entry) => entry.surfaceKey));
    const kept = new Set<string>();
    for (const key of [activeSurfaceKey, ...lruRef.current]) {
      if (kept.size >= KEPT_PAGE_SURFACE_LIMIT) break;
      if (key && mounted.has(key)) kept.add(key);
    }
    return kept;
  }, [activeSurfaceKey, mountedProjects]);

  // Inside a project, the account lives in Settings. `/account` (sign-in
  // banners, the Connections panel, old links) lands there. With no project
  // open there is no Settings to land in, so the standalone page stays.
  const projectSurfaceOnScreen = Boolean(activeProject) && !showWelcome && mountedProjects.length > 0;
  const accountOpensInSettings = location.pathname === "/account" && projectSurfaceOnScreen;
  React.useEffect(() => {
    if (accountOpensInSettings) {
      navigate(ACCOUNT_SETTINGS_ROUTE, { replace: true, state: location.state });
    }
  }, [accountOpensInSettings, location.state, navigate]);

  for (const entry of mountedProjects) {
    if (!storesRef.current.has(entry.surfaceKey)) {
      storesRef.current.set(entry.surfaceKey, createProjectAppStore(
        entry.project,
        entry.binding,
      ));
    }
    bindingsRef.current.set(entry.surfaceKey, entry.binding);
    filesCacheKeysRef.current.set(
      entry.surfaceKey,
      filesProjectCacheKey(entry.binding, entry.project.rootPath),
    );
  }

  React.useEffect(() => {
    const mountedKeys = new Set(mountedProjects.map((entry) => entry.surfaceKey));
    const openKeys = new Set(projectEntries.map((entry) => entry.surfaceKey));
    for (const key of storesRef.current.keys()) {
      if (!mountedKeys.has(key)) {
        const store = storesRef.current.get(key);
        const binding = bindingsRef.current.get(key);
        // Preserve warm state only when the project remains open and fell out
        // of the bounded LRU. Explicit close/disconnect has already evicted it.
        if (store && binding && openKeys.has(key)) {
          retainProjectAppStoreState(store, binding);
        }
        if (store && binding) releaseProjectAppStore(store, binding);
        storesRef.current.delete(key);
        bindingsRef.current.delete(key);
        // Release the evicted surface's Files roster/tree caches with it —
        // module-level caches must not outlive the warm project surface.
        const filesCacheKey = filesCacheKeysRef.current.get(key);
        filesCacheKeysRef.current.delete(key);
        if (filesCacheKey) releaseFilesProjectCaches(filesCacheKey);
      }
    }
  }, [mountedProjects, projectEntries]);

  // Work / Welcome surfaces signal ready as soon as their interactive prompt or
  // welcome page mounts; recovery and non-Work initial routes reveal immediately
  // once hydrated.
  const hasProjectRecoveryError = Boolean(
    !projectTransition && projectTransitionError?.code && projectTransitionError.rootPath,
  );
  const waitingForInitialProjectHydration = (!projectHydrated && !activeProject) || bootSplashHeld;
  React.useEffect(() => {
    if (webMode) return;
    if (hasProjectRecoveryError) {
      notifyDesktopWindowReady();
      return;
    }
    if (waitingForInitialProjectHydration) return;
    if (!isWorkRoutePath(location.pathname) && location.pathname !== "/") {
      notifyDesktopWindowReady();
    }
  }, [hasProjectRecoveryError, location.pathname, waitingForInitialProjectHydration, webMode]);

  // A project open/switch that failed with a typed code takes over the whole
  // surface with the recovery flow. Un-coded string errors still fall through
  // to the dismissible banner in AppShell. Unmounts once the error is cleared
  // or a new transition begins.
  if (hasProjectRecoveryError) {
    return (
      <div className="relative h-full min-h-0 w-full">
        <React.Suspense fallback={GuardLoadingFallback}>
          <ProjectRecoveryScreen />
        </React.Suspense>
      </div>
    );
  }

  if (isExternalFilesRoute && (!activeProject || showWelcome || mountedProjects.length === 0)) {
    return (
      <PageErrorBoundary>
        <React.Suspense fallback={LazyFallback}>
          {React.createElement(FilesTab as React.ComponentType<{ active?: boolean }>, { active: true })}
        </React.Suspense>
      </PageErrorBoundary>
    );
  }

  if ((!projectHydrated && !activeProject) || bootSplashHeld) {
    return <StartupFallback launching={!projectHydrated && !activeProject} />;
  }

  const standaloneSettingsRoute = isSettingsRoute && !activeProject?.rootPath && standaloneSettingsOpen;
  if (!isMachineRoute && !isAccountRoute && !standaloneSettingsRoute && (!activeProject || showWelcome || mountedProjects.length === 0)) {
    // A host conflict during first hydration lands here, not on a project
    // surface, so the starting banner and the recovery takeover have to ride
    // along with the welcome page — this is the one state where the machine
    // has no project mounted to hang them off. The account and personal-chats
    // routes are already excluded above: they need no project host.
    return (
      <div className="relative h-full min-h-0 w-full">
        {webMode ? (
          <SilentErrorBoundary name="project_host_starting_banner">
            <React.Suspense fallback={null}><ProjectHostStartingBanner /></React.Suspense>
          </SilentErrorBoundary>
        ) : null}
        <PageErrorBoundary>
          <React.Suspense fallback={GuardLoadingFallback}>
            <ProjectWelcomePage />
          </React.Suspense>
        </PageErrorBoundary>
        {webMode ? <ProjectHostRecoveryOverlay /> : null}
      </div>
    );
  }

  const transitionTargetName = projectTransition?.rootPath
    ? projectInfoByRoot[projectTransition.rootPath]?.displayName
      ?? projectNameFromRoot(projectTransition.rootPath)
    : null;
  let transitionLabel: string | null = null;
  switch (projectTransition?.kind) {
    case "switching":
      transitionLabel = remoteOpenStillConnecting
        ?? `Switching${transitionTargetName ? ` to ${transitionTargetName}` : " projects"}...`;
      break;
    case "opening":
      transitionLabel = "Opening project...";
      break;
    case "closing":
      transitionLabel = "Closing project...";
      break;
  }

  return (
    <div className="relative h-full min-h-0 w-full">
      {webMode ? (
        <SilentErrorBoundary name="project_host_starting_banner">
          <React.Suspense fallback={null}><ProjectHostStartingBanner /></React.Suspense>
        </SilentErrorBoundary>
      ) : null}
      {mountedProjects.map((entry) => {
        const { binding: projectBinding, project, surfaceKey } = entry;
        if (webMode && surfaceKey !== activeSurfaceKey) {
          return null;
        }
        const store = storesRef.current.get(surfaceKey);
        if (!store) return null;
        // Never another project's URL (`useProjectRouteOwnership`).
        const { route, routeIsLive } = routeFor(surfaceKey);
        return (
          <ProjectSurface
            key={surfaceKey}
            active={!isMachineRoute && !isAccountRoute && surfaceKey === activeSurfaceKey}
            keepPage={keptPageSurfaceKeys.has(surfaceKey)}
            project={project}
            projectBinding={projectBinding}
            route={route}
            routeIsLive={routeIsLive}
            store={store}
          />
        );
      })}
      {isPersonalChatsRoute ? (
        isLegacyChatsRoute(location.pathname) ? (
          // The Chats tab is the Scouts tab now; old links keep their `?chat=`.
          <Navigate to={`/bots${location.search}`} replace />
        ) : (
          <PageErrorBoundary>
            <React.Suspense fallback={LazyFallback}>
              <BotsPage standalone={showWelcome || !activeProject} />
            </React.Suspense>
          </PageErrorBoundary>
        )
      ) : null}
      {isBrowserRoute ? (
        <PageErrorBoundary>
          <React.Suspense fallback={LazyFallback}>
            <BrowserPage />
          </React.Suspense>
        </PageErrorBoundary>
      ) : null}
      {isMusicRoute ? (
        <PageErrorBoundary>
          <React.Suspense fallback={LazyFallback}>
            <MusicPage />
          </React.Suspense>
        </PageErrorBoundary>
      ) : null}
      {isUpstream ? (
        <PageErrorBoundary>
          <React.Suspense fallback={LazyFallback}>
            <UpstreamPage />
          </React.Suspense>
        </PageErrorBoundary>
      ) : null}
      {isVerify ? (
        <PageErrorBoundary>
          <React.Suspense fallback={LazyFallback}>
            <VerifyPage />
          </React.Suspense>
        </PageErrorBoundary>
      ) : null}
      {isSharedLanesRoute ? (
        <PageErrorBoundary>
          <React.Suspense fallback={LazyFallback}>
            <LaneShareGuestPage />
          </React.Suspense>
        </PageErrorBoundary>
      ) : null}
      {isAccountRoute && !accountOpensInSettings ? (
        <PageErrorBoundary>
          <React.Suspense fallback={LazyFallback}>
            <AccountPage />
          </React.Suspense>
        </PageErrorBoundary>
      ) : null}
      {/* Standalone Settings: no project is open, so there is no project
          surface to host it. It shows the account and this-computer sections
          and offers a Back to the new-project screen. */}
      {standaloneSettingsRoute ? (
        <PageErrorBoundary>
          <React.Suspense fallback={LazyFallback}>
            <SettingsPage
              active
              standalone
              onClose={() => {
                setStandaloneSettingsOpen(false);
                navigate("/work", { replace: true });
              }}
            />
          </React.Suspense>
        </PageErrorBoundary>
      ) : null}
      {transitionLabel ? (
        <ProjectTransitionVeil label={transitionLabel} onCancel={remoteOpenStillConnecting ? cancelRemoteOpen : undefined} />
      ) : null}
      {webMode && !isAccountRoute && !isMachineRoute ? <ProjectHostRecoveryOverlay /> : null}
    </div>
  );
}

function ShellLayout() {
  return (
    <AppShell>
      <LinkOpenModeFollowsCopy />
      <ProjectTabHost />
    </AppShell>
  );
}

/**
 * Keeps the cross-machine lane sync running while a link waits for another
 * machine. Mounted only during that wait, so idle surfaces read nothing.
 */
function CrossMachineLookupSync(): null {
  useCrossMachineLaneSync(true);
  return null;
}

/**
 * How long a notification or link waits for this tab's chat lookup before it
 * moves on. A machine that just went offline answers late (its IPC budget can
 * be 30 s), and the click must not be held that long.
 */
const LOCAL_SESSION_LOOKUP_MS = 4_000;

const SearchProofDialog = React.lazy(() => import("./SearchProofDialog").then((module) => ({ default: module.SearchProofDialog })));

function branchLinkTarget(link: AppNavigationTarget & { kind: "branch" }): InboundDeeplinkTarget {
  return { kind: "branch", repoOwner: link.repoOwner, repoName: link.repoName, branch: link.branch, prNumber: link.prNumber ?? null };
}

function AppNavigationBridge() {
  const [proof, setProof] = React.useState<{ id: string; pin: OpenProjectBinding } | null>(null);
  const navigate = useNavigate();
  const location = useLocation();
  const upstreamChatRef = React.useRef(upstreamChatOfRoute(location.pathname));
  upstreamChatRef.current = upstreamChatOfRoute(location.pathname);
  const thisMachineKey = useThisMachineKey(true);
  const thisMachineKeyRef = React.useRef<string | null>(thisMachineKey);
  thisMachineKeyRef.current = thisMachineKey;
  const project = useAppStore((s) => s.project);
  const lanes = useAppStore((s) => s.lanes);
  const refreshLanes = useAppStore((s) => s.refreshLanes);
  // Each link is a new card, so an action of the card before can't change or close it.
  const [inbound, setInbound] = React.useState<{ id: number; target: InboundDeeplinkTarget } | null>(null);
  const inboundIdRef = React.useRef(0);
  const setInboundTarget = React.useCallback((target: InboundDeeplinkTarget) => {
    inboundIdRef.current += 1;
    setInbound({ id: inboundIdRef.current, target });
  }, []);
  // Refs keep async dispatch paths reading FRESH state: the switch-project
  // modal re-dispatches after `switchToPath`, and a callback captured before
  // the switch would otherwise close over the previous project's lanes/root.
  const lanesRef = React.useRef(lanes);
  lanesRef.current = lanes;
  const projectRootRef = React.useRef<string | null>(project?.rootPath ?? null);
  projectRootRef.current = project?.rootPath ?? null;
  const projectBinding = useAppStore((s) => s.projectBinding);
  const projectBindingRef = React.useRef(projectBinding ?? null);
  projectBindingRef.current = projectBinding ?? null;
  // The tab's copy: the store's lanes and the "local" chat lookup are its machine's.
  const tabCopyPin = useTabCopyPin();
  const tabCopyPinRef = React.useRef(tabCopyPin);
  tabCopyPinRef.current = tabCopyPin;
  // The binding key this render saw. A pin is null both while React catches up
  // with a main-driven project switch and while the tab's machine is offline;
  // comparing the store with this render's key tells the two apart.
  const tabBindingKeyRef = React.useRef(projectBinding?.key ?? null);
  tabBindingKeyRef.current = projectBinding?.key ?? null;
  const [otherMachineLookups, setOtherMachineLookups] = React.useState(0);

  const readOtherMachinesNow = React.useCallback(
    () => readOtherMachines(projectBindingRef.current, lanesRef.current),
    [],
  );
  const onOtherMachineWait = React.useCallback((waiting: boolean) => {
    setOtherMachineLookups((count) => Math.max(0, count + (waiting ? 1 : -1)));
  }, []);

  const resolveActiveProjectRepo = React.useCallback(async (): Promise<GithubRepoSlug | null> => {
    const lane = lanesRef.current[0];
    const pin = tabCopyPinRef.current;
    if (!lane || !pin) return null;
    try {
      const remote = await window.ade?.git?.getOriginRemote?.({ laneId: lane.id }, pin);
      return parseGithubRemoteUrl(remote?.remoteUrl ?? null);
    } catch {
      return null;
    }
  }, []);

  // Opens a repository's DAEX Cloud tab for a link. The tab switch is the
  // link's own, so it does not end the link (`navigationSeqRef`).
  const openAdeCloudTabForLink = React.useCallback(async (tab: AdeCloudBindingProject): Promise<boolean> => {
    const key = adeCloudBinding(tab).key;
    // Marked before the open: a tab that is still mounted switches at once.
    expectedProgrammaticBindingKeyRef.current = key;
    const opened = await useAppStore.getState().openAdeCloudProject(tab).then(() => true, () => false);
    if (expectedProgrammaticBindingKeyRef.current === key) expectedProgrammaticBindingKeyRef.current = null;
    if (opened) lastProjectBindingKeyRef.current = useAppStore.getState().projectBinding?.key ?? null;
    return opened;
  }, []);

  const resolvePortableFallback = React.useCallback(async (
    entity: "chat" | "lane" | "commit" | "branch",
    original: AppNavigationTarget,
    options: InboundDeeplinkDispatchOptions,
    isCancelled?: () => boolean,
  ): Promise<boolean> => {
    if (options.forceLocal || options.suppressUnresolved) return false;
    if (isCancelled?.()) return true;
    const envelope = original.kind === "work"
      || original.kind === "chat"
      || original.kind === "lane"
      || original.kind === "commit"
      || original.kind === "artifact"
      ? original.envelope ?? null
      : original.kind === "branch"
        ? { repoOwner: original.repoOwner, repoName: original.repoName, branch: original.branch, prNumber: original.prNumber ?? undefined }
        : null;
    if (!envelope?.repoOwner || !envelope.repoName) {
      if (isCancelled?.()) return true;
      setInboundTarget({ kind: "foreign", entity, envelope, original });
      return true;
    }
    const targetRepo: GithubRepoSlug = { owner: envelope.repoOwner, repo: envelope.repoName };
    const missing = (because: InboundLinkMiss) => {
      // The branch's own repository is open: its lane is made there.
      setInboundTarget(original.kind === "branch" && because === "not_in_project"
        ? branchLinkTarget(original)
        : { kind: "foreign", entity, envelope, original, because });
      return true;
    };
    const activeRepo = await resolveActiveProjectRepo();
    if (isCancelled?.()) return true;
    if (options.repositoryOpened || githubRepoSlugsEqual(activeRepo, targetRepo)) return missing("not_in_project");

    const projectApi = window.ade?.project as typeof window.ade.project & {
      findForRepo?: (args: { repoOwner: string; repoName: string }) => Promise<ProjectFindForRepoResult>;
    };
    const match = await projectApi?.findForRepo?.({
      repoOwner: envelope.repoOwner,
      repoName: envelope.repoName,
    }).catch(() => null);
    if (isCancelled?.()) return true;
    if (match?.rootPath) {
      // The open folder is the repository, under its name from before a rename.
      if (!match.remote && match.rootPath === projectRootRef.current) return missing("not_in_project");
      setInboundTarget({ kind: "switch-project", entity, project: match, original });
      return true;
    }
    // No computer this window can reach has a copy. The account can still have
    // the project: it opens on DAEX Cloud, as a link with an account project id
    // does, and the link goes on there with what the account keeps of it.
    const listed = await accountProjectForRepo(targetRepo);
    if (isCancelled?.()) return true;
    if (listed.state !== "found") return missing(listed.state);
    const { project: accountProject } = listed;
    const front = useAppStore.getState().projectBinding;
    if (front && (
      (isAdeCloudBinding(front) && adeCloudAccountProjectId(front.projectId) === accountProject.id)
      || sameRepositoryNow(normalizeGitRemoteIdentity(originUrlForBinding(front)), accountProject.repoKey)
    )) return missing("not_in_project");
    const navigationSeq = navigationSeqRef.current;
    const tab = openAdeCloudTabFor(useAppStore.getState().openRemoteProjectTabs, adeCloudProjectOf(accountProject));
    const opened = await openAdeCloudTabForLink(tab);
    // An open that failed says so itself.
    if (!opened || navigationSeqRef.current !== navigationSeq) return true;
    return await dispatchTargetRef.current(original, { ...options, repositoryOpened: true });
  }, [openAdeCloudTabForLink, resolveActiveProjectRepo]);

  // The newest navigation this window dispatched (including ordinary route
  // changes AND same-URL project tab switches). A request still waiting when a
  // newer navigation occurs ends, instead of opening over what was asked for after it.
  const navigationSeqRef = React.useRef(0);
  const activeDispatchAbortRef = React.useRef<AbortController | null>(null);
  const bumpNavigationSeq = React.useCallback(() => {
    navigationSeqRef.current += 1;
    activeDispatchAbortRef.current?.abort();
    activeDispatchAbortRef.current = null;
  }, []);
  React.useEffect(() => () => {
    activeDispatchAbortRef.current?.abort();
    activeDispatchAbortRef.current = null;
  }, []);
  const lastLocationKeyRef = React.useRef(`${location.pathname}${location.search}`);
  const tabSwitchRestore = isTabSwitchRestore(location, useNavigationType());
  React.useEffect(() => {
    const nextLocationKey = `${location.pathname}${location.search}`;
    if (nextLocationKey !== lastLocationKeyRef.current) {
      // A window that just opened for a link redirects from its start route on
      // its own: that is not the person moving on, so the link keeps opening.
      // Nor is a tab switch that brings back the tab's route: the effect below
      // knows who asked for the switch.
      const fromStartRoute = SHELL_START_PATHS.has(lastLocationKeyRef.current.split("?", 1)[0] ?? "");
      lastLocationKeyRef.current = nextLocationKey;
      if (!fromStartRoute && !tabSwitchRestore) bumpNavigationSeq();
    }
  }, [bumpNavigationSeq, location.pathname, location.search, tabSwitchRestore]);
  const lastProjectBindingKeyRef = React.useRef<string | null>(projectBinding?.key ?? null);
  const expectedProgrammaticBindingKeyRef = React.useRef<string | null>(null);
  /** A link main sent before this window had a project: its first binding is the link's, not a switch. */
  const linkAwaitsFirstBindingRef = React.useRef(false);
  React.useEffect(() => {
    const nextBindingKey = projectBinding?.key ?? null;
    if (nextBindingKey !== lastProjectBindingKeyRef.current) {
      // A window opened for a link gets that link's project first: the link
      // waiting in it goes on.
      const linkBinding = lastProjectBindingKeyRef.current == null && linkAwaitsFirstBindingRef.current;
      lastProjectBindingKeyRef.current = nextBindingKey;
      if (linkBinding) {
        linkAwaitsFirstBindingRef.current = false;
        if (expectedProgrammaticBindingKeyRef.current === nextBindingKey) expectedProgrammaticBindingKeyRef.current = null;
        return;
      }
      // Switching to a Cloud tab initiated by our own deeplink handoff is
      // expected and must NOT cancel the in-flight saved-copy open; any other
      // user-initiated project switch immediately bumps `navigationSeqRef`.
      if (expectedProgrammaticBindingKeyRef.current && expectedProgrammaticBindingKeyRef.current === nextBindingKey) {
        expectedProgrammaticBindingKeyRef.current = null;
      } else {
        expectedProgrammaticBindingKeyRef.current = null;
        bumpNavigationSeq();
      }
    }
  }, [bumpNavigationSeq, projectBinding?.key]);

  const dispatchTarget = React.useCallback(async (
    target: AppNavigationTarget,
    options: InboundDeeplinkDispatchOptions = {},
  ): Promise<boolean> => {
    activeDispatchAbortRef.current?.abort();
    const dispatchAbort = new AbortController();
    activeDispatchAbortRef.current = dispatchAbort;
    const navigationSeq = (navigationSeqRef.current += 1);
    const dispatchAccount = accountReadStamp();
    const dispatchSavedChatsGen = currentSavedChatsAccountGeneration();
    const dispatchProjectKey = useAppStore.getState().projectBinding?.key ?? null;
    const superseded = () => navigationSeqRef.current !== navigationSeq;
    const cancelledForProject = () =>
      superseded() || (dispatchProjectKey != null && (useAppStore.getState().projectBinding?.key ?? null) !== dispatchProjectKey);
    // The pair's machine, else a chat link's own machine (a personal or scout chat).
    const ownerMachineKey = (("ownership" in target ? target.ownership?.accountMachineKey : null)
      ?? ("accountMachineKey" in target ? target.accountMachineKey : null))?.trim() || null;
    const allowedOwnerMachines = ownerMachineKey ? [ownerMachineKey] : null;
    const activeBindingMatchesOwner = (): boolean => {
      if (!ownerMachineKey) return true;
      const binding = useAppStore.getState().projectBinding ?? projectBindingRef.current;
      if (!binding) return false;
      if (binding.kind === "local") {
        return thisMachineKeyRef.current != null && sameMachineKey(thisMachineKeyRef.current, ownerMachineKey);
      }
      if (sameMachineKey(binding.targetId, ownerMachineKey) || sameMachineKey(savedChatsMachineKey(binding.targetId), ownerMachineKey)) {
        return true;
      }
      const targetAccountMachineKey = accountMachineKeyForTargetId(binding.targetId);
      if (targetAccountMachineKey && sameMachineKey(targetAccountMachineKey, ownerMachineKey)) {
        return true;
      }
      const entry = rootAppStoreApi.getState().crossMachineLanesByMachineId?.[binding.targetId];
      return Boolean(
        (entry?.accountMachineKey && sameMachineKey(entry.accountMachineKey, ownerMachineKey))
        || (entry?.targetId && sameMachineKey(entry.targetId, ownerMachineKey)),
      );
    };
    // A window that just opened for a link may not have read its connections
    // yet: it asks for them once before deciding its computer isn't the link's.
    const bindingMatchesOwnerNow = async (): Promise<boolean> => {
      if (activeBindingMatchesOwner()) return true;
      const binding = useAppStore.getState().projectBinding ?? projectBindingRef.current;
      if (!ownerMachineKey || !binding || binding.kind === "local") return false;
      const snapshot = await window.ade?.remoteRuntime?.getConnectionSnapshot?.().catch((error: unknown) => {
        logRendererDebugEvent("deeplink.connection_snapshot_failed", { error: error instanceof Error ? error.message : String(error) });
        return null;
      });
      const machineKey = snapshot?.connections
        ?.find((conn) => conn.target.id === binding.targetId)
        ?.target.pairedMachine?.machineKey?.trim();
      return Boolean(machineKey && sameMachineKey(machineKey, ownerMachineKey));
    };
    const laneById = (laneId: string | null | undefined) => {
      if (!laneId) return null;
      const liveLanes = useAppStore.getState().lanes;
      return liveLanes.find((lane) => lane.id === laneId)
        ?? lanesRef.current.find((lane) => lane.id === laneId)
        ?? null;
    };
    // A lane that names another machine (or explicit ownership pointing to another
    // machine) is that machine's lane, even when this tab holds a lane with the
    // same id: lane ids are unique per machine only.
    const localLane = (laneId: string | null | undefined, machineId: string | null | undefined) => {
      if (machineId && !readOtherMachinesNow().isActiveMachine(machineId)) return null;
      if (ownerMachineKey && !activeBindingMatchesOwner()) return null;
      return laneById(laneId);
    };
    // Lanes may still be loading (cold start, a project that just opened):
    // refresh and wait briefly before calling a lane missing.
    const waitForLane = async (find: () => ReturnType<typeof laneById>) => {
      let lane = find();
      if (lane) return lane;
      void refreshLanes({ includeStatus: false }).catch(() => undefined);
      for (let attempt = 0; attempt < 6 && !lane; attempt += 1) {
        await new Promise((resolve) => window.setTimeout(resolve, 500));
        lane = find();
      }
      return lane;
    };
    // Lanes and chats on the other connected machines open there, not in the
    // "cannot find" modal. A project-switch retry does not wait for them: it
    // already retries on its own.
    const mayWaitForOtherMachines = !options.forceLocal && !options.suppressUnresolved;
    const onOtherMachines = <T,>(
      find: (other: OtherMachines) => T | null,
      allowedMachineIds?: readonly string[] | null,
    ) =>
      mayWaitForOtherMachines
        ? findOnOtherMachines(readOtherMachinesNow, find, onOtherMachineWait, { allowedMachineIds })
        : Promise.resolve(find(readOtherMachinesNow()));
    const otherMachineIdForLane = (
      laneId: string | null | undefined,
      machineId: string | null | undefined,
      allowedMachineIds?: readonly string[] | null,
    ) =>
      laneId
        ? onOtherMachines(
            (other) => other.machineIdForLane(laneId, machineId, allowedMachineIds),
            allowedMachineIds ?? (machineId ? [machineId] : null),
          )
        : Promise.resolve(null);
    // A saved chat that did not open: one sentence that stays until it is
    // closed, and a Retry that runs this same open again.
    const showSavedCopyFailure = (sessionId: string) => {
      showToast({
        id: `saved-chat-open-failed:${sessionId}`,
        tone: "error",
        title: SAVED_CHAT_OPEN_FAILED_MESSAGE,
        durationMs: 0,
        actions: [{ label: "Retry", onClick: () => { void dispatchTargetRef.current(target, options); } }],
      });
    };
    const wantsCall = "startVoiceCall" in target && target.startVoiceCall === true;
    const callStillFresh = () => options.callOpenedAtMs == null || Date.now() - options.callOpenedAtMs <= HELD_CALL_TTL_MS;
    // From Activity: a chat whose computer can't answer (deleted, asleep or
    // unreachable) lists only from the account's saved copy, so Work opens it
    // once that copy lists, as its row there does. When it never lists, the
    // sentence and its Retry say so and the page stays as it was.
    const openFromSavedCopy = async (
      sessionId: string,
      laneId: string | null | undefined,
      openOptions: {
        toastOnFailure?: boolean;
        isAbandoned?: () => boolean;
        event?: string | number | null;
        offset?: string | number | null;
        ownerMachineKey?: string | null;
        repoOrigin?: string | null;
        savedRow?: CloudSavedChatRow | null;
        startDeleteTick?: number;
        requestedAccount?: AccountReadStamp;
        accountGeneration?: number;
        signal?: AbortSignal;
      } = {},
    ): Promise<boolean> => {
      const initialProjectKey = useAppStore.getState().projectBinding?.key ?? null;
      const requestedAccount = openOptions.requestedAccount ?? dispatchAccount;
      const accountGeneration = openOptions.accountGeneration ?? dispatchSavedChatsGen;
      const parentSignal = openOptions.signal ?? dispatchAbort.signal;
      const callerAbandoned = openOptions.isAbandoned ?? (() =>
        superseded()
        || (initialProjectKey != null && (useAppStore.getState().projectBinding?.key ?? null) !== initialProjectKey));
      const isAbandoned = () =>
        callerAbandoned()
        || !isAccountReadCurrent(requestedAccount)
        || currentSavedChatsAccountGeneration() !== accountGeneration;
      const savedRead = beginSavedChatRead();
      const effectiveDeleteTick = openOptions.startDeleteTick !== undefined
        ? Math.min(openOptions.startDeleteTick, savedRead.tick)
        : savedRead.tick;
      const lookupAbort = new AbortController();
      const onParentAbort = () => lookupAbort.abort();
      if (parentSignal.aborted) lookupAbort.abort();
      else parentSignal.addEventListener("abort", onParentAbort, { once: true });
      try {
        // A scout's saved chat is no Work row: its own page shows it.
        const scoutId = (await scoutsByChatId()).get(sessionId);
        if (isAbandoned()) return true;
        if (scoutId) {
          dismissToast(`saved-chat-open-failed:${sessionId}`);
          // Its page holds the call until the scout's home answers.
          const freshCall = wantsCall && callStillFresh();
          if (wantsCall && !freshCall) showCallNotStarted("slow");
          navigate(`${scoutRoute(scoutId)}${freshCall ? "?call=1" : ""}`);
          return true;
        }
        let waitOwnerMachineKey = openOptions.ownerMachineKey ?? ownerMachineKey;
        const lookupRepoOrigin = openOptions.repoOrigin
          ?? (useAppStore.getState().projectBinding?.gitOriginUrl ?? null);
        // If hydration resolves straight to an already-live session on the
        // active remote tab (which lives outside `crossMachineLanesByMachineId`),
        // skip/end `waitForSavedCopyListing` immediately and navigate to Work.
        let foundLiveSession = false;
        const waitAbort = new AbortController();
        const onLookupAbort = () => waitAbort.abort();
        if (lookupAbort.signal.aborted) waitAbort.abort();
        else lookupAbort.signal.addEventListener("abort", onLookupAbort, { once: true });
        try {
          if (openOptions.savedRow) {
            waitOwnerMachineKey = routedSavedChatMachineKey(openOptions.savedRow) ?? waitOwnerMachineKey;
            const hydrated = hydrateSavedChatRowInUnion(openOptions.savedRow, {
              accountGeneration,
              startDeleteTick: effectiveDeleteTick,
            });
            if (hydrated && !hydrated.cloudSavedCopy) {
              foundLiveSession = true;
            }
          } else {
            // Trigger a paginated single-session lookup in parallel with sidebar sync
            // so chats beyond page 10 or belonging to an already-connected machine hydrate immediately.
            void lookupSavedCopyForSession({
              sessionId,
              accountMachineKey: waitOwnerMachineKey,
              repoOrigin: lookupRepoOrigin,
              signal: lookupAbort.signal,
            }).then((found) => {
              if (found?.row && !lookupAbort.signal.aborted && !isAbandoned()) {
                waitOwnerMachineKey = routedSavedChatMachineKey(found.row) ?? waitOwnerMachineKey;
                const hydrated = hydrateSavedChatRowInUnion(found.row, {
                  accountGeneration,
                  startDeleteTick: effectiveDeleteTick,
                });
                if (hydrated && !hydrated.cloudSavedCopy) {
                  foundLiveSession = true;
                  waitAbort.abort();
                }
              }
            }).catch(() => undefined);
          }
          const listed = foundLiveSession || await waitForSavedCopyListing(
            sessionId,
            requestCloudSavedChatsRead,
            onOtherMachineWait,
            () => waitOwnerMachineKey,
            isAbandoned,
            waitAbort.signal,
          ) || foundLiveSession;
          if (isAbandoned()) return true;
          if (!listed) {
            if (openOptions.toastOnFailure === false) return false;
            showSavedCopyFailure(sessionId);
            return true;
          }
          dismissToast(`saved-chat-open-failed:${sessionId}`);
          const params = new URLSearchParams({ sessionId });
          if (laneId) params.set("laneId", laneId);
          if (openOptions.event != null) params.set("event", String(openOptions.event));
          if (openOptions.offset != null) params.set("offset", String(openOptions.offset));
          navigate(`/work?${params.toString()}`);
          // A saved copy has no computer to run a call on, and opening it wakes none.
          if (wantsCall && !foundLiveSession) showCallNotStarted("computer_away");
          return true;
        } finally {
          lookupAbort.signal.removeEventListener("abort", onLookupAbort);
          waitAbort.abort();
        }
      } finally {
        parentSignal.removeEventListener("abort", onParentAbort);
        lookupAbort.abort();
        savedRead.end();
      }
    };

    const currentSessionPin = (): OpenProjectBinding | null => {
      const live = useAppStore.getState().projectBinding ?? null;
      if (!live) return tabCopyPinRef.current;
      // After a main-driven project switch (`IPC.projectBindingChanged`),
      // Zustand updates before React re-renders `tabCopyPinRef.current`: a
      // binding key this render has not seen is the newer answer. Without such
      // a change a null pin is the tab's own answer — its machine is offline,
      // and the tab calls nothing then — so it is not filled in from the store.
      if (live.key !== tabBindingKeyRef.current) return live;
      return tabCopyPinRef.current;
    };
    // A tab switch, cold-start window, or background `ensureProject` can land a
    // beat after `IPC.appNavigate`. Retry briefly before calling the chat
    // missing — mirrors `waitForLane`, and stops as soon as either this tab or
    // another connected machine finds the session. The pin is the copy this
    // request was addressed to and stays the same for every attempt.
    const waitForLocalSession = async (
      sessionId: string,
      pin: OpenProjectBinding,
      isCancelled: () => boolean,
    ) => {
      for (let attempt = 0; attempt < 6 && !isCancelled(); attempt += 1) {
        if (attempt > 0) {
          await new Promise((resolve) => window.setTimeout(resolve, attempt === 1 ? 150 : 500));
          if (isCancelled()) return null;
        }
        const session = await window.ade?.sessions?.get?.(sessionId, pin).catch(() => null);
        // A late answer is not this request's anymore.
        if (isCancelled()) return null;
        if (session) return session;
      }
      return null;
    };

    if (upstreamChatRef.current && openTargetBesideUpstreamChat(upstreamChatRef.current, target)) return true;
    if (target.kind === "chat" || target.kind === "work") {
      // A chat of a donated task opens in the Upstream tab, never in a project tab.
      const upstreamRoute = upstreamChatRouteOf(cloudAccountNow()?.upstream, target);
      if (upstreamRoute) {
        navigate(upstreamRoute);
        return true;
      }
      // A reviewer's chat that Verify's pages showed already, whichever computer holds it.
      const knownVerifyRoute = verifyChatRouteOf({ sessionId: target.sessionId, verifyRunId: verifyRunOfChat(target.sessionId) });
      if (knownVerifyRoute) {
        navigate(knownVerifyRoute);
        return true;
      }
      if (target.sessionId && target.savedCopy && !options.forceLocal) {
        return await openFromSavedCopy(target.sessionId, target.laneId, {
          event: target.event,
          offset: target.offset,
        });
      }
      // Its computer already answered that it has no such chat.
      if (target.sessionId && target.missingOnMachine && !options.forceLocal) {
        setInboundTarget({ kind: "foreign", entity: "chat", envelope: target.envelope ?? null, original: target });
        return true;
      }
      if (target.sessionId && !options.forceLocal) {
        const sessionId = target.sessionId;
        // One answer for this request: the copy it was addressed to. A project
        // switch while it waits is the person leaving it, so every retry keeps
        // asking that copy and the request ends rather than opening its chat
        // in the project they picked, or calling a machine that is offline.
        const requestPin = currentSessionPin();
        const requestProjectKey = requestPin?.key
          ?? useAppStore.getState().projectBinding?.key
          ?? null;
        const leftRequestProject = () =>
          requestProjectKey != null
          && (useAppStore.getState().projectBinding?.key ?? null) !== requestProjectKey;
        const abandoned = () =>
          superseded()
          || leftRequestProject()
          || !isAccountReadCurrent(dispatchAccount)
          || currentSavedChatsAccountGeneration() !== dispatchSavedChatsGen;
        // Work lists the chats of every connected machine, so a chat that one
        // of them holds opens there like a local one — constrained to the
        // explicit owner machine whenever ownership is declared on the link.
        const allowLocalMatch = await bindingMatchesOwnerNow();
        let found = readOtherMachinesNow().hasSession(sessionId, allowedOwnerMachines);
        // A reviewer's chat of DAEX Verify opens in the Verify tab, never in Work.
        let verifyRoute: string | null = null;
        if (!found && ((allowLocalMatch && requestPin) || mayWaitForOtherMachines)) {
          let cancelled = false;
          found = await new Promise<boolean>((resolve) => {
            const willCheckLocal = Boolean(allowLocalMatch && requestPin);
            let pending = (willCheckLocal ? 1 : 0) + (mayWaitForOtherMachines ? 1 : 0);
            let settled = false;
            const finish = (hit: boolean) => {
              if (settled) return;
              settled = true;
              cancelled = true;
              window.clearTimeout(deadline);
              resolve(hit);
            };
            const miss = () => {
              pending -= 1;
              if (pending === 0) finish(false);
            };
            // A lookup that never answers (a machine that went offline can
            // wait out its whole IPC budget) must not hold the click: the
            // project-switch modal's Retry, or another machine's answer, is
            // better than a navigation that never lands.
            const deadline = window.setTimeout(() => finish(false), LOCAL_SESSION_LOOKUP_MS);
            if (willCheckLocal && requestPin) {
              void waitForLocalSession(sessionId, requestPin, () => cancelled || abandoned())
                .then((session) => {
                  verifyRoute = session ? verifyChatRouteOf({ sessionId, verifyRunId: session.verifyRunId }) : null;
                  return session ? finish(true) : miss();
                });
            }
            if (mayWaitForOtherMachines) {
              void onOtherMachines(
                (other) => (other.hasSession(sessionId, allowedOwnerMachines) ? true : null),
                allowedOwnerMachines,
              )
                .then((hit) => (hit === true ? finish(true) : miss()));
            }
          });
        }
        // The person moved on (a newer navigation, or another project): this
        // window no longer owns the request, so nothing opens and nothing says
        // the chat is missing.
        if (abandoned()) return true;
        if (verifyRoute) {
          navigate(verifyRoute);
          return true;
        }
        // When `hasSession` matched ONLY a `cloud-saved:` entry for an explicit
        // owner machine (no live connection yet), navigate immediately for 0 ms
        // paint AND trigger a non-blocking zero-wake background connect so an
        // awake cloud box upgrades live right away instead of waiting on 15 s
        // background retry timers.
        if (
          found
          && mayWaitForOtherMachines
          && ownerMachineKey
          && !readOtherMachinesNow().hasLiveSession(sessionId, allowedOwnerMachines)
        ) {
          const envelopeRepo = target.envelope?.repoOwner && target.envelope?.repoName
            ? `github.com/${target.envelope.repoOwner}/${target.envelope.repoName}`
            : null;
          void (async () => {
            const activeRepo = envelopeRepo ? null : await resolveActiveProjectRepo().catch(() => null);
            if (!isAccountReadCurrent(dispatchAccount)) return;
            const activeOrigin = envelopeRepo ?? (activeRepo ? `github.com/${activeRepo.owner}/${activeRepo.repo}` : null);
            await connectOnlineUnconnectedMachinesForTarget({
              sessionId,
              laneId: target.laneId ?? null,
              accountMachineKey: ownerMachineKey,
              repoOrigin: activeOrigin,
            });
          })().catch(() => undefined);
        }
        if (!found && mayWaitForOtherMachines) {
          const envelopeRepo = target.envelope?.repoOwner && target.envelope?.repoName
            ? `github.com/${target.envelope.repoOwner}/${target.envelope.repoName}`
            : null;
          const activeRepo = envelopeRepo ? null : await resolveActiveProjectRepo();
          if (abandoned()) return true;
          const activeOrigin = envelopeRepo ?? (activeRepo ? `github.com/${activeRepo.owner}/${activeRepo.repo}` : null);
          const preLookupRead = beginSavedChatRead();
          try {
            const autoConnect = await connectOnlineUnconnectedMachinesForTarget({
              sessionId,
              laneId: target.laneId ?? null,
              accountMachineKey: ownerMachineKey,
              repoOrigin: activeOrigin,
              signal: dispatchAbort.signal,
            });
            if (abandoned()) return true;
            if (autoConnect.kind === "saved-copy") {
              const onItsTab = await savedChatOnItsRepository(target, { ...autoConnect, machineKey: autoConnect.savedRow?.machineKey ?? ownerMachineKey }, resolveActiveProjectRepo);
              if (abandoned()) return true;
              if (onItsTab) return await dispatchTargetRef.current(onItsTab, options);
              return await openFromSavedCopy(autoConnect.sessionId, autoConnect.laneId, {
                isAbandoned: abandoned,
                event: target.event,
                offset: target.offset,
                ownerMachineKey: autoConnect.savedRow?.machineKey ?? ownerMachineKey,
                repoOrigin: activeOrigin,
                savedRow: autoConnect.savedRow ?? null,
                startDeleteTick: preLookupRead.tick,
                requestedAccount: dispatchAccount,
                accountGeneration: dispatchSavedChatsGen,
                signal: dispatchAbort.signal,
              });
            }
            if (autoConnect.kind === "connected") {
              const allowedMachines = autoConnect.targetIds.length > 0
                ? [...autoConnect.targetIds, ...autoConnect.machineKeys]
                : autoConnect.machineKeys;
              const hit = await onOtherMachines(
                (other) => (other.hasSession(sessionId, allowedMachines) ? true : null),
                allowedMachines,
              );
              if (abandoned()) return true;
              if (hit === true) {
                found = true;
              } else {
                // The machine connected, but no longer lists the session live (e.g. archived/deleted);
                // check its saved copy before falling through to the "cannot find" modal.
                const saved = await lookupSavedCopyForSession({
                  sessionId,
                  accountMachineKey: ownerMachineKey ?? autoConnect.machineKeys[0] ?? null,
                  repoOrigin: activeOrigin,
                  signal: dispatchAbort.signal,
                });
                if (abandoned()) return true;
                if (saved) {
                  const onItsTab = await savedChatOnItsRepository(target, { ...saved, machineKey: saved.machineKey ?? ownerMachineKey }, resolveActiveProjectRepo);
                  if (abandoned()) return true;
                  if (onItsTab) return await dispatchTargetRef.current(onItsTab, options);
                  return await openFromSavedCopy(saved.sessionId, saved.laneId ?? target.laneId, {
                    isAbandoned: abandoned,
                    event: target.event,
                    offset: target.offset,
                    ownerMachineKey: saved.machineKey ?? ownerMachineKey,
                    repoOrigin: activeOrigin,
                    savedRow: saved.row,
                    startDeleteTick: preLookupRead.tick,
                    requestedAccount: dispatchAccount,
                    accountGeneration: dispatchSavedChatsGen,
                    signal: dispatchAbort.signal,
                  });
                }
              }
            }
          } finally {
            preLookupRead.end();
          }
        }
        if (!found) {
          const handled = await resolvePortableFallback("chat", target, options, cancelledForProject);
          if (handled) return true;
        }
      }
      if (target.startVoiceCall && target.sessionId) {
        if (callStillFresh()) {
          requestPendingVoiceCall({ kind: "session", sessionId: target.sessionId });
        } else {
          showCallNotStarted("slow");
        }
      }
      const params = new URLSearchParams();
      if (target.sessionId) params.set("sessionId", target.sessionId);
      if (target.laneId) params.set("laneId", target.laneId);
      if (target.event != null) params.set("event", String(target.event));
      if (target.offset != null) params.set("offset", String(target.offset));
      if (target.startVoiceCall) params.set("call", "1");
      navigate(`/work${params.toString() ? `?${params.toString()}` : ""}`);
      return true;
    }

    if (target.kind === "file") {
      // Defense in depth: targets normally arrive parser-validated, but the
      // app/navigate RPC path bypasses URL parsing — never compose a path
      // that could escape the resolved root.
      if (!isValidRepoRelativePath(target.path)) return true;
      const requestProjectKey = useAppStore.getState().projectBinding?.key ?? null;
      const fileState = (opts: { laneId?: string | null; filesPin?: OpenProjectBinding | null; preferPrimary?: boolean }) => ({
        openFilePath: target.path,
        ...(opts.laneId ? { laneId: opts.laneId } : {}),
        ...(opts.preferPrimary ? { preferPrimary: true } : {}),
        ...(target.line != null ? { startLine: target.line } : {}),
        ...(opts.filesPin ? { filesPin: opts.filesPin } : {}),
      });

      // Explicit pin from the caller (e.g., a chat chip on another machine) wins.
      if (target.filesPin) {
        navigate("/files", {
          state: fileState({
            laneId: target.laneId,
            filesPin: target.filesPin,
            preferPrimary: !target.laneId,
          }),
        });
        return true;
      }

      const activeBinding = useAppStore.getState().projectBinding ?? null;
      const activeMachineId = activeBinding ? machineIdForBinding(activeBinding) : null;
      const bindingForMachineId = (machineId: string | null | undefined): OpenProjectBinding | null => {
        if (!machineId) return null;
        const entries = rootAppStoreApi.getState().crossMachineLanesByMachineId ?? {};
        const direct = entries[machineId];
        if (direct?.binding) return direct.binding;
        for (const entry of Object.values(entries)) {
          if (
            entry.machineId === machineId
            || entry.targetId === machineId
            || (entry.accountMachineKey && sameMachineKey(entry.accountMachineKey, machineId))
          ) {
            if (entry.binding) return entry.binding;
          }
        }
        if (activeBinding && activeMachineId === machineId) {
          return activeBinding;
        }
        return null;
      };

      const targetsOtherMachine = Boolean(target.machineId && target.machineId !== activeMachineId);
      const explicitMachinePin = target.machineId ? bindingForMachineId(target.machineId) : null;
      const local = localLane(target.laneId, target.machineId);
      if (local && !explicitMachinePin && !targetsOtherMachine) {
        navigate("/files", { state: fileState({ laneId: local.id }) });
        return true;
      }

      if (target.laneId) {
        const fileMachineId = await otherMachineIdForLane(target.laneId, target.machineId, allowedOwnerMachines);
        if (superseded() || (requestProjectKey != null && (useAppStore.getState().projectBinding?.key ?? null) !== requestProjectKey)) {
          return true;
        }
        if (fileMachineId) {
          const pin = bindingForMachineId(fileMachineId);
          if (pin) {
            navigate("/files", { state: fileState({ laneId: target.laneId, filesPin: pin }) });
            return true;
          }
        }
        if (!targetsOtherMachine) {
          const waitedLocal = await waitForLane(() => localLane(target.laneId, target.machineId));
          if (superseded() || (requestProjectKey != null && (useAppStore.getState().projectBinding?.key ?? null) !== requestProjectKey)) {
            return true;
          }
          if (waitedLocal) {
            navigate("/files", { state: fileState({ laneId: waitedLocal.id }) });
            return true;
          }
        }
        if (explicitMachinePin) {
          navigate("/files", { state: fileState({ laneId: target.laneId, filesPin: explicitMachinePin }) });
          return true;
        }
        if (options.suppressUnresolved) return false;
      }

      // Never fall through to the local tab when the link explicitly targeted
      // another machine whose binding could not be resolved — lane ids are only
      // unique per machine, so opening locally could show the wrong file.
      if (targetsOtherMachine && !explicitMachinePin) {
        showToast({
          tone: "info",
          title: "Computer not connected",
          message: "That file lives on another computer that isn't reachable right now.",
          report: false,
        });
        return true;
      }

      navigate("/files", {
        state: fileState({
          laneId: target.laneId ?? null,
          filesPin: explicitMachinePin,
          preferPrimary: !target.laneId,
        }),
      });
      return true;
    }

    if (target.kind === "commit") {
      const requestProjectKey = useAppStore.getState().projectBinding?.key ?? null;
      const lane = localLane(target.laneId, target.machineId);
      if (lane) {
        const params = new URLSearchParams();
        params.set("laneId", lane.id);
        params.set("focus", "single");
        // LanesPage consumes commitSha and opens the Git detail for that commit.
        params.set("commitSha", target.sha);
        navigate(`/lanes?${params.toString()}`);
        return true;
      }
      const commitMachineId = options.forceLocal ? null : await otherMachineIdForLane(target.laneId, target.machineId, allowedOwnerMachines);
      if (superseded() || (requestProjectKey != null && (useAppStore.getState().projectBinding?.key ?? null) !== requestProjectKey)) {
        return true;
      }
      if (commitMachineId && target.laneId) {
        // History reads a lane's commits from the machine that owns it.
        const params = new URLSearchParams();
        params.set("surface", "commits");
        params.set("laneId", target.laneId);
        params.set("machineId", commitMachineId);
        params.set("commitSha", target.sha);
        navigate(`/history?${params.toString()}`);
        return true;
      }
      if (!options.forceLocal) {
        const handled = await resolvePortableFallback("commit", target, options, cancelledForProject);
        if (superseded() || (requestProjectKey != null && (useAppStore.getState().projectBinding?.key ?? null) !== requestProjectKey)) {
          return true;
        }
        if (handled) return true;
        // During switch-project retries the lane list may still be loading —
        // report unhandled so the caller retries instead of dropping the sha.
        if (options.suppressUnresolved) return false;
      }
      // Last resort: keep the lane hint + sha in the route so LanesPage can
      // apply them once lanes load, instead of landing on a bare list.
      const params = new URLSearchParams();
      if (target.laneId) {
        params.set("laneId", target.laneId);
        params.set("focus", "single");
        params.set("commitSha", target.sha);
      }
      navigate(params.toString() ? `/lanes?${params.toString()}` : "/lanes");
      return true;
    }

    if (target.kind === "artifact") {
      const pin = useAppStore.getState().projectBinding;
      if (!pin) return false;
      setProof({ id: target.artifactId, pin });
      return true;
    }

    if (target.kind === "settings") {
      // Lets surfaces outside the router tree (the Activity popover) open a
      // settings tab — and land on a specific card — without
      // taking a `useNavigate` dependency. Unknown tabs fall back to the
      // settings root rather than 404-ing to General.
      // A settings chip or `ade://settings/<id>` names a manifest entry, which
      // owns its tab and anchor. A Computer page also names its machine, so a
      // chip in a chat on another machine opens that machine's page; a machine
      // this window does not know lands on no machine's page (SettingsPage).
      const link = target.entryId ? resolveSettingsLink(target.entryId) : null;
      const linked = target.entryId
        ? new URL(settingsLinkRoute({ entryId: target.entryId, projectId: target.settingsProjectId }), "http://ade.local")
        : null;
      const tab = link ? settingsLinkTab(link) : resolveSettingsTab(target.tab ?? null);
      const anchor = linked?.hash.slice(1) || target.anchor?.trim();
      const params = new URLSearchParams(linked?.search);
      if (tab) params.set("tab", tab);
      const machineId = target.machineId?.trim();
      // Providers with no machine shows every computer, so a link to one
      // provider on This computer names it.
      const namesMachine = machineId !== THIS_MACHINE_ID || (link?.kind === "card" && link.entry.id.startsWith("agents.provider."));
      if (tab && machineId && namesMachine && isMachineSelectableSettingsTab(tab)) params.set("machine", machineId);
      // `ade://invite/<CODE>`: Settings › Account reads `invite` and fills its code box.
      const inviteCode = target.inviteCode?.trim();
      if (inviteCode) params.set("invite", inviteCode);
      const connect = target.entryId === "agents.api-connections" ? parseApiKeyConnectTarget(target.connect) : null;
      if (connect) {
        params.set("connect", connect);
        if (target.connectFor === "cloud") params.set("for", "cloud");
      }
      // A kept ADE Cloud lane: Settings › ADE Cloud opens its row.
      const cloudLaneId = target.cloudLaneId?.trim();
      if (cloudLaneId) params.set("lane", cloudLaneId);
      const search = params.toString();
      // As the Settings button does: leave the new-tab page (it holds Home in
      // front), and with no project open, show Settings on its own. Without
      // this, a link to Settings (the Usage menu's "Open ADE Cloud") changed
      // the URL and Home stayed on screen.
      const shell = useAppStore.getState();
      shell.cancelNewTab();
      if (!shell.project?.rootPath) shell.setStandaloneSettingsOpen(true);
      navigate({
        pathname: "/settings",
        search: search ? `?${search}` : "",
        hash: anchor ? `#${anchor}` : "",
      });
      return true;
    }

    if (target.kind === "account-project") {
      // Main resolved the link's account project id first (L33). No computer
      // that can be reached has a copy (or its ADE Cloud computer sleeps, and
      // opening never wakes one): the repository opens on ADE Cloud, as a
      // Home row does.
      if (target.reason === "no-copy") {
        // The route names the repository, so the tab lists its saved chats
        // before this window has read the account list.
        // The repository's DAEX Cloud tab when one is open, under whichever id it has.
        const tab = openAdeCloudTabFor(
          useAppStore.getState().openRemoteProjectTabs,
          adeCloudProjectForTabId(target.accountProjectId, target.name?.trim() || "Project", target.projectKey),
        );
        const sessionId = target.sessionId?.trim();
        if (!sessionId || !target.savedCopy) {
          void useAppStore.getState().openAdeCloudProject(tab).catch(() => undefined);
          if (wantsCall) showCallNotStarted("computer_away");
          return true;
        }
        // From Activity: the chat opens from its saved copy on its
        // repository's tab. A tab that already shows the repository opens it
        // in place; else the repository's ADE Cloud tab opens first.
        const previous = useAppStore.getState().projectBinding;
        const projectKey = normalizeGitRemoteIdentity(target.projectKey ?? null);
        const showsRepository = previous != null && (
          (isAdeCloudBinding(previous) && previous.projectId === tab.accountProjectId)
          || (projectKey != null && sameRepositoryNow(normalizeGitRemoteIdentity(previous.gitOriginUrl ?? null), projectKey))
        );
        if (showsRepository) {
          return await openFromSavedCopy(sessionId, target.laneId, {
            event: target.event,
            offset: target.offset,
            ownerMachineKey: target.accountMachineKey ?? null,
            repoOrigin: target.projectKey ?? null,
          });
        }
        const cloudTabKey = adeCloudBinding(tab).key;
        const cloudTabWasOpen = useAppStore.getState().openRemoteProjectTabs.some((entry) => entry.key === cloudTabKey);
        const cloudOpened = await openAdeCloudTabForLink(tab);
        const leftCloudTab = () =>
          superseded()
          || !isAccountReadCurrent(dispatchAccount)
          || currentSavedChatsAccountGeneration() !== dispatchSavedChatsGen
          || (cloudOpened && (useAppStore.getState().projectBinding?.key ?? null) !== cloudTabKey);
        if (leftCloudTab()) return true;
        const opened = cloudOpened && await openFromSavedCopy(sessionId, target.laneId, {
          toastOnFailure: false,
          isAbandoned: leftCloudTab,
          event: target.event,
          offset: target.offset,
          ownerMachineKey: target.accountMachineKey ?? null,
          repoOrigin: target.projectKey ?? null,
        });
        if (opened || leftCloudTab()) return true;
        // A failed open says so, with a Retry. A window that had no project
        // (one opened for this chat, or an empty one) stays on the
        // repository's DAEX Cloud tab; one that showed a project shows it
        // again, without the DAEX Cloud tab this open added.
        showSavedCopyFailure(sessionId);
        const store = useAppStore.getState();
        const dropAddedTab = () => {
          if (cloudTabWasOpen) return;
          store.setOpenRemoteProjectTabs((tabs) => tabs.filter((entry) => entry.key !== cloudTabKey));
          store.evictProjectState(cloudTabKey);
        };
        if (previous?.kind === "local") {
          void store.switchProjectToPath(previous.rootPath).then(dropAddedTab, () => undefined);
        } else if (previous) {
          void store.switchRemoteProject(previous.targetId, previous.projectId).then(dropAddedTab, () => undefined);
        }
        return true;
      }
      showToast(target.reason === "removed"
        ? { tone: "info", title: `${target.name?.trim() || "This project"} was removed from ${BRAND.NAME}.` }
        : { tone: "info", title: `This project isn't in your ${BRAND.NAME} account.` });
      return true;
    }

    if (target.kind === "automation-run") {
      // The Automations page finds the rule on whichever machine lists it and
      // opens its History on the run.
      const params = new URLSearchParams({ rule: target.ruleId, run: target.runId });
      navigate(`/automations?${params.toString()}`);
      return true;
    }

    if (target.kind === "lane-share") {
      // An invite link. A share I already accepted opens where it belongs (my
      // project's Work tab when I have the repository); anything else opens
      // the share's own page (sign in, accept, or not this account's).
      void openLaneShareByGrantId(target.grantId, navigate);
      return true;
    }

    if (target.kind === "open-place") {
      // Only a chat chip sends this (the protocol handler refuses `open`).
      const place = openPlaceById(target.place);
      if (!place) return false;
      if (place.target.kind === "connections") openConnectionsPanel(place.target.tab);
      else navigate(place.target.route);
      return true;
    }

    if (target.kind === "lane") {
      // An owned link was routed to this window because it holds the lane's
      // project, which may have just opened.
      const requestProjectKey = useAppStore.getState().projectBinding?.key ?? null;
      const lane = target.ownership && !options.forceLocal
        ? await waitForLane(() => localLane(target.laneId, target.machineId))
        : localLane(target.laneId, target.machineId);
      if (superseded()) return true;
      if (requestProjectKey != null && (useAppStore.getState().projectBinding?.key ?? null) !== requestProjectKey) {
        return true;
      }
      const laneMachineId = lane || options.forceLocal ? null : await otherMachineIdForLane(target.laneId, target.machineId, allowedOwnerMachines);
      if (superseded()) return true;
      if (requestProjectKey != null && (useAppStore.getState().projectBinding?.key ?? null) !== requestProjectKey) {
        return true;
      }
      if (laneMachineId) {
        // Lanes selects a lane on another machine from `?laneId&machineId`.
        navigate(openLaneOnMachinePath(target.laneId, laneMachineId, target.sessionId));
        return true;
      }
      if (!lane && !options.forceLocal && !options.suppressUnresolved && await isCloudLaneKeptWithoutComputer(target.laneId)) {
        if (superseded()) return true;
        if (requestProjectKey != null && (useAppStore.getState().projectBinding?.key ?? null) !== requestProjectKey) {
          return true;
        }
        // An ADE Cloud lane whose computer is gone: the account keeps it,
        // with New computer and Delete, never "a lane from another computer".
        // As a settings link does: leave the new-tab page, and with no
        // project open, show Settings on its own.
        const shell = useAppStore.getState();
        shell.cancelNewTab();
        if (!shell.project?.rootPath) shell.setStandaloneSettingsOpen(true);
        navigate(cloudKeptLaneSettingsPath(target.laneId));
        return true;
      }
      if (!lane && !options.forceLocal && mayWaitForOtherMachines) {
        const envelopeRepo = target.envelope?.repoOwner && target.envelope?.repoName
          ? `github.com/${target.envelope.repoOwner}/${target.envelope.repoName}`
          : null;
        const activeRepo = envelopeRepo ? null : await resolveActiveProjectRepo();
        if (superseded() || (requestProjectKey != null && (useAppStore.getState().projectBinding?.key ?? null) !== requestProjectKey)) return true;
        const activeOrigin = envelopeRepo ?? (activeRepo ? `github.com/${activeRepo.owner}/${activeRepo.repo}` : null);
        const autoConnect = await connectOnlineUnconnectedMachinesForTarget({
          laneId: target.laneId,
          accountMachineKey: target.ownership?.accountMachineKey ?? null,
          repoOrigin: activeOrigin,
          signal: dispatchAbort.signal,
        });
        if (superseded() || (requestProjectKey != null && (useAppStore.getState().projectBinding?.key ?? null) !== requestProjectKey)) return true;
        if (autoConnect.kind === "connected") {
          const allowedMachines = autoConnect.targetIds.length > 0
            ? [...autoConnect.targetIds, ...autoConnect.machineKeys]
            : autoConnect.machineKeys;
          const connectedMachineId = await otherMachineIdForLane(target.laneId, target.machineId, allowedMachines);
          if (superseded() || (requestProjectKey != null && (useAppStore.getState().projectBinding?.key ?? null) !== requestProjectKey)) return true;
          if (connectedMachineId) {
            navigate(openLaneOnMachinePath(target.laneId, connectedMachineId, target.sessionId));
            return true;
          }
        }
      }
      if (!lane && !options.forceLocal) {
        const handled = await resolvePortableFallback("lane", target, options, cancelledForProject);
        if (superseded() || (requestProjectKey != null && (useAppStore.getState().projectBinding?.key ?? null) !== requestProjectKey)) return true;
        if (handled) return true;
      }
      navigate(openLaneInLanesTabPath(target.laneId, target.sessionId));
      return true;
    }

    if (target.kind === "pr") {
      navigate(`/prs${buildPrsRouteSearch({
        activeTab: "normal",
        selectedPrId: target.prId ?? null,
        selectedPrNumber: target.prNumber ?? null,
        selectedLaneId: target.laneId ?? null,
        repoOwner: target.repoOwner ?? null,
        repoName: target.repoName ?? null,
        detailTab: target.detailTab ?? null,
      })}`);
      return true;
    }

    if (target.kind === "branch") {
      // The lane goes in the branch's own repository, never in the project
      // that happens to be in front.
      if (!options.forceLocal && options.suppressUnresolved) {
        const activeRepo = await resolveActiveProjectRepo();
        if (superseded()) return true;
        if (!githubRepoSlugsEqual(activeRepo, { owner: target.repoOwner, repo: target.repoName })) return false;
      } else if (await resolvePortableFallback("branch", target, options, cancelledForProject)) {
        return true;
      }
      setInboundTarget(branchLinkTarget(target));
      return true;
    }

    if (target.kind === "linear-issue") {
      // Where you are: in the Work tools pane when a chat is on screen (an
      // `ade://linear-issue` chip in a transcript lands here too), otherwise
      // the issue sheet over the current page.
      const ref = linearIssueRef(target.issueIdentifier);
      if (ref) openIssueRef({ ref, branch: target.branch ?? null, source: "deeplink" });
      return true;
    }

    if (target.kind === "files-external") {
      const params = new URLSearchParams();
      params.set("externalPath", target.path);
      params.set("externalOpen", String(Date.now()));
      navigate(`/files?${params.toString()}`);
      return true;
    }

    if (target.kind === "route") {
      navigate(target.route.startsWith("/") ? target.route : `/${target.route}`);
      return true;
    }

    return false;
  }, [navigate, onOtherMachineWait, openAdeCloudTabForLink, readOtherMachinesNow, refreshLanes, resolveActiveProjectRepo, resolvePortableFallback]);

  // The modal's post-switch retry loop must always call the LATEST dispatcher
  // (fresh lanes/project), not the instance captured when the card rendered.
  const dispatchTargetRef = React.useRef(dispatchTarget);
  dispatchTargetRef.current = dispatchTarget;
  const dispatchLatest = React.useCallback(
    (target: AppNavigationTarget, options?: InboundDeeplinkDispatchOptions) =>
      dispatchTargetRef.current(target, options),
    [],
  );

  React.useEffect(() => {
    const onSearchResult = window.ade?.app?.onOpenSearchResult;
    if (!isAdeAvailable(onSearchResult)) return;
    return onSearchResult(async (request, onRetire) => {
      const controller = new AbortController();
      onRetire(() => controller.abort());
      const seqAtArrival = navigationSeqRef.current;
      if (lastProjectBindingKeyRef.current == null) linkAwaitsFirstBindingRef.current = true;
      const ready = await waitForSearchProject(request.pin, controller.signal);
      if (!useAppStore.getState().projectBinding) linkAwaitsFirstBindingRef.current = false;
      if (!ready || controller.signal.aborted || navigationSeqRef.current !== seqAtArrival) return false;
      return landSearchResult(request, (target) => dispatchLatest(target, { forceLocal: true }));
    });
  }, [dispatchLatest]);

  React.useEffect(() => {
    const onNavigate = window.ade?.app?.onNavigate;
    if (!onNavigate) return;
    return onNavigate((request: AppNavigationRequest) => {
      // A DAEX link (from the OS, a chat or the phone; `protocolHandler.ts`
      // tags those `deeplink:*`) that landed on its target. A notification's
      // own jump is not a link someone opened.
      const isLink = request.source?.startsWith("deeplink:") === true;
      const openedAt = Date.now() - Math.max(0, request.heldMs ?? 0);
      const target = targetAfterHold(request.target, Date.now() - openedAt);
      const seqAtArrival = navigationSeqRef.current;
      if (namesOwner(target) && lastProjectBindingKeyRef.current == null) linkAwaitsFirstBindingRef.current = true;
      void whenWindowBoundFor(target).then(() => {
        // No project came: a later one the person picks is theirs.
        if (!useAppStore.getState().projectBinding) linkAwaitsFirstBindingRef.current = false;
        // The person went elsewhere while the window waited for its project.
        if (navigationSeqRef.current !== seqAtArrival) return false;
        return dispatchLatest(targetAfterHold(target, Date.now() - openedAt), { callOpenedAtMs: openedAt });
      }).then((landed) => {
        if (landed && isLink) markFoundHere("deep-links");
      });
    });
  }, [dispatchLatest]);

  // A link whose open waits on the account for more than a second says so.
  React.useEffect(() => {
    const onPending = window.ade?.app?.onNavigationPending;
    if (!onPending) return;
    return onPending(({ id, pending }) => {
      // Main takes it down when the read ends (each read is capped at 6 s); the
      // timeout only keeps a lost "done" from leaving it up.
      if (pending) showToast({ id, title: "Opening…", tone: "info", busy: true, durationMs: 20_000 });
      else dismissToast(id);
    });
  }, []);

  // A link from outside that could not open says why here, with the step
  // that fixes it (the raw cause goes in the error's report, unless the
  // person settled it, as with a computer they deleted).
  React.useEffect(() => {
    const onFailed = window.ade?.app?.onNavigationFailed;
    if (!onFailed) return;
    const showFailure = (copy: AppNavigationFailure): void => {
      const step = copy.detail.split("\n\n").pop()?.trim();
      const item = copy.retryAttentionItem;
      const id = item ? `attention-open-failed:${item.id}` : undefined;
      showToast({
        ...(id ? { id } : {}),
        tone: "error",
        title: copy.title,
        message: step && step !== copy.message ? `${copy.message} ${step}` : copy.message,
        // An Activity open that failed in this window: the sentence stays, with a Retry of the same open.
        durationMs: item ? 0 : READABLE_TOAST_DURATION_MS,
        ...(item && id ? {
          actions: [{
            label: "Retry",
            onClick: () => {
              dismissToast(id);
              // A retry that fails in this window sends its notice here again; one that couldn't start says so.
              void window.ade?.attention?.openItem?.(item).catch((error: unknown) => {
                showFailure({ ...copy, message: error instanceof Error && error.message ? error.message : copy.message, detail: "" });
              });
            },
          }],
        } : {}),
        ...(copy.expected ? { report: false as const } : {}),
      });
    };
    return onFailed(showFailure);
  }, []);

  // In-app `ade://` deeplinks (e.g. evidence artifact refs) dispatched from any
  // renderer surface route through the same internal navigation as inbound
  // OS/CLI deeplinks, instead of the external-URL IPC (which rejects non-http(s)
  // schemes and silently drops the click). External http(s)/file URLs never
  // reach here — their callers keep the built-in browser path.
  React.useEffect(() => {
    // A link someone clicked that landed is the deep-link feature at work.
    const openLink = (target: AppNavigationTarget) => dispatchLatest(target).then((landed) => {
      if (landed) markFoundHere("deep-links");
    });
    const onOpenDeeplink = (event: Event) => {
      const url = (event as CustomEvent<OpenDeeplinkDetail>).detail?.url;
      if (!url) return;
      const parsed = parseDeeplink(url);
      if (!parsed.ok) {
        // In-app link clicks come here instead of a browser, so a broken one says so.
        showToast({
          id: "deeplink-unreadable",
          tone: "error",
          title: `${BRAND.NAME} can't read this link`,
          message: "Ask for a new link, or update DAEX.",
          report: false,
        });
        return;
      }
      const target = deeplinkToNavigationTarget(parsed.target);
      // A link that names an account project goes through main too: main
      // reads the account list and picks the copy (L33). So does a chat link
      // that names only its computer: main asks that computer for the project.
      if (!deeplinkNamesItsPlace(parsed.target)) {
        void openLink(target);
        return;
      }
      // Preserve explicit ownership when falling back locally so machine
      // selection still honors the link's `accountMachineKey`.
      const handOff = window.ade?.app?.openOwnedDeeplink;
      if (!handOff) {
        void openLink(target);
        return;
      }
      void handOff(url)
        .then((accepted) => {
          if (!accepted) void openLink(target);
        })
        .catch(() => openLink(target));
    };
    window.addEventListener(ADE_OPEN_DEEPLINK_EVENT, onOpenDeeplink);
    return () => window.removeEventListener(ADE_OPEN_DEEPLINK_EVENT, onOpenDeeplink);
  }, [dispatchLatest]);

  // Structured in-app navigation (`ade_card.navTarget`). Same dispatcher as the
  // deeplink path above — it just skips the URL round-trip, because the emitter
  // already produced an `AppNavigationTarget`.
  React.useEffect(() => {
    const onNavigateTarget = (event: Event) => {
      const target = (event as CustomEvent<NavigateTargetDetail>).detail?.target;
      if (!target) return;
      void dispatchLatest(target);
    };
    window.addEventListener(ADE_NAVIGATE_TARGET_EVENT, onNavigateTarget);
    return () => window.removeEventListener(ADE_NAVIGATE_TARGET_EVENT, onNavigateTarget);
  }, [dispatchLatest]);

  const lookupSync = otherMachineLookups > 0 ? <CrossMachineLookupSync /> : null;
  React.useEffect(() => {
    if (proof && proof.pin.key !== projectBinding?.key) setProof(null);
  }, [proof, projectBinding?.key]);
  if (proof && proof.pin.key === projectBinding?.key) {
    return (
      <React.Suspense fallback={null}>
        <SearchProofDialog id={proof.id} pin={proof.pin} close={() => setProof(null)} />
      </React.Suspense>
    );
  }
  if (!inbound) return lookupSync;
  return (
    <>
      {lookupSync}
      <React.Suspense fallback={null}>
        <InboundDeeplinkModal
          key={inbound.id}
          target={inbound.target}
          lanes={lanes}
          onClose={() => setInbound((now) => (now === inbound ? null : now))}
          onDispatchTarget={dispatchLatest}
          projectOpen={Boolean(project?.rootPath)}
          onLaneOpened={(laneId) => {
            const params = new URLSearchParams({ laneId });
            void refreshLanes({ includeStatus: false })
              .catch(() => undefined)
              .finally(() => navigate(`/lanes?${params.toString()}`));
          }}
        />
      </React.Suspense>
    </>
  );
}

function BrowserHashRouteBridge() {
  const navigate = useNavigate();

  React.useEffect(() => {
    const normalizeHashRoute = (hash: string): string | null => {
      if (!hash.startsWith("#/")) return null;
      try {
        const raw = hash.slice(1);
        if (!raw.startsWith("/") || raw.startsWith("//") || raw.includes("\0")) return null;
        const queryIndex = raw.indexOf("?");
        const fragmentIndex = raw.indexOf("#");
        const suffixIndex = [queryIndex, fragmentIndex].filter((index) => index >= 0).sort((a, b) => a - b)[0] ?? raw.length;
        const pathname = raw.slice(0, suffixIndex);
        const suffix = raw.slice(suffixIndex);
        const segments = pathname.split("/").filter(Boolean);
        if (segments.some((segment) => {
          const decoded = decodeURIComponent(segment);
          return decoded === "." || decoded === "..";
        })) {
          return null;
        }
        return `/${segments.join("/")}${suffix}`;
      } catch {
        return null;
      }
    };

    const syncHashRoute = () => {
      const route = normalizeHashRoute(window.location.hash);
      if (!route) return;
      navigate(route, { replace: true });
    };
    syncHashRoute();
    window.addEventListener("hashchange", syncHashRoute);
    return () => window.removeEventListener("hashchange", syncHashRoute);
  }, [navigate]);

  return null;
}

function OnboardingGuidedHelpHosts({ replayRequested }: { replayRequested: boolean }) {
  // Keep account-wide onboarding/tips/budget sync mounted even while the lazy
  // tour and hint overlays are unloaded or after the tour finishes.
  useOnboardingSync();
  const progress = React.useSyncExternalStore(subscribeOnboardingProgress, readOnboardingProgress);
  const tourOpen = isTourOpen(progress);
  const hintOpen = ONBOARDING_HINT_IDS.some((id) => isHintOpen(id, progress));
  // Latch once activated in this session so a host never unmounts mid-animation
  // (e.g. when a hint's 3rd appearance marks it shown while its cursor is open).
  const [tourMounted, setTourMounted] = React.useState(tourOpen);
  const [hintMounted, setHintMounted] = React.useState(hintOpen);
  React.useEffect(() => {
    if (tourOpen) setTourMounted(true);
  }, [tourOpen]);
  React.useEffect(() => {
    if (hintOpen) setHintMounted(true);
  }, [hintOpen]);
  const tour = tourMounted || tourOpen ? (
    <React.Suspense fallback={null}>
      <OnboardingTourHost />
    </React.Suspense>
  ) : null;
  return (
    <>
      {replayRequested || !isWebClientMode() ? tour : (
        <SilentErrorBoundary name="onboarding_tour_host">{tour}</SilentErrorBoundary>
      )}
      {hintMounted || hintOpen ? (
        <SilentErrorBoundary name="onboarding_hint_host">
          <React.Suspense fallback={null}>
            <OnboardingHintHost />
          </React.Suspense>
        </SilentErrorBoundary>
      ) : null}
    </>
  );
}

type OnboardingReplay = "before-mount" | "after-mount" | null;

/**
 * Defers non-urgent boot overlay hosts (onboarding, clipboard deeplink,
 * tips/toasts, trust prompts) until after the initial composer paint & opening
 * keystrokes settle so cold launch never fetches or hydrates secondary lazy
 * chunks during the first interactive frame. Immediately flushes if a user
 * triggers an early onboarding replay before the idle window completes.
 */
function PostBootIdleOverlays({
  children,
}: {
  children: (replay: OnboardingReplay, idleOnboardingReady: boolean, onOnboardingMounted: () => void) => React.ReactNode;
}) {
  const idleReady = useAfterIdleAndTyping(POST_BOOT_IDLE_OPTIONS);
  const [replay, setReplay] = React.useState<OnboardingReplay>(null);
  const [idleOnboardingReady, setIdleOnboardingReady] = React.useState(false);
  const onboardingMountedRef = React.useRef(false);
  const handleOnboardingMounted = React.useCallback(() => {
    onboardingMountedRef.current = true;
  }, []);
  const ready = idleReady || replay !== null;
  React.useEffect(() => {
    if (!idleReady || replay || idleOnboardingReady) return undefined;
    let cancelled = false;
    // Mirror AnnouncementsHostLoader: a failed idle download on hosted web
    // stays unmounted with zero reset, while an explicit "Show me around again"
    // request still mounts the host and uses normal chunk recovery.
    if (isWebClientMode()) {
      void preloadOnboardingBootstrap().then(() => {
        if (!cancelled) setIdleOnboardingReady(true);
      }, () => undefined);
    } else {
      setIdleOnboardingReady(true);
    }
    return () => {
      cancelled = true;
    };
  }, [idleOnboardingReady, idleReady, replay]);
  React.useEffect(() => {
    // A manual replay makes the tour a foreground request, even if its idle
    // load failed. A mounted bootstrap already handles the event itself.
    const onReplay = () => {
      setReplay(onboardingMountedRef.current ? "after-mount" : "before-mount");
    };
    window.addEventListener(ADE_WELCOME_VIDEO_REPLAY_EVENT, onReplay, { once: true });
    return () => window.removeEventListener(ADE_WELCOME_VIDEO_REPLAY_EVENT, onReplay);
  }, []);
  if (!ready) return null;
  return <>{children(replay, idleOnboardingReady, handleOnboardingMounted)}</>;
}

// A returning desktop window already has the gate decision from main.
// The hosted client always checks its session, even with a resolved preload.
function LaunchGate({ children }: { children: React.ReactNode }) {
  if (!isWebClientMode() && window.ade.app.initialLaunchGateResolved) return children;
  // Only hosted web preloads LaunchGate before mounting App; desktop keeps a
  // single Suspense/PendingLaunchGate tree so opening the first project never
  // swaps element types and remounts the app.
  const Resolved = isWebClientMode() ? resolvedLaunchGate : null;
  if (Resolved) return React.createElement(Resolved, null, children);
  return (
    <React.Suspense fallback={RouteLoadingFallback}>
      <PendingLaunchGate>{children}</PendingLaunchGate>
    </React.Suspense>
  );
}

export function App() {
  React.useEffect(() => globalVoiceRecorder.connect(), []);
  React.useEffect(() => holdAgentBrowserOpens(), []);
  const projectRoot = useAppStore(selectActiveProjectRoot);

  // Account-scoped preferences follow the signed-in account between machines.
  // Mounted here, once, because it binds the ROOT store: a project-scoped mount
  // would hydrate one window and leave the next stale.
  useAccountSettingsSync();
  // Home layouts across windows, and when main may watch the clipboard.
  useHomeAppEffects();

  React.useEffect(() => {
    const w = window as Window & { __ADE_GET_DIRTY_FILE_TEXT__?: (p: string) => string | undefined };
    w.__ADE_GET_DIRTY_FILE_TEXT__ = (absPath: string) => getDirtyFileTextForWindow(absPath);
    return () => {
      delete w.__ADE_GET_DIRTY_FILE_TEXT__;
    };
  }, []);

  React.useEffect(() => {
    // Warm AI provider discovery after initial paint/focus settles so cold
    // launch never contends with composer mount or opening keystrokes.
    return scheduleAfterIdleAndTyping(() => {
      void getAiStatusCached({ projectRoot: projectRoot ?? null }).catch(() => undefined);
    }, {
      minDelayMs: 300,
      idleTimeoutMs: 600,
      maxWaitMs: 2_000,
    });
  }, [projectRoot]);

  React.useEffect(() => {
    if (isWebClientMode()) return undefined;
    // Give cold-brain launches enough time to mount the interactive composer
    // before falling back (still bounded below main's 3 s reveal hard cap).
    return scheduleDesktopWindowReadyFallback(2_400);
  }, []);

  // A launch that can reopen a folder's Work view (saved project info) loads
  // the Work page while the launch gate and the window session are read,
  // rather than after them.
  React.useEffect(() => {
    if (isWebClientMode() || !hasKnownProjectInfo()) return;
    void preloadTerminalsPage().catch(() => undefined);
  }, []);

  return (
    // Interface, theme, reduce-motion and the OS colour scheme come from
    // AppearanceRoot, which the hosted sign-in screen mounts too.
    <AppearanceRoot>
    {/* A build below the owner's minimum: the whole window, signed in or not. */}
    <UpdateRequiredGate />
    <LaunchGate>
      <Router>
        <div
          className={cn(
            "h-full bg-bg text-fg font-sans antialiased ade-app-selection",
          )}
        >
          {/* Switches the whole look at the times set in Appearance › Schedule. */}
          <AppearanceScheduleHost />
          <AppNavigationBridge />
          <CrossRepoPrBanner />
          {usesBrowserRouter ? <BrowserHashRouteBridge /> : null}
          <Routes>
            <Route path="/startup" element={<Navigate to="/work" replace />} />
            <Route path="*" element={<ShellLayout />} />
          </Routes>
          {/* The one host for confirmDialog / promptDialog (ui/dialog). */}
          <DialogHost />
          <SponsoredWhyModalHost />
          {/* "What's new" pages: once per computer, inside a project, after onboarding. Suppressed in the public marketing demo. */}
          {import.meta.env.MODE !== "demo" ? <AnnouncementsHostLoader /> : null}
          {/* Immediately available modal & event-listener hosts (Spotlight, Quit, Tips, Shares, Delete events). */}
          <React.Suspense fallback={null}>
            {import.meta.env.MODE !== "demo" ? <AdeTipsDialogHost /> : null}
            <SilentErrorBoundary name="spotlight_host">
              <React.Suspense fallback={null}>
                <SpotlightHost />
              </React.Suspense>
            </SilentErrorBoundary>
            <LaneShareSheetHost />
            <HarnessArtifactPreviewHost />
            <CopyToResourceDialogHost />
            {import.meta.env.MODE !== "demo" ? <InviteFriendsDialogHost /> : null}
            {/* The invite held at sign-in, entered once the account is signed in. */}
            {import.meta.env.MODE !== "demo" ? (
              <SilentErrorBoundary name="pending_invite_redeemer">
                <React.Suspense fallback={null}>
                  <PendingInviteRedeemer />
                </React.Suspense>
              </SilentErrorBoundary>
            ) : null}
            {!isWebClientMode() ? (
              <>
                <BrowserAgentAccessPromptHost />
                <CloudExternalApprovalHost />
                <QuitPromptHost />
                <LeftoverWorktreeDialogHost />
              </>
            ) : null}
          </React.Suspense>
          {/* Secondary background overlays & onboarding hosts: mount after first paint settles. */}
          <PostBootIdleOverlays>
            {(replay, idleOnboardingReady, onOnboardingMounted) => (
              <>
                {replay === "before-mount" || idleOnboardingReady ? (
                  replay === "before-mount" ? (
                    <React.Suspense fallback={null}>
                      <OnboardingBootstrap
                        autoReplay
                        onReplayListenerReady={onOnboardingMounted}
                      />
                    </React.Suspense>
                  ) : (
                    <SilentErrorBoundary name="onboarding_bootstrap">
                      <React.Suspense fallback={null}>
                        <OnboardingBootstrap
                          autoReplay={false}
                          onReplayListenerReady={onOnboardingMounted}
                        />
                      </React.Suspense>
                    </SilentErrorBoundary>
                  )
                ) : null}
                {!isWebClientMode() && import.meta.env.MODE !== "demo" ? (
                  <SilentErrorBoundary name="clipboard_deeplink_banner">
                    <React.Suspense fallback={null}>
                      <ClipboardDeeplinkBanner />
                    </React.Suspense>
                  </SilentErrorBoundary>
                ) : null}
                {import.meta.env.MODE !== "demo" ? (
                  <SilentErrorBoundary name="found_feature_toasts">
                    <React.Suspense fallback={null}>
                      <FoundFeatureToastHost />
                    </React.Suspense>
                  </SilentErrorBoundary>
                ) : null}
                {import.meta.env.MODE !== "demo" ? <OnboardingGuidedHelpHosts replayRequested={replay !== null} /> : null}
                {!isWebClientMode() ? (
                  <React.Suspense fallback={null}>
                    <GitFolderTrustPromptHost />
                  </React.Suspense>
                ) : null}
              </>
            )}
          </PostBootIdleOverlays>
        </div>
      </Router>
    </LaunchGate>
    </AppearanceRoot>
  );
}
