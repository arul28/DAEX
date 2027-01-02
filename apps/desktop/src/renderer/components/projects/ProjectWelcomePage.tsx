import { useStreamerMode } from "../../lib/streamerMode";
import { sameRepositoryNow } from "../../state/accountProjectListStore";
import { isRestingAdeCloudMachine } from "../../state/adeCloudLaneIndex";
import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from "react";
import { useLaneShareHomeRows } from "../laneShare/guest/LaneShareHomeRows";
import { useNavigate } from "react-router-dom";
import { BROWSER_TAB_ROUTE, browserTabAvailable } from "../browser/browserTab";
import { HomeAppButton, openMusicApp } from "../music/musicApps";
import { musicTabAvailable } from "../music/musicTab";
import {
  AppWindow,
  ArrowUpRight,
  ChatCenteredText,
  ChatCircleDots,
  Desktop,
  Eye,
  FolderOpen,
  GitMerge,
  Globe,
  Laptop,
  MusicNotes,
  Plus,
  SlidersHorizontal,
  SquaresFour,
  Trash,
} from "@phosphor-icons/react";
import { HelpMenu } from "../onboarding/HelpMenu";
import { cloneTargetFor, projectMenuSections } from "./projectMenuEntries";
import {
  ContextMenu,
  type ContextMenuEntry,
  type ContextMenuState,
} from "../ui/ContextMenu";
import type { ProjectIconDialogTarget } from "./ProjectIconDialog";
import type { CloneLocallyTarget } from "./CloneLocallyDialog";
import { openProjectCopy } from "./AddProjectForm";
import { refreshAccountProjectList } from "../../state/accountProjectListClient";
import { useAddProjectRequest, type AddProjectIntent, type AddProjectRequest, type ChosenProject } from "../../state/addProjectRequest";
import { isSupersededRemoteOpenError, useAppStore } from "../../state/appStore";
import { normalizeGitRemoteIdentity } from "../../../shared/crossMachineHandoff";
import { WorkToolPickerBackdrop } from "../terminals/WorkToolPickerBackdrop";
import { ChatSceneBackdrop } from "../personalChats/ChatSceneBackdrop";
import { DEFAULT_SCENE_PREFERENCES, isWebDefaultScene } from "../../scene/scenePreferences";
import { COLORS } from "../lanes/laneDesignTokens";
import { webStoppedTabCopies } from "../app/webResumeOwnedTabs";
import { Banner, type NoticeAction } from "../ui/notice";
import {
  ACCOUNT_MACHINE_TARGET_PREFIX,
  recentProjectLocationKey,
  localBindingFromRecent,
  remoteBindingFromRecent,
  type RecentProjectGroup,
} from "../app/projectTabGrouping";
import { isWebClientMode } from "../../lib/webClientMode";
import { useOptionalWebWorkspace, useWebMachines } from "../../webclient/workspace/WebWorkspaceContext";
import type { FederatedWebAdapter } from "../../webclient/adapter/federated";
import { webRecentProjects } from "../../webclient/workspace/webWorkspaceModel";
import { ProjectsCard } from "./ProjectWelcomeProjectsCard";
import { SamplePrompts, samplePromptsShownFor } from "../home/SamplePrompts";
import { greetingFor, HomeAction, WelcomeHero, useMachineRows } from "./ProjectWelcomeHome";
import { BotsCluster } from "../bots/BotsCluster";
import { BotsTabBadge } from "../bots/BotsTabBadge";
import { HomeWidgetGrid, useHomeGridMetrics, type WidgetRenderContext } from "../home/HomeWidgetGrid";
import { gridMetrics } from "../home/homeGridPack";
import { HomeDataContext, HomeRenderWidgetContext } from "../home/homeData";
import { homeComposerDraftStore, layoutCells, useHomeComposerDraftStore, useHomeLayoutStore } from "../home/homeLayout";
import { useHomePageWiring } from "../home/useHomePageWiring";
import {
  buildHomeProjectPickerItems,
  DEFAULT_HOME_NEW_PROJECT_SELECTION,
  defaultHomePickerSelection,
  sameProjectRow,
  type HomePickerNewItem,
  type HomePickerSelection,
} from "../home/homeProjectPickerModel";
import { isHomeSendKey } from "../home/homeSendKey";
import { useAppearanceStore } from "../../state/appearanceStore";
import { noteComposerTypingActivity, subscribeComposerTypingActivity } from "../../lib/composerTypingActivity";
import {
  clearFirstRunPreferredProject,
  FIRST_RUN_PREFERRED_PROJECT_EVENT,
  peekFirstRunPreferredProject,
  peekHomePromptHandoff,
} from "../../lib/homePromptHandoff";
import { useHomeComposerSend } from "./useHomeComposerSend";
import { arePathsEqual } from "../../lib/pathUtils";
import { basenameCrossPlatform } from "../../../shared/pathDisplay";
import { openExternalUrl } from "../../lib/openExternal";
import { openConnectionsPanel } from "../../lib/connectionsPanel";
import { useAccountStatus } from "../../lib/account";
import { AdeWordmark } from "../ui/AdeWordmark";
import { homeExpectsNoProject, homeFirstPageGroupFor, MOCK_FIRST_PAGE } from "../home/homeFirstPage";
import { useHomeChecklist } from "../home/homeChecklist";
import { HomeCardLoading, SimpleHomeCardsLoading } from "../home/HomeCardsLoading";
import type { HomeChecklistActions } from "../home/SimpleHomeCards";
import { useOpenSettingsRoute } from "../settings/useOpenSettingsRoute";
import { useSitePromptHome } from "../home/useSitePrompt";
import { useSitePromptBox } from "../../lib/sitePromptBox";
import { useBackgroundContextMenu } from "../../scene/BackgroundContextMenu";
import {
  useDirectoryUnavailableAutoRetry,
  WebZeroMachines,
  webZeroMachinesNotice,
} from "./ProjectWelcomeWebNotices";
import type {
  OpenProjectBinding,
  RecentProjectSummary,
  RemoteRuntimeConnectionSnapshot,
  RemoteRuntimeConnectionState,
} from "../../../shared/types";
import "./ProjectWelcomePage.css";
import { RECENT_PROJECTS_CHANGED_EVENT } from "../../lib/recentProjectsEvents";
import { skipDesktopFirstAccountTab, useDesktopFirstAccountTab, useHomeAccountProjects } from "./useHomeAccountProjects";
import {
  ADE_DOWNLOAD_PAGE_URL,
  DesktopDownloadCard,
  GetStartedCard,
  InstallAdeChip,
  useGetStartedState,
} from "./GetStartedCard";
import { useHasOwnComputer, useOwnWebComputers, useSureOwnWebComputer } from "../../state/ownComputers";
import { homeRowRecordScope, withHomeDisplayNames, type HomeWebComputer } from "./homeProjectRows";
import { useProjectRecords } from "../../lib/useProjectRecords";
import { useHomeRowRemoval } from "./useHomeRowRemoval";
import { requestCopiesMenu } from "./removeProjectRequest";
import { plainErrorText } from "../../lib/plainError";
import { notifyDesktopWindowReady } from "../../lib/windowReady";
import { BRAND } from "../../../shared/brand";
import { useAdeCloudEnabled } from "../../state/cloudAccess";
import { useUpstreamReaches } from "../../state/cloudAccountStore";
import { UPSTREAM_ROUTE } from "../../../shared/upstreamRoutes";
import { VERIFY_ROUTE } from "../../../shared/verify/verifyRoutes";
import { ADE_CLOUD_MACHINE_ID } from "../../../shared/adeCloudMachine";
import { useCloudAccount } from "../../state/cloudAccountStore";
import {
  captureHomeCodeImport,
  captureHomeLandingSeen,
  noteHomeFirstPage,
  captureWebNoMachineCtaClicked,
  captureWebNoMachineHomeSeen,
  type WebNoMachineHomeSurface,
} from "../home/homeAnalytics";
import { HOME_CLOUD_OPTION_ID } from "../home/homeCloudTarget";
import { UpstreamMark } from "../upstream/UpstreamMark";
import { VerifyMark } from "../verify/VerifyMark";

// Edit mode's toolbar, gallery and appearance sliders: loaded the first time
// someone customizes the page, never on the boot path.
const HomeEditTools = lazy(() => import("../home/HomeEditTools"));
const HomeComposer = lazy(() => import("../home/HomeComposer"));
// The new first page's cards: an account with projects never loads them.
const loadHomeCards = () => import("../home/SimpleHomeCards");
const SimpleHomeCards = lazy(() => loadHomeCards().then((m) => ({ default: m.SimpleHomeCards })));
const HomeChecklistCard = lazy(() => loadHomeCards().then((m) => ({ default: m.HomeChecklistCard })));
const CommandPalette = lazy(() =>
  import("../app/CommandPalette").then((m) => ({ default: m.CommandPalette })),
);
const ProjectIconDialog = lazy(() =>
  import("./ProjectIconDialog").then((m) => ({ default: m.ProjectIconDialog })),
);
const CloneLocallyDialog = lazy(() =>
  import("./CloneLocallyDialog").then((m) => ({ default: m.CloneLocallyDialog })),
);
const MergeWorktreeProjectDialog = lazy(() =>
  import("./MergeWorktreeProjectDialog").then((m) => ({ default: m.MergeWorktreeProjectDialog })),
);

function recentKey(rp: RecentProjectSummary): string {
  return recentProjectLocationKey(rp);
}

/** Whether the tab in front is still the binding an open returned (no later choice replaced it). */
function isOpenBinding(opened: OpenProjectBinding): boolean {
  return useAppStore.getState().projectBinding?.key === opened.key;
}

/** The caret in Home's prompt box (its stand-in while the box loads). */
function focusHomePrompt(): void {
  document.querySelector<HTMLElement>(".ade-home-composer [data-chat-composer-text], .ade-home-first-draft")?.focus();
}

export function ProjectWelcomePage() {
  useEffect(() => {
    notifyDesktopWindowReady();
  }, []);
  const navigate = useNavigate();
  const openSettingsRoute = useOpenSettingsRoute();
  const upstreamReaches = useUpstreamReaches();
  const verifyReaches = useAdeCloudEnabled();
  const workspace = useOptionalWebWorkspace();
  const webMode = isWebClientMode() && workspace != null;
  const switchProjectToPath = useAppStore((s) => s.switchProjectToPath);
  const switchRemoteProject = useAppStore((s) => s.switchRemoteProject);
  const project = useAppStore((s) => s.project);
  const theme = useAppStore((s) => s.theme);
  const projectBinding = useAppStore((s) => s.projectBinding);
  const cancelNewTab = useAppStore((s) => s.cancelNewTab);
  const [recentProjects, setRecentProjects] = useState<RecentProjectSummary[]>(
    [],
  );
  // The first recents read finished (or failed): Home's catalog read waits for it.
  const [recentsLoaded, setRecentsLoaded] = useState(false);
  const [projectRequest, setProjectRequest] = useState<AddProjectRequest | null>(null);
  const webTwilight = useAppearanceStore((s) => webMode && isWebDefaultScene(s.interfacePreferences.scene ?? DEFAULT_SCENE_PREFERENCES));
  const openProjectWindow = useCallback((intent: AddProjectIntent) => setProjectRequest({ intent }), []);
  const openAddProject = useCallback(() => openProjectWindow("project-add"), [openProjectWindow]);
  useAddProjectRequest(setProjectRequest);
  const [remoteSnapshot, setRemoteSnapshot] =
    useState<RemoteRuntimeConnectionSnapshot | null>(null);
  const applyRemoteSnapshot = useCallback(
    (snapshot: RemoteRuntimeConnectionSnapshot) => {
      setRemoteSnapshot((current) =>
        current && current.updatedAt > snapshot.updatedAt ? current : snapshot,
      );
    },
    [],
  );
  const [connectingKeys, setConnectingKeys] = useState<Set<string>>(
    () => new Set(),
  );
  /**
   * The one recents row being opened on the hosted client, by row key.
   *
   * Not a machine key: every row on a machine shares that machine's connection state,
   * so keying the "Reconnecting…" chrome off the machine lit up every card that
   * happened to live on it. Which repo you clicked is the thing the spinner is
   * reporting, and only the row knows that.
   */
  const [openingRowKey, setOpeningRowKey] = useState<string | null>(null);
  // A row action's failure (open, pin, forget) or a send's, with the way on when there is one.
  const [rowError, setRowErrorState] = useState<{ message: string; action?: NoticeAction } | null>(null);
  const setRowError = useCallback((message: string | null, action?: NoticeAction) => {
    setRowErrorState(message == null ? null : { message, ...(action ? { action } : {}) });
  }, []);
  // A failed recents read must not look like "no projects yet".
  const [recentListError, setRecentListError] = useState<string | null>(null);
  // Kept apart from both: a hosted directory retry fails precisely when the
  // recents list has no rows, which is when the other banners are least useful.
  const [directoryRetryError, setDirectoryRetryError] = useState<string | null>(
    null,
  );
  const [mergeTarget, setMergeTarget] = useState<RecentProjectSummary | null>(
    null,
  );
  const [isDragOver, setIsDragOver] = useState(false);
  const listRef = useRef<HTMLDivElement | null>(null);
  const pageRef = useRef<HTMLDivElement | null>(null);
  // The side column folds into a tabbed strip when the page itself is narrow
  // (the page can sit in a pane, so this is the page's width, not the window's).
  const [narrow, setNarrow] = useState(false);
  // The grid's width: as many columns as the page holds (homeGridPack), so
  // the hero lines up with the grid at every window size.
  const [gridWidth, setGridWidth] = useState<number | null>(null);
  useEffect(() => {
    // Measure the page, not the body: the body narrows itself in the
    // one-column layout, which would latch this state on.
    const element = pageRef.current;
    if (!element || typeof ResizeObserver === "undefined") return undefined;
    const observer = new ResizeObserver((entries) => {
      const width = entries[0]?.contentRect.width ?? element.clientWidth;
      setNarrow(width < 880);
      setGridWidth(gridMetrics(Math.max(0, width - 40), 0).width);
    });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  // The width the grid actually packed to (fewer, centred columns on a wide
  // window), so the hero's buttons end where the cards end.
  const packedGridWidth = useHomeGridMetrics((s) => s.packedWidth);
  const { mode: homeMode, leaveFocus } = useSitePromptHome(useHomeLayoutStore((s) => s.layout.mode));
  const homeItems = useHomeLayoutStore((s) => s.layout.items);
  const switchChatDashboard = useHomeLayoutStore((s) => s.switchChatDashboard);
  const editingHome = useHomeLayoutStore((s) => s.editing);
  const hiddenApps = useHomeLayoutStore((s) => s.layout.hiddenApps);
  const setEditingHome = useHomeLayoutStore((s) => s.setEditing);
  const homeAppearance = useHomeLayoutStore((s) => s.layout.appearance);
  const homeContainerRef = useRef<HTMLDivElement | null>(null);
  const typingQuietTimerRef = useRef<number | null>(null);
  const clearTypingQuiet = useCallback(() => {
    if (typingQuietTimerRef.current != null) {
      window.clearTimeout(typingQuietTimerRef.current);
      typingQuietTimerRef.current = null;
    }
    if (homeContainerRef.current) delete homeContainerRef.current.dataset.typingQuiet;
  }, []);
  useEffect(() => {
    if (homeMode !== "hybrid" || editingHome) {
      clearTypingQuiet();
      return undefined;
    }
    const unsubscribe = subscribeComposerTypingActivity(() => {
      if (!homeContainerRef.current) return;
      homeContainerRef.current.dataset.typingQuiet = "true";
      if (typingQuietTimerRef.current != null) window.clearTimeout(typingQuietTimerRef.current);
      typingQuietTimerRef.current = window.setTimeout(clearTypingQuiet, 1_650);
    });
    return () => {
      unsubscribe();
      clearTypingQuiet();
    };
  }, [clearTypingQuiet, editingHome, homeMode]);
  const { status: accountStatus, loading: accountStatusLoading } = useAccountStatus();
  const cloudAccount = useCloudAccount(true);
  const firstName = !useStreamerMode() && accountStatus.signedIn ? accountStatus.name?.trim().split(/\s+/)[0] || null : null;
  useEffect(() => {
    if (!editingHome) return undefined;
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape" && !event.defaultPrevented) setEditingHome(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [editingHome, setEditingHome]);
  useEffect(() => () => setEditingHome(false), [setEditingHome]);
  const dragDepthRef = useRef(0);

  const recentReadRef = useRef(0);
  const loadRecentProjects = useCallback(() => {
    const request = ++recentReadRef.current;
    window.ade.project
      .listRecent()
      .then((rows) => {
        if (recentReadRef.current !== request) return;
        setRecentProjects(rows);
        setRecentListError(null);
        setRecentsLoaded(true);
      })
      .catch((error: unknown) => {
        if (recentReadRef.current !== request) return;
        setRecentListError(plainErrorText(error, `${BRAND.NAME} couldn't read your recent projects.`));
        setRecentsLoaded(true);
      });
  }, []);

  useEffect(() => {
    if (webMode) return;
    loadRecentProjects();
    // First-run setup can add projects while Home is already showing (a
    // replay from the help menu).
    window.addEventListener(RECENT_PROJECTS_CHANGED_EVENT, loadRecentProjects);
    return () => window.removeEventListener(RECENT_PROJECTS_CHANGED_EVENT, loadRecentProjects);
  }, [webMode, loadRecentProjects]);

  useEffect(() => {
    if (webMode) return;
    const remoteRuntime = window.ade.remoteRuntime;
    if (!remoteRuntime?.getConnectionSnapshot) return;
    let cancelled = false;
    void remoteRuntime
      .getConnectionSnapshot()
      .then((snapshot) => {
        if (!cancelled) applyRemoteSnapshot(snapshot);
      })
      .catch(() => {});
    const unsubscribe =
      remoteRuntime.onConnectionSnapshotChanged?.((snapshot) => {
        if (!cancelled) applyRemoteSnapshot(snapshot);
      }) ?? (() => {});
    return () => {
      cancelled = true;
      unsubscribe();
    };
  }, [applyRemoteSnapshot, webMode]);

  // Live connection state per remote target, used to pick the dot color and
  // decide whether a remote row needs a reconnect before opening.
  const connectionByTarget = useMemo(() => {
    const map = new Map<string, RemoteRuntimeConnectionState>();
    for (const connection of remoteSnapshot?.connections ?? []) {
      map.set(connection.target.id, connection.state);
    }
    return map;
  }, [remoteSnapshot]);

  // ---------------------------------------------------------------------
  // Hosted client: recents are the union of every machine's project catalog,
  // live where a session exists and cached everywhere else, so the list paints
  // before the first relay dial and fills in as machines come up.
  // ---------------------------------------------------------------------
  const webMachines = useWebMachines();
  const machineRows = useMachineRows(webMode, remoteSnapshot, webMachines);
  const machinesOnline = machineRows.filter((row) => row.dot === "online").length;
  const webMachineByKey = useMemo(
    () => new Map(webMachines.map((machine) => [machine.key, machine])),
    [webMachines],
  );
  // The same machines by account machine key, the key the account's project
  // list names a copy's computer by.
  const webMachineByAccountKey = useMemo(
    () => new Map(webMachines.flatMap((machine) => (
      machine.accountMachine?.machineKey ? [[machine.accountMachine.machineKey, machine] as const] : []
    ))),
    [webMachines],
  );
  const webRecents = useMemo(() => webRecentProjects(webMachines), [webMachines]);
  // The computers as Home's list reads them on the web: by account machine
  // key (the account list's name for a computer), and by web machine row key
  // and browser environment id (a catalog row's and a connection's names).
  const { webComputers, webComputersByKey } = useMemo(() => {
    const byAccount = new Map<string, HomeWebComputer>();
    const byKey = new Map<string, HomeWebComputer>();
    for (const machine of webMachines) {
      const computer: HomeWebComputer = {
        key: machine.key,
        name: machine.name,
        live: machine.status === "live",
        reachable: machine.status === "live" || machine.status === "available" || machine.status === "connecting",
      };
      byKey.set(machine.key, computer);
      if (machine.environment?.envId) byKey.set(machine.environment.envId, computer);
      if (machine.accountMachine?.machineKey) byAccount.set(machine.accountMachine.machineKey, computer);
    }
    return { webComputers: byAccount, webComputersByKey: byKey };
  }, [webMachines]);
  // A chat with no project runs on a computer of the person's own, never on an ADE Cloud computer.
  const ownWebMachines = useOwnWebComputers();
  const sureOwnComputer = useSureOwnWebComputer(ownWebMachines);
  // An offline own computer is hidden everywhere: the button never names or dials one.
  const activeWebMachine = useMemo(() => {
    const online = ownWebMachines.filter((machine) => machine.status !== "offline");
    return online.find((machine) => machine.status === "live")
      ?? online.find((machine) => machine.key === workspace?.snapshot.lastActiveMachineKey)
      ?? online.find((machine) => machine.status === "available")
      ?? online[0]
      ?? null;
  }, [ownWebMachines, workspace?.snapshot.lastActiveMachineKey]);

  const webAdapter = webMode ? workspace?.adapter ?? null : null;
  const webProjectBound = webAdapter?.getActiveBinding() != null;
  const enteredAdapterRef = useRef<FederatedWebAdapter | null>(null);
  useEffect(() => {
    const entering = enteredAdapterRef.current !== webAdapter;
    enteredAdapterRef.current = webAdapter;
    // Point the federated adapter back at its machine-less fallback while the
    // welcome surface is up, unless a project tab is still bound behind it.
    // Not on every workspace snapshot: that would cancel the Chats machine
    // this page itself is opening, which also ends the project's binding.
    if (!webAdapter || webProjectBound) return;
    if (entering || !webAdapter.getDisplayedTargetId()) webAdapter.activateHub({ passive: true });
  }, [webAdapter, webProjectBound]);

  // One source: the account's projects decide the rows and the count, on
  // every client; a project with no computer online opens as its repository
  // tab with no machine (0M). Folders kept on one computer are in the same list.
  const { pendingForgetKeys, handleRemoveRow, handleShowAgain } = useHomeRowRemoval({ recentProjects, setRecentProjects, setRowError });
  const { list: listedHomeRows, accountListState, accountListFailed, openNoMachineTab } = useHomeAccountProjects({
    webMode,
    recentProjects,
    recentsLoaded,
    webRecents,
    webComputers,
    webComputersByKey,
    remoteSnapshot,
    pendingForgetKeys,
  });
  // Each row named as its project tab is (the account's display name, else
  // this computer's own name for its folder here).
  const { recordScopes: homeRecordScopes, localRoots: homeLocalRoots } = useMemo(() => {
    const rows = [...listedHomeRows.rows, ...listedHomeRows.hiddenRows];
    return {
      recordScopes: rows.flatMap((row) => homeRowRecordScope(row) ?? []),
      localRoots: rows.flatMap((row) => (row.rp.kind !== "remote" && row.rp.rootPath ? [row.rp.rootPath] : [])),
    };
  }, [listedHomeRows]);
  const homeRecordNames = useProjectRecords(homeRecordScopes, null, homeLocalRoots);
  const homeList = useMemo(() => withHomeDisplayNames(listedHomeRows, homeRecordNames), [homeRecordNames, listedHomeRows]);
  const homeRows = homeList.rows;
  const visibleProjectGroups = useMemo(() => homeRows.map((row) => row.group), [homeRows]);

  // Selecting anything on the hosted client connects its machine first — a
  // machine the account can reach is never a dead end (bug-ledger C2d).
  const webOpenRef = useRef(0);
  const openWebProject = useCallback(
    (machineKey: string, projectId: string, rowKey: string, onUnreachable: () => boolean, existingTab = false) => {
      if (!workspace) return;
      const machine = existingTab ? undefined : webMachineByKey.get(machineKey);
      setRowError(null);
      const accountMachineKey = machine?.accountMachine?.machineKey ?? machineKey;
      const restingCloud = Boolean(machine && isRestingAdeCloudMachine(accountMachineKey, machine.status === "offline"));
      // A second row can win before either connection has reached the adapter.
      const request = ++webOpenRef.current;
      const address = window.location.href;
      const { adapter } = workspace;
      const direct = machine && !restingCloud;
      // The new row wins at the click, even if its machine needs a long dial.
      // Only the subsequent project open may make that machine active.
      if (direct) adapter.ade.remoteRuntime.cancelOpen?.();
      let stillSelected = adapter.captureNavigation();
      const current = () => request === webOpenRef.current && window.location.href === address && stillSelected();
      const choice = { isCurrent: () => Boolean(pageRef.current) && current() };
      setOpeningRowKey(direct || existingTab ? rowKey : null);
      void (async () => {
        try {
          // Existing tabs and resting cloud computers open through the store
          // so the repository can open without waking a computer.
          const targetId = direct ? await workspace.connectMachineEntry(machine, choice) : machineKey;
          // Leaving Home can keep the same URL. Check the page only before
          // opening, since a successful open itself can unmount Home.
          if (!pageRef.current || !current()) return;
          const opening = direct ? adapter.openProject(targetId, projectId) : switchRemoteProject(targetId, projectId);
          // Starting the open itself advances the adapter's selection.
          stillSelected = adapter.captureNavigation();
          const opened = await opening;
          if (!current() || adapter.getActiveBinding()?.key !== opened.key || (!direct && !isOpenBinding(opened))) return;
          navigate(workspace.consumePendingProjectPath() ?? "/work");
        } catch (error) {
          if (!pageRef.current || !current() || isSupersededRemoteOpenError(error)) return;
          // An account row whose computer did not answer opens with no machine.
          if (onUnreachable()) return;
          setRowError(plainErrorText(error, `${BRAND.NAME} couldn't open that project.`));
        } finally {
          if (direct) workspace.manager.endChoice(choice);
          if (request === webOpenRef.current) setOpeningRowKey(null);
        }
      })();
    },
    [navigate, switchRemoteProject, webMachineByKey, workspace],
  );

  // Lanes shared with this account: they need no computer of its own.
  const sharedRows = useLaneShareHomeRows();
  const retryWebDirectory = useCallback(() => {
    if (!workspace) return;
    setDirectoryRetryError(null);
    void workspace.retryDirectory().catch((error) => {
      setDirectoryRetryError(
        plainErrorText(error, `${BRAND.NAME} couldn't reload the computers.`),
      );
    });
  }, [workspace]);

  const { resetAttempts: resetDirectoryAutoRetry } = useDirectoryUnavailableAutoRetry({
    active: Boolean(
      webMode
      && workspace
      && webMachines.length === 0
      && workspace.account.state === "directory_unavailable",
    ),
    busy: Boolean(workspace?.directoryLoading),
    onRetry: retryWebDirectory,
  });

  // Why the hosted client is showing no machines, in the account's own words.
  // Only computed when there is nothing to list — a populated list speaks for
  // itself even when the last directory read failed.
  const webZeroMachines = useMemo(() => (
    webMode && workspace && webMachines.length === 0
      ? webZeroMachinesNotice({
          account: workspace.account,
          directoryLoading: workspace.directoryLoading,
          retryError: directoryRetryError,
          onRetry: () => {
            resetDirectoryAutoRetry();
            retryWebDirectory();
          },
          onSignIn: () => {
            setDirectoryRetryError(null);
            workspace.signIn();
          },
        })
      : null
  ), [directoryRetryError, resetDirectoryAutoRetry, retryWebDirectory, webMachines.length, webMode, workspace]);

  const openWebChats = useCallback(() => {
    if (!workspace || !activeWebMachine) return;
    ++webOpenRef.current;
    setOpeningRowKey(null);
    setRowError(null);
    // No row chrome to drive: this button is not a recents row, and marking its
    // machine busy is what used to spin every card that machine happened to own.
    void (async () => {
      try {
        if (await workspace.adapter.activateChats((choice) => workspace.connectMachineEntry(activeWebMachine, choice))) navigate("/bots");
      } catch (error) {
        setRowError(plainErrorText(error, `${BRAND.NAME} couldn't open the chats.`));
      }
    })();
  }, [activeWebMachine, navigate, workspace]);

  const handleOpen = useCallback(
    (rp: RecentProjectSummary) => {
      setRowError(null);
      if (webMode && rp.kind === "remote" && rp.remote) {
        // A tab of this repository is open, or waiting, on a computer this
        // browser cannot reach now (asleep, or not answering): the row opens
        // that tab. A sleeping ADE Cloud computer is not woken: the tab opens
        // as the repository's ADE Cloud tab.
        const origin = normalizeGitRemoteIdentity(rp.gitOriginUrl ?? null);
        const unreachableTab = [...useAppStore.getState().openRemoteProjectTabs, ...webStoppedTabCopies()].find((binding) => (
          (origin ? sameRepositoryNow(normalizeGitRemoteIdentity(binding.gitOriginUrl ?? null), origin) : binding.rootPath === rp.rootPath)
          && !webMachines.some((machine) => machine.session?.targetId === binding.targetId && machine.session.state === "live")
        ));
        if (unreachableTab) {
          openWebProject(unreachableTab.targetId, unreachableTab.projectId, recentKey(rp), () => openNoMachineTab(rp), true);
          return;
        }
        const targetId = rp.remote.targetId;
        if (targetId.startsWith(ACCOUNT_MACHINE_TARGET_PREFIX)) {
          // A row from the account list: its copy's computer by its account
          // machine key, or no copy at all. A computer this browser can
          // connect to opens the copy there; otherwise the repository opens
          // with no machine, as on the desktop.
          const machineKey = targetId.slice(ACCOUNT_MACHINE_TARGET_PREFIX.length);
          const machine = machineKey ? webMachineByAccountKey.get(machineKey) ?? null : null;
          if (machine) {
            openWebProject(machine.key, rp.remote.projectId, recentKey(rp), () => openNoMachineTab(rp));
            return;
          }
          ++webOpenRef.current;
          setOpeningRowKey(null);
          if (!openNoMachineTab(rp)) setRowError("No computer with this project is online.");
          return;
        }
        // A computer that no longer answers opens the repository with no machine, as above.
        openWebProject(targetId, rp.remote.projectId, recentKey(rp), () => openNoMachineTab(rp));
        return;
      }
      if (rp.kind === "remote" && rp.remote) {
        const key = recentKey(rp);
        const targetId = rp.remote.targetId;
        const projectId = rp.remote.projectId;
        // A copy on a machine this computer has no connection to: the
        // repository opens with no machine, and that page connects the
        // computer and opens the copy (no pick).
        if (targetId.startsWith(ACCOUNT_MACHINE_TARGET_PREFIX)) {
          if (!openNoMachineTab(rp)) setRowError("No computer with this project is online.");
          return;
        }
        const state = connectionByTarget.get(targetId) ?? null;
        if (state === "connected") {
          void switchRemoteProject(targetId, projectId).catch((error) => {
            setRowError(plainErrorText(error, `${BRAND.NAME} couldn't open that project.`));
          });
          return;
        }
        // Offline: the open connects the machine first (it never wakes a
        // sleeping ADE Cloud computer: that one opens with no machine below).
        setConnectingKeys((prev) => new Set(prev).add(key));
        void (async () => {
          try {
            await switchRemoteProject(targetId, projectId);
          } catch (error) {
            // The machine did not come online: the repository still opens, as
            // a tab with no machine that opens a copy when one is online.
            if (!openNoMachineTab(rp)) setRowError(plainErrorText(error, `${BRAND.NAME} couldn't open that project.`));
          } finally {
            setConnectingKeys((prev) => {
              const next = new Set(prev);
              next.delete(key);
              return next;
            });
          }
        })();
        return;
      }
      if (project?.rootPath === rp.rootPath) {
        cancelNewTab();
        return;
      }
      void switchProjectToPath(rp.rootPath).catch(() => undefined);
    },
    [
      cancelNewTab,
      connectionByTarget,
      openNoMachineTab,
      openWebProject,
      project?.rootPath,
      switchProjectToPath,
      switchRemoteProject,
      webMachineByAccountKey,
      webMachines,
      webMode,
    ],
  );

  const handleTogglePin = useCallback(async (group: RecentProjectGroup) => {
    try {
      let next = recentProjects;
      for (const key of group.recentKeys) {
        next = await window.ade.project.setRecentPinned(key, !group.pinned);
      }
      setRecentProjects(next);
    } catch (error) {
      setRowError(plainErrorText(error, `${BRAND.NAME} couldn't pin that project.`));
    }
  }, [recentProjects]);

  const handleDropFolder = useCallback(
    (event: React.DragEvent) => {
      event.preventDefault();
      dragDepthRef.current = 0;
      setIsDragOver(false);
      if (isWebClientMode()) return;
      const file = event.dataTransfer.files?.[0];
      if (!file) return;
      try {
        const path = window.ade.project.getDroppedPath(file);
        if (path) {
          setRowError(null);
          void switchProjectToPath(path).catch(() => undefined);
        }
      } catch (error) {
        setRowError(plainErrorText(error, `${BRAND.NAME} couldn't open that folder.`));
      }
    },
    [switchProjectToPath],
  );

  const [rowMenu, setRowMenu] = useState<(NonNullable<ContextMenuState> & { key: string; closeDialog?: () => void }) | null>(null);
  const closeRowMenu = useCallback(() => setRowMenu(null), []);
  const [iconDialogTarget, setIconDialogTarget] = useState<ProjectIconDialogTarget | null>(null);
  const closeIconDialog = useCallback(() => setIconDialogTarget(null), []);
  const [cloneLocallyTarget, setCloneLocallyTarget] = useState<CloneLocallyTarget | null>(null);

  const rowMenuEntries = useMemo((): ContextMenuEntry[] => {
    if (!rowMenu) return [];
    const hiddenRow = homeList.hiddenRows.find((entry) => entry.key === rowMenu.key);
    const row = homeRows.find((entry) => entry.key === rowMenu.key) ?? hiddenRow;
    if (!row) return [];
    const { group, rp } = row;
    const remoteBinding = remoteBindingFromRecent(rp);
    const connected = remoteBinding
      ? connectionByTarget.get(remoteBinding.targetId) === "connected"
      : false;
    const localReady = !remoteBinding && rp.exists !== false;
    const sections = projectMenuSections(
      {
        rootPath: rp.rootPath,
        displayName: rp.displayName,
        binding: remoteBinding ?? localBindingFromRecent(rp),
        available: localReady || remoteBinding != null,
        // Pinning is a recents action: a project this computer never opened has no pin.
        pinned: group.recentKeys.length > 0 ? Boolean(group.pinned) : null,
        hostIconDataUrl: remoteBinding?.iconDataUrl ?? null,
        cloneTarget: cloneTargetFor({
          binding: remoteBinding,
          hasLocalCheckout: group.locations.some((location) => location.summary.kind !== "remote"),
          gitOriginUrl: rp.gitOriginUrl ?? rp.remote?.gitOriginUrl,
        }),
        gitOriginUrl: rp.gitOriginUrl ?? rp.remote?.gitOriginUrl ?? null,
        accountProjectId: row.kind === "account" ? row.key : null,
      },
      { webMode },
      {
        onChangeIcon: setIconDialogTarget,
        onClone: setCloneLocallyTarget,
        onTogglePin: () => void handleTogglePin(group),
      },
    );
    const canMerge = !remoteBinding && Boolean(rp.worktreeOf) && rp.exists;
    const entries: Array<ContextMenuEntry | null> = [
      { kind: "item", key: "open", label: "Open", icon: FolderOpen, onSelect: () => handleOpen(rp) },
      !webMode && (localReady || connected)
        ? {
            kind: "item",
            key: "new-window",
            label: "Open in new window",
            icon: AppWindow,
            onSelect: () => {
              void window.ade.app
                .openProjectInNewWindow(remoteBinding ?? localBindingFromRecent(rp))
                .catch((error: unknown) =>
                  setRowError(plainErrorText(error, `${BRAND.NAME} couldn't open a new window.`)),
                );
            },
          }
        : null,
      ...sections.open,
      { kind: "separator", key: "sep-project" },
      ...sections.project,
      !webMode && canMerge && rp.worktreeOf
        ? {
            kind: "item",
            key: "merge",
            label: `Merge into ${rp.worktreeOf.displayName} as a lane…`,
            icon: GitMerge,
            onSelect: () => setMergeTarget(rp),
          }
        : null,
      row.kind === "account" && row.copies.length > 0
        ? {
            kind: "item",
            key: "computers-with-copy",
            label: "Computers with a copy\u2026",
            icon: Desktop,
            onSelect: () => {
              rowMenu.closeDialog?.();
              requestCopiesMenu({ x: rowMenu.x, y: rowMenu.y, projectId: row.key });
            },
          }
        : null,
      { kind: "separator", key: "sep-copy" },
      ...sections.copy,
      !webMode ? { kind: "separator", key: "sep-remove" } : null,
      !webMode
        ? {
            kind: "item",
            key: "forget",
            label: row.kind === "account" ? "Remove…" : "Remove from this list",
            icon: Trash,
            danger: true,
            onSelect: () => handleRemoveRow(row),
          }
        : null,
      hiddenRow
        ? { kind: "item", key: "show-again", label: "Show on this list", icon: Eye, onSelect: () => handleShowAgain(hiddenRow) }
        : null,
    ];
    return entries.filter((entry): entry is ContextMenuEntry => entry != null);
  }, [connectionByTarget, handleOpen, handleRemoveRow, handleShowAgain, handleTogglePin, homeList.hiddenRows, homeRows, rowMenu, webMode]);

  const focusRowButton = useCallback((index: number) => {
    const buttons = listRef.current?.querySelectorAll<HTMLButtonElement>('[data-welcome-row="true"]');
    buttons?.[index]?.focus();
  }, []);

  // Arrow keys walk the rows once focus is on one of them.
  const handleListKeyDown = useCallback((event: React.KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
    const target = event.target as HTMLElement;
    if (target.dataset.welcomeRow !== "true") return;
    const buttons = [...(listRef.current?.querySelectorAll<HTMLButtonElement>('[data-welcome-row="true"]') ?? [])];
    const index = buttons.indexOf(target as HTMLButtonElement);
    if (index < 0) return;
    event.preventDefault();
    const next = event.key === "ArrowDown"
      ? Math.min(index + 1, buttons.length - 1)
      : Math.max(index - 1, 0);
    focusRowButton(next);
  }, [focusRowButton]);

  const browserAvailable = !webMode && browserTabAvailable();
  const musicAvailable = !webMode && musicTabAvailable();
  // A chat with no project runs on an online computer of the person's own;
  // with none online it is hidden (nothing says a computer is needed).
  const hasOwnComputer = useHasOwnComputer();
  const showChatWithoutProject = !webMode || activeWebMachine != null;
  useDesktopFirstAccountTab({ enabled: !webMode && recentsLoaded, hasLocalProjects: recentProjects.length > 0 });

  // Home Composer's Project Picker state (shared HomeProjectList source of truth).
  const pickerItems = useMemo(
    () => buildHomeProjectPickerItems({
      list: homeList,
      webMode,
      webMachine: (targetId) => {
        const machine = targetId.startsWith(ACCOUNT_MACHINE_TARGET_PREFIX)
          ? webMachineByAccountKey.get(targetId.slice(ACCOUNT_MACHINE_TARGET_PREFIX.length))
          : webMachineByKey.get(targetId);
        return {
          online: machine?.status === "live" || machine?.status === "available" || machine?.status === "connecting",
          liveTargetId: machine?.session?.state === "live" ? machine.session.targetId : null,
        };
      },
    }),
    [homeList, webMachineByAccountKey, webMachineByKey, webMode],
  );
  const [preferredFirstRunRoot, setPreferredFirstRunRoot] = useState<string | null>(() => peekFirstRunPreferredProject());
  useEffect(() => {
    const syncPreferred = () => setPreferredFirstRunRoot(peekFirstRunPreferredProject());
    window.addEventListener(FIRST_RUN_PREFERRED_PROJECT_EVENT, syncPreferred);
    return () => window.removeEventListener(FIRST_RUN_PREFERRED_PROJECT_EVENT, syncPreferred);
  }, []);
  const [manualSelection, setManualSelection] = useState<HomePickerSelection | null>(null);
  // A prompt from daex.dev starts a new project, whatever was picked here before it came.
  useEffect(() => useSitePromptBox.subscribe(({ box }, { box: last }) => {
    if (box && box.id !== last?.id) setManualSelection(null);
  }), []);
  const setComposerDraft = useHomeComposerDraftStore((state) => state.setDraft);
  const composerAttachments = useHomeComposerDraftStore((state) => state.attachments);
  const setComposerAttachments = useHomeComposerDraftStore((state) => state.setAttachments);
  const syncComposerDraftOwner = useHomeComposerDraftStore((state) => state.syncOwner);

  // Scope the persisted Home composer draft to the active account.
  useEffect(() => {
    syncComposerDraftOwner(accountStatus.userId ?? null);
    // A prompt a reload left on its way too long comes back to the box here (once the list names its account).
    if (accountStatus.userId) peekHomePromptHandoff();
  }, [accountListState, accountStatus.userId, syncComposerDraftOwner]);

  const handleOpenComposerTarget = useCallback(
    (target: HomePickerSelection) => {
      if (target.kind === "personal") {
        if (webMode) void openWebChats();
        else navigate("/bots");
        return;
      }
      if (target.kind === "new") {
        setProjectRequest({ intent: "project-create" });
        return;
      }
      if (target.kind === "local-folder") {
        void switchProjectToPath(target.rootPath).catch(() => undefined);
        return;
      }
      handleOpen(target.row.rp);
    },
    [handleOpen, navigate, openWebChats, switchProjectToPath, webMode],
  );

  // A draft that came back after a reload keeps its destination. Never the default in its place:
  // the prompt and its pictures would go to another project.
  const restoredTarget = useHomeComposerDraftStore((state) => state.restoredDestination?.target ?? null);
  const handleSelectComposerTarget = useCallback((next: HomePickerSelection) => {
    useHomeComposerDraftStore.getState().dropRestoredDestination();
    setManualSelection(next);
  }, []);

  const destinationsHydrated = webMode
    ? accountListState !== "unknown"
    : (recentsLoaded && !accountStatusLoading && (!accountStatus.signedIn || accountListState !== "unknown"));

  const emptyHome = !homeRows.length && !homeList.hiddenRows.length && !recentListError;
  const firstPrompt = homeMode === "chat" && emptyHome && !editingHome;
  // Half of accounts get the new first page (`homeFirstPageGroupFor`). With no account there is no half: the classic one.
  const firstPageGroup = accountStatus.userId ? homeFirstPageGroupFor(accountStatus.userId) : MOCK_FIRST_PAGE;
  const newFirstPage = firstPrompt && firstPageGroup === "new";
  const simpleHome = newFirstPage && destinationsHydrated;
  // A new account gets the new page, but its project list is still loading: neither page shows yet, so none has to go again.
  const expectsNoProject = useMemo(() => (accountStatus.userId ? homeExpectsNoProject(accountStatus.userId) : true), [accountStatus.userId]);
  const firstPageWaits = newFirstPage && expectsNoProject && !destinationsHydrated && !(accountListFailed && (webMode || accountStatus.signedIn));
  const shownFirstPage = emptyHome && destinationsHydrated && !accountStatusLoading && accountStatus.userId ? firstPageGroup : null;
  useEffect(() => {
    if (accountStatus.userId) noteHomeFirstPage(accountStatus.userId, shownFirstPage);
  }, [accountStatus.userId, shownFirstPage]);
  useEffect(() => {
    if (firstPageWaits) void loadHomeCards().catch(() => undefined);
  }, [firstPageWaits]);
  // A preview has no account behind it, so it is told what a new web user starts on: DAEX Cloud.
  useEffect(() => {
    if (!simpleHome || !MOCK_FIRST_PAGE || !isWebClientMode()) return;
    const target = { ...DEFAULT_HOME_NEW_PROJECT_SELECTION, keepLocalOnly: false };
    useHomeComposerDraftStore.setState({
      restoredDestination: { target, machine: { project: target.id, key: HOME_CLOUD_OPTION_ID } },
    });
  }, [simpleHome]);

  // A repository or folder from the first page: its window opens with it, the person confirms, and the
  // prompt box has that project selected. Home stays open.
  const openChooseProject = useCallback((request: Omit<AddProjectRequest, "choose">) => {
    captureHomeCodeImport("opened", request.intent === "project-clone" ? "repo" : "folder");
    skipDesktopFirstAccountTab();
    setProjectRequest({ ...request, choose: true });
  }, []);
  const [chosenAccountProject, setChosenAccountProject] = useState<string | null>(null);
  const [focusPromptWanted, setFocusPromptWanted] = useState(false);
  const chooseIntent = projectRequest?.intent;
  const takeChosenProject = useCallback((chosen: ChosenProject) => {
    // By the window that opened, as "opened" counts it: signed out, a cloned repository comes back as a folder.
    captureHomeCodeImport("completed", chooseIntent === "project-clone" ? "repo" : "folder");
    setFocusPromptWanted(true);
    if (chosen.kind === "account") {
      setChosenAccountProject(chosen.projectId);
      return;
    }
    handleSelectComposerTarget({
      kind: "local-folder",
      id: `folder:${chosen.rootPath}`,
      rootPath: chosen.rootPath,
      displayName: basenameCrossPlatform(chosen.rootPath) || chosen.rootPath,
    });
  }, [chooseIntent, handleSelectComposerTarget]);
  // The account's list brings the added project a moment later.
  useEffect(() => {
    const item = chosenAccountProject ? pickerItems.find((entry) => entry.row.kind === "account" && entry.row.key === chosenAccountProject) : null;
    if (!item) return;
    setChosenAccountProject(null);
    handleSelectComposerTarget(item);
  }, [chosenAccountProject, handleSelectComposerTarget, pickerItems]);
  useEffect(() => {
    if (!focusPromptWanted || projectRequest) return undefined;
    // After the closed window gave the focus back to what had it.
    const timer = window.setTimeout(() => {
      setFocusPromptWanted(false);
      focusHomePrompt();
    }, 50);
    return () => window.clearTimeout(timer);
  }, [focusPromptWanted, projectRequest]);

  const selectedComposerTarget = useMemo<HomePickerSelection | null>(() => {
    if (!manualSelection && restoredTarget?.kind === "project") {
      return pickerItems.find((item) => item.id === restoredTarget.id) ?? null;
    }
    const picked = manualSelection ?? (restoredTarget?.kind === "project" ? null : restoredTarget);
    if (picked) {
      if (picked.kind === "personal") {
        return showChatWithoutProject ? picked : null;
      }
      if (picked.kind === "new") {
        return picked;
      }
      if (picked.kind === "local-folder") {
        // Once the folder is a saved project, its real row takes over.
        const saved = pickerItems.find(
          (item) => item.isLocal && arePathsEqual(item.row.rp.rootPath, picked.rootPath),
        );
        return saved ?? picked;
      }
      // The same project under a new row (the account list took it in) stays picked.
      const updated = pickerItems.find((item) => item.id === picked.id)
        ?? pickerItems.find((item) => sameProjectRow(item, picked));
      // A pick that left the list (removed, renamed key) falls back to the usual default, not to nothing.
      // Never for a draft that came back: the person picks where it goes.
      if (updated || restoredTarget) return updated ?? null;
    }
    const existingDefault = defaultHomePickerSelection({
      items: pickerItems,
      preferredRootPath: preferredFirstRunRoot,
    });
    if (existingDefault) return existingDefault;
    // Only default to New project after hydration confirms 0 live projects
    // (including hidden/offline account rows) so existing projects never get bypassed.
    if (destinationsHydrated && emptyHome) {
      return DEFAULT_HOME_NEW_PROJECT_SELECTION;
    }
    return null;
  }, [
    destinationsHydrated,
    emptyHome,
    manualSelection,
    pickerItems,
    preferredFirstRunRoot,
    restoredTarget,
    showChatWithoutProject,
  ]);
  // From here it is a normal pick, so it follows the project if its row changes.
  useEffect(() => {
    if (!manualSelection && restoredTarget?.kind === "project" && selectedComposerTarget) setManualSelection(selectedComposerTarget);
  }, [manualSelection, restoredTarget, selectedComposerTarget]);
  const accountListError = accountListFailed && (webMode || accountStatus.signedIn)
    ? `${BRAND.NAME} couldn't load your projects. Your draft is safe.`
    : null;
  // A list that failed to load no longer holds the box: it says so and offers Retry.
  const composerDestinationsLoading = !destinationsHydrated && !accountListError && selectedComposerTarget == null;
  const [accountListRetrying, setAccountListRetrying] = useState(false);
  const retryAccountList = useCallback(() => {
    setAccountListRetrying(true);
    void refreshAccountProjectList({ force: true }).finally(() => setAccountListRetrying(false));
  }, []);
  const composerDestinationsError = recentListError ?? accountListError;
  const retryDestinations = useCallback(() => {
    if (recentListError) loadRecentProjects();
    if (accountListError) retryAccountList();
  }, [accountListError, loadRecentProjects, recentListError, retryAccountList]);
  // A send the box takes up itself: Enter pressed before it loaded, or "Continue locally".
  const [composerSendRequested, setComposerSendRequested] = useState(false);
  const takeComposerSendRequest = useCallback(() => setComposerSendRequested(false), []);

  useEffect(() => {
    if (!preferredFirstRunRoot || !selectedComposerTarget || selectedComposerTarget.kind !== "project") return;
    if (selectedComposerTarget.isLocal && arePathsEqual(selectedComposerTarget.row.rp.rootPath, preferredFirstRunRoot)) {
      clearFirstRunPreferredProject();
      setPreferredFirstRunRoot(null);
      setManualSelection(selectedComposerTarget);
    }
  }, [preferredFirstRunRoot, selectedComposerTarget]);

  const homeHydrated = webMode ? accountListState === "ready" : recentsLoaded;
  const homeProjectCount = homeRows.length + homeList.hiddenRows.length;
  const freeGithubGateRaw = (cloudAccount as { freeGithubGate?: "on" | "open" } | null)?.freeGithubGate;
  const freeGithubGateMode = freeGithubGateRaw === "open" || freeGithubGateRaw === "on" ? freeGithubGateRaw : "unknown";
  // Half of new accounts see the sample prompts. No account read yet: neither group.
  // The new first page has none, so its accounts are in neither group.
  const samplePromptGroup = homeMode === "chat" && emptyHome && firstPageGroup !== "new" && destinationsHydrated && !accountStatusLoading && accountStatus.userId
    ? samplePromptsShownFor(accountStatus.userId) ? "shown" as const : "hidden" as const
    : null;
  const landingSeenReportedRef = useRef<string | null>(null);
  useEffect(() => {
    if (homeMode !== "chat" || !homeHydrated) return;
    // An empty Home waits for the account, so its one event carries the sample group.
    if (emptyHome && (!destinationsHydrated || accountStatusLoading)) return;
    const key = `${homeProjectCount > 0 ? "1" : "0"}:${homeProjectCount}:${freeGithubGateMode}:${samplePromptGroup ?? ""}:${shownFirstPage ?? ""}`;
    if (landingSeenReportedRef.current === key) return;
    landingSeenReportedRef.current = key;
    captureHomeLandingSeen({
      hasProjects: homeProjectCount > 0,
      projectCount: homeProjectCount,
      freeGithubGateMode,
      samplePromptGroup,
      firstPageGroup: shownFirstPage,
      userId: accountStatus.userId ?? null,
    });
  }, [accountStatus.userId, accountStatusLoading, destinationsHydrated, emptyHome, freeGithubGateMode, homeHydrated, homeMode, homeProjectCount, samplePromptGroup, shownFirstPage]);

  // The account's computers are being read, or couldn't be: an empty list then says nothing.
  const webComputersUnread = workspace?.directoryLoading === true || workspace?.account.state === "directory_unavailable";
  const checklist = useHomeChecklist({
    userId: firstPageGroup === "new" ? accountStatus.userId ?? "preview" : null,
    web: isWebClientMode(),
    emptyHome: simpleHome,
    hasProject: homeProjectCount > 0 ? true : destinationsHydrated ? false : null,
    // The step stays ticked, so a cloud computer that only looks like the person's own for a moment must not tick it.
    hasDesktopApp: webComputersUnread && !sureOwnComputer ? null : sureOwnComputer,
  });
  const checklistActions = useMemo((): HomeChecklistActions => ({
    project: focusHomePrompt,
    // Providers, where every plan signs in and every key is added. It starts no computer.
    plan: () => openSettingsRoute("/settings?tab=agents"),
    app: () => {
      captureWebNoMachineCtaClicked("download_desktop_focus_pill");
      openExternalUrl(ADE_DOWNLOAD_PAGE_URL);
    },
    phone: () => openConnectionsPanel("mobile"),
  }), [openSettingsRoute]);

  const clearComposerAfterWorktreeSend = useCallback(() => {
    setComposerDraft("");
    setComposerAttachments([]);
  }, [setComposerAttachments, setComposerDraft]);
  // The account couldn't make the synced project: the same prompt, as typed now, on this computer alone.
  const continueNewProjectLocally = useCallback((target: HomePickerNewItem) => {
    setRowError(null);
    setManualSelection({ ...target, keepLocalOnly: true, publishToGithub: false });
    setComposerSendRequested(true);
  }, [setRowError]);
  // No Git here: the same prompt stays in the box, now set to run on DAEX Cloud.
  const moveNewProjectToCloud = useCallback((target: HomePickerNewItem) => {
    setRowError(null);
    const next = { ...target, keepLocalOnly: false };
    setManualSelection(next);
    useHomeComposerDraftStore.setState({
      restoredDestination: { target: next, machine: { project: next.id, key: HOME_CLOUD_OPTION_ID } },
    });
  }, [setRowError]);
  const {
    submit: handleHomeComposerSubmit,
    openShelfAction: handleHomeShelfAction,
    submitting: composerSubmitting,
  } = useHomeComposerSend({
    webMode,
    workspace,
    activeWebMachine,
    webMachineByKey,
    webMachineByAccountKey,
    projectRootPath: project?.rootPath ?? null,
    setRowError,
    onContinueLocally: continueNewProjectLocally,
    onUseCloud: moveNewProjectToCloud,
    onWorktreeSendConsumed: clearComposerAfterWorktreeSend,
  });

  // The page's own card look, when the user set one in edit mode. Scoped to
  // this page: the same tokens drive every other kit card in the app.
  const appearanceStyle = useMemo((): CSSProperties | undefined => {
    const style: Record<string, string> = {};
    if (homeAppearance.cardOpacity != null) {
      style["--kit-card-bg"] = `color-mix(in srgb, var(--color-bg) ${homeAppearance.cardOpacity}%, transparent)`;
    }
    if (homeAppearance.cardBlur != null) {
      style["--kit-card-blur"] = homeAppearance.cardBlur > 0 ? `blur(${homeAppearance.cardBlur}px) saturate(1.25)` : "none";
    }
    return Object.keys(style).length > 0 ? (style as CSSProperties) : undefined;
  }, [homeAppearance.cardBlur, homeAppearance.cardOpacity]);
  // Memoized, so the widget renderer (and the gallery's previews) stay stable between page renders.
  const projectsCard = useCallback((preview: boolean) => (
    <ProjectsCard
      preview={preview}
      rows={homeList.rows}
      hiddenRows={homeList.hiddenRows}
      webMode={webMode}
      listRef={listRef}
      onListKeyDown={handleListKeyDown}
      sharedRows={sharedRows}
      connectionByTarget={connectionByTarget}
      connectingKeys={connectingKeys}
      pendingForgetKeys={pendingForgetKeys}
      openingRowKey={openingRowKey}
      openRootPath={project?.rootPath ?? null}
      projectBinding={projectBinding}
      webMachineByKey={webMachineByKey}
      webMachineByAccountKey={webMachineByAccountKey}
      onOpen={handleOpen}
      onTogglePin={handleTogglePin}
      onRemove={handleRemoveRow}
      onShowAgain={handleShowAgain}
      onMerge={setMergeTarget}
      onRowMenu={setRowMenu}
    />
  ), [
    connectingKeys,
    connectionByTarget,
    handleRemoveRow,
    handleShowAgain,
    handleListKeyDown,
    handleOpen,
    handleTogglePin,
    openingRowKey,
    pendingForgetKeys,
    project?.rootPath,
    projectBinding,
    homeList,
    sharedRows,
    webMachineByAccountKey,
    webMachineByKey,
    webMode,
  ]);

  const { homeData, headline, openHeadlineTarget, renderWidget } = useHomePageWiring({
    navigate,
    project,
    webMode,
    machineRows,
    remoteSnapshot,
    visibleProjectGroups,
    renderProjects: projectsCard,
  });

  // The setup list keeps its place once a project is here: it takes Contributions' card until it is done or closed.
  const checklistStays = homeMode === "chat" && !editingHome && checklist.stays;
  const renderFocusWidget = useCallback((ctx: WidgetRenderContext) => (
    checklistStays && ctx.item.type === "heatmap" && !ctx.preview
      ? (
          <Suspense fallback={<HomeCardLoading />}>
            <HomeChecklistCard checklist={checklist} actions={checklistActions} closable />
          </Suspense>
        )
      : renderWidget(ctx)
  ), [checklist, checklistActions, checklistStays, renderWidget]);

  // "Send your first chat" is done only by a real chat: the account's usage
  // read (the one the Activity widget already makes, so no extra poll) counts
  // chat sessions. A saved local folder is not a chat. Unknown until read.
  const desktopPriorChats = homeData.stats == null
    ? null
    : homeData.stats === "unavailable"
      ? false
      : (homeData.stats.summary.chatSessions ?? 0) > 0;
  const getStarted = useGetStartedState({
    priorWork: webMode ? hasOwnComputer && webRecents.length > 0 : desktopPriorChats,
    localProjectCount: homeRows.length,
  });

  // Web "no machine" Home surface impression tracking: distinguish Focus vs
  // Dashboard surfaces so silent bounces on zero-machine accounts are measurable.
  useEffect(() => {
    if (!webMode || hasOwnComputer || !homeHydrated) return;
    let surface: WebNoMachineHomeSurface | null = null;
    if (homeMode === "chat") {
      // The new first page has no install pill.
      surface = homeRows.length === 0 && !simpleHome ? "focus_install_pill" : "focus_composer_only";
    } else if (homeMode === "dashboard" && !editingHome && webMachines.length === 0) {
      surface = getStarted.show ? "dashboard_get_started" : "dashboard_install_card";
    }
    if (!surface) return;
    captureWebNoMachineHomeSeen({
      surface,
      hasProjects: homeProjectCount > 0,
      projectCount: homeProjectCount,
      freeGithubGateMode,
    });
  }, [
    editingHome,
    freeGithubGateMode,
    getStarted.show,
    hasOwnComputer,
    homeHydrated,
    homeMode,
    homeProjectCount,
    homeRows.length,
    simpleHome,
    webMachines.length,
    webMode,
  ]);

  const backgroundPageEntries = useMemo((): ContextMenuEntry[] => {
    const entries: ContextMenuEntry[] = [
      {
        kind: "item",
        key: "add-project",
        label: "Add project…",
        icon: Plus,
        onSelect: openAddProject,
      },
    ];
    if (showChatWithoutProject) {
      entries.push({
        kind: "item",
        key: "chat",
        label: "Start a projectless chat",
        icon: ChatCircleDots,
        onSelect: () => (webMode ? openWebChats() : navigate("/bots")),
      });
    }
    entries.push({
      kind: "item",
      key: "customize-home",
      label: "Customize home page",
      icon: SlidersHorizontal,
      onSelect: () => setEditingHome(true),
    });
    if (musicAvailable) {
      entries.push(
        { kind: "item", key: "apple-music", label: "Open Apple Music", icon: MusicNotes, onSelect: () => openMusicApp("appleMusic") },
        { kind: "item", key: "spotify", label: "Open Spotify", icon: MusicNotes, onSelect: () => openMusicApp("spotify") },
      );
    }
    if (browserAvailable) {
      entries.push({
        kind: "item",
        key: "browser",
        label: "Open the browser",
        icon: Globe,
        onSelect: () => navigate(BROWSER_TAB_ROUTE),
      });
    }
    return entries;
  }, [browserAvailable, musicAvailable, navigate, openAddProject, openWebChats, setEditingHome, showChatWithoutProject, webMode]);
  const backgroundMenu = useBackgroundContextMenu(backgroundPageEntries);

  return (
    <div
      ref={pageRef}
      className="ade-welcome"
      onDragEnter={(event) => {
        // Only a folder from outside; a widget being moved in edit mode is not one.
        if (!event.dataTransfer.types.includes("Files")) return;
        event.preventDefault();
        // The web client cannot turn a dropped folder into a path on the
        // connected machine, so it shows no drop target.
        if (isWebClientMode()) return;
        dragDepthRef.current += 1;
        setIsDragOver(true);
      }}
      onDragOver={(event) => {
        if (!event.dataTransfer.types.includes("Files")) return;
        // Accept the drop so its handler can cancel browser navigation. Web
        // mode leaves the folder untouched because it cannot resolve a host path.
        event.preventDefault();
        event.dataTransfer.dropEffect = "copy";
      }}
      onDragLeave={(event) => {
        if (!event.dataTransfer.types.includes("Files")) return;
        dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
        if (dragDepthRef.current === 0) setIsDragOver(false);
      }}
      onDrop={(event) => {
        if (!event.dataTransfer.types.includes("Files")) return;
        handleDropFolder(event);
      }}
      onContextMenu={backgroundMenu.onContextMenu}
      data-ade-web-welcome={webMode ? "true" : undefined}
      style={{
        // The window gradient paints over this base; see the backdrop below.
        background: COLORS.pageBg,
        outline: isDragOver
          ? "2px dashed color-mix(in srgb, var(--color-accent) 70%, transparent)"
          : "none",
        outlineOffset: -8,
        transition: "outline-color 0.15s ease",
      }}
    >
      <div aria-hidden className={webTwilight ? "ade-home-backdrop ade-twilight" : "ade-home-backdrop"}>
        {/* The web default: a painted sky at once, and the picture over it once it is decoded. */}
        {webTwilight
          ? <ChatSceneBackdrop />
          : <WorkToolPickerBackdrop theme={theme} field="window" />}
      </div>
      {isDragOver ? (
        <div
          aria-hidden
          style={{
            position: "absolute",
            inset: 16,
            borderRadius: 12,
            display: "flex",
            alignItems: "center",
            justifyContent: "center",
            background:
              "color-mix(in srgb, var(--color-accent) 10%, transparent)",
            color: COLORS.accent,
            fontSize: 14,
            fontWeight: 600,
            zIndex: 30,
            pointerEvents: "none",
          }}
        >
          Drop a folder to open it
        </div>
      ) : null}

      <HomeDataContext.Provider value={homeData}>
      <HomeRenderWidgetContext.Provider value={renderWidget}>
      {/* Fixed top-right utility cluster: identical spot across Focus, Hybrid, and Dashboard.
          In Dashboard/Hybrid edit mode, HomeEditTools moves into normal flow above the grid
          so it never overlaps the greeting or widgets on narrow windows. */}
      {!simpleHome && !firstPageWaits && (!editingHome || homeMode === "chat") ? (
        <div className="ade-home-corner-tools" data-editing={editingHome ? "true" : undefined}>
          {editingHome ? (
            <Suspense fallback={null}>
              <HomeEditTools onDone={() => setEditingHome(false)} />
            </Suspense>
          ) : (
            <>
              {/* Focus view has no row of actions, so the buttons of DAEX Upstream and DAEX Verify are here. */}
              {upstreamReaches && homeMode === "chat" ? (
                <button type="button" className="ade-home-action ade-home-customize ade-home-corner-link" onClick={() => navigate(UPSTREAM_ROUTE)}>
                  <UpstreamMark size={16} />
                  {BRAND.UPSTREAM_TAB_LABEL}
                </button>
              ) : null}
              {verifyReaches && homeMode === "chat" ? (
                <button type="button" className="ade-home-action ade-home-customize ade-home-corner-link" onClick={() => navigate(VERIFY_ROUTE)}>
                  <VerifyMark size={16} />
                  {BRAND.VERIFY_TAB_LABEL}
                </button>
              ) : null}
              <button
                type="button"
                className="ade-home-action ade-home-customize"
                data-testid="home-mode-toggle"
                aria-label={homeMode === "dashboard" ? "Switch to Focus view" : "Switch to Dashboard"}
                title={homeMode === "dashboard" ? "Switch to Focus view" : "Switch to Dashboard"}
                onClick={() => {
                  if (webMode && !hasOwnComputer && webMachines.length === 0) {
                    captureWebNoMachineCtaClicked("switch_home_mode");
                  }
                  leaveFocus();
                  switchChatDashboard(homeMode === "dashboard" ? "chat" : "dashboard");
                }}
              >
                <span key={homeMode} className="ade-home-toggle-icon">
                  {homeMode === "dashboard" ? <ChatCenteredText size={16} aria-hidden /> : <SquaresFour size={16} aria-hidden />}
                </span>
              </button>
              <button
                type="button"
                className="ade-home-action ade-home-customize"
                data-onboarding-anchor="home-customize"
                aria-label="Customize home page"
                title="Customize home page"
                onClick={() => setEditingHome(true)}
              >
                <SlidersHorizontal size={15} aria-hidden />
              </button>
              <HelpMenu className="ade-home-action ade-home-customize" iconSize={16} />
            </>
          )}
        </div>
      ) : null}

      <div
        ref={homeContainerRef}
        className="ade-home"
        data-mode={homeMode}
        data-narrow={narrow ? "true" : undefined}
        data-editing={editingHome ? "true" : undefined}
        style={{
          ...(gridWidth ? { "--welcome-grid-max": `${gridWidth}px` } : {}),
          ...(packedGridWidth ? { "--welcome-hero-max": `${packedGridWidth}px` } : {}),
        } as CSSProperties}
      >
        {homeMode === "chat" ? (
          <div
            className="ade-home-chat-stage"
            data-first-prompt={firstPrompt || undefined}
            data-simple-home={simpleHome || undefined}
          >
            <div className="ade-home-chat-column">
              <div className="ade-home-chat-brand">
                <div className="ade-home-chat-wordmark">
                  <AdeWordmark alt={BRAND.NAME} className="h-full w-full object-contain" draggable={false} />
                </div>
                <h1 className="ade-home-chat-greeting" style={firstPageWaits ? { visibility: "hidden" } : undefined}>
                  {simpleHome
                    ? "What do you want to build?"
                    : `${greetingFor(new Date().getHours())}${firstName ? `, ${firstName}` : ""}.`}
                </h1>
              </div>

              {rowError ? (
                <Banner
                  layout="inline"
                  style={{ maxWidth: 560, width: "100%" }}
                  model={{
                    id: "welcome-row-error",
                    tone: "error",
                    title: <span style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{rowError.message}</span>,
                    ...(rowError.action ? { actions: [rowError.action] } : {}),
                    ariaLabel: rowError.message,
                  }}
                />
              ) : null}
              {accountListError ? (
                <Banner
                  layout="inline"
                  style={{ maxWidth: 560, width: "100%" }}
                  model={{
                    id: "welcome-account-projects-load-error",
                    tone: "warning",
                    report: false,
                    title: accountListError,
                    detail: "Check your connection, then try again.",
                    actions: [{ label: "Retry", onClick: retryAccountList, busy: accountListRetrying }],
                  }}
                />
              ) : null}
              {recentListError ? (
                <Banner
                  layout="inline"
                  style={{ maxWidth: 560, width: "100%" }}
                  model={{
                    id: "welcome-recents-load-error",
                    tone: "warning",
                    title: `${BRAND.NAME} couldn't read your recent projects`,
                    detail: recentListError,
                    actions: [{ label: "Retry", onClick: loadRecentProjects }],
                    dismiss: { onDismiss: () => setRecentListError(null) },
                  }}
                />
              ) : null}
              {webZeroMachines ? (
                <WebZeroMachines
                  notice={webZeroMachines}
                  projectCount={homeProjectCount}
                  freeGithubGateMode={freeGithubGateMode}
                />
              ) : null}

              <Suspense fallback={firstPrompt ? (
                <HomeFirstDraftFallback
                  sendRequested={composerSendRequested}
                  onSendRequested={() => setComposerSendRequested(true)}
                />
              ) : <div className="ade-liquid-glass ade-liquid-glass-strong h-[153px] w-full rounded-[var(--chat-radius-shell)]" />}>
                <HomeComposer
                  firstPrompt={firstPrompt}
                  projectItems={pickerItems}
                  selected={selectedComposerTarget}
                  onSelectTarget={handleSelectComposerTarget}
                  onOpenTarget={handleOpenComposerTarget}
                  onShelfAction={handleHomeShelfAction}
                  webMode={webMode}
                  hasOwnComputer={hasOwnComputer}
                  showChatWithoutProject={showChatWithoutProject}
                  onProjectAction={openProjectWindow}
                  onSubmit={handleHomeComposerSubmit}
                  draftStore={homeComposerDraftStore}
                  onDraftChange={setComposerDraft}
                  attachments={composerAttachments}
                  onAttachmentsChange={setComposerAttachments}
                  submitting={composerSubmitting}
                  destinationsLoading={composerDestinationsLoading}
                  destinationsError={composerDestinationsError}
                  onRetryDestinations={retryDestinations}
                  sendRequested={composerSendRequested}
                  onSendRequestTaken={takeComposerSendRequest}
                  autoFocus
                />
              </Suspense>

              {firstPrompt && !simpleHome && samplePromptGroup === "shown" ? <SamplePrompts disabled={composerSubmitting || composerSendRequested} /> : null}

              {simpleHome ? (
                <Suspense fallback={<SimpleHomeCardsLoading />}>
                  <SimpleHomeCards
                    web={isWebClientMode()}
                    account={cloudAccount}
                    checklist={checklist}
                    actions={checklistActions}
                    onNewProject={() => openProjectWindow("project-create")}
                    onAddRepo={(repoUrl) => openChooseProject({ intent: "project-clone", repoUrl })}
                    onOpenFolder={(folderPath) => openChooseProject({ intent: "project-browse", folderPath })}
                  />
                </Suspense>
              ) : firstPageWaits ? null : (
                <div
                  className="ade-home-chat-widgets"
                  data-multi={layoutCells(homeItems).length > 2 ? "true" : undefined}
                >
                  <HomeWidgetGrid
                    style={appearanceStyle}
                    renderWidget={renderFocusWidget}
                    minColumnWidth={260}
                    fillWidth
                  />
                </div>
              )}

              {/* Quiet inline desktop link only on Web when the person has no computers or projects yet. */}
              {webMode && !simpleHome && !firstPageWaits && !hasOwnComputer && homeRows.length === 0 ? (
                <button
                  type="button"
                  className="ade-home-install-link"
                  data-testid="home-install-desktop-pill"
                  onClick={() => {
                    captureWebNoMachineCtaClicked("download_desktop_focus_pill");
                    openExternalUrl(ADE_DOWNLOAD_PAGE_URL);
                  }}
                >
                  <Laptop size={13} aria-hidden />
                  <span>Download {BRAND.NAME} Desktop</span>
                  <ArrowUpRight size={12} aria-hidden />
                </button>
              ) : null}
            </div>
          </div>
        ) : (
          <>
            {editingHome ? (
              <div className="ade-home-edit-bar">
                <Suspense fallback={null}>
                  <HomeEditTools onDone={() => setEditingHome(false)} />
                </Suspense>
              </div>
            ) : homeMode === "hybrid" ? null : (
              // Hybrid has no title: the prompt box heads the page.
              <WelcomeHero
                headline={headline}
                onHeadline={openHeadlineTarget}
                machinesOnline={machinesOnline}
                // DAEX Cloud is a row of its own, not one of the person's computers.
                machinesTotal={machineRows.filter((row) => row.key !== ADE_CLOUD_MACHINE_ID).length}
                actions={(
                  <>
                    <HomeAction
                      icon={Plus}
                      primary
                      label="Add project"
                      tour="project.welcomeAddButton"
                      onboardingAnchor="add-project"
                      onClick={() => {
                        if (webMode && !hasOwnComputer && webMachines.length === 0) {
                          captureWebNoMachineCtaClicked("add_project_hero");
                        }
                        openAddProject();
                      }}
                    />
                    {showChatWithoutProject ? (
                      <HomeAction
                        icon={ChatCircleDots}
                        label={webMode && activeWebMachine ? `Chat on ${activeWebMachine.name}` : "Projectless chat"}
                        onClick={() => (webMode ? openWebChats() : navigate("/bots"))}
                      />
                    ) : null}
                    {/* DAEX Scouts: the person's own scouts as its icon, and how many need them. */}
                    <button
                      type="button"
                      className="ade-home-action"
                      title={BRAND.BOTS_NAME}
                      data-testid="home-scouts-button"
                      onClick={() => {
                        if (webMode && !hasOwnComputer && webMachines.length === 0) {
                          captureWebNoMachineCtaClicked("open_scouts");
                        }
                        if (webMode && activeWebMachine) openWebChats();
                        else navigate("/bots");
                      }}
                    >
                      <BotsCluster size={16} />
                      <span className="ade-home-action-label">{BRAND.BOTS_NAME}</span>
                      <BotsTabBadge needsYouOnly />
                    </button>
                    {upstreamReaches ? (
                      <button
                        type="button"
                        className="ade-home-action ade-home-icon-action"
                        aria-label={BRAND.UPSTREAM_TAB_LABEL}
                        title={BRAND.UPSTREAM_TAB_LABEL}
                        onClick={() => navigate(UPSTREAM_ROUTE)}
                      >
                        <UpstreamMark size={18} />
                      </button>
                    ) : null}
                    {verifyReaches ? (
                      <button
                        type="button"
                        className="ade-home-action ade-home-icon-action"
                        aria-label={BRAND.VERIFY_TAB_LABEL}
                        title={BRAND.VERIFY_TAB_LABEL}
                        onClick={() => navigate(VERIFY_ROUTE)}
                      >
                        <VerifyMark size={18} />
                      </button>
                    ) : null}
                    {/* The desktop's own browser and Apple Music, each a tab of its
                        own, as square app-icon buttons beside the text actions. */}
                    {browserAvailable ? (
                      <button
                        type="button"
                        className="ade-home-action ade-home-icon-action"
                        aria-label="Browser"
                        title="Browser"
                        onClick={() => navigate(BROWSER_TAB_ROUTE)}
                      >
                        <Globe size={17} aria-hidden />
                      </button>
                    ) : null}
                    {musicAvailable && !hiddenApps.includes("appleMusic") ? <HomeAppButton app="appleMusic" /> : null}
                    {musicAvailable && !hiddenApps.includes("spotify") ? <HomeAppButton app="spotify" /> : null}
                  </>
                )}
              />
            )}

            {homeMode === "dashboard" && getStarted.show && !editingHome ? (
              <GetStartedCard
                state={getStarted}
                onAddProject={openAddProject}
                trackNoMachine={webMode && !hasOwnComputer && webMachines.length === 0}
              />
            ) : null}
            {homeMode === "dashboard" && webMode && !hasOwnComputer && webMachines.length === 0 && !editingHome ? <DesktopDownloadCard /> : null}
            {homeMode === "dashboard" && webMode && !hasOwnComputer && webMachines.length > 0 && getStarted.finished && !editingHome ? (
              <InstallAdeChip projectCount={homeProjectCount} freeGithubGateMode={freeGithubGateMode} />
            ) : null}
            {/* Above the recents list, not inside it: "Chat without a project"
                reports its failures here too, and that button works with zero
                recents — where a banner scoped to the list rendered nothing. */}
            {rowError ? (
              <Banner
                layout="inline"
                style={{ maxWidth: 520, width: "100%" }}
                model={{
                  id: "welcome-row-error",
                  tone: "error",
                  title: <span style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{rowError.message}</span>,
                    ...(rowError.action ? { actions: [rowError.action] } : {}),
                  ariaLabel: rowError.message,
                }}
              />
            ) : null}
            {accountListError ? (
              <Banner
                layout="inline"
                style={{ maxWidth: 520, width: "100%" }}
                model={{
                  id: "welcome-account-projects-load-error",
                  tone: "warning",
                  report: false,
                  title: accountListError,
                  detail: "Check your connection, then try again.",
                  actions: [{ label: "Retry", onClick: retryAccountList, busy: accountListRetrying }],
                }}
              />
            ) : null}
            {recentListError ? (
              <Banner
                layout="inline"
                style={{ maxWidth: 520, width: "100%" }}
                model={{
                  id: "welcome-recents-load-error",
                  tone: "warning",
                  title: `${BRAND.NAME} couldn't read your recent projects`,
                  detail: recentListError,
                  actions: [{ label: "Retry", onClick: loadRecentProjects }],
                  dismiss: { onDismiss: () => setRecentListError(null) },
                }}
              />
            ) : null}
            {webZeroMachines ? (
              <WebZeroMachines
                notice={webZeroMachines}
                projectCount={homeProjectCount}
                freeGithubGateMode={freeGithubGateMode}
              />
            ) : null}

            {homeMode === "hybrid" ? (
              <div className="ade-home-hybrid-prompt" onBlurCapture={clearTypingQuiet}>
                <Suspense fallback={<div className="ade-liquid-glass ade-liquid-glass-strong h-[153px] w-full rounded-[var(--chat-radius-shell)]" />}>
                  <HomeComposer
                    projectItems={pickerItems}
                    selected={selectedComposerTarget}
                    onSelectTarget={handleSelectComposerTarget}
                    onOpenTarget={handleOpenComposerTarget}
                    onShelfAction={handleHomeShelfAction}
                    webMode={webMode}
                    hasOwnComputer={hasOwnComputer}
                    showChatWithoutProject={showChatWithoutProject}
                      onProjectAction={openProjectWindow}
                    onSubmit={handleHomeComposerSubmit}
                    draftStore={homeComposerDraftStore}
                    onDraftChange={setComposerDraft}
                    attachments={composerAttachments}
                    onAttachmentsChange={setComposerAttachments}
                    submitting={composerSubmitting}
                    destinationsLoading={composerDestinationsLoading}
                    destinationsError={composerDestinationsError}
                    onRetryDestinations={retryDestinations}
                    sendRequested={composerSendRequested}
                    onSendRequestTaken={takeComposerSendRequest}
                  />
                </Suspense>
              </div>
            ) : null}

            <HomeWidgetGrid
              style={appearanceStyle}
              renderWidget={renderWidget}
            />
          </>
        )}
      </div>
      </HomeRenderWidgetContext.Provider>
      </HomeDataContext.Provider>

      {backgroundMenu.menu}
      <ContextMenu
        menu={rowMenu}
        entries={rowMenuEntries}
        onClose={closeRowMenu}
        label="Project"
      />
      {iconDialogTarget ? (
        <Suspense fallback={null}>
          <ProjectIconDialog target={iconDialogTarget} onClose={closeIconDialog} />
        </Suspense>
      ) : null}
      {cloneLocallyTarget ? (
        <Suspense fallback={null}>
          <CloneLocallyDialog
            target={cloneLocallyTarget}
            onClose={() => setCloneLocallyTarget(null)}
            onOpenProject={openProjectCopy}
          />
        </Suspense>
      ) : null}

      {mergeTarget ? (
        <Suspense fallback={null}>
          <MergeWorktreeProjectDialog
            recent={mergeTarget}
            recentKey={recentKey(mergeTarget)}
            onClose={() => setMergeTarget(null)}
            onRecentsUpdated={(next) => {
              setRecentProjects(next);
              setMergeTarget(null);
            }}
          />
        </Suspense>
      ) : null}

      {projectRequest ? (
        <Suspense fallback={null}>
          <CommandPalette
            open
            onOpenChange={(open) => { if (!open) setProjectRequest(null); }}
            intent={projectRequest.intent}
            repoUrl={projectRequest.repoUrl}
            folderPath={projectRequest.folderPath}
            onChoose={projectRequest.choose ? takeChosenProject : undefined}
          />
        </Suspense>
      ) : null}
    </div>
  );
}

/**
 * Isolated fallback textarea while the lazy `HomeComposer` chunk loads.
 * Keeps `useHomeComposerDraftStore.draft` subscriptions out of the top-level
 * `ProjectWelcomePage` so typing never re-renders the whole welcome surface.
 */
function HomeFirstDraftFallback({
  sendRequested,
  onSendRequested,
}: {
  sendRequested: boolean;
  onSendRequested: () => void;
}) {
  const draft = useHomeComposerDraftStore((state) => state.draft);
  const setDraft = useHomeComposerDraftStore((state) => state.setDraft);
  return (
    <textarea
      autoFocus
      aria-label="Message"
      className="ade-home-first-draft"
      placeholder="Describe your idea..."
      value={draft}
      readOnly={sendRequested}
      aria-busy={sendRequested}
      onChange={(event) => {
        noteComposerTypingActivity();
        setDraft(event.target.value);
      }}
      onKeyDown={(event) => {
        if (!isHomeSendKey(event)) return;
        event.preventDefault();
        // The box sends it as soon as it is here.
        if (draft.trim()) onSendRequested();
      }}
    />
  );
}
