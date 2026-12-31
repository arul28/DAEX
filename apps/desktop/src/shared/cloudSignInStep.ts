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
  /** The server's line for a wait that uses credits. A free wait says nothing: a cost line there reads as a bill. */
  charge: string | null;
  freeModelButton: string | null;
  freeModelNote: string | null;
  ownComputer: string | null;
};

export const CLOUD_SIGN_IN_FREE_MODEL_NOTE = "Free · includes ads";
/** The same note for OpenCode Zen's free model, which the step offers when DAEX Free Models can't take the chat: no ads. */
export const CLOUD_SIGN_IN_ZEN_MODEL_NOTE = "Free · no ads";

/**
 * The computer has the pasted code and checks it with the provider: it asks for
 * no code any more, and the same sign-in goes on. Before its link comes the
 * computer asks for no code either, so the link tells the two apart.
 */
export function isCloudSignInVerifying(signIn: CloudSignInStepFacts): boolean {
  return signIn.kind === "url_paste" && Boolean(signIn.jobId && signIn.url) && !signIn.needsPastedCode && !signIn.reason?.trim();
}

/** The account service emits these exact instructions when an old code or page expires. */
export function isCloudSignInRestart(reason: string | null): boolean {
  return reason === CLOUD_SIGN_IN_LINK_CHANGED || reason === CLOUD_SIGN_IN_CODE_EXPIRED || reason === CLOUD_SIGN_IN_CODE_REFUSED;
}

export function cloudSignInStepWords(signIn: CloudSignInStepFacts, hideDeviceCode = false): CloudSignInStepWords {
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
    charge: signIn.charge && !signIn.charge.free ? signIn.charge.sentence.trim() || null : null,
    freeModelButton: signIn.freeModel ? "Start with a free model instead" : null,
    freeModelNote: signIn.freeModel
      ? isAdeFreeModelId(signIn.freeModel.modelId) ? CLOUD_SIGN_IN_FREE_MODEL_NOTE : CLOUD_SIGN_IN_ZEN_MODEL_NOTE
      : null,
    ownComputer: !terminal && signIn.ownComputer && signIn.provider !== "antigravity"
      ? `Signed in on your own computer? Turn on Share my sign-ins in Settings › ${BRAND.CLOUD_NAME}, and this step goes away.`
      : null,
  };
}
