import {
  createHeadlessLinearCredentialService,
} from "./services/linear/headlessLinearCredentialService";
import { createLinearClient as createLinearClientImpl } from "../../desktop/src/main/services/cto/linearClient";
import { createLinearIssueTracker as createLinearIssueTrackerImpl } from "../../desktop/src/main/services/cto/linearIssueTracker";
import { createFileService as createFileServiceImpl } from "../../desktop/src/main/services/files/fileService";
import { createPrService as createPrServiceImpl } from "../../desktop/src/main/services/prs/prService";
import { uploadHostedPrProofFile } from "../../desktop/src/main/services/prs/prBodyProofStaging";
import { createAutomationSecretService as createAutomationSecretServiceImpl } from "../../desktop/src/main/services/automations/automationSecretService";
import {
  createHeadlessAgentChatService,
  createHeadlessGitHubService,
  type HeadlessLinearDeps,
  type HeadlessLinearServices,
} from "./headlessLinearServices";
import { localAccountProjectId } from "../../desktop/src/main/services/projects/accountProjectMetadata";
import { getDefaultDaexGitTokenClient } from "../../desktop/src/main/services/codeHosts/daexGitTokenClient";
import { resolveAccountProjectIdByDaexSlug } from "./services/projects/accountProjectSync";
import { ProjectRegistry } from "./services/projects/projectRegistry";
import { resolveMachineAdeDir } from "./services/projects/machineLayout";

export function createHeadlessLinearServices(
  args: HeadlessLinearDeps,
): HeadlessLinearServices {
  const automationSecretService = createAutomationSecretServiceImpl({
    settingsDir: args.settingsDir,
    logger: args.logger,
  });
  const linearCredentialService =
    createHeadlessLinearCredentialService({
      adeDir: args.adeDir,
      logger: args.logger,
      getAccountVault: args.getAccountVault,
      getAccountUserId: args.getAccountUserId,
      getAbsentAccountUserId: args.getAbsentAccountUserId,
      getDeviceId: args.getDeviceId,
    });
  const githubService = createHeadlessGitHubService(
    args.projectRoot,
    args.logger,
    {
      onStatusChanged: args.onGitHubStatusChanged,
      githubRelaySecretReader: (ref) => automationSecretService.getSecret(ref),
      getAccountAccessToken: args.getAccountAccessToken,
      getAccountVault: args.getAccountVault,
      getAccountUserId: args.getAccountUserId,
      getAccountDirectoryBaseUrl: args.getAccountDirectoryBaseUrl,
      getMachineKey: args.getMachineKey,
      resolveAccountProjectId: (daexSlug) => {
        const uid = args.getAccountUserId?.();
        if (!uid) return null;
        if (!daexSlug) {
          const record = new ProjectRegistry().findByRootPath(args.projectRoot);
          if (record?.accountProjectUserId === uid && record.accountProjectId) return record.accountProjectId;
          return localAccountProjectId(resolveMachineAdeDir(), uid, args.getMachineKey?.(), args.projectRoot);
        }
        return getDefaultDaexGitTokenClient()?.resolveProjectIdBySlug(daexSlug)
          ?? resolveAccountProjectIdByDaexSlug(resolveMachineAdeDir(), uid, daexSlug);
      },
      getAccountSetting: args.getAccountSetting,
      productAnalyticsService: args.productAnalyticsService,
    },
  );
  const linearClient = createLinearClientImpl({
    credentials: linearCredentialService,
    logger: args.logger,
  });
  const issueTracker = createLinearIssueTrackerImpl({ client: linearClient, displayStore: args.db, logger: args.logger });
  const fileService = createFileServiceImpl({
    laneService: args.laneService,
    projectRoot: args.projectRoot,
    onLaneWorktreeMutation: () => {},
  });
  const prService = createPrServiceImpl({
    db: args.db,
    logger: args.logger,
    projectId: args.projectId,
    projectRoot: args.projectRoot,
    laneService: args.laneService,
    operationService: args.operationService,
    githubService,
    projectConfigService: args.projectConfigService,
    conflictService: args.conflictService,
    openExternal: args.openExternal ?? (async () => {}),
    // Posts the "PR opened" card (and, through the published hook, proof) onto
    // the lane's Linear issues. Without it the brain skipped Linear entirely.
    getLinearIssueTracker: () => issueTracker,
    refreshDefaultBranchAfterMerge: args.refreshDefaultBranchAfterMerge,
    onHotRefreshChanged: () => args.onPrHotRefreshChanged?.(),
    uploadHostedProofFile: args.getAccountAccessToken && args.getAccountDirectoryBaseUrl
      ? async (filePath, contentType) => {
          const baseUrl = args.getAccountDirectoryBaseUrl?.()?.trim() || "";
          if (!baseUrl) throw new Error("DAEX Cloud proof upload requires an account directory URL.");
          return await uploadHostedPrProofFile(filePath, contentType, {
            baseUrl,
            getAccessToken: () => args.getAccountAccessToken!(),
          });
        }
      : null,
  });
  const agentChatService = createHeadlessAgentChatService(
    args.projectRoot,
    githubService,
    issueTracker,
  );

  return {
    linearCredentialService,
    githubService,
    linearClient,
    linearIssueTracker: issueTracker,
    fileService,
    prService,
    agentChatService,
    dispose: () => {
      const swallow = (fn: () => void) => {
        try {
          fn();
        } catch {
          /* ignore */
        }
      };
      swallow(() => fileService.dispose());
    },
  };
}
