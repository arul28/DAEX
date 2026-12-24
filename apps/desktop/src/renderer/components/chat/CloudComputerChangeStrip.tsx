import { useEffect, useMemo, useReducer, useRef, useState } from "react";
import { ArrowsClockwise } from "@phosphor-icons/react";
import {
  cloudComputerChange,
  cloudComputerChangeText,
  GROW_CARD_MAX_MS,
  openDiskGrowCardAt,
  type CloudComputerChange,
} from "../../../shared/cloudComputerChange";
import type { CloudLaneJobSnapshot } from "../../../shared/cloudLaneLife";
import type { AgentChatEventEnvelope } from "../../../shared/types/chat";
import { cloudComputerRestartSeenAt, type AdeCloudLaneComputer } from "../../state/adeCloudLaneIndex";
import { noticeTone } from "../ui/notice/noticeTones";
import { ComposerStrip } from "./ProviderSignInSlot";
import { useChatMachineWake } from "./useChatMachineWake";

/**
 * Once the computer is back, DAEX there closes the turn the restart cut and
 * continues it. Until then the transcript still ends mid-turn: this long,
 * nothing asks for a message.
 */
const CHANGE_SETTLE_MS = 60_000;

/** The planned change the chat's DAEX Cloud computer goes through now, and whether one just ended. */
export function useCloudComputerChange(args: {
  sessionId: string | null;
  events: readonly AgentChatEventEnvelope[];
  /** The lane's change that this window knows (`useChatCloudLaneJob`). */
  job: CloudLaneJobSnapshot | null;
  /** A lane's computer, or a scout's, which has no lane. */
  computer: Pick<AdeCloudLaneComputer, "instanceId" | "state" | "restart"> | null;
  /** The chat is on DAEX Cloud and no turn runs: only then can its grow card say anything new. */
  readCard: boolean;
  connected: boolean;
}): { change: CloudComputerChange | null; settling: boolean } {
  const { sessionId, events, job, computer, readCard, connected } = args;
  const [, redraw] = useReducer((count: number) => count + 1, 0);
  const growCardAtMs = useMemo(() => (readCard ? openDiskGrowCardAt(events) : null), [events, readCard]);
  const nowMs = Date.now();
  const change = cloudComputerChange({
    growCardAtMs,
    job,
    // A computer that answers is back, whatever an older list read says.
    restart: connected || !computer?.restart
      ? null
      : { why: computer.restart, sinceMs: cloudComputerRestartSeenAt(computer.instanceId) ?? nowMs },
    state: connected ? null : computer?.state ?? null,
    nowMs,
  });
  const lastRef = useRef<{ sessionId: string | null; endedAtMs: number | null } | null>(null);
  if (change) lastRef.current = { sessionId, endedAtMs: null };
  else if (lastRef.current?.sessionId !== sessionId) lastRef.current = null;
  else if (lastRef.current && lastRef.current.endedAtMs == null) lastRef.current.endedAtMs = nowMs;
  const endedAtMs = lastRef.current?.endedAtMs ?? null;
  const settleUntilMs = endedAtMs != null && nowMs - endedAtMs < CHANGE_SETTLE_MS ? endedAtMs + CHANGE_SETTLE_MS : null;

  // A grow card nobody closed ends on its own.
  const cardEndsAtMs = change?.kind === "grow" && growCardAtMs != null ? growCardAtMs + GROW_CARD_MAX_MS : null;
  const nextAtMs = change?.lateAtMs ?? settleUntilMs ?? (cardEndsAtMs != null && cardEndsAtMs > nowMs ? cardEndsAtMs : null);
  useEffect(() => {
    if (nextAtMs == null) return undefined;
    const timer = window.setTimeout(redraw, Math.max(0, nextAtMs - Date.now()) + 50);
    return () => window.clearTimeout(timer);
  }, [nextAtMs]);

  const kind = change?.kind ?? null;
  const late = change?.late === true;
  // The same object while nothing about it changed: the strip's slot is memoized on it.
  const stable = useMemo(() => change, [kind, late, change?.lateAtMs]); // eslint-disable-line react-hooks/exhaustive-deps
  // Also while DAEX still tells the chat that asked for the change to go on.
  return { change: stable, settling: settleUntilMs != null || job?.requestResumePending === true };
}

/** Above the prompt box while the chat's computer goes through a planned change. */
export function CloudComputerChangeStrip({ change, turnCut, connected }: {
  change: CloudComputerChange;
  turnCut: boolean;
  /** The chat has a link to the computer, so there is nothing to connect. */
  connected: boolean;
}) {
  const machine = useChatMachineWake();
  const [connecting, setConnecting] = useState(false);
  const tone = noticeTone(change.late ? "warning" : "info");
  const text = cloudComputerChangeText(change, turnCut);
  return (
    <ComposerStrip
      accent={tone.color}
      logo={<ArrowsClockwise size={13} weight="bold" style={{ color: tone.color }} />}
      long={text.long}
      short={text.short}
      testId="cloud-computer-change-note"
      announce
    >
      {change.late && !connected && !machine.gone && !machine.signedOutInstanceId ? (
        <button
          type="button"
          className="kit-btn ade-psi-button"
          data-size="sm"
          disabled={connecting}
          onClick={() => {
            setConnecting(true);
            // A failure shows its reason in the chat's wake banner.
            void machine.wake({ pressed: true }).finally(() => setConnecting(false));
          }}
        >
          {connecting ? "Connecting…" : "Connect now"}
        </button>
      ) : null}
    </ComposerStrip>
  );
}
