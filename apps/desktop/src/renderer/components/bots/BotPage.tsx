import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { GearSix, SidebarSimple } from "@phosphor-icons/react";
import { BRAND } from "../../../shared/brand";
import { defaultBackgroundModelId } from "../../../shared/backgroundModel";
import { getModelById, resolveChatProviderForDescriptor } from "../../../shared/modelRegistry";
import { isRemoteMachineAwayError } from "../../../shared/runtimeErrors";
import { isExpectedOutcome } from "../../../shared/sentry/expectedFailure";
import type { BotAvatarState, BotId, BotSummary } from "../../../shared/types/bots";
import type { AgentChatSessionSummary, ChatSurfacePresentation } from "../../../shared/types";
import type { AdeAccountMachine } from "../../../shared/types/account";
import { botActivityLine, markBotRead, refreshBots, useBot, useBotSendQueued, useBotsLoad } from "../../state/botsStore";
import { AgentChatPane } from "../chat/AgentChatPane";
import type { ChatPaneScope } from "../chat/agentChatApi";
import { providerSettingsEntryId } from "../chat/ProviderSignInCard";
import { adeCloudSettingsSearch } from "../settings/SettingsMachineScope";
import { Dialog } from "../ui/dialog";
import { CtoStateCard } from "../cto/CtoPage";
import { CtoGreeting } from "../cto/CtoGreeting";
import { BOT_PAGE_ACCENT, CtoLookProvider } from "../cto/ctoLook";
import { CtoHomeBridgeProvider } from "../cto/ctoHomeBridge";
import { useCtoLiveState } from "../cto/useCtoLiveState";
import { CTO_PANEL_DOCK_MIN_WIDTH } from "../cto/ctoSessionViewState";
import { DEFAULT_CTO_AVATAR_LOOK } from "../../../shared/types/cto";
import { BotAvatar } from "./avatar/BotAvatar";
import { createBotAgentChatApi, createBotCtoBridge } from "./botAgentChatApi";
import { createBotProofReader } from "./botProofReader";
import { useBotHomeProjectPin, useBotsScopePin } from "./useBotHomeProjectPin";
import { awakeHomeMachine, useBotHome, useBotSignedOutComputer, useBotTextWakeBlocked, useJoinBusyCloudHome, useSlowWaitHint, type BotHomeView } from "./botHome";
import { BotMoveSheet } from "./BotComputerPanel";
import { BotSidePanel, type BotPanelTab } from "./BotSidePanel";
import { ScoutTextingAskContext, useScoutTextingAsk } from "./scoutTexts";
import { BotSettings } from "./BotSettings";
import { useBotCloudLaunch } from "./useBotCloudLaunch";
import { useScoutTextWake } from "./useScoutTextWake";
import { CloudLaneHeaderButton, ScoutCloudHeaderButton } from "../cloudLane/CloudLaneHeaderButton";
import { CloudSignedOutBanner } from "../cloudLane/CloudSignedOutBanner";
import { BotReadFailed } from "./BotReadFailed";
import { botPath } from "./BotsPage";
import { showCallNotStarted } from "../app/callLinkNotice";
import { requestPendingVoiceCall } from "../chat/pendingVoiceCallRequests";
import { noteBotPageOpen } from "../../hooks/useBotAttention";
import { useDocumentVisible } from "../../lib/useDocumentVisible";
import { registerBotCaptureTarget } from "./botCaptureTarget";
import { rememberAdeCloudChatAddress } from "../../state/adeCloudChatQueue";
import { ToolHoldPinContext } from "../terminals/toolHoldUi";
import { ScoutStartContext } from "../chat/cto/scoutStart";
import { useWorkToolShowHandler, useWorkToolShowRequestListener } from "../../lib/workToolShowRequests";
import { isActiveBindingPin } from "../../lib/chatMachineRouting";
import { isWebClientMode } from "../../lib/webClientMode";
import { useAccountMachines } from "../../lib/account";
import { connectMachine } from "../../lib/machineConnect";
import { ipcErrorMessage } from "../../lib/format";
import { navigateToAppTarget } from "../../lib/openExternal";
import { sessionToolUseKey } from "../../../shared/sessionToolUse";
import { useAppStore } from "../../state/appStore";
import type { WorkToolShowSurface } from "../../../shared/types/workToolShow";
import { ChatHostContext, usePopoutFrame } from "../popout/popoutChats";
import { PopoutHeader } from "../popout/PopoutHeader";
import { ScoutHeaderControls, ScoutScreenPill, useScoutBar, useScoutWindow, type ScoutWindow } from "../popout/ScoutWindowControls";
import "../cto/ctoPage.css";

/** The tab of a scout's panel that a card's Take over or `daex ui show` opens, by the tool it asks for. */
const BOT_SHOW_TOOLS: Partial<Record<WorkToolShowSurface, string>> = {
  browser: "browser",
  "mac-desktop": "screen",
  apple: sessionToolUseKey({ tool: "ios-simulator" }),
  android: sessionToolUseKey({ tool: "android-emulator" }),
};
const BOT_SHOW_SURFACES = Object.keys(BOT_SHOW_TOOLS) as WorkToolShowSurface[];

/**
 * One scout's page: the CTO's calm chat, kept exactly as quiet, with a header
 * pill (its live avatar, name and one status phrase) and a side panel
 * (Activity, Apps, Memory, and its Browser and Screen). Settings take the chat's place.
 *
 * Every call goes to the scout's home (`useBotHome`), never to the project
 * tab's machine: the chat pane gets a `bot` scope whose API is bound to that
 * home, and the CTO components get the home's bridge.
 * - A DAEX Cloud home that is not connected rests: its chat is read from the
 *   account's saved copy and a send queues, waits and shows as in any cloud
 *   chat. Opening the page wakes nothing. The header has the same pill for
 *   the computer as a cloud chat (`ScoutCloudHeaderButton`).
 * - An own computer that is on but not connected here: "Not connected", with
 *   Connect. One that cannot be reached: "Machine offline", and nothing
 *   is called until it is back.
 */

const PANEL_OPEN_KEY = "ade.bots.panelOpen.v1";
/** At most one quick retry for fast transient startup races; timeouts and expected refusals surface immediately. */
const MAX_WAKE_RETRIES = 1;
/** How long a call link waits on this page for the home to connect and the chat to open. The page says it waits. */
const CALL_WAIT_MS = 60_000;

function readPanelOpen(): boolean {
  try {
    return window.localStorage.getItem(PANEL_OPEN_KEY) !== "0";
  } catch {
    return true;
  }
}

function writePanelOpen(open: boolean): void {
  try {
    window.localStorage.setItem(PANEL_OPEN_KEY, open ? "1" : "0");
  } catch {
    // Storage full or off: the choice lasts this session only.
  }
}

function useContainerWidth(): [React.RefCallback<HTMLDivElement>, number] {
  const [width, setWidth] = useState(0);
  const observerRef = useRef<ResizeObserver | null>(null);
  const ref = useCallback((node: HTMLDivElement | null) => {
    observerRef.current?.disconnect();
    observerRef.current = null;
    if (!node || typeof ResizeObserver === "undefined") return;
    setWidth(node.getBoundingClientRect().width);
    const observer = new ResizeObserver((entries) => {
      const next = entries[0]?.contentRect.width;
      if (next != null) setWidth((prev) => (Math.abs(prev - next) < 1 ? prev : next));
    });
    observer.observe(node);
    observerRef.current = observer;
  }, []);
  useLayoutEffect(() => () => observerRef.current?.disconnect(), []);
  return [ref, width];
}

/** The pane's locked summary from the home's answer (a summary, or the session itself). */
function summaryOf(value: unknown, bot: BotSummary): AgentChatSessionSummary | null {
  if (!value || typeof value !== "object") return null;
  const raw = value as Record<string, unknown>;
  const sessionId = typeof raw.sessionId === "string" ? raw.sessionId : typeof raw.id === "string" ? raw.id : null;
  if (!sessionId) return null;
  const modelId = typeof raw.modelId === "string" ? raw.modelId : bot.brain?.modelId;
  const descriptor = modelId ? getModelById(modelId) : null;
  return {
    ...(raw as Partial<AgentChatSessionSummary>),
    sessionId,
    identityKey: typeof raw.identityKey === "string" && raw.identityKey ? raw.identityKey : "cto",
    laneId: typeof raw.laneId === "string" ? raw.laneId : "",
    provider: (raw.provider as AgentChatSessionSummary["provider"]) ?? (descriptor ? resolveChatProviderForDescriptor(descriptor).provider : "grok"),
    model: typeof raw.model === "string" ? raw.model : bot.brain?.modelId ?? "",
    status: (raw.status as AgentChatSessionSummary["status"]) ?? "idle",
    startedAt: typeof raw.startedAt === "string" ? raw.startedAt : typeof raw.createdAt === "string" ? raw.createdAt : bot.createdAt,
    lastActivityAt: typeof raw.lastActivityAt === "string" ? raw.lastActivityAt : bot.createdAt,
  } as AgentChatSessionSummary;
}

/**
 * The scout's chat as the account's registry names it (or not made yet): what a
 * resting home shows, and a live one until it answers. Its model is the
 * scout's brain, else the app's default: the composer needs one to send, and
 * the home applies its own brain when the send lands.
 */
function registrySummary(bot: BotSummary): AgentChatSessionSummary {
  const modelId = bot.brain?.modelId || defaultBackgroundModelId(bot.home?.kind === "cloud");
  // The model's own agent (Grok, Kimi, ...); Grok when the id is unknown.
  const descriptor = modelId ? getModelById(modelId) : null;
  const provider = (descriptor ? resolveChatProviderForDescriptor(descriptor).provider : "grok") as AgentChatSessionSummary["provider"];
  return {
    sessionId: bot.status?.sessionId ?? `bot-pending:${bot.id}`,
    identityKey: "cto",
    laneId: "",
    provider,
    model: modelId,
    modelId,
    title: null,
    goal: null,
    status: bot.status?.working ? "active" : "idle",
    startedAt: bot.createdAt,
    endedAt: null,
    lastActivityAt: bot.status?.lastReplyAt ?? bot.createdAt,
    lastOutputPreview: null,
    summary: null,
  } as AgentChatSessionSummary;
}

export function BotPage({
  botId,
  settings,
  section,
  born = false,
  onBornShown,
}: {
  botId: BotId;
  settings: boolean;
  section: string | null;
  born?: boolean;
  onBornShown?: () => void;
}) {
  const bot = useBot(botId);
  const { load, message } = useBotsLoad();

  // A scout page opened: read the registry again (on the hosted web client
  // the main way a status raised elsewhere shows up).
  useEffect(() => {
    void refreshBots({ joinPending: true });
  }, [botId]);

  // A call link (`?call=1`). It leaves the address at once, so no reload or
  // way back here can call again, and waits for a chat that can take it.
  const navigate = useNavigate();
  const location = useLocation();
  const [callAskedAt, setCallAskedAt] = useState<number | null>(null);
  useEffect(() => {
    const params = new URLSearchParams(location.search);
    if (params.get("call") !== "1") return;
    setCallAskedAt(Date.now());
    params.delete("call");
    const nextSearch = params.toString();
    navigate(`${location.pathname}${nextSearch ? `?${nextSearch}` : ""}${location.hash}`, { replace: true });
  }, [location.hash, location.pathname, location.search, navigate]);
  const found = bot != null;
  useEffect(() => {
    if (callAskedAt == null) return undefined;
    const timer = setTimeout(() => {
      setCallAskedAt(null);
      // With no scout here the page says why already.
      if (found) showCallNotStarted("slow");
    }, callAskedAt + CALL_WAIT_MS - Date.now());
    return () => clearTimeout(timer);
  }, [callAskedAt, found]);
  const onCallReady = useCallback(() => {
    // The timer stands still while the computer sleeps; the clock does not.
    if (callAskedAt != null && Date.now() - callAskedAt <= CALL_WAIT_MS) requestPendingVoiceCall({ kind: "bot", botId });
    else showCallNotStarted("slow");
    setCallAskedAt(null);
  }, [botId, callAskedAt]);

  if (!bot) {
    return (
      <div className="ade-cto-page" data-testid="bot-page-missing">
        <div className="ade-cto-main">
          <div className="ade-cto-stage">
            <div className="ade-cto-waking"><div className="ade-cto-waking-inner">
              {load === "unavailable" ? (
                // The first registry read failed: not "isn't on your account".
                <BotReadFailed what={`your ${BRAND.BOTS_NOUN}`} message={message} onRetry={() => void refreshBots()} testId="bot-page-read-failed" />
              ) : (
                <p className="ade-cto-status-word" role="status">
                  <span>{load === "ready" ? `This ${BRAND.BOT_NOUN} isn't on your account.` : "Loading…"}</span>
                </p>
              )}
            </div></div>
          </div>
        </div>
      </div>
    );
  }
  return (
    <BotPageBody
      bot={bot}
      settings={settings}
      section={section}
      born={born}
      onBornShown={onBornShown}
      callWaiting={callAskedAt != null}
      onCallReady={onCallReady}
    />
  );
}

function BotPageBody({
  bot,
  settings,
  section,
  born,
  onBornShown,
  callWaiting,
  onCallReady,
}: {
  bot: BotSummary;
  settings: boolean;
  section: string | null;
  born: boolean;
  onBornShown?: () => void;
  /** A call link waits for this page's chat. */
  callWaiting: boolean;
  /** The chat is on screen: its composer takes the call from here. */
  onCallReady: () => void;
}) {
  const navigate = useNavigate();
  const botId = bot.id;
  const home = useBotHome(bot);
  const signedOutId = useBotSignedOutComputer(home);
  const textWakeBlocked = useBotTextWakeBlocked(bot, home);
  const statusSessionId = bot.status?.sessionId ?? null;

  // Opening the scout reads its replies, and so does every reply while it is open.
  const lastReplySeq = bot.status?.lastReplySeq ?? 0;
  // The collapsed bar shows no reply, so it reads none.
  const frame = usePopoutFrame();
  const scoutWindow = useScoutWindow(bot, home);
  // Nor does a page behind it, in a window of DAEX that is out of the way.
  const pageVisible = useDocumentVisible();
  const repliesHidden = frame?.size === "bar" || !pageVisible;
  useEffect(() => {
    if (!repliesHidden) markBotRead(botId);
  }, [botId, lastReplySeq, repliesHidden]);
  // Its pane chimes for its own turns; the app-wide scout chime stands down.
  useEffect(() => noteBotPageOpen(botId), [botId]);

  // The born entrance plays once, on the first open after it was made.
  useEffect(() => {
    if (born) onBornShown?.();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once, on the first open
  }, []);

  /* ── The chat's API and the home's bridge, bound to the home ── */

  const brainModelKey = bot.brain?.modelId ?? null;
  // A project's CTO scout: its project runtime on the home pushes its chat's events.
  const projectPin = useBotHomeProjectPin(bot, home);
  const projectPinKey = projectPin?.key ?? null;
  // The runtime on the home that runs its chat: that project's, or the home's scouts space.
  const scopePin = useBotsScopePin(home, projectPin == null);
  const chatPin = home.live ? projectPin ?? scopePin : null;
  // The home's answer that opens the chat. It runs behind the chat on screen; a send waits for it.
  const openingRef = useRef<Promise<void> | null>(null);
  const agentChat = useMemo(
    () => createBotAgentChatApi(botId, {
      target: home.target,
      resting: home.resting,
      machineKey: home.machineKey,
      sessionId: statusSessionId,
      restingSummary: home.resting ? registrySummary(bot) : null,
      projectPin,
      opening: () => openingRef.current,
    }),
    // Keyed on the home's key (its target and liveness) and the pin's key, not the objects.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [botId, home.key, statusSessionId, brainModelKey, projectPinKey],
  );
  const bridge = useMemo(
    () => (home.live && home.target ? createBotCtoBridge(botId, home.target, agentChat, home.key) : null),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [agentChat, botId, home.key],
  );
  const restingBusy = home.resting && (bot.status?.working === true || bot.status?.needsYou === true);
  const chatScope = useMemo<ChatPaneScope>(() => ({
    kind: "bot",
    agentChat,
    modelCatalogScopeKey: `bot:${botId}`,
    machineName: home.label,
    cloudMachine: home.machineKey || home.target?.machineId || home.target?.cloudInstanceId || (bot.home?.kind === "cloud" && bot.home.instanceId)
      ? {
          machineKey: home.machineKey,
          targetId: home.target?.machineId || null,
          hostname: home.target?.cloudInstanceId ?? (bot.home?.kind === "cloud" ? bot.home.instanceId : null),
        }
      : null,
    resting: home.resting,
    busy: restingBusy,
    scoutName: bot.name,
    home: chatPin,
    openChatTarget: () => ({ kind: "route", route: botPath(botId) }),
    // The account's sign-ins go to a DAEX Cloud home; any other home has its own page.
    openProviderSignIn: (provider) => {
      navigateToAppTarget(home.kind === "cloud"
        ? { kind: "route", route: `/settings${adeCloudSettingsSearch({ provider })}` }
        : { kind: "settings", entryId: providerSettingsEntryId(provider), machineId: home.target?.machineId ?? null });
    },
    openModelSettings: () => navigate(botPath(botId, "general")),
    // A resting cloud home is not asked: that would wake it, and its saved pictures show.
    proof: home.live && home.target ? createBotProofReader(botId, home.target) : null,
  // Keyed on the home's key (its target and liveness), not the object.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }), [agentChat, bot.name, botId, chatPin?.key, home.key, home.label, home.machineKey, home.resting, navigate, restingBusy]);
  // A resting cloud home's chat: its pane shows what the account's queue holds for it.
  useEffect(() => {
    if (home.resting && home.machineKey && statusSessionId) rememberAdeCloudChatAddress(statusSessionId, home.machineKey);
  }, [home.machineKey, home.resting, statusSessionId]);

  /* ── The never-ending chat ── */

  const [liveSummary, setLiveSummary] = useState<AgentChatSessionSummary | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const brainModelId = bot.brain?.modelId ?? null;
  const brainEffort = bot.brain?.reasoningEffort ?? null;
  // A page opened straight into Settings opens no chat (a project CTO's first
  // chat starts its introduction); the chat view, once shown, does.
  const [chatShownFor, setChatShownFor] = useState<string | null>(settings ? null : botId);
  useEffect(() => {
    if (!settings) setChatShownFor(botId);
  }, [botId, settings]);
  const chatWanted = !settings || chatShownFor === botId;
  useEffect(() => {
    setLiveSummary(null);
    setError(null);
    if (!home.live || !home.target || !chatWanted) return undefined;
    const target = home.target;
    let cancelled = false;
    let retries = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let settle = () => {};
    const opening = new Promise<void>((resolve) => { settle = resolve; });
    openingRef.current = opening;
    const run = () => {
      void window.ade.bots.call({
        botId,
        method: "ensureSession",
        args: { ...(brainModelId ? { modelId: brainModelId } : {}), ...(brainEffort ? { reasoningEffort: brainEffort } : {}) },
      }, target)
        .then((result) => {
          if (cancelled) return;
          const summary = summaryOf(result, bot);
          if (!summary) throw new Error(`The ${BRAND.BOT_NOUN}'s chat didn't open.`);
          setLiveSummary(summary);
          settle();
        })
        .catch((err) => {
          if (cancelled) return;
          // Don't multiply a timeout, unreachable host, or deterministic refusal across silent retries.
          const failFast = isRemoteMachineAwayError(err) || isExpectedOutcome(err);
          if (!failFast && retries < MAX_WAKE_RETRIES) {
            retries += 1;
            timer = setTimeout(run, 800);
            return;
          }
          setError(err instanceof Error ? err.message : String(err));
          settle();
        });
    };
    run();
    return () => {
      cancelled = true;
      settle();
      if (openingRef.current === opening) openingRef.current = null;
      if (timer) clearTimeout(timer);
    };
    // Keyed on the home's key: a rebuilt view for the same home restarts nothing.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [botId, home.key, attempt, chatWanted]);

  // Until the home answers, the chat its status names: the conversation and
  // the composer never wait for it.
  const lockedSummary = home.resting
    ? registrySummary(bot)
    : liveSummary ?? (home.live && chatWanted && statusSessionId ? registrySummary(bot) : null);
  const slowOpen = useSlowWaitHint(
    !lockedSummary && !home.offline && home.kind !== "none" && chatWanted && !error,
    `${botId}:${home.key}:${attempt}`,
  );
  // Settings opened straight away makes no chat, but an existing one is still
  // the scout's: its routines and context read it by the id its status names.
  const sessionId = lockedSummary?.sessionId ?? (chatWanted ? null : statusSessionId);

  // The capture gesture stages its shot here while this page is open and live.
  const liveSessionId = home.live ? liveSummary?.sessionId ?? null : null;
  useEffect(() => {
    if (!liveSessionId) return undefined;
    return registerBotCaptureTarget({
      botId,
      sessionId: liveSessionId,
      saveTempAttachment: (args) => agentChat.saveTempAttachment(args, null as never),
    });
  }, [agentChat, botId, liveSessionId]);

  /* ── Live state, avatar and the one status phrase ── */

  const live = useCtoLiveStateUnder(bridge, home.live ? liveSummary?.sessionId ?? null : null);
  const queued = useBotSendQueued(botId);
  const working = live.turnActive || (home.resting && bot.status?.working === true);
  const needsYou = live.awaitingInput || bot.status?.needsYou === true;
  // While its first computer starts, the chat itself says so, as a cloud chat does.
  const { start: cloudStart, instanceId: startingInstanceId } = useBotCloudLaunch({
    bot,
    home,
    agentChat,
    agentProvider: lockedSummary?.provider ?? null,
    turnActive: live.turnActive,
    signedOut: Boolean(signedOutId),
  });
  const textWake = useScoutTextWake({
    botId,
    home,
    chatShown: !settings && frame?.size !== "bar",
    chat: home.live ? liveSummary : null,
    chatFailed: error !== null,
    signedOut: Boolean(signedOutId),
    wakeBlocked: textWakeBlocked,
    turnActive: live.turnActive,
  });
  const textWaking = textWake !== null && !home.live;
  useJoinBusyCloudHome(home, { busy: queued || working || textWaking, waiting: needsYou, statusAt: bot.status?.updatedAt ?? null });
  // A home this window is not connected to can still be on: the account's list says so.
  const { machines: accountMachines } = useAccountMachines(home.offline);
  const homeAwake = awakeHomeMachine(bot, home, accountMachines);
  const statusPhrase = home.offline
    ? homeAwake ? "Not connected" : "Machine offline"
    : home.kind === "none"
      ? "No home yet"
      : needsYou
        ? "Needs you"
        : working
          ? (live.step ?? botActivityLine(bot.status) ?? "Working")
          : null;

  // The header avatar: the signature move when the page opens, `thinking`
  // while it works, `done` or `failed` when a turn ends. Born: the entrance.
  const [oneShot, setOneShot] = useState<{ state: BotAvatarState; key: string }>({ state: "signature", key: `open:${botId}` });
  const finished = live.finishedCount;
  const failed = live.lastTurnFailed;
  const finishedRef = useRef(finished);
  useEffect(() => {
    if (finished > finishedRef.current) setOneShot({ state: "done", key: `done:${finished}` });
    finishedRef.current = finished;
  }, [finished]);
  useEffect(() => {
    if (failed) setOneShot({ state: "failed", key: `failed:${Date.now()}` });
  }, [failed]);
  const avatarState: BotAvatarState = home.offline ? "still" : working ? "thinking" : oneShot.state;

  /* ── Layout ── */

  const [pageRef, pageWidth] = useContainerWidth();
  const [panelOpen, setPanelOpenState] = useState(readPanelOpen);
  const [panelTab, setPanelTab] = useState<BotPanelTab>("activity");
  const [openTool, setOpenTool] = useState<string | null>(null);
  useEffect(() => setOpenTool(null), [botId]);
  const setPanelOpen = useCallback((open: boolean) => {
    setPanelOpenState(open);
    writePanelOpen(open);
  }, []);
  // A hand-off card's Take over opens the held tool's tab, with its bar. Only
  // for a live home: a resting one never wakes.
  // The Scout's own window has no panel, so a window of DAEX shows it (`RouteForwarder`).
  const showTool = useCallback((tool: string) => {
    if (frame) {
      navigate(`${botPath(botId)}?tool=${encodeURIComponent(tool)}`);
      return;
    }
    setOpenTool(tool);
    setPanelOpen(true);
  }, [botId, frame, navigate, setPanelOpen]);
  const [choosingHome, setChoosingHome] = useState(false);
  useWorkToolShowHandler(home.live ? liveSessionId : null, BOT_SHOW_SURFACES, (request) => {
    showTool(BOT_SHOW_TOOLS[request.surface] ?? "browser");
    return "opened";
  });
  // The window listens to its tab's copy already; this is every other runtime a scout's chat runs in.
  const windowBinding = useAppStore((state) => state.projectBinding);
  useWorkToolShowRequestListener(
    Boolean(chatPin && liveSessionId && !isWebClientMode() && !isActiveBindingPin(chatPin, windowBinding)),
    chatPin,
  );
  const location = useLocation();
  useEffect(() => {
    const asked = new URLSearchParams(location.search).get("tool");
    if (frame || !asked) return;
    showTool(asked);
    navigate(location.pathname, { replace: true });
  }, [frame, location.pathname, location.search, navigate, showTool]);
  const docked = pageWidth === 0 || pageWidth >= CTO_PANEL_DOCK_MIN_WIDTH;
  // A scout with no home still gets the panel: it is given one there (Move).
  const panelAvailable = !settings && !frame;
  const panelShown = panelAvailable && panelOpen;
  const accent = BOT_PAGE_ACCENT;

  const presentation = useMemo<ChatSurfacePresentation>(() => ({
    mode: "standard",
    profile: "persistent_identity",
    title: bot.name,
    subtitle: BRAND.BOTS_NAME,
    accentColor: accent,
    chips: [],
    showMcpStatus: false,
    assistantLabel: bot.name,
    messagePlaceholder: `Message ${bot.name}…`,
  }), [accent, bot.name]);

  const greeting = useMemo(
    () => (sessionId ? <CtoGreeting look={bot.look} name={bot.name} sessionId={sessionId} /> : null),
    [bot.look, bot.name, sessionId],
  );

  const popoutFace = <BotAvatar look={bot.look} size={24} state={avatarState} playKey={oneShot.key} offline={home.offline} playbackGroup="bot-header" />;
  const scoutBar = useScoutBar(scoutWindow, bot.name, popoutFace);

  // Only the chat's composer can start a call, and the cards below have none.
  const chatOnStage = home.kind !== "none" && !home.offline && lockedSummary != null;
  useEffect(() => {
    if (callWaiting && chatOnStage) onCallReady();
  }, [callWaiting, chatOnStage, onCallReady]);
  const callNext = callWaiting ? " Your call starts next." : "";

  const stage = (() => {
    if (home.kind === "none") {
      return (
        <CtoStateCard
          look={bot.look}
          name={bot.name}
          avatar="idle"
          status="No home yet"
          statusHint={`Choose the computer this ${BRAND.BOT_NOUN} lives on.`}
          action={{ label: "Choose a computer", onClick: () => setChoosingHome(true) }}
        />
      );
    }
    if (home.offline) {
      return (
        <BotOfflineCard bot={bot} home={home} awake={homeAwake} callWaiting={callWaiting} />
      );
    }
    if (error && !lockedSummary) {
      return (
        <CtoStateCard
          look={bot.look}
          name={bot.name}
          avatar="error"
          status="Couldn't open the chat"
          statusHint="Nothing was lost."
          tone="crit"
          detail={error}
          action={{ label: "Try again", onClick: () => setAttempt((n) => n + 1) }}
        />
      );
    }
    if (!lockedSummary) {
      return (
        <CtoStateCard
          look={bot.look}
          name={bot.name}
          avatar="thinking"
          status={`${cloudStart?.waiting?.label ?? (slowOpen ? `Waiting for ${home.label}…` : "Opening…")}${callNext}`}
          statusHint={slowOpen ? `${home.label} is taking longer than usual to respond.` : undefined}
          action={slowOpen && home.live ? { label: "Try again", onClick: () => setAttempt((n) => n + 1) } : undefined}
        />
      );
    }
    return (
      <AgentChatPane
        key={`${home.key}:${lockedSummary.sessionId}`}
        laneId={null}
        chatScope={chatScope}
        lockSessionId={lockedSummary.sessionId}
        lockSessionProvider={lockedSummary.provider ?? null}
        initialSessionSummary={lockedSummary}
        hideSessionTabs
        hideNativeControls
        hideModelControls
        hideWorkspaceChrome
        hideSurfaceHeader
        hideLaneToolDrawers
        presentation={presentation}
        emptyTranscript={greeting}
      />
    );
  })();

  // The scout's DAEX Cloud computer (plus any borrowed computer its chat started).
  const cloudPill = home.kind === "cloud" ? (
    <ScoutCloudHeaderButton
      name={bot.name}
      instanceId={home.target?.cloudInstanceId ?? (bot.home?.kind === "cloud" ? bot.home.instanceId : null) ?? startingInstanceId}
      machineKey={home.machineKey}
      live={home.live}
      waking={textWaking}
      turnRunning={working}
      runnerChatId={sessionId}
    />
  ) : (
    <CloudLaneHeaderButton
      laneId={null}
      runnerChatId={sessionId}
      turnRunning={working}
    />
  );

  // Texting is set up in the chat: the panel's note and Settings both ask there.
  const openChat = useCallback(() => navigate(botPath(botId)), [botId, navigate]);
  const textingAsk = useScoutTextingAsk(bot, home, sessionId, agentChat.send, openChat);

  const panel = (sheet: boolean) => (
    <BotSidePanel
      bot={bot}
      home={home}
      statusPhrase={statusPhrase ?? (home.kind === "cloud" ? BRAND.CLOUD_NAME : home.label)}
      avatarState={avatarState}
      sessionId={home.live ? sessionId : null}
      turnActive={live.turnActive}
      liveStep={live.step}
      turnsFinished={live.finishedCount}
      tab={panelTab}
      onTabChange={(next) => { setPanelTab(next); setOpenTool(null); }}
      openTool={openTool}
      onOpenTool={setOpenTool}
      onOpenSettings={(next) => navigate(botPath(botId, next ?? true))}
      onClose={() => setPanelOpen(false)}
      sheet={sheet}
    />
  );

  return (
    <ScoutTextingAskContext.Provider value={textingAsk}>
    <CtoHomeBridgeProvider bridge={bridge}>
      <CtoLookProvider look={DEFAULT_CTO_AVATAR_LOOK} botLook={bot.look} cloudHome={home.kind === "cloud"} homeOffline={home.offline}>
        <div ref={pageRef} className="ade-cto-page" style={{ "--cto-accent": accent } as React.CSSProperties} data-testid="bot-page" data-bot-id={botId} data-tone={frame ? scoutWindow.tone : undefined}>
          <div className="ade-cto-main">
            {frame ? (
              <PopoutHeader
                frame={frame}
                title={bot.name}
                status={statusPhrase}
                leading={popoutFace}
                bar={scoutBar}
              >
                {cloudPill}
                <ScoutScreenPill scout={scoutWindow} />
              </PopoutHeader>
            ) : <BotHeaderPill
              bot={bot}
              home={home}
              scoutWindow={scoutWindow}
              cloudPill={cloudPill}
              statusPhrase={statusPhrase}
              avatarState={avatarState}
              playKey={oneShot.key}
              born={born}
              panelOpen={panelShown}
              settingsOpen={settings}
              onTogglePanel={() => {
                if (settings) navigate(botPath(botId));
                setPanelOpen(!panelShown);
              }}
              onOpenSettings={() => navigate(settings ? botPath(botId) : botPath(botId, true))}
            />}
            {settings ? (
              <div className="ade-cto-settings">
                <BotSettings
                  bot={bot}
                  home={home}
                  bridge={bridge}
                  projectPin={bot.kind === "cto" && home.live ? projectPin : null}
                  sessionId={home.live ? sessionId : null}
                  liveSummary={liveSummary}
                  section={section}
                  onBack={() => navigate(botPath(botId))}
                />
              </div>
            ) : null}
            {!settings && signedOutId ? <CloudSignedOutBanner instanceId={signedOutId} phrase={`${bot.name}'s computer`} style={{ margin: "8px 12px 0", flexShrink: 0 }} /> : null}
            <div className="ade-cto-stage" hidden={settings}>
              <ToolHoldPinContext.Provider value={chatPin}>
                <ChatHostContext.Provider value={scoutWindow.host}>
                  <ScoutStartContext.Provider value={cloudStart ?? textWake}>{stage}</ScoutStartContext.Provider>
                </ChatHostContext.Provider>
              </ToolHoldPinContext.Provider>
            </div>
          </div>
          {panelShown && docked ? panel(false) : null}
          {panelAvailable && !docked ? (
            <Dialog
              open={panelOpen}
              onOpenChange={setPanelOpen}
              placement="right"
              width={openTool ? 760 : 360}
              hideHeader
              hideClose
              bodyPadding={false}
              bodyStyle={{ flex: 1 }}
              title={`${bot.name} profile`}
              testId="bot-side-sheet"
            >
              {panel(true)}
            </Dialog>
          ) : null}
          {choosingHome ? <BotMoveSheet bot={bot} onClose={() => setChoosingHome(false)} /> : null}
        </div>
      </CtoLookProvider>
    </CtoHomeBridgeProvider>
    </ScoutTextingAskContext.Provider>
  );
}

/** `useCtoLiveState`, read through this page's bridge (the provider sits below this hook's caller). */
function useCtoLiveStateUnder(bridge: ReturnType<typeof createBotCtoBridge> | null, sessionId: string | null) {
  return useCtoLiveState(sessionId, null, Boolean(bridge && sessionId), bridge);
}

/** One of the person's own computers this window can't reach: off, or on and only not connected here. */
function BotOfflineCard({ bot, home, awake, callWaiting }: { bot: BotSummary; home: BotHomeView; awake: AdeAccountMachine | null; callWaiting: boolean }) {
  const [connecting, setConnecting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  if (!awake) {
    return (
      <CtoStateCard
        look={bot.look}
        name={bot.name}
        avatar="asleep"
        status={callWaiting ? "Machine offline. Your call waits for it." : "Machine offline"}
        statusHint={`${bot.name} lives on ${home.label}. It answers once that computer is back.`}
      />
    );
  }
  const connect = () => {
    setConnecting(true);
    setError(null);
    // Connected, the page opens the chat by itself.
    void connectMachine(awake.machineKey)
      .catch((err) => setError(ipcErrorMessage(err)))
      .finally(() => setConnecting(false));
  };
  return (
    <CtoStateCard
      look={bot.look}
      name={bot.name}
      avatar="asleep"
      status={connecting
        ? callWaiting ? "Connecting… Your call starts next." : "Connecting…"
        : callWaiting ? "Not connected. Connect to start your call." : "Not connected"}
      statusHint={`${bot.name} lives on ${home.label}. That computer is on, but it isn't connected here.`}
      detail={error ?? undefined}
      action={connecting ? undefined : { label: "Connect", onClick: connect }}
    />
  );
}

/**
 * The header: a centred pill with the scout's live avatar (its signature move
 * when the page opens and when pointed at), its name and one status phrase;
 * the panel toggle and settings on the right.
 */
function BotHeaderPill({
  bot,
  home,
  scoutWindow,
  cloudPill,
  statusPhrase,
  avatarState,
  playKey,
  born,
  panelOpen,
  settingsOpen,
  onTogglePanel,
  onOpenSettings,
}: {
  bot: BotSummary;
  home: BotHomeView;
  scoutWindow: ScoutWindow;
  cloudPill: React.ReactNode;
  statusPhrase: string | null;
  avatarState: BotAvatarState;
  playKey: string;
  born: boolean;
  panelOpen: boolean;
  settingsOpen: boolean;
  onTogglePanel: () => void;
  onOpenSettings: () => void;
}) {
  return (
    <div className="ade-cto-header" data-pill-pane data-testid="bot-header">
      <div className="ade-cto-pill" aria-live="polite" title={statusPhrase ? `${bot.name}, ${statusPhrase.toLowerCase()}` : bot.name}>
        <BotAvatar
          look={bot.look}
          size={28}
          state={avatarState}
          playKey={playKey}
          entrance={born ? "birth" : null}
          offline={home.offline}
          hoverPlays
          playbackGroup="bot-header"
        />
        <span className="ade-cto-pill-name">{bot.name}</span>
        {statusPhrase ? (
          <>
            <span className="ade-cto-pill-sep" aria-hidden>·</span>
            <span className="ade-cto-pill-status">{statusPhrase}</span>
          </>
        ) : null}
      </div>
      <div className="ade-cto-header-actions">
        {cloudPill}
        <ScoutHeaderControls scout={scoutWindow} />
        <button
          type="button"
          className="kit-icon-btn ade-cto-header-btn"
          aria-pressed={panelOpen}
          aria-label={panelOpen ? "Hide panel" : "Show panel"}
          title={panelOpen ? "Hide panel" : "Show panel"}
          onClick={onTogglePanel}
        >
          <SidebarSimple size={14} weight={panelOpen ? "fill" : "regular"} style={{ transform: "scaleX(-1)" }} />
        </button>
        <button
          type="button"
          className="kit-icon-btn ade-cto-header-btn"
          aria-pressed={settingsOpen}
          aria-label={`${bot.name} settings`}
          title={settingsOpen ? "Back to chat" : "Settings"}
          onClick={onOpenSettings}
          data-testid="bot-settings-button"
        >
          <GearSix size={14} weight={settingsOpen ? "fill" : "regular"} />
        </button>
      </div>
    </div>
  );
}
