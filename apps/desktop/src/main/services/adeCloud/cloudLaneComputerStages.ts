import { sameRepositoryHere } from "../../../../../ade-cli/src/services/projects/accountProjectAliases";
import fs from "node:fs/promises";
import path from "node:path";
import { cloudCatalogOf } from "../../../shared/adeCloud";
import {
  CLOUD_LAUNCH_BRAIN_STAGE_IDS,
  cloudLaunchAgentBegan,
  cloudLaunchComputerGone,
  cloudLaunchComputerWords,
  cloudLaunchFailureSentence,
  cloudLaunchOnSignIn,
  cloudLaunchRefusalOf,
  cloudServerLaunchRequestOf,
  CREATE_IN_PROGRESS_POLL_MS,
  CREATE_IN_PROGRESS_WAIT_MS,
  isCloudLaunchCloned,
  isCloudLaunchStartRetryable,
  SERVER_LAUNCH_BIND_WAIT_MS,
  SERVER_LAUNCH_POLL_MS,
  SERVER_LAUNCH_SLOW_POLL_MS,
  setupSizeReadDue,
  showCloudLaunchRecord,
  takeCloudLaunchSize,
  type SetupSizeRead,
} from "../../../shared/cloudLaunchCard";
import { cloudKnownSize, cloudSizeOfFields, type CloudTier } from "../../../shared/cloudTiers";
import { normalizeGitRemoteIdentity } from "../../../shared/crossMachineHandoff";
import { CLOUD_LAUNCH_CONTENT_TYPES, CLOUD_LAUNCH_TOO_BIG_MESSAGE } from "../../../shared/cloudLaneLaunch";
import { createCloudApiClient, CloudApiError } from "../../../shared/cloudApiClient";
import type {
  AgentChatFileRef,
  ChatLaunchCloudStageId,
  ChatLaunchSnapshot,
  ChatLaunchStage,
  ChatLaunchStageId,
  ChatLaunchStageStatus,
  RemoteRuntimeProjectRecord,
} from "../../../shared/types";
import { CLOUD_COMPUTER_DELETE_OWED_CODE, CLOUD_LAUNCH_DELETE_OWED } from "../../../../../account-directory/src/cloud/contract";
import type {
  CloudLaunchAttachment,
  CloudLaunchRecord,
  CloudServerLaunchRequest,
} from "../../../../../account-directory/src/cloud/contract";
import { getErrorMessage } from "../shared/utils";
import { CloudCreateCancelled, waitForCloudAccountRow } from "./cloudMachineCreator";
import {
  createDesktopApprovalController,
  desktopApprovalJoinDetail,
  jwtSubject,
  type DesktopApprovalController,
} from "./cloudLaunchDesktopApproval";
import type { CloudLaneLaunchRecord } from "./cloudLaneLaunchRecords";
import {
  LaunchCancelled,
  LaunchCancelledOnServer,
  LaunchEndedOnServer,
  LaunchStepError,
  githubClone,
  type CloudLaneLaunchDeps,
  type Logger,
} from "./cloudLaneLaunchSteps";
import { deleteComputersForRequest, pairAndConnectWithRetry } from "./cloudComputerSteps";
import { launchFileName } from "./cloudLaunchFileCopies";
import type { CloudProvider } from "./cloudProvider";
import { BRAND } from "../../../shared/brand";

/**
 * The computer half of an ADE Cloud lane launch (`cloudLaneLaunchService.ts`),
 * run by ADE's server launcher (`/cloud/launches`, docs/features/ade-cloud/
 * README.md): this app sends the launch, and the server makes
 * the computer with a one-time join key in its env. The new computer signs
 * itself in to the account, clones the repository, starts the launch on its
 * own brain (same launch id and lane id) and posts its stages. If the computer
 * ever falls back to `needs_approval`, desktop silently approves the code via
 * `/device/approve` and its hidden ticket window (`cloudLaunchDesktopApproval.ts`).
 *
 * This side shows the server's stages on the `computer`, `join` and `clone`
 * rows (then the brain's rows the computer reports), and once the computer
 * is in the account it pairs with it while it clones, then finds the project
 * there and the brain's launch, which it follows from then on (the service's
 * hand-off). A cancel before the agent starts deletes the computer
 * (the server's cancel, and this app's own delete of computers with the
 * launch's request id).
 */

/** How a stage changes the launch's record, from the service that owns it. */
export type CloudLaneStageHandle = {
  stageOf: (record: CloudLaneLaunchRecord, id: ChatLaunchStageId) => ChatLaunchStage | null;
  setStage: (
    record: CloudLaneLaunchRecord,
    id: ChatLaunchStageId,
    status: ChatLaunchStageStatus,
    patch?: Partial<Omit<ChatLaunchStage, "id" | "status">>,
  ) => void;
  /** Logs a computer's row that finished. */
  noteFinished: (record: CloudLaneLaunchRecord, id: ChatLaunchCloudStageId) => void;
  nowIso: () => string;
  publish: (record: CloudLaneLaunchRecord, options?: { persist?: boolean }) => void;
  persist: (record: CloudLaneLaunchRecord) => void;
  assertActive: (record: CloudLaneLaunchRecord, signal: AbortSignal) => void;
};

function contentTypeOf(file: AgentChatFileRef, readPath: string): string {
  const known = CLOUD_LAUNCH_CONTENT_TYPES[path.extname(readPath).toLowerCase()];
  if (known) return known;
  return file.type === "image" ? "image/png" : "application/octet-stream";
}

export function createCloudLaneComputerStages(
  deps: CloudLaneLaunchDeps,
  handle: CloudLaneStageHandle,
  env: { logger: Logger; sleep: (ms: number) => Promise<void> },
) {
  const { logger, sleep } = env;
  const { stageOf, setStage, noteFinished, publish, persist, assertActive } = handle;

  const providerClient = async (): Promise<CloudProvider> => await deps.creator.client();

  /** ADE's server launcher for this account, or a plain sentence why there is none. */
  const launcher = (onToken?: (token: string | null) => void, isItsAccount: () => boolean = () => true) => {
    const baseUrl = deps.creator.directoryBaseUrl();
    if (!baseUrl) throw new LaunchStepError(`${BRAND.NAME}'s account service isn't set up on this computer, so it can't add a computer to your account.`);
    return createCloudApiClient({
      baseUrl,
      accessToken: async (options) => {
        const read = isItsAccount() ? await deps.creator.getAccountToken(options) : null;
        const token = isItsAccount() ? read : null;
        onToken?.(token);
        return token;
      },
      ...(deps.creator.fetch ? { fetch: deps.creator.fetch } : {}),
    });
  };

  /** The size picked at Send, read from the server's catalog, for the row's words. Unreadable: no words. */
  const resolveTier = async (record: CloudLaneLaunchRecord): Promise<CloudTier | null> => {
    if (record.tier) return record.tier;
    try {
      const account = await (await providerClient()).getAccount();
      record.tier = cloudKnownSize(cloudCatalogOf(account), cloudSizeOfFields(record.snapshot.cloud));
    } catch (error) {
      logger.warn("cloud_lane_launch.tier_read_failed", { launchId: record.snapshot.launchId, error: getErrorMessage(error) });
    }
    return record.tier;
  };
  /** The computer row's words: its size, and why it is bigger than the size asked for. */
  const computerWords = (record: CloudLaneLaunchRecord): string | null => cloudLaunchComputerWords(record.snapshot.cloud, record.tier);

  /**
   * The server started a default Small at Medium (this repository's setup
   * needed it before) or moved it up since: the record takes the computer's
   * real size, so the card, a Retry and the status read say it, and why.
   * True when the size changed.
   */
  const adoptServerSize = async (record: CloudLaneLaunchRecord, server: CloudLaunchRecord): Promise<boolean> => {
    const from = record.snapshot.cloud.shapeId ?? record.snapshot.cloud.sizeId;
    if (!takeCloudLaunchSize(record.snapshot, server)) return false;
    const { shapeId, sizeId } = record.snapshot.cloud;
    logger.info("cloud_lane_launch.size_changed_on_server", { launchId: record.snapshot.launchId, from, to: shapeId ?? sizeId, why: (server.autoSizeShape ?? server.autoSize)?.why ?? null });
    record.tier = null;
    await resolveTier(record);
    persist(record);
    return true;
  };

  /**
   * When the server canonicalizes a renamed repository's old origin to its
   * current address, adopt that origin on the local record before pairing and
   * binding so `bindToComputer` matches the computer's cloned checkout even if
   * this computer's local project list hasn't synced the rename yet.
   */
  const adoptServerOrigin = (record: CloudLaneLaunchRecord, server: CloudLaunchRecord): void => {
    const returned = server.projectOrigin ?? server.request?.project?.origin ?? null;
    if (!returned) return;
    const adopted = githubClone(returned);
    if (!adopted || adopted.identity === record.project.identity) return;
    record.originalProjectIdentity ??= record.project.identity;
    record.project = adopted;
    record.snapshot.cloud.projectOrigin = adopted.identity;
    publish(record);
  };

  /**
   * After the hand-off this app no longer follows the server: when the
   * computer's brain says setup moved the computer up to `to`, the record
   * reads its size from the server, so the card, a Retry and the status read
   * say it, and why. A read that fails or still says the old size changes
   * nothing, and a later snapshot asks again (`setupSizeReadDue`).
   */
  const sizeReads = new Map<string, SetupSizeRead>();
  const refreshServerSize = async (record: CloudLaneLaunchRecord, to: string): Promise<boolean> => {
    const launchId = record.snapshot.launchId;
    if (!setupSizeReadDue(to, sizeReads.get(launchId), Date.now())) return false;
    sizeReads.set(launchId, { to, at: Date.now() });
    try {
      const server = await launcher().launchStatus(launchId);
      // The launch moved to another computer during the read: that one's size comes with it.
      return server.instanceId === record.snapshot.cloud.instanceId && await adoptServerSize(record, server);
    } catch (error) {
      logger.info("cloud_lane_launch.size_refresh_failed", { launchId, error: getErrorMessage(error) });
      return false;
    }
  };

  /**
   * Files from this computer named in the first message, sent to the server
   * before the start names them. Each goes once per launch
   * (`record.serverFiles`): a resumed or retried start names the same ones.
   */
  const uploadFiles = async (record: CloudLaneLaunchRecord, api: ReturnType<typeof launcher>): Promise<CloudLaunchAttachment[]> => {
    const local = (record.launch.chat?.message.attachments ?? record.launch.attachments ?? []).filter((file) => file.type !== "image-url");
    if (!local.length) return [];
    const sent = (record.serverFiles ??= {});
    const out: CloudLaunchAttachment[] = [];
    for (const [index, file] of local.entries()) {
      const intent = file.type === "file" && file.intent === "user_prompt" ? ("user_prompt" as const) : undefined;
      const known = sent[file.path];
      if (known) {
        out.push(intent && !known.intent ? { ...known, intent } : known);
        continue;
      }
      const readPath = record.localCopies?.[file.path] ?? file.path;
      const name = launchFileName(file.path, readPath);
      try {
        const bytes = await fs.readFile(readPath);
        const fileId = `f${index}-${record.snapshot.launchId.slice(0, 8)}`;
        const contentType = contentTypeOf(file, readPath);
        const uploaded = await api.uploadLaunchFile(record.snapshot.launchId, fileId, new Uint8Array(bytes), contentType);
        const attachment: CloudLaunchAttachment = {
          fileId,
          name,
          contentType,
          sizeBytes: uploaded.sizeBytes,
          ...(intent ? { intent } : {}),
        };
        sent[file.path] = attachment;
        persist(record);
        out.push(attachment);
      } catch (error) {
        throw new LaunchStepError(`${BRAND.NAME} couldn't send ${name} to ${BRAND.CLOUD_NAME}: ${getErrorMessage(error).replace(/\.$/, "")}. Retry to send it again.`);
      }
    }
    return out;
  };

  /** The launch as the server takes it: its facts, and this app's own args for a computer that reads them. */
  const serverRequestOf = (record: CloudLaneLaunchRecord, files: CloudLaunchAttachment[], retry: boolean): CloudServerLaunchRequest => {
    const madeByChat = record.madeByChat ?? null;
    const madeByAgent = record.madeByAgent ?? (madeByChat ? "chat" : null);
    const request = cloudServerLaunchRequestOf(record.launch, record.snapshot, {
      files,
      madeBy: madeByAgent ? { kind: "agent", agent: madeByAgent, chatSessionId: madeByChat } : { kind: "person" },
      channel: deps.updateChannel?.() === "beta" ? "beta" : "stable",
      retry,
    });
    if (!request) {
      logger.warn("cloud_lane_launch.app_args_too_big", { launchId: record.snapshot.launchId });
      throw new LaunchStepError(CLOUD_LAUNCH_TOO_BIG_MESSAGE);
    }
    return request;
  };

  /** "Checking the lane…" on the card: nobody can say yet how the launch goes on. */
  const setChecking = (record: CloudLaneLaunchRecord, checking: boolean): void => {
    if ((record.snapshot.cloud.checking ?? false) === checking) return;
    record.snapshot.cloud.checking = checking;
    publish(record, { persist: false });
  };

  /** Reads a launch that the server has until it answers. No answer ends nothing, however long it takes. */
  const readUntilAnswered = async (
    record: CloudLaneLaunchRecord,
    signal: AbortSignal,
    onToken?: (token: string | null) => void,
  ): Promise<CloudLaunchRecord> => {
    const since = Date.now();
    for (;;) {
      const server = await readOnServer(record, onToken).catch((error: unknown) => {
        logger.info("cloud_lane_launch.server_read_failed", { launchId: record.snapshot.launchId, error: getErrorMessage(error) });
        return undefined;
      });
      assertActive(record, signal);
      if (server === null) throw new LaunchEndedOnServer(null);
      setChecking(record, !server);
      if (server) return server;
      await sleep(Date.now() - since > 60_000 ? SERVER_LAUNCH_SLOW_POLL_MS : SERVER_LAUNCH_POLL_MS);
      assertActive(record, signal);
    }
  };

  /** Starts the launch on the server, asking again while a create is in flight. One that the server has is only read, unless the person pressed Retry. */
  const startOnServer = async (
    record: CloudLaneLaunchRecord,
    signal: AbortSignal,
    onToken?: (token: string | null) => void,
  ): Promise<CloudLaunchRecord> => {
    // The approved start is one account's: it never lands on another one that signed in meanwhile.
    const isItsAccount = (): boolean =>
      !record.accountId || !deps.creator.getAccountUserId || deps.creator.getAccountUserId() === record.accountId;
    const assertItsAccount = (): void => {
      if (!isItsAccount()) throw new LaunchStepError(`Another ${BRAND.NAME} account is signed in now, so this lane did not start. Sign in to the first account and retry, or start it again here.`);
    };
    assertItsAccount();
    if ((record.onServer || record.snapshot.cloud.instanceId) && record.retryOnServer !== true) return await readUntilAnswered(record, signal, onToken);
    const api = launcher(onToken, isItsAccount);
    if (!(await deps.creator.getAccountToken())) throw new LaunchStepError(`Sign in to ${BRAND.NAME} on this computer first. The new computer joins your account.`);
    const files = await uploadFiles(record, api);
    assertActive(record, signal);
    const body = serverRequestOf(record, files, record.retryOnServer === true);
    // From the first failed try: that try alone may have waited the server's whole create.
    let waitUntil: number | null = null;
    for (;;) {
      assertItsAccount();
      try {
        // The same id starts a launch that the server no longer has from the beginning, and its prompt may have run.
        if ((record.onServer || record.snapshot.cloud.instanceId) && await readOnServer(record) === null) throw new LaunchEndedOnServer(null);
        const answer = await api.startLaunch(body, () => assertActive(record, signal));
        record.onServer = true;
        record.retryOnServer = false;
        persist(record);
        return answer;
      } catch (error) {
        assertActive(record, signal);
        waitUntil ??= Date.now() + CREATE_IN_PROGRESS_WAIT_MS;
        if (isCloudLaunchStartRetryable(error) && Date.now() < waitUntil) {
          logger.info("cloud_lane_launch.server_start_again", { launchId: record.snapshot.launchId, error: getErrorMessage(error) });
          await sleep(CREATE_IN_PROGRESS_POLL_MS);
          assertActive(record, signal);
          continue;
        }
        // The server's own sentence (hours, computers, disk, a private repository) is the one to show.
        if (error instanceof CloudApiError && error.status >= 400 && error.status < 500) {
          // All the plan's computers in use: the card offers the three ways out (`CloudComputerLimitDetail`).
          // An outside agent on Free: the agent's tool passes the server's sentence on as its error.
          const { refusal, fix } = cloudLaunchRefusalOf(error);
          throw new LaunchStepError(error.message, refusal, false, fix);
        }
        throw error;
      }
    }
  };

  /** The launch as the server has it now, or null when it has none. Throws when it doesn't answer, or can't know: another account. */
  const readOnServer = async (record: CloudLaneLaunchRecord, onToken?: (token: string | null) => void): Promise<CloudLaunchRecord | null> => {
    const account = deps.creator.getAccountUserId?.() ?? null;
    if (record.accountUserId && account && account !== record.accountUserId) throw new Error("This launch is on another account.");
    try {
      return await launcher(onToken).launchStatus(record.snapshot.launchId);
    } catch (error) {
      if (error instanceof CloudApiError && error.status === 404) return null;
      throw error;
    }
  };

  /** The server's record on this app's card (`showCloudLaunchRecord`), written down when a row settled. */
  const showServerRecord = (record: CloudLaneLaunchRecord, server: CloudLaunchRecord, desktopApproval: DesktopApprovalController): void => {
    const shown = showCloudLaunchRecord(
      record.snapshot,
      server,
      {
        computerName: record.computerName,
        computer: computerWords(record),
        approval: ({ userCode, url }) => {
          const phase = desktopApproval.phaseFor(userCode);
          // This app approves the code itself, or did: no raw /device link and no Approve button for it.
          if (phase && phase !== "browser_fallback") return { detail: desktopApprovalJoinDetail(phase, record.computerName), url: null };
          return deps.creator.approveInWindow ? { detail: "Confirm this computer joining your account.", url } : null;
        },
      },
      handle.nowIso,
    );
    if (shown.changed) publish(record, { persist: shown.settled });
    for (const id of shown.finished) noteFinished(record, id);
  };

  /** The sentence for a launch the server or its computer ended, from the computer's own words when it has them. */
  const serverFailure = (server: CloudLaunchRecord, onSignIn: boolean): LaunchStepError =>
    new LaunchStepError(cloudLaunchFailureSentence(server), null, onSignIn);

  /** Pairs and connects, retrying while the computer's account row and relay route come up. */
  const pairAndConnect = (record: CloudLaneLaunchRecord, machineKey: string, signal: AbortSignal): Promise<string> =>
    pairAndConnectWithRetry({
      machineKey,
      holder: record,
      pairMachine: deps.pairMachine,
      // Long after the start it only looks: each try would wake a computer that sleeps, and keep it awake.
      connect: (targetId) => (record.snapshot.cloud.checking ? deps.connect(targetId, { background: true }) : deps.connect(targetId)),
      assertActive: () => assertActive(record, signal),
      sleep,
      logger,
      timedOutEvent: "cloud_lane_launch.connect_timed_out",
      logFields: { launchId: record.snapshot.launchId },
    });

  /**
   * One pass of finding the launch on the computer, run beside the server's
   * poll so the card keeps moving while it pairs. `wake` settles only on a
   * snapshot (the hand-off can go now); a null or a failure is read at the
   * next poll, so a pass that ends at once never spins.
   */
  type BindPass = {
    abort: AbortController;
    outcome: { snapshot: ChatLaunchSnapshot | null } | { error: unknown } | null;
    done: Promise<void>;
    wake: Promise<void>;
  };

  const startBindPass = (record: CloudLaneLaunchRecord, current: () => CloudLaunchRecord, signal: AbortSignal): BindPass => {
    const abort = new AbortController();
    const stop = () => abort.abort();
    if (signal.aborted) abort.abort();
    else signal.addEventListener("abort", stop, { once: true });
    let wakeUp: () => void = () => undefined;
    const pass: BindPass = {
      abort,
      outcome: null,
      done: Promise.resolve(),
      wake: new Promise<void>((resolve) => { wakeUp = resolve; }),
    };
    pass.done = bindToComputer(record, current, abort.signal)
      .then(
        (snapshot) => {
          pass.outcome = { snapshot };
          if (snapshot) wakeUp();
        },
        (error: unknown) => { pass.outcome = { error }; },
      )
      .finally(() => signal.removeEventListener("abort", stop));
    return pass;
  };

  /** Stops a pass and waits until nothing of it runs: a pairing in flight lands before a cancel's cleanup forgets it. */
  const stopBindPass = async (pass: BindPass): Promise<void> => {
    pass.abort.abort();
    await pass.done;
  };

  /**
   * The launch on the server until the computer's brain holds it: the
   * server's stages on the rows, then the computer in the account, paired,
   * its project found and the brain's launch read. Answers that snapshot
   * (the service adopts it as the hand-off). Safe to run again (Retry, ADE
   * opening after a quit): the same id answers the same launch.
   *
   * Pairing starts as soon as the computer joined, while it still clones, and
   * runs beside the poll, so the card shows the brain's rows meanwhile and the
   * hand-off comes when its launch is there, not 5-30 s after.
   */
  const runServerLaunch = async (record: CloudLaneLaunchRecord, signal: AbortSignal): Promise<ChatLaunchSnapshot> => {
    const launchId = record.snapshot.launchId;
    if (!stageOf(record, "computer")?.startedAt) setStage(record, "computer", "running", { detail: null });
    publish(record);
    await resolveTier(record);
    let startToken: string | null = null;
    let ownerAccountId: string | null = deps.creator.getAccountUserId?.() ?? null;
    let server = await startOnServer(record, signal, (token) => { startToken = token; });
    // Bind approval to the account that authenticated `startOnServer` (JWT `sub` wins over live status if an account switch raced).
    ownerAccountId = jwtSubject(startToken) ?? ownerAccountId ?? deps.creator.getAccountUserId?.() ?? null;
    if (ownerAccountId) record.accountUserId = ownerAccountId;
    adoptServerOrigin(record, server);
    await adoptServerSize(record, server);
    /** When the clone was done: the time to find the launch there counts from it, not from the join (a clone can take minutes). */
    let clonedAt: number | null = null;
    let lastProgress = Date.now();
    const current = () => server;
    let bind: BindPass | null = null;
    const desktopApproval = createDesktopApprovalController({
      launchId,
      computerName: record.computerName,
      creator: deps.creator,
      logger,
      sleep,
      signal,
      onUpdate: () => {
        lastProgress = Date.now();
        showServerRecord(record, current(), desktopApproval);
      },
    });
    /** A finished pass: its snapshot, else null for another pass. A computer that doesn't answer ends nothing: only the server's answer does. */
    const takeBindPass = (): ChatLaunchSnapshot | null => {
      const pass = bind;
      if (!pass?.outcome) return null;
      bind = null;
      if ("snapshot" in pass.outcome) return pass.outcome.snapshot;
      const error = pass.outcome.error;
      if (error instanceof LaunchCancelled || error instanceof CloudCreateCancelled) throw error;
      logger.info("cloud_lane_launch.bind_failed", { launchId, error: getErrorMessage(error) });
      return null;
    };
    try {
      for (;;) {
        assertActive(record, signal);
        if (server.instanceId && record.snapshot.cloud.instanceId !== server.instanceId) {
          const earlier = record.snapshot.cloud.instanceId;
          if (earlier) {
            // A pass for the old computer stops before its facts are cleared.
            if (bind) await stopBindPass(bind);
            bind = null;
            desktopApproval.reset();
            // A Retry began again on a new computer (the server deleted the failed one): nothing of the old one is kept.
            try {
              deps.forgetMachineConnections?.({ machineKey: record.snapshot.cloud.machineKey, instanceId: earlier });
            } catch (error) {
              logger.warn("cloud_lane_launch.connection_left", { launchId, error: getErrorMessage(error) });
            }
            delete record.snapshot.cloud.approvalUrl;
            record.snapshot.cloud.machineKey = null;
            record.snapshot.cloud.binding = null;
            record.targetId = null;
            for (const id of ["join", "clone", ...CLOUD_LAUNCH_BRAIN_STAGE_IDS] as const) setStage(record, id, "pending");
          }
          record.snapshot.cloud.instanceId = server.instanceId;
          deps.onComputerCreated?.();
          logger.info("cloud_lane_launch.computer_created", { launchId, instanceId: server.instanceId, tier: record.tier?.id ?? null });
          persist(record);
        }
        // Read before the record is shown: a launch the server ended clears its sign-in.
        const endedOnSignIn = cloudLaunchOnSignIn(record.snapshot, server);
        desktopApproval.sync(server, ownerAccountId);
        if (server.state === "waiting_for_sign_in" && server.machineKey && server.instanceId === record.snapshot.cloud.instanceId
          && !record.snapshot.cloud.machineKey) {
          record.snapshot.cloud.machineKey = server.machineKey;
          record.pendingJoin = true;
          persist(record);
        }
        showServerRecord(record, server, desktopApproval);
        if (cloudLaunchComputerGone(server)) throw new LaunchEndedOnServer(server);
        if (server.state === "failed" && record.snapshot.cloud.instanceId && cloudLaunchAgentBegan(server)) {
          // The computer's own launch failed after its agent began: that launch
          // is the one to hold, because its chat is there. It has no Retry.
          if (bind) await bind.done;
          let snapshot: ChatLaunchSnapshot | null = null;
          try {
            snapshot = takeBindPass() ?? await bindToComputer(record, current, signal);
          } catch (error) {
            logger.info("cloud_lane_launch.failed_launch_bind_failed", { launchId, error: getErrorMessage(error) });
          }
          bind = null;
          assertActive(record, signal);
          if (snapshot) return snapshot;
          throw new LaunchEndedOnServer(server);
        }
        if (server.state === "cancelled") throw new LaunchCancelledOnServer(server.endNote ?? null, server.keptComputerId ?? null);
        if (server.state === "failed") throw serverFailure(server, endedOnSignIn);
        // A provider sign-in waits on a person: the time to find the launch starts again after it.
        if (server.state === "waiting_for_sign_in") {
          clonedAt = null;
          setChecking(record, false);
        }
        const signedIn = server.state === "joined" || server.state === "running" || server.state === "done";
        if (signedIn && record.snapshot.cloud.instanceId) {
          if (isCloudLaunchCloned(server)) clonedAt ??= Date.now();
          const snapshot = takeBindPass();
          if (snapshot) return snapshot;
          bind ??= startBindPass(record, current, signal);
          // Signed in, yet no project or launch shows up there: the card says that it checks, and only the server ends the launch.
          if (clonedAt != null && Date.now() - clonedAt > SERVER_LAUNCH_BIND_WAIT_MS && server.state !== "joined") {
            // Done, and no message waits here for that computer: nothing is left to look for.
            if (server.state === "done" && record.pendingMessageIds.length === 0) throw new LaunchEndedOnServer(server);
            setChecking(record, true);
          }
        }
        const pause = sleep(Date.now() - lastProgress > 60_000 ? SERVER_LAUNCH_SLOW_POLL_MS : SERVER_LAUNCH_POLL_MS);
        // Waiting on the chat's provider sign-in: the card shows the server's link, so the hand-off
        // waits for it to end (a pass that found the launch already is taken after).
        const signingIn = server.state === "waiting_for_sign_in";
        await (bind && !signingIn ? Promise.race([pause, bind.wake]) : pause);
        assertActive(record, signal);
        const ready = signingIn ? null : takeBindPass();
        if (ready) return ready;
        const before = server.updatedAt;
        let statusToken: string | null = null;
        let statusReadSucceeded = false;
        server = await launcher((token) => { statusToken = token; }).launchStatus(launchId).then((next) => {
          statusReadSucceeded = true;
          return next;
        }).catch((error: unknown) => {
          // A read that didn't land is read again; the server's own refusal ends the launch here.
          if (error instanceof CloudApiError && error.status === 404 && record.snapshot.cloud.instanceId) throw new LaunchEndedOnServer(null);
          if (error instanceof CloudApiError && error.status === 404) throw new LaunchStepError(`${BRAND.CLOUD_NAME} no longer has this launch. Cancel it and send again.`);
          logger.info("cloud_lane_launch.server_read_failed", { launchId, error: getErrorMessage(error) });
          return server;
        });
        if (statusReadSucceeded) {
          // `GET /cloud/launches/:id` succeeds only for the launch's owning account: bind approval to that subject.
          ownerAccountId = jwtSubject(statusToken) ?? deps.creator.getAccountUserId?.() ?? ownerAccountId;
        }
        if (server.updatedAt !== before) lastProgress = Date.now();
        adoptServerOrigin(record, server);
        await adoptServerSize(record, server);
      }
    } finally {
      // Nothing of a pass or approval window outlives the launch's run here (a cancel, a failure, the hand-off).
      desktopApproval.stop();
      if (bind) await stopBindPass(bind);
    }
  };

  /**
   * Once the computer signed in: its account row (named as the lane),
   * pairing (while the computer still clones), then, once the clone is done,
   * the project there and the brain's launch. Null while one isn't there
   * yet; each step is kept on the record, so the next pass goes on from it.
   */
  const bindToComputer = async (record: CloudLaneLaunchRecord, current: () => CloudLaunchRecord, signal: AbortSignal): Promise<ChatLaunchSnapshot | null> => {
    const launchId = record.snapshot.launchId;
    const instanceId = record.snapshot.cloud.instanceId!;
    if (!record.snapshot.cloud.machineKey || record.pendingJoin) {
      const row = await waitForCloudAccountRow(deps.creator, { client: await providerClient(), instanceId, name: record.computerName, requestId: launchId, signal });
      assertActive(record, signal);
      if (!row.machineKey) return null;
      delete record.pendingJoin;
      record.snapshot.cloud.machineKey = row.machineKey;
      persist(record);
    }
    if (!record.snapshot.cloud.binding) {
      const targetId = await pairAndConnect(record, record.snapshot.cloud.machineKey!, signal);
      persist(record);
      assertActive(record, signal);
      // The computer clones the repository itself; its project shows once the clone is done.
      while (!isCloudLaunchCloned(current())) {
        await sleep(SERVER_LAUNCH_POLL_MS);
        assertActive(record, signal);
      }
      const identity = record.project.identity;
      const project = (await deps.listProjects(targetId)).find((entry: RemoteRuntimeProjectRecord) =>
        entry.exists !== false && sameRepositoryHere(normalizeGitRemoteIdentity(entry.gitOriginUrl), identity)) ?? null;
      if (!project) return null;
      assertActive(record, signal);
      record.snapshot.cloud.binding = await deps.resolveBinding(targetId, project.projectId, project.rootPath);
      persist(record);
    }
    const binding = record.snapshot.cloud.binding;
    if (!binding) return null;
    const brain = await deps.callChatAction(binding, "getLaunch", { args: { launchId } })
      .catch((error: unknown) => {
        logger.info("cloud_lane_launch.brain_launch_read_failed", { launchId, error: getErrorMessage(error) });
        return null;
      }) as ChatLaunchSnapshot | null;
    return brain?.launchId === launchId ? brain : null;
  };

  /**
   * The server's cancel: before the agent starts it deletes the computer.
   * `started`: the server refused, because the computer's agent already runs
   * (it can start before this app has paired and read it), so nothing here
   * may delete it. `unreached`: no answer, so nobody knows yet. `kept`:
   * someone used the computer and the cancel had no `deleteComputer` (the
   * person never saw that warning), so the server ended the launch and kept
   * the computer: nothing here may delete it either. Any other answer (no
   * launch there, or one it closed but couldn't delete yet) leaves this app's
   * own delete to follow. `owed`: the server closed the launch but the
   * provider refused the computer's delete; the server keeps trying and
   * charges nothing for it, and `snapshot.error` says so.
   */
  const cancelOnServer = async (
    record: CloudLaneLaunchRecord,
    options: { deleteComputer?: boolean } = {},
  ): Promise<"cancelled" | "kept" | "started" | "unreached" | "owed"> => {
    try {
      const answer = await launcher().cancelLaunch(record.snapshot.launchId, {
        deleteComputer: options.deleteComputer === true,
        computerId: record.snapshot.cloud.instanceId,
      });
      // A launch cancelled in its sign-in step: the card says what the wait cost (none from an earlier try).
      record.snapshot.cloud.endNote = answer?.endNote ?? null;
      if (answer?.keptComputerId) {
        logger.info("cloud_lane_launch.server_kept_computer", { launchId: record.snapshot.launchId, instanceId: answer.keptComputerId });
        return "kept";
      }
      return "cancelled";
    } catch (error) {
      logger.info("cloud_lane_launch.server_cancel_failed", { launchId: record.snapshot.launchId, error: getErrorMessage(error) });
      if (!(error instanceof CloudApiError) || error.status === 0) return "unreached";
      if (error.code === CLOUD_COMPUTER_DELETE_OWED_CODE) {
        record.snapshot.error = error.message.trim() || CLOUD_LAUNCH_DELETE_OWED;
        return "owed";
      }
      return error.status === 409 && error.code === "launch_started" ? "started" : "cancelled";
    }
  };

  /**
   * Deletes only computers made for this launch (its request id), then takes a
   * joined one off the account. `kept`: the server refused, because a cancel or
   * a Retry kept that computer for someone's work. `accountRowLeft`: every computer is gone but
   * its account row couldn't be removed; the machine key stays on the record
   * for the next cleanup.
   */
  const deleteOwnComputers = async (record: CloudLaneLaunchRecord): Promise<{ found: number; deleted: number; kept: number; accountRowLeft: boolean }> => {
    const result = await deleteComputersForRequest({
      client: await providerClient(),
      requestId: record.snapshot.launchId,
      knownInstanceId: record.snapshot.cloud.instanceId,
      machineKey: record.snapshot.cloud.machineKey,
      reason: "lane_launch_cancelled",
      logger,
      sleep,
      removeAccountMachine: deps.removeAccountMachine,
      forgetMachineConnections: deps.forgetMachineConnections,
      logPrefix: "cloud_lane_launch",
      logFields: { launchId: record.snapshot.launchId },
    });
    if (result.deleted === result.found) {
      if (record.snapshot.cloud.machineKey && !result.accountRowLeft) record.snapshot.cloud.machineKey = null;
      if (result.connectionsForgotten) record.targetId = null;
    }
    return { found: result.found, deleted: result.deleted, kept: result.kept, accountRowLeft: result.accountRowLeft };
  };

  return { providerClient, runServerLaunch, readOnServer, cancelOnServer, deleteOwnComputers, refreshServerSize, computerWords };
}

export type CloudLaneComputerStages = ReturnType<typeof createCloudLaneComputerStages>;
