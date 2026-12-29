import { memo, useEffect, useMemo, useState, type ReactNode } from "react";
import { useNavigate } from "react-router-dom";
import { CaretRight, CircleNotch } from "@phosphor-icons/react";
import type { CloudUpstreamHome, CloudUpstreamTask } from "../../../../../account-directory/src/cloud/contract";
import { BRAND } from "../../../shared/brand";
import { sessionLaneDisplayName } from "../../../shared/laneDisplayName";
import type { AgentChatSession, LaneSummary, TerminalSessionSummary } from "../../../shared/types";
import { UPSTREAM_ROUTE, UPSTREAM_TASKS_ROUTE, upstreamChatRoute, upstreamIssueKey, upstreamIssueRoute, type UpstreamChatRef } from "../../../shared/upstreamRoutes";
import { openExternalUrl } from "../../lib/openExternal";
import { useDocumentVisible } from "../../lib/useDocumentVisible";
import { isChatToolType, isGenericSessionTitle, primarySessionLabel, providerFromChatToolType } from "../../lib/sessions";
import { useLatestCallback } from "../../lib/stableIdentity";
import { acknowledgeActivityItem } from "../../state/activityStore";
import { UPSTREAM_SCENE } from "../../scene/sceneLibrary";
import { AppStoreProvider, selectActiveProjectStateKey, useAppStore } from "../../state/appStore";
import { hydrateChatLaunchFromHost, useChatLaunchBinding, useChatLaunchSnapshot } from "../../state/chatLaunchStore";
import { useStableBinding } from "../../state/laneMachineRouting";
import { useCrossMachineLaneSync, useRetainedCrossMachineSlices } from "../../state/crossMachineLanes";
import { UpstreamLanesListed } from "../../state/upstreamLanes";
import { BotAvatar } from "../bots/avatar/BotAvatar";
import { AgentChatPane } from "../chat/AgentChatPane";
import { RemoteMachineUpdateGate } from "../remoteTargets/RemoteMachineUpdateGate";
import { clearSessionWokeMarker } from "../terminals/sessionLifecycleActions";
import type { WorkSidebarContextTarget } from "../terminals/workToolContextInsertion";
import { sameBindingKey } from "../../lib/pathUtils";
import { useWorkMachineRouter } from "../terminals/useWorkMachineRouter";
import { WorkToolsFrame, useWorkToolsPane, type WorkToolsPaneView } from "../terminals/WorkToolsPane";
import { clampWorkSidebarWidthPct } from "../terminals/workSidebarSplitter";
import { UpstreamChatLinks } from "./upstreamChatLinks";
import { ConnectGithubButton, useUpstreamGithub } from "./upstreamGithub";
import { UPSTREAM_OTTER, UpstreamBack } from "./upstreamParts";
import { upstreamBinding, useUpstreamStore } from "./upstreamStore";
import { UpstreamTaskCard } from "./UpstreamTaskCard";
import { isUpstreamTaskOpen, upstreamTaskRoute, upstreamTaskWaitsForMerge, useReadWhenTasksMove, useUpstreamTasks, type UpstreamTaskView } from "./upstreamTaskState";

/** A chat nothing lists by then is not on its way: its computer is gone, or can't be read. */
const CHAT_WAIT_MS = 20_000;
/** When the page asks again for a task that its list does not have yet. */
const UNLISTED_READS_MS = [2_000, 6_000, 15_000, 30_000];
const NO_LANES: LaneSummary[] = [];
const NO_SESSIONS: TerminalSessionSummary[] = [];
const NO_TASKS: CloudUpstreamTask[] = [];

/**
 * A chat of a task: the person's tasks, and beside them DAEX's own chat with
 * its tools, as Work shows it. The repository is somebody else's, so it gets
 * no project tab: this page is the chat's place.
 */
export function UpstreamChat({ target, home, onTasksMoved }: { target: UpstreamChatRef; home: CloudUpstreamHome | null; onTasksMoved: () => void }) {
  const store = useUpstreamStore(target.repo);
  return (
    <AppStoreProvider store={store}>
      <UpstreamLanesListed.Provider value={true}>
        <TaskChat key={target.repo.toLowerCase()} target={target} home={home} onTasksMoved={onTasksMoved} />
      </UpstreamLanesListed.Provider>
    </AppStoreProvider>
  );
}

function TaskChat({ target, home, onTasksMoved }: { target: UpstreamChatRef; home: CloudUpstreamHome | null; onTasksMoved: () => void }) {
  const { laneId, sessionId } = target;
  const navigate = useNavigate();
  // This page's repository is the one whose computers DAEX reads while it is in front.
  useCrossMachineLaneSync(true, true);
  const slices = useRetainedCrossMachineSlices();
  const router = useWorkMachineRouter(slices);
  const launchBinding = useChatLaunchBinding(laneId);
  const pin = useStableBinding(useMemo(
    () => router.pinForSession({ sessionId, laneId }) ?? launchBinding,
    [laneId, launchBinding, router, sessionId],
  ));
  const pinKey = pin?.key ?? null;
  // The lists are read again now and then: the chat keeps its machine meanwhile.
  const rememberPin = useLatestCallback(() => {
    if (pin) router.rememberSessionPin({ sessionId, laneId }, pin);
  });
  useEffect(rememberPin, [laneId, pinKey, rememberPin, router, sessionId]);

  // The page reads its tasks before the server has the new launch: until the task is listed, it reads again.
  const launchPhase = useChatLaunchSnapshot(laneId)?.phase ?? null;
  const unlisted = home != null && !home.tasks.some((task) => task.laneId === laneId);
  useEffect(() => {
    if (!unlisted || launchPhase === "failed" || launchPhase === "cancelled") return undefined;
    const timers = UNLISTED_READS_MS.map((delay) => window.setTimeout(onTasksMoved, delay));
    return () => timers.forEach((timer) => window.clearTimeout(timer));
  }, [launchPhase, onTasksMoved, unlisted]);

  const slice = useMemo(
    () => slices.find((entry) => sameBindingKey(entry.binding?.key, pinKey))
      ?? slices.find((entry) => entry.sessions.some((session) => session.id === sessionId))
      ?? null,
    [pinKey, sessionId, slices],
  );
  const session = slice?.sessions.find((entry) => entry.id === sessionId) ?? null;
  const lanes = slice?.lanes ?? NO_LANES;
  const chats = useMemo(
    () => slice?.sessions.filter((entry) => entry.laneId === laneId && isChatToolType(entry.toolType)) ?? NO_SESSIONS,
    [laneId, slice],
  );
  const titles = useMemo(() => {
    const map = new Map<string, string>();
    for (const chat of chats) {
      const label = primarySessionLabel(chat);
      if (label && !isGenericSessionTitle(chat, label)) map.set(chat.id, label);
    }
    return map;
  }, [chats]);

  // Opening the chat is what reading it means, as a click on its row in Work.
  const wokeAt = session?.wokeAt ?? null;
  const clearWoke = useLatestCallback(() => {
    if (wokeAt) clearSessionWokeMarker(sessionId, pin);
  });
  useEffect(clearWoke, [clearWoke, pinKey, sessionId, wokeAt]);

  const view = useToolsView();
  const contextTarget = useMemo<WorkSidebarContextTarget>(() => ({ kind: "chat", sessionId }), [sessionId]);
  const tools = useWorkToolsPane({ active: true, activeSession: session, laneId, runtimePin: pin, lanePin: pin, contextTarget, view, scopeKey: null });
  const openChat = useLatestCallback((created: AgentChatSession) => navigate(upstreamChatRoute(target, created.id)));

  return (
    <div className="up-chat">
      <TaskList home={home} laneId={laneId} onTasksMoved={onTasksMoved} />
      {/* As in Work: the chat header and the tools header form one line. */}
      <div className="ade-work-surface up-chat-main">
        {pin ? (
          <UpstreamChatLinks chat={target} pin={pin}>
          <WorkToolsFrame tools={tools} lanes={lanes} contextDisabledReason={null}>
            <RemoteMachineUpdateGate binding={pin}>
              <AgentChatPane
                key={sessionId}
                laneId={session?.laneId ?? laneId}
                laneLabel={session ? sessionLaneDisplayName(session) : null}
                lockSessionId={sessionId}
                lockSessionProvider={session ? providerFromChatToolType(session.toolType) : null}
                lockSessionReasoningEffort={session?.reasoningEffort}
                sessionTitleById={titles}
                hideSessionTabs
                hideLaneToolDrawers
                runtimePin={pin}
                onSessionCreated={openChat}
                isTileActive
                isTileVisible
                shouldAutofocusComposer
                onToggleToolsPane={tools.toggleWorkSidebar}
                toolsPaneOpen={tools.workSidebarVisible}
                onToggleTerminalPane={tools.toggleTerminalPane}
                onOpenTerminalPane={tools.openTerminalPane}
                terminalPaneOpen={tools.terminalPaneOpen}
              />
            </RemoteMachineUpdateGate>
          </WorkToolsFrame>
          </UpstreamChatLinks>
        ) : <ChatOnItsWay key={sessionId} target={target} task={home?.tasks.find((task) => task.laneId === laneId) ?? null} />}
      </div>
    </div>
  );
}

/** The tools pane's openness and width, kept with the repository as a project keeps its own. */
function useToolsView(): WorkToolsPaneView {
  const projectKey = useAppStore(selectActiveProjectStateKey);
  const setWorkViewState = useAppStore((state) => state.setWorkViewState);
  const workSidebarOpen = useAppStore((state) => (projectKey ? state.workViewByProject[projectKey]?.workSidebarOpen : null) ?? false);
  const workSidebarWidthPct = useAppStore((state) => (projectKey ? state.workViewByProject[projectKey]?.workSidebarWidthPct : null) ?? 36);
  return useMemo(() => ({
    workSidebarOpen,
    workSidebarWidthPct,
    setWorkSidebarOpen: (open) => setWorkViewState(projectKey, { workSidebarOpen: open }),
    setWorkSidebarWidthPct: (width) => setWorkViewState(projectKey, { workSidebarWidthPct: clampWorkSidebarWidthPct(width) }),
  }), [projectKey, setWorkViewState, workSidebarOpen, workSidebarWidthPct]);
}

/** Every task of the person, as Work lists chats. */
const TaskList = memo(function TaskList({ home, laneId, onTasksMoved }: {
  home: CloudUpstreamHome | null;
  laneId: string;
  onTasksMoved: () => void;
}) {
  const navigate = useNavigate();
  const tasks = useUpstreamTasks(home?.tasks ?? NO_TASKS);
  useReadWhenTasksMove(tasks, onTasksMoved);
  const projects = useMemo(() => new Map((home?.projects ?? []).map((project) => [project.repo, project])), [home]);
  const waiting = tasks.filter((view) => upstreamTaskWaitsForMerge(view.state));
  const open = tasks.filter((view) => isUpstreamTaskOpen(view.state) && !upstreamTaskWaitsForMerge(view.state));
  const finished = tasks.filter((view) => !isUpstreamTaskOpen(view.state));
  const shown = tasks.find((view) => view.task.laneId === laneId) ?? null;
  const chatItemId = shown?.chat?.id ?? null;
  // The connection can end before the agent opens the pull request.
  const github = useUpstreamGithub(shown != null && !shown.task.pull && isUpstreamTaskOpen(shown.state));
  useEffect(() => {
    if (chatItemId) void acknowledgeActivityItem(chatItemId, "seen").catch(() => undefined);
  }, [chatItemId]);
  const issues = useMemo(() => new Set((home?.issues ?? []).map(upstreamIssueKey)), [home]);
  const card = (view: UpstreamTaskView) => (
    <UpstreamTaskCard
      key={view.task.laneId}
      view={view}
      project={projects.get(view.task.repo) ?? null}
      issueOpen={issues.has(upstreamIssueKey(view.task))}
      current={view.task.laneId === laneId}
      // From one chat to the next, Back still leaves the chats.
      onOpen={() => navigate(upstreamTaskRoute(view), { replace: true })}
    />
  );
  return (
    <nav className="up-chat-list" aria-label="Your tasks">
      <div className="up-chat-head">
        <UpstreamBack to={UPSTREAM_ROUTE} />
        {github.needed ? <ConnectGithubButton size="sm" /> : null}
      </div>
      <div className="up-chat-tasks" role="list">
        {open.map(card)}
        <Shelf name="Waiting for merge" tasks={waiting} laneId={laneId}>{card}</Shelf>
        <Shelf name="Finished" tasks={finished} laneId={laneId}>{card}</Shelf>
      </div>
      <div className="up-chat-valley">
        <img src={UPSTREAM_SCENE.copies?.[0]?.src ?? UPSTREAM_SCENE.src} alt="" draggable={false} decoding="async" />
        <BotAvatar look={UPSTREAM_OTTER} size={76} hoverPlays playbackGroup="upstream-otter" />
        <button type="button" className="up-reply" onClick={() => navigate(UPSTREAM_TASKS_ROUTE)}>Start another task</button>
      </div>
    </nav>
  );
});

/** The shelves the person opened, for as long as the window lives. */
const openShelves = new Set<string>();

/** Tasks that ask nothing of the person, folded as Work folds its settled chats. The one whose chat is in front stays out. */
function Shelf({ name, tasks, laneId, children }: { name: string; tasks: UpstreamTaskView[]; laneId: string; children: (view: UpstreamTaskView) => ReactNode }) {
  const [open, setOpen] = useState(() => openShelves.has(name));
  if (!tasks.length) return null;
  const toggle = () => {
    if (open) openShelves.delete(name);
    else openShelves.add(name);
    setOpen(!open);
  };
  return (
    <>
      <button type="button" className="up-chat-shelf" aria-expanded={open} onClick={toggle}>
        <CaretRight size={10} weight="bold" className="up-chat-shelf-caret" aria-hidden />
        <span className="up-chat-shelf-name">{name}</span>
        <span className="up-chat-shelf-rule" aria-hidden />
        <span className="up-chat-shelf-count kit-num">{tasks.length}</span>
      </button>
      {(open ? tasks : tasks.filter((view) => view.task.laneId === laneId)).map(children)}
    </>
  );
}

/** No list names the chat yet. After a while, or at once when the chat was deleted, it says so, with the ways that still work. */
function ChatOnItsWay({ target, task }: { target: UpstreamChatRef; task: CloudUpstreamTask | null }) {
  const navigate = useNavigate();
  const [late, setLate] = useState(false);
  // A hidden page reads no computers, so its time does not count.
  const visible = useDocumentVisible();
  useEffect(() => {
    if (!visible) return undefined;
    setLate(false);
    const timer = window.setTimeout(() => setLate(true), CHAT_WAIT_MS);
    return () => window.clearTimeout(timer);
  }, [visible]);
  // After a restart no list has a launch that failed or still runs: whoever made it is asked, so its card and Retry come back.
  const { laneId, repo } = target;
  useEffect(() => {
    if (visible) hydrateChatLaunchFromHost(laneId, upstreamBinding(repo));
  }, [laneId, late, repo, visible]);
  const pull = task?.gone ? task.pull : null;
  if (pull) {
    return (
      <div className="up-chat-wait" role="alert">
        <p><b>This chat was deleted</b>Its pull request is still on GitHub.</p>
        <button type="button" className="kit-btn" onClick={() => openExternalUrl(pull.url)}>See the pull request</button>
      </div>
    );
  }
  if (!late) return <div className="up-chat-wait" role="status"><CircleNotch size={14} className="animate-spin" /> Opening the chat…</div>;
  return (
    <div className="up-chat-wait" role="alert">
      <p><b>Can't find this chat</b>{BRAND.NAME} has no computer and no saved copy for it. It opens here when one answers.</p>
      <button type="button" className="kit-btn" onClick={() => navigate(upstreamIssueRoute(target))}>See the issue</button>
    </div>
  );
}
