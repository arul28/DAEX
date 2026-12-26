/**
 * OpenCode sign-ins that finish only in a browser on the computer OpenCode
 * runs on. On another computer's page, and in the hosted web client, those
 * stay visible but off, with the reason; the sign-ins that show a code work
 * from anywhere.
 */
import { useMemo } from "react";
import type { OpenCodeProviderAuthMethod } from "../../../../../shared/types/config";
import { openCodeSignInReturnsToLocalhost } from "../../../../../shared/opencodeOAuth";
import { isWebClientMode } from "../../../../lib/webClientMode";
import { useSettingsMachineScope } from "../../SettingsMachineScope";
import { signInMachineWords } from "../signInSheetParts";

export type OpenCodeHostSignIn = {
  /** The computer whose browser they need, inside a sentence. Null when this screen is on it. */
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
  const web = isWebClientMode();
  return useMemo(() => {
    if (isThisMachine && !web) {
      return { browserOn: null, isBlocked: () => false, allBlocked: false, reason: null };
    }
    const where = isThisMachine ? "the computer OpenCode runs on" : signInMachineWords(false, machineName);
    const isBlocked = (method: OpenCodeProviderAuthMethod) => openCodeSignInReturnsToLocalhost(providerId, method);
    const blocked = methods.filter(isBlocked);
    const working = methods.find((method) => method.type === "oauth" && !isBlocked(method));
    const instead = working
      ? `Use “${working.label}” instead.`
      : methods.some((method) => method.type === "api")
        ? "Use an API key instead, or sign in there."
        : "Sign in there instead.";
    const subject = working
      ? `${blocked.map((method) => `“${method.label}”`).join(" and ")} ${blocked.length === 1 ? "needs" : "need"}`
      : "This sign-in needs";
    return {
      browserOn: where,
      isBlocked,
      allBlocked: blocked.length > 0 && !working,
      reason: blocked.length > 0 ? `${subject} a browser on ${where}. ${instead}` : null,
    };
  }, [isThisMachine, machineName, methods, providerId, web]);
}
