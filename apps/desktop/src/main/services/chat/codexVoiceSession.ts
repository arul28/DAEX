// ---------------------------------------------------------------------------
// Codex voice sessions — one realtime voice conversation per chat.
//
// Voice always runs on the Codex app server's realtime API (`thread/realtime/*`,
// protocol v3, WebRTC) with the user's ChatGPT sign-in. The renderer owns the
// WebRTC connection, so audio never passes through ADE; the app server answers
// the renderer's offer with a `thread/realtime/sdp` notification.
//
// Two transports, chosen once when a session starts:
// - native: a Codex chat hosts voice on its own thread. Codex runs each
//   hand-off as a turn on that thread; the chat service asks `adoptTurn` about
//   a turn it did not start, so the thread shows it with the spoken request as
//   its user message.
// - host: any other chat gets a private Codex app-server (codexVoiceHost).
//   Hand-offs are client-managed: the spoken request goes into the real chat as
//   a message, the chat's progress is relayed as context, and its final answer
//   is spoken back.
//
// Voice narrates. Both transports set `clientManagedHandoffs`, so Codex never
// speaks an agent's output on its own: ADE streams the followed turn's prose
// into speech as it is written (code stripped out), says the milestones worth
// hearing, and holds the floor only until the user takes it. A `quiet` update
// preference opts out of all of it and speaks the answer once, as voice used to.
//
// The service keeps live captions for the renderer's voice bar (read through
// `getState`) and writes one summary line to the chat when a session ends.
// ---------------------------------------------------------------------------

import { execFile } from "node:child_process";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { pathsEqual } from "../shared/pathCompare";
import type {
  AgentChatCodexRealtimeCaption,
  AgentChatCodexRealtimeStartArgs,
  AgentChatCodexRealtimeStartResult,
  AgentChatCodexRealtimeState,
  AgentChatCodexRealtimeStateArgs,
  AgentChatCodexRealtimeStopArgs,
  AgentChatEvent,
  AgentChatEventMetadata,
  AgentChatInterruptArgs,
  AgentChatProvider,
  AgentChatSendArgs,
  AgentChatSteerArgs,
  AgentChatVoiceEndCause,
  AgentChatVoiceEndReason,
} from "../../../shared/types";
import {
  buildCodexVoicePrompt,
  codexPlanIncludesVoice,
  formatCodexVoiceDuration,
  formatVoiceEndReason,
  normalizeCodexVoicePreferences,
  VOICE_CALL_LIMIT_MS,
} from "../../../shared/codexVoice";
import { activeTurnDispatchModes } from "../../../shared/types/chat";
import { providerDisplayLabel } from "../../../shared/pendingInputLabels";
import type { Logger } from "../logging/logger";
import { markFeatureFound } from "../onboarding/featureFound";
import { captureFeatureUsedAnalytics, type FeatureAnalytics } from "../analytics/featureProductAnalytics";
import { invalidateActiveCopilotForChat } from "../cua/copilot/copilotService";
import { readVoiceCatalog, startCodexVoiceHost, type CodexVoiceHost } from "./codexVoiceHost";
import { createVoiceNarration, VOICE_CALL_LIMIT_PROMPT, type VoiceNarrator } from "./codexVoiceNarration";
import { codexServerSupportsAccountVoiceSettings, type CodexAppServerVersion } from "./codexAppServerFeatures";
import { BRAND } from "../../../shared/brand";
import { scrubVoiceFileContent, scrubVoiceUserMessage } from "./voiceLiveTrace";
import { markExpected } from "../../../shared/expectedError";

const ANSWER_TIMEOUT_MS = 20_000;
/** Best-effort cap for syncing account voice preferences before call start. */
const VOICE_SETTINGS_WRITE_TIMEOUT_MS = 5_000;
const CAPTION_LIMIT = 4;
/** Long enough for a client that slept to still learn how its call ended. */
const ENDED_RETENTION_MS = 60 * 60_000;
/** A hand-off starts its turn within a second or two; older requests never got one. */
const REQUEST_CLAIM_MS = 15_000;
/** Identical normalized handoff_request duplicates within this window are dropped. */
const HANDOFF_DEDUPE_MS = 2_500;
/** This long without a renderer state read means its window is gone. */
const ORPHAN_AFTER_MS = 15_000;
const ORPHAN_CHECK_MS = 5_000;
const HISTORY_ENTRIES = 12;
const HISTORY_ENTRY_CHARS = 1_500;
/** The agent gets this frame so "you" and "this" read right; the thread shows only the spoken words. */
const VOICE_REQUEST_FRAME = "The user is speaking aloud in a DAEX call. Lead with the answer. Keep the spoken summary concise and leave code and long output in chat.";
const VOICE_END_FRAME = "The DAEX call has ended. Resume normal written replies and continue any outstanding work.";
const SCREEN_CONTROL_VOICE_GUIDANCE = "Screen control guidance: distinguish pointing/highlighting (use ring or arrow to show where something is), freehand drawing/sketching (use strokes for shapes or paths), and acting (use click, type, press, or open to interact with controls). Preserve whether the user asked to point, draw, or act.";

// Match the whole utterance. "Hey, fix the build" and "stop the server" are tasks.
const CHECK_IN = /^(?:(?:hey|hello|hi) )?(?:(?:hi|hey|hello)(?: there)?|(?:are )?you (?:still )?there|(?:can you )?hear me|what(?:'s| is) (?:going on|happening|up)|how(?:'s| is) it going|any updates?|status(?: update)?|still working|ok(?:ay)?|cool|got it|thanks?|thank you|uh+|um+|wait(?: a sec(?:ond)?)?|hold on(?: a sec(?:ond)?)?)$/;
const STOP = /^(?:hold on )?(?:please )?(?:stop|cancel)(?: that| it)?(?: please)?$/;
// An isolated connector, article, or filler fragment is not a new direction for a running task.
// Keep the original caption and call history. Short commands like "back" still work.
const INCOMPLETE_STEER = /^(?:and|and then|or|but|so|because|into|onto|from|with|for|about|is this|is the|is that|in the|to the|on the|at the|of the|by the|for the|the|a|an|this|that|it|uh+|um+|like|well|just|maybe|then|also|actually|wait|hold on|never ?mind)$/;
// Explicit replacement corrections ("no, I meant Safari", "actually open Chrome", "wait, not that one").
const REPLACEMENT_CORRECTION = /^(?:(?:no|nope)\s*,?\s+(?:i meant|actually|not that|open|click|use|switch|focus|try|make it|do|go)\b|(?:wait|hold on)\s*,?\s+(?:not that|actually|i meant|no\b)|(?:actually|sorry|never ?mind|scratch that|forget that)\s*,?\s+(?:i meant|not that|open|click|use|switch|focus|do|go|make it|instead|change)\b|instead\s*,?\s+\S)/i;

let cachedGlossaryTerms: string[] | null = null;
function loadVoiceGlossaryTerms(): string[] {
  if (cachedGlossaryTerms !== null) return cachedGlossaryTerms;
  const candidates: string[] = [];
  if (process.resourcesPath) candidates.push(path.join(process.resourcesPath, "voice", "voice-glossary.json"));
  try {
    let dir = typeof __dirname === "string" ? __dirname : path.dirname(fileURLToPath(import.meta.url));
    for (let depth = 0; depth < 7; depth += 1) {
      candidates.push(path.join(dir, "resources", "voice", "voice-glossary.json"));
      candidates.push(path.join(dir, "apps", "desktop", "resources", "voice", "voice-glossary.json"));
      dir = path.dirname(dir);
    }
  } catch {
    // Ignore path resolution issues in non-file module contexts.
  }
  for (const file of new Set(candidates)) {
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as { contextualTerms?: unknown };
      if (Array.isArray(parsed.contextualTerms)) {
        cachedGlossaryTerms = [...new Set(
          parsed.contextualTerms
            .filter((term): term is string => typeof term === "string" && term.trim().length > 0)
            .map((term) => term.trim()),
        )].slice(0, 80);
        return cachedGlossaryTerms;
      }
    } catch {
      // Try next candidate.
    }
  }
  cachedGlossaryTerms = [];
  return cachedGlossaryTerms;
}

function readVisibleAppNames(): Promise<string[]> {
  if (process.env.VITEST || process.platform !== "darwin") return Promise.resolve([]);
  return new Promise((resolve) => {
    execFile("lsappinfo", ["visibleProcessList"], { timeout: 400, windowsHide: true }, (error, stdout) => {
      if (error || !stdout) return resolve([]);
      const names: string[] = [];
      const seen = new Set<string>();
      const regex = /-"([^"]+)"/g;
      let match: RegExpExecArray | null;
      while ((match = regex.exec(stdout)) !== null) {
        const clean = match[1]!.replaceAll("_", " ").trim();
        if (clean && !seen.has(clean.toLowerCase())) {
          seen.add(clean.toLowerCase());
          names.push(clean);
          if (names.length >= 30) break;
        }
      }
      resolve(names);
    });
  });
}

function isReplacementCorrection(text: string): boolean {
  return REPLACEMENT_CORRECTION.test(text.trim().replaceAll("’", "'"));
}

function isSpokenStop(text: string): boolean {
  // Voice can finalize the request and its retraction as one segment.
  // Require an explicit correction and a complete stop clause. "Stop the
  // server" or a fragment from a still-changing transcript is not a stop.
  const parts = text.split(/\b(?:no|wait)\b/i);
  return STOP.test(utterance(parts.at(-1)!.replace(/[—–]/g, " ")));
}
function utterance(text: string): string {
  return text.toLowerCase().replaceAll("’", "'").replace(/[.,!?…\s]+/g, " ").trim();
}

/** The Codex runtime surface voice needs from a native Codex chat. */
export type CodexVoiceRuntime = {
  request: <T = unknown>(method: string, params?: unknown, options?: { timeoutMs?: number }) => Promise<T>;
  activeTurnId: string | null;
  awaitingTurnStart: boolean;
  accountPlanType?: string | null;
  authMode?: string | null;
  serverVersion?: CodexAppServerVersion | null;
};

/** The chat surface voice needs; the chat service's managed session satisfies it. */
export type CodexVoiceChat = {
  session: { id: string; provider: AgentChatProvider; model: string };
  runtime: unknown;
  laneWorktreePath?: string | null;
  recentConversationEntries: Array<{ role: "user" | "assistant"; text: string; displayText?: string }>;
};

export type CodexVoiceSessionDeps<TChat extends CodexVoiceChat, TRuntime extends CodexVoiceRuntime> = {
  logger: Logger;
  analytics?: FeatureAnalytics | null;
  requestTimeoutMs: number;
  ensureChat: (sessionId: string) => TChat;
  emitChatEvent: (chat: TChat, event: AgentChatEvent) => void;
  sendMessage: (args: AgentChatSendArgs) => Promise<unknown>;
  steer: (args: AgentChatSteerArgs) => Promise<unknown>;
  interrupt: (args: AgentChatInterruptArgs) => Promise<unknown>;
  /** True while the chat has a turn that a new message would join or queue behind. */
  chatIsRunning: (chat: TChat) => boolean;
  /** The chat's Codex runtime when it is a native Codex chat, started if needed. */
  ensureCodexRuntime: (chat: TChat) => Promise<TRuntime>;
  ensureCodexThread: (chat: TChat, runtime: TRuntime) => Promise<string>;
  resolveCodexExecutable: (chat: TChat) => { executable: string; env: NodeJS.ProcessEnv };
  chatSummary: (sessionId: string) => { title?: string | null; laneName?: string | null } | null;
  /** Shared invalidation callback for cancelling pending CUA reviews/steps on speech-start, stop, or correction. */
  onVoiceInvalidation?: (sessionId: string, reason: "speech_start" | "stop" | "correction") => void;
  /** Visible running app names for recognizer/model disambiguation. */
  getRunningApps?: () => string[] | Promise<string[]>;
  /** Override for bundled voice-glossary terms (primarily for tests). */
  voiceGlossaryTerms?: () => string[];
};

/** Where one voice session runs. Chosen once at start. */
type Transport<TRuntime> = {
  kind: "native" | "host";
  threadId: string;
  serverVersion: CodexAppServerVersion | null;
  request: (method: string, params: unknown, options?: { timeoutMs?: number }) => Promise<unknown>;
  /** The native runtime, for turn adoption and the working flag. */
  runtime: TRuntime | null;
  /**
   * Ends the realtime call. `userInitiated` is false when OpenAI or Codex
   * already ended it; `immediate` (shutdown) does not wait for the stop reply.
   */
  release: (userInitiated: boolean, immediate?: boolean) => void;
};

type VoiceSession<TRuntime> = {
  token: string;
  voiceSessionId: string;
  lastStop: { at: number; turnId: string | null } | null;
  lastHandoff: { normalized: string; at: number } | null;
  mode: "native" | "host";
  /** Null while the session is still starting. */
  transport: Transport<TRuntime> | null;
  startedAt: number;
  live: boolean;
  finished: boolean;
  fallbackFrom: "daex" | "codex" | null;
  endCause: AgentChatVoiceEndCause | null;
  answer: { resolve: (sdp: string) => void; reject: (error: Error) => void; timer: NodeJS.Timeout } | null;
  captions: AgentChatCodexRealtimeCaption[];
  transcript: Array<{ role: "user" | "assistant"; text: string }>;
  handoffs: number;
  realtimeSessionId: string | null;
  /** native: spoken requests waiting for the turn they start (or shown in the running one). */
  voiceRequests: Array<{ text: string; shownInTurnId: string | null; at: number }>;
  /**
   * What the voice says, and when. The turn it follows, the milestones it has
   * said, the barge-in clock and the ending all live in there, behind one
   * surface, rather than as a dozen flags on the call.
   */
  narration: VoiceNarrator;
  /**
   * Set just before this session's `thread/realtime/start` goes out. On a Codex
   * chat the thread is shared, so an earlier call's late `closed` or `error`
   * must not end a session that has not started its own call yet.
   */
  startSent: boolean;
  lastReadAt: number;
  orphanTimer: NodeJS.Timeout | null;
  /**
   * Captions come from `item/*` on a native transport and from the flat
   * `transcript/delta` / `transcript/done` pair on a host one. Both transports
   * are client-managed (`clientManagedHandoffs` is set either way), so the mode
   * chooses only which shape supplies captions — never whether the user's own
   * words reach barge-in or an out-loud request to end the call.
   */
  flatCaptionSeq: number;
};

export function createCodexVoiceSessions<
  TChat extends CodexVoiceChat,
  TRuntime extends CodexVoiceRuntime,
>(deps: CodexVoiceSessionDeps<TChat, TRuntime>) {
  const { logger } = deps;
  const sessions = new Map<string, VoiceSession<TRuntime>>();
  // How each recent call ended, by its token, so its client can show why after the state is gone.
  const ended = new Map<string, { error: string | null; cause: AgentChatVoiceEndCause | null; at: number }>();

  const invalidateVoiceActions = (sessionId: string, reason: "speech_start" | "stop" | "correction"): void => {
    try {
      if (deps.onVoiceInvalidation) deps.onVoiceInvalidation(sessionId, reason);
      else invalidateActiveCopilotForChat(sessionId);
    } catch (error) {
      logger.warn("agent_chat.codex_voice_invalidation_failed", { sessionId, reason, error: String(error) });
    }
  };

  /** OpenAI errors arrive as a JSON body inside the message; keep only its sentence. */
  const humanizeError = (raw: string): string => {
    const text = raw.trim();
    const start = text.indexOf("{");
    if (start >= 0) {
      try {
        const parsed = JSON.parse(text.slice(start)) as { error?: { message?: unknown }; message?: unknown };
        const message = parsed.error?.message ?? parsed.message;
        if (typeof message === "string" && message.trim()) return message.trim();
      } catch {
        // Not JSON; fall through to the raw text.
      }
    }
    return text || "Codex voice failed.";
  };

  /**
   * Ends a session exactly once. Its resources are always released; only the
   * chat's current session is removed from the map and gets a summary line.
   * `cause` is null when OpenAI closed the call without saying why.
   */
  const finish = (
    chat: TChat,
    session: VoiceSession<TRuntime>,
    error: string | null,
    userInitiated: boolean,
    cause: AgentChatVoiceEndCause | null,
    immediate = false,
  ): void => {
    if (session.finished) return;
    session.finished = true;
    session.endCause = cause;
    if (session.orphanTimer) clearInterval(session.orphanTimer);
    session.narration.clearTimers();
    if (session.answer) {
      clearTimeout(session.answer.timer);
      session.answer.reject(new Error(error ?? "Voice was stopped."));
      session.answer = null;
    }
    session.transport?.release(userInitiated, immediate);
    if (sessions.get(chat.session.id) !== session) return;
    sessions.delete(chat.session.id);
    const now = Date.now();
    for (const [token, entry] of ended) {
      if (now - entry.at > ENDED_RETENTION_MS) ended.delete(token);
    }
    ended.set(session.token, { error, cause, at: now });
    logger.info("agent_chat.codex_realtime_finished", {
      sessionId: chat.session.id,
      mode: session.mode,
      threadId: session.transport?.threadId ?? null,
      durationMs: now - session.startedAt,
      lines: session.transcript.length,
      handoffs: session.handoffs,
      cause,
      error,
    });
    // A session that never went live failed to start; the renderer shows why.
    if (!session.live) return;
    if (!session.transcript.length && !error) return;
    const requests = session.transcript.filter((line) => line.role === "user").length;
    const parts = [`Voice conversation · ${formatCodexVoiceDuration(now - session.startedAt)}`];
    if (requests) parts.push(`${requests} ${requests === 1 ? "request" : "requests"}`);
    if (session.handoffs) parts.push(`${session.handoffs} handed to the agent`);
    // The card has no words for a handover: it reads as a normal end.
    const endReason: AgentChatVoiceEndReason | null = cause === "replaced" || cause === "unknown_session" ? "user" : cause;
    const reasonNote = formatVoiceEndReason(endReason, session.narration.endedByVoice());
    if (reasonNote && !error) parts.push(reasonNote);
    const transcript = session.transcript
      .map((line) => `${line.role === "user" ? "You" : "Voice"}: ${line.text}`)
      .join("\n");
    deps.emitChatEvent(chat, {
      type: "system_notice",
      noticeKind: error ? "warning" : "info",
      status: "voice_session",
      // `message` stays the one-line summary every other surface reads, and
      // `detail` stays the readable transcript: the phone prints `detail`, and
      // it renders an object there as pretty-printed JSON. The numbers the
      // chat's card needs ride beside them on the event, where a decoder that
      // does not know the field ignores it.
      message: error ? `${parts.join(" · ")} · ended: ${error}` : parts.join(" · "),
      ...(transcript ? { detail: transcript } : {}),
      voiceSession: {
        durationMs: now - session.startedAt,
        requests,
        handoffs: session.handoffs,
        endedByVoice: endReason === "voice" || session.narration.endedByVoice(),
        error,
        engine: "codex",
        fallbackFrom: session.fallbackFrom,
        endReason,
        transcript: session.transcript.map((line) => ({ role: line.role, text: line.text })),
      },
    });
  };

  const upsertCaption = (
    session: VoiceSession<TRuntime>,
    id: string,
    patch: { role?: "user" | "assistant"; delta?: string; text?: string; final?: boolean },
  ): void => {
    let caption = session.captions.find((entry) => entry.id === id);
    if (!caption) {
      if (!patch.role) return;
      caption = { id, role: patch.role, text: "", final: false };
      session.captions.push(caption);
      if (session.captions.length > CAPTION_LIMIT) {
        session.captions.splice(0, session.captions.length - CAPTION_LIMIT);
      }
    }
    if (patch.delta) caption.text += patch.delta;
    if (typeof patch.text === "string") caption.text = patch.text;
    if (patch.final) caption.final = true;
  };

  const voiceInputMetadata = (session: VoiceSession<TRuntime>): AgentChatEventMetadata => ({
    voiceInput: { realtimeSessionId: session.realtimeSessionId ?? session.transport?.threadId ?? session.token },
  });

  const emitSpokenUserMessage = (chat: TChat, session: VoiceSession<TRuntime>, text: string, turnId: string): void => {
    deps.emitChatEvent(chat, { type: "user_message", text, turnId, metadata: voiceInputMetadata(session) });
  };

  /**
   * host mode. Sends the spoken request into the chat the same way typing
   * does: a new turn when the chat is idle, into the running turn when the
   * provider can take it, otherwise queued behind it.
   */
  const routeRequest = async (
    chat: TChat,
    session: VoiceSession<TRuntime>,
    text: string,
    options: { supersede?: boolean } = {},
  ): Promise<void> => {
    const sessionId = chat.session.id;
    const metadata = voiceInputMetadata(session);
    const framed = `${VOICE_REQUEST_FRAME}\n\n${text}`;
    const running = deps.chatIsRunning(chat);
    if (running && !options.supersede && INCOMPLETE_STEER.test(utterance(text))) return;
    if (running && options.supersede) {
      session.narration.endTurn();
      await deps.interrupt({ sessionId, mode: "stop_only" }).catch((error) => {
        logger.warn("agent_chat.codex_voice_supersede_interrupt_failed", { sessionId, error: String(error) });
      });
    }
    const stillRunning = options.supersede ? false : running;
    const inline = stillRunning && activeTurnDispatchModes(chat.session.provider).includes("inline");
    // A queued request is answered by the turn after the running one, so the
    // running turn's end must not be spoken as its answer.
    session.narration.beginTurn(stillRunning && !inline);
    try {
      const args = { sessionId, text: framed, displayText: text, metadata };
      const result = inline
        ? await deps.steer({ ...args, dispatchMode: "inline", sentByUser: true })
        : await deps.sendMessage(args);
      if (stillRunning) {
        const response = result as { queued?: boolean; reason?: string } | undefined;
        if (response?.reason === "queue_full") throw new Error("The queue is full.");
        const queued = response?.queued ?? !inline;
        if (queued === inline) session.narration.beginTurn(queued);
        session.narration.reply(queued ? "Queued for the next turn." : "Passed that to the agent working now.");
      }
      session.handoffs += 1;
      logger.info("agent_chat.codex_realtime_routed", {
        sessionId,
        provider: chat.session.provider,
        running: stillRunning,
        inline,
        supersede: Boolean(options.supersede),
        chars: text.length,
      });
    } catch (error) {
      session.narration.endTurn();
      const message = error instanceof Error ? error.message : String(error);
      logger.warn("agent_chat.codex_realtime_route_failed", { sessionId, error: message });
      session.narration.say(`That did not reach the chat: ${message}`);
    }
  };

  /** Relays the chat's own events to whichever session is narrating it. */
  const observeChatEvent = (chat: TChat, event: AgentChatEvent): void => {
    const session = sessions.get(chat.session.id);
    // A call that has not gone live narrates nothing. The sink refuses each
    // spoken line, but a result would still be held back and then said, late,
    // the moment the call starts.
    if (!session?.live) return;
    // Hosted transports have no native activeTurnId. The chat's start
    // event marks new work even for providers that don't assign a turn ID.
    if (session.mode === "host" && event.type === "status" && event.turnStatus === "started") {
      session.lastStop = null;
    }
    session.narration.observeChatEvent(event);
  };

  /**
   * native mode. A Codex turn the chat service did not start: while voice is
   * live on this chat it is a voice hand-off, so adopt it and show the spoken
   * request as its user message. Returns false when no voice session explains it.
   */
  const adoptTurn = (chat: TChat, runtime: TRuntime, turnId: string): boolean => {
    const session = sessions.get(chat.session.id);
    if (!session || session.transport?.kind !== "native" || session.transport.runtime !== runtime) return false;
    // A turn nobody routed — Codex's own follow-up to a hand-off — is still the
    // voice's to narrate, so follow it when no hand-off already did.
    if (!session.narration.isFollowing()) session.narration.beginTurn(false);
    const now = Date.now();
    const request = session.voiceRequests.find(
      (entry) => entry.shownInTurnId === null && now - entry.at <= REQUEST_CLAIM_MS,
    );
    if (request) {
      request.shownInTurnId = turnId;
      emitSpokenUserMessage(chat, session, request.text, turnId);
    }
    logger.info("agent_chat.codex_realtime_turn_adopted", {
      sessionId: chat.session.id,
      turnId,
      hadRequestText: Boolean(request),
    });
    return true;
  };

  const isWorking = (chat: TChat, session: VoiceSession<TRuntime>) =>
    Boolean(session.transport?.runtime?.activeTurnId || session.transport?.runtime?.awaitingTurnStart || deps.chatIsRunning(chat));

  // The final transcript and the handoff can arrive in either order. Stop once,
  // even when the voice model correctly handles the command without delegating.
  const handleStop = (chat: TChat, session: VoiceSession<TRuntime>, text: string): boolean => {
    if (!isSpokenStop(text)) return false;
    invalidateVoiceActions(chat.session.id, "stop");
    const now = Date.now();
    const turnId = session.transport?.runtime?.activeTurnId ?? null;
    const previous = session.lastStop;
    if (previous && now - previous.at < 3_000 && (!turnId || previous.turnId === turnId)) return true;
    const stop = { at: now, turnId };
    session.lastStop = stop;
    if (!isWorking(chat, session)) {
      session.narration.reply("Nothing is running right now.");
      return true;
    }
    const sessionId = chat.session.id;
    const interrupt = deps.interrupt({ sessionId, mode: "stop_only" });
    session.narration.endTurn();
    session.narration.reply("Stopping the agent.");
    void interrupt.catch((error) => {
      if (session.lastStop !== stop) return;
      session.lastStop = null;
      logger.warn("agent_chat.codex_voice_interrupt_failed", { sessionId, error: String(error) });
      session.narration.reply("I couldn't stop the agent. Use Stop in chat.");
    });
    return true;
  };

  const handleHandoff = (chat: TChat, session: VoiceSession<TRuntime>, text: string): void => {
    // Asking to hang up is not work for the agent. The voice hands it over like
    // any other request, and routing it produced a chat turn explaining that
    // the agent could not end a call it was never able to end. The call ends
    // instead, whichever of the two notices arrives first.
    const endRequest = session.narration.endRequestOf(text);
    if (endRequest) {
      session.narration.requestEnd(endRequest);
      return;
    }
    if (handleStop(chat, session, text)) return;
    const normalized = utterance(text);
    if (CHECK_IN.test(normalized)) {
      session.narration.reply(isWorking(chat, session)
        ? session.narration.status() ?? "The agent is still working."
        : "I'm here and ready.");
      return;
    }
    const now = Date.now();
    if (normalized && session.lastHandoff && session.lastHandoff.normalized === normalized && now - session.lastHandoff.at < HANDOFF_DEDUPE_MS) {
      logger.info("agent_chat.codex_realtime_handoff_deduped", { sessionId: chat.session.id, chars: text.length });
      return;
    }
    const replacement = isReplacementCorrection(text);
    if (replacement) invalidateVoiceActions(chat.session.id, "correction");
    if (normalized) session.lastHandoff = { normalized, at: now };
    if (session.mode === "host") {
      void routeRequest(chat, session, text, { supersede: replacement });
      return;
    }
    // Codex runs the hand-off as a turn on the chat's own thread. ADE follows
    // it exactly as it follows a routed turn on any other provider.
    const runtime = session.transport?.runtime ?? null;
    const runningTurnId = runtime?.activeTurnId ?? null;
    if (replacement && runningTurnId && session.transport) {
      void session.transport.request("turn/interrupt", { threadId: session.transport.threadId, turnId: runningTurnId })
        .catch((error) => logger.warn("agent_chat.codex_voice_correction_interrupt_failed", { sessionId: chat.session.id, error: String(error) }));
    }
    session.handoffs += 1;
    session.narration.beginTurn(false);
    if (runningTurnId && !replacement && chat.runtime === runtime) {
      // Codex steers the running turn with it; show it there now.
      session.narration.reply("Passed that to the agent working now.");
      emitSpokenUserMessage(chat, session, text, runningTurnId);
      session.voiceRequests.push({ text, shownInTurnId: runningTurnId, at: now });
    } else {
      session.voiceRequests.push({ text, shownInTurnId: null, at: now });
    }
    if (session.voiceRequests.length > 16) session.voiceRequests.splice(0, session.voiceRequests.length - 16);
  };

  /** A `thread/realtime/*` notification from whichever app server carries the chat's voice. */
  const handleNotification = (chat: TChat, method: string, params: Record<string, unknown>): void => {
    const sessionId = chat.session.id;
    const session = sessions.get(sessionId);
    if (
      method !== "thread/realtime/outputAudio/delta"
      && method !== "thread/realtime/transcript/delta"
      && method !== "thread/realtime/item/transcript/delta"
    ) {
      logger.info("agent_chat.codex_realtime_event", {
        sessionId,
        method,
        active: Boolean(session),
        sdpBytes: typeof params.sdp === "string" ? params.sdp.length : undefined,
      });
    }
    if (!session?.startSent || (params.threadId && params.threadId !== session.transport?.threadId)) return;
    const item = params.item && typeof params.item === "object" ? params.item as Record<string, unknown> : null;
    if (session.realtimeSessionId && item?.realtimeSessionId && item.realtimeSessionId !== session.realtimeSessionId) return;
    switch (method) {
      case "thread/realtime/sdp": {
        const sdp = typeof params.sdp === "string" ? params.sdp : "";
        if (session.answer && sdp) {
          clearTimeout(session.answer.timer);
          session.answer.resolve(sdp);
          session.answer = null;
        }
        return;
      }
      case "thread/realtime/error":
        finish(chat, session, humanizeError(typeof params.message === "string" ? params.message : ""), false, "error");
        return;
      case "thread/realtime/closed": {
        const reason = typeof params.reason === "string" ? params.reason : "";
        const error = reason && reason !== "requested" ? `closed (${reason})` : null;
        finish(chat, session, error, false, error ? "error" : session.narration.endedByVoice() ? "voice" : null);
        return;
      }
      case "thread/realtime/started":
        if (typeof params.realtimeSessionId === "string") session.realtimeSessionId = params.realtimeSessionId;
        return;
      case "thread/realtime/outputAudio/delta":
        // The model is talking. That counts as speaking, so the silence the
        // progress narration waits for is real silence and never the model's
        // own words being talked over.
        session.narration.noteModelSpoke();
        return;
      case "thread/realtime/item/started": {
        if (session.mode === "host") return;
        if (item?.type !== "transcriptSegment" || typeof item.id !== "string") return;
        // The user's own words are the barge-in signal: from here the voice
        // stays quiet until they have finished, and any pending CUA review/step is invalidated.
        if (item.role === "user") {
          invalidateVoiceActions(chat.session.id, "speech_start");
          session.narration.noteUserSpoke("");
        }
        upsertCaption(session, item.id, {
          role: item.role === "user" ? "user" : "assistant",
          text: typeof item.text === "string" ? item.text : "",
        });
        return;
      }
      case "thread/realtime/item/transcript/delta": {
        if (session.mode === "host") return;
        const itemId = typeof params.itemId === "string" ? params.itemId : "";
        const delta = typeof params.delta === "string" ? params.delta : "";
        if (itemId && delta) upsertCaption(session, itemId, { delta });
        return;
      }
      case "thread/realtime/item/completed": {
        if (session.mode === "host") return;
        // Native Codex can already have accepted an accidental handoff by
        // the time the client hears it. Cancel only the exact new control
        // turn from the timeline, never the work a check-in steered into.
        if (item?.type === "turnInputAccepted" && item.mode === "start"
          && typeof item.turnId === "string" && typeof item.input === "string") {
          const stop = isSpokenStop(item.input);
          const transport = session.transport;
          if (transport && item.turnId !== session.lastStop?.turnId && (CHECK_IN.test(utterance(item.input)) || stop)) {
            if (stop) session.lastStop = { turnId: item.turnId, at: Date.now() };
            void transport.request("turn/interrupt", { threadId: transport.threadId, turnId: item.turnId })
              .catch((error) => logger.warn("agent_chat.codex_voice_control_turn_failed", { sessionId, error: String(error) }));
          }
          return;
        }
        if (item?.type !== "transcriptSegment" || typeof item.id !== "string") return;
        const role = item.role === "user" ? "user" : "assistant";
        const text = typeof item.text === "string" ? item.text.trim() : "";
        upsertCaption(session, item.id, { role, text, final: true });
        if (text) session.transcript.push({ role, text });
        if (role === "user" && text) {
          session.narration.noteUserSpoke(text);
          handleStop(chat, session, text);
        }
        return;
      }
      // With client-managed hand-offs Codex sends only this flat pair; native
      // sessions use the items above, so each mode reads exactly one source.
      case "thread/realtime/transcript/delta": {
        // Barge-in is driven by the user's own words, so it is read before the
        // per-mode caption gate below: both transports are client-managed now,
        // and which shape carries captions must not decide who wins the floor.
        const isUserDelta = params.role === "user" && typeof params.delta === "string" && params.delta.length > 0;
        const flatUserId = `flat-user-${session.flatCaptionSeq}`;
        const userCaptionOpen = session.captions.some((caption) => caption.id === flatUserId && !caption.final);
        if (isUserDelta) {
          if (!userCaptionOpen) invalidateVoiceActions(chat.session.id, "speech_start");
          session.narration.noteUserSpoke("");
        }
        if (session.mode !== "host") return;
        const role = params.role === "user" ? "user" : "assistant";
        const delta = typeof params.delta === "string" ? params.delta : "";
        if (!delta) return;
        const id = `flat-${role}-${session.flatCaptionSeq}`;
        const open = session.captions.some((caption) => caption.id === id && !caption.final);
        upsertCaption(session, id, open ? { delta } : { role, delta });
        return;
      }
      case "thread/realtime/transcript/done": {
        const role = params.role === "user" ? "user" : "assistant";
        const text = typeof params.text === "string" ? params.text.trim() : "";
        // Same reason as the delta above: an out-loud request to hang up has to
        // be honoured whichever transcript shape this transport sends, or a
        // client-managed Codex call silently loses it.
        if (role === "user" && text) {
          session.narration.noteUserSpoke(text);
          handleStop(chat, session, text);
        }
        if (session.mode !== "host") return;
        const id = `flat-${role}-${session.flatCaptionSeq}`;
        session.flatCaptionSeq += 1;
        if (!text) return;
        upsertCaption(session, id, { role, text, final: true });
        session.transcript.push({ role, text });
        return;
      }
      case "thread/realtime/itemAdded": {
        const raw = params.item;
        const added = typeof raw === "string"
          ? (() => { try { return JSON.parse(raw) as Record<string, unknown>; } catch { return null; } })()
          : item;
        if (added?.type !== "handoff_request") return;
        // Counted where the request actually reaches a chat: a hand-off the
        // route refuses was never handed to the agent, and the summary line
        // must not claim it was.
        const text = typeof added.input_transcript === "string" ? added.input_transcript.trim() : "";
        if (text) handleHandoff(chat, session, text);
        return;
      }
      default:
        return;
    }
  };

  /**
   * What the voice model knows before the first word. Codex's own startup
   * context covers the workspace and recent threads; this adds what only ADE
   * knows, the user's voice style, and the chat's latest messages.
   */
  const buildInitialItems = (
    chat: TChat,
    prompt: string,
    runningApps: readonly string[] = [],
  ): Array<{ role: "user" | "developer" | "assistant"; text: string }> => {
    const summary = deps.chatSummary(chat.session.id);
    const provider = chat.session.provider;
    const glossaryTerms = (deps.voiceGlossaryTerms ? deps.voiceGlossaryTerms() : loadVoiceGlossaryTerms())
      .map((term) => term.trim())
      .filter(Boolean);
    const visibleApps = runningApps.map((name) => name.trim()).filter(Boolean);
    const context = [
      prompt,
      `Chat: ${summary?.title?.trim() || "Untitled"}`,
      `Agent: ${providerDisplayLabel(provider, String(provider))} (${chat.session.model})`,
      summary?.laneName && `Lane: ${summary.laneName}`,
      chat.laneWorktreePath && !pathsEqual(chat.laneWorktreePath, homedir()) && `Worktree: ${chat.laneWorktreePath}`,
      `[STATUS] Agent: ${deps.chatIsRunning(chat) ? "working" : "idle"}`,
      SCREEN_CONTROL_VOICE_GUIDANCE,
      visibleApps.length > 0 && `Open apps on this computer: ${visibleApps.join(", ")}`,
      glossaryTerms.length > 0 && `Vocabulary / proper nouns: ${glossaryTerms.join(", ")}`,
      "Subagents can outlive the current turn. Wait for their own results.",
      VOICE_CALL_LIMIT_PROMPT,
      "Your settings are under Settings, Chat, Voice conversations. The following messages are recent chat history.",
    ].filter(Boolean).join("\n");
    const history = chat.recentConversationEntries
      .slice(-HISTORY_ENTRIES)
      .map((entry) => {
        // Scrubbed before the cut: this leaves for the voice provider, which may not be the chat's own.
        const text = (entry.role === "user"
          ? scrubVoiceUserMessage(entry, HISTORY_ENTRY_CHARS)
          : scrubVoiceFileContent(entry.text, Number.POSITIVE_INFINITY)).trim();
        return {
          role: entry.role,
          text: text.length > HISTORY_ENTRY_CHARS ? `${text.slice(0, HISTORY_ENTRY_CHARS)}…` : text,
        };
      })
      .filter((entry) => entry.text.length > 0);
    return [{ role: "developer", text: context }, ...history];
  };

  const nativeTransport = async (chat: TChat): Promise<Transport<TRuntime>> => {
    const runtime = await deps.ensureCodexRuntime(chat);
    if (runtime.authMode && !/^chatgpt(?:AuthTokens)?$/i.test(runtime.authMode)) {
      throw new Error("Voice needs Codex signed in with ChatGPT.");
    }
    if (!codexPlanIncludesVoice(runtime.accountPlanType ?? null)) {
      throw new Error(`Your ChatGPT plan (${runtime.accountPlanType}) does not include Codex voice.`);
    }
    const threadId = await deps.ensureCodexThread(chat, runtime);
    const request = (method: string, params: unknown, options?: { timeoutMs?: number }) =>
      runtime.request(method, params, { timeoutMs: options?.timeoutMs ?? deps.requestTimeoutMs });
    return {
      kind: "native",
      threadId,
      serverVersion: runtime.serverVersion ?? null,
      runtime,
      request,
      // The chat's runtime keeps running; only the call ends. When OpenAI or
      // Codex ended it already, there is nothing to stop.
      release: (userInitiated) => {
        if (!userInitiated) return;
        void request("thread/realtime/stop", { threadId }).catch((error: unknown) => {
          logger.warn("agent_chat.codex_realtime_stop_failed", {
            sessionId: chat.session.id,
            error: error instanceof Error ? error.message : String(error),
          });
        });
      },
    };
  };

  const hostTransport = async (chat: TChat, session: VoiceSession<TRuntime>): Promise<Transport<TRuntime>> => {
    const { executable, env } = deps.resolveCodexExecutable(chat);
    if (!executable) throw new Error(`Voice needs ${BRAND.NAME}'s Codex on this machine and a ChatGPT sign-in.`);
    const host: CodexVoiceHost = await startCodexVoiceHost({
      executable,
      env,
      cwd: chat.laneWorktreePath?.trim() || homedir(),
      logger,
      sessionId: chat.session.id,
      onNotification: ({ method, params }) => {
        if (sessions.get(chat.session.id) !== session) return;
        if (method.startsWith("thread/realtime/")) handleNotification(chat, method, params);
      },
      onExit: (reason) => finish(chat, session, reason, false, "error"),
    });
    return {
      kind: "host",
      threadId: host.threadId,
      serverVersion: host.serverVersion,
      runtime: null,
      request: (method, params, options) => host.request(method, params, options),
      // The host is private to this session: stop the call, then the process.
      // At shutdown the process may exit before the reply, so close at once.
      release: (_userInitiated, immediate) => {
        const stopping = host.request("thread/realtime/stop", { threadId: host.threadId }).catch(() => {});
        if (immediate) host.close();
        else void stopping.finally(() => host.close());
      },
    };
  };

  const stop = async ({ sessionId, token, endReason, error }: AgentChatCodexRealtimeStopArgs): Promise<void> => {
    // Read before the chat: an ended call's chat may be gone.
    const session = sessions.get(sessionId.trim());
    if (!session || (token && session.token !== token)) return;
    const chat = deps.ensureChat(sessionId.trim());
    logger.info("agent_chat.codex_realtime_stop", {
      sessionId: chat.session.id,
      mode: session.mode,
      durationMs: Date.now() - session.startedAt,
    });
    finish(chat, session, error ?? null, true, endReason ?? (error ? "error" : "user"));
  };

  const recordStart = (chat: TChat, outcome: "completed" | "failed"): void => {
    captureFeatureUsedAnalytics({
      analytics: deps.analytics,
      surface: "desktop",
      feature: "chat",
      action: "voice_conversation_started",
      outcome,
      provider: chat.session.provider,
      sessionId: chat.session.id,
      extraProperties: { mode: "codex_voice", ...(outcome === "failed" ? { reason: "start_failed" } : {}) },
    });
  };

  const start = async ({
    sessionId,
    sdp,
    existingCall,
    preferences: rawPreferences,
    fallbackFrom,
  }: AgentChatCodexRealtimeStartArgs): Promise<AgentChatCodexRealtimeStartResult> => {
    // Pass the offer through byte for byte: SDP lines end in CRLF, and a trimmed
    // offer loses the last one, which OpenAI's parser rejects as "EOF".
    const offer = typeof sdp === "string" ? sdp : "";
    const callId = typeof existingCall?.callId === "string" ? existingCall.callId.trim() : "";
    if (Boolean(callId) === Boolean(offer.trim())) throw new Error("Voice needs either a WebRTC offer or a negotiated call ID.");
    const preferences = normalizeCodexVoicePreferences(rawPreferences);
    const chat = deps.ensureChat(sessionId.trim());
    const previous = sessions.get(chat.session.id);
    if (previous) finish(chat, previous, null, true, "replaced");
    // The sink inside the narrator has to reach the session it narrates, and
    // the session has to hold the narrator. One holder breaks the cycle without
    // a placeholder session anyone could read from by mistake.
    const sessionRef: { current: VoiceSession<TRuntime> | null } = { current: null };
    const session: VoiceSession<TRuntime> = {
      token: randomUUID(),
      voiceSessionId: randomUUID(),
      lastStop: null,
      lastHandoff: null,
      mode: chat.session.provider === "codex" ? "native" : "host",
      transport: null,
      startedAt: Date.now(),
      live: false,
      finished: false,
      fallbackFrom: fallbackFrom ?? null,
      endCause: null,
      answer: null,
      captions: [],
      transcript: [],
      handoffs: 0,
      realtimeSessionId: null,
      voiceRequests: [],
      narration: createVoiceNarration({
        updates: preferences.updates,
        logger,
        sessionId: chat.session.id,
        sink: {
          // The narrator decides whether a line is worth saying; the session
          // answers whether there is still a call to say it on.
          speak: (text) => {
            const live = sessionRef.current;
            if (!live?.live || live.finished || !live.transport) return false;
            void live.transport.request("thread/realtime/appendSpeech", {
              threadId: live.transport.threadId,
              text,
            }).catch((error: unknown) => {
              logger.warn("agent_chat.codex_realtime_speak_failed", {
                sessionId: chat.session.id,
                error: error instanceof Error ? error.message : String(error),
              });
            });
            return true;
          },
          tell: (text) => {
            const live = sessionRef.current;
            if (!live?.live || live.finished || !live.transport) return;
            void live.transport.request("thread/realtime/appendText", {
              threadId: live.transport.threadId,
              text,
              role: "developer",
            }).catch((error: unknown) => {
              logger.warn("agent_chat.codex_realtime_tell_failed", {
                sessionId: chat.session.id,
                error: error instanceof Error ? error.message : String(error),
              });
            });
          },
          end: () => {
            const live = sessionRef.current;
            if (live) finish(chat, live, null, true, "voice");
          },
          timeUp: () => {
            const live = sessionRef.current;
            if (live) finish(chat, live, null, true, "ceiling_timeout");
          },
          isLive: () => Boolean(sessionRef.current?.live),
        },
      }),
      startSent: false,
      lastReadAt: 0,
      orphanTimer: null,
      flatCaptionSeq: 0,
    };
    sessionRef.current = session;
    // Registered before any await, so a stop or a second start can end it.
    sessions.set(chat.session.id, session);
    const stopped = () => new Error("Voice was stopped.");
    let startAcked = false;
    let answerTimedOut = false;
    try {
      const transport = session.mode === "native"
        ? await nativeTransport(chat)
        : await hostTransport(chat, session);
      if (session.finished) {
        // Only a private host needs disposal. A late thread-wide stop on
        // a shared native runtime can hang up the replacement call.
        transport.release(transport.kind === "host" || !sessions.has(chat.session.id));
        throw stopped();
      }
      session.transport = transport;
      const runningApps = await Promise.resolve(deps.getRunningApps ? deps.getRunningApps() : readVisibleAppNames()).catch(() => []);
      if (session.finished) throw stopped();
      const prompt = buildCodexVoicePrompt(preferences);
      const initialItems = buildInitialItems(chat, prompt, runningApps);
      logger.info("agent_chat.codex_realtime_start", {
        sessionId: chat.session.id,
        mode: session.mode,
        threadId: transport.threadId,
        offerBytes: offer.length,
        voice: preferences.voice,
        personality: preferences.personality,
        initialItems: initialItems.length,
        initialChars: initialItems.reduce((total, item) => total + item.text.length, 0),
      });
      const usesAccountVoiceSettings = codexServerSupportsAccountVoiceSettings(transport.serverVersion);
      const catalog = await readVoiceCatalog(transport, logger);
      if (session.finished) throw stopped();
      const voice = catalog.voices.includes(preferences.voice) ? preferences.voice : null;
      if (!callId && preferences.voiceExplicit && voice && catalog.selected && catalog.selected !== voice) {
        try {
          await transport.request(
            "account/voiceSettings/write",
            { voice },
            { timeoutMs: VOICE_SETTINGS_WRITE_TIMEOUT_MS },
          );
        } catch (error) {
          if (!session.finished) {
            logger.warn("agent_chat.codex_voice_settings_write_failed", {
              sessionId: chat.session.id,
              voice: preferences.voice,
              error: error instanceof Error ? error.message : String(error),
            });
          }
        }
        if (session.finished) throw stopped();
      }
      // Start the SDP answer timeout right before `thread/realtime/start` so a
      // slow `account/voiceSettings/write` does not consume the answer budget.
      const answer = callId ? Promise.resolve("") : new Promise<string>((resolve, reject) => {
        const timer = setTimeout(() => {
          answerTimedOut = true;
          finish(chat, session, "Codex did not answer the voice offer in time.", true, "error");
        }, ANSWER_TIMEOUT_MS);
        session.answer = { resolve, reject, timer };
      });
      // Rejections are delivered through `await answer` below; this keeps an
      // early one (a stop, an error, or a failed start request) from going unhandled.
      answer.catch(() => {});
      session.startSent = true;
      const params = {
        threadId: transport.threadId,
        outputModality: "audio",
        includeStartupContext: session.mode === "native",
        initialItems,
        delegationAckFiller: true,
        backendReasoningStatus: true,
        clientManagedHandoffs: true,
        ...(!usesAccountVoiceSettings && voice ? { voice } : {}),
        version: "v3",
        transport: callId ? { type: "existingCall", callId } : { type: "webrtc", sdp: offer },
      };
      const modern = {
        voiceSessionId: session.voiceSessionId,
        flushTranscriptTailOnSessionEnd: true,
        ...(session.mode === "native" ? {
          realtimeStartInstructions: VOICE_REQUEST_FRAME,
          realtimeEndInstructions: VOICE_END_FRAME,
        } : {}),
      };
      try {
        await transport.request("thread/realtime/start", { ...params, ...modern, prompt });
      } catch (error) {
        // Only retry a schema rejection before the call was accepted. Retrying
        // a network failure could open a second, billable realtime session.
        const message = String(error);
        if (session.finished || session.realtimeSessionId || (!callId && !session.answer)
          || !/unknown field|unexpected field|unsupported|not supported|invalid params/i.test(message)
          || !/prompt|voiceSessionId|flushTranscriptTailOnSessionEnd|realtime(?:Start|End)Instructions/i.test(message)) throw error;
        logger.warn("agent_chat.codex_voice_start_compat", { sessionId: chat.session.id });
        await transport.request("thread/realtime/start", params);
      }
      // Track that the app server acknowledged `thread/realtime/start` before
      // the answer timer fired so post-ack upstream SDP timeouts can be
      // distinguished from pre-ack start request hangs (`ADE-DESKTOP-MJ`).
      if (!answerTimedOut && !session.finished) {
        startAcked = true;
      }
      const answerSdp = await answer;
      if (session.finished) throw stopped();
      session.live = true;
      session.lastReadAt = Date.now();
      // The narrator anchors its own silence clock at the moment the call goes
      // live, so the first progress line waits a real pause rather than firing
      // on the greeting.
      session.narration.noteModelSpoke();
      session.orphanTimer = setInterval(() => {
        if (Date.now() - session.lastReadAt > ORPHAN_AFTER_MS) {
          logger.info("agent_chat.codex_realtime_orphaned", { sessionId: chat.session.id });
          finish(chat, session, "The voice window went away.", true, "error");
        }
      }, ORPHAN_CHECK_MS);
      session.orphanTimer.unref?.();
      logger.info("agent_chat.codex_realtime_answered", {
        sessionId: chat.session.id,
        threadId: transport.threadId,
        answerBytes: answerSdp.length,
        latencyMs: Date.now() - session.startedAt,
      });
      // The call's length counts from here, as its limit does.
      session.startedAt = Date.now();
      session.narration.startCallClock();
      recordStart(chat, "completed");
      markFeatureFound("voice");
      return { threadId: transport.threadId, sdp: answerSdp, token: session.token, limitMs: VOICE_CALL_LIMIT_MS };
    } catch (error) {
      const message = humanizeError(error instanceof Error ? error.message : String(error));
      const phase = !session.startSent
        ? "setup"
        : startAcked
          ? "awaiting_sdp_answer"
          : "start_request";
      // A start that fails releases whatever it opened, including a call the
      // app server already accepted.
      finish(chat, session, message, true, "error");
      logger.warn("agent_chat.codex_realtime_start_failed", {
        sessionId: chat.session.id,
        phase,
        startAcked,
        answerTimedOut,
        error: message,
      });
      // Hanging up while it connects, or calling again, is not a failed start.
      if (session.endCause === "error") recordStart(chat, "failed");
      // A custom Codex base URL (a local gateway) with no realtime endpoint
      // answers 404 on `/live`: the person's setup, not a defect. A post-ack
      // SDP answer timeout is an upstream network wait after `thread/realtime/start`
      // settled (`ADE-DESKTOP-MJ`).
      const failure = new Error(message);
      if (/\b404\b/.test(message) && /\/live\b/.test(message)) {
        throw markExpected(failure, "environment");
      }
      if (startAcked && answerTimedOut) {
        throw markExpected(failure, "network");
      }
      throw failure;
    }
  };

  /** Read-only: what the renderer's voice bar shows. */
  const getState = ({ sessionId, token }: AgentChatCodexRealtimeStateArgs): AgentChatCodexRealtimeState => {
    const session = sessions.get(sessionId.trim());
    if (!session || session.token !== token) {
      const entry = ended.get(token);
      const cause = entry ? entry.cause : session ? "replaced" : "unknown_session";
      return {
        status: "ended",
        working: false,
        captions: [],
        handoffs: 0,
        error: entry?.error ?? null,
        ...(cause ? { endCause: cause } : {}),
      };
    }
    const chat = deps.ensureChat(sessionId.trim());
    session.lastReadAt = Date.now();
    const runtime = session.transport?.runtime ?? null;
    const working = session.mode === "native"
      ? Boolean(runtime?.activeTurnId || runtime?.awaitingTurnStart)
      : deps.chatIsRunning(chat) || session.narration.isFollowing();
    return {
      status: "live",
      working,
      captions: session.captions.map((caption) => ({ ...caption })),
      handoffs: session.handoffs,
      error: null,
    };
  };

  /** The chat is closing, or its Codex runtime is gone: end its voice session. */
  const endForChat = (chat: TChat, reason: string): void => {
    const session = sessions.get(chat.session.id);
    if (session) finish(chat, session, reason, true, "error");
  };

  /** Another engine takes this chat's call over: one microphone per chat. */
  const endReplaced = (chat: TChat): void => {
    const session = sessions.get(chat.session.id);
    if (session) finish(chat, session, null, true, "replaced");
  };

  /** True while the chat's own Codex runtime carries a call, or starts one. */
  const hasNativeCall = (sessionId: string): boolean => sessions.get(sessionId)?.mode === "native";

  /**
   * A native session riding on this Codex runtime lost its call. `exited` is
   * false when the chat only lets go of a process that other chats keep: the
   * call has to be stopped there.
   */
  const onRuntimeExit = (chat: TChat, runtime: TRuntime, exited = true): void => {
    const session = sessions.get(chat.session.id);
    if (session?.transport?.runtime === runtime) {
      finish(chat, session, "Codex stopped during the voice session.", !exited, "error");
    }
  };

  /** Shutdown: end every session and close every host. */
  const endAll = (lookupChat: (sessionId: string) => TChat | undefined): void => {
    for (const [sessionId, session] of [...sessions]) {
      const chat = lookupChat(sessionId);
      if (chat) finish(chat, session, `${BRAND.NAME} is shutting down.`, true, "error", true);
      else {
        if (session.orphanTimer) clearInterval(session.orphanTimer);
        session.narration.clearTimers();
        session.transport?.release(true, true);
      }
    }
  };

  return {
    start,
    stop,
    getState,
    handleNotification,
    adoptTurn,
    observeChatEvent,
    endForChat,
    endReplaced,
    hasNativeCall,
    onRuntimeExit,
    endAll,
  };
}
