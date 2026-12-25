import React, { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { AnimatePresence, motion } from "motion/react";
import type { LaneSummary, OpenProjectBinding, TerminalSessionSummary } from "../../../shared/types";
import { isChatToolType } from "../../lib/sessions";
import { effectiveRuntimeBinding } from "../../lib/chatMachineRouting";
import { isAddressedToThisDesktop } from "../../lib/desktopClient";
import { registerIssueInPlaceHost, subscribeIssueToolRequests } from "../../lib/issueNavigation";
import { paneTransition } from "../../lib/motion";
import { ADE_OPEN_BUILT_IN_BROWSER_EVENT } from "../../lib/openExternal";
import { useAgentBrowserOpens } from "../../lib/agentBrowserOpens";
import { holdRemoteBrowserOpen, remoteBrowserOpenMatchesOwner } from "../../lib/pendingRemoteBrowserOpens";
import { useServeRemoteBrowserCalls } from "../../lib/remoteBrowserCallHost";
import { useLatestCallback } from "../../lib/stableIdentity";
import {
  ADE_WORK_SIDEBAR_BROWSER_RESIZE_END_EVENT,
  ADE_WORK_SIDEBAR_BROWSER_RESIZE_START_EVENT,
} from "../../lib/workSidebarBrowserResize";
import { projectStateKeyForBinding, selectActiveProjectRoot, useAppStore, type WorkSidebarTab } from "../../state/appStore";
import { registerVisitingPrHost } from "../chat/chatVisitingPrs";
import { subscribeFilesOpenInTools } from "../files/v2/filesOpenRequests";
import { cn } from "../ui/cn";
import { WorkLiveCornerCard } from "../work/WorkLiveCornerCard";
import { NativeToolFeedsProvider } from "./NativeToolFeedsContext";
import { useRemoteDeviceTabs } from "./useRemoteDeviceTabs";
import { useWorkShowRequests } from "./useWorkShowRequests";
import { useWorkSidebarTool } from "./useWorkSidebarTool";
import { AppleDeviceMiniPlayer, AndroidDeviceMiniPlayer } from "./WorkDeviceMiniPlayers";
import { WorkSidebar } from "./WorkSidebar";
import {
  beginWorkSidebarSplitterDrag,
  clampWorkSidebarWidthPct,
  MAX_WORK_SIDEBAR_WIDTH_PCT,
  MIN_WORK_SIDEBAR_WIDTH_PCT,
  nextWorkSidebarWidthPctForKey,
} from "./workSidebarSplitter";
import type { WorkSidebarContextTarget } from "./workToolContextInsertion";
import {
  clearPendingGitDiffOpenRequest,
  clearPendingWorkToolRequest,
  hasPendingGitDiffOpenRequest,
  subscribeGitDiffOpenInTools,
  subscribeWorkToolRequests,
  takePendingGitDiffOpenRequest,
  takePendingWorkToolRequest,
} from "./workToolRequests";

/**
 * The tools pane's flex box, found by attribute rather than held in a ref.
 *
 * It is the direct child of an `AnimatePresence`, and motion's `PopChild` reads
 * `children.props.ref` on that child unconditionally — which under React 18
 * trips the "`ref` is not a prop" warning for ANY ref, forwardRef included. The
 * resize drag only needs the node while a drag is in flight, so it queries for
 * it at mousedown instead of carrying one.
 */
const WORK_SIDEBAR_PANE_ATTR = "data-work-sidebar-pane";

function dispatchWorkSidebarBrowserResizeEvent(type: "start" | "end"): void {
  window.dispatchEvent(new Event(
    type === "start"
      ? ADE_WORK_SIDEBAR_BROWSER_RESIZE_START_EVENT
      : ADE_WORK_SIDEBAR_BROWSER_RESIZE_END_EVENT,
  ));
}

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

/** The pane's openness and width. The page that shows the pane owns them. */
export type WorkToolsPaneView = {
  workSidebarOpen: boolean;
  workSidebarWidthPct: number;
  setWorkSidebarOpen: (open: boolean) => void;
  setWorkSidebarWidthPct: (widthPct: number) => void;
};

/**
 * The tools beside a chat (Git, Files, the pull request, the browser, the
 * devices): which one shows, and everything that asks for one. The Work page
 * and a chat of a DAEX Upstream task use this one, with `WorkToolsFrame`.
 */
export function useWorkToolsPane({
  active: workContentActive,
  activeSession: activeWorkSession,
  laneId: activeLaneId,
  runtimePin: activeWorkSessionRuntimePin,
  lanePin: workToolsLanePin,
  contextTarget,
  view: work,
  scopeKey,
  paneShown = true,
  focusGrid = null,
}: {
  /** The page is in front. */
  active: boolean;
  activeSession: TerminalSessionSummary | null;
  laneId: string | null;
  /** The machine the session runs on. */
  runtimePin: OpenProjectBinding | null;
  /** The machine the tools publish to: the session's, else the lane's. */
  lanePin: OpenProjectBinding | null;
  contextTarget: WorkSidebarContextTarget | null;
  view: WorkToolsPaneView;
  /**
   * The project tab whose requests this pane answers. Null on a page that is
   * no project tab: a request there names the tab behind it, and still means
   * the chat in front.
   */
  scopeKey: string | null;
  /** False on the board, which draws no tools pane. The Focus grid says so itself (`focusGrid`). */
  paneShown?: boolean;
  /** The page shows the Focus grid: its chat in front, and how to open that chat in the normal view. */
  focusGrid?: { activeId: string | null; openChat: (sessionId: string) => void } | null;
}) {
  const projectBinding = useAppStore((state) => state.projectBinding);
  const projectRoot = useAppStore(selectActiveProjectRoot);
  const workContentPaneRef = useRef<HTMLDivElement | null>(null);
  const browserCheckoutRoot = useMemo(
    () => effectiveRuntimeBinding(activeWorkSessionRuntimePin, projectBinding)?.rootPath ?? projectRoot,
    [activeWorkSessionRuntimePin, projectBinding, projectRoot],
  );
  // `pinForSession` is null on the tab's own runtime. Preload's remote-open
  // subscription is a no-op for a non-remote pin, so a Studio-bound tab would
  // never hear `ade browser open` while Git is showing. Use the same fallback
  // the Browser panel uses for tunnels.
  const browserRemoteBinding = useMemo(() => {
    const effective = effectiveRuntimeBinding(activeWorkSessionRuntimePin, projectBinding);
    return effective?.kind === "remote" ? effective : null;
  }, [activeWorkSessionRuntimePin, projectBinding]);

  const workSidebarVisible = workContentActive && work.workSidebarOpen;
  // The tools pane at page size, its tab strip included. Page-owned so the
  // columns beside it can be hidden without remounting the pane. Closing the
  // pane always restores the columns.
  const [workToolsMaximized, setWorkToolsMaximized] = useState(false);
  useEffect(() => {
    if (!workSidebarVisible) setWorkToolsMaximized(false);
  }, [workSidebarVisible]);

  // Which tool the tools pane shows is per LANE, so it hangs off the lane this
  // page has resolved rather than off the project-wide work view state.
  const {
    tool: workSidebarTool,
    openTools: workSidebarOpenTools,
    setTool: setWorkSidebarTool,
    showTool: showWorkSidebarTool,
    addTool: addWorkSidebarTool,
    closedTools: closedWorkTools,
    closeTool: closeWorkSidebarTool,
    noteToolEnded: noteWorkToolEnded,
  } = useWorkSidebarTool(
    activeLaneId,
    workToolsLanePin,
    // The chat the pane's tools are attached to.
    contextTarget?.kind === "chat" ? contextTarget.sessionId : null,
  );

  // The pane's chat starts driving a simulator or emulator on another
  // machine: its tab joins the open strip, behind the one on screen.
  useRemoteDeviceTabs({
    session: contextTarget?.kind === "chat" ? activeWorkSession : null,
    // The person's open pane, also while another page is in front: a tab
    // added then is waiting for them when they come back.
    paneOpen: work.workSidebarOpen,
    openTools: workSidebarOpenTools,
    addTool: addWorkSidebarTool,
  });

  /**
   * The floating device asks to come back into the pane. The pane IS the Apple
   * tool, so "open in pane" is exactly "open the Apple tool" — there is no
   * column to restore and no width to remember.
   */
  const openAppleTool = useCallback(() => {
    setWorkSidebarTool("ios");
  }, [setWorkSidebarTool]);
  const openAndroidTool = useCallback(() => {
    setWorkSidebarTool("android");
  }, [setWorkSidebarTool]);

  const appleMiniPlayerSurface = useWorkShowRequests({
    active: workContentActive,
    activeWorkSession,
    runtimePin: activeWorkSessionRuntimePin,
    projectBinding,
    activeLaneId,
    workSidebarVisible,
    workSidebarTool,
    closedWorkTools,
    setWorkSidebarTool,
    showWorkSidebarTool,
  });

  // The Focus grid shows no tools pane. A web or file link clicked in it opens
  // its chat in the normal view, with the page or file beside it. The tool
  // waits until the pane follows that chat: tools are stored per lane.
  const inFocusGrid = focusGrid != null;
  const toolAfterGridRef = useRef<{ sessionId: string; tool: WorkSidebarTab } | null>(null);
  const showToolForClick = useLatestCallback((tool: WorkSidebarTab) => {
    if (!focusGrid?.activeId) {
      setWorkSidebarTool(tool);
      return;
    }
    toolAfterGridRef.current = { sessionId: focusGrid.activeId, tool };
    focusGrid.openChat(focusGrid.activeId);
  });
  useEffect(() => {
    const waiting = toolAfterGridRef.current;
    if (inFocusGrid || !waiting || !activeWorkSession) return;
    toolAfterGridRef.current = null;
    if (activeWorkSession.id === waiting.sessionId) setWorkSidebarTool(waiting.tool);
  }, [activeWorkSession, inFocusGrid, setWorkSidebarTool]);

  useEffect(() => {
    if (!workContentActive) return;
    const openBrowserSidebar = () => {
      setWorkSidebarTool("browser");
    };
    // The person's click. An agent's open request (below) leaves the grid as it is.
    const openClickedLink = () => showToolForClick("browser");
    window.addEventListener(ADE_OPEN_BUILT_IN_BROWSER_EVENT, openClickedLink);
    // Local IPC stream for this desktop's browser. The pin is accepted for
    // API symmetry; preload still fans out the local event bus. Match the
    // session checkout so a Studio pin is not filtered against the MacBook tab.
    const unsubscribeBrowserEvents = window.ade?.builtInBrowser?.onEvent?.((event) => {
      // A person's own open. An agent's is `useAgentBrowserOpens` below.
      if (
        event.type === "open-request"
        && !event.chatSessionId
        && !event.laneId
        && browserEventMatchesProject(event, browserCheckoutRoot)
      ) {
        openBrowserSidebar();
      }
    }, activeWorkSessionRuntimePin) ?? null;
    // `ade browser open` on a headless/remote machine has no WebContentsView;
    // the daemon forwards it here. Subscribe with the session's effective
    // remote machine — a null pin on a remote tab is still that tab's runtime.
    const unsubscribeRemoteRequests = window.ade?.builtInBrowser?.onRemoteRequest?.((request) => {
      if (!request.openPanel) return;
      // Addressed to the desktop the user is talking from; another one leaves it.
      if (!isAddressedToThisDesktop(request.targetClientId)) return;
      // The pane that navigates and acks is unmounted while Git (or another
      // tool) is showing, and the runtime event is not replayed. Hold the
      // request so the Browser panel can drain it on mount.
      holdRemoteBrowserOpen(browserRemoteBinding, request);
      if (!remoteBrowserOpenMatchesOwner(request, {
        sessionId: activeWorkSession?.id ?? null,
        laneId: activeLaneId,
      })) return;
      openBrowserSidebar();
    }, browserRemoteBinding) ?? null;
    return () => {
      window.removeEventListener(ADE_OPEN_BUILT_IN_BROWSER_EVENT, openClickedLink);
      unsubscribeBrowserEvents?.();
      unsubscribeRemoteRequests?.();
    };
  }, [
    workContentActive,
    activeLaneId,
    activeWorkSession?.id,
    activeWorkSessionRuntimePin,
    browserCheckoutRoot,
    browserRemoteBinding,
    setWorkSidebarTool,
    showToolForClick,
  ]);

  // An agent asks for this desktop's browser (`--panel`, a sign-in handoff). A
  // chat with no lane borrows the pane's lane, and must not answer for it.
  const browserScope = useMemo(
    () => (browserCheckoutRoot ? { projectRoot: browserCheckoutRoot } : {}),
    [browserCheckoutRoot],
  );
  useAgentBrowserOpens({
    enabled: workContentActive && paneShown && !inFocusGrid,
    sessionId: activeWorkSession?.id ?? null,
    laneId: activeWorkSession ? activeWorkSession.laneId || null : activeLaneId,
    scope: browserScope,
    onOpen: () => setWorkSidebarTool("browser"),
  });

  // A chat on another machine, shown here: this desktop runs its agent's
  // browser commands from now on, in the browser the user can see. Registered
  // once the chat is in front and kept after the user moves to another chat,
  // because the agent keeps working (`remoteBrowserCallHost`).
  useServeRemoteBrowserCalls({
    active: workContentActive,
    binding: browserRemoteBinding,
    chatSessionId: activeWorkSession?.id ?? null,
    laneId: activeWorkSession?.laneId || null,
    projectRoot: browserCheckoutRoot ?? null,
  });

  // "Open this tool" asked for from outside the Work page — the app shell's
  // browser open-request handler, the command palette. Only this page knows the
  // lane the pane is following, so those surfaces request and this drains,
  // including whatever was held while the page was still mounting.
  useEffect(() => {
    if (!workContentActive) return undefined;
    const matchesToolRequest = (req: { projectScopeKey?: string | null }) => {
      const target = req.projectScopeKey?.trim() || null;
      return !target || !scopeKey || target === scopeKey;
    };
    const pending = takePendingWorkToolRequest(matchesToolRequest);
    if (pending) setWorkSidebarTool(pending.tool);
    return subscribeWorkToolRequests((request) => {
      if (!matchesToolRequest(request)) return;
      clearPendingWorkToolRequest(request.nonce);
      // The app shell asks for the Browser too when a link is clicked.
      if (request.tool && request.tool === toolAfterGridRef.current?.tool) return;
      setWorkSidebarTool(request.tool);
    });
  }, [setWorkSidebarTool, scopeKey, workContentActive]);

  // A filename clicked in a chat opens in the tools-pane Files panel, which
  // means the panel has to exist first. The request itself is held in the
  // module channel until the workbench mounts and drains it, so this only has
  // to reveal the panel — it never has to know the path.
  useEffect(() => {
    if (!workContentActive) return undefined;
    return subscribeFilesOpenInTools((request) => {
      const target = request.projectScopeKey?.trim() || null;
      if (target && scopeKey && target !== scopeKey) return;
      showToolForClick("files");
    });
  }, [showToolForClick, scopeKey, workContentActive]);

  // Open the Git tools pane once Work is showing the matching lane and machine
  // for a pending `open_diff` request (including retained voice calls returning
  // to their own chat/machine), so `LaneGitActionsPane` mounts and drains it.
  useEffect(() => {
    if (!workContentActive) return undefined;
    const matchesActive = (req: { laneId: string | null; pin: OpenProjectBinding | null; projectScopeKey?: string | null }) => {
      if (req.laneId && req.laneId !== activeLaneId) return false;
      const targetScope = req.projectScopeKey?.trim() || null;
      if (!req.pin && targetScope && scopeKey && targetScope !== scopeKey) return false;
      const reqKey = projectStateKeyForBinding(
        effectiveRuntimeBinding(req.pin, projectBinding),
        projectRoot,
      );
      const activeKey = projectStateKeyForBinding(
        effectiveRuntimeBinding(workToolsLanePin, projectBinding),
        projectRoot,
      );
      return reqKey === activeKey;
    };
    if (hasPendingGitDiffOpenRequest(matchesActive)) {
      if (!activeLaneId) takePendingGitDiffOpenRequest(matchesActive);
      setWorkSidebarTool("git");
    }
    return subscribeGitDiffOpenInTools((req) => {
      if (!matchesActive(req)) return;
      if (!activeLaneId) clearPendingGitDiffOpenRequest(req.nonce);
      setWorkSidebarTool("git");
    });
  }, [
    activeLaneId,
    projectBinding,
    projectRoot,
    setWorkSidebarTool,
    scopeKey,
    workContentActive,
    workToolsLanePin,
  ]);

  // An issue link clicked anywhere while this page is the active one opens in
  // the tools pane's Issues tab, beside the chat. Registering only while active
  // matters: this page stays mounted behind Lanes and PRs, and a click there
  // must open the issue sheet instead of a tab nobody can see. The Focus grid
  // and the board show no tools pane either. As with files, this only reveals
  // the tool; the Issues panel drains the request itself.
  const toolsPaneInView = workContentActive && paneShown && !inFocusGrid;
  // Another lane's PR clicked in the chat or CLI session this pane serves opens
  // as a tab in its PR tool, beside it (`chatVisitingPrs`). Only while this page
  // is active, as with issues: a chat on another page keeps the old route.
  const toolsPaneHostId = activeWorkSession && activeWorkSession.laneId === activeLaneId ? activeWorkSession.id : null;
  useEffect(() => {
    if (!toolsPaneInView || !toolsPaneHostId) return undefined;
    return registerVisitingPrHost(toolsPaneHostId);
  }, [toolsPaneInView, toolsPaneHostId]);

  useEffect(() => {
    if (!toolsPaneInView) return undefined;
    const release = registerIssueInPlaceHost();
    const unsubscribe = subscribeIssueToolRequests(() => {
      setWorkSidebarTool("issues");
    });
    return () => {
      unsubscribe();
      release();
    };
  }, [toolsPaneInView, setWorkSidebarTool]);

  const toggleWorkSidebar = useLatestCallback(() => {
    work.setWorkSidebarOpen(!work.workSidebarOpen);
  });
  const terminalPaneOpen = work.workSidebarOpen && workSidebarTool === "terminal";
  const toggleTerminalPane = useLatestCallback(() => {
    if (work.workSidebarOpen && workSidebarTool === "terminal") {
      work.setWorkSidebarOpen(false);
    } else {
      setWorkSidebarTool("terminal");
    }
  });
  const openTerminalPane = useLatestCallback(() => {
    if (!work.workSidebarOpen || workSidebarTool !== "terminal") {
      setWorkSidebarTool("terminal");
    }
  });
  const closeWorkSidebar = useLatestCallback(() => {
    work.setWorkSidebarOpen(false);
  });

  /**
   * Teardown for a splitter drag that is currently in flight.
   *
   * The drag installs document listeners AND `pointer-events: none` on
   * `<body>`; if the mouseup that normally ends it never arrives — the page
   * unmounts mid-drag, the window loses focus to an OS drag or a screen
   * capture, the pointer is cancelled — the whole renderer is left unclickable
   * with no in-app way out. Held in a ref so every one of those paths can end
   * it, and idempotent so they can all fire.
   */
  const workSidebarDragEndRef = useRef<(() => void) | null>(null);
  useEffect(() => () => {
    workSidebarDragEndRef.current?.();
    workSidebarDragEndRef.current = null;
  }, []);
  const handleWorkSidebarResizeMouseDown = useLatestCallback((event: React.MouseEvent<HTMLDivElement>) => {
    event.preventDefault();
    const container = event.currentTarget.parentElement;
    if (!container) return;
    // A second mousedown while a drag is somehow still live: end the old one
    // first, so its isolation cannot outlive it.
    workSidebarDragEndRef.current?.();
    const totalWidth = container.getBoundingClientRect().width;
    if (totalWidth <= 0) return;
    const startX = event.clientX;
    const startWidthPct = work.workSidebarWidthPct;
    let pendingWidthPct = clampWorkSidebarWidthPct(startWidthPct, totalWidth);
    let animationFrame: number | null = null;
    const sidebarPane = container.querySelector<HTMLElement>(`[${WORK_SIDEBAR_PANE_ATTR}]`);
    const applyWidth = (widthPct: number) => {
      // Clamped against the REAL container width, not just the 26-55% range:
      // 26% of a narrow window is a pane too small for its own header.
      const nextWidthPct = clampWorkSidebarWidthPct(widthPct, totalWidth);
      pendingWidthPct = nextWidthPct;
      const contentPane = workContentPaneRef.current;
      if (contentPane) contentPane.style.flexGrow = `${100 - nextWidthPct}`;
      if (sidebarPane) sidebarPane.style.flexGrow = `${nextWidthPct}`;
    };
    const scheduleWidth = (widthPct: number) => {
      pendingWidthPct = clampWorkSidebarWidthPct(widthPct, totalWidth);
      if (animationFrame != null) return;
      animationFrame = window.requestAnimationFrame(() => {
        animationFrame = null;
        applyWidth(pendingWidthPct);
      });
    };
    const onMove = (moveEvent: MouseEvent) => {
      const deltaPct = ((startX - moveEvent.clientX) / totalWidth) * 100;
      scheduleWidth(startWidthPct + deltaPct);
    };
    const endDragIsolation = beginWorkSidebarSplitterDrag(event.currentTarget);
    let finished = false;
    /**
     * The one exit. `commit` persists where the drag ended; `cancel` puts the
     * pane back where it started, which is what Escape means everywhere else.
     */
    const finishDrag = (mode: "commit" | "cancel") => {
      if (finished) return;
      finished = true;
      if (animationFrame != null) {
        window.cancelAnimationFrame(animationFrame);
        animationFrame = null;
      }
      applyWidth(mode === "cancel" ? startWidthPct : pendingWidthPct);
      document.removeEventListener("mousemove", onMove);
      document.removeEventListener("mouseup", onUp);
      document.removeEventListener("pointercancel", onPointerCancel);
      document.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("blur", onBlur);
      endDragIsolation();
      if (workSidebarDragEndRef.current === cancelDrag) workSidebarDragEndRef.current = null;
      if (workSidebarTool === "browser") dispatchWorkSidebarBrowserResizeEvent("end");
      // Commit only. The drag never wrote intermediate values to the store —
      // `applyWidth` only touches inline `flexGrow` — so on cancel the store
      // already holds the width the user is going back to. Writing it again
      // would re-run persistence and cross-window sync for a gesture that was
      // explicitly abandoned, and would stamp the mousedown snapshot over any
      // width that changed from another source mid-drag.
      if (mode === "commit") work.setWorkSidebarWidthPct(pendingWidthPct);
    };
    const onUp = () => finishDrag("commit");
    // Losing the pointer or the window is not a width the user chose, so those
    // paths keep whatever the pane already shows rather than reverting it.
    const onPointerCancel = () => finishDrag("commit");
    const onBlur = () => finishDrag("commit");
    const cancelDrag = () => finishDrag("cancel");
    const onKeyDown = (keyEvent: KeyboardEvent) => {
      if (keyEvent.key !== "Escape") return;
      keyEvent.preventDefault();
      keyEvent.stopPropagation();
      cancelDrag();
    };
    workSidebarDragEndRef.current = cancelDrag;
    if (workSidebarTool === "browser") dispatchWorkSidebarBrowserResizeEvent("start");
    applyWidth(startWidthPct);
    document.addEventListener("mousemove", onMove);
    document.addEventListener("mouseup", onUp);
    document.addEventListener("pointercancel", onPointerCancel);
    document.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("blur", onBlur);
  });

  /**
   * The same drag, from the keyboard.
   *
   * A `role="separator"` with a value is a real ARIA widget: it has to be
   * focusable and it has to move. Without this the pane's width was reachable
   * only by mouse, which is the one input a resize handle must not require.
   */
  const handleWorkSidebarResizeKeyDown = useLatestCallback((event: React.KeyboardEvent<HTMLDivElement>) => {
    const containerWidth = event.currentTarget.parentElement?.getBoundingClientRect().width ?? null;
    const next = nextWorkSidebarWidthPctForKey(event.key, work.workSidebarWidthPct, containerWidth);
    if (next == null) return;
    event.preventDefault();
    if (next === work.workSidebarWidthPct) return;
    work.setWorkSidebarWidthPct(next);
  });

  // One object while nothing in it changed: the page keeps its element, and the chat in it does not draw again.
  const widthPct = work.workSidebarWidthPct;
  return useMemo(() => ({
    active: workContentActive,
    activeSession: activeWorkSession,
    laneId: activeLaneId,
    runtimePin: activeWorkSessionRuntimePin,
    contextTarget,
    widthPct,
    workSidebarTool,
    workSidebarOpenTools,
    setWorkSidebarTool,
    closeWorkSidebarTool,
    closedWorkTools,
    noteWorkToolEnded,
    workSidebarVisible,
    workToolsMaximized,
    setWorkToolsMaximized,
    openAppleTool,
    openAndroidTool,
    appleMiniPlayerSurface,
    toggleWorkSidebar,
    closeWorkSidebar,
    terminalPaneOpen,
    toggleTerminalPane,
    openTerminalPane,
    workContentPaneRef,
    handleWorkSidebarResizeMouseDown,
    handleWorkSidebarResizeKeyDown,
  }), [
    workContentActive,
    activeWorkSession,
    activeLaneId,
    activeWorkSessionRuntimePin,
    contextTarget,
    widthPct,
    workSidebarTool,
    workSidebarOpenTools,
    setWorkSidebarTool,
    closeWorkSidebarTool,
    closedWorkTools,
    noteWorkToolEnded,
    workSidebarVisible,
    workToolsMaximized,
    openAppleTool,
    openAndroidTool,
    appleMiniPlayerSurface,
    toggleWorkSidebar,
    closeWorkSidebar,
    terminalPaneOpen,
    toggleTerminalPane,
    openTerminalPane,
    handleWorkSidebarResizeMouseDown,
    handleWorkSidebarResizeKeyDown,
  ]);
}

/**
 * The chat, and beside it its tools: the corner card and the floating devices
 * over the chat, the splitter, and the pane.
 *
 * One feed provider per page. The tools pane and the corner card both read the
 * browser, App Control and simulator feeds. With the hook in each of them there
 * were two of everything: six `getStatus` round-trips, six subscriptions, and
 * two `offline` values that disagreed. Both read `useNativeToolFeeds()`.
 */
export function WorkToolsFrame({
  tools,
  lanes,
  contextDisabledReason,
  showOwner = false,
  overlay,
  children,
}: {
  tools: ReturnType<typeof useWorkToolsPane>;
  lanes: LaneSummary[];
  contextDisabledReason: string | null;
  showOwner?: boolean;
  /** Over the chat and the pane (a lane being deleted). */
  overlay?: ReactNode;
  children: ReactNode;
}) {
  const {
    active,
    activeSession,
    laneId,
    runtimePin,
    contextTarget,
    widthPct,
    workSidebarTool,
    workSidebarOpenTools,
    setWorkSidebarTool,
    closeWorkSidebarTool,
    closedWorkTools,
    noteWorkToolEnded,
    workSidebarVisible,
    workToolsMaximized,
    setWorkToolsMaximized,
    openAppleTool,
    openAndroidTool,
    appleMiniPlayerSurface,
    closeWorkSidebar,
    workContentPaneRef,
    handleWorkSidebarResizeMouseDown,
    handleWorkSidebarResizeKeyDown,
  } = tools;
  return (
    <NativeToolFeedsProvider active={active} runtimePin={runtimePin} laneId={laneId}>
      <div
        className="relative flex h-full min-h-0 min-w-0 overflow-hidden"
        data-work-tools-maximized={workToolsMaximized ? "true" : undefined}
      >
        <div
          ref={workContentPaneRef}
          className={cn(
            "relative min-h-0 min-w-0 flex-1 basis-0 overflow-hidden",
            // Hidden, not unmounted: the chat and its terminals stay alive
            // under a maximised tools pane and come straight back.
            workToolsMaximized && "hidden",
          )}
          style={{ flexGrow: 100 - widthPct }}
        >
          {children}
          {/*
            One card per Work page, floating over the chat column. It shows the
            screen tool you are NOT looking at, so its notion of "active" is the
            tools pane's tool — and a closed pane means no tool is active, so
            anything may show.
          */}
          <WorkLiveCornerCard
            active={active}
            laneId={laneId}
            activeTool={workSidebarVisible ? workSidebarTool : null}
            closedTools={closedWorkTools}
            onToolEnded={noteWorkToolEnded}
            // The chat you are reading. The card only shows sessions owned by
            // it; a CLI session is not a chat, so its tools are held back too.
            chatSessionId={activeSession && isChatToolType(activeSession.toolType)
              ? activeSession.id
              : null}
            sessionLaneId={activeSession?.laneId || null}
            runtimePin={runtimePin}
            onPick={setWorkSidebarTool}
          />
          {/*
            §7's floating device. It lives over the chat column rather than
            in a pane of its own, because "float over chat" is the whole
            point of it — and it is opened by the rail, never by ADE.
          */}
          <AppleDeviceMiniPlayer onOpenInPane={openAppleTool} surface={appleMiniPlayerSurface} />
          {/* The Android slot: one emulator floats beside the Apple device. */}
          <AndroidDeviceMiniPlayer onOpenInPane={openAndroidTool} surface={appleMiniPlayerSurface} />
        </div>
        {/* Resize handle stays a row-level sibling so its width math is correct. */}
        {workSidebarVisible && !workToolsMaximized ? (
          <div
            role="separator"
            aria-orientation="vertical"
            aria-label="Resize tools pane"
            aria-valuenow={Math.round(widthPct)}
            aria-valuemin={MIN_WORK_SIDEBAR_WIDTH_PCT}
            aria-valuemax={MAX_WORK_SIDEBAR_WIDTH_PCT}
            aria-valuetext={`Tools pane ${Math.round(widthPct)}% of the window`}
            tabIndex={0}
            onMouseDown={handleWorkSidebarResizeMouseDown}
            onKeyDown={handleWorkSidebarResizeKeyDown}
            // The app's one splitter: an 8px invisible hit area with a 1px
            // hairline that appears on hover, focus and drag. Same class the
            // browser and Work panes use, so the tools pane is not the one
            // divider drawn as a permanent grey band.
            className="ade-pane-gutter ade-tool-gutter vertical shrink-0"
          />
        ) : null}
        <AnimatePresence initial={false}>
          {workSidebarVisible ? (
            // The panel slides via animated flex-grow so the content pane grows/
            // shrinks smoothly with it — no instant reflow / black flash on close.
            <motion.div
              key="work-tools-sidebar"
              data-work-sidebar-pane=""
              className="min-h-0 min-w-0 basis-0 overflow-hidden"
              // 55% is the taste ceiling; the `max()` keeps the pane's own
              // 280px floor reachable in a window too narrow for both, which is
              // the case where the ceiling would otherwise clip its close button.
              style={{ maxWidth: workToolsMaximized ? "100%" : "max(55%, 280px)" }}
              initial={{ flexGrow: 0 }}
              animate={{ flexGrow: workToolsMaximized ? 100 : widthPct }}
              exit={{ flexGrow: 0 }}
              transition={paneTransition}
            >
              <WorkSidebar
                active={active}
                laneId={laneId}
                lanes={lanes}
                activeSession={activeSession}
                tool={workSidebarTool}
                openTools={workSidebarOpenTools}
                onToolChange={setWorkSidebarTool}
                onToolClose={closeWorkSidebarTool}
                onClose={closeWorkSidebar}
                contextTarget={contextTarget}
                contextDisabledReason={contextDisabledReason}
                runtimePin={runtimePin}
                maximized={workToolsMaximized}
                onMaximizedChange={setWorkToolsMaximized}
                showOwner={showOwner}
              />
            </motion.div>
          ) : null}
        </AnimatePresence>
        {overlay}
      </div>
    </NativeToolFeedsProvider>
  );
}
