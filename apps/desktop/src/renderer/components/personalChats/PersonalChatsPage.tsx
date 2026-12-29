import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { formatBrowserTabMentionToken } from "../../../shared/browserTabMention";
import {
  AppWindow,
  ArrowLeft,
  DotsThree,
  Globe,
  SpinnerGap,
  TerminalWindow,
} from "@phosphor-icons/react";
import { useLocation, useNavigate } from "react-router-dom";
import type { AgentChatFileRef, AgentChatSession } from "../../../shared/types";
import { cn } from "../ui/cn";
import { Banner } from "../ui/notice";
import { showToast } from "../app/toast/toastStore";
import type { AgentChatPaneComposerHandle } from "../chat/AgentChatPane";
const AgentChatPane = React.lazy(() =>
  import("../chat/AgentChatPane").then((m) => ({ default: m.AgentChatPane })),
);
import { AgentChatApiProvider } from "../chat/agentChatApi";
import { DraftMachinePicker } from "../chat/DraftMachinePicker";

const ChatBuiltInBrowserPanel = React.lazy(() =>
  import("../chat/ChatBuiltInBrowserPanel").then((m) => ({ default: m.ChatBuiltInBrowserPanel })),
);
const PersonalTerminalPanel = React.lazy(() =>
  import("./PersonalTerminalPanel").then((m) => ({ default: m.PersonalTerminalPanel })),
);
import { ProjectlessSidebar, type RailScoutsConfig } from "./ProjectlessSidebar";
import { ProjectSidebarSlotProvider } from "../app/projectSidebar/ProjectSidebarSlot";
import { CHAT_HEADER_BUTTON, errorDetail, sessionTitle } from "./sessionHelpers";
import { SuggestionChips } from "./SuggestionChips";
import { ChatHostContext, type ChatHost } from "../popout/popoutChats";
import { resolvePersonalChatsCatalogTargetKey, usePersonalChatPaneScope } from "./usePersonalChatPaneScope";
import {
  callPersonalOn,
  personalChatsBridgeFor,
  personalChatsMachineTargetKey,
  usePersonalChatMachines,
  usePersonalChatsAcrossMachines,
  type PersonalChatRow,
} from "./personalChatMachines";
import { isWebClientMode } from "../../lib/webClientMode";
import {
  ADE_OPEN_BUILT_IN_BROWSER_EVENT,
  navigateUrlInAdeBrowser,
  openExternalUrl,
  type OpenBuiltInBrowserDetail,
} from "../../lib/openExternal";
import { useAppStore } from "../../state/appStore";
import { readLastOpenChat, rememberLastOpenChat } from "../../state/lastOpenChat";
import { HOME_PROMPT_HANDOFF_EVENT, peekHomePromptHandoff } from "../../lib/homePromptHandoff";
import { openChatInBrowserTab, openUrlInBrowserTab } from "../browser/browserTab";
import { useAgentBrowserPresenceSince } from "../terminals/agentBrowserPresence";
import { PersonalChatsShell } from "./PersonalChatsShell";
import { machineScopedId, parseMachineScopedId } from "../../state/foreignMachineReads";
import { THIS_MACHINE_ID } from "../../../shared/machineIdentity";
import { ChatToolHoldStrip } from "../terminals/ToolHoldBar";
import { useAgentBrowserOpens } from "../../lib/agentBrowserOpens";
import { useWorkToolShowHandler } from "../../lib/workToolShowRequests";
import { useToolHoldFeed } from "../../state/toolHoldStore";
import { BRAND } from "../../../shared/brand";
import { botChatPinId } from "../../../shared/botRegistry";
import { removeBotGroupItems, replaceBotGroupMember } from "../../../shared/botGroups";
import { botsSnapshot, refreshBots, updateBotGroups, updateBotPins, useBotPins, useBotsById } from "../../state/botsStore";
import type { BotId } from "../../../shared/types/bots";

/** A hand-off card's Take over opens the browser beside a personal chat. */
const PERSONAL_BROWSER_SCOPE = { tabCollection: "personal" } as const;
const PERSONAL_SHOW_SURFACES = ["browser"] as const;

/** A plain chat the person asked to turn into a scout: where it lives and what it's called. */
export type MakeScoutRequest = {
  /** The row's machine (`THIS_MACHINE_ID`, a saved target id, or the web client's target id). */
  machineId: string;
  /** That machine's account key, when known: the address every surface resolves the same way. */
  machineKey: string | null;
  machineName: string;
  sessionId: string;
  title: string;
};
/** A chat that became a scout in this window (its row id, and the scout it is now). */
export type AdoptedChat = { rowId: string; botId: BotId };
const NO_ADOPTED: readonly AdoptedChat[] = [];

type ToolPanel = "browser" | "terminal" | null;

/** Ways to start a new chat. A chip fills the composer; the user finishes the sentence. */
const CHAT_SUGGESTIONS: ReadonlyArray<{ label: string; prefill: string }> = [
  { label: "Think through a decision", prefill: "Help me think through a decision I'm facing: " },
  { label: "Draft from a rough idea", prefill: "Help me draft this from a rough idea: " },
  { label: "Research a topic", prefill: "Research this topic with me: " },
  { label: "Plan from my notes", prefill: "Turn these notes into an action plan:\n" },
];

/** The chat last open, across every machine, kept as its row id. */
const LAST_OPEN_SCOPE = "all-machines";

export type PersonalChatsPageProps = {
  standalone?: boolean;
  /**
   * The Scouts tab embeds this page: its one rail lists the scouts and the
   * chats together (`railScouts`), "New" offers a scout too, and while a scout
   * is open `content` takes the chat pane's place. Picking a chat or starting
   * one calls `onChatOpened` (the tab goes back to its chat route).
   */
  railScouts?: RailScoutsConfig;
  content?: React.ReactNode | null;
  onChatOpened?: () => void;
  onNewBot?: () => void;
  /** "Make this a scout" on a chat's menu (the Scouts tab only). */
  onMakeScout?: (chat: MakeScoutRequest) => void;
  /** Chats that became scouts: hidden from the list at once, their pins moved to the scout. */
  adopted?: readonly AdoptedChat[];
  /** Where `?chat=` requests land after they are read ("/chats" or "/bots"). */
  basePath?: string;
  /** A chat to open, from the route (`/bots/chat/:machine/:sessionId`). */
  openChat?: { machineId: string; sessionId: string } | null;
};

export function PersonalChatsPage({
  standalone = false,
  railScouts,
  content = null,
  onChatOpened,
  onNewBot,
  onMakeScout,
  adopted = NO_ADOPTED,
  basePath = "/chats",
  openChat = null,
}: PersonalChatsPageProps) {
  const navigate = useNavigate();
  const location = useLocation();
  const browserTabOpen = useAppStore((state) => state.browserTabOpen) ?? false;
  const {
    machines,
    settled: machinesSettled,
    draftOptions,
    draftOptionId,
    draftMachineId,
    draftMachineUnavailable,
    selectDraft,
    draftSwitchingTo,
    boundMachineId,
  } = usePersonalChatMachines();
  // The Browser tab's docked chat names its machine this way.
  const projectBinding = useAppStore((state) => state.projectBinding);
  const browserDockTargetKey = resolvePersonalChatsCatalogTargetKey(projectBinding);
  // The rail lists archived chats instead of live ones, so they can come back.
  const [showArchived, setShowArchived] = useState(false);
  const {
    rows: listedSessions,
    loadByMachine,
    readMachineIds,
    refreshMachine,
  } = usePersonalChatsAcrossMachines(machines, showArchived);
  // A chat that became a scout is the scout's chat now: it leaves the list
  // before its machine's next read says so.
  const sessions = useMemo(() => {
    if (adopted.length === 0) return listedSessions;
    const gone = new Set(adopted.map((entry) => entry.rowId));
    return listedSessions.filter((session) => !gone.has(session.rowId));
  }, [adopted, listedSessions]);
  // The chat open in the pane, as its row id (machine and session). Leaving
  // the page (or the window) and coming back reopens the one you were in; only
  // New chat (or a personal chat sent from Home) starts a draft.
  const [selectedId, setSelectedId] = useState<string | null>(() => (
    peekHomePromptHandoff()?.target.kind === "personal" ? null : readLastOpenChat(LAST_OPEN_SCOPE)
  ));
  const selectedIdRef = useRef(selectedId);
  selectedIdRef.current = selectedId;
  // Bumped only when the user navigates (picks a chat, starts a new one), so a
  // chat created by the pane's own first send keeps the same pane mounted.
  const [paneGeneration, setPaneGeneration] = useState(0);
  useEffect(() => {
    const onHandoff = () => {
      if (peekHomePromptHandoff()?.target.kind !== "personal") return;
      if (selectedIdRef.current != null) {
        rememberLastOpenChat(LAST_OPEN_SCOPE, null);
        setSelectedId(null);
        setPaneGeneration((value) => value + 1);
      }
    };
    window.addEventListener(HOME_PROMPT_HANDOFF_EVENT, onHandoff);
    return () => window.removeEventListener(HOME_PROMPT_HANDOFF_EVENT, onHandoff);
  }, []);
  const [query, setQuery] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [headerMenuRequest, setHeaderMenuRequest] = useState<{ rowId: string; x: number; y: number; token: number } | null>(null);
  const [toolPanel, setToolPanel] = useState<ToolPanel>(null);
  const [mobileListOpen, setMobileListOpen] = useState(true);
  // A narrow window overlays the rail on the pane. With a scout or a scout's
  // chat in `content`, every move inside the tab (picking a scout, opening its
  // chat, Back) shows what was picked: the rail steps aside, and the button in
  // the content's corner brings it back.
  const hasContent = content != null;
  useEffect(() => {
    if (hasContent) setMobileListOpen(false);
  }, [hasContent, location.key]);
  // The pane owns the draft; chips and the browser panel write to it through
  // the pane's composer handle.
  const composerRef = useRef<AgentChatPaneComposerHandle | null>(null);
  const setComposerDraft = useCallback((text: string) => composerRef.current?.setDraft(text), []);
  const insertIntoComposer = useCallback((text: string) => composerRef.current?.insertDraft(text), []);
  const attachToComposer = useCallback(
    (attachment: AgentChatFileRef) => composerRef.current?.addAttachment(attachment),
    [],
  );
  const addBrowserContextToComposer = useCallback(
    (item: unknown) => composerRef.current?.addBuiltInBrowserContext(item),
    [],
  );

  // The pane runs on the open chat's machine, or for a draft on the machine
  // picked beside the composer.
  const selectedTarget = selectedId ? parseMachineScopedId(selectedId) : null;
  const selectedSessionId = selectedTarget?.id ?? null;
  const paneMachineId = selectedTarget?.machineId ?? draftMachineId;
  const draftOffline = !selectedTarget && draftMachineUnavailable;
  const paneTargetKey = paneMachineId ? personalChatsMachineTargetKey(paneMachineId) : "web:pending";
  const { chatScope, catalog, availableModelIds, providerUnavailable } = usePersonalChatPaneScope(paneTargetKey, {
    machineId: paneMachineId,
    enabled: !draftOffline,
    machineName: machines.find((machine) => machine.id === paneMachineId)?.name ?? null,
    onError: setError,
  });
  // The pane's key. An idle draft stays mounted when its machine changes, so an
  // upload on its way ends in it and its files are copied to the new machine
  // (`useDraftAttachmentTransfer`). A first message on its way stays with the
  // machine it was sent to: the next machine gets a new pane.
  const [paneIdentity, setPaneIdentity] = useState({ targetKey: paneTargetKey, generation: paneGeneration, hasContent, serial: 0 });
  let paneSerial = paneIdentity.serial;
  if (paneIdentity.targetKey !== paneTargetKey || paneIdentity.generation !== paneGeneration || paneIdentity.hasContent !== hasContent) {
    // The shell replaces the entire pane when it shows other content. Its
    // earlier first-send callback must not select a chat after returning.
    const stays = !hasContent && !paneIdentity.hasContent && paneIdentity.generation === paneGeneration
      && selectedId == null && !composerRef.current?.isSendingDraft();
    if (!stays) paneSerial += 1;
    setPaneIdentity({ targetKey: paneTargetKey, generation: paneGeneration, hasContent, serial: paneSerial });
  }
  const paneSerialRef = useRef(paneSerial);
  useLayoutEffect(() => { paneSerialRef.current = paneSerial; }, [paneSerial]);
  // Take over and hand back of the browser this window shows for a chat run here.
  const holdChatId = paneMachineId === THIS_MACHINE_ID && !isWebClientMode() ? selectedSessionId : null;
  useToolHoldFeed(holdChatId, null, toolPanel === "browser");
  useWorkToolShowHandler(holdChatId, PERSONAL_SHOW_SURFACES, () => {
    setToolPanel("browser");
    return "opened";
  });
  useAgentBrowserOpens({
    // A scout's page in place of the chat shows no browser: the request waits.
    enabled: holdChatId != null && !hasContent,
    sessionId: holdChatId,
    laneId: null,
    scope: PERSONAL_BROWSER_SCOPE,
    onOpen: () => setToolPanel("browser"),
  });
  const latestPersonalSession = showArchived ? null : sessions.find((session) => session.machineId === paneMachineId) ?? null;
  const terminalBridge = useMemo(
    () => (paneMachineId ? personalChatsBridgeFor(paneMachineId) : window.ade.personalChats),
    [paneMachineId],
  );

  const loading = sessions.length === 0
    && machines.some((machine) => loadByMachine[machine.id]?.status === "loading");

  // The chat to reopen was deleted or archived since, or its machine is gone:
  // open the most recent chat instead, or a draft when there is none. Decided
  // once, when the remembered chat's machine has answered.
  const restorePendingRef = useRef(selectedId != null);
  useEffect(() => {
    if (!restorePendingRef.current) return;
    const restoredId = selectedIdRef.current;
    const target = restoredId ? parseMachineScopedId(restoredId) : null;
    const machineListed = target != null && machines.some((machine) => machine.id === target.machineId);
    if (target && machineListed && !readMachineIds.has(target.machineId)) return;
    if (target && !machineListed && !machinesSettled) return;
    restorePendingRef.current = false;
    if (!target || (machineListed && sessions.some((session) => session.rowId === restoredId))) return;
    // A machine that failed its read cannot say the chat is gone.
    if (machineListed && loadByMachine[target.machineId]?.status === "error") return;
    const fallbackId = sessions[0]?.rowId ?? null;
    rememberLastOpenChat(LAST_OPEN_SCOPE, fallbackId);
    setSelectedId(fallbackId);
    setPaneGeneration((value) => value + 1);
  }, [loadByMachine, machines, machinesSettled, readMachineIds, sessions]);

  // A link opens beside the chat when the Browser panel is already showing
  // there. Otherwise, with the Browser tab open, it opens in that tab: the
  // same personal tabs, full size. With neither, the panel opens here. A
  // scout's page in `content` has no panel to show, so the Browser tab.
  const hasContentRef = useRef(content != null);
  hasContentRef.current = content != null;
  const toolPanelRef = useRef(toolPanel);
  toolPanelRef.current = toolPanel;
  const browserTabOpenRef = useRef(browserTabOpen);
  browserTabOpenRef.current = browserTabOpen;
  useEffect(() => {
    const openPersonalBrowser = (rawEvent: Event) => {
      const event = rawEvent as CustomEvent<OpenBuiltInBrowserDetail>;
      if (event.defaultPrevented || !event.detail?.url || isWebClientMode()) return;
      event.preventDefault();
      const toBrowserTab = hasContentRef.current || (toolPanelRef.current !== "browser" && browserTabOpenRef.current);
      if (toBrowserTab && event.detail.keepChatVisible) {
        // A card's link (an agent's sign-in) must not take the person off the
        // chat waiting for them, and the Browser tab would: the system browser
        // opens it, as it does off Work. (A remote chat's loopback link never
        // asks for this; see `openUrlInAdeBrowser`.)
        openExternalUrl(event.detail.url);
        return;
      }
      if (toBrowserTab) {
        // The page moves to the Browser tab, so a failure is a toast: this
        // page's banner is not on screen there.
        openUrlInBrowserTab(
          event.detail.url,
          navigate,
          () => showToast({ tone: "error", title: `${BRAND.NAME} Browser couldn't open that link. Try again.` }),
          // A chat on another machine: its `localhost` is that machine's,
          // reached from this desktop's browser.
          event.detail.runtimePin ?? null,
        );
        return;
      }
      setToolPanel("browser");
      navigateUrlInAdeBrowser(event.detail.url, {
        newTab: true,
        tabCollection: "personal",
      }, {
        fallbackToExternal: false,
        onFailure: () => setError(`${BRAND.NAME} Browser couldn't open that link. Try again.`),
      }, event.detail.runtimePin ?? null);
    };
    window.addEventListener(ADE_OPEN_BUILT_IN_BROWSER_EVENT, openPersonalBrowser);
    return () => window.removeEventListener(ADE_OPEN_BUILT_IN_BROWSER_EVENT, openPersonalBrowser);
  }, [navigate]);

  // The open chat keeps its summary while the rail shows the other view
  // (archived chats), where its row is not listed.
  const lastSelectedSessionRef = useRef<PersonalChatRow | null>(null);
  const listedSelectedSession = sessions.find((session) => session.rowId === selectedId) ?? null;
  if (listedSelectedSession) lastSelectedSessionRef.current = listedSelectedSession;
  const selectedSession = listedSelectedSession
    ?? (lastSelectedSessionRef.current?.rowId === selectedId ? lastSelectedSessionRef.current : null);

  const selectSession = useCallback((rowId: string | null) => {
    restorePendingRef.current = false;
    rememberLastOpenChat(LAST_OPEN_SCOPE, rowId);
    setSelectedId(rowId);
    setPaneGeneration((value) => value + 1);
    setMobileListOpen(false);
  }, []);

  // `/chats?chat=<id>` opens that chat: the Browser tab's dock sends its chat
  // here to be read full size. The dock's chat lives on the window's machine.
  const requestedChatId = new URLSearchParams(location.search).get("chat");
  useEffect(() => {
    if (!requestedChatId) return;
    selectSession(machineScopedId(boundMachineId ?? THIS_MACHINE_ID, requestedChatId));
    navigate(basePath, { replace: true });
    // selectSession is stable; only a new request should re-run this.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [requestedChatId]);

  // `/bots/chat/:machine/:sessionId` (a scout's started chat, a link): open it.
  const openChatKey = openChat ? machineScopedId(openChat.machineId, openChat.sessionId) : null;
  useEffect(() => {
    if (!openChatKey) return;
    selectSession(openChatKey);
    // selectSession is stable; only a new chat to open should re-run this.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openChatKey]);

  const handleSessionCreated = useCallback((session: AgentChatSession) => {
    // Same pane, now locked to the chat its first message created. The machine
    // is the one this pane sends to: a create that ends after another machine
    // was picked still names its own.
    if (!paneMachineId) return;
    void refreshMachine(paneMachineId);
    // The person went on to another machine or chat: it is in the list, and what they see stays.
    if (paneSerialRef.current !== paneSerial) return;
    const rowId = machineScopedId(paneMachineId, session.id);
    restorePendingRef.current = false;
    rememberLastOpenChat(LAST_OPEN_SCOPE, rowId);
    setSelectedId(rowId);
  }, [paneMachineId, paneSerial, refreshMachine]);

  // Pins belong to the account (`bots.pins`), so a chat is named by its
  // machine's account key, the same on every machine and on the phone. A
  // machine whose key isn't known yet can't pin or show a pin.
  const accountPins = useBotPins();
  const machineKeyById = useMemo(() => new Map(machines.map((machine) => [machine.id, machine.machineKey] as const)), [machines]);
  const pinIdOf = useCallback(
    (session: PersonalChatRow) => botChatPinId(machineKeyById.get(session.machineId) ?? null, session.sessionId),
    [machineKeyById],
  );
  // A chat that became a scout: its pin and group slot (if any) now name the
  // scout, and its machine is read again. Wait until the registry read includes
  // the new scout before writing, or pin/group cleanup would drop its unknown id.
  const knownBots = useBotsById();
  const adoptedHandledRef = useRef(new Set<string>());
  const adoptedInFlightRef = useRef(new Set<string>());
  useEffect(() => {
    for (const entry of adopted) {
      if (adoptedHandledRef.current.has(entry.rowId) || adoptedInFlightRef.current.has(entry.rowId)) continue;
      const session = listedSessions.find((row) => row.rowId === entry.rowId);
      const pinId = session ? pinIdOf(session) : null;
      if (!pinId) {
        adoptedHandledRef.current.add(entry.rowId);
      } else {
        adoptedInFlightRef.current.add(entry.rowId);
        void (async () => {
          let present = knownBots.has(entry.botId) || botsSnapshot().byId.has(entry.botId);
          for (let attempt = 0; !present && attempt < 3; attempt += 1) {
            await refreshBots();
            present = botsSnapshot().byId.has(entry.botId);
          }
          if (!present) {
            adoptedInFlightRef.current.delete(entry.rowId);
            return;
          }
          adoptedHandledRef.current.add(entry.rowId);
          adoptedInFlightRef.current.delete(entry.rowId);
          try {
            await Promise.all([
              updateBotPins((current) => current.map((id) => (id === pinId ? entry.botId : id))),
              updateBotGroups((current) => replaceBotGroupMember(current, pinId, entry.botId)),
            ]);
          } catch (reason) {
            setError(`Couldn't move the chat's pin to its new ${BRAND.BOT_NOUN}: ${errorDetail(reason)}`);
          }
        })();
      }
      const target = parseMachineScopedId(entry.rowId);
      if (target) void refreshMachine(target.machineId);
      // It is no longer a chat here: leaving the scout's page (a delete, say)
      // must not show the old chat again from the remembered selection.
      if (selectedIdRef.current === entry.rowId) selectSession(null);
    }
  }, [adopted, knownBots, listedSessions, pinIdOf, refreshMachine, selectSession]);

  const sessionsById = useMemo(
    () => new Map(sessions.map((session) => [session.rowId, session] as const)),
    [sessions],
  );
  const browserAvailable = !isWebClientMode() && Boolean(window.ade?.builtInBrowser);

  /**
   * Runs one action over every chat it names, each on its own machine: one
   * chat that refuses does not stop the rest. Failures are reported with a
   * count. Every machine an action ran on is re-read.
   */
  const runChatAction = useCallback(async (
    verb: string,
    rowIds: string[],
    action: (target: { machineId: string; sessionId: string }) => Promise<unknown>,
  ): Promise<string[]> => {
    setError(null);
    const succeeded: string[] = [];
    const touchedMachines = new Set<string>();
    let firstFailure: unknown = null;
    for (const rowId of rowIds) {
      const target = parseMachineScopedId(rowId);
      if (!target) continue;
      touchedMachines.add(target.machineId);
      try {
        await action({ machineId: target.machineId, sessionId: target.id });
        succeeded.push(rowId);
      } catch (reason) {
        firstFailure ??= reason;
      }
    }
    if (firstFailure != null) {
      const detail = errorDetail(firstFailure);
      setError(rowIds.length === 1
        ? `Could not ${verb} this chat${detail ? `: ${detail}` : "."}`
        : `Could not ${verb} ${rowIds.length - succeeded.length} of ${rowIds.length} chats${detail ? `: ${detail}` : "."}`);
    }
    await Promise.all([...touchedMachines].map((machineId) => refreshMachine(machineId)));
    return succeeded;
  }, [refreshMachine]);

  const archiveChats = useCallback(async (ids: string[], unarchive: boolean) => {
    if (ids.length === 0) return;
    const action = unarchive ? "unarchive" : "archive";
    const done = await runChatAction(action, ids, ({ machineId, sessionId }) =>
      callPersonalOn<void>(machineId, action, { sessionId }));
    // An archived chat leaves the pane; an unarchived one stays open.
    if (!unarchive && selectedId && done.includes(selectedId)) selectSession(null);
  }, [runChatAction, selectSession, selectedId]);

  /** Deletes chats after the rail's confirm; unpins and ungroups only the ones deleted, and clears the pane if they were open. */
  const deleteChats = useCallback(async (ids: string[]): Promise<string[]> => {
    if (ids.length === 0) return [];
    const done = await runChatAction("delete", ids, ({ machineId, sessionId }) =>
      callPersonalOn<void>(machineId, "delete", { sessionId }));
    const doneSet = new Set(done);
    const succeededPinIds = ids.flatMap((id) => {
      if (!doneSet.has(id)) return [];
      const session = sessionsById.get(id);
      const pinId = session ? pinIdOf(session) : null;
      return pinId ? [pinId] : [];
    });
    if (succeededPinIds.length > 0) {
      const cleanups: Promise<void>[] = [
        updateBotGroups((current) => removeBotGroupItems(current, succeededPinIds)),
      ];
      if (succeededPinIds.some((id) => accountPins.includes(id))) {
        cleanups.push(updateBotPins((current) => current.filter((id) => !succeededPinIds.includes(id))));
      }
      const results = await Promise.allSettled(cleanups);
      const failed = results.find((result): result is PromiseRejectedResult => result.status === "rejected");
      if (failed) setError(`Could not update the account after deleting: ${errorDetail(failed.reason)}`);
    }
    if (selectedId && done.includes(selectedId)) selectSession(null);
    return done;
  }, [accountPins, pinIdOf, runChatAction, selectSession, selectedId, sessionsById]);

  const renameSession = useCallback(async (rowId: string, title: string) => {
    await runChatAction("rename", [rowId], ({ machineId, sessionId }) =>
      callPersonalOn(machineId, "updateSession", { sessionId, title, manuallyNamed: true }));
  }, [runChatAction]);

  const stopChats = useCallback((ids: string[]) => {
    void runChatAction("stop", ids, ({ machineId, sessionId }) => callPersonalOn(machineId, "interrupt", { sessionId }));
  }, [runChatAction]);

  const openChatRow = useCallback((rowId: string) => {
    selectSession(rowId);
    onChatOpened?.();
  }, [onChatOpened, selectSession]);

  const openChatInBrowserTabRow = useCallback((rowId: string) => {
    const session = sessionsById.get(rowId);
    if (!session || !browserAvailable) return;
    void openChatInBrowserTab(session.sessionId, browserDockTargetKey, navigate)
      .catch((reason) => setError(errorDetail(reason)));
  }, [browserAvailable, browserDockTargetKey, navigate, sessionsById]);

  const requestMakeScout = useCallback((session: PersonalChatRow) => {
    if (!onMakeScout) return;
    onMakeScout({
      machineId: session.machineId,
      machineKey: machineKeyById.get(session.machineId) ?? null,
      machineName: machines.find((machine) => machine.id === session.machineId)?.name ?? "its machine",
      sessionId: session.sessionId,
      title: sessionTitle(session),
    });
  }, [machineKeyById, machines, onMakeScout]);

  // A chat that is browsing, or the one docked in the Browser tab, is one
  // click from its page there. The dock runs on the window's machine.
  const selectedBrowsingSince = useAgentBrowserPresenceSince(selectedSessionId);
  const browserDockChatId = useAppStore((state) => state.browserDock?.chat?.sessionId ?? null);
  const selectedOnBoundMachine = selectedTarget != null && selectedTarget.machineId === boundMachineId;
  const showInBrowserTab = browserAvailable && selectedOnBoundMachine
    && (selectedBrowsingSince != null || browserDockChatId === selectedSessionId);
  const showReconnecting = Boolean(error) && !isWebClientMode() && paneMachineId != null && paneMachineId !== THIS_MACHINE_ID;
  // The machines whose chats could not be read: a short list is never a silent one.
  const unreadMachines = useMemo(
    () => machines.flatMap((machine) => {
      const load = loadByMachine[machine.id];
      return load?.status === "error" ? [{ id: machine.id, name: machine.name, message: load.message ?? null }] : [];
    }),
    [loadByMachine, machines],
  );
  const title = selectedSession ? sessionTitle(selectedSession) : "New chat";
  const hostSession = selectedSession && !selectedSession.archivedAt ? selectedSession : null;
  const hostSessionId = hostSession?.sessionId ?? null;
  const hostMachineId = hostSession?.machineId ?? null;
  const hostMachineName = hostSession?.machineName ?? null;
  const chatHost = useMemo<ChatHost>(() => ({
    target: hostSessionId && hostMachineId
      ? { kind: "personal", sessionId: hostSessionId, machineId: hostMachineId, machineName: hostMachineName, title }
      : null,
  }), [hostMachineId, hostMachineName, hostSessionId, title]);

  const closeMobileList = useCallback(() => setMobileListOpen(false), []);

  return (
    <ProjectSidebarSlotProvider onCloseDrawer={closeMobileList}>
      <PersonalChatsShell
        paneTargetKey={paneTargetKey}
        mobileListOpen={mobileListOpen}
        onOpenMobileList={() => setMobileListOpen(true)}
        onCloseMobileList={closeMobileList}
        sidebar={(
          <ProjectlessSidebar
            standalone={standalone}
            unreadMachines={unreadMachines}
            onRetryMachines={() => { for (const machine of unreadMachines) void refreshMachine(machine.id); }}
            rows={sessions}
            pinIdOf={pinIdOf}
            loading={loading}
            query={query}
            onQueryChange={setQuery}
            selectedId={content ? null : selectedId}
            onOpenChat={openChatRow}
            onRenameChat={renameSession}
            onArchiveChats={archiveChats}
            onStopChats={stopChats}
            onDeleteChats={deleteChats}
            onOpenInBrowserTab={browserAvailable ? openChatInBrowserTabRow : undefined}
            browserAvailable={browserAvailable}
            boundMachineId={boundMachineId}
            onMakeScoutChat={onMakeScout ? requestMakeScout : undefined}
            showArchived={showArchived}
            onToggleArchived={() => setShowArchived((current) => !current)}
            onNewChat={() => { selectSession(null); onChatOpened?.(); }}
            onNewBot={onNewBot}
            onBack={() => navigate("/work")}
            mobileListOpen={mobileListOpen}
            railScouts={railScouts}
            openRowMenuRequest={headerMenuRequest}
          />
        )}
        content={content}
        fallbackMain={(
      <main className="ade-chat-scene-plane relative flex min-w-0 flex-1 flex-col">
        <div className="flex h-11 shrink-0 items-center gap-2 border-b border-fg/[0.055] px-3">
          <button type="button" className="hidden h-7 w-7 items-center justify-center rounded-md text-muted-fg/55 hover:bg-fg/[0.06] max-md:flex" onClick={() => setMobileListOpen(true)} aria-label="Show chats"><ArrowLeft size={15} /></button>
          <div className="min-w-0 flex-1 truncate font-sans text-[12px] font-medium text-fg/75">{title}</div>
          {showReconnecting ? (
            <span className="flex shrink-0 items-center gap-1.5 rounded-full border border-amber-400/20 bg-amber-500/10 px-2 py-0.5 font-sans text-[10px] text-amber-200/80">
              <SpinnerGap size={11} className="animate-spin" /> Reconnecting…
            </span>
          ) : null}
          {showInBrowserTab && selectedSessionId ? (
            <button type="button" onClick={() => void openChatInBrowserTab(selectedSessionId!, browserDockTargetKey, navigate).catch((reason) => setError(reason instanceof Error ? reason.message : String(reason)))} className={CHAT_HEADER_BUTTON} title="Show beside its page in the Browser tab" aria-label="Show in the Browser tab"><AppWindow size={14} /></button>
          ) : null}
          {browserAvailable ? (
            <button type="button" onClick={() => setToolPanel((current) => current === "browser" ? null : "browser")} className={cn("flex h-7 w-7 items-center justify-center rounded-md border transition-colors", toolPanel === "browser" ? "border-sky-300/25 bg-sky-500/10 text-sky-200" : "border-fg/[0.06] bg-fg/[0.025] text-muted-fg/45 hover:text-fg")} title="Browser" aria-label="Toggle browser"><Globe size={14} /></button>
          ) : null}
          {listedSelectedSession ? (
            <button
              type="button"
              onClick={(event) => {
                const rect = event.currentTarget.getBoundingClientRect();
                setHeaderMenuRequest({ rowId: listedSelectedSession.rowId, x: rect.right - 200, y: rect.bottom + 4, token: Date.now() });
              }}
              className={CHAT_HEADER_BUTTON}
              title="Chat actions"
              aria-label="Chat actions"
              aria-haspopup="menu"
              data-testid="personal-chat-header-menu"
            >
              <DotsThree size={14} weight="bold" />
            </button>
          ) : null}
          <button type="button" onClick={() => setToolPanel((current) => current === "terminal" ? null : "terminal")} className={cn("flex h-7 w-7 items-center justify-center rounded-md border transition-colors", toolPanel === "terminal" ? "border-violet-300/25 bg-violet-500/10 text-violet-200" : "border-fg/[0.06] bg-fg/[0.025] text-muted-fg/45 hover:text-fg")} title="Terminal" aria-label="Toggle terminal"><TerminalWindow size={14} /></button>
        </div>
        {error || (providerUnavailable && !selectedSession) ? (
          <div className="flex shrink-0 flex-col gap-1.5 px-3 pt-2">
            {error ? (
              <Banner
                layout="inline"
                model={{ id: "personal-chats-error", tone: "error", title: error, dismiss: { onDismiss: () => setError(null) } }}
              />
            ) : null}
            {providerUnavailable && !selectedSession ? (
              <Banner
                layout="inline"
                model={{
                  id: "personal-chats-no-provider",
                  tone: "warning",
                  title: "No connected agent is available right now. Sign in to a provider from Settings to start a chat.",
                }}
              />
            ) : null}
          </div>
        ) : null}
        <div className="relative flex min-h-0 flex-1">
          <div className="min-w-0 flex-1">
            {/* A pane already here holds the draft: it stays while another machine loads. */}
            {loading && selectedId == null && catalog == null && !composerRef.current ? (
              <div className="flex h-full items-center justify-center"><SpinnerGap size={22} className="animate-spin text-muted-fg/35" /></div>
            ) : (
              <React.Suspense fallback={<div className="flex h-full items-center justify-center"><SpinnerGap size={22} className="animate-spin text-muted-fg/35" /></div>}>
              <ChatHostContext.Provider value={chatHost}>
              <AgentChatPane
                key={paneSerial}
                laneId={null}
                chatScope={chatScope}
                lockSessionId={selectedSessionId}
                lockSessionProvider={selectedSession?.provider ?? null}
                initialSessionSummary={selectedSession}
                latestPersonalSession={latestPersonalSession}
                availableModelIdsOverride={availableModelIds}
                onSessionCreated={handleSessionCreated}
                // An open chat goes to its own machine, whatever is picked for a new one.
                sendBlockedReason={selectedSessionId ? null : draftSwitchingTo
                  ? `Connecting to ${draftSwitchingTo}…`
                  : draftOffline ? "Reconnect or choose another computer before sending."
                  : paneMachineId ? null : "Connect to a computer before sending."}
                composerHandleRef={composerRef}
                emptyStateAccessory={(
                  <div className="flex flex-col items-center gap-2">
                    {/* Where a new chat runs, chosen beside the prompt like a
                        project chat's launch shelf. Shown even with no provider
                        here: another machine may have one. Renders nothing with
                        a single machine. */}
                    <DraftMachinePicker
                      machines={draftOptions}
                      selectedMachineId={draftOptionId}
                      onChange={(optionId) => {
                        setError(null);
                        // Only a failure is written: a pick that a newer one
                        // replaced must not clear the newer one's error.
                        void selectDraft(optionId).then((message) => { if (message) setError(message); });
                      }}
                      tooltipLabel="Where it runs"
                      showWhenSingle
                    />
                    {draftSwitchingTo ? (
                      <p role="status" className="font-sans text-[11px] text-muted-fg/60">Connecting to {draftSwitchingTo}…</p>
                    ) : null}
                    {providerUnavailable ? null : <SuggestionChips prompts={CHAT_SUGGESTIONS} onSelect={setComposerDraft} />}
                  </div>
                )}
                canvasFill="var(--ade-chat-scene-canvas)"
                hideSessionTabs
                hideWorkspaceChrome
                hideSurfaceHeader
                hideLaneToolDrawers
                shouldAutofocusComposer
                presentation={{
                  mode: "standard",
                  title,
                  assistantLabel: selectedSession ? sessionTitle(selectedSession) : BRAND.NAME,
                  messagePlaceholder: "Ask anything, or have the agent do it…",
                }}
              />
              </ChatHostContext.Provider>
              </React.Suspense>
            )}
          </div>
          {/* The panels sit outside the pane, so they get the same API scope:
              a screenshot inserted from the browser lands in this chat's
              attachment store, not the active project's. */}
          <AgentChatApiProvider scope={chatScope}>
            {toolPanel === "browser" ? (
              <div className="w-[min(44%,560px)] min-w-[340px] border-l border-fg/[0.07] bg-bg max-lg:absolute max-lg:inset-y-0 max-lg:right-0 max-lg:z-30 max-lg:w-[min(92%,560px)] max-lg:shadow-2xl">
                <ChatToolHoldStrip
                  chatSessionId={holdChatId}
                  tool="browser"
                  pin={null}
                  laneId={null}
                  agentActivity={selectedBrowsingSince ? "using the browser" : null}
                  testIdPrefix="personal-browser"
                >
                <React.Suspense fallback={null}>
                  <ChatBuiltInBrowserPanel
                    sessionId={selectedSessionId}
                    projectRootOverride={null}
                    onInsertDraft={insertIntoComposer}
                    onAddContext={addBrowserContextToComposer}
                    onAddAttachment={attachToComposer}
                    onAttachTab={(tab) => insertIntoComposer(formatBrowserTabMentionToken(tab))}
                  />
                </React.Suspense>
                </ChatToolHoldStrip>
              </div>
            ) : null}
            {toolPanel === "terminal" ? (
              <div className="w-[min(44%,560px)] min-w-[340px] border-l border-fg/[0.07] bg-bg max-lg:absolute max-lg:inset-y-0 max-lg:right-0 max-lg:z-30 max-lg:w-[min(92%,560px)] max-lg:shadow-2xl">
                <React.Suspense fallback={null}>
                  <PersonalTerminalPanel chatSessionId={selectedSessionId} bridge={terminalBridge} onClose={() => setToolPanel(null)} />
                </React.Suspense>
              </div>
            ) : null}
          </AgentChatApiProvider>
        </div>
      </main>
        )}
      />
    </ProjectSidebarSlotProvider>
  );
}
