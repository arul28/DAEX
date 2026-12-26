import path from "node:path";
import { machineGitTokenClient, type DaexGitTokenClientDeps } from "../../../../desktop/src/main/services/codeHosts/daexGitTokenClient";
import { isTransientAccountTokenError, requireSignedInAccountAccessToken, type AccountAuthService } from "../account/accountAuthService";
import { getSharedAccountDirectoryBaseUrl } from "../account/sharedAccountAuthService";
import { resolveAccountProjectIdByDaexSlug } from "../projects/accountProjectSync";
import { resolveMachineAdeLayout } from "../projects/machineLayout";
import { createSyncCloudRelayStore } from "../sync/syncCloudRelayStore";

export function cliGitTokenClient(auth: AccountAuthService, logger: DaexGitTokenClientDeps["logger"],
  adeDir = resolveMachineAdeLayout().adeDir, getMachineKey?: () => string) {
  return machineGitTokenClient(auth, {
    getMachineKey: getMachineKey ?? (() => process.env.ADE_MACHINE_KEY?.trim() || createSyncCloudRelayStore({
      filePath: path.join(resolveMachineAdeLayout().secretsDir, "sync-cloud-relay.json"),
    }).getMachineIdentity().machineKey),
    resolveProjectIdBySlug: (slug) => resolveAccountProjectIdByDaexSlug(adeDir, auth.getStatus().userId, slug),
    getAccountAccessToken: (options) => requireSignedInAccountAccessToken(auth, options),
    isTemporaryAccountError: isTransientAccountTokenError,
    getAccountDirectoryBaseUrl: () => getSharedAccountDirectoryBaseUrl() || null,
    logger,
  });
}
