import { ArrowUpRight, ChatTeardropText, Copy, Desktop } from "@phosphor-icons/react";
import { stripElectronErrorWrapper } from "../../../shared/codedError";
import { THIS_MACHINE_NAME } from "../../../shared/machineIdentity";
import {
  isRelayHostOfflineError,
  isRemoteCallNotSentError,
  isRemoteOutcomeUnknownError,
  isRemoteRuntimeConnectionError,
  isRuntimeTransportTimeoutError,
} from "../../../shared/runtimeErrors";
import { threadReviewCountLabel } from "../../../shared/threadComments";
import type { AppNavigationTarget } from "../../../shared/types/core";
import { navigateToAppTarget } from "../../lib/openExternal";
import type { ToastCardAction, ToastChip, ToastInput } from "../app/toast/toastStore";
import { LaneAccentDot } from "../lanes/LaneAccentDot";
import { LaneIcon } from "../ui/vcsIcons";

/** Where an unsent or failed chat message belongs, captured when the send starts. */
export type UnsentChatContext = {
  sessionId: string | null;
  chatTitle?: string | null;
  laneName?: string | null;
  laneColor?: string | null;
  machineName?: string | null;
  openTarget?: AppNavigationTarget | null;
};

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

export type BuildUnsentMessageToastInput = {
  context: UnsentChatContext;
  /** Override headline (e.g. "A message did not send again", "A chat did not compact"). */
  title?: string;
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
  /** Pre-formatted message for non-send notices (e.g. compact/subagent/retry notices). */
  noticeMessage?: string | null;
  /** Raw scrubbed transport/service error for the Report dialog (never user words). */
  technicalDetail?: string | null;
  /** Report metadata, or false to suppress Report…. */
  report?: ToastInput["report"];
};

function withReason(lead: string, reason: string | null | undefined, tail?: string): string {
  const cleanReason = reason?.trim().replace(/[.]+$/, "");
  if (cleanReason) {
    return tail ? `${lead} — ${cleanReason}. ${tail}` : `${lead} — ${cleanReason}.`;
  }
  return tail ? `${lead}. ${tail}` : `${lead}.`;
}

/**
 * Builds an actionable bottom-right toast for an unsent or off-chat failure:
 * names the chat/lane/machine in chips, explains why it failed, offers a
 * clickable Open chat button, and only offers Copy message for actual typed words.
 */
export function buildUnsentMessageToast(input: BuildUnsentMessageToastInput): ToastInput {
  const typedText = input.typedText?.trim() ?? "";
  const commentCount = input.commentCount ?? 0;
  const commentOnly = !typedText && commentCount > 0;
  const chips = buildUnsentChatChips(input.context);

  const title = input.title
    ?? (commentOnly
      ? (commentCount === 1 ? "A comment did not send" : "Comments did not send")
      : "A message did not send");

  let message: string;
  let masksMessage = false;
  if (input.noticeMessage) {
    message = input.noticeMessage;
  } else if (commentOnly) {
    const label = threadReviewCountLabel(commentCount);
    const pronoun = commentCount === 1 ? "it" : "them";
    const lead = input.unconfirmed
      ? `${label} could not be confirmed in this chat`
      : `${label} did not reach this chat`;
    const tail = input.context.openTarget
      ? `Open the chat to check or resend ${pronoun}.`
      : `Check the chat to see if ${pronoun} landed or resend ${pronoun}.`;
    message = withReason(lead, input.reason, tail);
  } else if (typedText) {
    masksMessage = true;
    const quoted = `“${inlinePreview(typedText, 80)}”`;
    if (input.savedInDraft) {
      const where = input.context.sessionId
        ? "is saved in this chat's composer"
        : "is saved in the new chat box";
      message = withReason(`${quoted} ${where}`, input.reason);
    } else if (input.unconfirmed) {
      message = withReason(`${quoted} could not be confirmed in this chat`, input.reason);
    } else {
      message = withReason(`${quoted} never reached this chat`, input.reason);
    }
  } else if (input.savedInDraft) {
    const where = input.context.sessionId
      ? "Saved in this chat's composer"
      : "Saved in the new chat box";
    message = withReason(where, input.reason, input.reason ? undefined : "Open the chat to send it again.");
  } else {
    const lead = input.unconfirmed
      ? "Your message could not be confirmed in this chat"
      : "Your message never reached this chat";
    message = withReason(lead, input.reason, "Open the chat to check or send it again.");
  }

  const actions: ToastCardAction[] = [];
  if (input.context.openTarget) {
    const target = input.context.openTarget;
    actions.push({
      label: "Open chat",
      variant: "solid",
      icon: <ArrowUpRight size={12} />,
      onClick: () => navigateToAppTarget(target),
    });
  }
  if (typedText && !input.noticeMessage) {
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

  const report = input.report !== undefined
    ? input.report
    : !input.savedInDraft && !input.noticeMessage
      ? {
          surface: "chat_send_lost",
          code: "message_not_delivered",
          ...(input.technicalDetail ? { technicalDetail: input.technicalDetail } : {}),
        }
      : undefined;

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
