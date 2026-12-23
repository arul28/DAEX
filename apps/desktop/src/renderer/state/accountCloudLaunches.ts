import { isAdeAvailable } from "../lib/adeAvailability";

/**
 * Whether this client starts cloud chats from the account server itself, with
 * no computer of the person's own (the web app). The launches are the shared
 * chat launches (`chatLaunchStore`; the web's host of them is
 * `webclient/adapter/cloudChatLaunches.ts`).
 */
export function accountCloudLaunchesAvailable(): boolean {
  const bridge = typeof window !== "undefined" ? window.ade?.cloudLaunches : undefined;
  return bridge != null && isAdeAvailable(bridge.signIns);
}
