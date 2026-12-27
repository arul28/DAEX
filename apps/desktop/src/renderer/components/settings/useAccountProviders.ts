import { useRef } from "react";
import { isWebClientMode } from "../../lib/webClientMode";
import { accountCloudLaunchesAvailable } from "../../state/accountCloudLaunches";
import { useActiveProjectRoot, useAppStore } from "../../state/appStore";
import { useOwnWebComputers } from "../../state/ownComputers";
import { useHasActiveSignIn } from "./providers/signInTransport";

/**
 * ADE Web with no computer of the person's own connected (none, or all
 * offline): the providers' ADE Cloud sign-ins live in Settings, read from the
 * account. An offline computer can't answer for them.
 */
export function useAccountProvidersInSettings(): boolean {
  const ownOn = useOwnWebComputers().some((machine) => machine.status === "live");
  const computed = !ownOn && isWebClientMode() && accountCloudLaunchesAvailable();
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
