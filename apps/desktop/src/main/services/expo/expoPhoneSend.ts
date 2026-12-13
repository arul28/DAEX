import { BRAND } from "../../../shared/brand";
import type { AppleExpoSendToPhoneResult } from "../../../shared/types/iosSimulator";

/**
 * The answers of `ios_simulator.expoSendToPhone` ("Open on this iPhone" /
 * "Send to my iPhone"): one plain sentence for the person, the preview it is
 * about, and the Expo Go fit. Never the link.
 */

/** What is known about a preview's Expo Go fit (`phonePreviewFacts`). */
export type PhonePreviewFacts = {
  projectName: string | null;
  sdkMajor: number | null;
  compatibleWithAppStoreExpoGo: boolean | null;
};

const PHONE_SEND_MESSAGES: Record<"not-running" | "unavailable" | "stopped", string> = {
  "not-running": "No app preview is running for this lane. Start one on your computer first.",
  unavailable: `This computer can't reach your phone right now. Check that you're signed in to ${BRAND.NAME} here, then try again.`,
  stopped: "The preview changed before it reached your phone. Check it and try again.",
};

/** For the person: what's wrong and what to ask for, with no build words. The technical reason goes in `detail`. */
export const EXPO_GO_NEEDS_MORE_MESSAGE = "This app needs more than Expo Go can run. Ask your agent to make a compatible preview.";

export function phoneSendRefusal(
  reason: NonNullable<AppleExpoSendToPhoneResult["reason"]>,
  previewId: string | null,
  facts?: PhonePreviewFacts,
): AppleExpoSendToPhoneResult {
  const sdk = facts?.sdkMajor ? ` (SDK ${facts.sdkMajor})` : "";
  return {
    ready: false,
    reason,
    previewId,
    message: reason === "needs-dev-build"
      ? EXPO_GO_NEEDS_MORE_MESSAGE
      : PHONE_SEND_MESSAGES[reason],
    ...(reason === "needs-dev-build"
      ? { detail: `This project${sdk} doesn't run in the App Store version of Expo Go; it needs a development build.` }
      : {}),
    projectName: facts?.projectName ?? null,
    sdkMajor: facts?.sdkMajor ?? null,
    compatibleWithAppStoreExpoGo: facts?.compatibleWithAppStoreExpoGo ?? null,
  };
}

export function phoneSendReady(previewId: string, facts: PhonePreviewFacts): AppleExpoSendToPhoneResult {
  return {
    ready: true,
    reason: null,
    previewId,
    message: null,
    projectName: facts.projectName,
    sdkMajor: facts.sdkMajor,
    compatibleWithAppStoreExpoGo: facts.compatibleWithAppStoreExpoGo,
  };
}
