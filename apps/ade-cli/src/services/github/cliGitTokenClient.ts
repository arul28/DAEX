import path from "node:path";
import { machineGitTokenClient, type DaexGitTokenClientDeps } from "../../../../desktop/src/main/services/codeHosts/daexGitTokenClient";
import { getSignedInAccountAccessToken, type AccountAuthService } from "../account/accountAuthService";
import { getSharedAccountDirectoryBaseUrl } from "../account/sharedAccountAuthService";
import { resolveAccountProjectIdByDaexSlug } from "../projects/accountProjectSync";
import { resolveMachineAdeLayout } from "../projects/machineLayout";
import { createSyncCloudRelayStore } from "../sync/syncCloudRelayStore";

export function cliGitTokenClient(auth: AccountAuthService, logger: DaexGitTokenClientDeps["logger"],
  adeDir = resolveMachineAdeLayout().adeDir, getMachineKey?: () => string, registrationWaitMs?: number) {
  return machineGitTokenClient(auth, {
    ...(registrationWaitMs === undefined ? {} : { registrationWaitMs }),
    getMachineKey: getMachineKey ?? (() => process.env.ADE_MACHINE_KEY?.trim() || createSyncCloudRelayStore({
      filePath: path.join(resolveMachineAdeLayout().secretsDir, "sync-cloud-relay.json"),
    }).getMachineIdentity().machineKey),
    resolveProjectIdBySlug: (slug) => resolveAccountProjectIdByDaexSlug(adeDir, auth.getStatus().userId, slug),
    getAccountAccessToken: (options) => getSignedInAccountAccessToken(auth, options),
    getAccountDirectoryBaseUrl: () => getSharedAccountDirectoryBaseUrl() || null,
    logger,
  });
}
