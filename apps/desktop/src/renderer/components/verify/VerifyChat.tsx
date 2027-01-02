import { useEffect, useLayoutEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { CircleNotch } from "@phosphor-icons/react";
import { useShallow } from "zustand/react/shallow";
import { BRAND } from "../../../shared/brand";
import type { AgentChatSessionSummary, LaneSummary, OpenProjectBinding } from "../../../shared/types";
import { verifyRunRoute, type VerifyChatRef } from "../../../shared/verify/verifyRoutes";
import type { VerifyHome, VerifyRun } from "../../../shared/verify/verifyTypes";
import {
  AppStoreProvider, createProjectAppStore, hydrateProjectAppStore, projectStateKeyForBinding, projectSurfacePreferences, registerProjectSurfaceStore, releaseProjectAppStore,
  useRootAppStore, type AppStoreApi,
} from "../../state/appStore";
import { useStableBinding } from "../../state/laneMachineRouting";
import { reportVerifyFailure } from "../../state/verifyHomeStore";
import { VerifyLanesListed } from "../../state/upstreamLanes";
import { AgentChatPane } from "../chat/AgentChatPane";
import { RemoteMachineUpdateGate } from "../remoteTargets/RemoteMachineUpdateGate";
import type { WorkSidebarContextTarget } from "../terminals/workToolContextInsertion";
import { WorkToolsFrame, useWorkToolsPane, type WorkToolsPaneView } from "../terminals/WorkToolsPane";
import { clampWorkSidebarWidthPct } from "../terminals/workSidebarSplitter";
import { ChatRows, useVerifyRunDetail } from "./VerifyRunDetail";
import { VerifyBack, VerifyMessage, VerifyPill } from "./verifyParts";
import type { VerifyPlaces } from "./verifyPlaces";
import { bugCounts, chatName, verdictOf } from "./verifyWords";

/**
 * A chat of a review: its agents at the side, and DAEX's own chat with its
 * tools, as Work shows it. No list of the person's work has these chats, so
 * this page reads the one it shows from the computer that ran the review.
 */
export function VerifyChat({ target, home, places }: { target: VerifyChatRef; home: VerifyHome | null; places: VerifyPlaces }) {
  const { detail, error, retry } = useVerifyRunDetail(target.runId);
  const run = detail?.run ?? home?.recentRuns.find((entry) => entry.id === target.runId) ?? null;
  const place = run ? places.of(run.repo).find((entry) => entry.machineKey === run.machineKey) ?? null : null;
  const pin = useStableBinding(place?.pin ?? null);
  const back = <VerifyBack to={verifyRunRoute(target.runId)} label="The review" />;
  if (!run) {
    return error
      ? <VerifyMessage title="Couldn't load the review" action={<button type="button" className="kit-btn kit-btn-primary" onClick={retry}>Try again</button>}>{error.message}</VerifyMessage>
      : <div className="vf-loading" role="status">Loading the chat…</div>;
  }
  const policy = home?.repos.find((entry) => entry.repo.toLowerCase() === run.repo.toLowerCase())?.config.proofPolicy ?? detail?.proofPolicy ?? "proven_and_verified";
  const verdict = verdictOf(run, detail ? bugCounts(detail.findings) : run.bugs ?? null, policy);
  return (
    <div className="vf-chat">
      <nav className="vf-chat-list" aria-label="Agents of this review">
        {back}
        <div className="vf-chat-run"><b>{run.prTitle}</b><span>{run.repo} #{run.prNumber}</span><VerifyPill tone={verdict.tone}>{verdict.label}</VerifyPill></div>
        <ChatRows run={run} current={target.sessionId} />
      </nav>
      <div className="ade-work-surface vf-chat-main">
        {pin
          ? <ChatOfRun key={`${pin.key}:${target.sessionId}`} run={run} sessionId={target.sessionId} pin={pin} />
          : !places.known ? <div className="vf-loading" role="status">Finding its computer…</div> : (
            <VerifyMessage title={`${places.nameOf(run.machineKey)} isn't online`} action={back}>The chat is on that computer. It opens here when the computer is back.</VerifyMessage>
          )}
      </div>
    </div>
  );
}

const NO_LANES: LaneSummary[] = [];

/** The store the chat's surfaces read: the project of the review's computer, without a tab for it. What is done here changes nothing in a tab of the same project. */
function useChatStore(pin: OpenProjectBinding): AppStoreApi {
  const pinKey = pin.key;
  // eslint-disable-next-line react-hooks/exhaustive-deps -- the computer, not the object that names it.
  const store = useMemo(() => createProjectAppStore({ rootPath: pin.rootPath, displayName: pin.displayName, baseRef: "main" }, pin, { register: false }), [pinKey]);
  useLayoutEffect(() => {
    const key = projectStateKeyForBinding(pin);
    if (key) registerProjectSurfaceStore(key, store);
    return () => releaseProjectAppStore(store, pin);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the computer, not the object that names it.
  }, [pinKey, store]);
  // A theme or a text size picked while the chat is open.
  const preferences = useRootAppStore(useShallow(projectSurfacePreferences));
  useEffect(() => hydrateProjectAppStore(store, preferences), [preferences, store]);
  return store;
}

function ChatOfRun({ run, sessionId, pin }: { run: VerifyRun; sessionId: string; pin: OpenProjectBinding }) {
  const store = useChatStore(pin);
  const [read, setRead] = useState<{ state: "loading" | "ready" | "gone" | "failed"; summary: AgentChatSessionSummary | null }>({ state: "loading", summary: null });
  const [attempt, setAttempt] = useState(0);
  const pinKey = pin.key;
  const ofThisRun = run.chats.some((entry) => entry.sessionId === sessionId);
  useEffect(() => {
    let open = true;
    setRead({ state: "loading", summary: null });
    window.ade.agentChat.getSummary({ sessionId }, pin).then(
      // The link names a chat of this review, so nothing else of that computer opens here.
      (summary) => { if (open) setRead(summary && (ofThisRun || summary.verifyRunId === run.id) ? { state: "ready", summary } : { state: "gone", summary: null }); },
      (error: unknown) => {
        if (!open) return;
        reportVerifyFailure(error, "chat");
        setRead({ state: "failed", summary: null });
      },
    );
    return () => { open = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the computer, not the object that names it.
  }, [attempt, pinKey, ofThisRun, run.id, sessionId]);
  const navigate = useNavigate();
  if (read.state === "loading") return <div className="vf-loading" role="status"><CircleNotch size={14} className="animate-spin" aria-hidden /> Opening the chat…</div>;
  if (read.state !== "ready" || !read.summary) {
    return (
      <VerifyMessage
        title={read.state === "gone" ? "This chat was cleaned up" : "Couldn't open the chat"}
        action={read.state === "gone"
          ? <button type="button" className="kit-btn" onClick={() => navigate(verifyRunRoute(run.id))}>See the review</button>
          : <button type="button" className="kit-btn kit-btn-primary" onClick={() => setAttempt((count) => count + 1)}>Try again</button>}
      >
        {read.state === "gone" ? `${BRAND.NAME} keeps the chats of the newest reviews. What this one found is still here.` : "Its computer didn't answer."}
      </VerifyMessage>
    );
  }
  return (
    <AppStoreProvider store={store}>
      <VerifyLanesListed.Provider value={true}>
        <Pane run={run} summary={read.summary} pin={pin} />
      </VerifyLanesListed.Provider>
    </AppStoreProvider>
  );
}

function Pane({ run, summary, pin }: { run: VerifyRun; summary: AgentChatSessionSummary; pin: OpenProjectBinding }) {
  const { sessionId } = summary;
  const laneId = summary.laneId ?? run.laneId;
  const view = useToolsView();
  const contextTarget = useMemo<WorkSidebarContextTarget>(() => ({ kind: "chat", sessionId }), [sessionId]);
  const tools = useWorkToolsPane({ active: true, activeSession: null, laneId, runtimePin: pin, lanePin: pin, contextTarget, view, scopeKey: null });
  const chat = run.chats.find((entry) => entry.sessionId === sessionId);
  const { role, about } = chat ? chatName(chat) : { role: null, about: null };
  const title = role && about ? `${role}: ${about}` : role;
  const presentation = useMemo(() => ({ mode: "standard" as const, title }), [title]);
  return (
    <WorkToolsFrame tools={tools} lanes={NO_LANES} contextDisabledReason={null}>
      <RemoteMachineUpdateGate binding={pin}>
        <AgentChatPane
          laneId={laneId}
          laneLabel={null}
          lockSessionId={sessionId}
          lockSessionProvider={summary.provider}
          lockSessionReasoningEffort={summary.reasoningEffort}
          initialSessionSummary={summary}
          presentation={presentation}
          hideSessionTabs
          inspectOnly
          hideLaneToolDrawers
          runtimePin={pin}
          isTileActive
          isTileVisible
          onToggleToolsPane={tools.toggleWorkSidebar}
          toolsPaneOpen={tools.workSidebarVisible}
          onToggleTerminalPane={tools.toggleTerminalPane}
          onOpenTerminalPane={tools.openTerminalPane}
          terminalPaneOpen={tools.terminalPaneOpen}
        />
      </RemoteMachineUpdateGate>
    </WorkToolsFrame>
  );
}

/** The tools pane's openness and width, for as long as this chat is open. */
function useToolsView(): WorkToolsPaneView {
  const [open, setWorkSidebarOpen] = useState(false);
  const [width, setWidth] = useState(36);
  return useMemo(() => ({
    workSidebarOpen: open, workSidebarWidthPct: width, setWorkSidebarOpen, setWorkSidebarWidthPct: (next: number) => setWidth(clampWorkSidebarWidthPct(next)),
  }), [open, width]);
}
