import React, { Suspense, lazy, useEffect, useRef, useState } from "react";
import { Globe, Monitor } from "@phosphor-icons/react";
import { BRAND } from "../../../shared/brand";
import type { BotSummary } from "../../../shared/types/bots";
import type { BotComputerScreen, BotComputerSeat } from "../../../shared/botScreen";
import { isBotsScopePin } from "../../../shared/botScreen";
import type { SessionToolUse } from "../../../shared/sessionToolUse";
import type { ToolHold } from "../../../shared/types/toolHolds";
import type { AgentChatRemoteWorkUse, OpenProjectBinding, TerminalSessionSummary } from "../../../shared/types";
import { openUrlInAdeBrowser } from "../../lib/openExternal";
import { isWebClientMode } from "../../lib/webClientMode";
import { browserHostLabel } from "../../lib/browserUrl";
import { RemoteBrowserTabViewer, useRemoteBrowserTabs } from "../chat/browser/RemoteBrowserTabs";
import { macDesktopWebApi } from "../chat/macDesktopWebStream";
import { ChatToolHoldStrip } from "../terminals/ToolHoldBar";
import { useBrowserSignInWaiting, useChatToolHolds } from "../../state/toolHoldStore";
import { WORK_TOOL_COMPONENTS, type WorkToolPanelProps } from "../terminals/workToolPanels";
import { desktopToolForMachinePlatform, remoteMachineHostPlatform, type DesktopWorkTool } from "../terminals/workTools";
import { BotScreenWebView } from "./BotScreenWebView";
import type { BotHomeView } from "./botHome";

const ChatBuiltInBrowserPanel = lazy(() => import("../chat/ChatBuiltInBrowserPanel").then((m) => ({ default: m.ChatBuiltInBrowserPanel })));

/** How long a home's project may take to be found before the pane says it is not there. */
const PIN_WAIT_MS = 4_000;

/** The two tools every scout has, open or not. */
type BotComputerTool = "browser" | "screen";

export function isBotComputerTool(tool: string | null): tool is BotComputerTool {
  return tool === "browser" || tool === "screen";
}

/** Where a scout's tools are, and what they show now (from `computerView`). */
export type BotToolSeat = {
  bot: BotSummary;
  home: BotHomeView;
  /** Null: the home's DAEX predates it, or the scout's chat has not started. */
  owner: BotComputerSeat | null;
  /** The runtime on the home that holds the tools (`useBotSeatPin`). */
  pin: OpenProjectBinding | null;
  sessionId: string | null;
  /** The home's platform; null until it answers. */
  platform: string | null;
  screen: BotComputerScreen | null;
  /** This computer's folder its browser tabs are kept under; null on another home. */
  browserRoot: string | null;
  browserUse: SessionToolUse | null;
  onDisplayChange: () => void;
};

/**
 * A scout without a project on DAEX Cloud has no DAEX browser there: its
 * browser is a window on its own screen, so the screen shows both.
 */
function browsesOnItsScreen(seat: Pick<BotToolSeat, "home" | "owner">): boolean {
  return seat.home.kind === "cloud" && seat.owner?.ownerKind !== "lane";
}

function screenToolOf(seat: Pick<BotToolSeat, "platform" | "screen">): DesktopWorkTool {
  if (seat.screen) return seat.screen.seat.startsWith("windows") ? "windows-desktop" : "mac-desktop";
  return desktopToolForMachinePlatform(seat.platform);
}

/**
 * What a tool's tab says beside its name: `needs` (it waits for the person),
 * `yours` (the person has it), `live` (the scout uses it now).
 */
export type BotToolMark = "needs" | "yours" | "live" | null;

export function botToolMark(hold: ToolHold | null | undefined, live: boolean): BotToolMark {
  if (hold) return hold.phase === "held" ? "yours" : "needs";
  return live ? "live" : null;
}

const MARK_WORDS: Record<NonNullable<BotToolMark>, string> = {
  needs: "It needs you here.",
  yours: "You have it.",
  live: "In use now.",
};

/** A tool tab's tooltip: whose it is, and what its mark means. */
export function botToolTabTitle(tool: BotComputerTool, seat: Pick<BotToolSeat, "home" | "owner" | "screen">, mark: BotToolMark): string {
  const { home, screen } = seat;
  const what = tool === "screen"
    ? screen?.seat === "windows-shared" ? "The PC's main desktop." : "A private screen, apart from yours."
    : browsesOnItsScreen(seat)
      ? "Its browser, with its own sign-ins."
      : home.kind === "this" ? "Its browser. It shares your sign-ins."
        : home.kind === "cloud" ? "Its browser." : `Its browser, with the sign-ins on ${home.label}.`;
  return mark ? `${what} ${MARK_WORDS[mark]}` : what;
}

/** The whole pane with nothing to show: what it is, the one next step, and its button when there is one. */
export function BotToolEmpty({ tool, title, hint, children, testId }: {
  /** Its browser; anything else shows a screen. */
  tool: string;
  title: string;
  hint?: string | null;
  children?: React.ReactNode;
  testId?: string;
}) {
  return (
    <div className="ade-bot-pane-empty" data-testid={testId ?? "bot-tool-empty"}>
      <span aria-hidden>{tool === "browser" ? <Globe size={22} weight="duotone" /> : <Monitor size={22} weight="duotone" />}</span>
      <p>{title}</p>
      {hint ? <p className="ade-bot-pane-hint">{hint}</p> : null}
      {children}
    </div>
  );
}

/* ── The open one ── */

/** The live tool: the Work tab's own pane, on the scout's home, with the same Take over. */
export function BotToolPane({ seat, tool, remoteWork, loading, takeOverSlot }: {
  seat: BotToolSeat;
  tool: BotComputerTool;
  remoteWork: AgentChatRemoteWorkUse[];
  loading: boolean;
  takeOverSlot: HTMLElement | null;
}) {
  const { bot, home, owner, pin, sessionId, browserUse } = seat;
  if (!owner || !pin) {
    if (loading) return <BotToolEmpty tool={tool} title="Connecting…" />;
    if (!owner) return <BotToolEmpty tool={tool} title={`${home.label} needs an update`} hint={`Update ${BRAND.NAME} there to open ${bot.name}'s ${tool} here.`} />;
    return <NoPinLine tool={tool} title={`${bot.project?.name ?? "Its project"} isn't open`} hint={`Open it in ${BRAND.NAME} on ${home.kind === "this" ? "this computer" : home.label}, then try again.`} />;
  }
  const onScreen = tool === "screen" || browsesOnItsScreen(seat);
  const workTool = onScreen ? screenToolOf(seat) : "browser";
  return (
    <div className="ade-bot-viewer" data-testid="bot-tool-pane" data-tool={tool}>
      <ChatToolHoldStrip
        key={workTool}
        chatSessionId={sessionId}
        tool={workTool}
        pin={pin}
        laneId={owner.ownerId}
        agentActivity={!onScreen && browserUse ? "using the browser" : null}
        // A screen that is off has nothing to take over; its pane has Start.
        takeOverSlot={onScreen && !seat.screen ? null : takeOverSlot}
        testIdPrefix={`bot-${tool}`}
      >
        {onScreen
          ? <BotScreenPane seat={seat} owner={owner} pin={pin} remoteWork={remoteWork} />
          : <BotBrowserPane seat={seat} owner={owner} pin={pin} remoteWork={remoteWork} />}
      </ChatToolHoldStrip>
    </div>
  );
}

/** The home's project is still being found; one that is not there says what to do. */
function NoPinLine({ tool, title, hint }: { tool: BotComputerTool; title: string; hint: string }) {
  const [late, setLate] = useState(false);
  useEffect(() => {
    const timer = setTimeout(() => setLate(true), PIN_WAIT_MS);
    return () => clearTimeout(timer);
  }, []);
  return <BotToolEmpty tool={tool} title={late ? title : "Connecting…"} hint={late ? hint : null} />;
}

type PaneProps = { seat: BotToolSeat; owner: BotComputerSeat; pin: OpenProjectBinding; remoteWork: AgentChatRemoteWorkUse[] };

function BotScreenPane({ seat, owner, pin, remoteWork }: PaneProps) {
  // A home that takes no person's commands for a scout's screen over sync: its picture and Stop only.
  if (isWebClientMode() && owner.ownerKind === "bot" && macDesktopWebApi()?.supportsFullPane?.(pin) !== true) {
    return <BotScreenWebView botId={owner.ownerId} pin={pin} />;
  }
  const Panel = WORK_TOOL_COMPONENTS[screenToolOf(seat)];
  return (
    <Panel
      {...botToolPanelProps({ laneId: owner.ownerId, runtimePin: pin, sessionId: seat.sessionId, remoteWork, hostPlatform: seat.platform })}
      desktopOwner={{ kind: owner.ownerKind, onDisplayChange: seat.onDisplayChange }}
    />
  );
}

/**
 * - A project's CTO: its lane's browser, as in any chat of that lane.
 * - Another scout on this computer: this DAEX's browser, on the scout's tabs.
 * - Another scout elsewhere: that computer's tabs, watched and taken over here.
 */
function BotBrowserPane({ seat, owner, pin, remoteWork }: PaneProps) {
  if (owner.ownerKind === "lane") {
    const Browser = WORK_TOOL_COMPONENTS.browser;
    return <Browser {...botToolPanelProps({ laneId: owner.ownerId, runtimePin: pin, sessionId: seat.sessionId, remoteWork, hostPlatform: seat.platform })} />;
  }
  if (pin.kind === "remote") return <BotRemoteBrowser seat={seat} owner={owner} pin={pin} />;
  if (!seat.browserRoot) return <BotToolEmpty tool="browser" title={`Restart ${BRAND.NAME} to open its browser here`} />;
  return (
    <Suspense fallback={null}>
      <ChatBuiltInBrowserPanel
        key={seat.sessionId ?? owner.ownerId}
        sessionId={seat.sessionId}
        projectRootOverride={seat.browserRoot}
        runtimePin={pin}
        onlyChatSessionId={seat.sessionId}
        flush
      />
    </Suspense>
  );
}

function BotRemoteBrowser({ seat, owner, pin }: { seat: BotToolSeat; owner: BotComputerSeat; pin: Extract<OpenProjectBinding, { kind: "remote" }> }) {
  const { bot, home, sessionId } = seat;
  const { tabs, presence, settled, silence, watchedTabId, watchedIsYours, watch } = useRemoteBrowserTabs(pin, owner.ownerId, sessionId);
  const browserHeld = useChatToolHolds(sessionId).get("browser")?.phase === "held";
  const heldByPerson = useBrowserSignInWaiting(sessionId) || browserHeld;
  // The page it has in front, once; after that the person's pick stands.
  const shownOnce = useRef(false);
  useEffect(() => {
    if (shownOnce.current || tabs.length === 0) return;
    shownOnce.current = true;
    if (!watchedTabId) watch((tabs.find((tab) => tab.active) ?? tabs[0]!).id);
  }, [tabs, watch, watchedTabId]);
  if (tabs.length === 0) {
    const [line, hint] = !settled ? [`Connecting to ${home.label}…`, null]
      : silence === "machine" ? [`${home.label} isn't answering`, "Trying again. Its pages show here when it answers."]
      : silence === "desktop" ? [`${BRAND.NAME} isn't open on ${home.label}`, `${bot.name}'s browser is part of the ${BRAND.NAME} app. Open the app there to see its pages.`]
      : ["No pages open", `Ask ${bot.name} to open a website. It shows here, and you can take over to sign in.`];
    return <BotToolEmpty tool="browser" title={line!} hint={hint} testId="bot-remote-browser-empty" />;
  }
  const busy = new Set(presence.map((entry) => entry.tabId).filter(Boolean));
  return (
    <div className="flex h-full min-h-0 flex-col" data-testid="bot-remote-browser">
      <div className="ade-bot-tabs" role="tablist" aria-label={`${bot.name}'s pages`}>
        {tabs.map((tab) => {
          const name = tab.title?.trim() || browserHostLabel(tab.url, { stripWww: true, fallbackToRaw: true }) || "New tab";
          return (
            <button key={tab.id} type="button" role="tab" aria-selected={tab.id === watchedTabId} title={tab.url ?? name} onClick={() => watch(tab.id)}>
              {busy.has(tab.id) ? <span className="kit-dot" data-state="accent" aria-label={`${bot.name} is using this page`} /> : null}
              <span className="truncate">{name}</span>
            </button>
          );
        })}
      </div>
      <div className="relative min-h-0 flex-1">
        {watchedTabId ? (
          <RemoteBrowserTabViewer
            key={`${pin.key}:${watchedTabId}`}
            pin={pin}
            machineName={home.label}
            tabId={watchedTabId}
            laneId={owner.ownerId}
            yours={watchedIsYours}
            takeOverAbove={!heldByPerson && tabs.some((tab) => tab.id === watchedTabId && tab.ownerChatSessionId === sessionId)}
            onClose={() => watch(null)}
            onOpenHere={(url) => openUrlInAdeBrowser(url, { runtimePin: pin })}
          />
        ) : <BotToolEmpty tool="browser" title="Pick a page to watch it" />}
      </div>
    </div>
  );
}

const NOOP = () => {};

/** The Work tool panes' props for a tool a scout drives: its address, and nothing of a Work chat's. */
export function botToolPanelProps(args: {
  laneId: string | null;
  runtimePin: OpenProjectBinding | null;
  sessionId: string | null;
  remoteWork: AgentChatRemoteWorkUse[];
  deviceMachines?: WorkToolPanelProps["deviceMachines"];
  hostPlatform?: string | null;
}): WorkToolPanelProps {
  return {
    laneId: args.laneId,
    laneRoot: null,
    activeLane: null,
    activeSession: { id: args.sessionId ?? "", remoteWork: args.remoteWork } as unknown as TerminalSessionSummary,
    runtimePin: args.runtimePin,
    panelSessionId: args.sessionId,
    terminalOwnerSessionId: null,
    toolContext: {
      supportsIosSimulator: !isBotsScopePin(args.runtimePin),
      isWebClient: isWebClientMode(),
      hostPlatform: remoteMachineHostPlatform(args.hostPlatform),
    },
    deviceMachines: args.deviceMachines ?? {},
    pinnedMachineOffline: false,
    pinnedMachineName: null,
    canInsertContext: false,
    shouldPersistPanelAttachment: false,
    resumingSession: false,
    selectedPath: null,
    selectedMode: null,
    selectedCommit: null,
    onSelectFile: NOOP,
    onSelectCommit: NOOP,
    onClearDiffSelection: NOOP,
    onAddAttachment: undefined,
    onAddBuiltInBrowserContext: undefined,
    onAttachBrowserTab: undefined,
    onAddAppControlContext: undefined,
    onAddIosContext: undefined,
    onAddContextAttachment: undefined,
    onInsertDraft: undefined,
    onAskAgent: null,
    deviceChoice: { machines: [], read: "ok", viewOnly: true, choose: null, cloudIphone: null as never },
    onResumeEndedSession: NOOP,
    onToolChange: NOOP,
    onClose: NOOP,
  };
}
