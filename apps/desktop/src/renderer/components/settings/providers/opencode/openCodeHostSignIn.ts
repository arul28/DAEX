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
import { openCodeSignInReturnsToLocalhost } from "../../../../../shared/opencodeOAuth";
import { signInFinishesHere } from "../../../../../shared/signInReach";
import { isWebClientMode } from "../../../../lib/webClientMode";
import { useSettingsMachineScope } from "../../SettingsMachineScope";

export type OpenCodeHostSignIn = {
  /** This screen can finish a sign-in that comes back to a localhost address. */
  localhostWorks: boolean;
  /** This method can't finish from this screen. */
  isBlocked: (method: OpenCodeProviderAuthMethod) => boolean;
};

export function useOpenCodeHostSignIn(providerId: string): OpenCodeHostSignIn {
  const { isThisMachine } = useSettingsMachineScope();
  const localhostWorks = signInFinishesHere("localhost", { isWeb: isWebClientMode(), remote: !isThisMachine });
  return useMemo(() => ({
    localhostWorks,
    isBlocked: (method) => !localhostWorks && openCodeSignInReturnsToLocalhost(providerId, method),
  }), [localhostWorks, providerId]);
}
