import {
  CLOUD_AUTO_SIZE,
  CLOUD_LAUNCH_CANCELLED_COMPUTER_KEPT,
  CLOUD_MAC_SHAPE,
  cloudAutoSizeSentence,
  type CloudLaunchAttachment,
  type CloudLaunchRecord,
  type CloudLaunchStage,
  type CloudServerLaunchRequest,
} from "../../../account-directory/src/cloud/contract";
import { CLOUD_COMPUTER_LIMIT_CODE, CLOUD_OUTSIDE_AGENT_FREE_CODE, readCloudComputerLimitDetail } from "./adeCloud";
import { BRAND } from "./brand";
import { isChatLaunchCloudStageId } from "./chatLaunch";
import { LAUNCH_CHECK_THE_CHAT } from "./chatUserMessageStatus";
import { CloudApiError } from "./cloudApiClient";
import { repositoryLabel } from "./codeHost";
import { cloudLaunchAppArgs, cloudLaunchLaneFields } from "./cloudLaneLaunch";
import { CLOUD_KIND_LABELS, cloudShapeOfSizeId, cloudSizeOfFields, isCloudTierId, type CloudTier } from "./cloudTiers";
import { trustedGithubPageUrl } from "./github/githubDirectStateCopy";
import { launchPermissionWord } from "./permissionLadder";
import type {
  ChatLaunchArgs,
  ChatLaunchCloudRefusal,
  ChatLaunchCloudStageId,
  ChatLaunchCloudState,
  ChatLaunchSnapshot,
  ChatLaunchStage,
  ChatLaunchStageId,
  ChatLaunchStageStatus,
} from "./types/chatLaunch";

/**
 * A DAEX Cloud launch as its setup card shows it, for each app that follows
 * one from the account server's record: the desktop's main process
 * (`cloudLaneComputerStages.ts`) and DAEX Web (`cloudChatLaunches.ts`). One
 * mapping, so the same launch reads the same in both.
 */

/** The most messages that wait in the app for a launch's chat. */
export const MAX_QUEUED_MESSAGES = 10;
export const DEFAULT_FINISHED_RETENTION_MS = 10 * 60_000;
/** A start the server can't answer yet (a create in flight, no answer, a busy server) is sent again this often, this long. */
export const CREATE_IN_PROGRESS_POLL_MS = 5_000;
export const CREATE_IN_PROGRESS_WAIT_MS = 6 * 60_000;
/** The server's launch record is read this often while the computer sets itself up; slower once nothing changed for a minute. */
export const SERVER_LAUNCH_POLL_MS = 3_000;
export const SERVER_LAUNCH_SLOW_POLL_MS = 10_000;
/** Past its clone, how long the computer's project and launch may take to show there before the launch fails. */
export const SERVER_LAUNCH_BIND_WAIT_MS = 10 * 60_000;
/** While a launch's brain can't be read, how often DAEX Cloud is asked how the launch stands. */
export const LAUNCH_ANSWER_CHECK_MS = 60_000;
/** The same once this app stopped trying to read the brain. */
export const LAUNCH_ANSWER_SLOW_CHECK_MS = 5 * 60_000;
/** The launch was on the server once, and is not any more: nobody knows if its agent took the prompt, so it has no Retry. */
export const CLOUD_LAUNCH_UNKNOWN_SENTENCE = `${BRAND.CLOUD_NAME} no longer has this launch. Check the chat, and send the prompt in a new chat if it isn't there.`;
/**
 * After a cancel's delete failed, while this app stays open: tries again after
 * each of these waits (about 10 minutes in all), then at the next open or on
 * the person's "Delete it now".
 */
export const LEFT_COMPUTER_RETRY_MS = [30_000, 60_000, 2 * 60_000, 3 * 60_000, 4 * 60_000] as const;

/** The DAEX Cloud part of a launch that has no computer yet. An `os` that is not a Mac is the default, and stays out. */
export function newCloudLaunchState(target: Pick<ChatLaunchCloudState, "sizeId" | "shapeId" | "sizeChoice" | "os">, projectOrigin: string): ChatLaunchCloudState {
  return {
    sizeId: target.sizeId,
    ...(target.shapeId ? { shapeId: target.shapeId } : {}),
    ...(target.sizeChoice ? { sizeChoice: target.sizeChoice } : {}),
    ...(target.os === "mac" ? { os: "mac" as const } : {}),
    projectOrigin,
    instanceId: null,
    machineKey: null,
    binding: null,
    handedOff: false,
  };
}

/** A start that may still land (no answer, a busy server, a create in flight): the same id is sent again. */
export const isCloudLaunchStartRetryable = (error: unknown): boolean =>
  error instanceof CloudApiError && (error.status === 0 || error.status === 429 || error.status >= 500 || error.code === "create_in_progress");

/** A cancel's end note (what the wait cost) with the kept sentence after it, once. */
export function withKeptComputerSentence(endNote: string | null | undefined): string {
  const note = endNote?.trim();
  return note && !note.includes(CLOUD_LAUNCH_CANCELLED_COMPUTER_KEPT) ? `${note} ${CLOUD_LAUNCH_CANCELLED_COMPUTER_KEPT}` : note || CLOUD_LAUNCH_CANCELLED_COMPUTER_KEPT;
}

/** A launch snapshot of a DAEX Cloud launch. */
export type CloudChatLaunchSnapshot = ChatLaunchSnapshot & { cloud: ChatLaunchCloudState };

/** The server's stage for the provider sign-in step (`SIGN_IN_STAGE` in the computer's ade-cli); the card has no row for it. */
const SIGN_IN_STAGE_ID = "sign_in";
/** The rows the computer's brain runs after the clone, in order: the server's record carries them once it reports them. */
export const CLOUD_LAUNCH_BRAIN_STAGE_IDS = ["fetch", "checkout", "environment", "agent"] as const satisfies readonly ChatLaunchStageId[];
const STAGE_STATUSES: ReadonlySet<string> = new Set<ChatLaunchStageStatus>(["pending", "running", "done", "skipped", "warning", "failed"]);

export function isFinishedStage(stage: Pick<ChatLaunchStage, "status"> | null | undefined): boolean {
  return stage?.status === "done" || stage?.status === "skipped" || stage?.status === "warning";
}

const stageOf = (snapshot: ChatLaunchSnapshot, id: ChatLaunchStageId): ChatLaunchStage | null =>
  snapshot.stages.find((stage) => stage.id === id) ?? null;

/** Moves one row, with its clock. Mutates the snapshot; a row the launch doesn't have is left out. */
export function setChatLaunchStage(
  snapshot: ChatLaunchSnapshot,
  id: ChatLaunchStageId,
  status: ChatLaunchStageStatus,
  nowIso: string,
  patch: Partial<Omit<ChatLaunchStage, "id" | "status">> = {},
): void {
  const stage = stageOf(snapshot, id);
  if (!stage) return;
  if (status === "running") {
    // A step resumed after its app restarted keeps the start it had (left on
    // the pending row); a new or retried step starts now.
    stage.startedAt = stage.status === "pending" && stage.startedAt ? stage.startedAt : nowIso;
    stage.endedAt = null;
    stage.error = null;
    stage.percent = null;
  } else if (status === "pending") {
    stage.startedAt = null;
    stage.endedAt = null;
    stage.error = null;
    stage.percent = null;
  } else if (status !== "skipped" || stage.startedAt) {
    stage.startedAt ??= nowIso;
    stage.endedAt = nowIso;
  }
  stage.status = status;
  Object.assign(stage, patch);
}

/** The row a failure shows on: the first step not done. Null when none is left: then the card shows the reason under its rows. */
export function failingChatLaunchStage(snapshot: ChatLaunchSnapshot): ChatLaunchStageId | null {
  return snapshot.stages.find((stage) => !isFinishedStage(stage))?.id ?? null;
}

/** Cancelled: rows not done are skipped, and messages queued for the chat go with it. */
export function markCloudLaunchCancelled(snapshot: ChatLaunchSnapshot, nowIso: string): void {
  snapshot.phase = "cancelled";
  snapshot.error = null;
  snapshot.queuedMessages = [];
  for (const stage of snapshot.stages) {
    if (stage.status !== "running" && stage.status !== "pending") continue;
    stage.status = "skipped";
    stage.endedAt = nowIso;
  }
  snapshot.endedAt = nowIso;
}

/**
 * The lane is gone with its computer, but the launch did not fail (`lane_deleted`). A step that still ran is skipped, and
 * nothing leads to that computer any more. For a chat the card always says what to do about the prompt: an answer from
 * there can be lost, also when its agent had started.
 */
export function markCloudLaunchLaneDeleted(snapshot: CloudChatLaunchSnapshot, server: CloudLaunchRecord, nowIso: string): void {
  const chat = snapshot.kind !== "lane";
  const started = snapshot.agentStarted || cloudLaunchAgentStarted(server);
  for (const stage of snapshot.stages) {
    if (!isFinishedStage(stage)) setChatLaunchStage(snapshot, stage.id, "skipped", nowIso, { error: null });
  }
  if (started) snapshot.laneCreated = true;
  if (chat && started) {
    snapshot.sessionId = server.sessionId ?? snapshot.sessionId;
    snapshot.sessionCreated = snapshot.agentStarted = true;
  }
  snapshot.phase = started ? "completed" : "cancelled";
  snapshot.error = null;
  snapshot.endedAt = nowIso;
  snapshot.queuedMessages = [];
  snapshot.cloud.computerGone = true;
  snapshot.cloud.retryRefused = false;
  snapshot.cloud.endNote = !chat ? null : [LAUNCH_CHECK_THE_CHAT, server.endNote?.trim()].filter(Boolean).join(" ");
}

/** The server says that the launch is done, and its computer can't be read (or keeps no launch any more): every row is done. */
export function markCloudLaunchCompleted(snapshot: CloudChatLaunchSnapshot, server: CloudLaunchRecord | null, nowIso: string): void {
  const chat = snapshot.kind !== "lane";
  if (chat && server?.sessionId) snapshot.sessionId = server.sessionId;
  for (const stage of snapshot.stages) {
    if (!isFinishedStage(stage)) setChatLaunchStage(snapshot, stage.id, "done", nowIso, { error: null });
  }
  snapshot.phase = "completed";
  snapshot.error = null;
  snapshot.laneCreated = true;
  snapshot.sessionCreated = snapshot.agentStarted = chat;
  snapshot.endedAt = nowIso;
  delete snapshot.cloud.checking;
}

/** The computer row's words: its size (`cloudKnownSize` of the card's), and why it is bigger than the size asked for. */
export function cloudLaunchComputerWords(cloud: Pick<ChatLaunchCloudState, "os" | "sizeNote" | "sizeId" | "shapeId">, known: CloudTier | null): string | null {
  // A DAEX Cloud Mac has one shape, and no size note.
  if (cloud.os === "mac") return `Mac · ${CLOUD_MAC_SHAPE.cpu} CPU, ${CLOUD_MAC_SHAPE.memoryGb} GB`;
  const size = cloudSizeOfFields(cloud);
  const tier = known?.id === size ? known : null;
  // A size with no tier says its own CPU and memory, never the nearest tier's.
  const shape = tier ?? (size && !isCloudTierId(size) ? cloudShapeOfSizeId(size) : null);
  const words = shape ? `${tier && isCloudTierId(tier.id) ? tier.label : CLOUD_KIND_LABELS[shape.type]} · ${shape.cpu} CPU, ${shape.memoryGb} GB` : null;
  const note = cloud.sizeNote?.trim();
  return note ? (words ? `${words}. ${note}` : note) : words;
}

/**
 * The server started a default-size launch bigger (this repository's setup
 * needed it before) or moved it up since: the snapshot takes the computer's
 * real size, and why, and keeps the one first asked for. True when the size changed.
 */
export function takeCloudLaunchSize(snapshot: CloudChatLaunchSnapshot, server: CloudLaunchRecord): boolean {
  const { cloud } = snapshot;
  const shape = server.autoSizeShape;
  const asked = cloud.askedSize ?? { sizeId: cloud.sizeId, ...(cloud.shapeId ? { shapeId: cloud.shapeId } : {}) };
  if (shape) {
    if (shape.shapeId === cloud.shapeId) return false;
    cloud.askedSize = asked;
    cloud.sizeId = shape.sizeId;
    cloud.shapeId = shape.shapeId;
    cloud.sizeNote = shape.note;
    return true;
  }
  // A shape nobody moved it to (`shapeId` alone) is the one its request asked for; its `sizeId` is only the nearest tier.
  if (!server.sizeId || server.shapeId || (server.sizeId === cloud.sizeId && !cloud.shapeId)) return false;
  cloud.askedSize = asked;
  cloud.sizeId = server.sizeId;
  delete cloud.shapeId;
  cloud.sizeNote = server.autoSize ? cloudAutoSizeSentence(server.autoSize.why) : null;
  return true;
}

/**
 * The size setup moved the computer to that this card doesn't have yet, so
 * it is due a read from the server; null when it has it. The brain's stage names the size
 * (`autoSize`); an older brain only says it, in the exact words of the one
 * step it knew.
 */
export function setupSizePastCard(cloud: Pick<ChatLaunchCloudState, "sizeId" | "shapeId">, brain: Pick<ChatLaunchSnapshot, "stages">): string | null {
  const environment = brain.stages.find((stage) => stage.id === "environment");
  const to = environment?.autoSize?.to
    ?? (environment?.detail === cloudAutoSizeSentence("setup_memory") ? CLOUD_AUTO_SIZE.to : null);
  return to !== (cloud.shapeId ?? cloud.sizeId) ? to : null;
}

/** How often one size is asked for again: the brain sends many snapshots, and the server may not have it yet. */
const SIZE_READ_EVERY_MS = 60_000;

/** A read of the size setup moved the computer to: which size it was for, and when. */
export type SetupSizeRead = { to: string; at: number };

/** Whether that size is due a read now: at once for a new one, however soon it follows the last. */
export const setupSizeReadDue = (to: string, last: SetupSizeRead | null | undefined, now: number): boolean =>
  last?.to !== to || now - last.at >= SIZE_READ_EVERY_MS;

/** The computer's project is there once its clone is done (or the launch went on past it). */
export function isCloudLaunchCloned(server: CloudLaunchRecord): boolean {
  return server.state !== "joined" || server.stages.some((stage) => stage.id === "clone" && stage.status === "done");
}

const agentStatus = (server: CloudLaunchRecord) => server.stages.find((stage) => stage.id === "agent")?.status ?? "pending";

/**
 * The agent's step started, so it may have taken the prompt: no Retry, also on a computer that is there. The server's
 * Retry leaves such a launch as it is (`agentStartedIn` in launches.ts). `skipped` never ran: the launch was stopped there.
 */
export function cloudLaunchAgentBegan(server: CloudLaunchRecord): boolean {
  return !["pending", "skipped"].includes(agentStatus(server));
}

/** The agent took its first message: a computer that is deleted after that fails nothing (`endLaunchOfComputerStatement` in store.ts). */
export function cloudLaunchAgentStarted(server: CloudLaunchRecord): boolean {
  return server.state === "done" || ["done", "warning"].includes(agentStatus(server));
}

/**
 * The computer that the launch's lane was on last is deleted, whoever did it. A launch that the person cancelled is only
 * cancelled, although its computer went with it.
 */
export function cloudLaunchComputerGone(server: CloudLaunchRecord): boolean {
  return server.computerDeleted === true
    || (server.computerDeletedBy != null && (server.state !== "cancelled" || cloudLaunchAgentStarted(server)));
}

/**
 * What DAEX Cloud's answer about a launch means to an app that knows it on the computer `instanceId`. Nothing else ends
 * a launch: not a computer that is silent, nor one that a list leaves out.
 * - `goes_on`: no answer (`undefined`), or nothing ended.
 * - `elsewhere`: a Retry on another device gave it another computer, which is the one to follow.
 * - `unknown`: the server has no such launch any more (`null`: its record expired).
 * - `lane_deleted`: its computer is gone, and its agent had started or a person deleted the lane before that. Nothing failed.
 * - `cancelled`, `failed`: as the server says.
 */
export type CloudLaunchVerdict = "goes_on" | "elsewhere" | "unknown" | "lane_deleted" | "cancelled" | "failed";
export function cloudLaunchVerdict(server: CloudLaunchRecord | null | undefined, instanceId: string | null): CloudLaunchVerdict {
  if (server === undefined) return "goes_on";
  // A start that made no computer can have no launch there (a refusal keeps none).
  if (server === null) return instanceId ? "unknown" : "goes_on";
  const ended = server.state === "cancelled" || server.state === "failed";
  // A Retry that has no computer yet moved on too; one that ended without a computer only ended.
  if (instanceId && server.instanceId !== instanceId && (server.instanceId || !ended)) return "elsewhere";
  if (cloudLaunchComputerGone(server) && (server.state === "cancelled" || cloudLaunchAgentStarted(server))) return "lane_deleted";
  return ended ? server.state as "cancelled" | "failed" : "goes_on";
}

/**
 * Where the Retry of a failed launch goes, by the server's answer to it: every app reads the launch first.
 * - `follow`: it goes on (another device was first), or it ended: the card takes that answer, and nothing starts.
 * - `refused`: its agent may have taken the prompt, or the server has no such launch any more. No prompt runs twice.
 * - `computer`: it failed before its agent, and its computer is there and has the Retry.
 * - `server`: the server makes a new computer, or starts what it only has as a draft.
 */
export function cloudLaunchRetryRoute(server: CloudLaunchRecord | null, cloud: Pick<ChatLaunchCloudState, "instanceId" | "handedOff">): "follow" | "refused" | "computer" | "server" {
  const verdict = cloudLaunchVerdict(server, cloud.instanceId);
  if (verdict === "unknown") return "refused";
  if (!server || server.state === "draft") return "server";
  if (verdict !== "failed") return "follow";
  if (server.retainedCliSignIn || cloudLaunchAgentBegan(server)) return "refused";
  return cloud.handedOff && server.instanceId && !cloudLaunchComputerGone(server) ? "computer" : "server";
}

/** What an ended launch closes on the card: the way to a computer that is gone, and the Retry once its agent began. True when it changed the card. */
export function showCloudLaunchEndFacts(cloud: ChatLaunchCloudState, server: CloudLaunchRecord): boolean {
  const gone = cloudLaunchComputerGone(server);
  const retryRefused = server.state === "failed" && cloudLaunchAgentBegan(server);
  const by = server.computerDeletedBy ?? "other";
  const retained = !gone && !retryRefused && server.state === "failed" && server.instanceId
    && (!cloud.instanceId || cloud.instanceId === server.instanceId) ? server.retainedCliSignIn : undefined;
  const changed = JSON.stringify(cloud.retainedCliSignIn) !== JSON.stringify(retained)
    || Boolean(retained && (cloud.instanceId !== server.instanceId || (server.machineKey && cloud.machineKey !== server.machineKey)
      || cloud.cliSignInProvider !== retained.provider))
    || Boolean(cloud.signIn && (server.state === "failed" || server.state === "cancelled"));
  if (retained) {
    cloud.instanceId = server.instanceId;
    if (server.machineKey) cloud.machineKey = server.machineKey;
    cloud.cliSignInProvider = retained.provider;
    cloud.retainedCliSignIn = retained;
  } else delete cloud.retainedCliSignIn;
  if (server.state === "failed" || server.state === "cancelled") delete cloud.signIn;
  if (!changed && (cloud.computerGone ?? false) === gone && (!gone || cloud.computerDeletedBy === by) && (cloud.retryRefused ?? false) === retryRefused) return false;
  cloud.retryRefused = retryRefused;
  if (gone) Object.assign(cloud, { computerGone: true, computerDeletedBy: by });
  else {
    delete cloud.computerGone;
    delete cloud.computerDeletedBy;
  }
  return true;
}

/** The lane is there and its setup failed on the computer: the chat can start without it, unless it was stopped there. */
export function cloudLaunchSetupFailed(server: CloudLaunchRecord): boolean {
  return server.state === "failed" && agentStatus(server) === "pending"
    && server.stages.some((stage) => stage.id === "environment" && stage.status === "failed");
}

/** A pending CLI has no terminal id. Keep its setup card in Work through sign-in and recovery. */
export function isCloudCliSignInLaunch(snapshot: ChatLaunchSnapshot): boolean {
  const cloud = snapshot.cloud;
  if (snapshot.kind !== "cli" || !cloud?.instanceId || cloud.computerGone || cloud.retryRefused
    || snapshot.sessionId || snapshot.agentStarted || snapshot.orchestrationParentSessionId
    || snapshot.phase === "completed" || snapshot.phase === "cancelled") return false;
  const provider = cloud.retainedCliSignIn?.provider ?? cloud.signIn?.provider ?? cloud.cliSignInProvider ?? cloud.signedInProvider;
  return provider === "claude" || provider === "codex";
}

/** The launch waits in (or ended in) its provider sign-in step, which has no row of its own on the card. */
export function cloudLaunchOnSignIn(snapshot: CloudChatLaunchSnapshot, server: CloudLaunchRecord): boolean {
  return snapshot.cloud.signIn != null
    || server.stages.some((stage) => stage.id === SIGN_IN_STAGE_ID && (stage.status === "running" || stage.status === "failed"));
}

/** The sentence for a launch the server or its computer ended, from the computer's own words when it has them. */
export function cloudLaunchFailureSentence(server: CloudLaunchRecord): string {
  const said = (server.error ?? server.stages.find((stage) => stage.status === "failed")?.error ?? "The new computer couldn't start the lane.")
    .replace(/\s+/g, " ").trim();
  // A launch that ended in its sign-in step says whether its wait was charged (the server's `endNote`).
  return `${said.length > 400 ? `${said.slice(0, 399)}…` : said}${server.endNote ? ` ${server.endNote}` : ""}`;
}

/**
 * What the card offers beside the server's own sentence when a start was
 * refused: the limit card's ways out, or the GitHub page that fixes it (an
 * account whose GitHub sign-in can't read the repository).
 */
export function cloudLaunchRefusalOf(error: CloudApiError): { refusal: ChatLaunchCloudRefusal | null; fix: ChatLaunchCloudState["fix"] } {
  const refusal: ChatLaunchCloudRefusal | null = error.code === CLOUD_COMPUTER_LIMIT_CODE
    ? { code: CLOUD_COMPUTER_LIMIT_CODE, computerLimit: readCloudComputerLimitDetail(error.detail) }
    : error.code === CLOUD_OUTSIDE_AGENT_FREE_CODE ? { code: CLOUD_OUTSIDE_AGENT_FREE_CODE } : null;
  const detail = error.detail && typeof error.detail === "object" ? error.detail as { installUrl?: unknown; actionLabel?: unknown } : null;
  const url = typeof detail?.installUrl === "string" ? trustedGithubPageUrl(detail.installUrl) : null;
  const label = typeof detail?.actionLabel === "string" ? detail.actionLabel.trim() : "";
  return { refusal, fix: url ? { label: label || "Open on GitHub", url } : null };
}

/**
 * The launch as the server takes it: its facts, and the app's own args for a
 * computer that reads them. Null when even the lightest args are too big
 * (`CLOUD_LAUNCH_TOO_BIG_MESSAGE`): started from the facts alone, the chat
 * would lose its issue or run looser than the pick.
 */
export function cloudServerLaunchRequestOf(
  launch: Omit<ChatLaunchArgs, "cloud" | "priorStages">,
  snapshot: CloudChatLaunchSnapshot,
  options: {
    files: CloudLaunchAttachment[];
    madeBy: CloudServerLaunchRequest["madeBy"];
    /** Left out, the server chooses the update track. */
    channel?: CloudServerLaunchRequest["channel"];
    retry?: boolean;
  },
): CloudServerLaunchRequest | null {
  const create = launch.chat?.create;
  const { kind, cloud } = snapshot;
  const { files } = options;
  const appArgs = cloudLaunchAppArgs(launch, kind === "cli" ? files : undefined);
  if (!appArgs) return null;
  return {
    launchId: snapshot.launchId,
    ...(launch.checkoutMode ? { checkoutMode: launch.checkoutMode } : {}),
    // A CLI launch goes as the lane (`cli` stays in `launch.kind`): a server or computer before it runs the lane alone.
    kind: kind === "cli" ? "lane" : kind,
    sizeId: cloud.sizeId as CloudServerLaunchRequest["sizeId"],
    // A size with no tier, by its own id. One the launch moved itself up to (it has a `sizeNote`) is the server's to keep on a Retry.
    ...(cloud.os !== "mac" && cloud.shapeId && !cloud.sizeNote ? { shapeId: cloud.shapeId } : {}),
    // A Mac has one size: `sizeId` still goes (the server ignores it) and the choice is `picked`.
    ...(cloud.os === "mac" ? { os: "mac" as const } : cloud.sizeChoice ? { sizeChoice: cloud.sizeChoice } : {}),
    project: { origin: cloud.projectOrigin },
    lane: { id: snapshot.laneId, ...cloudLaunchLaneFields(snapshot.laneName, launch.laneConfig) },
    ...(kind === "cli" && launch.provider ? {
      cli: {
        provider: launch.provider,
        modelId: launch.modelId ?? launch.cli?.model ?? "",
        prompt: launch.prompt,
        messageId: snapshot.launchId,
        ...(files.length ? { attachments: files } : {}),
      },
    } : {}),
    ...(kind === "chat" && create && launch.chat
      ? {
        chat: {
          provider: create.provider,
          ...(create.credentialId === "default" ? { credentialId: "default" as const } : {}),
          ...(create.cloudKeyVersion !== undefined ? { expectedCloudKeyVersion: create.cloudKeyVersion } : {}),
          modelId: create.modelId ?? create.model,
          ...(create.reasoningEffort ? { effort: create.reasoningEffort } : {}),
          // From every access field, not the generic word alone: the computer writes this as the chat's mode.
          permissions: launchPermissionWord(create),
          ...(create.fastMode ? { fast: true } : {}),
          prompt: launch.chat.message.text,
          ...(files.length ? { attachments: files } : {}),
        },
      }
      : {}),
    madeBy: options.madeBy,
    ...(options.channel ? { channel: options.channel } : {}),
    launch: appArgs,
    ...(options.retry ? { retry: true } : {}),
  };
}

/**
 * What the join row says while the computer waits for an approval, for an app
 * that can approve it itself. `url: null` offers no link and no button. Null:
 * the person approves it, in the card's own words.
 */
type CloudLaunchApprovalWords = (approval: NonNullable<CloudLaunchRecord["approval"]>) => { detail: string | null; url: string | null } | null;

/** What one read of the server's record moved on the card. */
type CloudLaunchShown = {
  changed: boolean;
  /** Worth writing down: a row settled, or the chat's model moved. A row that started or a sign-in link is not. */
  settled: boolean;
  /** The computer's rows that finished with this read, for the host's log. */
  finished: ChatLaunchCloudStageId[];
};

/**
 * The server's rows on the card: what the computer reported, else what the
 * launch's state says. Past the clone, the computer's brain reports its own
 * rows (fetch, checkout, environment, agent) here too, so the card moves
 * while this app still connects and finds the launch there. The brain's
 * snapshot at the hand-off replaces them all; it is never behind what it
 * reported, so no row goes back. Mutates the snapshot.
 */
export function showCloudLaunchRecord(
  snapshot: CloudChatLaunchSnapshot,
  server: CloudLaunchRecord,
  words: { computerName: string; computer: string | null; approval?: CloudLaunchApprovalWords },
  nowIso: () => string,
): CloudLaunchShown {
  const shown: CloudLaunchShown = { changed: false, settled: false, finished: [] };
  const { cloud } = snapshot;
  const reported = new Map<string, CloudLaunchStage>(server.stages.map((stage) => [stage.id, stage]));
  const show = (id: ChatLaunchStageId, status: ChatLaunchStageStatus, detail: string | null, error: string | null = null) => {
    const row = stageOf(snapshot, id);
    if (!row) return;
    if (row.status === status && (row.detail ?? null) === detail && (row.error ?? null) === error) return;
    if (row.status !== status) {
      // A row the 3 s read never saw running starts where the last row that ran ended, not now (0 s).
      // A skipped row never ran, so it takes no time from the ones around it.
      const unseen = row.status === "pending" && status !== "running" && status !== "skipped";
      const before = unseen ? snapshot.stages.slice(0, snapshot.stages.indexOf(row)).reverse().find((stage) => stage.endedAt) : null;
      const startedAt = before ? { startedAt: before.endedAt } : {};
      setChatLaunchStage(snapshot, id, status, nowIso(), { detail, error, ...startedAt });
      if (status === "done" && isChatLaunchCloudStageId(id)) shown.finished.push(id);
    } else {
      row.detail = detail;
      row.error = error;
    }
    shown.changed = true;
    if (status !== "running") shown.settled = true;
  };
  /** One cloud fact of the card, present only while it has a value. */
  const fact = <K extends "cliSignInProvider" | "computerInUse" | "snapshot" | "signIn" | "claudeSignedIn" | "signedInProvider" | "approvalUrl">(key: K, value: ChatLaunchCloudState[K] | null) => {
    if (JSON.stringify(cloud[key] ?? null) === JSON.stringify(value)) return;
    if (value == null) delete cloud[key];
    else cloud[key] = value;
    shown.changed = true;
  };

  const state = server.state;
  // Someone used the computer meanwhile (a terminal, another chat): the card's Cancel says that work goes too.
  fact("computerInUse", server.computerInUse === true ? true : null);
  if (snapshot.kind === "cli") {
    if (state === "failed" || state === "cancelled") {
      if (showCloudLaunchEndFacts(cloud, server)) shown.changed = shown.settled = true;
    } else if (cloud.retainedCliSignIn) {
      delete cloud.retainedCliSignIn;
      shown.changed = true;
    }
    const provider = server.retainedCliSignIn?.provider ?? server.request?.cli?.provider ?? server.signIn?.provider;
    const login = reported.get(SIGN_IN_STAGE_ID);
    if ((provider === "claude" || provider === "codex") && (server.signIn || login?.status === "failed"
      || login?.status === "running" || (state === "failed" && server.endNote && server.computerInUse))) {
      fact("cliSignInProvider", provider);
    } else if (server.instanceId !== cloud.instanceId || state === "making") {
      fact("cliSignInProvider", null);
    }
  }
  fact("snapshot", server.snapshot ?? null);
  // The person switched the chat's model/provider in its sign-in step: the launch shows the model that answers.
  // Only the shown model: a Retry still sends the first choice, and the server keeps the move.
  const movedTo = server.request?.chat?.modelId ?? server.request?.cli?.modelId;
  if (movedTo && snapshot.modelId !== movedTo) {
    snapshot.modelId = movedTo;
    shown.changed = true;
    shown.settled = true;
  }
  const computerMade = Boolean(server.instanceId) && state !== "making";
  // A Mac waits in the server's queue, then starts: the row says the server's sentence while it does.
  const macWaiting = !computerMade && server.os === "mac" ? server.mac?.message?.trim() || null : null;
  show("computer", computerMade ? "done" : "running", macWaiting ?? words.computer);
  if (!computerMade) {
    fact("approvalUrl", null);
    return shown;
  }
  // Waiting on a sign-in comes after the join: the computer is in the account already.
  const joined = state === "joined" || state === "waiting_for_sign_in" || state === "running" || state === "done" || reported.get("join")?.status === "done";
  if (!joined) {
    const approval = state === "needs_approval" ? server.approval : null;
    const said = !approval ? null : words.approval?.(approval) ?? {
      detail: `Approve "${words.computerName}" joining your account: open ${approval.url} on your phone or in a browser signed in to ${BRAND.NAME}.`,
      url: approval.url,
    };
    fact("approvalUrl", said?.url || null);
    show("join", "running", said?.detail ?? null);
    return shown;
  }
  fact("approvalUrl", null);
  show("join", "done", null);
  const clone = reported.get("clone");
  show("clone", clone?.status === "done" ? "done" : "running", repositoryLabel(clone?.detail?.trim() || cloud.projectOrigin));
  // The computer waits for the chat's provider sign-in: the card shows the link and code.
  const waiting = state === "waiting_for_sign_in" ? server.signIn ?? null : null;
  const login = reported.get(SIGN_IN_STAGE_ID);
  const doneLogin = !waiting && login?.status === "done" ? login.detail?.trim().toLowerCase() : null;
  const signedInProvider = doneLogin === "codex" ? "codex" : doneLogin === "claude" ? "claude" : null;
  fact("claudeSignedIn", signedInProvider === "claude" ? true : null);
  fact("signedInProvider", signedInProvider);
  fact("signIn", waiting
    ? {
      kind: waiting.kind,
      ...(waiting.providerInstanceId ? { providerInstanceId: waiting.providerInstanceId } : {}),
      label: waiting.label,
      url: waiting.url,
      userCode: waiting.userCode,
      reason: waiting.reason,
      jobId: waiting.jobId ?? null,
      needsPastedCode: waiting.needsPastedCode === true,
      provider: waiting.provider ?? null,
      expiresAt: waiting.expiresAt ?? null,
      freeModel: waiting.freeModel ?? null,
      ownComputer: waiting.ownComputer === true,
      charge: waiting.charge ?? null,
    }
    : null);
  // The brain's rows show once its launch reports them (it lists every row it has).
  if (clone?.status !== "done" || !CLOUD_LAUNCH_BRAIN_STAGE_IDS.some((id) => reported.has(id))) return shown;
  for (const id of CLOUD_LAUNCH_BRAIN_STAGE_IDS) {
    const row = stageOf(snapshot, id);
    if (!row) continue;
    const stage = reported.get(id);
    // A row this app guessed that the brain doesn't have (no fetch after a fresh clone, no environment for this lane): it goes.
    if (!stage) {
      if (row.status === "pending") {
        snapshot.stages = snapshot.stages.filter((entry) => entry !== row);
        shown.changed = true;
        shown.settled = true;
      }
      continue;
    }
    if (!STAGE_STATUSES.has(stage.status)) continue;
    const status = stage.status as ChatLaunchStageStatus;
    // Never back: a row shown finished stays so until the hand-off's snapshot.
    if (isFinishedStage(row) && !isFinishedStage({ status })) continue;
    const failure = stage.status === "failed" || stage.status === "warning" ? stage.error?.trim() || null : null;
    show(id, status, stage.detail?.trim() || null, failure);
  }
  return shown;
}

/**
 * The computer's own snapshot of the launch, served as this app's: its
 * sequence above the local one, the `cloud` block on it, and what an older
 * DAEX on that computer drops put back. `sequenceBase` is the local sequence
 * at the hand-off; `stillHere` are the messages that wait in this app.
 */
export function adoptBrainLaunchSnapshot(
  local: CloudChatLaunchSnapshot,
  brain: ChatLaunchSnapshot,
  options: { sequenceBase: number; stillHere: ChatLaunchSnapshot["queuedMessages"] },
): CloudChatLaunchSnapshot {
  const next = structuredClone(brain);
  // An older ADE on the computer drops `priorStages`. Keep this launch's own
  // rows first, so the card never loses the steps that already ran here.
  if (!next.stages.some((stage) => isChatLaunchCloudStageId(stage.id))) {
    next.stages = [...structuredClone(local.stages.filter((stage) => isChatLaunchCloudStageId(stage.id))), ...next.stages];
  }
  // An older ADE on the computer drops the opening message's issues: keep this launch's.
  const contextAttachments = next.prompt.contextAttachments ?? local.prompt.contextAttachments;
  // An older ADE on the computer has no workGroup or lead on its launch snapshot: keep this launch's.
  const workGroup = next.workGroup !== undefined ? next.workGroup : local.workGroup;
  const lead = next.lead !== undefined ? next.lead : local.lead;
  // Nor whose chat this is. The parent goes with its kind, so both come from one side.
  const lineage = next.orchestrationParentSessionId !== undefined ? next : local;
  const agent = next.stages.find((stage) => stage.id === "agent")?.status ?? "pending";
  // The computer's own word, as the server's (`cloudLaunchAgentBegan`): no Retry once the agent may have the prompt.
  const retryRefused = next.phase === "failed" && agent !== "pending" && agent !== "skipped";
  return {
    ...next,
    ...(lineage.orchestrationParentSessionId !== undefined
      ? { orchestrationParentSessionId: lineage.orchestrationParentSessionId, spawnKind: lineage.spawnKind ?? null }
      : {}),
    prompt: { ...next.prompt, ...(contextAttachments?.length ? { contextAttachments } : {}) },
    ...(workGroup !== undefined ? { workGroup } : {}),
    ...(lead !== undefined ? { lead } : {}),
    // An older ADE on the computer has no picked settings to show: keep this launch's.
    chatSettings: next.chatSettings ?? local.chatSettings ?? null,
    sequence: Math.max(local.sequence, options.sequenceBase + brain.sequence),
    queuedMessages: [...next.queuedMessages, ...options.stillHere],
    cloud: { ...local.cloud, handedOff: true, checking: false, retryRefused },
  };
}
