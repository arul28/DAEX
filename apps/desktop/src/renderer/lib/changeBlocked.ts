import { isAccountAnsweredPin } from "../../shared/adeCloud/binding";
import type { OpenProjectBinding } from "../../shared/types";
import { checkWebHostActionSupport } from "../webclient/adapter/hostCapabilities";
import { formatUnsupportedRemoteCommandMessage } from "../webclient/adapter/infra/commandCaller";
import { isWebClientMode } from "./webClientMode";

/** Why a control is off while none of the project's computers is online. The page's notice names them. */
export const NEEDS_ONLINE_COMPUTER = "Needs a computer with this project online.";

/**
 * Why an issue can't be created or changed through `pin` now, or null. With no
 * computer online there is no pin, or the account answers, and it only reads
 * issues. DAEX Web can also meet a computer that is too old to take `action`
 * from a browser.
 */
export function issueChangeBlocked(action: string, pin: OpenProjectBinding | null | undefined): string | null {
  if (!pin || isAccountAnsweredPin(pin)) return NEEDS_ONLINE_COMPUTER;
  const { supported, machineName } = checkWebHostActionSupport(action, pin);
  return supported === false ? formatUnsupportedRemoteCommandMessage(machineName) : null;
}

/**
 * The same for the project's Linear or Jira connection. The desktop app changes
 * a connection in the account when no computer is online; DAEX Web can't.
 */
export function connectionChangeBlocked(action: string, pin: OpenProjectBinding | null | undefined): string | null {
  return isWebClientMode() ? issueChangeBlocked(action, pin) : null;
}
