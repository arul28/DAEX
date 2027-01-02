import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { DEFAULT_API_CREDENTIAL_ID } from "../../../shared/types/apiCredentials";
import { useNavigate } from "react-router-dom";
import type {
  AgentChatCopilotAutoTier,
  AgentChatCopilotContextTier,
  AgentChatSession,
  AgentChatSessionSummary,
  ChatSurfacePresentation,
  CtoAvatarState,
  CtoIdentity,
  CtoSnapshot,
} from "../../../shared/types";
import { captureError } from "../../../shared/sentry/capture";
import { isRemoteMachineAwayError } from "../../../shared/runtimeErrors";
import { isExpectedOutcome } from "../../../shared/sentry/expectedFailure";
import type { AgentChatFallbackChainView } from "../../../shared/chatFallbackChain";
import { AgentChatPane, type AgentChatPaneComposerHandle } from "../chat/AgentChatPane";
import { openWorkDraftFromScout, StartModeSwitch } from "../work/StartModeSwitch";
import { switchStartModePage, useStartModeArrival } from "../work/startModeCarry";
import type { ComposerMachineChipAction } from "../chat/AgentChatComposer";
import { useChatMachineLanes } from "../chat/ChatRuntimeScope";
import { selectActiveProjectStateKey, useAppStore } from "../../state/appStore";
import { reuseStructurallyEqualValue } from "../../lib/stableIdentity";
import { noteCloudPersonStart } from "../../state/cloudAdsSent";
import { pinKey } from "../../state/pinKey";
import { useStableBinding } from "../../state/laneMachineRouting";
import { usePinTargetsTab } from "../../state/crossMachineLanes";
import { Dialog } from "../ui/dialog";
import { TechnicalDetailsFold } from "../app/errorSurfaceKit";
import { writeStoredProjectRouteForProject } from "../app/projectRouteStorage";
import { CtoHomeChooser } from "./CtoHomeChooser";
import { ctoHomeCandidates } from "./ctoHomeMachine";
import { useAdeCloudLaneComputers } from "../../state/adeCloudLaneIndex";
import { useCtoHome } from "./useCtoHome";
import { CtoSettingsPage, type CtoIdentityPatch, type CtoSettingsSection } from "./CtoSettingsPage";
import { resolveModelSelection, useCtoModelOptions } from "./useCtoModelOptions";
import { CtoAvatar, deriveCtoAvatarState, useCtoAvatarState } from "./avatar/CtoAvatar";
import { resolveCtoAvatarLook } from "./avatar/ctoAvatarLook";
import { CtoLookProvider, ctoLookAccent, rememberCtoLook, type CtoDrawnLook } from "./ctoLook";
import { updateBotRecord, useCtoBot } from "../bots/avatar/botLookRegistry";
import { useScoutWorkspaceSettings } from "../bots/botSettingsSections";
import { ScoutTextingAskContext } from "../bots/scoutTexts";
import { scoutRoute, useMainScout } from "../bots/useMainScout";
import { ProjectScoutSetup } from "../bots/ProjectScoutSetup";
import { useBotsLoad } from "../../state/botsStore";
import type { BotSummary } from "../../../shared/types/bots";
import { DEFAULT_CTO_AVATAR_LOOK, foldCtoPreferenceProvider } from "../../../shared/types/cto";
import { CtoHeader } from "./CtoHeader";
import { CtoSidePanel, type CtoPanelTab } from "./CtoSidePanel";
import { CtoWelcome } from "./CtoWelcome";
import { useCtoLiveState } from "./useCtoLiveState";
import { useCtoActivityData } from "./useCtoActivityData";
import { CtoWaitingOnYou } from "./CtoWaitingOnYou";
import { useCtoNeedOpener } from "./useCtoNeedOpener";
import {
  ctoPageStage,
  ctoPageStatusPhrase,
  resolveCtoPrimaryLaneId,
} from "./ctoSessionViewState";
import { useCtoCloudHome } from "./useCtoCloudHome";
import { useCloudMachines } from "../remoteTargets/useCloudMachines";
import { useCloudLanePendingPower } from "../cloudLane/cloudLanePendingPower";
import { signInCloudComputerAgain } from "../cloudLane/cloudSignInAgain";
import { CLOUD_COMPUTER_SIGNED_OUT_SENTENCE, CLOUD_COMPUTER_SIGN_IN_LABEL } from "../../../shared/cloudMac";
import { showToast } from "../app/toast/toastStore";
import type { CtoAdoptAccountCopyResult } from "../../../shared/ctoAccountCopy";
import { CtoGreeting } from "./CtoGreeting";
import { CtoAccountCopyView } from "./CtoAccountCopyView";
import { useBotHome, useSlowWaitHint } from "../bots/botHome";
import { ChatHostContext } from "../popout/popoutChats";
import { ScoutHeaderControls, useScoutWindow } from "../popout/ScoutWindowControls";
import "./ctoPage.css";
import { BRAND } from "../../../shared/brand";
import type { PopoutTarget } from "../../../shared/popout";
import { useMachineLaneListFollowsLifecycle } from "../../hooks/useLaneListInvalidation";
import { useGatedReadEffect } from "../app/pageReadGate";

/** At most one short retry for non-timeout startup races; timeouts and expected refusals surface immediately. */
const MAX_WAKING_RETRIES = 1;

/** Says what came along when the CTO moved and its new home restored it from the account copy. */
function announceCtoMove(adopted: CtoAdoptAccountCopyResult | null): void {
  if (!adopted?.restored) return;
  showToast({
    id: "cto-home-moved",
    tone: "success",
    title: `Moved from ${adopted.fromName ?? "the old machine"}`,
    message: "Notes, routines and recent chat came along.",
    durationMs: 6_000,
  });
}
/** How long the welcome stays up after a pick, so the avatar's wake-up plays. */
const WELCOME_WAKE_MS = 1_400;

// The CTO is a single project-level thread on its home machine. The cache keeps
// it warm across tab switches so re-entry is instant. Keyed by project tab AND
// home machine: a session read from one machine must never be shown (or written
// to) as another machine's CTO after the home moves or the tab changes.
const ctoPrimarySessions = new Map<string, AgentChatSession>();

/**
 * Reads the home machine's cross-machine capability off its CTO snapshot
 * (`capabilities.crossMachine`, set by the brain).
 *
 * The field is new, so an older home machine's snapshot lacks it entirely.
 * Absent is read as "no": that build cannot reach other machines.
 */
function readCrossMachineCapability(snapshot: Pick<CtoSnapshot, "capabilities"> | null | undefined): boolean {
  return snapshot?.capabilities?.crossMachine === true;
}

export function CtoPage({ active = true, warm = false }: { active?: boolean; warm?: boolean } = {}) {
  const scopeKey = useAppStore(selectActiveProjectStateKey);
  const { scout, ctoDeleted } = useMainScout();
  const { load } = useBotsLoad();
  if (scout?.kind === "bot") return <MainBotRedirect scout={scout} active={active} />;
  if (scout?.kind === "cto") return <CtoThreadPage active={active} warm={warm} />;
  // Signed out or a build without account scouts: fall back to the local project CTO.
  if (load === "unavailable" || !window.ade?.bots) return <CtoThreadPage active={active} warm={warm} />;
  if (load === "ready") return <ProjectScoutSetup key={scopeKey ?? ""} active={active} ctoDeleted={ctoDeleted} />;
  // Registry still loading: never warm-mount the legacy CTO session prematurely.
  if (!active) return null;
  return <CtoStateCard look={DEFAULT_CTO_AVATAR_LOOK} name={BRAND.BOTS_NAME} avatar="thinking" status="Opening…" />;
}

/** This project's main scout lives on `/bots/<id>`: open it when `/cto` is active. */
function MainBotRedirect({ scout, active }: { scout: BotSummary; active: boolean }) {
  const navigate = useNavigate();
  const routeBindingKey = useAppStore((state) => state.projectBinding?.key ?? (state.project?.rootPath ? `local:${state.project.rootPath}` : null));
  const projectRootPath = useAppStore((state) => state.project?.rootPath ?? null);
  useEffect(() => {
    if (!active) return;
    writeStoredProjectRouteForProject(routeBindingKey, projectRootPath, "/work");
    navigate(scoutRoute(scout.id), { replace: true });
  }, [active, navigate, projectRootPath, routeBindingKey, scout.id]);
  if (!active) return null;
  return (
    <CtoStateCard
      look={scout.look}
      name={scout.name}
      avatar="idle"
      status={`This project's main ${BRAND.BOT_NOUN}`}
      action={{ label: `Open ${scout.name}`, onClick: () => navigate(scoutRoute(scout.id)) }}
    />
  );
}

function CtoThreadPage({ active, warm }: { active: boolean; warm: boolean }) {
  const navigate = useNavigate();
  const setWorkViewState = useAppStore((state) => state.setWorkViewState);
  const pageRootRef = useRef<HTMLDivElement | null>(null);
  const boxRef = useRef<AgentChatPaneComposerHandle | null>(null);
  const scopeKey = useAppStore(selectActiveProjectStateKey);
  useStartModeArrival(scopeKey, "scout", active, pageRootRef, boxRef);
  const ctoHome = useCtoHome(active || warm, !active);
  const cloudIndex = useAdeCloudLaneComputers();
  /** Every CTO call carries this. Null until the home is reachable: call nothing then. */
  // Held by its key, so a rebuilt pin for the same machine restarts nothing.
  const ctoPin = useStableBinding(ctoHome.status === "ready" ? ctoHome.pin : null);
  const homeReady = ctoPin != null;
  const pinTargetsTab = usePinTargetsTab(ctoPin);
  // A home on another machine: the lanes the CTO makes there reach the
  // sidebar now, not on the union's slow lane cadence. The tab's own copy is
  // followed for every page in `ProjectRouteContent`.
  useMachineLaneListFollowsLifecycle({ active: active && !pinTargetsTab, pin: ctoPin });
  const sessionCacheKey = `${scopeKey ?? ""}|${pinKey(ctoPin)}`;
  // The home machine's lanes, not the tab's: the CTO's primary lane is there.
  const lanes = useChatMachineLanes(ctoPin);
  const [chooserOpen, setChooserOpen] = useState(false);
  const onCloudChosen = useCallback(({ adopted }: { adopted: CtoAdoptAccountCopyResult | null }) => {
    setChooserOpen(false);
    announceCtoMove(adopted);
  }, []);
  const cloudHome = useCtoCloudHome({
    active,
    origin: ctoHome.origin,
    machines: ctoHome.machines,
    choose: ctoHome.choose,
    onChosen: onCloudChosen,
  });
  // The home's ADE Cloud computer, read only while it is away: asleep, or
  // deleted by the idle cleanup (then a new one is made from the account copy).
  const awayCloudInstanceId = ctoHome.status === "offline" ? ctoHome.cloudInstanceId : null;
  const cloudMachines = useCloudMachines(active && awayCloudInstanceId != null);
  const awayCloudMachine = awayCloudInstanceId
    ? cloudMachines.result?.machines.find((machine) => machine.instanceId === awayCloudInstanceId) ?? null
    : null;
  const awayCloudGone = awayCloudInstanceId != null
    && cloudMachines.result?.state === "ok"
    && (!awayCloudMachine || awayCloudMachine.state === "deleting");
  const awayCloudSignedOutId = awayCloudMachine?.signedOut ? awayCloudInstanceId : null;
  const awayCloudSigningIn = useCloudLanePendingPower(awayCloudSignedOutId) === "waking";
  const [waking, setWaking] = useState(false);
  const wakeCloudHome = useCallback(async (justSignedIn = false) => {
    if (!awayCloudInstanceId) return;
    setWaking(true);
    try {
      // The person's own Wake: Pricing v3 counts it as use (at most 1.5 s, never fails the wake).
      if (!justSignedIn) await noteCloudPersonStart(awayCloudInstanceId);
      // A paired computer wakes by connecting; one this app has no
      // connection to yet is woken through ADE Cloud.
      const target = ctoHome.home && !ctoHome.home.isThisMachine ? ctoHome.home.machineId : null;
      if (target && window.ade?.remoteRuntime?.connect) await window.ade.remoteRuntime.connect(target);
      else await window.ade?.cloud?.machineAction?.({ instanceId: awayCloudInstanceId, action: "wake" });
    } catch (err) {
      showToast({
        id: "cto-home-wake-failed",
        tone: "error",
        title: "Couldn't wake the computer",
        message: err instanceof Error ? err.message : undefined,
      });
    } finally {
      setWaking(false);
      cloudMachines.refresh();
    }
  }, [awayCloudInstanceId, cloudMachines, ctoHome.home]);
  /**
   * Whether the home machine's ADE can reach the account's other machines.
   * Null until its snapshot answers; false for a build that predates it.
   */
  const [homeCrossMachine, setHomeCrossMachine] = useState<boolean | null>(null);
  /** The CTO the page is showing now; a read answered for another is dropped. */
  const lastCacheKeyRef = useRef(sessionCacheKey);
  /**
   * Bumped by every write this page makes to the CTO session (a chain save, a
   * model, account or Fast change, at its start and at its answer): a session
   * read started before one is older than what the page shows, and is dropped.
   */
  const sessionWriteVersionRef = useRef(0);
  const noteSessionWrite = useCallback(() => {
    sessionWriteVersionRef.current += 1;
  }, []);
  const isCurrentCto = useCallback((key: string) => lastCacheKeyRef.current === key, []);
  /**
   * A session a write from this page answered for the CTO under `key`: cached
   * for that key, shown only while the page still shows that CTO. False when
   * the CTO moved home meanwhile.
   */
  const applyWrittenSession = useCallback((key: string, next: AgentChatSession): boolean => {
    ctoPrimarySessions.set(key, next);
    if (!isCurrentCto(key)) return false;
    noteSessionWrite();
    setSession(next);
    return true;
  }, [isCurrentCto, noteSessionWrite]);

  const [session, setSession] = useState<AgentChatSession | null>(() => ctoPrimarySessions.get(sessionCacheKey) ?? null);
  const [summaryError, setSummaryError] = useState<string | null>(null);
  const [sessionError, setSessionError] = useState<string | null>(null);
  const error = sessionError ?? summaryError;
  // Bumped by "Try again" on the failure pane; re-runs both state and session
  // wakes from a clean retry budget instead of leaving the user stranded.
  const [wakeAttempt, setWakeAttempt] = useState(0);
  const [ctoIdentity, setCtoIdentity] = useState<CtoIdentity | null>(null);
  const ctoIdentityRef = useRef(ctoIdentity);
  ctoIdentityRef.current = ctoIdentity;
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsSection, setSettingsSection] = useState<string>("general");
  const [switchingModel, setSwitchingModel] = useState(false);
  /** A model was just picked from the welcome: hold it while the avatar wakes. */
  const [welcomeWaking, setWelcomeWaking] = useState(false);
  /** The panel lies over the page: beside it, the prompt box would move off the switch's line. */
  const [panelOpen, setPanelOpen] = useState(false);
  const [panelTab, setPanelTab] = useState<CtoPanelTab>("activity");
  const wakingRetriesRef = useRef(0);

  // Model options are only shown on the active welcome/settings views, never while warm in the background.
  const { availableModelIds, loadingModels, awaitingToolFamilies, reloadModels, openProviderSettings } = useCtoModelOptions(active ? ctoPin : null);

  const primaryLaneId = useMemo(() => resolveCtoPrimaryLaneId(lanes), [lanes]);

  // While no home answers, the account copy's saved name (`CtoAccountCopyView`).
  const [copyName, setCopyName] = useState<string | null>(null);
  // The CTO carried over to a scout: its name and animal look, from the
  // account's scout registry, so a rename or a new look made anywhere (the
  // Scouts tab, the phone) shows here at once. Until it has one (an older
  // build, not carried over yet) the home's identity and shape look draw.
  const ctoBot = useCtoBot(ctoHome.origin);
  const closeSettings = useCallback(() => setSettingsOpen(false), []);
  /** Closes settings and opens the home chooser (Move, the home row). */
  const openHomeChooser = useCallback(() => {
    setSettingsOpen(false);
    setChooserOpen(true);
  }, []);
  const ctoScoutSettings = useScoutWorkspaceSettings(ctoBot, active && settingsOpen, closeSettings, openHomeChooser);
  const ctoDisplayName = ctoBot?.name?.trim() || ctoIdentity?.name?.trim() || copyName || "CTO";
  const look = useMemo(() => resolveCtoAvatarLook(ctoIdentity?.avatar ?? null), [ctoIdentity?.avatar]);
  const botLook = ctoBot?.look ?? null;
  const drawnLook = useMemo<CtoDrawnLook>(
    () => botLook ?? look,
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed on the look's values
    [botLook?.animal, botLook?.color, look],
  );
  const accent = ctoLookAccent(drawnLook);
  const homeOnCloud = ctoHome.cloudInstanceId != null || ctoBot?.home?.kind === "cloud";

  // The start switch's CTO entry wears the same look, from the first frame next launch.
  useEffect(() => {
    if (active && ctoIdentity) rememberCtoLook(scopeKey, look, botLook);
  }, [active, ctoIdentity, look, botLook, scopeKey]);

  useEffect(() => {
    if (!active) setPanelOpen(false);
  }, [active, scopeKey]);

  const currentModelId = session?.modelId
    ?? ctoIdentity?.modelPreferences?.modelId
    ?? "";
  const currentReasoningEffort = session?.reasoningEffort
    ?? ctoIdentity?.modelPreferences?.reasoningEffort
    ?? null;
  const currentFastMode = session?.fastMode === true;
  // Null preferences mean nobody has picked a model the CTO can actually run
  // on. The welcome takes the thread's place until one is chosen — the session
  // itself is untouched, so a pick resumes the same thread rather than a new one.
  const needsModelPick = Boolean(ctoIdentity) && !ctoIdentity?.modelPreferences;
  // A null identity means the snapshot has not landed yet — it is not a CTO
  // that happens to have a model. Waking on it would materialize the session
  // ahead of the picker, which is the one thing the pick gate exists to stop.
  const identityLoaded = Boolean(ctoIdentity);

  /* ── Data loading ── */

  const ctoPinRef = useRef(ctoPin);
  ctoPinRef.current = ctoPin;
  const ctoPinKey = ctoPin?.key ?? null;

  const loadSummary = useCallback(async (signal?: { cancelled: boolean }) => {
    const pin = ctoPinRef.current;
    const ctoApi = window.ade?.cto;
    if (!ctoApi || !pin) return;
    const key = sessionCacheKey;
    const run = async (attemptIndex: number): Promise<void> => {
      try {
        const snapshot = await ctoApi.getState({}, pin);
        if (signal?.cancelled || !isCurrentCto(key)) return;
        setCtoIdentity((prev) => reuseStructurallyEqualValue(snapshot.identity, prev));
        setHomeCrossMachine(readCrossMachineCapability(snapshot));
        setSummaryError(null);
      } catch (err) {
        if (signal?.cancelled || !isCurrentCto(key)) return;
        const failFast = isRemoteMachineAwayError(err) || isExpectedOutcome(err);
        if (!failFast && attemptIndex < MAX_WAKING_RETRIES) {
          await new Promise((resolve) => setTimeout(resolve, 800));
          if (signal?.cancelled || !isCurrentCto(key)) return;
          return run(attemptIndex + 1);
        }
        // Without an identity the session effect never runs (`!identityLoaded`),
        // so swallowing this error would strand the page on "Waking up…" forever.
        if (!ctoIdentityRef.current) setSummaryError(err instanceof Error ? err.message : String(err));
      }
    };
    await run(0);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- isCurrentCto and ctoPinRef read refs; keyed on ctoPinKey
  }, [ctoPinKey, sessionCacheKey]);

  // A different home (or tab) is a different CTO. Drop everything read from
  // the previous one before anything reads from the new one.
  useEffect(() => {
    if (lastCacheKeyRef.current === sessionCacheKey) return;
    lastCacheKeyRef.current = sessionCacheKey;
    setSession(ctoPrimarySessions.get(sessionCacheKey) ?? null);
    setCtoIdentity(null);
    setHomeCrossMachine(null);
    setSummaryError(null);
    setSessionError(null);
    setWelcomeWaking(false);
    wakingRetriesRef.current = 0;
  }, [sessionCacheKey]);

  // Opening settings re-reads the identity: the phone, the CLI or a usage-limit
  // move may have changed the model or account since this page loaded.
  // The session too: a chain saved from the composer, or a move down the
  // chain, since this page read it (the settings page's chain and its
  // "Change the main model?" check read it).
  /**
   * Reads the whole session again in the background. Dropped when the page
   * moved to another CTO, or wrote the session, while the read ran.
   */
  const rereadSession = useCallback((key: string, pin: NonNullable<typeof ctoPin>) => {
    const ctoApi = window.ade?.cto;
    if (!ctoApi) return;
    const writeVersion = sessionWriteVersionRef.current;
    void ctoApi.ensureSession({}, pin)
      .then((next) => {
        if (!isCurrentCto(key) || sessionWriteVersionRef.current !== writeVersion) return;
        ctoPrimarySessions.set(key, next);
        setSession(next);
      })
      .catch((err: unknown) => {
        console.warn("[cto] session re-read failed", err);
      });
  }, [isCurrentCto]);

  useGatedReadEffect(() => {
    const signal = { cancelled: false };
    void loadSummary(signal);
    if (!settingsOpen || !ctoPin || !ctoPrimarySessions.has(sessionCacheKey)) {
      return () => { signal.cancelled = true; };
    }
    rereadSession(sessionCacheKey, ctoPin);
    return () => { signal.cancelled = true; };
  }, [ctoPin?.key, loadSummary, rereadSession, sessionCacheKey, settingsOpen, wakeAttempt], active, Boolean(ctoPin));

  // The CTO keeps the person's clock: routines and "now" use this zone even
  // when it lives on a computer in another one (ADE Cloud runs on UTC). Written
  // only when it differs, so opening the page costs nothing on a match.
  const storedTimeZone = ctoIdentity?.timeZone ?? null;
  useEffect(() => {
    if (!active || !identityLoaded || !ctoPin || !window.ade?.cto) return;
    let zone: string | null = null;
    try {
      zone = Intl.DateTimeFormat().resolvedOptions().timeZone || null;
    } catch {
      zone = null;
    }
    if (!zone || zone === storedTimeZone) return;
    const key = sessionCacheKey;
    void window.ade.cto.updateIdentity({ patch: { timeZone: zone } }, ctoPin)
      .then((snapshot) => {
        if (isCurrentCto(key)) setCtoIdentity(snapshot.identity);
      })
      .catch(() => {});
    // eslint-disable-next-line react-hooks/exhaustive-deps -- isCurrentCto reads a ref; keyed on the pin's key
  }, [active, identityLoaded, ctoPin?.key, storedTimeZone, sessionCacheKey]);

  // Ensure the persistent session. Re-runs when the primary lane hydrates (D6
  // race) so a slow lanes store shows the waking state, never an error card.
  // Gated so a quick project switch back within PARKED_FRESH_MS makes no IPC call,
  // and any pending retry timer is cancelled the moment the page is parked.
  const stopEnsureRetryRef = useRef<(() => void) | null>(null);
  useEffect(() => {
    if (!active) stopEnsureRetryRef.current?.();
  }, [active]);
  useGatedReadEffect((read) => {
    const pin = ctoPinRef.current;
    const ctoApi = window.ade?.cto;
    if (!ctoApi || !pin) return undefined;
    if (!identityLoaded || needsModelPick || !primaryLaneId) return undefined;

    let cancelled = false;
    let retryTimer: ReturnType<typeof setTimeout> | null = null;
    const stopRetry = () => {
      if (!retryTimer) return;
      clearTimeout(retryTimer);
      retryTimer = null;
      // Mark stood-down so returning to this kept page resumes the ensure.
      read.stillShown();
    };
    stopEnsureRetryRef.current = stopRetry;

    const cached = ctoPrimarySessions.get(sessionCacheKey);
    if (cached) {
      setSession((prev) => (prev === cached ? prev : cached));
    }
    setSessionError(null);

    const attempt = () => {
      if (cancelled || !read.stillShown()) return;
      // A write from this page while the ensure ran answered a newer session.
      const writeVersion = sessionWriteVersionRef.current;
      void ctoApi.ensureSession({}, pin)
        .then((next) => {
          if (cancelled || sessionWriteVersionRef.current !== writeVersion) return;
          ctoPrimarySessions.set(sessionCacheKey, next);
          wakingRetriesRef.current = 0;
          setSessionError(null);
          setSession((prev) => (prev && JSON.stringify(prev) === JSON.stringify(next) ? prev : next));
        })
        .catch((err) => {
          if (cancelled || !read.stillShown()) return;
          const failFast = isRemoteMachineAwayError(err) || isExpectedOutcome(err);
          if (!failFast && wakingRetriesRef.current < MAX_WAKING_RETRIES) {
            wakingRetriesRef.current += 1;
            retryTimer = setTimeout(() => {
              retryTimer = null;
              attempt();
            }, 800);
          } else {
            setSessionError(err instanceof Error ? err.message : String(err));
          }
        });
    };
    attempt();

    return () => {
      cancelled = true;
      if (stopEnsureRetryRef.current === stopRetry) stopEnsureRetryRef.current = null;
      if (retryTimer) clearTimeout(retryTimer);
    };
  }, [ctoPinKey, identityLoaded, needsModelPick, primaryLaneId, sessionCacheKey, wakeAttempt], active, Boolean(ctoPinKey && identityLoaded && !needsModelPick && primaryLaneId));

  // The welcome's wake-up plays once, then the thread takes the page.
  useEffect(() => {
    if (!welcomeWaking) return;
    const timer = setTimeout(() => setWelcomeWaking(false), WELCOME_WAKE_MS);
    return () => clearTimeout(timer);
  }, [welcomeWaking]);

  /* ── Callbacks ── */

  /**
   * The session as the home has it now, after a write; null when the CTO
   * moved home meanwhile. Another write from this page while it read (a
   * chain save during an account change) is newer: the answer is returned
   * but not shown.
   */
  const refreshSession = useCallback(async () => {
    if (!window.ade?.cto || !primaryLaneId || !ctoPin) return null;
    const key = sessionCacheKey;
    const writeVersion = sessionWriteVersionRef.current;
    const next = await window.ade.cto.ensureSession({}, ctoPin);
    if (!isCurrentCto(key)) return null;
    if (sessionWriteVersionRef.current !== writeVersion) return next;
    return applyWrittenSession(key, next) ? next : null;
  }, [applyWrittenSession, ctoPin, isCurrentCto, primaryLaneId, sessionCacheKey]);

  /**
   * Settings owns model selection for the CTO.
   *
   * The identity preference is the DURABLE record of the choice, and it is
   * written every time — with a live session as well as without one. Leaving it
   * to `updateSession` to persist on the way through does not hold: the page
   * shows the live session's model, so a preference that silently stayed behind
   * is invisible until the next fresh thread is created on a smaller model at a
   * lower reasoning tier than the one on screen.
   *
   * Preference first, session second, so a failure between them leaves the
   * durable record holding what the user picked rather than what they replaced.
   */
  const handleModelChange = useCallback(async (modelId: string, reasoningEffort: string | null, useKey?: boolean) => {
    if (!window.ade?.cto || switchingModel || !ctoPin) return false;
    const current = ctoIdentity?.modelPreferences ?? null;
    const currentPresetId = current?.presetId?.trim() || null;
    const currentCredentialId = !currentPresetId ? (current?.credentialId?.trim() || null) : null;
    const sameStoredModel = Boolean(
      current
      && (
        (current.modelId && current.modelId === modelId)
        || (!current.modelId && current.model === modelId)
      ),
    );
    const resolvedSelection = resolveModelSelection(modelId, reasoningEffort);
    // Custom provider presets and API-key credentials may run custom model
    // slugs not in the static catalog; a reasoning-only edit keeps the active
    // route intact.
    const selection = resolvedSelection ?? (
      sameStoredModel && current && (currentPresetId || currentCredentialId)
        ? {
            provider: current.provider,
            model: current.model,
            modelId: current.modelId ?? modelId,
            reasoningEffort: reasoningEffort ?? null,
            supportsFastMode: false,
          }
        : null
    );
    if (!selection) return false;
    const sameResolvedModel = Boolean(
      current
      && (
        sameStoredModel
        || (current.modelId && current.modelId === selection.modelId)
      ),
    );
    const preservePresetId = sameResolvedModel && currentPresetId ? currentPresetId : null;
    const preserveCredentialId = useKey !== undefined ? (useKey ? DEFAULT_API_CREDENTIAL_ID : null) : !preservePresetId
      && sameResolvedModel
      && currentCredentialId
      && foldCtoPreferenceProvider(current?.provider) === foldCtoPreferenceProvider(selection.provider)
      ? currentCredentialId
      : null;
    // Fast mode is a property of the model, not of the picker: carrying a true
    // onto a model that has no fast tier asks the chat service for a mode that
    // does not exist there.
    const nextFastMode = currentFastMode && selection.supportsFastMode;
    // A home change mid-save must not write this home's answers onto the new one.
    const key = sessionCacheKey;
    // A session read already in flight predates this change: it must not
    // bring back the model (or the chain) this change replaces.
    noteSessionWrite();
    setSwitchingModel(true);
    setSessionError(null);
    try {
      const saved = await window.ade.cto.updateIdentity({
        patch: {
          modelPreferences: {
            provider: preservePresetId && current ? current.provider : selection.provider,
            model: preservePresetId && current ? current.model : selection.model,
            modelId: selection.modelId,
            reasoningEffort: selection.reasoningEffort,
            ...(preservePresetId ? { presetId: preservePresetId } : {}),
            ...(preserveCredentialId ? { credentialId: preserveCredentialId } : {}),
          },
        },
      }, ctoPin);
      if (!isCurrentCto(key)) return false;
      if (useKey !== undefined) {
        setCtoIdentity(saved.identity);
        await refreshSession();
        return isCurrentCto(key);
      }
      // On a fallback step, a thinking-level change of the main model is
      // saved for when the chain brings the thread back; moving the thread to
      // the main model now would be a model change, which removes the chain.
      // Read where the chain is now: this page's copy of the session can be older.
      const sameMain = selection.modelId === ctoIdentity?.modelPreferences?.modelId;
      const keepsChainStep = sameMain && Boolean(session && window.ade.agentChat.getFallbackChain
        ? await window.ade.agentChat.getFallbackChain({ sessionId: session.id }, ctoPin)
          .then((view) => view.fallbackChainState?.origin)
          // Unknown: this page's copy may be stale, so the thread is left as
          // it is and only the preference is saved (the next ensure applies it).
          .catch(() => true)
        : session?.fallbackChainState?.origin);
      if (session && !keepsChainStep) {
        const sameSessionModel = selection.modelId === session.modelId
          || Boolean(preservePresetId && session.presetId === preservePresetId && selection.model === session.model)
          || Boolean(preserveCredentialId && session.credentialId === preserveCredentialId && selection.model === session.model);
        const modelUpdate = sameSessionModel
          ? { reasoningEffort: selection.reasoningEffort }
          : {};
        // The saved Copilot window and Fusion profile ride along, so "Switch
        // back" from a backup lands on the main pick's, not the backup's.
        const contextTier = saved.identity.modelPreferences?.copilotContextTier;
        const autoTier = saved.identity.modelPreferences?.copilotAutoTier;
        const routeTarget = preservePresetId
          ? { presetId: preservePresetId }
          : sameSessionModel && preserveCredentialId
            ? {}
            : { modelId: selection.modelId };
        const updated = await window.ade.agentChat.updateSession({
          sessionId: session.id,
          ...routeTarget,
          ...modelUpdate,
          fastMode: nextFastMode,
          ...(contextTier ? { copilotContextTier: contextTier } : {}),
          ...(autoTier ? { copilotAutoTier: autoTier } : {}),
        }, ctoPin);
        if (!applyWrittenSession(key, updated)) return false;
      } else {
        await refreshSession();
        if (!isCurrentCto(key)) return false;
      }
      setCtoIdentity(saved.identity);
      return true;
    } catch (err) {
      if (isCurrentCto(key)) setSessionError(err instanceof Error ? err.message : "Couldn't switch the model.");
      return false;
    } finally {
      setSwitchingModel(false);
    }
  }, [applyWrittenSession, ctoIdentity, ctoPin, currentFastMode, isCurrentCto, noteSessionWrite, refreshSession, session, sessionCacheKey, switchingModel]);

  /** The chain editor in settings saved: this page's copy of the CTO session shows it at once. */
  const handleFallbackChainSaved = useCallback((view: AgentChatFallbackChainView) => {
    noteSessionWrite();
    setSession((current) => {
      if (!current || current.id !== view.sessionId) return current;
      const next: AgentChatSession = {
        ...current,
        fallbackChain: view.fallbackChain,
        fallbackChainState: view.fallbackChainState ?? null,
      };
      ctoPrimarySessions.set(sessionCacheKey, next);
      return next;
    });
  }, [noteSessionWrite, sessionCacheKey]);

  /**
   * Settings read the chain live (before "Change the main model?"). A read is
   * not a save: it never drops a session read in flight. On the model this
   * page shows it updates the chain; on another one (the chain moved the
   * thread) only a whole session read keeps the model and the chain together.
   */
  const handleFallbackChainRead = useCallback((view: AgentChatFallbackChainView) => {
    const key = sessionCacheKey;
    const current = ctoPrimarySessions.get(key) ?? null;
    if (!current || current.id !== view.sessionId) return;
    if (current.provider === view.provider && (current.modelId ?? null) === view.modelId) {
      setSession((shown) => {
        if (!shown || shown.id !== view.sessionId) return shown;
        const next: AgentChatSession = { ...shown, fallbackChain: view.fallbackChain, fallbackChainState: view.fallbackChainState ?? null };
        ctoPrimarySessions.set(key, next);
        return next;
      });
      return;
    }
    if (ctoPin) rereadSession(key, ctoPin);
  }, [ctoPin, rereadSession, sessionCacheKey]);

  /**
   * Which account runs the main model (null: the provider's default). Saved
   * on the identity; the next ensure moves the thread there with its history.
   * While a turn runs the move waits for the next turn to start.
   */
  const handleAccountChange = useCallback(async (instanceId: string | null) => {
    if (!window.ade?.cto || switchingModel || !ctoPin) return;
    const current = ctoIdentity?.modelPreferences;
    if (!current) return;
    const key = sessionCacheKey;
    noteSessionWrite();
    setSwitchingModel(true);
    setSessionError(null);
    try {
      const { instanceId: _previous, ...rest } = current;
      const saved = await window.ade.cto.updateIdentity({
        patch: { modelPreferences: instanceId ? { ...rest, instanceId } : { ...rest, instanceId: null } },
      }, ctoPin);
      if (!isCurrentCto(key)) return;
      await refreshSession();
      if (!isCurrentCto(key)) return;
      setCtoIdentity(saved.identity);
    } catch (err) {
      if (isCurrentCto(key)) setSessionError(err instanceof Error ? err.message : "Couldn't switch the account.");
    } finally {
      setSwitchingModel(false);
    }
  }, [ctoIdentity, ctoPin, isCurrentCto, noteSessionWrite, refreshSession, sessionCacheKey, switchingModel]);

  /**
   * A Copilot setting of the main model (its context window, or Auto's Fusion
   * profile). Saved on the identity first (the next fresh thread and the
   * return from a backup read it there), then applied to the thread when the
   * thread is on the main model. On a backup the thread keeps the backup's
   * until it returns.
   */
  const handleCopilotSettingChange = useCallback(async (
    change: { copilotContextTier: AgentChatCopilotContextTier } | { copilotAutoTier: AgentChatCopilotAutoTier },
    failureTitle: string,
  ) => {
    if (!window.ade?.cto || switchingModel || !ctoPin) return;
    const current = ctoIdentity?.modelPreferences;
    if (!current) return;
    // A home change mid-save must not write this home's answers onto the new one.
    const key = sessionCacheKey;
    // A session read already in flight predates this change.
    noteSessionWrite();
    setSwitchingModel(true);
    try {
      const saved = await window.ade.cto.updateIdentity({
        patch: { modelPreferences: { ...current, ...change } },
      }, ctoPin);
      if (!isCurrentCto(key)) return;
      setCtoIdentity(saved.identity);
      // On a backup the thread keeps the backup's settings until it returns.
      // This page's copy can be stale (the chain may have moved the thread
      // while the save ran), so ask where the thread is now; unknown counts
      // as moved, and the saved choice still applies on the next ensure.
      const onBackupNow = session && window.ade.agentChat.getFallbackChain
        ? await window.ade.agentChat.getFallbackChain({ sessionId: session.id }, ctoPin)
          .then((view) => Boolean(view.fallbackChainState?.origin))
          .catch(() => true)
        : Boolean(session?.fallbackChainState?.origin);
      if (!isCurrentCto(key)) return;
      if (session?.provider === "copilot" && !onBackupNow && (session.modelId ?? current.modelId) === current.modelId) {
        const updated = await window.ade.agentChat.updateSession({ sessionId: session.id, ...change }, ctoPin);
        applyWrittenSession(key, updated);
      }
    } catch (err) {
      // Settings cover the thread's error pane, so the failure is a toast.
      if (isCurrentCto(key)) {
        showToast({
          id: "cto-copilot-setting-failed",
          tone: "error",
          title: failureTitle,
          message: err instanceof Error ? err.message : undefined,
        });
      }
    } finally {
      setSwitchingModel(false);
    }
  }, [applyWrittenSession, ctoIdentity, ctoPin, isCurrentCto, noteSessionWrite, session, sessionCacheKey, switchingModel]);

  /** The welcome's pick: save the model, then let the avatar wake before the thread shows. */
  const handleWelcomePick = useCallback((modelId: string) => {
    void handleModelChange(modelId, currentReasoningEffort).then((ok) => {
      if (ok) setWelcomeWaking(true);
    });
  }, [currentReasoningEffort, handleModelChange]);

  /**
   * Save identity fields (name, look, personality, instructions, …).
   *
   * `updateIdentity` answers the whole snapshot, so the local copy is replaced
   * rather than patched — a merge here would drift from whatever the service
   * normalized on the way in.
   */
  const handleIdentityChange = useCallback(async (patch: CtoIdentityPatch) => {
    if (!window.ade?.cto || !ctoPin) throw new Error("Home machine unreachable");
    // Name and personality live in the scout registry too: every client reads them there.
    if (ctoBot) await updateBotRecord(ctoBot, { name: patch.name, personality: patch.personality });
    // Rejects on failure: the settings page says "Couldn't save" itself.
    const snapshot = await window.ade.cto.updateIdentity({ patch }, ctoPin);
    if (isCurrentCto(sessionCacheKey)) setCtoIdentity(snapshot.identity);
    // eslint-disable-next-line react-hooks/exhaustive-deps -- isCurrentCto reads a ref
  }, [ctoBot, ctoPin, sessionCacheKey]);

  const handleFastModeChange = useCallback(async (enabled: boolean) => {
    if (!window.ade?.cto || switchingModel || !ctoPin) return;
    const key = sessionCacheKey;
    noteSessionWrite();
    setSwitchingModel(true);
    setSessionError(null);
    try {
      const targetSession = session ?? await refreshSession();
      if (!isCurrentCto(key)) return;
      if (!targetSession) throw new Error("Still waking up");
      const updated = await window.ade.agentChat.updateSession({
        sessionId: targetSession.id,
        fastMode: enabled,
      }, ctoPin);
      applyWrittenSession(key, updated);
    } catch (err) {
      if (isCurrentCto(key)) setSessionError(err instanceof Error ? err.message : "Couldn't update Fast mode.");
    } finally {
      setSwitchingModel(false);
    }
  }, [applyWrittenSession, ctoPin, isCurrentCto, noteSessionWrite, refreshSession, session, sessionCacheKey, switchingModel]);

  // Behind the new-chat page (`warm`) the chat only gets read: opening a
  // session, or even the identity, writes on its machine and can start work.
  const savedSessionId = ctoBot?.status?.sessionId ?? null;
  const [saved, setSaved] = useState<{ key: string; summary: AgentChatSessionSummary } | null>(null);
  useEffect(() => {
    if (!warm || active || session || !savedSessionId || !ctoPin) return undefined;
    if (saved?.key === sessionCacheKey && saved.summary.sessionId === savedSessionId) return undefined;
    let cancelled = false;
    void window.ade?.agentChat?.getSummary?.({ sessionId: savedSessionId }, ctoPin)
      .then((summary) => {
        if (!cancelled && summary?.identityKey === "cto") setSaved({ key: sessionCacheKey, summary });
      })
      .catch((error: unknown) => {
        if (!cancelled) captureError(error, { level: "warning", handled: true, fingerprint: ["cto", "warm-summary"] });
      });
    return () => { cancelled = true; };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed on the pin's key
  }, [active, ctoPin?.key, saved?.key, saved?.summary.sessionId, savedSessionId, session, sessionCacheKey, warm]);

  const lockedSessionSummary = useMemo<AgentChatSessionSummary | null>(() => {
    if (!session) {
      return saved?.key === sessionCacheKey && saved.summary.sessionId === savedSessionId ? saved.summary : null;
    }
    return {
      sessionId: session.id,
      laneId: session.laneId,
      provider: session.provider,
      model: session.model,
      modelId: session.modelId,
      sessionProfile: session.sessionProfile,
      title: null,
      goal: null,
      reasoningEffort: session.reasoningEffort ?? null,
      fastMode: session.fastMode === true,
      executionMode: session.executionMode ?? null,
      identityKey: session.identityKey,
      capabilityMode: session.capabilityMode,
      status: session.status,
      startedAt: session.createdAt,
      endedAt: session.status === "ended" ? session.lastActivityAt : null,
      lastActivityAt: session.lastActivityAt,
      lastOutputPreview: null,
      summary: null,
      nextWakeAt: null,
      threadId: session.threadId,
    };
  }, [saved, savedSessionId, session, sessionCacheKey]);

  const presentation = useMemo<ChatSurfacePresentation>(() => ({
    mode: "standard",
    profile: "persistent_identity",
    title: ctoDisplayName,
    subtitle: "Your project's CTO",
    accentColor: accent,
    chips: [],
    showMcpStatus: false,
    assistantLabel: ctoDisplayName,
    messagePlaceholder: `Message ${ctoDisplayName}…`,
  }), [accent, ctoDisplayName]);

  /* ── Live state: avatar, status phrase, panel ── */

  const sessionReady = Boolean(lockedSessionSummary) && Boolean(primaryLaneId);
  const ctoSessionId = lockedSessionSummary?.sessionId ?? null;
  const live = useCtoLiveState(ctoSessionId, ctoPin, active);
  // A CTO that is not a Scout yet (an older home) pops out as the chat it is.
  const threadProvider = lockedSessionSummary?.provider ?? null;
  const threadTarget = useMemo<PopoutTarget | null>(
    () => (ctoSessionId && primaryLaneId && ctoPin
      ? { kind: "chat", sessionId: ctoSessionId, laneId: primaryLaneId, pin: ctoPin, provider: threadProvider, title: ctoDisplayName }
      : null),
    [ctoDisplayName, ctoPin, ctoSessionId, primaryLaneId, threadProvider],
  );
  // Its own window opens its chat at once, so it waits for the model pick too.
  const scoutWindow = useScoutWindow(needsModelPick ? null : ctoBot, useBotHome(ctoBot, active), needsModelPick ? null : threadTarget);
  const ctoAttentionWaiting = useAppStore((state) => state.ctoAttention.awaitingInput);
  const awaitingInput = live.awaitingInput || ctoAttentionWaiting;
  const offline = ctoHome.status === "offline";
  const panelAvailable = sessionReady && homeReady && !settingsOpen;
  const panelShown = panelAvailable && panelOpen;
  const activity = useCtoActivityData({
    ctoSessionId,
    pin: ctoPin,
    visible: active && sessionReady,
    libraryOpen: panelShown && panelTab === "library",
  });
  const runningChildren = useMemo(() => activity.children.filter((child) => child.running).length, [activity.children]);
  // A need's chat opens on its own machine: the CTO's home, or the one the need names.
  const needOpener = useCtoNeedOpener({ needs: activity.needs, ctoPin, pinTargetsTab, active });
  const waitingOnYou = useMemo(
    () => (activity.needs.length || activity.needsError
      ? (
        <CtoWaitingOnYou
          needs={activity.needs}
          error={activity.needsError}
          onRetry={activity.refresh}
          onOpen={needOpener.open}
          machineName={needOpener.machineName}
        />
      )
      : null),
    [activity.needs, activity.needsError, activity.refresh, needOpener],
  );

  const baseAvatarState = welcomeWaking
    ? "happy"
    : deriveCtoAvatarState({
      status: live.turnActive ? "active" : "idle",
      awaitingInput,
      streamingText: live.streamingText,
      lastTurnFailed: live.lastTurnFailed,
      offline,
      noModel: needsModelPick,
    });
  const avatarState = useCtoAvatarState(baseAvatarState);
  const statusPhrase = ctoPageStatusPhrase({
    offline,
    awayCloud: awayCloudInstanceId != null,
    awayCloudGone,
    awayCloudSignedOut: awayCloudSignedOutId != null,
    identityLoaded,
    facts: {
      turnActive: live.turnActive,
      streamingText: live.streamingText,
      awaitingInput,
      asleep: offline || needsModelPick,
      runningChildren,
      needsCount: activity.needs.length,
    },
  });

  const greeting = useMemo(
    () => (ctoSessionId ? <CtoGreeting look={drawnLook} name={ctoDisplayName} sessionId={ctoSessionId} /> : null),
    [ctoDisplayName, ctoSessionId, drawnLook],
  );

  /* ── Render ── */

  const bridgeMissing = active && typeof window !== "undefined" && !window.ade?.cto;

  // A computer being made for the CTO keeps its progress on screen until it moves in.
  const cloudJobLive = cloudHome.job?.phase === "running" || cloudHome.job?.phase === "ready";
  const showChooser = ctoHome.status === "choose" || chooserOpen || cloudJobLive;
  // With a cloud home that is there, its own row is the "Current" one; a
  // second ADE Cloud row would only find the same computer.
  const chooserCloud = cloudHome.job || !(ctoHome.cloudInstanceId && ctoHome.home) ? cloudHome : null;
  const otherMachineCount = useMemo(
    () => ctoHomeCandidates(ctoHome.machines, ctoHome.home?.machineId ?? null, cloudIndex)
      .filter((machine) => !machine.isThisMachine).length,
    [ctoHome.home?.machineId, ctoHome.machines, cloudIndex],
  );
  // Settings offers "Change" when the chooser has somewhere else to go:
  // another machine, or ADE Cloud (a free plan is sent to the upgrade there).
  const canMoveHome = otherMachineCount > 0 || Boolean(chooserCloud?.shown);
  const homeLabel = ctoHome.homeName ?? "this machine";
  const machineChipAction = useMemo<ComposerMachineChipAction>(() => ({
    tooltip: `Runs on ${homeLabel}. Click to change.`,
    offline: ctoHome.status === "offline",
    // A home machine on an ADE build without the cross-machine tools answers
    // "I can't reach other machines". Only worth saying when there are others.
    // This computer runs the build that is showing this page, so the hint is
    // only ever about another home machine.
    note: homeCrossMachine === false && otherMachineCount > 0 && ctoHome.home?.isThisMachine !== true
      ? `Update ${BRAND.NAME} on ${homeLabel} to reach other machines.`
      : null,
    onClick: openHomeChooser,
  }), [ctoHome.home?.isThisMachine, ctoHome.status, homeCrossMachine, homeLabel, openHomeChooser, otherMachineCount]);
  const openSettings = useCallback((section: CtoSettingsSection = "general") => {
    setSettingsSection(section);
    setSettingsOpen(true);
  }, []);
  const settingsHome = useMemo(
    () => (canMoveHome
      ? {
        machineName: homeLabel,
        onChange: openHomeChooser,
      }
      : null),
    [canMoveHome, homeLabel, openHomeChooser],
  );
  const settingsVisible = settingsOpen && homeReady && !showChooser;
  const showWelcome = !bridgeMissing && !showChooser && homeReady && (needsModelPick || welcomeWaking);
  const stage = ctoPageStage({
    bridgeMissing,
    showChooser,
    homeStatus: ctoHome.status,
    awayCloud: awayCloudInstanceId != null,
    awayCloudGone,
    showWelcome,
    threadReady: sessionReady && lockedSessionSummary != null && primaryLaneId != null,
    failed: Boolean(error),
  });

  const panel = (
    <CtoSidePanel
      look={drawnLook}
      name={ctoDisplayName}
      statusPhrase={statusPhrase ?? "Idle"}
      avatarState={avatarState}
      ctoSessionId={ctoSessionId}
      pin={ctoPin}
      pinTargetsTab={pinTargetsTab}
      lanes={lanes}
      primaryLaneId={primaryLaneId}
      turnActive={live.turnActive}
      liveStep={live.step}
      turnsFinished={live.finishedCount}
      data={activity}
      tab={panelTab}
      onTabChange={setPanelTab}
      onOpenSettings={(section) => {
        setPanelOpen(false);
        openSettings(section ?? "general");
      }}
      onClose={() => setPanelOpen(false)}
      sheet
    />
  );

  // While the home is asleep, gone or away, the page reads the CTO's account
  // copy (never the home itself, so nothing wakes). Waking or moving it is
  // the state card's action.
  const accountCopy = stage === "cloudAsleep" || stage === "cloudGone" || stage === "away"
    ? <CtoAccountCopyView origin={ctoHome.origin} active={active} homeOnAdeCloud={stage !== "away"} onSavedName={setCopyName} />
    : null;

  const isWaitingStage = stage === "loading" || stage === "waking";
  const slowWaking = useSlowWaitHint(isWaitingStage && active, `${sessionCacheKey}:${wakeAttempt}`);

  const retryWake = () => {
    wakingRetriesRef.current = 0;
    setSummaryError(null);
    setSessionError(null);
    setWakeAttempt((n) => n + 1);
  };

  const renderStage = (): React.ReactNode => {
    switch (stage) {
      case "bridgeMissing":
        return <CtoStateCard look={drawnLook} name={ctoDisplayName} avatar="error" status={`Reopen ${BRAND.NAME} to reconnect`} tone="crit" />;
      case "chooser":
        return (
          <CtoHomeChooser
            look={drawnLook}
            name={ctoDisplayName}
            machines={ctoHome.machines}
            current={ctoHome.status === "choose" ? null : ctoHome.home}
            currentName={ctoHome.status === "choose" ? null : ctoHome.homeName}
            copyFollows={!ctoHome.localOnly}
            cloud={chooserCloud}
            onChoose={async (machine) => {
              announceCtoMove(await ctoHome.choose(machine));
              setChooserOpen(false);
            }}
            onCancel={chooserOpen && ctoHome.status !== "choose" ? () => setChooserOpen(false) : undefined}
          />
        );
      case "loading":
      case "waking":
        return (
          <CtoStateCard
            look={drawnLook}
            name={ctoDisplayName}
            avatar="thinking"
            status={slowWaking && ctoHome.homeName ? `Waiting for ${ctoHome.homeName}…` : "Waking up…"}
            statusHint={slowWaking ? `${ctoHome.homeName ?? "Its computer"} is taking longer than usual to respond.` : undefined}
            action={stage === "waking" && slowWaking ? { label: "Try again", onClick: retryWake } : undefined}
          />
        );
      case "cloudGone":
        return (
          <CtoStateCard
            look={drawnLook}
            name={ctoDisplayName}
            avatar="asleep"
            status={`Its ${BRAND.CLOUD_NAME} computer is gone`}
            statusHint={`${BRAND.CLOUD_NAME} deletes a computer that sits idle. A new one picks up from the copy in your account.`}
            action={{
              label: "Make a new computer",
              onClick: () => {
                setChooserOpen(true);
                void cloudHome.start();
              },
            }}
            secondaryAction={{ label: "Move to…", onClick: () => setChooserOpen(true) }}
            below={accountCopy}
          />
        );
      case "cloudAsleep":
        if (awayCloudSignedOutId) {
          return (
            <CtoStateCard
              look={drawnLook}
              name={ctoDisplayName}
              avatar="asleep"
              status={awayCloudSigningIn ? "Signing in its computer…" : `Its computer is signed out of ${BRAND.NAME}`}
              statusHint={awayCloudSigningIn ? "This takes a few minutes. You can leave this page." : CLOUD_COMPUTER_SIGNED_OUT_SENTENCE}
              action={{
                label: awayCloudSigningIn ? "Signing in…" : CLOUD_COMPUTER_SIGN_IN_LABEL,
                onClick: () => void signInCloudComputerAgain(awayCloudSignedOutId, `${ctoDisplayName}'s computer`).then((signedIn) => {
                  if (signedIn) void wakeCloudHome(true);
                }),
                disabled: awayCloudSigningIn,
              }}
              secondaryAction={{ label: "Move to…", onClick: () => setChooserOpen(true) }}
              below={accountCopy}
            />
          );
        }
        return (
          <CtoStateCard
            look={drawnLook}
            name={ctoDisplayName}
            avatar="asleep"
            status={waking ? "Waking up…" : `Asleep on ${BRAND.CLOUD_NAME}`}
            statusHint={`${ctoHome.homeName ?? "Its computer"} sleeps when idle. Waking it takes a moment.`}
            action={{ label: waking ? "Waking…" : "Wake", onClick: () => void wakeCloudHome(), disabled: waking }}
            secondaryAction={{ label: "Move to…", onClick: () => setChooserOpen(true) }}
            below={accountCopy}
          />
        );
      case "away":
        return (
          <CtoStateCard
            look={drawnLook}
            name={ctoDisplayName}
            avatar="asleep"
            status={`Away on ${ctoHome.homeName ?? "another machine"}`}
            statusHint={ctoHome.localOnly
              ? `${ctoHome.offlineReason ?? "Can't be reached right now."} Notes and chat are safe there and pick up when it's back.`
              : `${ctoHome.offlineReason ?? "Can't be reached right now."} Move it to keep going; its notes and recent chat come along.`}
            action={{ label: "Move to…", onClick: () => setChooserOpen(true) }}
            below={accountCopy}
          />
        );
      case "welcome":
        return (
          <CtoWelcome
            look={drawnLook}
            name={ctoDisplayName}
            availableModelIds={availableModelIds}
            loadingModels={loadingModels}
            runtimePin={ctoPin}
            awaitingToolFamilies={awaitingToolFamilies}
            onModelsChanged={reloadModels}
            switchingModel={switchingModel}
            waking={welcomeWaking}
            error={error}
            onPick={handleWelcomePick}
            onOpenProviderSettings={openProviderSettings}
          />
        );
      case "thread":
        if (!lockedSessionSummary || !primaryLaneId) return null;
        return (
          <ChatHostContext.Provider value={scoutWindow.host}>
          <AgentChatPane
            laneId={primaryLaneId}
            // The CTO's thread lives on its home machine; send, history and the
            // drawer must stay there rather than follow the tab's binding.
            runtimePin={ctoPin}
            lockSessionId={lockedSessionSummary.sessionId}
            lockSessionProvider={lockedSessionSummary.provider ?? null}
            initialSessionSummary={lockedSessionSummary}
            hideSessionTabs
            hideNativeControls
            hideModelControls
            hideWorkspaceChrome
            hideSurfaceHeader
            presentation={presentation}
            // The chip that says where this chat runs is where the CTO's home
            // machine is changed; the header does not repeat it.
            machineChipAction={machineChipAction}
            composerHandleRef={boxRef}
            isTileActive={active}
            preloadHistory={warm && !session}
            emptyTranscript={greeting}
            aboveComposer={waitingOnYou}
          />
          </ChatHostContext.Provider>
        );
      case "error":
        return (
          <CtoStateCard
            look={drawnLook}
            name={ctoDisplayName}
            avatar="error"
            status="Couldn't wake up"
            statusHint="Nothing was lost."
            tone="crit"
            detail={error}
            action={{
              label: "Try again",
              onClick: retryWake,
            }}
          />
        );
    }
  };

  return (
    <ScoutTextingAskContext.Provider value={ctoScoutSettings.textingAsk}>
    <CtoLookProvider look={look} botLook={botLook} cloudHome={homeOnCloud} homeOffline={offline}>
    <div
      ref={pageRootRef}
      className="ade-cto-page"
      style={{ "--cto-accent": accent } as React.CSSProperties}
      data-testid="cto-page"
    >
      <div className="ade-cto-main">
        <CtoHeader
          name={ctoDisplayName}
          statusPhrase={statusPhrase}
          panelOpen={panelShown}
          settingsOpen={settingsVisible}
          controlsDisabled={!homeReady}
          controls={<ScoutHeaderControls scout={scoutWindow} hasScout={ctoBot != null && !needsModelPick} />}
          onTogglePanel={() => {
            if (settingsOpen) setSettingsOpen(false);
            setPanelOpen(!panelShown);
          }}
          onOpenSettings={() => {
            if (settingsOpen) setSettingsOpen(false);
            else openSettings("general");
          }}
        >
          <StartModeSwitch
            mode="scout"
            visible={active}
            onPickDraft={(kind) => {
              if (!scopeKey) return;
              switchStartModePage(scopeKey, "draft", pageRootRef.current, boxRef.current, () => {
                openWorkDraftFromScout(scopeKey, kind, setWorkViewState, navigate);
              });
            }}
          />
        </CtoHeader>

        {settingsVisible ? (
          <div className="ade-cto-settings">
            <CtoSettingsPage
              active={active}
              bot={ctoBot}
              botHomeBadge={ctoScoutSettings.homeBadge}
              name={ctoBot?.name ?? null}
              pin={ctoPin}
              identity={ctoIdentity}
              sessionId={ctoSessionId}
              currentModelId={currentModelId}
              currentReasoningEffort={currentReasoningEffort}
              currentFastMode={currentFastMode}
              currentContextTier={session?.copilotContextTier ?? null}
              currentAutoTier={session?.copilotAutoTier ?? null}
              availableModelIds={availableModelIds}
              loadingModels={loadingModels}
              switchingModel={switchingModel}
              signInHome={homeOnCloud ? "cloud" : ctoPin}
              onModelChange={(modelId, reasoningEffort, useKey) => void handleModelChange(modelId, reasoningEffort, useKey)}
              fallbackChain={session?.fallbackChain ?? null}
              fallbackChainState={session?.fallbackChainState ?? null}
              onFallbackChainSaved={handleFallbackChainSaved}
              onFallbackChainRead={handleFallbackChainRead}
              onAccountChange={handleAccountChange}
              onContextTierChange={(tier) => void handleCopilotSettingChange({ copilotContextTier: tier }, "Couldn't change the context window")}
              onAutoTierChange={(tier) => void handleCopilotSettingChange({ copilotAutoTier: tier }, "Couldn't change the Fusion profile")}
              onFastModeChange={(enabled) => void handleFastModeChange(enabled)}
              onOpenProviderSettings={openProviderSettings}
              onIdentityChange={handleIdentityChange}
              crossMachineAvailable={homeCrossMachine === true}
              home={ctoBot ? null : settingsHome}
              extraSections={ctoScoutSettings.extraSections}
              section={settingsSection}
              onSectionChange={setSettingsSection}
              onBack={() => setSettingsOpen(false)}
            />
          </div>
        ) : null}

        {/* Thread / welcome / waking */}
        <div className="ade-cto-stage" hidden={settingsVisible}>
          {renderStage()}
        </div>
      </div>

      {panelAvailable ? (
        <Dialog
          open={panelOpen}
          onOpenChange={setPanelOpen}
          placement="right"
          width={360}
          hideHeader
          hideClose
          bodyPadding={false}
          title={`${ctoDisplayName} profile`}
          testId="cto-side-sheet"
        >
          {panel}
        </Dialog>
      ) : null}
    </div>
    </CtoLookProvider>
    </ScoutTextingAskContext.Provider>
  );
}

/**
 * A whole-page state (waking, away, failed). The avatar carries it; under it
 * the name, one status word and at most one action. The why goes in the
 * status's tooltip, the raw error in the fold.
 */
export function CtoStateCard({
  look,
  name,
  avatar,
  status,
  statusHint,
  tone,
  detail = null,
  action,
  secondaryAction,
  below = null,
}: {
  look: CtoDrawnLook;
  name: string;
  avatar: CtoAvatarState;
  status: string;
  /** The longer why, as the status's tooltip. */
  statusHint?: string;
  tone?: "crit";
  /** Raw failure text. Never on the main line; it goes in the fold. */
  detail?: string | null;
  /** A failure pane with no way out is a dead end; give it one. */
  action?: { label: string; onClick: () => void; disabled?: boolean };
  /** A quieter second way out. */
  secondaryAction?: { label: string; onClick: () => void };
  /** Read-only content under the card: the CTO's account copy while its home is away. */
  below?: React.ReactNode;
}) {
  return (
    <div className="ade-cto-waking" data-testid="cto-waking">
      <div className="ade-cto-waking-inner">
        <div className="ade-cto-welcome-avatar">
          <div className="ade-cto-profile-halo" aria-hidden />
          <CtoAvatar look={look} state={avatar} size={104} motion="live" title={`${name}, ${status}`} />
        </div>
        <div className="ade-cto-waking-title">{name}</div>
        <p className="ade-cto-status-word" data-tone={tone} title={statusHint ?? status} role="status">
          <span>{status}</span>
        </p>
        {action || secondaryAction ? (
          <div className="flex items-center justify-center gap-2">
            {action ? (
              <button type="button" className="kit-btn" data-size="sm" onClick={action.onClick} disabled={action.disabled}>
                {action.label}
              </button>
            ) : null}
            {secondaryAction ? (
              <button type="button" className="kit-btn kit-btn-ghost" data-size="sm" onClick={secondaryAction.onClick}>
                {secondaryAction.label}
              </button>
            ) : null}
          </div>
        ) : null}
        {detail ? (
          <TechnicalDetailsFold text={detail} className="mt-4 w-full max-w-[420px] text-left" />
        ) : null}
      </div>
      {below}
    </div>
  );
}
