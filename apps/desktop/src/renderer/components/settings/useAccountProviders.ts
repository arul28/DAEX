import { useRef } from "react";
import { isWebClientMode } from "../../lib/webClientMode";
import { accountCloudLaunchesAvailable } from "../../state/accountCloudLaunches";
import { useAppStore } from "../../state/appStore";
import { useOwnWebComputers } from "../../state/ownComputers";
import { useHasActiveSignIn } from "./providers/signInTransport";

/** ADE Web: one of the person's own computers is connected (an offline one can't answer for anything). */
export function useOwnComputerOnline(): boolean {
  return useOwnWebComputers().some((machine) => machine.status === "live");
}

/**
 * Settings › Providers in ADE Web reads the providers' ADE Cloud sign-ins from
 * the account: no computer of the person's own is connected, or no project is
 * open, so there is no computer the page could be about.
 */
export function useAccountProvidersInSettings(): boolean {
  const ownOn = useOwnComputerOnline();
  const bound = useAppStore((state) => state.projectBinding != null);
  const computed = !(ownOn && bound) && isWebClientMode() && accountCloudLaunchesAvailable();
  const hasActiveSignIn = useHasActiveSignIn();
  const lockedValueRef = useRef(computed);
  // While a sign-in sheet is actively running in Hosted Web, hold the current
  // answer so a brief `machine.status` reconnect flicker does not take away the
  // Codex accounts or DAEX Cloud providers it runs in.
  if (!hasActiveSignIn) {
    lockedValueRef.current = computed;
  }
  return hasActiveSignIn ? lockedValueRef.current : computed;
}
