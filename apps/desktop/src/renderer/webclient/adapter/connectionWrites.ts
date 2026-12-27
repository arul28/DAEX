import { isAccountAnsweredPin } from "../../../shared/adeCloud/binding";
import { markExpected } from "../../../shared/expectedError";
import type { OpenProjectBinding } from "../../../shared/types";
import { remotePinMachineName, takenFromBrowser } from "./hostCapabilities";
import { formatUnsupportedRemoteCommandMessage } from "./infra/commandCaller";
import type { AdapterInfra } from "./types";

/**
 * Throws, before anything is sent, when the computer of `pin` can't take this
 * change from a browser: of a project's Linear or Jira connection, or of a Jira
 * issue. `change` starts the sentence: "Disconnecting Linear".
 */
export function assertComputerTakesChange(
  commands: AdapterInfra["commands"],
  action: string,
  pin: OpenProjectBinding | null | undefined,
  change: string,
): void {
  // No computer with the project is online: the account answers for it, and it only reads.
  if (pin && isAccountAnsweredPin(pin)) throw markExpected(new Error(`${change} needs a computer with this project online.`), "user");
  // It has not said yet what it takes.
  if (!commands.knowsActions()) throw markExpected(new Error("That computer is not connected. Try again in a moment."), "network");
  if (!takenFromBrowser(commands.getDescriptor(action))) {
    throw markExpected(new Error(formatUnsupportedRemoteCommandMessage(remotePinMachineName(pin))), "user");
  }
}
