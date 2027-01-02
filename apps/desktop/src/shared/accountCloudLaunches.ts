/**
 * The account server's sign-ins and models for DAEX Cloud chats, for every
 * client. Account-level: no pin. These calls go to the account server, never
 * to the tab's machine.
 */

import type {
  CloudAccountSignIns,
  CloudAccountSignInsWithCarried,
  CloudLaunchState,
  CloudModelCatalog,
  CloudRemoteSignInStart,
  CloudRemoteSignInStatus,
} from "../../../account-directory/src/cloud/contract";

export type {
  CloudAccountSignIn,
  CloudAccountSignIns,
  CloudCatalogProvider,
  CloudLaunchRecord,
  CloudModelCatalog,
  CloudRemoteSignInStatus,
} from "../../../account-directory/src/cloud/contract";
export {
  CLOUD_FIRST_LAUNCH_SNAPSHOT_NOTICE,
  CLOUD_WARM_SNAPSHOT_LABEL,
  cloudRemoteSignInOf,
  cloudRemoteSignInRefusal,
  isWarmSnapshotLaunch,
  shouldShowFirstLaunchSnapshotNotice,
} from "../../../account-directory/src/cloud/contract";
import { BRAND } from "./brand";
import { CloudApiError, type CloudApiClient } from "./cloudApiClient";

export type AccountCloudLaunchesBridge = {
  signIns: () => Promise<CloudAccountSignInsWithCarried>;
  /** `name`: what the person calls an added Claude account (`cloudClaude.ts`). */
  saveSignIn: (signInId: string, key: string, name?: string) => Promise<CloudAccountSignIns>;
  removeSignIn: (signInId: string) => Promise<CloudAccountSignIns>;
  models: () => Promise<CloudModelCatalog>;
  /**
   * Starts a provider's own sign-in on one of the account's cloud computers
   * (it wakes for it). A code from the provider's page goes back through
   * `window.ade.cloud.sendLaunchSignInCode`.
   */
  startSignIn: (instanceId: string, provider: string) => Promise<CloudRemoteSignInStart>;
  /** Reads that sign-in; never wakes the computer. */
  signInStatus: (instanceId: string, jobId: string) => Promise<CloudRemoteSignInStatus>;
};

/**
 * The answer to "Start with a free model instead": started, the Free Models
 * yes is needed first (the app asks, then calls again), or why not.
 */
export type CloudLaunchFreeModelResult =
  | { ok: true }
  | { ok: false; code: "free_models_consent" | "free_models_unavailable" | "launch_not_waiting" | "failed"; message: string };

/** `POST .../free-model` as a result, so the card can ask for the Free Models yes and call again. `modelId`: the free model the button named. */
export async function launchFreeModelVia(api: Pick<CloudApiClient, "launchFreeModel">, launchId: string, modelId?: string): Promise<CloudLaunchFreeModelResult> {
  try {
    await api.launchFreeModel(launchId, modelId);
    return { ok: true };
  } catch (error) {
    const code = error instanceof CloudApiError ? error.code : null;
    const known = code === "free_models_consent" || code === "free_models_unavailable" || code === "launch_not_waiting" ? code : "failed";
    return { ok: false, code: known, message: error instanceof Error ? error.message : "That didn't work. Try again." };
  }
}

export type CloudLaunchSwitchModelArgs = {
  launchId: string;
  provider: string;
  modelId: string;
  credentialId?: "default";
  preferApiKey?: boolean;
  /** Only the key present when the person confirmed the switch. */
  expectedCloudKeyVersion?: string;
};

export type CloudLaunchSwitchModelResult =
  | { ok: true }
  | { ok: false; code: "free_models_consent" | "free_models_unavailable" | "launch_not_waiting" | "unsupported" | "failed"; message: string };

/** `POST .../model` as a result, so the sign-in wait card can switch to ANY model/provider in place. */
export async function launchSwitchModelVia(
  api: Pick<CloudApiClient, "launchSwitchModel">,
  args: CloudLaunchSwitchModelArgs,
): Promise<CloudLaunchSwitchModelResult> {
  try {
    await api.launchSwitchModel(args.launchId, { provider: args.provider, modelId: args.modelId,
      ...(args.expectedCloudKeyVersion !== undefined ? { expectedCloudKeyVersion: args.expectedCloudKeyVersion } : {}),
      ...(args.credentialId === "default" || args.preferApiKey ? { credentialId: "default" as const } : {}) });
    return { ok: true };
  } catch (error) {
    if (error instanceof CloudApiError && error.status === 404) {
      return { ok: false, code: "unsupported", message: `Update ${BRAND.CLOUD_NAME} to switch models mid-launch.` };
    }
    const code = error instanceof CloudApiError ? error.code : null;
    const known = code === "free_models_consent" || code === "free_models_unavailable" || code === "launch_not_waiting" ? code : "failed";
    return { ok: false, code: known, message: error instanceof Error ? error.message : "That didn't work. Try again." };
  }
}

/** Launch states that are still on their way to a chat. */
export const CLOUD_LAUNCH_IN_PROGRESS: ReadonlySet<CloudLaunchState> = new Set<CloudLaunchState>([
  "draft",
  "making",
  "joining",
  "needs_approval",
  "joined",
  "waiting_for_sign_in",
]);

/** A new launch id: the server takes only a UUID. */
export function newCloudLaunchId(): string {
  return globalThis.crypto.randomUUID();
}
