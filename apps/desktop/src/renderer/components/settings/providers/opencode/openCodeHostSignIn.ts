/**
 * Which OpenCode sign-ins this screen can finish.
 *
 * In the desktop app every one works, for any computer: a sign-in that comes
 * back to a localhost address on another computer is passed on to it
 * (`main/services/remoteRuntime/signInCallbackBridge.ts`). A web page cannot
 * listen on a port, so in DAEX Web those stay visible but off, with the
 * reason; the sign-ins that show a code work there too.
 */
import { useMemo } from "react";
import type { OpenCodeProviderAuthMethod } from "../../../../../shared/types/config";
import { BRAND } from "../../../../../shared/brand";
import { openCodeSignInReturnsToLocalhost } from "../../../../../shared/opencodeOAuth";
import { signInFinishesHere } from "../../../../../shared/signInReach";
import { isWebClientMode } from "../../../../lib/webClientMode";
import { useSettingsMachineScope } from "../../SettingsMachineScope";
import { signInMachineWords } from "../signInSheetParts";

export type OpenCodeHostSignIn = {
  /** The computer whose browser a blocked sign-in needs, inside a sentence. Null when this screen can finish every one. */
  browserOn: string | null;
  /** This method can't finish from this screen. */
  isBlocked: (method: OpenCodeProviderAuthMethod) => boolean;
  /** Every browser sign-in is blocked. */
  allBlocked: boolean;
  /** Why some or all of them are off, and what works instead. Null when none is. */
  reason: string | null;
};

export function useOpenCodeHostSignIn(
  providerId: string,
  methods: readonly OpenCodeProviderAuthMethod[],
): OpenCodeHostSignIn {
  const { isThisMachine, machineName } = useSettingsMachineScope();
  const isWeb = isWebClientMode();
  return useMemo(() => {
    const from = { isWeb, remote: !isThisMachine };
    const isBlocked = (method: OpenCodeProviderAuthMethod) =>
      openCodeSignInReturnsToLocalhost(providerId, method) && !signInFinishesHere("localhost", from);
    const blocked = methods.filter(isBlocked);
    const working = methods.find((method) => method.type === "oauth" && !isBlocked(method));
    const instead = working
      ? `Use “${working.label}” instead, or sign in from the ${BRAND.NAME} desktop app.`
      : methods.some((method) => method.type === "api")
        ? `Use an API key instead, or sign in from the ${BRAND.NAME} desktop app.`
        : `Sign in from the ${BRAND.NAME} desktop app.`;
    const subject = working ? blocked.map((method) => `“${method.label}”`).join(" and ") : "this sign-in";
    return {
      browserOn: signInFinishesHere("localhost", from)
        ? null
        : isThisMachine ? "the computer OpenCode runs on" : signInMachineWords(false, machineName),
      isBlocked,
      allBlocked: blocked.length > 0 && !working,
      reason: blocked.length > 0 ? `A web page can't finish ${subject}. ${instead}` : null,
    };
  }, [isThisMachine, isWeb, machineName, methods, providerId]);
}
