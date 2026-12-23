import { ArrowUpRight, ChatTeardropText, Copy, Desktop } from "@phosphor-icons/react";
import { stripElectronErrorWrapper } from "../../../shared/codedError";
import { laneDisplayName } from "../../../shared/laneDisplayName";
import { THIS_MACHINE_NAME } from "../../../shared/machineIdentity";
import {
  isRelayHostOfflineError,
  isRemoteCallNotSentError,
  isRemoteOutcomeUnknownError,
  isRemoteRuntimeConnectionError,
  isRuntimeTransportTimeoutError,
} from "../../../shared/runtimeErrors";
import { threadReviewCountLabel } from "../../../shared/threadComments";
import type { AgentChatSessionSummary, AppNavigationTarget, OpenProjectBinding } from "../../../shared/types";
import { openTargetInProject } from "../../lib/workSessionRequests";
import type { ToastCardAction, ToastChip, ToastInput } from "../app/toast/toastStore";
import { LaneAccentDot } from "../lanes/LaneAccentDot";
import { LaneIcon } from "../ui/vcsIcons";
import type { ChatPaneScope } from "./agentChatApi";

/** Where an unsent or failed chat message belongs, captured when the send starts. */
export type UnsentChatContext = {
  sessionId: string | null;
  chatTitle?: string | null;
  laneName?: string | null;
  laneColor?: string | null;
  machineName?: string | null;
  openTarget?: AppNavigationTarget | null;
  /** Project tab owning this chat (null for projectless Scout/Personal chats). */
  projectBinding?: OpenProjectBinding | null;
};

type LaneChipSource = {
  id: string;
  name: string;
  color?: string | null;
  laneType?: string | null;
};

export type ResolveUnsentChatContextInput = {
  chatId: string | null;
  /** True when `chatId` is still the chat currently displayed in the pane. */
  isSelectedChat: boolean;
  scope?: ChatPaneScope | null;
  isBoundScopePane: boolean;
  isPersistentIdentitySurface: boolean;
  presentationTitle?: string | null;
  session?: AgentChatSessionSummary | null;
  laneIdOverride?: string | null;
  activeLaneId?: string | null;
  activeLaneLabel?: string | null;
  lanes: readonly LaneChipSource[];
  machineNameOverride?: string | null;
  activeMachineName?: string | null;
  projectBinding?: OpenProjectBinding | null;
};

/**
 * Resolves display chips and click navigation target for a chat toast without
 * leaking the newly-selected chat's lane or machine when the user switched away.
 */
export function resolveUnsentChatContext(input: ResolveUnsentChatContextInput): UnsentChatContext {
  const { chatId, isSelectedChat, scope, isBoundScopePane, session } = input;
  const isProjectScout = !scope && !isBoundScopePane && input.isPersistentIdentitySurface;
  const includeLane = !isBoundScopePane && !isProjectScout;

  const presentationTitle = isSelectedChat || isProjectScout || scope?.kind === "bot"
    ? (input.presentationTitle?.trim() || null)
    : null;
  const chatTitle = scope?.kind === "bot" || isProjectScout
    ? (scope?.scoutName?.trim() || presentationTitle || session?.title?.trim() || null)
    : (session?.title?.trim() || presentationTitle || null);

  let targetLaneId: string | null = null;
  if (includeLane) {
    targetLaneId = input.laneIdOverride ?? session?.laneId ?? (isSelectedChat ? (input.activeLaneId ?? null) : null);
  }
  const lane = targetLaneId ? (input.lanes.find((entry) => entry.id === targetLaneId) ?? null) : null;
  let laneName: string | null = null;
  if (includeLane) {
    laneName = lane ? laneDisplayName(lane) : (isSelectedChat ? (input.activeLaneLabel?.trim() || null) : null);
  }
  const laneColor = lane?.color ?? null;

  const machineName = input.machineNameOverride
    ?? (isSelectedChat ? (input.activeMachineName ?? null) : null)
    ?? scope?.machineName
    ?? null;

  let openTarget: AppNavigationTarget | null = null;
  if (scope?.openChatTarget) {
    openTarget = chatId ? scope.openChatTarget(chatId) : null;
  } else if (isProjectScout) {
    openTarget = { kind: "route", route: "/cto" };
  } else if (!isBoundScopePane && chatId) {
    openTarget = { kind: "work", sessionId: chatId, ...(targetLaneId ? { laneId: targetLaneId } : {}) };
  }

  return {
    sessionId: chatId,
    chatTitle,
    laneName,
    laneColor,
    machineName,
    openTarget,
    projectBinding: isBoundScopePane ? null : (input.projectBinding ?? null),
  };
}

function inlinePreview(value: string, maxChars: number): string {
  const collapsed = value.replace(/\s+/g, " ").trim();
  if (collapsed.length <= maxChars) return collapsed;
  return `${collapsed.slice(0, Math.max(1, maxChars - 1)).trimEnd()}…`;
}

function cleanSingleSentence(value: string, maxChars = 140): string {
  const cleaned = stripElectronErrorWrapper(value).replace(/\s+/g, " ").trim();
  if (!cleaned) return "";
  return inlinePreview(cleaned, maxChars).replace(/[.]+$/, "");
}

function displayMachineLabel(machineName: string | null | undefined): string {
  const trimmed = machineName?.trim();
  if (!trimmed || trimmed === THIS_MACHINE_NAME) return "the chat's machine";
  return trimmed;
}

/**
 * Plain-English explanation of why a chat send failed or could not be confirmed,
 * suitable for the toast body. Keeps transport/RPC jargon out while preserving
 * which computer stalled or dropped.
 */
export function describeUnsentSendReason(error: unknown, machineName?: string | null): string | null {
  if (error == null) return null;
  const machine = displayMachineLabel(machineName);
  if (isRuntimeTransportTimeoutError(error)) {
    return `${machine} took too long to respond`;
  }
  if (isRelayHostOfflineError(error) || isRemoteCallNotSentError(error) || isRemoteRuntimeConnectionError(error)) {
    return `couldn't reach ${machine}`;
  }
  if (isRemoteOutcomeUnknownError(error)) {
    return `lost connection to ${machine} before confirming`;
  }
  const raw = error instanceof Error ? error.message : String(error);
  const cleaned = cleanSingleSentence(raw);
  return cleaned || null;
}

/** Scrubbed technical detail for the optional Report dialog; never carries user message words. */
export function unsentSendTechnicalDetail(error: unknown): string | undefined {
  if (error == null) return undefined;
  const raw = error instanceof Error ? error.message : String(error);
  const cleaned = stripElectronErrorWrapper(raw).replace(/\s+/g, " ").trim();
  return cleaned ? cleaned.slice(0, 300) : undefined;
}

/** Context pills identifying the chat, its lane, and its remote machine (auto-masked by ToastCard). */
export function buildUnsentChatChips(context: UnsentChatContext): ToastChip[] {
  const chips: ToastChip[] = [];
  const chatTitle = context.chatTitle?.trim() || null;
  const laneName = context.laneName?.trim() || null;
  const machineName = context.machineName?.trim() || null;

  if (chatTitle) {
    chips.push({
      label: inlinePreview(chatTitle, 44),
      icon: <ChatTeardropText size={10} />,
      title: chatTitle,
    });
  }
  if (laneName && laneName !== chatTitle) {
    chips.push({
      label: inlinePreview(laneName, 36),
      color: context.laneColor ?? null,
      icon: context.laneColor ? <LaneAccentDot color={context.laneColor} size={7} /> : <LaneIcon size={10} />,
      title: laneName,
    });
  }
  if (machineName && machineName !== THIS_MACHINE_NAME) {
    chips.push({
      label: machineName,
      icon: <Desktop size={10} />,
    });
  }
  return chips;
}

function withReason(lead: string, reason: string | null | undefined, tail?: string): string {
  const cleanReason = reason?.trim().replace(/[.]+$/, "");
  if (cleanReason) {
    return tail ? `${lead} — ${cleanReason}. ${tail}` : `${lead} — ${cleanReason}.`;
  }
  return tail ? `${lead}. ${tail}` : `${lead}.`;
}

function openChatAction(context: UnsentChatContext): ToastCardAction | null {
  if (!context.openTarget) return null;
  const target = context.openTarget;
  const binding = context.projectBinding;
  return {
    label: "Open chat",
    variant: "solid",
    icon: <ArrowUpRight size={12} />,
    onClick: () => {
      void openTargetInProject(target, binding);
    },
  };
}

/** Formats the inline composer failure line for an unconfirmed send when its chat stays open. */
export function formatInlineUnsentNotice(input: {
  commentOnly: boolean;
  commentCount: number;
  reason?: string | null;
}): string {
  if (input.commentOnly) {
    return withReason(
      `${threadReviewCountLabel(input.commentCount)} could not be confirmed`,
      input.reason,
      "Check the chat and resend if needed.",
    );
  }
  return withReason("Message not sent", input.reason, "It is back in the composer.");
}

/** Builds a sticky off-chat warning toast for non-send failures (compact, retry, subagent notices). */
export function buildOffChatNoticeToast(input: {
  context: UnsentChatContext;
  title: string;
  message: string;
}): ToastInput {
  const chips = buildUnsentChatChips(input.context);
  const openAction = openChatAction(input.context);
  return {
    tone: "warning",
    title: input.title,
    message: input.message,
    ...(chips.length > 0 ? { chips } : {}),
    // Off-chat notice text may carry raw backend errors or custom names; always mask in replay.
    replayMask: { message: true },
    durationMs: 0,
    ...(openAction ? { actions: [openAction] } : {}),
  };
}

export type BuildUnsentMessageToastInput = {
  context: UnsentChatContext;
  /** Words the user actually typed in the composer (never a synthetic label like "1 comment"). */
  typedText?: string | null;
  /** Pending thread comments included in the send. */
  commentCount?: number;
  /** True when the unsent submission is back in its chat's saved composer draft. */
  savedInDraft?: boolean;
  /** True when a timeout/disconnect left delivery unconfirmed after recovery checks. */
  unconfirmed?: boolean;
  /** Plain-English failure reason (e.g. from `describeUnsentSendReason`). */
  reason?: string | null;
  /** Raw scrubbed transport/service error for the Report dialog (never user words). */
  technicalDetail?: string | null;
  /** Report metadata, or false to suppress Report…. */
  report?: ToastInput["report"];
};

/**
 * Builds an actionable bottom-right toast for an unsent chat message or comment:
 * names the chat/lane/machine in chips, explains why it failed, offers a
 * clickable Open chat button, and only offers Copy message for actual typed words.
 */
export function buildUnsentMessageToast(input: BuildUnsentMessageToastInput): ToastInput {
  const typedText = input.typedText?.trim() ?? "";
  const commentCount = input.commentCount ?? 0;
  const commentOnly = !typedText && commentCount > 0;
  const cleanReason = input.reason?.trim() || null;
  const hasOpenTarget = Boolean(input.context.openTarget);
  const chips = buildUnsentChatChips(input.context);

  const title = commentOnly
    ? (commentCount === 1 ? "A comment did not send" : "Comments did not send")
    : "A message did not send";

  let message: string;
  if (commentOnly) {
    const label = threadReviewCountLabel(commentCount);
    const pronoun = commentCount === 1 ? "it" : "them";
    const lead = input.unconfirmed
      ? `${label} could not be confirmed in this chat`
      : `${label} did not reach this chat`;
    const tail = hasOpenTarget
      ? `Open the chat to check or resend ${pronoun}.`
      : `Check the chat to see if ${pronoun} landed or resend ${pronoun}.`;
    message = withReason(lead, cleanReason, tail);
  } else if (typedText) {
    const quoted = `“${inlinePreview(typedText, 80)}”`;
    if (input.savedInDraft) {
      const where = input.context.sessionId
        ? "is saved in this chat's composer"
        : "is saved in the new chat box";
      message = withReason(`${quoted} ${where}`, cleanReason);
    } else if (input.unconfirmed) {
      message = withReason(`${quoted} could not be confirmed in this chat`, cleanReason);
    } else {
      message = withReason(`${quoted} never reached this chat`, cleanReason);
    }
  } else if (input.savedInDraft) {
    const where = input.context.sessionId
      ? "Saved in this chat's composer"
      : "Saved in the new chat box";
    const tail = !cleanReason && hasOpenTarget ? "Open the chat to send it again." : undefined;
    message = withReason(where, cleanReason, tail);
  } else {
    const lead = input.unconfirmed
      ? "Your message could not be confirmed in this chat"
      : "Your message never reached this chat";
    const tail = hasOpenTarget
      ? "Open the chat to check or send it again."
      : "Check the chat to see if it landed or send it again.";
    message = withReason(lead, cleanReason, tail);
  }

  // Mask whenever the body interpolates user text, a custom machine name, or a raw error string.
  const masksMessage = Boolean(typedText || cleanReason);

  const actions: ToastCardAction[] = [];
  const openAction = openChatAction(input.context);
  if (openAction) actions.push(openAction);
  if (typedText) {
    actions.push({
      label: "Copy message",
      variant: actions.length > 0 ? "secondary" : "solid",
      icon: <Copy size={12} />,
      keepOpen: actions.length > 0,
      onClick: () => {
        void navigator.clipboard?.writeText(typedText).catch(() => undefined);
      },
    });
  }

  const report = input.report ?? (!input.savedInDraft
    ? {
        surface: "chat_send_lost",
        code: "message_not_delivered",
        ...(input.technicalDetail ? { technicalDetail: input.technicalDetail } : {}),
      }
    : undefined);

  return {
    tone: "warning",
    title,
    message,
    ...(chips.length > 0 ? { chips } : {}),
    ...(masksMessage ? { replayMask: { message: true } } : {}),
    durationMs: 0,
    ...(actions.length > 0 ? { actions } : {}),
    ...(report !== undefined ? { report } : {}),
  };
}
