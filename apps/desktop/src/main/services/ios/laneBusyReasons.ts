import type { AppleLaneBusyReason } from "../../../shared/types/appleDeviceStatus";
import { BRAND } from "../../../shared/brand";
import type { SimRecording } from "./recording/simRecordingService";

/** What the Apple service knows about one lane's device at this moment. */
export type LaneBusyFacts = {
  streaming: boolean;
  /** A window on this machine, a phone or a web tab shows the live view. It opens the view again after a stop. */
  watched: boolean;
  recording: Pick<SimRecording, "mode" | "chatSessionId"> | null;
  testing: boolean;
  launching: boolean;
  installing: boolean;
  lease: { holder: string; expiresAt: string; ofThisChat: boolean } | null;
};

function recordingReason(recording: NonNullable<LaneBusyFacts["recording"]>, chatSessionId: string | null): AppleLaneBusyReason {
  const others = Boolean(recording.chatSessionId && recording.chatSessionId !== chatSessionId);
  const automatic = recording.mode === "auto";
  return {
    kind: "recording",
    reason: `making ${others ? "another chat's" : "this chat's"} ${automatic ? "automatic " : ""}recording`,
    nextAction: others
      ? `Wait for that chat to ${automatic ? "end its turn" : "run daex apple record-stop"}`
      : `Run daex apple record-stop --text${automatic ? ", or let it stop when this turn ends" : ""}`,
    passive: automatic && !others,
  };
}

/**
 * Everything that uses a lane's device right now, each with what ends it.
 *
 * One list for every caller: `shutdown` reports it, `devicePromote` ends the
 * passive part and refuses for the rest. It named only the first reason
 * before, so a caller that cleared one met the next on the retry.
 */
export function laneBusyReasons(facts: LaneBusyFacts, chatSessionId: string | null): AppleLaneBusyReason[] {
  const reasons: AppleLaneBusyReason[] = [];
  if (facts.testing) {
    reasons.push({ kind: "tests", reason: "running tests", nextAction: "Wait for the daex apple test run to end", passive: false });
  }
  if (facts.launching) {
    reasons.push({
      kind: "launch",
      reason: "launching a build",
      nextAction: "Wait for the launch to end. If it is stuck, run daex apple shutdown --force",
      passive: false,
    });
  }
  if (facts.installing) {
    reasons.push({ kind: "install", reason: "held by an install in this lane", nextAction: "Wait for the daex apple install to end", passive: false });
  }
  if (facts.lease) {
    const { holder, expiresAt, ofThisChat } = facts.lease;
    reasons.push({
      kind: "lease",
      reason: `leased to ${ofThisChat ? "this chat" : holder} until ${expiresAt}`,
      nextAction: ofThisChat
        ? "Run daex apple lease release --token <t>"
        : `Wait for that turn to end, or have ${holder} run daex apple lease release --token <t>`,
      passive: ofThisChat,
    });
  }
  if (facts.recording) reasons.push(recordingReason(facts.recording, chatSessionId));
  if (facts.streaming || facts.watched) {
    reasons.push({
      kind: "stream",
      reason: `streaming its live view${facts.watched ? ` to a ${BRAND.NAME} window or phone, which opens it again after a stop` : ""}`,
      nextAction: facts.watched ? "Close the simulator view there" : "Run daex apple stream-stop --text",
      passive: true,
    });
  }
  return reasons;
}
