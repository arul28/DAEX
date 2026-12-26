import { AdeExpectedError } from "../../../shared/expectedError";
import { BRAND } from "../../../shared/brand";
import type { AgentChatEventEnvelope, PendingInputRequest } from "../../../shared/types/chat";
import {
  buildFittedTranscriptReplay,
  REVIEWED_RECAP_REPLAY_HEADER,
  type TranscriptReplayFit,
} from "./crossProviderReplayFork";

/**
 * Copilot answered a resume with "no such session" (its session store was
 * cleared, or the chat moved from a machine that held it). The chat keeps its
 * session id, so nothing is replaced until the person chose how to go on.
 */
export class CopilotSessionMissingError extends AdeExpectedError {
  constructor(readonly copilotSessionId: string) {
    super("Copilot no longer has this chat's conversation. Send a message in the chat to choose how to continue.", "user");
    this.name = "CopilotSessionMissingError";
  }
}

/** Only the resume call's own answer: the same text from a later step of opening must not replace a live conversation. */
export function isCopilotSessionMissing(error: unknown): boolean {
  return /session\.resume failed.*session not found/i.test(error instanceof Error ? error.message : String(error));
}

/** The most of the chat a recap carries. The card shows all of it, on a phone too. */
const RECAP_MAX_UTF8_BYTES = 12_000;

const RECOVERY_METADATA_KEY = "copilotSessionRecovery";

/** Marks the card with the turn that waits on it: the card is raised before a runtime can name the turn. */
export function copilotRecoveryCardMetadata(turnId: string): Record<string, unknown> {
  return { [RECOVERY_METADATA_KEY]: { turnId } };
}

function recoveryTurnId(request: Pick<PendingInputRequest, "providerMetadata"> | null | undefined): string | null {
  const marker = request?.providerMetadata?.[RECOVERY_METADATA_KEY] as { turnId?: unknown } | undefined;
  return typeof marker?.turnId === "string" ? marker.turnId : null;
}

export function isCopilotRecoveryCard(request: Pick<PendingInputRequest, "providerMetadata"> | null | undefined): boolean {
  return recoveryTurnId(request) !== null;
}

/**
 * The newest messages of the chat, as the person sees them: no tool calls or
 * output, no thinking, no notices, nothing DAEX wrote for itself, and not the
 * message that is waiting to go out. A message an earlier card held back and
 * nobody answered is left out too, as Copilot never got it.
 */
export function buildCopilotRecoveryRecap(
  envelopes: readonly AgentChatEventEnvelope[],
  waitingTurnId: string,
  contextWindowTokens: number | null | undefined,
): TranscriptReplayFit {
  const heldTurns = new Set<string>([waitingTurnId]);
  const answeredTurns = new Set<string>();
  for (const { event } of envelopes) {
    if (event.type === "text" && event.turnId) answeredTurns.add(event.turnId);
    if (event.type !== "approval_request") continue;
    const request = (event.detail as { request?: PendingInputRequest } | undefined)?.request;
    const turnId = recoveryTurnId(request);
    if (turnId) heldTurns.add(turnId);
  }
  const messages = envelopes.flatMap((envelope): AgentChatEventEnvelope[] => {
    const { event } = envelope;
    if (event.type === "transcript_retraction") return [envelope];
    if (event.type !== "user_message" && event.type !== "text") return [];
    if (event.turnId && heldTurns.has(event.turnId) && (event.turnId === waitingTurnId || !answeredTurns.has(event.turnId))) return [];
    const metadata = event.metadata;
    if (metadata?.leadInternal === true && metadata.leadUserUpdate !== true) return [];
    if (event.type === "text") return [envelope];
    if (metadata?.hostContinuation) return [];
    // What the person sees: `text` can carry DAEX's own framing around it.
    const shown = event.displayText?.trim();
    return [shown ? { ...envelope, event: { ...event, text: shown } } : envelope];
  });
  return buildFittedTranscriptReplay(
    messages,
    contextWindowTokens,
    { maxUtf8Bytes: RECAP_MAX_UTF8_BYTES },
    { detail: "compact", reviewedRecap: true },
  );
}

/** The recap as the card shows it: the same messages, with names in place of the replay's role tags. */
function recapPreview(recap: TranscriptReplayFit): string {
  return recap.text
    .slice(REVIEWED_RECAP_REPLAY_HEADER.length)
    .replace(/^\[user\]$/gm, "**You**\n")
    .replace(/^\[assistant\]$/gm, "\n**Agent**\n")
    .trim();
}

export function copilotRecoveryQuestion(recap: TranscriptReplayFit) {
  const turns = recap.newestTurnShortened
    ? "the start and the end of the newest turn"
    : recap.truncated
      ? `the newest ${recap.keptTurnCount} of ${recap.turnCount} turns`
      : recap.turnCount === 1 ? "the earlier turn" : `all ${recap.turnCount} earlier turns`;
  return {
    id: "recovery",
    header: "Lost conversation",
    question: "Copilot no longer has this conversation. Your message has not been sent. How do you want to continue?",
    allowsFreeform: false,
    options: [
      {
        value: "recap",
        label: "Continue with a recap",
        description: `Starts a new Copilot conversation with a recap of ${turns}, then your message. Messages only, no tool output.`,
        preview: recapPreview(recap),
        previewFormat: "markdown",
        recommended: true,
      },
      { value: "fresh", label: "Start fresh", description: "Starts a new Copilot conversation with only your message." },
      { value: "cancel", label: "Cancel", description: `Sends nothing. ${BRAND.NAME} asks again with your next message.` },
    ],
  };
}
