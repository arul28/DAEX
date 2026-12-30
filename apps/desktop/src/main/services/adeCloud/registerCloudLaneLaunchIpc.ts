import { currentRepositoryAddressHere, sameRepositoryHere } from "../../../../../ade-cli/src/services/projects/accountProjectAliases";
import { markCloudLanePhase } from "../../sentry/ipcCallScope";
import fs from "node:fs/promises";
import path from "node:path";
import { app, ipcMain } from "electron";
import { parseResumeCloudCliSignInArgs } from "../chat/chatLaunchArgs";
import { parseCloudLaneLaunchAttachmentSources, PROJECT_ADDRESS_UNREADABLE, type CloudLaneLaunchCallRequest, type CloudLaneLaunchCallResult } from "../../../shared/cloudLaneLaunch";
import { normalizeGitRemoteIdentity } from "../../../shared/crossMachineHandoff";
import { IPC } from "../../../shared/ipc";
import type {
  AgentChatFileRef,
  ChatLaunchArgs,
  ChatLaunchCompleteClientArgs,
  ChatLaunchEvent,
  ChatLaunchIdArgs,
  ChatLaunchCancelArgs,
  ChatLaunchQueueMessageArgs,
  ChatLaunchSnapshot,
  OpenProjectBinding,
} from "../../../shared/types";
import { CLI_SIGN_IN_NOT_SUBMITTED } from "../../../shared/cloudCliSignInRecovery";
import { codedError, encodeCodedErrorMessage, isCodedError } from "../../../shared/codedError";
import { AdeExpectedError, carryExpected } from "../../../shared/expectedError";
import type { RuntimeBridgeRegistration } from "../ipc/runtimeBridge";
import { resolveProjectRepoOrigin, type ProjectRepoOrigin } from "../projects/projectRepoOrigin";
import { isTrustedAdeRendererSenderOrWarn } from "../ipc/trustedRendererSender";
import type { Logger } from "../logging/logger";
import { getErrorMessage, isRecord } from "../shared/utils";
import { sendToAllWindows } from "./broadcast";
import type { CloudMachineCreatorDeps } from "./cloudMachineCreator";
import { createCloudLaneLaunchService, type CloudLaneLaunchService } from "./cloudLaneLaunchService";
import { cloudLaunchFilesDir } from "./cloudLaneLaunchRecords";
import { copyLaunchFilesFromSource } from "./cloudLaunchFileCopies";
import { requireLaunchId, type CloudLaneLaunchDeps } from "./cloudLaneLaunchSteps";
import { createCtoCloudHomeService } from "./ctoCloudHomeService";
import { createFoundCloudLaunches } from "./foundCloudLaunches";
import { onCloudAccountChanged } from "./registerCloudIpc";
import type { MachineConnector } from "../machines/machineConnector";
import type { CtoCloudHomeCallRequest } from "../../../shared/ctoCloudHome";
import { cloudLaneLaunchOutcomes, type CloudLaneAnalyticsCapture } from "./cloudLaneAnalytics";
import type { CloudGitPreflight } from "../../../shared/cloudGitCredential";
import { BRAND } from "../../../shared/brand";

/**
 * The launch under its repository's current address. A window matches launches
 * to its project on this text, and a renamed repository's folders can still
 * name the old address.
 */
function atCurrentAddress(launch: ChatLaunchSnapshot): ChatLaunchSnapshot {
  const origin = launch.cloud?.projectOrigin ?? null;
  const current = currentRepositoryAddressHere(origin);
  return launch.cloud && current && current !== origin ? { ...launch, cloud: { ...launch.cloud, projectOrigin: current } } : launch;
}

/** The launch id of an id-based call, or null when the args carry none. */
function launchIdOf(args: unknown): string | null {
  return isRecord(args) && typeof args.launchId === "string" ? args.launchId : null;
}

/**
 * Hosts ADE Cloud lane launches in this app's main process and answers
 * `IPC.cloudLaneLaunchCall`. The routing rules live at the top of
 * `cloudLaneLaunchService.ts`.
 */
export function registerCloudLaneLaunchIpc(args: {
  machineCreatorDeps: CloudMachineCreatorDeps;
  removeAccountMachine: (machineKey: string) => Promise<unknown>;
  /** Forgets this app's saved connections to a computer a cancel deleted. */
  forgetMachineConnections: (machine: { machineKey: string | null; instanceId: string }) => void;
  pairMachine: (machineKey: string) => Promise<{ targetId: string }>;
  /** Reaches a machine of the account, for the launches other devices sent. */
  connectMachine: MachineConnector["connect"];
  remote: RuntimeBridgeRegistration["remoteForMain"];
  /** How each launch ends, one coarse outcome (cloudLaneAnalytics.ts). */
  analytics?: CloudLaneAnalyticsCapture;
  /**
   * C4 (`registerCloudIpc`'s `gitPreflight`): a start for a private
   * repository with no GitHub sign-in in the account is refused before any
   * computer is made. Unset: no check.
   */
  gitPreflight?: (originUrl: string) => Promise<CloudGitPreflight>;
  /** This app's update track: a launch's computer follows the same one. */
  updateChannel?: () => "stable" | "beta" | null;
  logger: Logger;
}): CloudLaneLaunchService {
  const { remote, logger } = args;
  const { pendingCreates: _pendingCreates, ...creator } = args.machineCreatorDeps;
  const countOutcome = cloudLaneLaunchOutcomes(args.analytics, "desktop");
  const recordsDir = path.join(app.getPath("userData"), "cloud-lane-launches");
  const show = (event: ChatLaunchEvent): void => {
    sendToAllWindows(IPC.cloudLaneLaunchEvent, event.type === "launch-updated" ? { ...event, launch: atCurrentAddress(event.launch) } : event);
  };
  const transport: Pick<CloudLaneLaunchDeps, "creator" | "logger" | "forgetMachineConnections" | "pairMachine" | "connect" | "listProjects" | "resolveBinding" | "callChatAction" | "subscribeChatLaunchEvents">
    & Required<Pick<CloudLaneLaunchDeps, "uploadAttachment">> = {
    creator,
    logger,
    forgetMachineConnections: args.forgetMachineConnections,
    uploadAttachment: (binding, input) => remote.uploadAttachment(binding, input),
    pairMachine: args.pairMachine,
    connect: async (targetId, options) => {
      await remote.connect(targetId, options);
      return true;
    },
    listProjects: (targetId) => remote.projects(targetId),
    resolveBinding: (targetId, projectId, rootPath) => remote.resolveBinding(targetId, projectId, rootPath),
    callChatAction: (binding, action, request) => remote.callAction(binding, { domain: "chat", action, ...request }),
    subscribeChatLaunchEvents: (binding, onEvent, onEnded) => remote.subscribeEvents(
      binding,
      "runtime",
      (event) => {
        const payload = event.payload;
        if (payload?.type === "chat_launch_event" && isRecord(payload.event)) onEvent(payload.event as ChatLaunchEvent);
      },
      onEnded,
    ),
  };
  const service = createCloudLaneLaunchService({
    connectMachine: args.connectMachine,
    ...transport,
    recordsDir,
    emit: (event: ChatLaunchEvent) => {
      if (event.type === "launch-updated" && !service.owns(event.launch.launchId)) return;
      show(event);
      countOutcome(event);
    },
    ...(args.updateChannel ? { updateChannel: args.updateChannel } : {}),
    removeAccountMachine: args.removeAccountMachine,
    ...(args.gitPreflight ? { gitPreflight: args.gitPreflight } : {}),
  });

  // One origin read for `start` and `list`. The project is the repository:
  // the origin the launch carries (what the composer checked before Send),
  // else the tab's stamped origin, this computer's copy (the file, then git
  // itself), or the machine that holds the copy (`resolveProjectRepoOrigin`).
  const readOrigin = async (request: Partial<CloudLaneLaunchCallRequest>): Promise<ProjectRepoOrigin> => {
    markCloudLanePhase("resolve_origin");
    const source = isRecord(request.source) ? request.source : null;
    const carried = isRecord(request.args) && isRecord(request.args.cloud) && typeof request.args.cloud.originUrl === "string"
      ? request.args.cloud.originUrl.trim() || null
      : null;
    const remoteSource = isRecord(source?.remote)
      && typeof source.remote.targetId === "string"
      && typeof source.remote.projectId === "string"
      ? { targetId: source.remote.targetId, projectId: source.remote.projectId }
      : null;
    return await resolveProjectRepoOrigin({
      gitOriginUrl: carried ?? (typeof source?.gitOriginUrl === "string" ? source.gitOriginUrl : null),
      localRootPath: typeof source?.localRootPath === "string" ? source.localRootPath : null,
      remote: remoteSource,
    }, { remoteProjects: (targetId) => remote.projects(targetId), logger });
  };

  /**
   * The composer may hold a draft's files on this device (`ade-held:` bytes),
   * stage them from a local path here, or have them on another paired machine.
   * Materialize every non-local file into this launch's folder before main
   * starts the launch (`cloudLaunchFileCopies.ts`).
   */
  const copyFilesFromSource = async (
    request: Partial<CloudLaneLaunchCallRequest>,
    launchId: string,
    attachments: AgentChatFileRef[] | undefined,
  ): Promise<Record<string, string>> => {
    markCloudLanePhase("copy_files");
    const source = isRecord(request.source) && isRecord(request.source.remote) ? request.source.remote : null;
    const targetId = typeof source?.targetId === "string" ? source.targetId : null;
    const projectId = typeof source?.projectId === "string" ? source.projectId : null;
    const rootPath = typeof source?.rootPath === "string" ? source.rootPath : null;
    const attachmentSources = parseCloudLaneLaunchAttachmentSources(request.attachmentSources);
    const bindings = new Map<string, Promise<OpenProjectBinding & { kind: "remote" }>>();
    const readFromRemote = async (
      remoteTarget: { targetId: string; projectId: string; rootPath: string },
      filePath: string,
    ): Promise<string> => {
      const cacheKey = `${remoteTarget.targetId}\u0000${remoteTarget.projectId}\u0000${remoteTarget.rootPath}`;
      let binding = bindings.get(cacheKey);
      if (!binding) {
        binding = (async () => {
          await remote.connect(remoteTarget.targetId);
          return await remote.resolveBinding(remoteTarget.targetId, remoteTarget.projectId, remoteTarget.rootPath);
        })();
        bindings.set(cacheKey, binding);
      }
      const answer = await remote.callAction(await binding, { domain: "chat", action: "getImageDataUrl", args: { path: filePath } });
      const dataUrl = isRecord(answer) ? answer.dataUrl : null;
      if (typeof dataUrl !== "string") throw new Error("the machine sent no image");
      return dataUrl;
    };
    return await copyLaunchFilesFromSource({
      attachments,
      dir: cloudLaunchFilesDir(recordsDir, launchId),
      attachmentSources,
      readSourceImage: targetId && projectId && rootPath
        ? (filePath) => readFromRemote({ targetId, projectId, rootPath }, filePath)
        : null,
      readRemoteImage: readFromRemote,
    });
  };

  /** Starts not yet held by the service (their files still copying), by launch id. */
  const starting = new Map<string, Promise<CloudLaneLaunchCallResult>>();
  // The account's other launches. Not counted: the app that sent one counts how it ends.
  const found = createFoundCloudLaunches({
    ...transport,
    connectMachine: args.connectMachine,
    sameRepository: sameRepositoryHere,
    emit: show,
    isOwn: (launchId) => service.owns(launchId) || starting.has(launchId),
    dropFiles: (launchId) => {
      void fs.rm(cloudLaunchFilesDir(recordsDir, launchId), { recursive: true, force: true }).catch((error: unknown) => {
        logger.warn("cloud_found_launch.files_left", { launchId, error: error instanceof Error ? error.message : String(error) });
      });
    },
  });
  const lookAgain = () => {
    service.lookAgain();
    found.lookAgain();
  };
  const stopAccountWatch = onCloudAccountChanged(lookAgain);
  app.on("browser-window-focus", lookAgain);
  const startLaunch = async (
    request: Partial<CloudLaneLaunchCallRequest>,
    launchArgs: ChatLaunchArgs,
    launchId: string,
  ): Promise<CloudLaneLaunchCallResult> => {
    // A start this app already holds (a second Send) needs no copies.
    const copying = !service.owns(launchId);
    try {
      const localCopies = copying
        ? await copyFilesFromSource(request, launchId, [
          ...(launchArgs.attachments ?? []),
          ...(launchArgs.chat?.message?.attachments ?? []),
        ])
        : {};
      const origin = await readOrigin(request);
      // A launch this app holds already is answered with what it is.
      if (copying && origin.unknown) throw new AdeExpectedError(PROJECT_ADDRESS_UNREADABLE, "environment");
      const originUrl = origin.url;
      return {
        owned: true,
        result: await service.start({ args: launchArgs, originUrl, localCopies }),
        projectIdentity: currentRepositoryAddressHere(normalizeGitRemoteIdentity(originUrl)),
      };
    } catch (error) {
      // Refused before a record took the copies: nothing else removes them.
      if (copying && !service.owns(launchId)) {
        await fs.rm(cloudLaunchFilesDir(recordsDir, launchId), { recursive: true, force: true }).catch((rmError: unknown) => {
          logger.warn("cloud_lane_launch.files_rollback_failed", { launchId, error: rmError instanceof Error ? rmError.message : String(rmError) });
        });
      }
      throw error;
    }
  };

  ipcMain.handle(IPC.cloudLaneLaunchCall, async (event, raw: unknown): Promise<CloudLaneLaunchCallResult> => {
    if (!isTrustedAdeRendererSenderOrWarn(event, logger, IPC.cloudLaneLaunchCall)) {
      throw new Error(`${BRAND.NAME} can't do that from here.`);
    }
    const request = (isRecord(raw) ? raw : {}) as Partial<CloudLaneLaunchCallRequest>;
    switch (request.method) {
      case "start": {
        // This app's window: the person makes the lane. The cloud computer's
        // brain records it from the launch it is handed (`createdBy`).
        const launchArgs: ChatLaunchArgs = { ...(request.args as ChatLaunchArgs), createdBy: { kind: "person" } };
        const launchId = requireLaunchId(launchArgs?.launchId);
        // A second Send while the first still copies: one start, one set of copies.
        const already = starting.get(launchId);
        if (already) {
          markCloudLanePhase("pending_start");
          return await already;
        }
        const run = startLaunch(request, launchArgs, launchId);
        starting.set(launchId, run);
        try {
          return await run;
        } finally {
          if (starting.get(launchId) === run) starting.delete(launchId);
        }
      }
      case "list": {
        const projectIdentity = currentRepositoryAddressHere(normalizeGitRemoteIdentity((await readOrigin(request)).url));
        // No project, or one with no origin: it has no cloud launches.
        return {
          owned: true,
          result: projectIdentity ? [...service.list({ originUrl: projectIdentity }), ...found.list(projectIdentity)].map(atCurrentAddress) : [],
          projectIdentity,
        };
      }
      case "get":
      case "cancel":
      case "resumeCloudCliSignIn":
      case "retry":
      case "startNow":
      case "queueMessage":
      case "completeClient": {
        const launchId = launchIdOf(request.args);
        // A start still copying its files: a Cancel pressed meanwhile waits for it, then cancels the launch it made.
        const pending = launchId && !service.owns(launchId) ? starting.get(launchId.trim().toLowerCase()) : undefined;
        if (pending) {
          markCloudLanePhase("pending_start");
          await pending.catch(() => undefined);
        }
        const host = !launchId ? null : service.owns(launchId) ? service : found.owns(launchId) ? found : null;
        if (!launchId || !host) return { owned: false };
        markCloudLanePhase(host === found ? "found_launch" : "dispatch");
        const idArgs = request.args as ChatLaunchIdArgs;
        switch (request.method) {
          case "get":
            return { owned: true, result: await host.get(idArgs) };
          case "cancel":
            return { owned: true, result: await host.cancel(request.args as ChatLaunchCancelArgs) };
          case "resumeCloudCliSignIn": {
            const pin = request.resumePin;
            if (pin?.kind !== "remote" || !pin.targetId || !pin.projectId) throw new Error("Reconnect the original Cloud project.");
            try {
              return { owned: true, result: await host.resumeCloudCliSignIn(parseResumeCloudCliSignInArgs(request.args), pin) };
            } catch (error) {
              // Electron drops `error.code`, and only this one lets the card offer the CLI again.
              if (!isCodedError(error, CLI_SIGN_IN_NOT_SUBMITTED)) throw error;
              throw carryExpected(error, codedError(
                encodeCodedErrorMessage(CLI_SIGN_IN_NOT_SUBMITTED, getErrorMessage(error)), CLI_SIGN_IN_NOT_SUBMITTED,
              ));
            }
          }
          case "retry":
            return { owned: true, result: await host.retry(idArgs) };
          case "startNow":
            return { owned: true, result: await host.startNow(idArgs) };
          case "queueMessage": {
            const queued = request.args as ChatLaunchQueueMessageArgs;
            const normalizedLaunchId = requireLaunchId(launchId);
            const localCopies = await copyFilesFromSource(request, normalizedLaunchId, queued.attachments);
            try {
              markCloudLanePhase(host === found ? "found_launch" : "dispatch");
              return { owned: true, result: await host.queueMessage(queued, localCopies) };
            } catch (error) {
              await Promise.all(Object.values(localCopies).map((copyPath) =>
                fs.rm(copyPath, { force: true }).catch((rmError: unknown) => {
                  logger.warn("cloud_lane_launch.queued_file_rollback_failed", {
                    launchId: normalizedLaunchId,
                    error: rmError instanceof Error ? rmError.message : String(rmError),
                  });
                }),
              ));
              throw error;
            }
          }
          case "completeClient":
            return { owned: true, result: await host.completeClient(request.args as ChatLaunchCompleteClientArgs) };
        }
        return { owned: false };
      }
      default:
        throw new Error(`Unknown ${BRAND.CLOUD_NAME} launch call.`);
    }
  });

  // The CTO's home on ADE Cloud: a computer made the way Settings' "New cloud
  // machine" makes one (no lane), then the repository cloned there.
  const ctoCloudHome = createCtoCloudHomeService({
    recordsDir: path.join(app.getPath("userData"), "cto-cloud-homes"),
    logger,
    emit: (event) => sendToAllWindows(IPC.ctoCloudHomeEvent, event),
    // With its note of computers being made: one a quit cut off is found and deleted on the next start.
    creator: args.machineCreatorDeps,
    removeAccountMachine: args.removeAccountMachine,
    forgetMachineConnections: args.forgetMachineConnections,
    pairMachine: args.pairMachine,
    connect: async (targetId: string) => {
      await remote.connect(targetId, { wake: true, wakeReason: "user_command" });
      return true;
    },
    listProjects: (targetId) => remote.projects(targetId),
    defaultParentDir: (targetId) => remote.defaultParentDir(targetId),
    cloneProject: (targetId, input) => remote.cloneProject(targetId, input),
    resolveBinding: (targetId, projectId, rootPath) => remote.resolveBinding(targetId, projectId, rootPath),
    ...(args.gitPreflight ? { gitPreflight: args.gitPreflight } : {}),
  });
  ipcMain.handle(IPC.ctoCloudHomeCall, async (event, raw: unknown) => {
    if (!isTrustedAdeRendererSenderOrWarn(event, logger, IPC.ctoCloudHomeCall)) {
      throw new Error(`${BRAND.NAME} can't do that from here.`);
    }
    const request = (isRecord(raw) ? raw : {}) as Partial<CtoCloudHomeCallRequest>;
    const callArgs: Record<string, unknown> = isRecord(request.args) ? request.args : {};
    const text = (value: unknown): string | null => (typeof value === "string" && value.trim() ? value.trim() : null);
    switch (request.method) {
      case "start":
        return await ctoCloudHome.start({ originUrl: text(callArgs.originUrl) });
      case "get":
        return ctoCloudHome.get({ originUrl: text(callArgs.originUrl) });
      case "retry":
        return await ctoCloudHome.retry({ jobId: text(callArgs.jobId) ?? "" });
      case "cancel":
        return await ctoCloudHome.cancel({ jobId: text(callArgs.jobId) ?? "" });
      case "finish":
        return ctoCloudHome.finish({ jobId: text(callArgs.jobId) ?? "" });
      default:
        throw new Error("Unknown CTO cloud home call.");
    }
  });

  app.once("will-quit", () => {
    service.dispose();
    stopAccountWatch();
    app.removeListener("browser-window-focus", lookAgain);
    found.dispose();
    ctoCloudHome.dispose();
  });
  return service;
}
