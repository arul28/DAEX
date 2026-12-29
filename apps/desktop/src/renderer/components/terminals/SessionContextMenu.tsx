import { useMemo, useState, useRef, useEffect, type ReactNode } from "react";
import { ContextMenuSurface } from "../ui/ContextMenu";
import {
  Alarm,
  Archive,
  ArrowBendUpRight,
  ArrowCounterClockwise,
  ArrowDown,
  ArrowsLeftRight,
  ArrowUp,
  ArrowUpRight,
  Bell,
  BellSlash,
  GearSix,
  ChatCircle,
  Check,
  CheckCircle,
  ClockCountdown,
  Copy,
  GitBranch,
  GitFork,
  Globe,
  Hash,
  Info,
  Lightning,
  Link,
  LinkSimple,
  PencilSimple,
  Prohibit,
  PushPin,
  PushPinSlash,
  Plus,
  Robot,
  SlidersHorizontal,
  Sparkle,
  SquaresFour,
  Stack,
  Stop,
  SunHorizon,
  UserCircleMinus,
  X,
  Tag,
  TerminalWindow,
  TextT,
  Trash,
  ArrowClockwise,
  ArrowSquareOut,
  Eye,
  EyeSlash,
} from "@phosphor-icons/react";
import { useNavigate } from "react-router-dom";
import { BRAND } from "../../../shared/brand";
import { useBot } from "../../state/botsStore";
import { scoutParentRoute } from "../bots/useMainScout";
import { ReportingParentIcon } from "../chat/ChatReportingMenu";
import { navigateToSpawnedChat } from "../chat/spawnNavigation";
import { usePopoutAction } from "../popout/popoutChats";
import { navigateToAppTarget } from "../../lib/openExternal";
import type {
  AgentChatSessionMetadataField,
  AutomationRuleSummary,
  LaneSummary,
  LaneType,
  OpenProjectBinding,
  TerminalSessionSummary,
  WorkBoardWaitingReason,
} from "../../../shared/types";
import { type WorkBoardMoveTarget } from "../../../shared/types/chat";
import { isTrackedAgentCliToolType } from "../../../shared/types/sessions";
import { sessionStatusChangeModel, type SessionStatusOption } from "../../lib/sessionStatusChange";
import { useClampedFixedPosition } from "../../hooks/useClampedFixedPosition";
import { cursorOwnsSessionName, isChatToolType, primarySessionLabel } from "../../lib/sessions";
import { isLiveChatToolType } from "../../../shared/sessionSpawnNesting";
import { sessionCanonicalUiState, sessionIsMidFlight } from "../../lib/terminalAttention";
import { useSessionMetadataGenerating } from "../../state/sessionMetadataGeneratingStore";
import { useChatLaunchRowState } from "../../state/chatLaunchStore";
import { cancelChatLaunch, retryChatLaunch } from "../chat/launch/chatLaunchActions";
import { showToast } from "../app/toast/toastStore";
import {
  ADE_FREE_MODELS_REPORTING_CHANGE_MESSAGE,
  ADE_FREE_MODELS_REPORTING_CHANGE_SHORT,
  isAdeFreeModelId,
} from "../../../shared/adeFreeModels";
import { extractError } from "../../lib/format";
import {
  isSessionSnoozed,
  resolveSnoozePresets,
  snoozeWakeLabel,
  type SnoozeDurationKey,
} from "../../lib/sessionSnooze";
import {
  DESTRUCTIVE_ITEM_CLASS,
  MENU_ITEM_CLASS,
  MenuRowIcon,
  MenuSectionLabel,
  MenuSeparator,
  MenuSubmenu,
} from "../ui/MenuSubmenu";
import { resolveOpenInTarget } from "../../../shared/editorTargets";
import { isAdeCloudBinding } from "../../../shared/adeCloud/binding";
import { useRemoteTargetState } from "../../state/projectMachines";
import { OpenInSubmenu } from "../ui/OpenInSubmenu";
import { LaneActionsSubmenu } from "./LaneActionsSubmenu";
import { useCloudLaneMenu } from "../cloudLane/useCloudLaneMenu";
import { WorkGroupGlyph } from "./WorkGroupUi";
import { sameWorkGroup, type SessionWorkGroup } from "../../../shared/workGroups";
import { useSessionNotificationMute } from "../activity/useSessionNotificationMute";
import { WorkManageLaneDialogHost } from "./WorkManageLaneDialogHost";
import {
  automationRulesReadable,
  removeAutomationRules,
  setSessionSettleOverride,
  restartAgentSession,
  archiveAgentCliSession,
  handoffAgentCliSession,
  runOnAwakeComputer,
  setChatSpawnKind,
  settleSession,
  snoozeSessionForDuration,
  unsettleSession,
  wakeSessionNow,
  SESSION_PIN_TOOLTIP,
  SESSION_UNPIN_TOOLTIP,
} from "./sessionLifecycleActions";
import {
  AutoHandoffModal,
  loadAutoHandoffRulesForSession,
} from "./AutoHandoffModal";
import type { ChatHandoffIntent } from "../../lib/chatHandoffIntent";
import { CrossMachineMoveSubmenu } from "./CrossMachineMoveSubmenu";
import { FallbackChainEditor } from "../chat/fallbackChain/FallbackChainEditor";
import { fallbackChainUnsupportedReason } from "../../../shared/chatFallbackChain";
import { isImeComposing } from "../../lib/imeComposition";
import { usePageKeydown } from "../app/usePageKeydown";
import {
  setLeadBackgroundActivityShown,
  useEffectiveSessionLead,
  useLeadBackgroundActivityShown,
} from "../leads/leadApi";

const SESSION_METADATA_GENERATION_ACTIONS: ReadonlyArray<{
  label: string;
  fields: AgentChatSessionMetadataField[];
  emphasis?: boolean;
  laneNameOnly?: boolean;
  primaryLabel?: string;
  primaryFields?: AgentChatSessionMetadataField[];
}> = [
  { label: "Generate chat title", fields: ["title"] },
  { label: "Generate lane name", fields: ["laneName"], laneNameOnly: true },
  { label: "Generate status line", fields: ["statusLine"] },
  {
    label: "Generate all three",
    fields: ["title", "laneName", "statusLine"],
    emphasis: true,
    primaryLabel: "Generate title & status",
    primaryFields: ["title", "statusLine"],
  },
];

/** Every resolved session lane shares the divider's menu and action wiring. */
export type SessionContextMenuLaneActions = {
  lane: LaneSummary;
  onToggleWorkPin?: (laneId: string) => void;
  workPinnedLaneIds?: string[];
};

export type SessionContextMenuExtras = {
  binding?: OpenProjectBinding | null;
  machineName?: string | null;
  /** Owning foreign machine slot id when opened from another machine's slice. */
  machineId?: string | null;
  laneType?: LaneType | null;
  fallbackWorktreePath?: string | null;
  /** Why the board files this row under Waiting, when the opening surface knows it. */
  waitingReason?: WorkBoardWaitingReason | null;
  /**
   * Present when nothing can change the row right now (its machine is
   * reconnecting or unavailable, or its lane is being deleted). The menu still
   * opens with safe local actions (Copy session ID, Copy deep link, Open in web).
   * A resting DAEX Cloud computer is not one: its rows have their own full menu.
   */
  readOnlyReason?: string | null;
  /** Absent for an archived, missing or unroutable lane. */
  laneActions?: SessionContextMenuLaneActions | null;
};

export type SessionContextMenuState = (SessionContextMenuExtras & {
  session: TerminalSessionSummary;
  x: number;
  y: number;
}) | null;

type SessionContextMenuProps = {
  menu: SessionContextMenuState;
  onSessionInfo: (session: TerminalSessionSummary, anchor: DOMRect, binding: OpenProjectBinding | null) => void;
  /**
   * Title of the chat that started this one, when it is known here. The
   * report items and the "Open" item name it; without it they say "the chat
   * that started it".
   */
  parentSessionTitle?: string | null;
  onClose: () => void;
  onStopRuntime: (
    args: { ptyId: string; sessionId: string },
    binding?: OpenProjectBinding | null,
  ) => void;
  onStopAndDelete: (
    session: TerminalSessionSummary,
    binding?: OpenProjectBinding | null,
  ) => void;
  onDeleteChat: (
    session: TerminalSessionSummary,
    binding?: OpenProjectBinding | null,
  ) => void;
  onDeleteSession: (
    session: TerminalSessionSummary,
    binding?: OpenProjectBinding | null,
  ) => void;
  deletingSessionId: string | null;
  onGoToLane: (
    session: TerminalSessionSummary,
    binding?: OpenProjectBinding | null,
  ) => void;
  onCopySessionId: (id: string) => void;
  onRename: (
    session: TerminalSessionSummary,
    newTitle: string,
    binding?: OpenProjectBinding | null,
  ) => void;
  onRegenerateMetadata?: (
    session: TerminalSessionSummary,
    fields: AgentChatSessionMetadataField[],
    binding?: OpenProjectBinding | null,
  ) => void;
  onSetChatTag?: (
    session: TerminalSessionSummary,
    tag: string | null,
    binding?: OpenProjectBinding | null,
  ) => void;
  /** `binding` is the row's machine when it is not this tab's, so the link names it. */
  onCopySessionDeepLink?: (session: TerminalSessionSummary, binding?: OpenProjectBinding | null) => void;
  onOpenSessionInWeb?: (session: TerminalSessionSummary, binding?: OpenProjectBinding | null) => void;
  onTogglePinned?: (session: TerminalSessionSummary) => void;
  /** Available workstream groups across machines for the Group submenu. */
  workGroups?: readonly SessionWorkGroup[];
  onAssignWorkGroup?: (
    session: TerminalSessionSummary,
    group: SessionWorkGroup | null,
    binding?: OpenProjectBinding | null,
  ) => void;
  onCreateWorkGroupForSession?: (
    session: TerminalSessionSummary,
    binding?: OpenProjectBinding | null,
  ) => void;
  /**
   * Move a row between the Work-board columns it can actually be in.
   *
   * The same action the board's drag uses (`session.moveOnBoard`): it owns the
   * lifecycle write, the host-authored message the agent reacts to, and the
   * refusal when a live card has to be answered first. Waiting is not a target
   * — it is derived from a snooze, a mid-CI PR, an outstanding review, an armed
   * wake, or a busy subagent.
   */
  onChangeStatus: (
    session: TerminalSessionSummary,
    target: WorkBoardMoveTarget,
    binding?: OpenProjectBinding | null,
  ) => void;
  /**
   * The fold's own reason this row is in Waiting, when the surface knows it.
   * Passed straight into `sessionStatusChangeModel` so the disabled Working
   * entry says "CI running" instead of a generic refusal.
   */
  statusWaitingReason?: WorkBoardWaitingReason | null;
  /**
   * Opens a handoff destination (local or another machine) in the chat pane.
   * The menu cannot open
   * those views itself: they are stateful inside `AgentChatPane`, so it records
   * the intent and the pane acts on it (see `chatHandoffIntent`).
   */
  onOpenChatHandoff: (
    session: TerminalSessionSummary,
    intent: ChatHandoffIntent,
    binding?: OpenProjectBinding | null,
    /** "remote": the machine to preselect in the full setup. */
    options?: { machine?: string | null },
  ) => void;
  pinnedSessionIds?: string[];
  /** Session ids currently in any work grid (drives the "Remove from grid" item). */
  gridSessionIds?: string[];
  onRemoveFromGrid?: (session: TerminalSessionSummary) => void;
  /** Lead actions: promote normal live chats, or customize/demote/save-as-scout/delete Leads. */
  onPromoteToLead?: (session: TerminalSessionSummary, binding?: OpenProjectBinding | null) => void;
  onCustomizeLead?: (
    session: TerminalSessionSummary,
    anchor: { x: number; y: number },
    binding?: OpenProjectBinding | null,
  ) => void;
  onDemoteFromLead?: (session: TerminalSessionSummary, binding?: OpenProjectBinding | null) => void;
  onSaveLeadAsScout?: (
    session: TerminalSessionSummary,
    binding?: OpenProjectBinding | null,
    machineName?: string | null,
    machineId?: string | null,
  ) => void;
  onDeleteLead?: (session: TerminalSessionSummary, binding?: OpenProjectBinding | null) => void;
};

/**
 * Shell. Owns nothing but the lane manage dialog, which has to outlive the menu
 * that opened it — "Manage Lane" closes the menu, so a dialog hosted inside the
 * panel would unmount in the same tick it was asked for.
 */
export function SessionContextMenu(props: SessionContextMenuProps) {
  const [managedLane, setManagedLane] = useState<{
    laneId: string;
    lane?: LaneSummary;
    binding?: OpenProjectBinding | null;
  } | null>(null);
  // Hosted here for the same reason the lane dialog is: opening it closes the
  // menu, so a modal mounted inside the panel would unmount in the same tick.
  const [autoHandoff, setAutoHandoff] = useState<{
    session: TerminalSessionSummary;
    binding?: OpenProjectBinding | null;
    existingRules: AutomationRuleSummary[];
  } | null>(null);
  // Same reason again: "Fallback chain…" closes the menu as it opens the editor.
  const [fallbackChain, setFallbackChain] = useState<{
    session: TerminalSessionSummary;
    binding: OpenProjectBinding;
  } | null>(null);

  return (
    <>
      {props.menu ? (
        <SessionContextMenuPanel
          {...props}
          menu={props.menu}
          onManageLane={(laneId, extras) => setManagedLane({ laneId, ...extras })}
          onOpenAutoHandoff={(args) => setAutoHandoff(args)}
          onOpenFallbackChain={(args) => setFallbackChain(args)}
        />
      ) : null}
      {fallbackChain && window.ade?.agentChat ? (
        <FallbackChainEditor
          key={`${fallbackChain.binding.key}:${fallbackChain.session.id}`}
          sessionId={fallbackChain.session.id}
          pin={fallbackChain.binding}
          api={window.ade.agentChat}
          chatTitle={fallbackChain.session.title}
          onClose={() => setFallbackChain(null)}
        />
      ) : null}
      {autoHandoff ? (
        <AutoHandoffModal
          session={autoHandoff.session}
          binding={autoHandoff.binding}
          existingRules={autoHandoff.existingRules}
          onClose={() => setAutoHandoff(null)}
        />
      ) : null}
      {managedLane ? (
        <WorkManageLaneDialogHost
          laneId={managedLane.laneId}
          lane={managedLane.lane}
          runtimePin={managedLane.binding ?? undefined}
          onClose={() => setManagedLane(null)}
        />
      ) : null}
    </>
  );
}

function SessionContextMenuPanel({
  menu,
  onSessionInfo,
  onClose,
  onStopRuntime,
  onStopAndDelete,
  onDeleteChat,
  onDeleteSession,
  deletingSessionId,
  onGoToLane,
  onCopySessionId,
  onRename,
  onRegenerateMetadata,
  onSetChatTag,
  onCopySessionDeepLink,
  onOpenSessionInWeb,
  onTogglePinned,
  workGroups = [],
  onAssignWorkGroup,
  onCreateWorkGroupForSession,
  onChangeStatus,
  statusWaitingReason,
  onOpenChatHandoff,
  pinnedSessionIds,
  gridSessionIds,
  onRemoveFromGrid,
  onPromoteToLead,
  onCustomizeLead,
  onDemoteFromLead,
  onSaveLeadAsScout,
  onDeleteLead,
  onManageLane,
  onOpenAutoHandoff,
  onOpenFallbackChain,
  parentSessionTitle = null,
}: Omit<SessionContextMenuProps, "menu"> & {
  menu: NonNullable<SessionContextMenuState>;
  onManageLane: (
    laneId: string,
    extras?: { lane?: LaneSummary; binding?: OpenProjectBinding | null },
  ) => void;
  onOpenAutoHandoff: (args: {
    session: TerminalSessionSummary;
    binding?: OpenProjectBinding | null;
    existingRules: AutomationRuleSummary[];
  }) => void;
  onOpenFallbackChain: (args: { session: TerminalSessionSummary; binding: OpenProjectBinding }) => void;
}) {
  const [renaming, setRenaming] = useState(false);
  const [tagging, setTagging] = useState(false);
  // Captured when the submenu opens rather than on every render: a list that
  // re-resolved mid-render could drop the row the pointer is already over if
  // the 17:00 boundary happened to pass while the menu was open.
  const [snoozePresets, setSnoozePresets] = useState(() => resolveSnoozePresets());
  const [draft, setDraft] = useState("");
  /**
   * Auto-handoff rules already scoped to this chat. `null` means "not answered
   * yet": the menu paints immediately and the row settles from "Auto handoff…"
   * to "Edit auto handoff…" when the list comes back, because a context menu
   * that waits on IPC before it appears is a broken context menu.
   */
  const [scopedHandoffRules, setScopedHandoffRules] = useState<AutomationRuleSummary[] | null>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const finalizedRef = useRef(false);
  const {
    session,
    binding = null,
    laneActions = null,
    laneType = null,
    machineId,
    x,
    y,
  } = menu;
  const notificationMute = useSessionNotificationMute(session.id);
  const cloud = useCloudLaneMenu({ laneId: session.laneId, laneName: session.laneName, pin: binding, chatId: session.id, onClose });
  // Header and grid rows can outlive their union slice. Check the session's
  // own connection even then. Resting Cloud actions run on the account.
  const remote = binding?.kind === "remote" && !isAdeCloudBinding(binding) ? binding : null;
  const targetState = useRemoteTargetState(remote?.targetId ?? null);
  const readOnlyReason = menu.readOnlyReason ?? (
    remote && targetState === "offline" && !cloud?.rest
      ? `${remote.runtimeName || "The machine"} is unavailable`
      : null
  );
  const { ref: menuRef, position: clampedPosition } = useClampedFixedPosition(
    { x, y },
    `${renaming}:${notificationMute.available}:${readOnlyReason ?? ""}:${cloud?.rest ?? ""}:${cloud?.wake?.key ?? ""}`,
  );

  // Nested panels consume Escape first. Once back on a session row it
  // dismisses the outer menu and the surface restores the previous focus.
  usePageKeydown((event) => {
    if (event.key !== "Escape" || event.defaultPrevented || isImeComposing(event)) return;
    event.preventDefault();
    onClose();
  });

  // Reset inline edit state when the target menu changes.
  useEffect(() => {
    setRenaming(false);
    setTagging(false);
    setDraft("");
    finalizedRef.current = false;
  }, [menu]);

  // Focus whichever inline editor was opened.
  useEffect(() => {
    if ((renaming || tagging) && inputRef.current) {
      inputRef.current.focus();
      inputRef.current.select();
    }
  }, [renaming, tagging]);

  // Measure at the menu's natural width even at the right edge. The viewport
  // portal keeps tall lane submenus above the Work title bar.
  const surfaceProps = {
    menuRef,
    role: "menu" as const,
    label: "Session actions",
    left: clampedPosition?.left ?? x,
    top: clampedPosition?.top ?? y,
    positioned: Boolean(clampedPosition),
    onClose,
    portal: true,
    className: "w-max min-w-[180px] max-w-[calc(100vw_/_var(--ade-web-zoom-factor,1)_-_16px)] max-h-[calc(100vh_/_var(--ade-web-zoom-factor,1)_-_16px)] overflow-y-auto",
  };
  const isRunning = session.status === "running";
  const isChat = isChatToolType(session.toolType);
  // A T3 Code copy archives and deletes like a chat, but no agent runs behind it.
  const isLiveChat = isLiveChatToolType(session.toolType);
  const effectiveLead = useEffectiveSessionLead(session.id, session.lead);
  const isLead = isLiveChat && Boolean(effectiveLead);
  const leadBackgroundShown = useLeadBackgroundActivityShown(isLead ? session.id : null);
  const navigate = useNavigate();
  const parentBotId = session.parentBotId;
  const parentRoute = scoutParentRoute(parentBotId, session.parentIdentityKey);
  const parentBot = useBot(parentBotId);
  const parentName = parentBotId ? parentBot?.name ?? BRAND.BOT_NOUN : parentSessionTitle?.trim() || "the chat that started it";
  // An agent CLI (Claude Code, Codex, …) hands off, archives and deletes like a chat.
  const isAgentCli = !isChat && Boolean(session.tracked) && isTrackedAgentCliToolType(session.toolType ?? null);
  const canRename = !cursorOwnsSessionName(session);
  const isPrimaryLane = laneType === "primary";
  const isRegeneratingMetadata = Boolean(useSessionMetadataGenerating(session.id));
  const launchRow = useChatLaunchRowState(session.id);
  const launchPending = Boolean(launchRow?.pending);
  const atRest = Boolean(cloud?.rest);
  // The chat's own machine, as with the fallback chain.
  const popoutAction = usePopoutAction(useMemo(
    () => (isChat && !launchPending && binding && session.laneId
      ? { kind: "chat" as const, sessionId: session.id, laneId: session.laneId, pin: binding, provider: null, title: primarySessionLabel(session) }
      : null),
    [binding, isChat, launchPending, session],
  ));
  useEffect(() => {
    // Bail before the await when there is no automations surface at all, so a
    // window without it never schedules a state write it cannot answer.
    // A chat still being set up or on a machine that is not awake has no live
    // rules to read, and its menu does not offer them.
    if (!isLiveChat || launchPending || Boolean(readOnlyReason) || atRest || !automationRulesReadable()) {
      setScopedHandoffRules(null);
      return undefined;
    }
    let cancelled = false;
    setScopedHandoffRules(null);
    void loadAutoHandoffRulesForSession(session.id, binding).then((rules) => {
      if (cancelled) return;
      // `null` is a failed/unavailable read and stays null, which keeps the
      // Auto handoff item disabled rather than opening the editor on defaults
      // that would delete rules this read never saw.
      setScopedHandoffRules(rules);
    });
    return () => { cancelled = true; };
  }, [atRest, binding, isLiveChat, launchPending, readOnlyReason, session.id]);
  const canonicalPhase = sessionCanonicalUiState(session).phase;
  const isActivelyRunning = sessionIsMidFlight(session);
  // Snooze is a visibility overlay, so it is read from the shared snooze
  // derivation and never inferred from the canonical phase.
  const isSnoozed = isSessionSnoozed(session);
  const statusModel = sessionStatusChangeModel({
    session,
    waitingReason: statusWaitingReason ?? null,
    isLead: Boolean(effectiveLead),
  });
  /** Every status entry is the same write as a board drop. */
  const changeStatus = (target: WorkBoardMoveTarget): void => {
    onChangeStatus(session, target, binding);
  };
  const snoozeWake = isSnoozed ? snoozeWakeLabel(session.snoozedUntil) : null;
  const isSettled = canonicalPhase === "settled"
    // A settled row that is mid-turn reads Working (a settle only holds at
    // rest), but the declaration is still there and the person may want to
    // withdraw it before the row goes idle and re-settles.
    || Boolean(session.settledAt)
    || session.settleOverride === "settled";
  const isDeclaredSettled = Boolean(session.settledAt);
  const canStopRuntime = isRunning && Boolean(session.ptyId) && !isChat;
  const chooseSnooze = (key: SnoozeDurationKey) => {
    void snoozeSessionForDuration(session, key, Date.now(), binding);
    onClose();
  };

  const commitRename = () => {
    if (finalizedRef.current) return;
    finalizedRef.current = true;
    const trimmed = draft.trim();
    if (trimmed.length > 0 && canRename) {
      onRename(session, trimmed, binding);
    }
    onClose();
  };
  const commitTag = () => {
    if (finalizedRef.current) return;
    finalizedRef.current = true;
    const trimmed = draft.trim();
    onSetChatTag?.(session, trimmed.length ? trimmed : null, binding);
    onClose();
  };

  const renameInput = (
    <div className="px-3 py-1.5">
      <input
        ref={inputRef}
        type="text"
        aria-label="Rename session"
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (isImeComposing(e)) return;
          if (e.key === "Enter") { e.preventDefault(); commitRename(); }
          if (e.key === "Escape") { e.preventDefault(); finalizedRef.current = true; onClose(); }
        }}
        onBlur={commitRename}
        className="w-full rounded border border-border/30 bg-transparent px-2 py-1 text-xs text-[--color-fg] outline-none focus:border-[--color-accent]"
        placeholder="Enter title..."
        maxLength={48}
      />
    </div>
  );

  const tagInput = (
    <div className="px-3 py-1.5">
      <input
        ref={inputRef}
        type="text"
        aria-label="Set Claude session tag"
        value={draft}
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (isImeComposing(e)) return;
          if (e.key === "Enter") { e.preventDefault(); commitTag(); }
          if (e.key === "Escape") { e.preventDefault(); finalizedRef.current = true; onClose(); }
        }}
        onBlur={commitTag}
        className="w-full rounded border border-border/30 bg-transparent px-2 py-1 text-xs text-[--color-fg] outline-none focus:border-[--color-accent]"
        placeholder="Tag (empty clears)..."
        maxLength={48}
      />
    </div>
  );

  /**
   * The status entries, rendered from the shared model so the menu, the board
   * and the tests agree on what a row can become:
   *
   *   Working     only when the session is ALREADY live. A status change cannot
   *               start a model, so an idle row is refused with that reason
   *               instead of being moved somewhere it will not stay.
   *   Needs you   always. The write is a person parking the row for themselves.
   *   Done        always, except over a live provider card (the card, not the
   *               settle, is what has to be answered) and a terminal waiting at
   *               its own prompt with no recorded hand.
   *   Unsettle,   the reverse of Done, shown while the row is declared settled
   *   Keep active (Keep active also pins it so a clean exit cannot re-settle it).
   *   Snoozed     the presets, or Wake now when the row is snoozed — the reverse
   *               state lives where the way in lives.
   *
   * Waiting is deliberately absent: it is derived from a snooze, a mid-CI PR,
   * an outstanding review, an armed wake, or a busy subagent, never asserted.
   */
  const statusDisabledItemClass =
    "flex w-full cursor-not-allowed items-center gap-2 rounded px-3 py-1.5 text-left text-xs text-muted-fg/45";
  const reportBackBlocked = isAdeFreeModelId(session.modelId) || isAdeFreeModelId(session.model);
  /** The presets, or Wake now when the row is snoozed. */
  const snoozeItems = isSnoozed ? (
      <button
        role="menuitem"
        type="button"
        className={MENU_ITEM_CLASS}
        onClick={() => { void wakeSessionNow(session, binding); onClose(); }}
      >
        <MenuRowIcon icon={Alarm} />
        Wake now
        {snoozeWake ? (
          <span className="ml-auto shrink-0 text-[10px] text-muted-fg/50">{snoozeWake}</span>
        ) : null}
      </button>
    ) : (
      <>
        {snoozePresets.map((preset) => (
          <button
            role="menuitem"
            key={preset.key}
            type="button"
            className={MENU_ITEM_CLASS}
            data-testid={`session-menu-status-snooze-${preset.key}`}
            onClick={() => chooseSnooze(preset.key)}
          >
            <MenuRowIcon icon={ClockCountdown} />
            {preset.label}
            <span className="ml-auto shrink-0 pl-4 text-[10px] text-muted-fg/50">
              {preset.whenLabel}
            </span>
          </button>
        ))}
      </>
    );
  const statusMenuContent = (
    <>
      {statusModel.options
        .filter((option): option is SessionStatusOption & { target: WorkBoardMoveTarget } => option.target !== "snoozed")
        .map((option) => {
          const Icon = option.target === "working"
            ? Lightning
            : option.target === "needs_you" ? Bell : CheckCircle;
          const current = option.current;
          const enabled = option.enabled && !current;
          return (
            <button
              role="menuitem"
              key={option.target}
              type="button"
              data-testid={`session-menu-status-${option.target}`}
              className={enabled ? MENU_ITEM_CLASS : statusDisabledItemClass}
              disabled={!enabled}
              title={option.reason
                ?? (current ? `Already ${option.label.toLowerCase()}` : undefined)}
              onClick={() => {
                if (!enabled) return;
                changeStatus(option.target);
                onClose();
              }}
            >
              <MenuRowIcon icon={current ? Check : Icon} />
              {option.label}
              {!option.enabled && option.reason ? (
                <span
                  className="ml-auto max-w-[170px] truncate pl-4 text-[10px] text-muted-fg/50"
                  title={option.reason}
                >
                  {option.reason}
                </span>
              ) : null}
            </button>
          );
        })}

      {isSettled ? (
        <>
          <button
            role="menuitem"
            type="button"
            className={MENU_ITEM_CLASS}
            onClick={() => {
              // Declared settles clear the column; derived settles have no
              // column to clear, so the keep-active pin is the only unsettle.
              // Both branches live in the shared lifecycle action.
              void unsettleSession(session, binding);
              onClose();
            }}
          >
            <MenuRowIcon icon={ArrowCounterClockwise} />
            Unsettle
          </button>
          {isDeclaredSettled ? (
            <button
              role="menuitem"
              type="button"
              className={MENU_ITEM_CLASS}
              title="Pin this session active so a clean exit cannot re-settle it"
              onClick={() => { void setSessionSettleOverride(session, "active", binding); onClose(); }}
            >
              <MenuRowIcon icon={Lightning} />
              Keep active
            </button>
          ) : null}
        </>
      ) : null}

      {isLead ? null : (
        <>
          <MenuSeparator />
          <MenuSectionLabel>Snooze</MenuSectionLabel>
          {snoozeItems}
        </>
      )}
    </>
  );

  // Tag writes need a live Claude SDK runtime (updateSession throws for ended
  // sessions), so the item is only enabled while one runs.
  const canSetTag = session.toolType === "claude-chat" && isRunning;

  const deletingLabel = deletingSessionId === session.id ? "Deleting…" : null;

  const metadataActions = SESSION_METADATA_GENERATION_ACTIONS.filter((action) => {
    const fields = isPrimaryLane && action.primaryFields ? action.primaryFields : action.fields;
    if (isAgentCli) return canRename && fields.length === 1 && fields[0] === "title";
    return canRename || !fields.includes("title");
  });
  const offersTag = canSetTag && Boolean(onSetChatTag);
  const offersMetadata = Boolean(onRegenerateMetadata) && metadataActions.length > 0;
  const showNameStatusSubmenu = (isLiveChat || isAgentCli) && (offersMetadata || offersTag);
  const renderNameStatusContent = (): ReactNode => {
    // The inline fields replace the rows inside the open submenu, so the menu
    // itself never changes size under the pointer.
    if (renaming) return renameInput;
    if (tagging) return tagInput;
    return (
      <>
        {canRename ? renameItem : null}
        {offersTag ? (
          <button
            role="menuitem"
            type="button"
            className={MENU_ITEM_CLASS}
            onClick={() => {
              finalizedRef.current = false;
              setDraft(session.claudeTag ?? "");
              setTagging(true);
            }}
          >
            <MenuRowIcon icon={Tag} />
            Set tag
          </button>
        ) : null}
        {offersMetadata && onRegenerateMetadata ? (
          <>
            {canRename || offersTag ? <MenuSeparator /> : null}
            {metadataActions.map((action) => {
              const label = isAgentCli ? "Generate title" : isPrimaryLane && action.primaryLabel ? action.primaryLabel : action.label;
              const fields = isPrimaryLane && action.primaryFields ? action.primaryFields : action.fields;
              const disabled = isRegeneratingMetadata || (action.laneNameOnly === true && isPrimaryLane);
              return (
                <button
                  role="menuitem"
                  key={action.label}
                  type="button"
                  className={`${MENU_ITEM_CLASS}${action.laneNameOnly ? " disabled:cursor-not-allowed disabled:text-muted-fg/45" : ""}${action.emphasis ? " font-medium" : ""}`}
                  disabled={disabled}
                  title={action.laneNameOnly && isPrimaryLane ? "The main checkout keeps its name" : undefined}
                  onClick={() => { onRegenerateMetadata(session, fields, binding); onClose(); }}
                >
                  <MenuRowIcon icon={Sparkle} />
                  {isRegeneratingMetadata ? "Generating…" : label}
                </button>
              );
            })}
          </>
        ) : null}
      </>
    );
  };

  const renameItem = (
    <button
      role="menuitem"
      type="button"
      className={MENU_ITEM_CLASS}
      onClick={() => { finalizedRef.current = false; setDraft(session.title); setRenaming(true); }}
    >
      <MenuRowIcon icon={PencilSimple} />
      Rename
    </button>
  );
  const renderIdentityContent = (): ReactNode => {
    if (showNameStatusSubmenu) {
      return (
        <MenuSubmenu
          role="menuitem"
          label={isAgentCli ? "Name" : canRename ? "Name & status" : "Status"}
          icon={<MenuRowIcon icon={TextT} />}
          className={MENU_ITEM_CLASS}
          data-testid="session-menu-name-status"
          title={isAgentCli ? "Rename or generate a title" : canRename ? "Rename this chat or refresh its visible metadata with AI" : "Refresh status metadata; rename this agent on cursor.com"}
        >
          {renderNameStatusContent()}
        </MenuSubmenu>
      );
    }
    return renaming ? renameInput : canRename ? renameItem : null;
  };

  // A chat whose lane is still being set up does not exist on any machine
  // yet: rename, status, hand off, snooze, restart and delete would all act
  // on a chat that is not there. Its menu holds only what is safe now: the
  // setup's own Retry and Cancel (the card's buttons), Pin, the grid, and
  // the id. Everything else comes back when the chat starts.
  const pinned = (pinnedSessionIds ?? []).includes(session.id);
  const pinAndGridItems = (
    <>
      {onTogglePinned ? (
        <button
          role="menuitem"
          type="button"
          className={MENU_ITEM_CLASS}
          title={pinned ? SESSION_UNPIN_TOOLTIP : SESSION_PIN_TOOLTIP}
          onClick={() => { onTogglePinned(session); onClose(); }}
        >
          <MenuRowIcon icon={pinned ? PushPinSlash : PushPin} />
          {pinned ? "Unpin" : "Pin"}
        </button>
      ) : null}
      {onRemoveFromGrid && (gridSessionIds ?? []).includes(session.id) ? (
        <button
          role="menuitem"
          type="button"
          className={MENU_ITEM_CLASS}
          onClick={() => { onRemoveFromGrid(session); onClose(); }}
        >
          <MenuRowIcon icon={SquaresFour} />
          Remove from grid
        </button>
      ) : null}
    </>
  );

  if (launchRow && launchPending) {
    /** The card shows a failed press; the menu is gone by then, so a toast says it. */
    const runSetupAction = (action: string, run: () => Promise<void>) => {
      void run().catch((error: unknown) => {
        console.warn(`[SessionContextMenu] ${action} failed`, error);
        showToast({ id: `chat-launch-action-failed:${session.id}`, title: `${action} failed`, message: extractError(error), tone: "error" });
      });
      onClose();
    };
    return (
      <ContextMenuSurface {...surfaceProps}>
        <MenuSectionLabel>{launchRow.failed ? "Setup failed" : "Setting up the lane"}</MenuSectionLabel>
        {launchRow.failed ? (
          <button
            role="menuitem"
            type="button"
            data-testid="session-menu-launch-retry"
            className={MENU_ITEM_CLASS}
            onClick={() => runSetupAction("Retry setup", () => retryChatLaunch(session.id))}
          >
            <MenuRowIcon icon={ArrowClockwise} />
            Retry setup
          </button>
        ) : null}
        <button
          role="menuitem"
          type="button"
          data-testid="session-menu-launch-cancel"
          className={DESTRUCTIVE_ITEM_CLASS}
          title="Stops the setup and removes the lane it made. Your message goes back into the prompt box."
          onClick={() => runSetupAction("Cancel setup", () => cancelChatLaunch(session.id))}
        >
          <MenuRowIcon icon={Prohibit} danger />
          Cancel setup
        </button>
        <MenuSeparator />
        {pinAndGridItems}
        <button
          role="menuitem"
          type="button"
          className={MENU_ITEM_CLASS}
          onClick={() => { onCopySessionId(session.id); onClose(); }}
        >
          <MenuRowIcon icon={Hash} />
          Copy session ID
        </button>
      </ContextMenuSurface>
    );
  }

  // Rows the live menu and the resting one share.
  const muteItem = notificationMute.available ? (
    <button
      role="menuitem"
      type="button"
      className={MENU_ITEM_CLASS}
      data-testid="session-menu-mute-notifications"
      title="Applies on every device"
      onClick={() => { notificationMute.toggle(); onClose(); }}
    >
      <MenuRowIcon icon={notificationMute.muted ? Bell : BellSlash} />
      {notificationMute.muted ? "Unmute notifications" : "Mute notifications"}
    </button>
  ) : null;
  const openParentItem = parentRoute || session.orchestrationParentSessionId ? (
    <button
      role="menuitem"
      type="button"
      className={MENU_ITEM_CLASS}
      data-testid="session-menu-open-parent"
      onClick={() => {
        if (parentRoute) navigate(parentRoute);
        else navigateToSpawnedChat(session.orchestrationParentSessionId, null, binding);
        onClose();
      }}
    >
      {parentBotId ? <ReportingParentIcon look={parentBot?.look} /> : <MenuRowIcon icon={ArrowSquareOut} />}
      <span className="min-w-0 truncate">Open {parentName}</span>
    </button>
  ) : null;
  const goToLaneItem = (
    <button
      role="menuitem"
      type="button"
      className={MENU_ITEM_CLASS}
      onClick={() => { onGoToLane(session, binding); onClose(); }}
    >
      <MenuRowIcon icon={GitBranch} />
      Go to lane
    </button>
  );
  // Resting Cloud rows already show Go to lane above the submenu.
  const renderLaneActions = (leadingRows?: ReactNode): ReactNode => laneActions && binding ? (
    <LaneActionsSubmenu
      {...laneActions}
      binding={binding}
      machineId={machineId}
      onClose={onClose}
      onManageLane={onManageLane}
      triggerClassName={MENU_ITEM_CLASS}
      leadingRows={leadingRows}
    />
  ) : null;
  const openInWebItem = onOpenSessionInWeb ? (
    <button
      role="menuitem"
      type="button"
      className={MENU_ITEM_CLASS}
      onClick={() => { onOpenSessionInWeb(session, binding); onClose(); }}
    >
      <MenuRowIcon icon={Globe} />
      Open in web
    </button>
  ) : null;
  const copyItems = (
    <MenuSubmenu role="menuitem" label="Copy" icon={<MenuRowIcon icon={Copy} />} className={MENU_ITEM_CLASS}>
      <button
        role="menuitem"
        type="button"
        className={MENU_ITEM_CLASS}
        onClick={() => { onCopySessionId(session.id); onClose(); }}
      >
        <MenuRowIcon icon={Hash} />
        Session ID
      </button>
      {onCopySessionDeepLink ? (
        <button
          role="menuitem"
          type="button"
          className={MENU_ITEM_CLASS}
          onClick={() => { onCopySessionDeepLink(session, binding); onClose(); }}
        >
          <MenuRowIcon icon={Link} />
          Session deep link
        </button>
      ) : null}
    </MenuSubmenu>
  );
  const restartItem = (
    <button
      role="menuitem"
      type="button"
      data-testid="session-menu-restart-agent"
      className={MENU_ITEM_CLASS}
      title="Fresh provider process, same conversation: picks up new skills, plugins, and MCP servers"
      onClick={() => { void restartAgentSession(session, binding); onClose(); }}
    >
      <MenuRowIcon icon={ArrowClockwise} />
      Restart agent session
    </button>
  );
  const deleteItem = (
    <button
      role="menuitem"
      type="button"
      data-testid={isLead ? "session-menu-delete-lead" : undefined}
      className={DESTRUCTIVE_ITEM_CLASS}
      disabled={deletingSessionId === session.id}
      onClick={() => {
        if (isLead && onDeleteLead) {
          onDeleteLead(session, binding);
        } else {
          (isChat ? onDeleteChat : onDeleteSession)(session, binding);
        }
        onClose();
      }}
    >
      <MenuRowIcon icon={Trash} danger />
      {deletingLabel ?? (isLead ? "Delete Lead…" : isChat ? "Delete chat" : "Delete session")}
    </button>
  );
  const continueInCli = !isActivelyRunning && !session.orchestrationParentSessionId && !session.launchedBySessionId && !isLead ? (
    <MenuSubmenu role="menuitem" label="Continue this thread in…" icon={<MenuRowIcon icon={TerminalWindow} />} className={MENU_ITEM_CLASS}>
      {(["codex-cli", "claude-cli"] as const).map(intent => (
        <button
          key={intent}
          role="menuitem"
          type="button"
          className={MENU_ITEM_CLASS}
          onClick={() => {
            if (cloud?.rest === "asleep") {
              void runOnAwakeComputer("Hand off", session.id, binding, pin => onOpenChatHandoff(session, intent, pin));
            } else {
              onOpenChatHandoff(session, intent, binding);
            }
            onClose();
          }}
        >
          <MenuRowIcon icon={TerminalWindow} />
          {intent === "codex-cli" ? "Codex CLI…" : "Claude Code CLI…"}
        </button>
      ))}
    </MenuSubmenu>
  ) : null;

  const cliHandoffItems = (
    <>
      <button
        role="menuitem"
        type="button"
        data-testid="session-menu-cli-fork"
        className={MENU_ITEM_CLASS}
        title="A new chat that carries this CLI's conversation"
        onClick={() => { void handoffAgentCliSession(session, "fork", binding); onClose(); }}
      >
        <MenuRowIcon icon={GitFork} />
        Fork into a chat
      </button>
      <button
        role="menuitem"
        type="button"
        data-testid="session-menu-cli-brief"
        className={MENU_ITEM_CLASS}
        title="A new chat that starts from a short brief of this CLI's work"
        onClick={() => { void handoffAgentCliSession(session, "brief", binding); onClose(); }}
      >
        <MenuRowIcon icon={ArrowBendUpRight} />
        Hand off with a brief
      </button>
    </>
  );

  const workGroupItem = onAssignWorkGroup || onCreateWorkGroupForSession ? (
    <MenuSubmenu
      role="menuitem"
      label="Workstream group"
      hint={session.workGroup?.name}
      icon={<MenuRowIcon icon={Stack} />}
      className={MENU_ITEM_CLASS}
      data-testid="session-menu-work-group"
    >
      {workGroups.map((group) => {
        const inGroup = sameWorkGroup(session.workGroup, group);
        return (
          <button
            role="menuitem"
            key={group.id}
            type="button"
            className={MENU_ITEM_CLASS}
            onClick={() => {
              onAssignWorkGroup?.(session, inGroup ? null : group, binding);
              onClose();
            }}
          >
            <WorkGroupGlyph icon={group.icon} color={group.color} size={13} />
            <span className="min-w-0 flex-1 truncate">{group.name}</span>
            {inGroup ? <Check size={11} weight="bold" className="ml-auto shrink-0 text-[var(--color-accent)]" /> : null}
          </button>
        );
      })}
      {workGroups.length > 0 ? <MenuSeparator /> : null}
      {onCreateWorkGroupForSession ? (
        <button
          role="menuitem"
          type="button"
          className={MENU_ITEM_CLASS}
          data-testid="session-menu-work-group-new"
          onClick={() => {
            onCreateWorkGroupForSession(session, binding);
            onClose();
          }}
        >
          <MenuRowIcon icon={Plus} />
          New group…
        </button>
      ) : null}
      {session.workGroup && onAssignWorkGroup ? (
        <button
          role="menuitem"
          type="button"
          className={MENU_ITEM_CLASS}
          data-testid="session-menu-work-group-remove"
          onClick={() => {
            onAssignWorkGroup(session, null, binding);
            onClose();
          }}
        >
          <MenuRowIcon icon={X} />
          Remove from group
        </button>
      ) : null}
    </MenuSubmenu>
  ) : null;

  if (readOnlyReason) {
    // Pin writes to the owning runtime (`sessions.updateMeta`), so omit it while
    // the computer is asleep/offline/reconnecting; keep only local/read-only actions.
    const inGrid = Boolean(onRemoveFromGrid && (gridSessionIds ?? []).includes(session.id));
    const hasTopItems = inGrid || Boolean(onOpenSessionInWeb);
    return (
      <ContextMenuSurface {...surfaceProps}>
        <MenuSectionLabel>{readOnlyReason}</MenuSectionLabel>
        {inGrid && onRemoveFromGrid ? (
          <button
            role="menuitem"
            type="button"
            className={MENU_ITEM_CLASS}
            onClick={() => { onRemoveFromGrid(session); onClose(); }}
          >
            <MenuRowIcon icon={SquaresFour} />
            Remove from grid
          </button>
        ) : null}
        {openInWebItem}
        {hasTopItems ? <MenuSeparator /> : null}
        <button
          role="menuitem"
          type="button"
          data-testid="session-menu-copy-id"
          className={MENU_ITEM_CLASS}
          onClick={() => { onCopySessionId(session.id); onClose(); }}
        >
          <MenuRowIcon icon={Hash} />
          Copy session ID
        </button>
        {onCopySessionDeepLink ? (
          <button
            role="menuitem"
            type="button"
            data-testid="session-menu-copy-deep-link"
            className={MENU_ITEM_CLASS}
            onClick={() => { onCopySessionDeepLink(session, binding); onClose(); }}
          >
            <MenuRowIcon icon={Link} />
            Copy session deep link
          </button>
        ) : null}
      </ContextMenuSurface>
    );
  }

  // Its DAEX Cloud computer is asleep or was deleted. The account takes these
  // changes and the computer makes them at its next wake; Hand off and Restart
  // wake it first. What only a live agent can do is left out.
  if (cloud?.rest) {
    return (
      <ContextMenuSurface {...surfaceProps}>
        <MenuSectionLabel>{cloud.label}</MenuSectionLabel>
        {/* What a Lead is lives on its computer, so these wait for a wake. */}
        {isLead && cloud.rest === "asleep" ? ([
          { key: "customize", label: "Customize Lead…", icon: SlidersHorizontal },
          { key: "save-as-scout", label: "Save as Scout…", icon: Robot },
          { key: "demote", label: "Demote to chat", icon: UserCircleMinus },
        ]).map((item) => (
          <button
            role="menuitem"
            key={item.key}
            type="button"
            className={statusDisabledItemClass}
            disabled
            data-testid={`session-menu-rest-lead-${item.key}`}
          >
            <MenuRowIcon icon={item.icon} />
            {item.label}
            <span className="ml-auto shrink-0 pl-4 text-[10px] text-muted-fg/50">Wake to change</span>
          </button>
        )) : null}
        {cloud.wake ? (
          <button type="button" role="menuitem" className={MENU_ITEM_CLASS} data-testid="session-menu-cloud-wake" onClick={cloud.wake.onSelect}>
            <MenuRowIcon icon={SunHorizon} />
            {cloud.wake.label}
          </button>
        ) : null}
        {isLead ? null : isSettled ? (
          <button type="button" role="menuitem" className={MENU_ITEM_CLASS} onClick={() => { void unsettleSession(session, binding); onClose(); }}>
            <MenuRowIcon icon={ArrowCounterClockwise} />
            Unsettle
          </button>
        ) : (
          <button type="button" role="menuitem" className={MENU_ITEM_CLASS} onClick={() => { void settleSession(session, binding); onClose(); }}>
            <MenuRowIcon icon={CheckCircle} />
            Settle
          </button>
        )}
        {isLead ? null : (
          <MenuSubmenu
            role="menuitem"
            label="Snooze"
            icon={<MenuRowIcon icon={ClockCountdown} />}
            className={MENU_ITEM_CLASS}
            onOpen={() => setSnoozePresets(resolveSnoozePresets())}
          >
            {snoozeItems}
          </MenuSubmenu>
        )}
        {workGroupItem}
        {renaming ? renameInput : canRename ? renameItem : null}
        {pinAndGridItems}
        {muteItem}
        {cloud.rest === "asleep" && (isLiveChat || isAgentCli) ? (
          <MenuSubmenu role="menuitem" label="Hand off" icon={<MenuRowIcon icon={ArrowBendUpRight} />} className={MENU_ITEM_CLASS}>
            {isAgentCli ? cliHandoffItems : (
              <>
                <button
                  role="menuitem"
                  type="button"
                  className={MENU_ITEM_CLASS}
                  onClick={() => {
                    void runOnAwakeComputer("Hand off", session.id, binding, (pin) => onOpenChatHandoff(session, "local", pin));
                    onClose();
                  }}
                >
                  <MenuRowIcon icon={GitFork} />
                  Local handoff…
                </button>
                {continueInCli}
                <CrossMachineMoveSubmenu
                  session={session}
                  binding={binding}
                  busy={false}
                  onClose={onClose}
                  onOpenFullSetup={(machine) => {
                    void runOnAwakeComputer("Hand off", session.id, binding, (pin) => onOpenChatHandoff(session, "remote", pin, { machine }));
                  }}
                />
              </>
            )}
          </MenuSubmenu>
        ) : null}
        <MenuSeparator />
        {openParentItem}
        {goToLaneItem}
        {renderLaneActions()}
        {openInWebItem}
        {copyItems}
        <MenuSeparator />
        {cloud.rest === "asleep" && (isLiveChat || isAgentCli) ? restartItem : null}
        {deleteItem}
      </ContextMenuSurface>
    );
  }

  const notificationsItem = notificationMute.available ? (
    <MenuSubmenu
      role="menuitem"
      label="Notifications"
      hint={notificationMute.muted ? "Muted" : undefined}
      icon={<MenuRowIcon icon={notificationMute.muted ? BellSlash : Bell} />}
      className={MENU_ITEM_CLASS}
      data-testid="session-menu-notifications"
    >
      {muteItem}
      <button
        role="menuitem"
        type="button"
        className={MENU_ITEM_CLASS}
        title="What each event does, per project, computer and phone"
        onClick={() => {
          onClose();
          navigateToAppTarget({ kind: "settings", tab: "notifications", entryId: "notifications.events" });
        }}
      >
        <MenuRowIcon icon={GearSix} />
        Notification settings…
      </button>
    </MenuSubmenu>
  ) : null;
  const changeStatusItem = (
    <MenuSubmenu
      role="menuitem"
      label="Change status"
      hint={statusModel.currentLabel}
      icon={<MenuRowIcon icon={SquaresFour} />}
      className={MENU_ITEM_CLASS}
      data-testid="session-menu-change-status"
      // Presets resolve against the wall clock at the moment the submenu
      // opens, NOT from the static vocabulary. The static list would offer
      // "This evening" at 11pm, which silently resolves to TOMORROW evening
      // — a menu that quietly does something other than what it says. The
      // hover popover resolve the same way.
      onOpen={() => setSnoozePresets(resolveSnoozePresets())}
    >
      {statusMenuContent}
    </MenuSubmenu>
  );
  /** Lane actions are used often: one top-level row, on every kind of session. */
  const fallbackOpenIn = binding && menu.fallbackWorktreePath
    ? resolveOpenInTarget({ worktreePath: menu.fallbackWorktreePath, binding })
    : null;
  const laneItem = renderLaneActions(goToLaneItem) ?? (
    <MenuSubmenu
      role="menuitem"
      label="Lane"
      icon={<MenuRowIcon icon={GitBranch} />}
      className={MENU_ITEM_CLASS}
      data-testid="session-menu-lane"
    >
      {goToLaneItem}
      {fallbackOpenIn ? (
        <OpenInSubmenu {...fallbackOpenIn} pin={binding} onClose={onClose} className={MENU_ITEM_CLASS} />
      ) : null}
    </MenuSubmenu>
  );
  /**
   * What you do with the session itself. Hand off is a labelled section, not a
   * submenu: "Another machine" already opens its own panel, and a third level
   * would run off a narrow window.
   */
  const sessionItem = (
    <MenuSubmenu
      role="menuitem"
      label="Session"
      icon={<MenuRowIcon icon={isChat ? ChatCircle : TerminalWindow} />}
      className={MENU_ITEM_CLASS}
      data-testid="session-menu-session"
    >
      {!isChat ? (
        <button
          role="menuitem"
          type="button"
          className={MENU_ITEM_CLASS}
          onClick={(event) => {
            onSessionInfo(session, event.currentTarget.getBoundingClientRect(), binding);
            onClose();
          }}
        >
          <MenuRowIcon icon={Info} />
          Session info
        </button>
      ) : null}
      {/* A fresh chat here, one of your other machines, or a rule that fires
          on limit/failure/end: the destinations of Chat actions → Handoff. */}
      {isLiveChat ? (
        <div role="group" aria-label="Hand off" data-testid="session-menu-handoff">
          <MenuSectionLabel>Hand off</MenuSectionLabel>
          <button
            role="menuitem"
            type="button"
            data-testid="session-menu-handoff-local"
            className={MENU_ITEM_CLASS}
            onClick={() => {
              onOpenChatHandoff(session, "local", binding);
              onClose();
            }}
          >
            <MenuRowIcon icon={GitFork} />
            Local handoff…
          </button>
          {continueInCli}
          <CrossMachineMoveSubmenu
            session={session}
            binding={binding}
            busy={isActivelyRunning}
            onClose={onClose}
            onOpenFullSetup={(machine) => onOpenChatHandoff(session, "remote", binding, { machine })}
          />
          <button
            role="menuitem"
            type="button"
            data-testid="session-menu-auto-handoff"
            className={MENU_ITEM_CLASS}
            disabled={scopedHandoffRules === null}
            onClick={() => {
              if (scopedHandoffRules === null) return;
              onOpenAutoHandoff({ session, binding, existingRules: scopedHandoffRules });
              onClose();
            }}
          >
            <MenuRowIcon icon={ArrowsLeftRight} />
            {scopedHandoffRules?.length ? "Edit auto handoff…" : "Auto handoff…"}
          </button>
          {scopedHandoffRules?.length ? (
            <button
              role="menuitem"
              type="button"
              data-testid="session-menu-remove-auto-handoff"
              className={MENU_ITEM_CLASS}
              onClick={() => {
                void removeAutomationRules(scopedHandoffRules.map((rule) => rule.id), binding);
                onClose();
              }}
            >
              <MenuRowIcon icon={Prohibit} />
              Remove auto handoff
            </button>
          ) : null}
        </div>
      ) : null}
      {/* An agent CLI hands off into a new chat on its own model, or moves
          to another machine as a CLI (its conversation file travels for
          Claude Code and Codex; other agents start fresh with a brief).
          `binding` is the row's own machine, so the move starts there. */}
      {isAgentCli ? (
        <div role="group" aria-label="Hand off" data-testid="session-menu-cli-handoff">
          <MenuSectionLabel>Hand off</MenuSectionLabel>
          {cliHandoffItems}
          <CrossMachineMoveSubmenu
            session={session}
            binding={binding}
            busy={isActivelyRunning}
            onClose={onClose}
            onOpenFullSetup={() => undefined}
            cli
          />
        </div>
      ) : null}
      {isLiveChat || isAgentCli ? <MenuSeparator /> : null}
      {/* Chats only: a provider CLI or a shell has no chain, nor does a
          chat the host's rule refuses (the CTO, a subagent, a side chat).
          The editor reads and writes on the row's own machine (`binding`). */}
      {isLiveChat && !launchPending && !fallbackChainUnsupportedReason(session) && binding ? (
        <button
          role="menuitem"
          type="button"
          data-testid="session-menu-fallback-chain"
          className={MENU_ITEM_CLASS}
          onClick={() => {
            onOpenFallbackChain({ session, binding });
            onClose();
          }}
        >
          <MenuRowIcon icon={LinkSimple} />
          Fallback chain…
        </button>
      ) : null}
      {openParentItem}
      {/* A chat started by another chat either reports back to it or not.
          The stored kinds stay `subagent` / `peer`; the menu says what they do. */}
      {(isChat || isAgentCli) && session.orchestrationParentSessionId && session.spawnKind === "subagent" ? (
        <button
          role="menuitem"
          type="button"
          className={MENU_ITEM_CLASS}
          data-testid="session-menu-stop-reports"
          title="It stops reporting there and goes back to the normal Work sidebar."
          onClick={() => { void setChatSpawnKind(session, "peer", binding, parentName); onClose(); }}
        >
          <MenuRowIcon icon={ArrowDown} />
          <span className="min-w-0 truncate">Release from {parentName}</span>
        </button>
      ) : null}
      {/* A free model runs only in a chat of its own, so that chat cannot
          report back: the item stays, dimmed, with the reason. */}
      {(isChat || isAgentCli) && session.orchestrationParentSessionId && session.spawnKind === "peer" ? (
        <button
          role="menuitem"
          type="button"
          className={reportBackBlocked ? statusDisabledItemClass : MENU_ITEM_CLASS}
          data-testid="session-menu-report-back"
          disabled={reportBackBlocked}
          title={reportBackBlocked ? ADE_FREE_MODELS_REPORTING_CHANGE_MESSAGE : undefined}
          onClick={() => {
            if (reportBackBlocked) return;
            void setChatSpawnKind(session, "subagent", binding, parentName);
            onClose();
          }}
        >
          <MenuRowIcon icon={ArrowUp} />
          <span className="min-w-0 truncate">Report back to {parentName}</span>
          {reportBackBlocked ? (
            <span className="ml-auto shrink-0 pl-4 text-[10px] text-muted-fg/50">{ADE_FREE_MODELS_REPORTING_CHANGE_SHORT}</span>
          ) : null}
        </button>
      ) : null}
      {popoutAction ? (
        <button
          role="menuitem"
          type="button"
          data-testid="session-menu-pop-out"
          className={MENU_ITEM_CLASS}
          onClick={() => {
            popoutAction.run();
            onClose();
          }}
        >
          <MenuRowIcon icon={ArrowUpRight} />
          {popoutAction.label}
        </button>
      ) : null}
      {openInWebItem}
      {copyItems}
      {isAgentCli || isLiveChat ? <MenuSeparator /> : null}
      {isAgentCli ? (
        <button
          role="menuitem"
          type="button"
          data-testid="session-menu-cli-archive"
          className={MENU_ITEM_CLASS}
          title="Hide it from Work. At its prompt it stops and resumes later; mid-turn it finishes first."
          onClick={() => { void archiveAgentCliSession(session, binding); onClose(); }}
        >
          <MenuRowIcon icon={Archive} />
          Archive
        </button>
      ) : null}
      {isLiveChat || isAgentCli ? restartItem : null}
    </MenuSubmenu>
  );

  // The live menu: about ten rows to scan, each opening one focused submenu.
  // An item that does not apply is left out, but nothing ever moves. A row must
  // always be able to reach "Change status", the way back from a snooze or settle.
  return (
    <ContextMenuSurface {...surfaceProps}>
      {isLead && onCustomizeLead ? (
        <button
          role="menuitem"
          type="button"
          className={MENU_ITEM_CLASS}
          data-testid="session-menu-customize-lead"
          onClick={() => {
            onCustomizeLead(session, { x, y }, binding);
            onClose();
          }}
        >
          <MenuRowIcon icon={SlidersHorizontal} />
          Customize Lead…
        </button>
      ) : null}
      {renderIdentityContent()}
      {pinAndGridItems}
      {isLiveChat && !isLead && onPromoteToLead ? (
        <button
          role="menuitem"
          type="button"
          className={MENU_ITEM_CLASS}
          data-testid="session-menu-promote-lead"
          title="Group spawned chats cleanly under this chat and track multi-agent work from one place."
          onClick={() => {
            onPromoteToLead(session, binding);
            onClose();
          }}
        >
          <MenuRowIcon icon={Sparkle} />
          Promote to Lead
        </button>
      ) : null}
      <MenuSeparator />
      {isLead ? (
        <>
          <MenuSubmenu
            role="menuitem"
            label="Lead"
            icon={<MenuRowIcon icon={Robot} />}
            className={MENU_ITEM_CLASS}
            data-testid="session-menu-lead"
          >
            <button
              type="button"
              className={MENU_ITEM_CLASS}
              role="menuitemcheckbox"
              aria-checked={leadBackgroundShown}
              data-testid="session-menu-lead-background"
              title="Show everything in this chat: the Lead's steps and thoughts, and reports from its chats."
              onClick={() => {
                setLeadBackgroundActivityShown(session.id, !leadBackgroundShown);
                onClose();
              }}
            >
              <MenuRowIcon icon={leadBackgroundShown ? EyeSlash : Eye} />
              {leadBackgroundShown ? "Hide the steps" : "Show every step"}
            </button>
            {onSaveLeadAsScout ? (
              <button
                role="menuitem"
                type="button"
                className={MENU_ITEM_CLASS}
                data-testid="session-menu-save-lead-as-scout"
                onClick={() => {
                  onSaveLeadAsScout(session, binding, menu.machineName ?? null, menu.machineId ?? null);
                  onClose();
                }}
              >
                <MenuRowIcon icon={Robot} />
                Save as Scout…
              </button>
            ) : null}
            {onDemoteFromLead ? (
              <button
                role="menuitem"
                type="button"
                className={MENU_ITEM_CLASS}
                data-testid="session-menu-demote-lead"
                title="Convert back to a regular Work chat and return its managed chats to Work"
                onClick={() => {
                  onDemoteFromLead(session, binding);
                  onClose();
                }}
              >
                <MenuRowIcon icon={UserCircleMinus} />
                Demote to chat
              </button>
            ) : null}
          </MenuSubmenu>
          {laneItem}
          <MenuSubmenu
            role="menuitem"
            label="Organize"
            icon={<MenuRowIcon icon={SquaresFour} />}
            className={MENU_ITEM_CLASS}
            data-testid="session-menu-organize"
          >
            {changeStatusItem}
            {workGroupItem}
            {notificationsItem}
          </MenuSubmenu>
        </>
      ) : (
        <>
          {changeStatusItem}
          {workGroupItem}
          {laneItem}
          {notificationsItem}
        </>
      )}
      {sessionItem}
      <MenuSeparator />
      {canStopRuntime ? (
        <button
          role="menuitem"
          type="button"
          className={MENU_ITEM_CLASS}
          onClick={() => {
            onStopRuntime({ ptyId: session.ptyId!, sessionId: session.id }, binding);
            onClose();
          }}
        >
          <MenuRowIcon icon={Stop} />
          Stop runtime
        </button>
      ) : null}
      {canStopRuntime ? (
        <button
          role="menuitem"
          type="button"
          className={DESTRUCTIVE_ITEM_CLASS}
          disabled={deletingSessionId === session.id}
          onClick={() => { onStopAndDelete(session, binding); onClose(); }}
        >
          <MenuRowIcon icon={Trash} danger />
          {deletingLabel ?? "Stop & delete"}
        </button>
      ) : null}
      {isChat || !isRunning ? deleteItem : null}
    </ContextMenuSurface>
  );
}
