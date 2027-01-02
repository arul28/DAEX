import { useCallback, useEffect, useId, useState, type CSSProperties, type ReactNode } from "react";
import {
  ArrowClockwise,
  ArrowsLeftRight,
  CaretRight,
  ChatCircleDots,
  CircleNotch,
  Warning,
  WarningCircle,
} from "@phosphor-icons/react";
import type {
  AgentChatContinuityRecoveryResult,
  AgentChatNoticeDetail,
  AgentChatRecoverContinuityArgs,
} from "../../../shared/types";
import { BRAND } from "../../../shared/brand";
import { useAgentChatApi, useChatPaneScope } from "./agentChatApi";
import { chatApiPin, requireChatPin } from "./chatMachinePin";
import { useChatRuntimeScope } from "./ChatRuntimeScope";
import { SmartTooltip } from "../ui/SmartTooltip";
import { QUIET_LINE_ICON_CLASS, QUIET_LINE_TEXT_CLASS } from "./quietLineStyle";
import "./providerSignInSlot.css";
import "./cloudChatRecovery.css";

/**
 * Window event the Work surface already listens for to switch the active chat
 * session — reused verbatim from the "Subagent spawned" deep-link chip so the
 * continuity card navigates through the same path.
 */
const SELECT_SESSION_EVENT = "ade:work:select-session";

type RecoverMode = AgentChatContinuityRecoveryResult["mode"];
type RecoveryFailureReason = AgentChatContinuityRecoveryResult["reason"];

function navigateToSession(sessionId: string, laneId?: string | null): void {
  try {
    window.dispatchEvent(
      new CustomEvent(SELECT_SESSION_EVENT, {
        detail: { sessionId, laneId: laneId ?? null },
      }),
    );
  } catch {
    /* no-op */
  }
}

function QuietLine({
  icon,
  children,
  testId,
}: {
  icon: ReactNode;
  children: ReactNode;
  testId: string;
}) {
  return (
    <div className="flex min-w-0 max-w-[var(--chat-content-width,52rem)] items-center gap-2 py-1 font-sans" data-testid={testId}>
      {icon}
      <span className={QUIET_LINE_TEXT_CLASS}>{children}</span>
    </div>
  );
}

function ReconnectedLine() {
  return (
    <QuietLine
      testId="continuity-reconnected"
      icon={<ArrowClockwise size={12} weight="regular" className={QUIET_LINE_ICON_CLASS} aria-hidden />}
    >
      Reconnected
    </QuietLine>
  );
}

function ContinuedInNewChatLine({ sessionId, laneId }: { sessionId: string; laneId?: string | null }) {
  return (
    <QuietLine
      testId="continuity-new-chat"
      icon={<ChatCircleDots size={12} weight="regular" className={QUIET_LINE_ICON_CLASS} aria-hidden />}
    >
      Continued in a new chat{" "}
      <button
        type="button"
        onClick={() => navigateToSession(sessionId, laneId)}
        className="inline-flex items-center gap-0.5 text-fg/70 underline-offset-2 transition-colors hover:text-fg hover:underline"
      >
        Open
        <CaretRight size={9} weight="bold" aria-hidden />
      </button>
    </QuietLine>
  );
}

/**
 * How long "Reconnecting…" may show. An attempt that never reported back (ADE
 * restarted mid-way, or the attempt hung) then offers the choices instead of
 * spinning forever.
 */
const AUTO_RECOVERY_PENDING_MAX_MS = 90_000;

/** Whether ADE's own attempt is still within its time; re-renders when it runs out. */
function useAutoRecoveryPending(detail: AgentChatNoticeDetail): boolean {
  const startedAt = detail.autoRecovery === "pending" ? Date.parse(detail.autoRecoveryStartedAt ?? "") : Number.NaN;
  // A notice written before the start time was recorded gets the full window from now.
  const deadline = Number.isFinite(startedAt) ? startedAt + AUTO_RECOVERY_PENDING_MAX_MS : null;
  const [expired, setExpired] = useState(() => deadline !== null && Date.now() >= deadline);
  useEffect(() => {
    if (detail.autoRecovery !== "pending") return;
    const remaining = deadline === null ? AUTO_RECOVERY_PENDING_MAX_MS : deadline - Date.now();
    if (remaining <= 0) {
      setExpired(true);
      return;
    }
    setExpired(false);
    const timer = window.setTimeout(() => setExpired(true), remaining);
    return () => window.clearTimeout(timer);
  }, [detail.autoRecovery, deadline]);
  return detail.autoRecovery === "pending" && !expired;
}

function failureCopy(reason: RecoveryFailureReason, isScout: boolean, switchedToHistory: boolean, canSwitchModel: boolean): string {
  const orSwitch = canSwitchModel ? ", or switch to another provider's model" : "";
  switch (reason) {
    case "not_required":
      return isScout ? `This ${BRAND.BOT_NOUN} is already reconnected.` : "This chat is already reconnected.";
    case "unsupported_provider":
      return isScout
        ? `This AI provider can't be reconnected automatically. Start a fresh chat${orSwitch}.`
        : `This AI provider can't be reconnected automatically. Start a new chat${orSwitch}.`;
    case "transient":
      return "That didn't work either. Wait a moment and try again.";
    default:
      if (switchedToHistory) {
        return isScout
          ? "Couldn't reach the original chat. Reconnect from history or start a fresh chat."
          : "Couldn't reach the original chat. Reconnect from history or start a new chat.";
      }
      return isScout
        ? `That didn't work either. Start a fresh chat${orSwitch}.`
        : `That didn't work either. Start a new chat${orSwitch}.`;
  }
}

/** Only `thread_missing` means the provider looked and found nothing; `unknown` may be the same. */
function reasonCopy(reason: AgentChatNoticeDetail["reason"], isScout: boolean): string {
  if (isScout) return "Your conversation and notes are safe.";
  switch (reason) {
    case "thread_missing": return "Its original session wasn't found. Your messages are saved.";
    case "unknown": return "Its original session may be gone. Your messages are saved.";
    default: return "Your messages and files are safe.";
  }
}

/**
 * A lost provider thread is ADE's problem, not the user's. ADE rebuilds it
 * from its own copy by itself, so the usual story is two quiet lines:
 * "Reconnecting…", then "Reconnected". The user only sees a choice when that
 * did not work: one strip, drawn like the composer's (`CloudWaysStrip`), with
 * the recommended way first.
 */
export function ChatContinuityRecoveryCard({
  detail,
  sessionId,
  turnActive,
  isScout = false,
  onRecoverContinuity,
  onSwitchModel,
}: {
  detail: AgentChatNoticeDetail;
  sessionId: string | null;
  turnActive: boolean;
  /** True for a CTO/scout session: refreshes its provider thread in-place rather than spawning a separate chat. */
  isScout?: boolean;
  onRecoverContinuity?: (
    args: AgentChatRecoverContinuityArgs,
  ) => Promise<AgentChatContinuityRecoveryResult>;
  /** Opens the model picker: a model from another provider doesn't need the lost session. */
  onSwitchModel?: () => void;
}) {
  const id = useId();
  const [pendingMode, setPendingMode] = useState<RecoverMode | null>(null);
  // Why the last action didn't work. A thrown error's wire text stays out.
  const [failure, setFailure] = useState<{ reason: RecoveryFailureReason; mode: RecoverMode } | null>(null);
  // Sticky once `retry_original` fails for a non-transient reason: a later
  // failure on `recover_from_history` stays on history recovery instead of
  // bouncing back to the already-failed original thread.
  const [escalatedToHistory, setEscalatedToHistory] = useState(false);
  const [result, setResult] = useState<AgentChatContinuityRecoveryResult | null>(null);
  useEffect(() => {
    setEscalatedToHistory(false);
    setFailure(null);
    setResult(null);
  }, [sessionId, detail.originalThreadId]);
  const agentChatApi = useAgentChatApi();
  // The chat's machine; a personal chat's adapter names its own.
  const recoveryPin = chatApiPin(useChatRuntimeScope().pin, useChatPaneScope() != null);
  const autoRecoveryPending = useAutoRecoveryPending(detail);

  const runRecovery = useCallback(
    async (mode: RecoverMode) => {
      if (!sessionId || pendingMode) return;
      setPendingMode(mode);
      setFailure(null);
      try {
        const res = onRecoverContinuity
          ? await onRecoverContinuity({ sessionId, mode })
          : await agentChatApi.recoverContinuity({ sessionId, mode }, requireChatPin(recoveryPin));
        if (!res.ok) {
          if (
            mode === "retry_original"
            && res.reason !== "not_required"
            && res.reason !== "unsupported_provider"
            && res.reason !== "transient"
          ) {
            setEscalatedToHistory(true);
          }
          setFailure({ reason: res.reason, mode });
          return;
        }
        setResult(res);
        if (mode === "start_new_chat" && res.newSessionId) {
          navigateToSession(res.newSessionId, detail.spawnedSession?.laneId ?? null);
        }
      } catch {
        if (mode === "retry_original") {
          setEscalatedToHistory(true);
        }
        setFailure({ reason: "recovery_failed", mode });
      } finally {
        setPendingMode(null);
      }
    },
    [sessionId, pendingMode, detail.spawnedSession?.laneId, onRecoverContinuity, agentChatApi, recoveryPin],
  );

  // ── Resolved ─────────────────────────────────────────────────────────────
  if (result?.ok) {
    if (result.mode === "start_new_chat" && result.newSessionId) {
      return <ContinuedInNewChatLine sessionId={result.newSessionId} laneId={detail.spawnedSession?.laneId ?? null} />;
    }
    return <ReconnectedLine />;
  }
  if (detail.state === "reconstructed") return <ReconnectedLine />;
  if (detail.supersededBySessionId) {
    return <ContinuedInNewChatLine sessionId={detail.supersededBySessionId} laneId={detail.spawnedSession?.laneId ?? null} />;
  }

  // ── ADE is reconnecting by itself ─────────────────────────────────────────
  if (autoRecoveryPending) {
    return (
      <QuietLine
        testId="continuity-reconnecting"
        icon={<CircleNotch size={12} weight="bold" className={`${QUIET_LINE_ICON_CLASS} animate-spin`} aria-hidden />}
      >
        Reconnecting…
      </QuietLine>
    );
  }

  // ── It could not: one recommended action ──────────────────────────────────
  // A thread the provider no longer has can't come back, so "try again" means
  // rebuilding from ADE's copy; once retrying the original thread fails for a
  // non-transient reason, stay escalated on history recovery rather than
  // bouncing back to the failed original thread.
  const tryAgainMode: RecoverMode = detail.reason === "thread_missing" || escalatedToHistory
    ? "recover_from_history"
    : "retry_original";
  const fromHistory = tryAgainMode === "recover_from_history";
  const blocked = pendingMode !== null || turnActive || !sessionId;
  const ways: Array<{ id: string; label: string; hint: string; icon: ReactNode; busy: boolean; opensDialog?: boolean; run: () => void }> = [
    {
      id: "reconnect",
      label: pendingMode === tryAgainMode ? "Reconnecting…" : fromHistory ? "Reconnect from history" : "Try again",
      hint: fromHistory ? "Rebuilds the session from this chat's saved messages." : "Tries the original session again.",
      icon: <ArrowClockwise aria-hidden />,
      busy: pendingMode === tryAgainMode,
      run: () => { void runRecovery(tryAgainMode); },
    },
    ...(onSwitchModel ? [{
      id: "model",
      label: "Switch model",
      hint: "Choose a model from another provider to continue in this chat.",
      icon: <ArrowsLeftRight aria-hidden />,
      busy: false,
      opensDialog: true,
      run: onSwitchModel,
    }] : []),
    {
      id: "new-chat",
      label: isScout ? "Start fresh chat" : "Start a new chat",
      hint: isScout ? "Starts over with a fresh session." : "Opens a new chat. This one stays here.",
      icon: <ChatCircleDots aria-hidden />,
      busy: pendingMode === "start_new_chat",
      run: () => { void runRecovery("start_new_chat"); },
    },
  ];
  return (
    <section
      className="ade-psi-strip ade-cws"
      style={{ "--psi-accent": "var(--kit-warn)", marginTop: 12 } as CSSProperties}
      aria-labelledby={`${id}-title`}
      aria-busy={pendingMode !== null || undefined}
      data-testid="continuity-recovery-card"
    >
      <div className="ade-cws-in" data-few={ways.length <= 2 || undefined}>
        <span className="ade-psi-logo ade-cws-logo" aria-hidden>
          <Warning size={13} weight="fill" className="text-[var(--kit-warn)]" />
        </span>
        <div className="ade-cws-words">
          <p role="status">
            <span id={`${id}-title`} className="ade-cws-title">
              {isScout ? `Couldn't reconnect this ${BRAND.BOT_NOUN}` : "Couldn't reconnect this chat"}
            </span>
            {/* Not `ade-cws-why`: a narrow pane still has to say the messages are safe. */}
            <span className="text-[var(--kit-text-2)]"> · {reasonCopy(detail.reason, isScout)}</span>
          </p>
        </div>
        <div className="ade-cws-ways">
          {ways.map((way, index) => (
            <SmartTooltip key={way.id} content={{ label: way.label, description: way.hint }} wrapperClassName="flex shrink-0">
              <button
                type="button"
                className="ade-psi-action aria-disabled:cursor-default aria-disabled:opacity-60"
                data-primary={index === 0 || undefined}
                data-testid={`continuity-recovery-${way.id}`}
                aria-describedby={`${id}-${way.id}`}
                aria-haspopup={way.opensDialog ? "dialog" : undefined}
                // Not `disabled`: waiting keeps the keyboard's place.
                aria-disabled={blocked || undefined}
                onClick={() => { if (!blocked) way.run(); }}
              >
                {way.busy ? <CircleNotch weight="bold" className="ade-cws-spin" aria-hidden /> : way.icon}
                {way.label}
                <span id={`${id}-${way.id}`} hidden>{way.hint}</span>
              </button>
            </SmartTooltip>
          ))}
        </div>
        {failure ? (
          <p role="alert" className="ade-cws-error">
            <WarningCircle weight="fill" aria-hidden />
            <span>{failureCopy(failure.reason, isScout, escalatedToHistory && failure.mode === "retry_original", Boolean(onSwitchModel))}</span>
          </p>
        ) : null}
      </div>
    </section>
  );
}
