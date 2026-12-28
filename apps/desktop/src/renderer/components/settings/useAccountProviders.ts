import { useRef } from "react";
import { isWebClientMode } from "../../lib/webClientMode";
import { accountCloudLaunchesAvailable } from "../../state/accountCloudLaunches";
import { useActiveProjectRoot, useAppStore } from "../../state/appStore";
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
  // panel branch so a brief `machine.status` reconnect flicker does not swap
  // between WebAiAccountsPage and AccountCloudProvidersPanel and unmount it.
  if (!hasActiveSignIn) {
    lockedValueRef.current = computed;
  }
  return hasActiveSignIn ? lockedValueRef.current : computed;
}

/** Whether Settings › Providers has something to show now: an open project, or on the web the account's own list. */
export function useProvidersReachable(): boolean {
  const accountProviders = useAccountProvidersInSettings();
  const bound = useAppStore((state) => state.projectBinding != null);
  const projectOpen = useActiveProjectRoot() !== null;
  return accountProviders || (isWebClientMode() ? bound : projectOpen);
}
