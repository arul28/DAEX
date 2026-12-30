import {
  CLOUD_SIGN_IN_CODE_EXPIRED,
  CLOUD_SIGN_IN_CODE_REFUSED,
  CLOUD_SIGN_IN_LINK_CHANGED,
} from "../../../account-directory/src/cloud/contract";
import { isAdeFreeModelId } from "./adeFreeModels";
import { BRAND } from "./brand";
import type { ChatLaunchCloudState } from "./types/chatLaunch";

/**
 * The words of a cloud start's sign-in step (a launch's `signIn`, or a queued
 * message's), the same on the desktop card, the web card and the queued
 * message card. The phone follows the same list
 * (`briefs/cloud-first-sign-in-phone.md`). What the wait costs and whether a
 * free model is offered are the server's answers; nothing here decides them.
 */
export type CloudSignInStepFacts = NonNullable<ChatLaunchCloudState["signIn"]>;

export type CloudSignInStepWords = {
  title: string;
  /** What to do, at most two sentences; null when the `reason` says it (an API key, a desktop-only sign-in). */
  instruction: string | null;
  /** What changed or failed, from the computer; shown whenever set. */
  reason: string | null;
  /** "You have 15 minutes.", from `expiresAt`, rounded down; null without one or once it passed. */
  timeLeft: string | null;
  /** The server's cost line, as sent. */
  charge: string | null;
  freeModelButton: string | null;
  freeModelNote: string | null;
  ownComputer: string | null;
  /**
   * The step's one line: what changed first, then what to do. A new code after
   * the last one went reads "<reason> The new code: <code>", so it never reads
   * as if the code shown is the one that expired.
   */
  detail: string | null;
};

export const CLOUD_SIGN_IN_FREE_MODEL_NOTE = "The model is free with ads. The computer is charged as usual, from when this wait started.";
/** The same note for OpenCode Zen's free model, which the step offers when DAEX Free Models can't take the chat: no ads. */
export const CLOUD_SIGN_IN_ZEN_MODEL_NOTE = "The model is free. The computer is charged as usual, from when this wait started.";

function terminalCountdown(expiresAt: number, now: number): string {
  const left = Math.max(0, Math.ceil((expiresAt - now) / 1000));
  return Math.floor(left / 60) + ":" + String(left % 60).padStart(2, "0") + " left";
}

function timeLeftOf(expiresAt: number | null | undefined, now: number): string | null {
  if (expiresAt == null || !Number.isFinite(expiresAt)) return null;
  const minutes = Math.floor((expiresAt - now) / 60_000);
  if (expiresAt <= now) return null;
  if (minutes < 1) return "Less than a minute left.";
  return minutes === 1 ? "You have 1 minute." : `You have ${minutes} minutes.`;
}

/** The account service emits these exact instructions when an old code or page expires. */
export function isCloudSignInRestart(reason: string | null): boolean {
  return reason === CLOUD_SIGN_IN_LINK_CHANGED || reason === CLOUD_SIGN_IN_CODE_EXPIRED || reason === CLOUD_SIGN_IN_CODE_REFUSED;
}

export function cloudSignInStepWords(signIn: CloudSignInStepFacts, now: number, hideDeviceCode = false): CloudSignInStepWords {
  // The banner can repeat a device code separately from the copy button.
  const codeHidden = hideDeviceCode && Boolean(signIn.userCode);
  const pastes = signIn.needsPastedCode === true && Boolean(signIn.jobId);
  const terminal = signIn.kind === "terminal" || signIn.provider === "claude" || signIn.provider === "codex";
  const instruction = terminal
    ? signIn.provider === "codex"
      ? "Use your ChatGPT or Codex subscription on this computer."
      : "Use your Claude subscription on this computer."
    : signIn.userCode
    ? codeHidden ? "Copy the code and enter it on the sign-in page." : `Open the page and type this code: ${signIn.userCode}`
    : pastes
      ? "Open sign-in, then paste the code it shows here."
      : null;
  const rawReason = terminal ? null : signIn.reason?.trim() || null;
  // Keep fixed recovery instructions. Other provider output can repeat
  // a previous or reformatted code, even with no separate userCode.
  const instructionOnly = !signIn.userCode && (signIn.kind === "api_key" || signIn.kind === "desktop");
  const reason = hideDeviceCode && rawReason && !instructionOnly && !isCloudSignInRestart(rawReason)
    ? "Streamer mode hides the sign-in message."
    : rawReason;
  return {
    title: `Sign in to ${signIn.label} to start the chat`,
    instruction,
    reason,
    detail: !terminal && reason && signIn.userCode && !codeHidden ? `${reason} The new code: ${signIn.userCode}` : [reason, instruction].filter(Boolean).join(" ") || null,
    timeLeft: terminal && signIn.expiresAt != null
      ? terminalCountdown(signIn.expiresAt, now)
      : timeLeftOf(signIn.expiresAt, now),
    charge: signIn.charge?.sentence?.trim() || null,
    freeModelButton: signIn.freeModel ? `Start with ${signIn.freeModel.label} instead` : null,
    freeModelNote: signIn.freeModel
      ? isAdeFreeModelId(signIn.freeModel.modelId) ? CLOUD_SIGN_IN_FREE_MODEL_NOTE : CLOUD_SIGN_IN_ZEN_MODEL_NOTE
      : null,
    ownComputer: !terminal && signIn.ownComputer && signIn.provider !== "antigravity"
      ? `Signed in on your own computer? Turn on Share my sign-ins in Settings › ${BRAND.CLOUD_NAME}, and this step goes away.`
      : null,
  };
}
