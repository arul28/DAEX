import { reportCliPromptFailure } from "./cliPromptFailure";
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { AdeCardPayload } from "../../../shared/adeCard";
import { CLOUD_TIER_REQUEST_CARD_VARIANT } from "../../../shared/cloudTierRequest";
import { SPONSORED_PICK_CARD_VARIANT } from "../../../shared/sponsoredPick";
import { TOOL_HANDOFF_CARD_VARIANT } from "../../../shared/types/toolHolds";
import { claudeCloudSignInTarget, CloudClaudeSignIn } from "../chat/launch/CloudSignInStep";
import { CloudTierRequestCard } from "../cloudLane/CloudLaneChatCards";
import { SponsoredPickCard } from "../chat/sponsored/SponsoredPickCard";
import { ToolHandoffCard } from "../chat/ToolHandoffCard";
import { McpRefreshChip } from "../chat/McpRefreshChip";
import { TreeStructure } from "@phosphor-icons/react";
import type {
  AgentChatApprovalDecision,
  ComputerUseOwnerSnapshot,
  OpenProjectBinding,
  PendingInputRequest,
  TerminalSessionSummary,
} from "../../../shared/types";
import { isChatToolType } from "../../../shared/sessionSpawnNesting";
import { launchProfileForTerminalSession } from "../../../shared/cliLaunch";
import { PROJECT_SECRET_DELIVERY_QUESTION_ID } from "../../../shared/projectSecretRequest";
import { isNonBlockingPendingRequest } from "../../../shared/pendingInputAnswers";
import { PendingInputStack } from "../chat/PendingInputStack";
import { readNativeInputCard } from "../../../shared/nativeInputCards";
import { PasswordLoginRequestComposer, passwordLoginSelfAnswers } from "../chat/PasswordLoginCard";
import { WorkToolPickerBackdrop } from "./WorkToolPickerBackdrop";
import { useAdeCloudChatQueue } from "../../state/adeCloudChatQueue";
import { adeCloudInstanceIdForBinding, useAdeCloudLaneComputers } from "../../state/adeCloudLaneIndex";
import { CloudCliSendStatus, putBackCliMessage, usePendingCliSend } from "./CloudCliSendStatus";
import { setCliInputMode } from "./cliInputBoxState";
import { useAppStore } from "../../state/appStore";
import { ChatRuntimeScopeProvider } from "../chat/ChatRuntimeScope";
import { useNavigate } from "react-router-dom";
import { useBot } from "../../state/botsStore";
import { scoutParentRoute } from "../bots/useMainScout";
import { ChatReportingMenu } from "../chat/ChatReportingMenu";
import { navigateToSpawnedChat } from "../chat/spawnNavigation";
import { PublishProjectCard } from "../chat/PublishProjectCard";
import { ScoutTextingComposer } from "../chat/ScoutTextingCard";
import { ChatSubagentsPanel } from "../chat/ChatSubagentsPanel";
import { ChatComputerUsePanel } from "../chat/ChatComputerUsePanel";
import { ChatActionsDrawerPanel } from "../chat/ChatActionsDrawerPanel";
import { AskQuestionComposer, keepAnswersUntilSent, OpenChildSessionCard } from "../chat/AskQuestionComposer";
import type { AskQuestionDraftState } from "../chat/closingPendingInputs";
import {
  ProjectSecretRequestComposer,
  projectSecretKeepAnswers,
  projectSecretSaveAnswers,
} from "../chat/ProjectSecretCard";
import { IntegrationConnectComposer } from "../chat/IntegrationConnectCard";
import { CloudLaneApprovalComposer } from "../chat/CloudLaneApprovalCard";
import { ApplePlanComposer } from "../chat/ApplePlanCard";
import { ComposioConnectComposer, ConnectionApprovalComposer } from "../chat/ConnectionApprovalCard";
import { McpServerRequestComposer } from "../chat/LazyMcpServerCard";
import { MachineRemovalComposer } from "../chat/MachineRemovalCard";
import { useChatMachineSessions, useCliParentChildRows } from "../chat/chatSubagentRoster";
import type { ChatSubagentSnapshot } from "../chat/chatExecutionSummary";
import { WORK_HEADER_ICON_BUTTON_CLASS } from "../work/WorkHeaderPaneToggles";
import { cn } from "../ui/cn";
import { INERT_ATTR } from "../shared/inertAttr";
import { noChatMachineError, requireChatPin } from "../chat/chatMachinePin";
import { Banner } from "../ui/notice/Banner";
import { ChatAccountNote } from "../chat/ChatAccountNote";
import { plainErrorText } from "../../lib/plainError";
import { BRAND } from "../../../shared/brand";

/**
 * A tracked agent CLI gets a chat's actions pane: the same header button, the
 * same pane floated over the terminal (its agents and its proof), and ADE's
 * cards floating over the terminal without resizing it.
 *
 * Every read and answer goes to the CLI's own machine (`runtimePin`; null is
 * the tab's machine). Cards are re-read when the session row changes (a card
 * raises the row's hand and lowers it when it closes); proof follows the
 * proof events for this session; the child list is the store's session list.
 * Nothing polls.
 */

/**
 * The login this CLI runs on, for the account row at the bottom of the pane.
 * Claude and Codex only: the row moves the CLI to another account (stop,
 * copy the conversation, resume there), so nobody has to run `/login` inside
 * the CLI, which signs a different login into this account's folder.
 */
type CliAccount = {
  provider: string;
  instanceId: string | null;
  credentialId: string | null;
  presetId: string | null;
  modelId: string | null;
  runsOffRegistry: boolean;
  /** A turn is running; the switch waits for it. */
  busy: boolean;
};

type CliActionsState = {
  sessionId: string;
  provider: string | null;
  /** Null when the CLI runs on a custom provider (a preset): no account to show. */
  account: CliAccount | null;
  runtimePin: OpenProjectBinding | null;
  open: boolean;
  setOpen: (open: boolean) => void;
  childRows: ChatSubagentSnapshot[];
  runningChildren: number;
  stopChild: (childSessionId: string) => void;
  proof: ComputerUseOwnerSnapshot | null;
  proofCount: number;
  readProof: () => void;
  cards: PendingInputRequest[];
  promptBlocked: boolean;
  respondingIds: ReadonlySet<string>;
  answerErrors: ReadonlyMap<string, string>;
  reporting: JSX.Element | null;
  /** Answers whether it reached the CLI. */
  answer: (
    request: PendingInputRequest,
    decision: AgentChatApprovalDecision,
    answers?: Record<string, string | string[]>,
    responseText?: string | null,
  ) => Promise<boolean>;
  /** A read or an action that failed, with a retry for a read. */
  problem: CliActionsProblem | null;
  clearProblem: () => void;
};

type CliActionsProblem = { key: "cards" | "proof" | "action"; title: string; message: string; retry?: () => void };

const CliActionsContext = createContext<CliActionsState | null>(null);

const OPEN_KEY_PREFIX = "ade.work.cliActionsOpen.";
const AUTO_OPENED_KEY_PREFIX = "ade.work.cliActionsAutoOpened.";

function readFlag(key: string): boolean | null {
  try {
    const raw = window.localStorage.getItem(key);
    return raw == null ? null : raw === "1";
  } catch {
    return null;
  }
}

function writeFlag(key: string, value: boolean): void {
  try {
    window.localStorage.setItem(key, value ? "1" : "0");
  } catch {
    // Storage unavailable: the choice just is not kept.
  }
}

/**
 * Wraps a CLI surface. For a tracked agent CLI it provides the actions state
 * to the header button, the side pane and the card overlay; for anything else it
 * renders its children as they are.
 */
export function CliActionsScope({
  session,
  runtimePin,
  enabled,
  children,
}: {
  session: TerminalSessionSummary;
  runtimePin: OpenProjectBinding | null;
  enabled: boolean;
  children: ReactNode;
}) {
  const boundBinding = useAppStore((state) => state.projectBinding);
  if (!enabled) return <>{children}</>;
  return (
    <ChatRuntimeScopeProvider
      pin={runtimePin}
      binding={runtimePin ?? boundBinding ?? null}
      laneId={session.laneId ?? null}
      sessionId={session.id}
    >
      <CliActionsStateProvider session={session} runtimePin={runtimePin}>
        {children}
      </CliActionsStateProvider>
    </ChatRuntimeScopeProvider>
  );
}

/** A card's id: `itemId` where the host set one, else the request id. */
function cardId(request: PendingInputRequest): string {
  return request.itemId ?? request.requestId;
}

/** ADE's own cards only: the CLI's permission prompt is answered in its terminal. */
function isAdeCard(request: PendingInputRequest): boolean {
  return !!claudeCloudSignInTarget(request) || readNativeInputCard(request) !== null || request.questions.length > 0 || Boolean(request.subagent || request.providerMetadata?.cliCard);
}

function CliActionsStateProvider({
  session,
  runtimePin,
  children,
}: {
  session: TerminalSessionSummary;
  runtimePin: OpenProjectBinding | null;
  children: ReactNode;
}) {
  const sessionId = session.id;
  const pinKey = runtimePin?.key ?? null;
  const pinRef = useRef(runtimePin);
  pinRef.current = runtimePin;
  const [problem, setProblem] = useState<CliActionsProblem | null>(null);
  const clearProblem = useCallback(() => setProblem(null), []);
  // A read that works again clears its own failure, never another's.
  const settleRead = useCallback((key: CliActionsProblem["key"]) => {
    setProblem((current) => (current?.key === key ? null : current));
  }, []);

  // ── Open state: kept per session, like a chat's ──────────────────────
  const [open, setOpenState] = useState(() => readFlag(`${OPEN_KEY_PREFIX}${sessionId}`) === true);
  const setOpen = useCallback((next: boolean) => {
    setOpenState(next);
    writeFlag(`${OPEN_KEY_PREFIX}${sessionId}`, next);
  }, [sessionId]);

  // ── Cards ─────────────────────────────────────────────────────────────
  const [cards, setCards] = useState<PendingInputRequest[]>([]);
  const [respondingIds, setRespondingIds] = useState<ReadonlySet<string>>(() => new Set());
  const [answerErrors, setAnswerErrors] = useState<ReadonlyMap<string, string>>(() => new Map());
  const cardReadSeq = useRef(0);
  const readCards = useCallback(() => {
    const seq = ++cardReadSeq.current;
    void window.ade.agentChat.listPendingInputs({ sessionId }, pinRef.current)
      .then((result) => {
        if (seq !== cardReadSeq.current) return;
        setCards((result?.requests ?? []).filter(isAdeCard));
        settleRead("cards");
      })
      .catch((readError: unknown) => {
        if (seq !== cardReadSeq.current) return;
        // Keep the cards already shown: an answer still reaches the CLI.
        setProblem({
          key: "cards",
          title: "Couldn't check this CLI for cards waiting on you.",
          message: plainErrorText(readError, `${BRAND.NAME} couldn't read the CLI.`),
          retry: () => readCardsRef.current(),
        });
      });
  }, [sessionId, settleRead]);
  useEffect(() => {
    const pin = pinRef.current;
    if (!pin || session.status !== "running") return;
    return window.ade.agentChat.onEvent(({ event }) => {
      if (event.type === "ade_card" || event.type === "session_meta_updated" || event.type === "approval_request"
        || event.type === "structured_question" || event.type === "pending_input_resolved") readCards();
    }, pin, { sessionIds: [sessionId] });
  }, [pinKey, readCards, session.status, sessionId]);
  const readCardsRef = useRef(readCards);
  readCardsRef.current = readCards;
  // A card raises the row's hand and lowers it when it closes; those row
  // fields are the change signal. Keyed on the pin's key, not the pin object.
  useEffect(() => {
    if (session.status !== "running") {
      setCards([]);
      return;
    }
    readCards();
  }, [readCards, pinKey, session.status, session.attentionRequestedAt, session.attentionSource]);

  const answer = useCallback(async (
    request: PendingInputRequest,
    decision: AgentChatApprovalDecision,
    answers?: Record<string, string | string[]>,
    responseText?: string | null,
  ): Promise<boolean> => {
    const itemId = cardId(request);
    setRespondingIds((current) => new Set(current).add(itemId));
    setAnswerErrors((current) => {
      const next = new Map(current);
      next.delete(itemId);
      return next;
    });
    try {
      await window.ade.agentChat.respondToInput({
        sessionId,
        itemId,
        decision,
        ...(answers ? { answers } : {}),
        ...(responseText ? { responseText } : {}),
      }, requireChatPin(pinRef.current));
      setCards((current) => current.filter((card) => cardId(card) !== itemId));
      return true;
    } catch (answerError) {
      const message = plainErrorText(answerError, "That answer didn't reach the CLI.");
      setAnswerErrors((current) => new Map(current).set(itemId, message));
      return false;
    } finally {
      setRespondingIds((current) => {
        const next = new Set(current);
        next.delete(itemId);
        return next;
      });
      readCards();
    }
  }, [readCards, sessionId]);

  // ── Children ──────────────────────────────────────────────────────────
  const childRows = useCliParentChildRows(sessionId);
  const machineSessions = useChatMachineSessions();
  const parentId = session.orchestrationParentSessionId ?? session.resumeMetadata?.orchestrationParentSessionId;
  const spawnKind = session.spawnKind ?? session.resumeMetadata?.spawnKind;
  const parent = parentId ? machineSessions?.find((entry) => entry.id === parentId) : null;
  const navigate = useNavigate();
  const parentBotId = session.parentBotId;
  const parentRoute = scoutParentRoute(parentBotId, session.parentIdentityKey);
  const parentBot = useBot(parentBotId);
  const parentName = parentBotId ? parentBot?.name ?? BRAND.BOT_NOUN : parent?.title?.trim() || "parent chat";
  const reportingPending = useRef(false);
  const reporting = useMemo(() => {
    if (!parentId || parentId === sessionId || !spawnKind) return null;
    const active = spawnKind === "subagent";
    const changeReporting = async () => {
      if (reportingPending.current) return;
      reportingPending.current = true;
      try {
        await window.ade.agentChat.updateSession({ sessionId, spawnKind: active ? "peer" : "subagent" }, requireChatPin(pinRef.current));
      } catch (error) {
        reportCliPromptFailure("reporting", error);
        setProblem({ key: "action", title: "Couldn't change reporting.", message: plainErrorText(error, "Try again.") });
      } finally {
        reportingPending.current = false;
      }
    };
    return (
      <ChatReportingMenu
        parentName={parentName}
        parentLook={parentBot?.look}
        chatName={session.title}
        reporting={active}
        label={`${active ? "Reporting to" : "Started by"} ${parentName}`}
        title={`Open ${parentName}`}
        onOpen={() => parentRoute
          ? navigate(parentRoute)
          : navigateToSpawnedChat(parentId, parent?.laneId ?? null, pinRef.current)}
        onChange={() => void changeReporting()}
      />
    );
  }, [navigate, parentRoute, parentBot?.look, parent?.laneId, parentId, parentName, session.title, sessionId, spawnKind]);
  const stopChild = useCallback((childSessionId: string) => {
    const child = machineSessions?.find((entry) => entry.id === childSessionId);
    const pin = pinRef.current;
    const stop = !pin
      ? Promise.reject(noChatMachineError())
      : child && isChatToolType(child.toolType)
      ? window.ade.agentChat.interrupt({ sessionId: childSessionId }, pin)
      : child?.ptyId
        ? window.ade.pty.dispose({ ptyId: child.ptyId, sessionId: childSessionId }, pin)
        : Promise.reject(new Error("That session is not running here."));
    void stop.catch((stopError: unknown) => {
      setProblem({
        key: "action",
        title: "Couldn't stop that agent.",
        message: plainErrorText(stopError, `${BRAND.NAME} couldn't reach the agent.`),
      });
    });
  }, [machineSessions]);
  const runningChildren = useMemo(
    () => childRows.filter((row) => row.status === "running").length,
    [childRows],
  );

  // ── Proof ─────────────────────────────────────────────────────────────
  const [proof, setProof] = useState<ComputerUseOwnerSnapshot | null>(null);
  const proofReadSeq = useRef(0);
  const readProof = useCallback(() => {
    const seq = ++proofReadSeq.current;
    const pin = pinRef.current;
    // No machine known: there is nothing to read the proof from.
    if (!pin) return;
    void window.ade.computerUse.getOwnerSnapshot({ owner: { kind: "chat_session", id: sessionId } }, pin)
      .then((snapshot) => {
        if (seq !== proofReadSeq.current) return;
        setProof(snapshot ?? null);
        settleRead("proof");
      })
      .catch((readError: unknown) => {
        if (seq !== proofReadSeq.current) return;
        setProblem({
          key: "proof",
          title: "Couldn't load this CLI's proof.",
          message: plainErrorText(readError, `${BRAND.NAME} couldn't read the CLI.`),
          retry: () => readProofRef.current(),
        });
      });
  }, [sessionId, settleRead]);
  const readProofRef = useRef(readProof);
  readProofRef.current = readProof;
  useEffect(() => {
    setProof(null);
    readProof();
    const feedPin = pinRef.current;
    if (!feedPin) return undefined;
    const unsubscribe = window.ade.computerUse.onEvent((event) => {
      const ours = event.owner?.kind === "chat_session" && event.owner.id === sessionId;
      if (ours || (event.type === "artifact-deleted" && event.owner == null)) readProof();
    }, feedPin);
    return unsubscribe;
  }, [readProof, sessionId, pinKey]);
  const proofCount = proof?.artifacts?.length ?? 0;

  // Like a chat's pane: it opens by itself the first time this CLI starts an
  // agent or files proof, once per session; after that it is the user's.
  const hasContent = childRows.length > 0 || proofCount > 0;
  useEffect(() => {
    if (!hasContent) return;
    const key = `${AUTO_OPENED_KEY_PREFIX}${sessionId}`;
    if (readFlag(key)) return;
    writeFlag(key, true);
    setOpen(true);
  }, [hasContent, sessionId, setOpen]);

  // Cards can arrive before the CLI has supplied resume metadata.
  const profile = launchProfileForTerminalSession(session);
  const resume = session.resumeMetadata ?? null;
  const accountProvider = resume?.provider ?? null;
  const accountInstanceId = resume?.launch?.instanceId?.trim() || resume?.instanceId?.trim() || null;
  const accountCredentialId = resume?.launch?.credentialId?.trim() || null;
  const accountPresetId = resume?.launch?.presetId?.trim() || resume?.presetId?.trim() || null;
  const accountModelId = resume?.launch?.model?.trim() || null;
  // A preset, or a route folder with its own sign-in: still show what the CLI
  // runs on as a read-only source, without offering an account switch.
  const runsOffRegistry = Boolean(
    accountPresetId || resume?.launch?.routeHomeId?.trim(),
  );
  const accountBusy = session.runtimeState === "running";
  const account = useMemo<CliAccount | null>(
    () => (accountProvider
      ? {
        provider: accountProvider,
        instanceId: accountInstanceId,
        credentialId: accountCredentialId,
        presetId: accountPresetId,
        modelId: accountModelId,
        runsOffRegistry,
        busy: accountBusy,
      }
      : null),
    [accountBusy, accountCredentialId, accountInstanceId, accountModelId, accountPresetId, accountProvider, runsOffRegistry],
  );

  const value = useMemo<CliActionsState>(() => ({
    sessionId,
    provider: profile === "shell" ? null : profile,
    account,
    runtimePin: pinRef.current,
    open,
    setOpen,
    childRows,
    runningChildren,
    stopChild,
    proof,
    proofCount,
    readProof,
    cards,
    promptBlocked: cards.some((request) => !isNonBlockingPendingRequest(request)),
    respondingIds,
    answerErrors,
    reporting,
    answer,
    problem,
    clearProblem,
  }), [
    account, answer, answerErrors, reporting, cards, childRows, clearProblem, problem, open, pinKey, proof, proofCount, readProof, respondingIds, runningChildren,
    profile, sessionId, setOpen, stopChild,
  ]);
  return <CliActionsContext.Provider value={value}>{children}</CliActionsContext.Provider>;
}

/** The chat's actions button, for a CLI header. Same glyph, same badges. */
export function CliActionsToggle() {
  const state = useContext(CliActionsContext);
  if (!state) return null;
  const { open, setOpen, proofCount, runningChildren } = state;
  return (
    <button
      type="button"
      className={cn(WORK_HEADER_ICON_BUTTON_CLASS, "relative")}
      onClick={() => setOpen(!open)}
      title={open ? "Close progress" : "Open progress"}
      aria-label={open ? "Close CLI actions pane" : "Open CLI actions pane"}
      aria-pressed={open}
      data-testid="cli-actions-toggle"
    >
      <TreeStructure size={16} weight="bold" />
      {proofCount > 0 ? (
        <span className="absolute -right-1 -top-1 inline-flex h-[13px] min-w-[13px] items-center justify-center rounded-full border border-black/30 bg-emerald-500/80 px-0.5 font-mono text-[8px] font-bold text-black">
          {proofCount}
        </span>
      ) : runningChildren > 0 ? (
        <span className="absolute -right-1 -top-1 inline-flex h-[13px] min-w-[13px] items-center justify-center rounded-full border border-black/30 bg-amber-400/85 px-0.5 font-mono text-[8px] font-bold text-(color:--ade-on-tone-ink)">
          {runningChildren}
        </span>
      ) : null}
    </button>
  );
}

export function CliReportingMenu() {
  return useContext(CliActionsContext)?.reporting ?? null;
}

const EMPTY_EVENTS: never[] = [];

/**
 * The actions pane, floated over the terminal's top-right corner the way a
 * chat floats it over its transcript: the same card and drawer. Render it
 * inside the terminal's positioned box.
 */
export function CliActionsSidePane() {
  const state = useContext(CliActionsContext);
  if (!state?.open) return null;
  const { sessionId, account, childRows, stopChild, proof, proofCount, readProof, runtimePin } = state;
  return (
    <div
      className="pointer-events-none absolute right-3 top-3 z-30 flex max-h-[calc(100%-1.5rem)] w-[min(16.5rem,calc(100%-1.5rem))] flex-col"
      data-testid="cli-actions-pane"
    >
      <div className="pointer-events-auto flex max-h-full min-h-0 w-full flex-col overflow-hidden rounded-xl border border-fg/[0.07] bg-[color:var(--work-sidebar-bg,#161618)] shadow-[0_20px_60px_-30px_rgba(0,0,0,0.8)]">
        <ChatActionsDrawerPanel
          emptyCopy="Nothing here yet. Agents this CLI starts and proof it files show up here."
          footer={account ? (
            <ChatAccountNote
              sessionId={sessionId}
              provider={account.provider}
              modelId={account.modelId}
              instanceId={account.instanceId}
              credentialId={account.credentialId}
              presetId={account.presetId}
              allowConnectionSwitch={!account.runsOffRegistry}
              events={EMPTY_EVENTS}
              runtimePin={runtimePin}
              busy={account.busy}
              subject="CLI"
            />
          ) : null}
          sections={[
            state.reporting && {
              key: "reporting",
              content: <div className="flex min-w-0 px-2 pb-1 pt-2">{state.reporting}</div>,
            },
            childRows.length > 0 && {
              key: "agents",
              content: (
                <ChatSubagentsPanel
                  sessionId={sessionId}
                  snapshots={childRows}
                  events={EMPTY_EVENTS}
                  variant="pane"
                  onStopSpawnedChild={stopChild}
                />
              ),
            },
            proofCount > 0 && {
              key: "proof",
              priority: true,
              content: (
                <ChatComputerUsePanel
                  snapshot={proof}
                  onRefresh={readProof}
                  allowLocalArtifactProtocol={runtimePin == null}
                />
              ),
            },
          ]}
        />
      </div>
    </div>
  );
}

export function useCliPromptBlocked() {
  return useContext(CliActionsContext)?.promptBlocked ?? false;
}

export function useCliHasPendingCards() {
  return (useContext(CliActionsContext)?.cards.length ?? 0) > 0;
}

/**
 * The terminal and its tools always have the same positioned host. For a
 * blocking card, let the overlay anchor to the whole column below the header
 * so it covers the reserved composer space as well.
 */
export function CliTerminalRegion({ children }: { children: ReactNode }) {
  const blocked = useCliPromptBlocked();
  return (
    <div className={cn("min-h-0 flex-1", !blocked && "relative")}>
      <div className="relative h-full w-full overflow-hidden">{children}</div>
      <CliCardsOverlay />
    </div>
  );
}

function CliCardsOverlay() {
  const state = useContext(CliActionsContext);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  if (!state) return null;

  const { cards, problem } = state;
  const entries = cards.map((request) => ({ itemId: cardId(request), request }));
  const active = entries.find((entry) => entry.itemId === selectedId)
    ?? entries.find((entry) => !isNonBlockingPendingRequest(entry.request))
    ?? entries[0];

  return (
    <div className="pointer-events-none absolute inset-0 z-10 flex items-end px-3">
      <div
        className="pointer-events-auto mx-auto mb-3 empty:hidden max-h-[calc(100%-24px)] w-full max-w-[var(--chat-column,52rem)] overflow-y-auto overscroll-contain rounded-[var(--chat-radius-shell,18px)] bg-card shadow-2xl"
        data-testid="cli-cards-overlay"
      >
        <McpRefreshChip
          cli
          sessionId={state.sessionId}
          runtimePin={state.runtimePin}
          turnActive={state.account?.busy ?? false}
          pendingInputItemId={active?.itemId ?? null}
        />
        {problem ? (
          <Banner
            layout="inline"
            model={{
              id: `cli-actions-${problem.key}`,
              tone: "error",
              title: problem.title,
              error: problem.message,
              ...(problem.retry ? { actions: [{ label: "Try again", onClick: problem.retry }] } : {}),
              dismiss: { onDismiss: state.clearProblem },
            }}
          />
        ) : null}
        {active ? (
          <>
            <PendingInputStack entries={entries} activeItemId={active.itemId} onSelect={setSelectedId} />
            <CliCard
              key={`${state.sessionId}:${active.itemId}`}
              sessionId={state.sessionId}
              request={active.request}
              provider={state.provider}
              responding={state.respondingIds.has(active.itemId)}
              error={state.answerErrors.get(active.itemId) ?? null}
              onAnswer={state.answer}
            />
          </>
        ) : null}
      </div>
    </div>
  );
}

/** A live CLI has no chat event stream to report a failed Cloud delivery. */
export function CliCloudQueue({ sessionId, pin, onScreen, onPutBack }: {
  sessionId: string;
  pin: OpenProjectBinding | null;
  onScreen: boolean;
  onPutBack?: (text: string) => void;
}) {
  const index = useAdeCloudLaneComputers();
  const instanceId = adeCloudInstanceIdForBinding(pin, index);
  const pending = usePendingCliSend(sessionId);
  const savedMachineKey = pending?.machineKey ?? (instanceId
    ? index.computers.find((row) => row.instanceId === instanceId)?.machineKey
      ?? index.cloudComputers.find((row) => row.instanceId === instanceId)?.machineKey
    : null);
  const queue = useAdeCloudChatQueue({ sessionId, pin, savedMachineKey: savedMachineKey ?? undefined, onScreen });
  const blocked = useCliPromptBlocked();
  if (blocked || (!queue.failed.length && !pending?.error)) return null;
  return (
    <div className="mx-auto max-h-[40%] w-full max-w-[var(--chat-column,46rem)] shrink-0 overflow-y-auto px-3 py-2" data-ph-mask="">
      <CloudCliSendStatus sessionId={sessionId} queue={queue} onPutBack={onPutBack ?? ((text) => {
        putBackCliMessage(sessionId, text);
        setCliInputMode("box");
      })} />
    </div>
  );
}

export function CliPromptDock({ children }: { children: (blocked: boolean) => ReactNode }) {
  const state = useContext(CliActionsContext);
  const blocked = state?.promptBlocked ?? false;
  const theme = useAppStore((s) => s.theme);
  return (
    <div className="relative isolate flex max-h-[80%] min-h-0 shrink-0 flex-col border-t border-fg/[0.08]">
      {/* The window field uses the same SceneImageLayer as ChatSceneBackdrop.
          A gradient draws one frame, with no animation loop per CLI tile. */}
      <div className="pointer-events-none absolute inset-0 -z-10 overflow-hidden" aria-hidden>
        <WorkToolPickerBackdrop theme={theme} field="window" playing={false} />
      </div>
      {/* Preserve the draft and its exact measured height while the card takes its place. */}
      <div
        className={cn("min-h-0 overflow-y-auto overscroll-contain", blocked && "invisible pointer-events-none")}
        data-cli-draft-session={state?.sessionId}
        {...(blocked ? INERT_ATTR : null)}
      >
        {children(blocked)}
      </div>
    </div>
  );
}

function CliCard({
  sessionId,
  request,
  provider,
  responding,
  error,
  onAnswer,
}: {
  sessionId: string;
  request: PendingInputRequest;
  provider: string | null;
  responding: boolean;
  error: string | null;
  onAnswer: (
    request: PendingInputRequest,
    decision: AgentChatApprovalDecision,
    answers?: Record<string, string | string[]>,
    responseText?: string | null,
  ) => Promise<boolean>;
}) {
  const nativeCard = readNativeInputCard(request);
  const [answerFailed, setAnswerFailed] = useState(false);
  const decline = () => { void onAnswer(request, "decline"); };
  const login = claudeCloudSignInTarget(request);
  if (login) {
    return (
      <CloudClaudeSignIn {...login} onSignedIn={() => {
        if (!login.launchId && !responding) void onAnswer(request, "accept", { login: ["verified"] });
      }}>
        {error && <span role="alert">{error}</span>}
      </CloudClaudeSignIn>
    );
  }
  const card = request.providerMetadata?.cliCard as AdeCardPayload | undefined;
  if (card?.variant === CLOUD_TIER_REQUEST_CARD_VARIANT) return <CloudTierRequestCard card={card} sessionId={sessionId} />;
  if (card?.variant === SPONSORED_PICK_CARD_VARIANT) return <SponsoredPickCard card={card} />;
  if (card?.toolHold || card?.variant === TOOL_HANDOFF_CARD_VARIANT) return <ToolHandoffCard card={card} sessionId={sessionId} />;
  if (card) return <div className="text-sm">{card.fallbackText}</div>;
  if (nativeCard?.kind === "secret") {
    const card = nativeCard.card;
    return (
      <ProjectSecretRequestComposer
        request={request}
        card={card}
        responding={responding}
        error={error}
        fileDeliveryAvailable={request.questions.some((question) => question.id === PROJECT_SECRET_DELIVERY_QUESTION_ID)}
        onSave={(value, delivery) => { void onAnswer(request, "accept", projectSecretSaveAnswers(card, value, delivery)); }}
        onKeepExisting={() => { void onAnswer(request, "accept", projectSecretKeepAnswers()); }}
        onDecline={decline}
      />
    );
  }
  if (nativeCard?.kind === "connect") {
    return (
      <IntegrationConnectComposer
        card={nativeCard.card}
        responding={responding}
        error={error}
        onConnect={(answers) => { void onAnswer(request, "accept", answers); }}
        onDecline={decline}
      />
    );
  }
  if (nativeCard?.kind === "login") {
    return (
      <PasswordLoginRequestComposer
        request={request}
        card={nativeCard.card}
        responding={responding}
        error={error}
        chatProvider={provider}
        onSave={(answers) => { void onAnswer(request, "accept", answers); }}
        onSelf={() => { void onAnswer(request, "accept", passwordLoginSelfAnswers()); }}
        onDecline={decline}
      />
    );
  }
  if (nativeCard?.kind === "mcp-server") {
    return (
      <McpServerRequestComposer
        request={request}
        card={nativeCard.card}
        responding={responding}
        error={error}
        chatProvider={provider}
        onAdd={(answers) => onAnswer(request, "accept", answers)}
        onDecline={decline}
      />
    );
  }
  if (nativeCard?.kind === "machine-removal") {
    return (
      <MachineRemovalComposer
        request={request}
        card={nativeCard.card}
        responding={responding}
        error={error}
        chatProvider={provider}
        onAnswer={(answers) => { void onAnswer(request, "accept", answers); }}
      />
    );
  }
  if (nativeCard?.kind === "connection-approval") {
    return (
      <ConnectionApprovalComposer
        request={request}
        card={nativeCard.card}
        responding={responding}
        error={error}
        chatProvider={provider}
        onAnswer={(answers) => { void onAnswer(request, "accept", answers); }}
        onDecline={decline}
      />
    );
  }
  if (nativeCard?.kind === "composio-connect") {
    return (
      <ComposioConnectComposer
        request={request}
        card={nativeCard.card}
        responding={responding}
        error={error}
        chatProvider={provider}
        onConnect={(answers) => { void onAnswer(request, "accept", answers); }}
        onDecline={decline}
      />
    );
  }
  if (nativeCard?.kind === "cloud-lane-approval") {
    return (
      <CloudLaneApprovalComposer
        request={request}
        card={nativeCard.card}
        responding={responding}
        error={error}
        chatProvider={provider}
        onAnswer={(answers) => { void onAnswer(request, "accept", answers); }}
        onDecline={decline}
      />
    );
  }
  if (nativeCard?.kind === "apple-plan") {
    return (
      <ApplePlanComposer
        request={request}
        card={nativeCard.card}
        responding={responding}
        error={error}
        chatProvider={provider}
        onAnswer={(answers) => { void onAnswer(request, "accept", answers); }}
        onDecline={decline}
        {...(nativeCard.card.where ? { onClose: () => { void onAnswer(request, "cancel"); } } : {})}
      />
    );
  }
  if (nativeCard?.kind === "project-publish") {
    return (
      <PublishProjectCard
        request={request}
        card={nativeCard.card}
        chatProvider={provider}
        responding={responding}
        error={error}
        onAnswer={(decision, answers, note) => onAnswer(request, decision, answers, note)}
      />
    );
  }
  if (nativeCard?.kind === "scout-texting") {
    return (
      <ScoutTextingComposer
        request={request}
        card={nativeCard.card}
        responding={responding}
        error={error}
        onDecline={decline}
      />
    );
  }
  // A provider approval without a form needs the child's own controls.
  if (request.subagent && !request.questions.length && !request.providerMetadata?.cloudLaunchSignIn) {
    return <OpenChildSessionCard child={request.subagent} reason={request.title || request.description || "Needs you"} />;
  }
  const sendAnswer = (decision: "accept" | "decline", answers?: Record<string, string | string[]>, picked?: AskQuestionDraftState) => {
    setAnswerFailed(false);
    const sent = onAnswer(request, decision, answers);
    if (picked) keepAnswersUntilSent(sessionId, request, picked, sent);
    void sent.then((arrived) => setAnswerFailed(!arrived));
  };
  return (
    <AskQuestionComposer
      chatId={sessionId}
      request={request}
      responding={responding}
      error={error}
      chatProvider={provider}
      answerFailed={answerFailed}
      onSubmit={(answers, picked) => { sendAnswer("accept", answers, picked); }}
      onDecline={() => { sendAnswer("decline"); }}
    />
  );
}
