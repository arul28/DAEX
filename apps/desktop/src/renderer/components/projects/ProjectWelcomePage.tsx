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
  ChatCircleDots,
  DownloadSimple,
  Eye,
  FolderOpen,
  GitMerge,
  Globe,
  Laptop,
  MusicNotes,
  Plus,
  SlidersHorizontal,
  Trash,
} from "@phosphor-icons/react";
import type { AccountProjectView } from "../../../shared/accountProject";
import { adeCloudBinding, isAdeCloudBinding } from "../../../shared/adeCloud/binding";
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
import { useAddProjectRequest } from "../../state/addProjectRequest";
import { isSupersededRemoteOpenError, useAppStore } from "../../state/appStore";
import { normalizeGitRemoteIdentity } from "../../../shared/crossMachineHandoff";
import { WorkToolPickerBackdrop } from "../terminals/WorkToolPickerBackdrop";
import { COLORS } from "../lanes/laneDesignTokens";
import { webStoppedTabCopies } from "../app/webResumeOwnedTabs";
import { Banner } from "../ui/notice";
import {
  ACCOUNT_MACHINE_TARGET_PREFIX,
  recentProjectLocationKey,
  localBindingFromRecent,
  remoteBindingFromRecent,
  type RecentProjectGroup,
} from "../app/projectTabGrouping";
import { isWebClientMode } from "../../lib/webClientMode";
import { useOptionalWebWorkspace, useWebMachines } from "../../webclient/workspace/WebWorkspaceContext";
import { webRecentProjects } from "../../webclient/workspace/webWorkspaceModel";
import { ProjectsCard } from "./ProjectWelcomeProjectsCard";
import { greetingFor, HomeAction, WelcomeHero, useMachineRows } from "./ProjectWelcomeHome";
import { BotsCluster } from "../bots/BotsCluster";
import { BotsTabBadge } from "../bots/BotsTabBadge";
import { HomeWidgetGrid, useHomeGridMetrics } from "../home/HomeWidgetGrid";
import { gridMetrics } from "../home/homeGridPack";
import { HomeDataContext, HomeRenderWidgetContext } from "../home/homeData";
import { useHomeLayoutStore } from "../home/homeLayout";
import { useHomePageWiring } from "../home/useHomePageWiring";
import {
  buildHomeProjectPickerGroups,
  defaultHomePickerSelection,
  type HomePickerProjectItem,
  type HomePickerSelection,
} from "../home/homeProjectPickerModel";
import type { HomeComposerSubmitPayload } from "../home/HomeComposer";
import { subscribeComposerTypingActivity } from "../../lib/composerTypingActivity";
import {
  clearFirstRunPreferredProject,
  FIRST_RUN_PREFERRED_PROJECT_EVENT,
  peekFirstRunPreferredProject,
  queueHomePromptHandoff,
  setPendingWorktreeHomeSend,
} from "../../lib/homePromptHandoff";
import { openStartChatDraft } from "../../lib/workDraft";
import { arePathsEqual } from "../../lib/pathUtils";
import { openExternalUrl } from "../../lib/openExternal";
import { useAccountStatus } from "../../lib/account";
import { AdeWordmark } from "../ui/AdeWordmark";
import { useBackgroundContextMenu } from "../../scene/BackgroundContextMenu";
import {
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
import { useDesktopFirstAccountTab, useHomeAccountProjects } from "./useHomeAccountProjects";
import {
  ADE_DOWNLOAD_PAGE_URL,
  DesktopDownloadCard,
  GetStartedCard,
  GithubCloudReadyCard,
  InstallAdeChip,
  useGetStartedState,
} from "./GetStartedCard";
import { useHasOwnComputer, useOwnWebComputers } from "../../state/ownComputers";
import { homeRowRecordScope, withHomeDisplayNames, type HomeWebComputer } from "./homeProjectRows";
import { useProjectRecords } from "../../lib/useProjectRecords";
import { useHomeRowRemoval } from "./useHomeRowRemoval";
import { plainErrorText } from "../../lib/plainError";
import { notifyDesktopWindowReady } from "../../lib/windowReady";
import { BRAND } from "../../../shared/brand";

// Edit mode's toolbar, gallery and appearance sliders: loaded the first time
// someone customizes the page, never on the boot path.
const HomeEditTools = lazy(() => import("../home/HomeEditTools"));
const HomeComposer = lazy(() => import("../home/HomeComposer"));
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

export function ProjectWelcomePage() {
  useEffect(() => {
    notifyDesktopWindowReady();
  }, []);
  const navigate = useNavigate();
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
  const [projectBrowserOpen, setProjectBrowserOpen] = useState(false);
  useAddProjectRequest(useCallback(() => setProjectBrowserOpen(true), []));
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
  // A row action's failure (open, pin, forget).
  const [rowError, setRowError] = useState<string | null>(null);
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
  const homeMode = useHomeLayoutStore((s) => s.layout.mode);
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
  const { status: accountStatus } = useAccountStatus();
  const firstName = accountStatus.signedIn ? accountStatus.name?.trim().split(/\s+/)[0] || null : null;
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
  // An offline own computer is hidden everywhere: the button never names or dials one.
  const activeWebMachine = useMemo(() => {
    const online = ownWebMachines.filter((machine) => machine.status !== "offline");
    return online.find((machine) => machine.status === "live")
      ?? online.find((machine) => machine.key === workspace?.snapshot.lastActiveMachineKey)
      ?? online.find((machine) => machine.status === "available")
      ?? online[0]
      ?? null;
  }, [ownWebMachines, workspace?.snapshot.lastActiveMachineKey]);

  useEffect(() => {
    if (!webMode || !workspace) return;
    // Point the federated adapter back at its machine-less fallback while the
    // welcome surface is up, unless a project tab is still bound behind it.
    if (!workspace.adapter.getActiveBinding()) workspace.adapter.activateHub();
  }, [webMode, workspace]);

  // One source: the account's projects decide the rows and the count, on
  // every client; a project with no computer online opens as its repository
  // tab with no machine (0M). This computer's other folders follow.
  const { pendingForgetKeys, handleRemoveRow, handleShowAgain, handleHideGroup } = useHomeRowRemoval({ recentProjects, setRecentProjects, setRowError });
  const { list: listedHomeRows, openNoMachineTab } = useHomeAccountProjects({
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
    const rows = [...listedHomeRows.accountRows, ...listedHomeRows.hiddenRows, ...listedHomeRows.localGroups.flatMap((group) => group.rows)];
    return {
      recordScopes: rows.flatMap((row) => homeRowRecordScope(row) ?? []),
      localRoots: rows.flatMap((row) => (row.rp.kind !== "remote" && row.rp.rootPath ? [row.rp.rootPath] : [])),
    };
  }, [listedHomeRows]);
  const homeRecordNames = useProjectRecords(homeRecordScopes, null, homeLocalRoots);
  const homeList = useMemo(() => withHomeDisplayNames(listedHomeRows, homeRecordNames), [homeRecordNames, listedHomeRows]);
  const homeRows = useMemo(
    () => [...homeList.accountRows, ...homeList.localGroups.flatMap((group) => group.rows)],
    [homeList],
  );
  const visibleProjectGroups = useMemo(() => homeRows.map((row) => row.group), [homeRows]);

  // Selecting anything on the hosted client connects its machine first — a
  // machine the account can reach is never a dead end (bug-ledger C2d).
  const openWebProject = useCallback(
    (machineKey: string, projectId: string, rowKey: string, onUnreachable?: () => boolean) => {
      if (!workspace) return;
      const machine = webMachineByKey.get(machineKey);
      setRowError(null);
      const accountMachineKey = machine?.accountMachine?.machineKey ?? machineKey;
      const restingCloud = Boolean(machine && isRestingAdeCloudMachine(accountMachineKey, machine.status === "offline"));
      if (!machine || restingCloud) {
        // The row of an open tab or a resting DAEX Cloud computer opens through
        // `switchRemoteProject` -> resting account-answered tab, never waking it.
        void (async () => {
          try {
            const opened = await switchRemoteProject(machineKey, projectId);
            if (isOpenBinding(opened)) navigate(workspace.consumePendingProjectPath() ?? "/work");
          } catch (error) {
            if (onUnreachable?.()) return;
            setRowError(plainErrorText(error, `${BRAND.NAME} couldn't open that project.`));
          }
        })();
        return;
      }
      setOpeningRowKey(rowKey);
      void (async () => {
        try {
          const targetId = await workspace.connectMachineEntry(machine);
          await workspace.adapter.openProject(targetId, projectId);
          navigate(workspace.consumePendingProjectPath() ?? "/work");
        } catch (error) {
          // An account row whose computer did not answer opens with no machine.
          if (onUnreachable?.()) return;
          setRowError(plainErrorText(error, `${BRAND.NAME} couldn't open that project.`));
        } finally {
          setOpeningRowKey((current) => (current === rowKey ? null : current));
        }
      })();
    },
    [navigate, switchRemoteProject, webMachineByKey, workspace],
  );

  // Lanes shared with this account: they need no computer of its own.
  const sharedRows = useLaneShareHomeRows();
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
            setDirectoryRetryError(null);
            void workspace.retryDirectory().catch((error) => {
              setDirectoryRetryError(
                plainErrorText(error, `${BRAND.NAME} couldn't reload the computers.`),
              );
            });
          },
          onSignIn: () => {
            setDirectoryRetryError(null);
            workspace.signIn();
          },
        })
      : null
  ), [directoryRetryError, webMachines.length, webMode, workspace]);

  const openWebChats = useCallback(() => {
    if (!workspace || !activeWebMachine) return;
    setRowError(null);
    // No row chrome to drive: this button is not a recents row, and marking its
    // machine busy is what used to spin every card that machine happened to own.
    void (async () => {
      try {
        const targetId = await workspace.connectMachineEntry(activeWebMachine);
        await workspace.adapter.activateChats(targetId);
        navigate("/bots");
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
          const rowKey = recentKey(rp);
          setOpeningRowKey(rowKey);
          void switchRemoteProject(unreachableTab.targetId, unreachableTab.projectId).then(
            (opened) => {
              // A later choice can supersede this open. The open can land on
              // the repository's ADE Cloud tab, so it checks what it returned.
              if (isOpenBinding(opened)) {
                navigate(workspace?.consumePendingProjectPath() ?? "/work");
              }
            },
            (error: unknown) => {
              if (!openNoMachineTab(rp)) setRowError(plainErrorText(error, `${BRAND.NAME} couldn't open that project.`));
            },
          ).finally(() => setOpeningRowKey((current) => (current === rowKey ? null : current)));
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
      void switchProjectToPath(rp.rootPath);
    },
    [
      cancelNewTab,
      connectionByTarget,
      openNoMachineTab,
      openWebProject,
      project?.rootPath,
      switchProjectToPath,
      navigate,
      switchRemoteProject,
      webMachineByAccountKey,
      webMachines,
      webMode,
      workspace,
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
          void switchProjectToPath(path);
        }
      } catch (error) {
        setRowError(plainErrorText(error, `${BRAND.NAME} couldn't open that folder.`));
      }
    },
    [switchProjectToPath],
  );

  const [rowMenu, setRowMenu] = useState<(NonNullable<ContextMenuState> & { key: string }) | null>(null);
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
  const getStarted = useGetStartedState({
    // Desktop: unknown until the recents are read, so a list still loading never finishes the card.
    priorWork: webMode ? hasOwnComputer && webRecents.length > 0 : recentsLoaded ? recentProjects.length > 0 : null,
  });
  const showChatWithoutProject = !webMode || activeWebMachine != null;
  useDesktopFirstAccountTab({ enabled: !webMode && recentsLoaded, hasLocalProjects: recentProjects.length > 0 });

  // Home Composer's Project Picker state (shared HomeProjectList source of truth).
  const pickerGroups = useMemo(
    () => buildHomeProjectPickerGroups({ list: homeList, webMode }),
    [homeList, webMode],
  );
  const [preferredFirstRunRoot, setPreferredFirstRunRoot] = useState<string | null>(() => peekFirstRunPreferredProject());
  useEffect(() => {
    const syncPreferred = () => setPreferredFirstRunRoot(peekFirstRunPreferredProject());
    window.addEventListener(FIRST_RUN_PREFERRED_PROJECT_EVENT, syncPreferred);
    return () => window.removeEventListener(FIRST_RUN_PREFERRED_PROJECT_EVENT, syncPreferred);
  }, []);
  const [manualSelection, setManualSelection] = useState<HomePickerSelection | null>(null);
  const [pendingAddedSelection, setPendingAddedSelection] = useState<HomePickerProjectItem | null>(null);
  const [composerDraft, setComposerDraft] = useState("");
  const [composerFiles, setComposerFiles] = useState<File[]>([]);
  const [composerSubmitting, setComposerSubmitting] = useState(false);
  const composerSubmittingRef = useRef(false);

  // Clear optimistic just-added Cloud selection once the account list includes it
  // (or when the signed-in account changes), so a later removal invalidates it.
  useEffect(() => {
    setPendingAddedSelection(null);
  }, [accountStatus.userId]);
  useEffect(() => {
    if (!pendingAddedSelection) return;
    const match = pickerGroups.allProjectItems.find((item) => item.id === pendingAddedSelection.id);
    if (match) {
      setPendingAddedSelection(null);
      setManualSelection(match);
    }
  }, [pendingAddedSelection, pickerGroups.allProjectItems]);

  const handleSelectComposerTarget = useCallback((next: HomePickerSelection) => {
    setPendingAddedSelection(null);
    setManualSelection(next);
  }, []);

  const selectedComposerTarget = useMemo<HomePickerSelection | null>(() => {
    if (pendingAddedSelection) {
      return pickerGroups.allProjectItems.find((item) => item.id === pendingAddedSelection.id) ?? pendingAddedSelection;
    }
    if (manualSelection) {
      if (manualSelection.kind === "personal") {
        return showChatWithoutProject ? manualSelection : null;
      }
      if (manualSelection.kind === "local-folder") {
        return manualSelection;
      }
      const updated = pickerGroups.allProjectItems.find((item) => item.id === manualSelection.id);
      if (updated) return updated;
    }
    return defaultHomePickerSelection({
      allProjectItems: pickerGroups.allProjectItems,
      preferredRootPath: preferredFirstRunRoot,
    });
  }, [manualSelection, pendingAddedSelection, pickerGroups.allProjectItems, preferredFirstRunRoot, showChatWithoutProject]);

  useEffect(() => {
    if (!preferredFirstRunRoot || !selectedComposerTarget || selectedComposerTarget.kind !== "project") return;
    if (selectedComposerTarget.isLocal && selectedComposerTarget.row.rp.rootPath === preferredFirstRunRoot) {
      clearFirstRunPreferredProject();
      setPreferredFirstRunRoot(null);
      setManualSelection(selectedComposerTarget);
    }
  }, [preferredFirstRunRoot, selectedComposerTarget]);

  const handleAddedAccountProject = useCallback((added: AccountProjectView) => {
    const address = added.repoKey.startsWith("repo:") ? added.repoKey.slice("repo:".length) : added.repoKey;
    const gitOriginUrl = `https://${address}`;
    const binding = adeCloudBinding({
      accountProjectId: added.id,
      displayName: added.name,
      gitOriginUrl,
      iconDataUrl: null,
    });
    const addedItem: HomePickerProjectItem = {
      kind: "project",
      id: `account:${added.id}`,
      group: "cloud",
      displayName: added.name,
      repository: `${added.owner}/${added.name}`,
      picks: [{ kind: "cloud", binding }],
      place: BRAND.CLOUD_NAME,
      online: true,
      isLocal: false,
      row: {
        key: added.id,
        kind: "account",
        repository: `${added.owner}/${added.name}`,
        computers: null,
        copies: [],
        iconDataUrl: null,
        group: {
          id: added.id,
          displayName: added.name,
          locations: [],
          primary: {
            summary: {
              rootPath: "",
              displayName: added.name,
              lastOpenedAt: new Date(added.addedAt).toISOString(),
              exists: true,
              kind: "remote",
              gitOriginUrl,
            },
            recentKey: null,
            machineId: "account-no-copy",
            machineName: BRAND.CLOUD_NAME,
            connectionState: null,
            reachable: false,
          },
          recentKeys: [],
          pinned: false,
          lastOpenedAt: new Date(added.addedAt).toISOString(),
        },
        rp: {
          rootPath: "",
          displayName: added.name,
          lastOpenedAt: new Date(added.addedAt).toISOString(),
          exists: true,
          kind: "remote",
          gitOriginUrl,
        },
      },
    };
    setPendingAddedSelection(addedItem);
    setManualSelection(addedItem);
  }, []);

  const handleHomeComposerSubmit = useCallback(async (payload: HomeComposerSubmitPayload): Promise<boolean> => {
    if (composerSubmittingRef.current) return false;
    composerSubmittingRef.current = true;
    setRowError(null);
    setComposerSubmitting(true);
    const store = useAppStore.getState();
    const { target, text, modelId, files } = payload;

    try {
      if (target.kind === "personal") {
        try {
          if (webMode) {
            if (!workspace || !activeWebMachine) {
              setRowError("No online computer is available for personal chats right now.");
              return false;
            }
            const targetId = await workspace.connectMachineEntry(activeWebMachine);
            await workspace.adapter.activateChats(targetId);
          } else {
            cancelNewTab();
          }
          queueHomePromptHandoff({ text, modelId, files, target: { kind: "personal" } });
          navigate("/bots");
          return true;
        } catch (error) {
          setRowError(plainErrorText(error, `${BRAND.NAME} couldn't open personal chats.`));
          return false;
        }
      }

      const finishLocalOpen = (requestedRootPath: string): boolean => {
        const latest = useAppStore.getState();
        const activeRootPath = latest.project?.rootPath ?? null;
        const activeBinding = latest.projectBinding;
        const matchesProject = activeRootPath != null && arePathsEqual(activeRootPath, requestedRootPath);
        const matchesBinding = activeBinding == null
          || (activeBinding.kind === "local" && arePathsEqual(activeBinding.rootPath, requestedRootPath));
        if (!matchesProject || !matchesBinding) return false;
        const activeBindingKey = activeBinding?.key ?? null;
        openStartChatDraft(latest.setWorkViewState, activeBindingKey ?? activeRootPath, "", null);
        queueHomePromptHandoff({
          text,
          modelId,
          files,
          target: { kind: "project", rootPath: activeRootPath, bindingKey: activeBindingKey },
        });
        navigate("/work");
        return true;
      };

      if (target.kind === "local-folder") {
        try {
          const inspection = await window.ade.project.inspectPath(target.rootPath).catch(() => null);
          const resolvedRootPath = inspection?.kind === "ade-managed-worktree" && inspection.parent?.rootPath
            ? inspection.parent.rootPath
            : inspection?.kind === "repo-root" && inspection.worktreeRoot
              ? inspection.worktreeRoot
              : target.rootPath;
          if (project?.rootPath && arePathsEqual(project.rootPath, resolvedRootPath)) {
            cancelNewTab();
          } else {
            await switchProjectToPath(resolvedRootPath);
          }
          const opened = finishLocalOpen(resolvedRootPath);
          if (!opened) {
            const wtPrompt = useAppStore.getState().worktreeOpenPrompt;
            if (wtPrompt) {
              setPendingWorktreeHomeSend({
                parentRoot: wtPrompt.inspection.parent?.rootPath ?? null,
                worktreeRoot: wtPrompt.inspection.worktreeRoot ?? resolvedRootPath,
                text,
                modelId,
                files,
                onConsumed: () => {
                  setComposerDraft("");
                  setComposerFiles([]);
                },
              });
            }
          }
          return opened;
        } catch (error) {
          setRowError(plainErrorText(error, `${BRAND.NAME} couldn't open that folder.`));
          return false;
        }
      }

      // Project target: DAEX Cloud vs local/remote machine.
      const rp = target.row.rp;
      const cloudPick = target.picks.find((pick) => pick.kind === "cloud") ?? null;
      const openOnAdeCloud = async (explicitAccountProjectId?: string | null): Promise<"opened" | "superseded" | "unavailable"> => {
        const originUrl = rp.gitOriginUrl ?? rp.remote?.gitOriginUrl ?? null;
        const normalizedOrigin = normalizeGitRemoteIdentity(originUrl);
        const accountProjectId = explicitAccountProjectId
          ?? (target.row.kind === "account" ? target.row.key : (normalizedOrigin ? `repo:${normalizedOrigin}` : null));
        if (!accountProjectId) return "unavailable";
        const cloudGitOriginUrl = cloudPick?.binding.gitOriginUrl ?? originUrl;
        const expectedBinding = adeCloudBinding({
          accountProjectId,
          displayName: target.displayName,
          gitOriginUrl: cloudGitOriginUrl,
          iconDataUrl: target.row.iconDataUrl,
        });
        await store.openAdeCloudProject({
          accountProjectId,
          displayName: target.displayName,
          gitOriginUrl: cloudGitOriginUrl,
          iconDataUrl: target.row.iconDataUrl,
        });
        const latest = useAppStore.getState();
        const activeBinding = latest.projectBinding;
        const cloudOrigin = normalizeGitRemoteIdentity(cloudGitOriginUrl);
        const matchesCloudDestination = isAdeCloudBinding(activeBinding) && (
          activeBinding.key === expectedBinding.key
          || activeBinding.projectId === accountProjectId
          || (cloudOrigin != null && normalizeGitRemoteIdentity(activeBinding.gitOriginUrl) === cloudOrigin)
        );
        if (!matchesCloudDestination) return "superseded";
        openStartChatDraft(latest.setWorkViewState, activeBinding.key, "", null);
        queueHomePromptHandoff({
          text,
          modelId,
          files,
          target: {
            kind: "project",
            accountProjectId: activeBinding.projectId,
            bindingKey: activeBinding.key,
          },
        });
        navigate("/work");
        return "opened";
      };

      if (target.group === "cloud") {
        try {
          const result = await openOnAdeCloud(target.row.key);
          if (result === "opened") return true;
          if (result === "unavailable") {
            setRowError(`${BRAND.NAME} couldn't open ${target.displayName} on ${BRAND.CLOUD_NAME}.`);
          }
          return false;
        } catch (error) {
          setRowError(plainErrorText(error, `${BRAND.NAME} couldn't open ${target.displayName} on ${BRAND.CLOUD_NAME}.`));
          return false;
        }
      }

      // Local or remote machine copy.
      if (rp.kind === "remote" && rp.remote) {
        const targetId = rp.remote.targetId;
        const projectId = rp.remote.projectId;
        const fallbackToCloud = async (failureMessage: string): Promise<boolean> => {
          try {
            const result = await openOnAdeCloud();
            if (result === "opened") return true;
            if (result === "superseded") return false;
          } catch (cloudError) {
            setRowError(plainErrorText(cloudError, failureMessage));
            return false;
          }
          setRowError(failureMessage);
          return false;
        };
        const finishRemoteOpen = (expectedTargetId: string, openedBinding?: { key: string; targetId: string; projectId: string; rootPath?: string | null } | null): boolean => {
          const latest = useAppStore.getState();
          const activeBinding = latest.projectBinding;
          const matchesStore = activeBinding?.kind === "remote"
            && !isAdeCloudBinding(activeBinding)
            && activeBinding.targetId === expectedTargetId
            && activeBinding.projectId === projectId;
          const matchesAdapter = webMode && workspace
            && openedBinding != null
            && openedBinding.targetId === expectedTargetId
            && openedBinding.projectId === projectId
            && workspace.adapter.getActiveBinding()?.key === openedBinding.key;
          if (!matchesStore && !matchesAdapter) return false;
          const resolvedBindingKey = matchesStore ? activeBinding.key : openedBinding!.key;
          const resolvedRootPath = matchesStore
            ? (latest.project?.rootPath ?? activeBinding.rootPath ?? rp.rootPath ?? null)
            : (openedBinding?.rootPath ?? rp.rootPath ?? null);
          openStartChatDraft(latest.setWorkViewState, resolvedBindingKey, "", null);
          queueHomePromptHandoff({
            text,
            modelId,
            files,
            target: {
              kind: "project",
              rootPath: resolvedRootPath,
              bindingKey: resolvedBindingKey,
              accountProjectId: target.row.kind === "account" ? target.row.key : null,
            },
          });
          navigate("/work");
          return true;
        };
        try {
          if (webMode && workspace) {
            const machineKey = targetId.startsWith(ACCOUNT_MACHINE_TARGET_PREFIX)
              ? targetId.slice(ACCOUNT_MACHINE_TARGET_PREFIX.length)
              : null;
            const machine = machineKey
              ? webMachineByAccountKey.get(machineKey) ?? null
              : webMachineByKey.get(targetId) ?? null;
            if (machine) {
              const connectedTargetId = await workspace.connectMachineEntry(machine);
              const opened = await workspace.adapter.openProject(connectedTargetId, projectId);
              return finishRemoteOpen(connectedTargetId, opened);
            }
            return await fallbackToCloud("No computer with this project is online.");
          }
          if (targetId.startsWith(ACCOUNT_MACHINE_TARGET_PREFIX)) {
            return await fallbackToCloud("No computer with this project is online.");
          }
          await switchRemoteProject(targetId, projectId);
          return finishRemoteOpen(targetId);
        } catch (error) {
          if (isSupersededRemoteOpenError(error)) return false;
          return await fallbackToCloud(plainErrorText(error, `${BRAND.NAME} couldn't open ${target.displayName}.`));
        }
      }

      // Local project on this computer.
      try {
        if (project?.rootPath && arePathsEqual(project.rootPath, rp.rootPath)) {
          cancelNewTab();
        } else {
          await switchProjectToPath(rp.rootPath);
        }
        const opened = finishLocalOpen(rp.rootPath);
        if (!opened) {
          const wtPrompt = useAppStore.getState().worktreeOpenPrompt;
          if (wtPrompt) {
            setPendingWorktreeHomeSend({
              parentRoot: wtPrompt.inspection.parent?.rootPath ?? null,
              worktreeRoot: wtPrompt.inspection.worktreeRoot ?? rp.rootPath,
              text,
              modelId,
              files,
              onConsumed: () => {
                setComposerDraft("");
                setComposerFiles([]);
              },
            });
          }
        }
        return opened;
      } catch (error) {
        setRowError(plainErrorText(error, `${BRAND.NAME} couldn't open ${target.displayName}.`));
        return false;
      }
    } finally {
      composerSubmittingRef.current = false;
      setComposerSubmitting(false);
    }
  }, [
    activeWebMachine,
    cancelNewTab,
    navigate,
    project?.rootPath,
    switchProjectToPath,
    switchRemoteProject,
    webMachineByAccountKey,
    webMachineByKey,
    webMode,
    workspace,
  ]);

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
      rows={homeList.accountRows}
      hiddenRows={homeList.hiddenRows}
      localGroups={homeList.localGroups}
      // The account's count, hidden rows included; this computer's recents when there is no account list.
      count={homeList.accountCount ?? homeRows.length}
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
      onHideGroup={handleHideGroup}
      onMerge={setMergeTarget}
      onRowMenu={setRowMenu}
    />
  ), [
    connectingKeys,
    connectionByTarget,
    handleRemoveRow,
    handleShowAgain,
    handleHideGroup,
    handleListKeyDown,
    handleOpen,
    handleTogglePin,
    openingRowKey,
    pendingForgetKeys,
    project?.rootPath,
    projectBinding,
    homeList,
    homeRows.length,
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

  const backgroundPageEntries = useMemo((): ContextMenuEntry[] => {
    const entries: ContextMenuEntry[] = [
      {
        kind: "item",
        key: "add-project",
        label: "Add project…",
        icon: Plus,
        onSelect: () => setProjectBrowserOpen(true),
      },
    ];
    if (showChatWithoutProject) {
      entries.push({
        kind: "item",
        key: "chat",
        label: "Chat without a project",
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
  }, [browserAvailable, musicAvailable, navigate, openWebChats, setEditingHome, showChatWithoutProject, webMode]);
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
      {/* The welcome screen is one field with the top bar's gradient. */}
      <div aria-hidden style={{ position: "absolute", inset: 0, zIndex: -1, pointerEvents: "none" }}>
        <WorkToolPickerBackdrop theme={theme} field="window" />
      </div>
      <style>
        {`@keyframes ade-welcome-mark {
            from { opacity: 0; transform: translateY(8px) scale(0.985); }
            to { opacity: 1; transform: none; }
          }
          @media (prefers-reduced-motion: reduce) {
            [data-ade-welcome-motion] { animation: none !important; }
          }`}
      </style>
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
          <>
            <header className="ade-home-chat-topbar">
              <div className="ade-home-actions">
                {editingHome ? (
                  <Suspense fallback={null}>
                    <HomeEditTools onDone={() => setEditingHome(false)} />
                  </Suspense>
                ) : (
                  <>
                    <div className="ade-home-mode-switch" role="group" aria-label="Home view" data-testid="home-mode-switch">
                      <button
                        type="button"
                        aria-pressed={true}
                        onClick={() => switchChatDashboard("chat")}
                      >
                        Chat
                      </button>
                      <button
                        type="button"
                        aria-pressed={false}
                        onClick={() => switchChatDashboard("dashboard")}
                      >
                        Dashboard
                      </button>
                    </div>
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
            </header>

            <div className="ade-home-chat-stage">
              <div className="ade-home-chat-column">
                <div className="ade-home-chat-brand">
                  <div className="ade-home-chat-wordmark">
                    <AdeWordmark alt={BRAND.NAME} className="h-full w-full object-contain" draggable={false} />
                  </div>
                  <h1 className="ade-home-chat-greeting">
                    {greetingFor(new Date().getHours())}
                    {firstName ? `, ${firstName}` : ""}.
                  </h1>
                </div>

                {!editingHome ? (
                  <GithubCloudReadyCard state={getStarted} onAddProject={() => setProjectBrowserOpen(true)} />
                ) : null}
                {rowError ? (
                  <Banner
                    layout="inline"
                    style={{ maxWidth: 560, width: "100%" }}
                    model={{
                      id: "welcome-row-error",
                      tone: "error",
                      title: <span style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{rowError}</span>,
                      ariaLabel: rowError,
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
                {webZeroMachines ? <WebZeroMachines notice={webZeroMachines} /> : null}

                <Suspense fallback={<div className="ade-liquid-glass ade-liquid-glass-strong h-[92px] w-full rounded-[var(--chat-radius-shell)]" />}>
                  <HomeComposer
                    groups={pickerGroups}
                    selected={selectedComposerTarget}
                    onSelectTarget={handleSelectComposerTarget}
                    webMode={webMode}
                    hasOwnComputer={hasOwnComputer}
                    showChatWithoutProject={showChatWithoutProject}
                    onAddedAccountProject={handleAddedAccountProject}
                    onSubmit={handleHomeComposerSubmit}
                    draft={composerDraft}
                    onDraftChange={setComposerDraft}
                    files={composerFiles}
                    onFilesChange={setComposerFiles}
                    submitting={composerSubmitting}
                    autoFocus
                  />
                </Suspense>

                {/* Cleanly outside the prompt box: Web desktop-install companion pill (0 projects / 0 computers) + subtle secondary action strip. */}
                {webMode && !hasOwnComputer && homeRows.length === 0 ? (
                  <button
                    type="button"
                    className="ade-home-install-pill"
                    data-testid="home-install-desktop-pill"
                    onClick={() => openExternalUrl(ADE_DOWNLOAD_PAGE_URL)}
                  >
                    <Laptop size={14} aria-hidden />
                    <span>Install the desktop app</span>
                    <DownloadSimple size={12} aria-hidden />
                  </button>
                ) : null}

                <div className="ade-home-secondary-strip" aria-label="Quick destinations">
                  <button
                    type="button"
                    className="ade-home-secondary-pill"
                    data-tour="project.welcomeAddButton"
                    data-onboarding-anchor="add-project"
                    onClick={() => setProjectBrowserOpen(true)}
                  >
                    <Plus size={13} aria-hidden />
                    <span>Add project</span>
                  </button>
                  <button
                    type="button"
                    className="ade-home-secondary-pill"
                    title={BRAND.BOTS_NAME}
                    data-testid="home-scouts-button"
                    onClick={() => (webMode && activeWebMachine ? openWebChats() : navigate("/bots"))}
                  >
                    <BotsCluster size={14} />
                    <span>{BRAND.BOTS_NAME}</span>
                    <BotsTabBadge needsYouOnly />
                  </button>
                  {browserAvailable ? (
                    <button
                      type="button"
                      className="ade-home-secondary-pill"
                      aria-label="Browser"
                      title="Browser"
                      onClick={() => navigate(BROWSER_TAB_ROUTE)}
                    >
                      <Globe size={14} aria-hidden />
                      <span>Browser</span>
                    </button>
                  ) : null}
                  {musicAvailable && !hiddenApps.includes("appleMusic") ? <HomeAppButton app="appleMusic" /> : null}
                  {musicAvailable && !hiddenApps.includes("spotify") ? <HomeAppButton app="spotify" /> : null}
                </div>
              </div>
            </div>
          </>
        ) : (
          <>
            <WelcomeHero
              headline={headline}
              onHeadline={openHeadlineTarget}
              machinesOnline={machinesOnline}
              machinesTotal={machineRows.length}
              actions={editingHome ? (
                <Suspense fallback={null}>
                  <HomeEditTools onDone={() => setEditingHome(false)} />
                </Suspense>
              ) : (
                <>
                  <HomeAction
                    icon={Plus}
                    primary
                    label="Add project"
                    tour="project.welcomeAddButton"
                    onboardingAnchor="add-project"
                    onClick={() => setProjectBrowserOpen(true)}
                  />
                  {showChatWithoutProject ? (
                    <HomeAction
                      icon={ChatCircleDots}
                      label={webMode && activeWebMachine ? `Chat on ${activeWebMachine.name}` : "Chat without a project"}
                      onClick={() => (webMode ? openWebChats() : navigate("/bots"))}
                    />
                  ) : null}
                  {/* DAEX Scouts: the person's own scouts as its icon, and how many need them. */}
                  <button
                    type="button"
                    className="ade-home-action"
                    title={BRAND.BOTS_NAME}
                    data-testid="home-scouts-button"
                    onClick={() => (webMode && activeWebMachine ? openWebChats() : navigate("/bots"))}
                  >
                    <BotsCluster size={16} />
                    <span className="ade-home-action-label">{BRAND.BOTS_NAME}</span>
                    <BotsTabBadge needsYouOnly />
                  </button>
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
                  <div className="ade-home-mode-switch" role="group" aria-label="Home view" data-testid="home-mode-switch">
                    <button
                      type="button"
                      aria-pressed={homeMode !== "dashboard"}
                      onClick={() => switchChatDashboard("chat")}
                    >
                      Chat
                    </button>
                    <button
                      type="button"
                      aria-pressed={homeMode === "dashboard"}
                      onClick={() => switchChatDashboard("dashboard")}
                    >
                      Dashboard
                    </button>
                  </div>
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
            />

            {!editingHome ? (
              <GithubCloudReadyCard state={getStarted} onAddProject={() => setProjectBrowserOpen(true)} />
            ) : null}
            {homeMode === "dashboard" && getStarted.show && !editingHome ? (
              <GetStartedCard state={getStarted} onAddProject={() => setProjectBrowserOpen(true)} />
            ) : null}
            {homeMode === "dashboard" && webMode && !hasOwnComputer && webMachines.length === 0 && !editingHome ? <DesktopDownloadCard /> : null}
            {homeMode === "dashboard" && webMode && !hasOwnComputer && webMachines.length > 0 && getStarted.finished && !editingHome ? <InstallAdeChip /> : null}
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
                  title: <span style={{ whiteSpace: "pre-wrap", overflowWrap: "anywhere" }}>{rowError}</span>,
                  ariaLabel: rowError,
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
            {webZeroMachines ? <WebZeroMachines notice={webZeroMachines} /> : null}

            {homeMode === "hybrid" ? (
              <div className="ade-home-hybrid-prompt" onBlurCapture={clearTypingQuiet}>
                <Suspense fallback={<div className="ade-liquid-glass ade-liquid-glass-strong h-[92px] w-full rounded-[var(--chat-radius-shell)]" />}>
                  <HomeComposer
                    groups={pickerGroups}
                    selected={selectedComposerTarget}
                    onSelectTarget={handleSelectComposerTarget}
                    webMode={webMode}
                    hasOwnComputer={hasOwnComputer}
                    showChatWithoutProject={showChatWithoutProject}
                    onAddedAccountProject={handleAddedAccountProject}
                    onSubmit={handleHomeComposerSubmit}
                    draft={composerDraft}
                    onDraftChange={setComposerDraft}
                    files={composerFiles}
                    onFilesChange={setComposerFiles}
                    submitting={composerSubmitting}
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

      {projectBrowserOpen ? (
        <Suspense fallback={null}>
          <CommandPalette
            open={projectBrowserOpen}
            onOpenChange={setProjectBrowserOpen}
            intent="project-add"
          />
        </Suspense>
      ) : null}
    </div>
  );
}
