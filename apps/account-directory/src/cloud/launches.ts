import { providerPlanSwitchOn } from "../../../desktop/src/shared/providerPlans";
import { cliOnlySubscriptionSentence, cloudLaunchIsUnattended, unattendedCloudCliRefusal } from "../../../desktop/src/shared/cloudSignIns";
import { allowsAutomaticCloudKey, cloudLaunchConnection, cloudConnectionPreset, hasCloudConnection, needsCloudConsoleKey, CLOUD_CONNECTION_MISMATCH, type CloudConnectionRoute } from "../../../desktop/src/shared/cloudConnectionRoute";
import { isConnectionRoute } from "../../../desktop/src/shared/connectionRoute";
import { validConnectionModel } from "../../../desktop/src/shared/apiConnections";
import { GIT_ORIGIN } from "../artifacts/contract";
import { mintDeviceApprovalLink } from "../deviceAppApproval";
import { requestMachineKey } from "../machineGrants";
import { reportOperationalFailure } from "../operationalFailures";
import { expectCloudComputerSignIn } from "../newDeviceEmail";
import { unsettledPhoneMilli } from "./credits";
import { cachedHmacSha256Key } from "./seal";
import { findByUserCode, normalizeUserCode, resolveDeviceRequestOptions } from "../deviceAuthorization";
import { constantTimeEqual, sha256Hex } from "../../../worker-common/src/crypto";
import { ADE_FREE_MODELS_CHAT_ONLY_MESSAGE, adeFreeModelByAlias, adeFreeModelById, callerKnowsAdeFreeModel, isAdeFreeModelId } from "../../../desktop/src/shared/adeFreeModels";
import { isFreeModelId } from "../../../desktop/src/shared/freeModels";
import { FREE_MODEL_FALLBACK_DEFAULT_ID, getModelById } from "../../../desktop/src/shared/modelRegistry";
import { noteFreeModelLaunch } from "./freeModels";
import { noteUsed } from "./timerIdle";
import { captureCloudWork, captureCloudSignInStep, type CloudSignInStep, type CloudWaitUntil } from "./analytics";
import { chargeSignInWait, openSignInFreeWait, signInChargeOf, signInChargedEndNoteOf, signInClientOf, signInEndNoteOf } from "./signInWait";
import { trustedHttpsOrigin } from "../trustedOrigin";
import {
  CLOUD_AUTO_SIZE,
  CLOUD_CONNECTION_FEATURE,
  isCloudKeyVersion,
  CLOUD_AUTO_SIZE_MEMORY_MS,
  CLOUD_AUTO_SIZE_STEPS,
  CLOUD_CLI_CLAIM_HEADER,
  CLOUD_INSTANCE_HEADER,
  CLOUD_LANE_METADATA,
  CLOUD_LAUNCH_ENV,
  CLOUD_REPO_SNAPSHOT_METADATA,
  CLOUD_SNAPSHOT_ENV,
  snapshotInfoFor,
  type CloudLaunchSnapshotInfo,
  CLOUD_KNOWN_FREE_MODELS_QUERY,
  CLOUD_LAUNCH_ANTIGRAVITY_REMOTE_QUERY,
  CLOUD_LAUNCH_CODEX_TERMINAL_QUERY,
  CLOUD_LAUNCH_ZEN_QUERY,
  CLOUD_LAUNCH_JOIN_TTL_MS,
  CLOUD_MAC_QUEUE_JOIN_GRACE_MS,
  CLOUD_LAUNCH_MAX_ARGS_BYTES,
  CLOUD_LAUNCH_MAX_FILE_BYTES,
  CLOUD_LAUNCH_MAX_FILES,
  CLOUD_LAUNCH_MAX_PROMPT_CHARS,
  CLOUD_LAUNCH_MAX_STAGES,
  CLOUD_LAUNCH_METADATA,
  CLOUD_LAUNCH_RECORD_TTL_MS,
  CLOUD_LAUNCH_COMPUTER_STOPPED,
  CLOUD_MAC_START_FAILED_SENTENCES,
  CLOUD_LAUNCH_OUT_OF_CREDITS,
  CLOUD_LAUNCH_OUT_OF_CREDITS_WAY_OUT,
  CLOUD_LAUNCH_COMPUTER_KEPT,
  CLOUD_LAUNCH_CANCEL_COMPUTER_QUERY,
  CLOUD_LAUNCH_CANCELLED_COMPUTER_KEPT,
  CLOUD_COMPUTER_DELETE_OWED_CODE,
  CLOUD_LAUNCH_DELETE_OWED,
  CLOUD_LAUNCH_SIGN_IN_INTERRUPTED,
  CLOUD_LAUNCH_SIGN_IN_TIMED_OUT,
  CLOUD_LAUNCH_SIGN_IN_TIMED_OUT_KEPT,
  LEGACY_CLOUD_LAUNCH_SIGN_IN_TIMED_OUT,
  CLOUD_SIGN_IN_END_GRACE_MS,
  CLOUD_MODEL_ID as MODEL_ID,
  CLOUD_PATHS,
  cloudAutoSizeSentence,
  cloudAutoSizeStepTo,
  cloudShapeHolds,
  cloudShapeLacksKind,
  type CloudAutoSizeRefusal,
  type CloudAutoSizeStep,
  type CloudFreeModelsState,
  type CloudLaunchAttachment,
  type CloudLaunchList,
  type CloudLaunchRecord,
  type CloudLaunchSignIn,
  type CloudLaunchSummary,
  type CloudLaunchStage,
  type CloudLaunchSizeChoice,
  type CloudLaunchStageStatus,
  type CloudLaunchState,
  type CloudMachineLaunchFacts,
  type CloudBotLaunchFacts,
  type CloudRunnerLaunchFacts,
  type CloudComputerOs,
  type CloudInstance,
  CLOUD_BOT_HAS_COMPUTER_CODE,
  CLOUD_BOT_HOME_ENV,
  CLOUD_BOT_LAUNCH_MIN_VERSION_SETTING,
  CLOUD_BOT_LAUNCH_UNAVAILABLE_CODE,
  CLOUD_RUNNER_ENV,
  CLOUD_RUNNER_HAS_COMPUTER_CODE,
  type CloudServerLaunchRequest,
  type CloudTierId,
  type CloudUpdateChannel,
  CLOUD_REMOTE_SIGN_IN_KINDS,
  cloudLaneColorOf,
  cloudRemoteSignInOf,
} from "./contract";
import { ROW_ID, UNREADABLE_REQUEST_MESSAGE, UUID_PATTERN, badRequest, clippedText, fail, githubOriginOf, launchOriginOf, json, readJson, shortString, tooManyRequests } from "./http";
export { githubOriginOf, launchOriginOf };
import { cloneOriginOf, hostedRepoGuard, projectKeysOf } from "./repositoryAddresses";
import { LEGACY_SIZE_MESSAGE, WAKE_PORT, askedSize, cloudSizeFor, cloudSizeForTier, isLegacySize, isRestingStatus, launchSizeFields, launchSizeOf, sizeFactsOf, sizeKeyOf, sizeOfKey, type CloudSize } from "./plans";
import { type FirstMessageProof, proofIds } from "./adProof";
import { CloudProviderError, TRY_AGAIN_CODE, isNoRoomError, type CloudProvider } from "./provider";
import { requestNetwork } from "./sponsoredConsent";
import { noteComputerJoin, smallUsesNoHours } from "./sponsoredSmall";
import { adCopyPlace, freeSmallWayOut, releaseFirstProof } from "./adPrice";
import type { GravityEnv } from "./gravity";
import { ACCOUNT_BLOCKED_MESSAGE } from "./blocks";
import { freePlanGithubOf } from "./freePlanGithub";
import { FILE_ID, handleGetFile, handlePutFile, r2KeyOf, r2PrefixOf } from "./launchFiles";
import { LAUNCH_AGENT_STAGE, launchComputerInUse } from "./launchComputerUse";
import {
  boughtPlanIdOf,
  linkAdoptedLaunchStatement,
  LAUNCH_COMPUTER_DELETED,
  deletedByPerson,
  LAUNCH_ENDED_WITH_COMPUTER,
  LEGACY_LAUNCH_COMPUTER_DELETED,
  PENDING_TIMEOUT_MS,
  deleteComputer,
  endFreeWindow,
  hasNoFreePlan,
  isOutOfHoursFor,
  listComputers,
  liveUsedMilli,
  loadAccount,
  logCloud,
  ownedComputer,
  parseJsonColumn,
  readSetting,
  reportCloudFailure,
  stripeRules,
  takeRequest,
  type CloudEnv,
  type ComputerRow,
} from "./store";
import { deleteThroughGate, passOwedDelete } from "./deleteGate";
import { createAnswerOf, type CreateComputerExtras, type CreateComputerOutcome } from "./createOutcome";
import { accountOnBeta, channelTemplate, launchChannel, readUpdateChannel, readUpdateTargets } from "./updates";
import { repoSnapshotsEnabled, resolveLaunchSnapshot } from "./repoSnapshots";
import { withMacWaits } from "./macWaits";
import { MAC_DELETE_FAILED_CODE, MAC_SIZE, isMacRow, macStateForClient, macsStoppedByPerson } from "./macProvider";
import { finishAfterSteps, markSql, runAfterSteps, setMarkFacts, type AfterSteps } from "./computerDeleteAfter";
import { providerCodeOf, tryOwedDelete, type DeleteOwed } from "./owedDeletes";
import { macReaches } from "./macSwitch";
import type { CloudLaneFacts } from "./lanesWithoutComputer";
import type { ServerGitCheck } from "./accountVault";
// A cycle (chatMessages imports this file); only called at request time.
import { carryLaunchMessagesToChat } from "./chatMessages";
import { computersSigningIn, finishComputerSignIn, readComputerSignIn } from "./computerSignIn";
import { liveBotComputer } from "./botComputers";
import { deleteClaimCutoff, notDeletingSql, notInJobSql, notInMoveSql } from "./jobs";
import { chatHasOwnCloudComputer, isBorrowedBy, liveRunnerComputerForOwner, runnerSizeName, type CloudRunnerFacts } from "./runnerComputers";
import { runnerMembershipMatchesLane } from "./runnerMembership";
import { RUNNER_MOVE_BUSY_MESSAGE, runnerNotFencedSql, runnerOwnerFenced } from "./runnerMoveFence";
import { refuseUpstreamRetry } from "./upstream";
import { BRAND } from "../../../desktop/src/shared/brand";
import { accountRepoScopeKey } from "../../../desktop/src/shared/accountSettingsScope";
import { isBotId } from "../../../desktop/src/shared/types/bots";
import {
  LAUNCH_MESSAGE_ID,
  accountLaunchMessagesStatement,
  dropFirstMessageStatement,
  expiredLaunchMessagesStatement,
  failQueuedMessagesStatement,
  firstMessageDeliveredStatement,
  chatMessagesDeliveredStatement,
  firstMessageStatement,
  hasBoundLaunchPrompt,
  refusedStartMessagesStatement,
  routeLaunchMessages,
} from "./launchMessages";

/**
 * The server launcher (docs/features/ade-cloud/README.md, "A new lane with no
 * computer of your own"; this package's README, "Launches from the web and
 * the phone"): every lane on a new computer of its own. An ADE app or CLI sends it and then
 * follows the computer's own launch (`cloudLaneLaunchService.ts`); a caller
 * with no computer (the web, the phone, an automation on ADE Cloud) reads
 * the record here.
 *
 * The new computer drives its own launch. The server never runs a long step:
 * it makes the computer (the one create path, `createComputer`), keeps the
 * launch's facts, checks a one-time join code, mints the sign-in link and
 * records progress.
 *
 * The join code is the only secret and the only proof: in the computer's env
 * only, 30 minutes, and minting a link only for the launch's account. The
 * `x-ade-instance` header and the provider's metadata name the launch's
 * computer; they prove nothing about who calls. The code is
 * HMAC(`CLOUD_LAUNCH_JOIN_KEY`, launch id and a random salt), so a start
 * retried after a lost create answer puts the same code in the same
 * computer's env; the server keeps the salt and the code's SHA-256, never
 * the code. The first join spends it. While the launch is still joining and
 * the sign-in it named was not approved, the code may join again (a brain
 * that restarted mid-sign-in, or a join whose answer was lost), at most
 * `MAX_REJOINS` times: each join names a fresh device sign-in.
 */

/**
 * `retrying`: a Retry holds the launch while it deletes the failed computer
 * (`restartFailedLaunch`). Never shown: the record reads `making` with no
 * computer. Starts answer it as it is, and the old computer's reports and
 * joins are refused.
 */
type LaunchRowState = CloudLaunchState | "retrying";

export type LaunchRow = {
  launch_id: string;
  user_id: string;
  state: LaunchRowState;
  kind: string | null;
  size_id: string | null;
  /** `CloudLaunchAutoSize["why"]` once the computer is bigger than the size asked for (migration 0036). */
  auto_size: string | null;
  project_origin: string | null;
  lane_id: string | null;
  lane_name: string | null;
  request_json: string | null;
  instance_id: string | null;
  join_salt: string | null;
  join_hash: string | null;
  join_expires_at: number | null;
  join_used_at: number | null;
  join_rejoins: number;
  join_user_code: string | null;
  approval_url: string | null;
  stages_json: string | null;
  error: string | null;
  /** Migration 0039: the saved chat this launch continues (`continueChat`). */
  continue_machine_key?: string | null;
  continue_chat_id?: string | null;
  session_id: string | null;
  /** While `waiting_for_sign_in`: CloudLaunchSignIn as JSON (migration 0038). */
  sign_in_json: string | null;
  /** Migration 0076 (`signInWait.ts`): the sign-in wait's free window, when it opened, and when it was charged after all. */
  sign_in_free_at?: number | null;
  sign_in_free_opened_at?: number | null;
  sign_in_charged_at?: number | null;
  sign_in_used_at?: number | null;
  /** Migration 0083: someone used its computer before its chat started (`launchComputerInUse`). */
  computer_used_at?: number | null;
  /** Migration 0096: the bot a `bot` launch is for (one live launch per bot). */
  bot_id?: string | null;
  /** Migration 0135: the local chat actor a `runner` launch is for. */
  runner_chat_id?: string | null;
  /** Migration 0167: the lane owning a `runner` launch; null for a legacy chat-owned runner. */
  runner_lane_id?: string | null;
  /** Migration 0106: `CloudLaunchSnapshotInfo` as JSON (used/eligible/buildQueued). */
  snapshot_info_json?: string | null;
  created_at: number;
  updated_at: number;
  expires_at: number;
};

export type LaunchRouteDeps = {
  provider: CloudProvider | null;
  now: number;
  createComputer: (userId: string, provider: CloudProvider, extras: CreateComputerExtras) => Promise<CreateComputerOutcome>;
  /** Best-effort adoption of a `making` launch whose create timed out at the upstream proxy. Returns the adopted instance, if any. */
  adoptMakingLaunch?: (launchId: string) => Promise<Pick<CloudInstance, "id" | "metadata" | "os"> | null>;
  /**
   * C4 on the server: refuses a start for a repository a new computer couldn't
   * clone (`serverGitCheck`). Left out, nothing is checked (an automation's run
   * checked what it could when its rule was registered).
   */
  gitCheck?: (origin: string) => Promise<ServerGitCheck>;
  /**
   * The owner's kill switch and the account's hourly launch limit, asked only
   * for a launch that makes a new computer (never a replay of one). Left out
   * (an automation's run), only the create's own checks run.
   */
  refuseNewLaunch?: () => Promise<Response | null>;
  /**
   * The plan's limits on computers and on Free's disk, asked before a Retry
   * that keeps its used computer and makes a new one beside it. Left out: the
   * create's own check refuses.
   */
  planLimitRefusal?: (isMac: boolean) => Promise<Response | null>;
  /** Told after the computer wrote progress or the launch was cancelled (an automation's run follows its launch). */
  onProgress?: (record: CloudLaunchRecord) => Promise<void>;
  /**
   * What a waiting launch's step shows that only the account knows (DAEX Free
   * Models reach it; it has a computer of its own), read once per request when
   * a launch waits. Left out: neither shows.
   */
  signInExtras?: () => Promise<SignInExtras>;
  /** Whether DAEX Free Models can run this account's chat now, for `POST .../free-model`. Left out: refused. */
  freeModelGate?: () => Promise<FreeModelGate>;
  /**
   * The caller knows OpenCode Zen's free model at the sign-in step
   * (`CLOUD_LAUNCH_ZEN_QUERY`, set by `routeLaunches`). Left out (an app
   * released before it, any other caller): the step offers a DAEX Free Model
   * or nothing, and the move never goes to Zen.
   */
  zenFreeModel?: boolean;
  /**
   * The caller knows Codex's private terminal sign-in sheet
   * (`CLOUD_LAUNCH_CODEX_TERMINAL_QUERY`, set by `routeLaunches`). Left out
   * (an older app): a Codex `kind: "terminal"` sign-in is returned as
   * `kind: "desktop"` so older apps never open a hardcoded Claude sheet.
   */
  codexTerminal?: boolean;
  antigravityRemote?: boolean;
  /** Account routes can check key eligibility without starting a computer. */
  cloudKeyVersion?: (provider: "claude" | "codex" | "antigravity" | "grok", explicit: boolean) => Promise<string | undefined>;
  cloudNativeKeyAllowed?: (provider: "claude" | "codex" | "antigravity" | "grok", version: string, explicit: boolean) => Promise<boolean>;
  cloudConnectionAvailable?: (route: CloudConnectionRoute, mode: "chat" | "cli", continuing: boolean) => Promise<boolean>;
  /** The request's own `waitUntil`, for the step's events. */
  waitUntil?: CloudWaitUntil;
  /**
   * Called once a cold eligible Linux launch reaches `state: "done"` (after repo
   * clone + dependency setup finished) to enqueue the async fork->scrub->snapshot build.
   */
  onSnapshotReadyToBuild?: (args: { userId: string; instanceId: string; repoOrigin: string; setupKey: string; now: number }) => Promise<void>;
  /**
   * Wakes an existing resting computer for a bot launch under the normal wake
   * rules (credits, awake cap, idle delete, signed-out). Null on wake; else the
   * refusal response.
   */
  wakeComputer?: (
    computer: ComputerRow,
    options?: { adProof?: { chatId: string; messageId: string }; origin?: "person" | "bot" },
  ) => Promise<Response | null>;
};

const UUID = UUID_PATTERN;
/** `AgentChatPermissionMode` (the desktop's chat types): the modes a chat on the computer accepts. */
const CHAT_PERMISSION_MODES: ReadonlySet<string> = new Set(["default", "auto", "plan", "edit", "full-auto", "config-toml"]);
const STAGE_ID = /^[a-z][a-z0-9_-]{0,39}$/;
const STAGE_STATUSES: ReadonlySet<CloudLaunchStageStatus> = new Set(["pending", "running", "done", "failed", "skipped", "warning"]);
/** Branch names: what git allows that is safe to carry, at a sane length. */
const BRANCH = /^[A-Za-z0-9._/@+-]{1,250}$/;
const utf8 = new TextEncoder();
/** A value's JSON size in bytes (UTF-8), the unit of `CLOUD_LAUNCH_MAX_ARGS_BYTES`; a string's length counts UTF-16 units. */
const jsonBytes = (value: unknown): number => utf8.encode(JSON.stringify(value)).byteLength;

const NOT_FOUND = "DAEX Cloud has no such launch.";
const notFound = () => fail("not_found", NOT_FOUND, 404);
const JOIN_REFUSED = "This computer can't join with that code.";
/** What a launch that never signed its computer in shows once its join window closed. */
const JOIN_NEVER_FINISHED = "The new computer couldn't sign in.";
/** A launch whose computer is a cloud Mac. */
const isMacLaunch = (row: Pick<LaunchRow, "request_json">): boolean => row.request_json?.includes('"os":"mac"') === true;
/** What a Mac launch shows when DAEX failed to start on its Mac at every try (`bootFailed` in macProvider.ts). */
const MAC_BOOT_NEVER_FINISHED = "DAEX didn't start on this Mac. Retry to start the lane on a new Mac.";

/**
 * A Mac whose DAEX failed to start at every try was stopped: its launch, still waiting for the join, fails now with
 * what to do, rather than at the end of its join window. The cron deletes its computer (the failed launches below),
 * so Retry makes a new one and the plan's computer slot is free meanwhile.
 */
export async function failMacLaunchAtBootCap(env: CloudEnv, instanceId: string, now: number): Promise<void> {
  const failed = await env.DB.prepare(`
    update cloud_launches set state = 'failed', error = ?, approval_url = null, updated_at = ?
    where instance_id = ? and state in ('making', 'joining', 'needs_approval')
  `).bind(MAC_BOOT_NEVER_FINISHED, now, instanceId).run();
  if ((failed.meta?.changes ?? 0) > 0) logCloud("cloud.launch_mac_boot_failed", { instanceId });
}
/** How often a spent join code may join again: a brain whose earlier sign-in didn't finish, never a link mint without end. */
const MAX_REJOINS = 5;
/** What a person's start shows when nothing was made for it (`failUnjoinedLaunches`); Retry starts it again under the same id. */
const LAUNCH_MADE_NOTHING = "DAEX Cloud couldn't make this lane's computer. Try again.";
const BOT_LAUNCH_MADE_NOTHING = `DAEX Cloud couldn't make this ${BRAND.BOT_NOUN}'s computer. Try again.`;
/** The computer joined before its launch's create finished: it asks again in a moment. */
const joinNotReady = () => fail("join_not_ready", "The computer is still being set up.", 409);
/** The stages before which a cancel still deletes the computer: nothing of the agent ran yet. */
const AGENT_STAGE = LAUNCH_AGENT_STAGE;
/** The error of a launch whose computer went away while its agent started: the first message may have reached it. */
const COMPUTER_DELETED_AT_AGENT_START = `This launch's ${BRAND.CLOUD_NAME} computer was deleted while its agent started. Check the chat, and send the prompt again if it isn't there.`;

/** `/cloud/launches/<id>/<action>/<rest...>`, or null for any other path. */
export function launchRouteOf(path: string): { launchId: string; action: string | undefined; rest: string[] } | null {
  if (!path.startsWith(`${CLOUD_PATHS.launches}/`)) return null;
  const [launchId = "", action, ...rest] = path.slice(CLOUD_PATHS.launches.length + 1).split("/");
  return { launchId: launchId.toLowerCase(), action, rest };
}

/** The join is the one launch route with no account token: the computer has none yet. */
export function isLaunchJoinRequest(path: string, method: string): boolean {
  const route = launchRouteOf(path);
  return method === "POST" && route?.action === "join" && route.rest.length === 0;
}

const base64Url = (bytes: Uint8Array): string =>
  btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

/** 16 random bytes: the launch's join salt, kept in its row from the first start. */
const newJoinSalt = (): string => base64Url(crypto.getRandomValues(new Uint8Array(16)));

/**
 * The computer's join code: HMAC-SHA256(`CLOUD_LAUNCH_JOIN_KEY`, launch id and
 * salt), base64url. A retried start works it out again from the kept salt, so
 * the computer an earlier attempt made (adopted by the create's replay) holds
 * the code the row's hash matches. Null when the key isn't set.
 */
const joinKeyEncoder = new TextEncoder();

async function joinCodeOf(env: CloudEnv, launchId: string, salt: string): Promise<string | null> {
  const secret = env.CLOUD_LAUNCH_JOIN_KEY?.trim();
  if (!secret) return null;
  const key = await cachedHmacSha256Key(secret);
  return base64Url(new Uint8Array(await crypto.subtle.sign("HMAC", key, joinKeyEncoder.encode(`ade-cloud-launch-join:v1:${launchId}:${salt}`))));
}

/** A new lane's name from the first message: its first line, a few words. The computer renames it (`autoName`). */
function laneNameFromPrompt(chat: unknown): string {
  const prompt = chat && typeof chat === "object" ? (chat as Record<string, unknown>).prompt : null;
  const line = typeof prompt === "string" ? prompt.replace(/[\u0000-\u001f]/g, " ").trim().split(/\s+/).slice(0, 8).join(" ") : "";
  return (line.length > 60 ? `${line.slice(0, 59).trimEnd()}…` : line) || "New lane";
}

/**
 * All uploaded file attachments named by a launch request: `chat.attachments`
 * for chat launches, or `launch.cloudUploadedFiles` for CLI-mode launches
 * (which travel with `kind: "lane"` and no `chat`).
 */
export function launchAttachmentsOf(request: Pick<CloudServerLaunchRequest, "chat" | "cli" | "launch"> | null | undefined): CloudLaunchAttachment[] {
  if (!request) return [];
  if (request.chat?.attachments?.length) return request.chat.attachments;
  if (request.cli?.attachments?.length) return request.cli.attachments;
  const raw = request.launch && typeof request.launch === "object"
    ? (request.launch as Record<string, unknown>).cloudUploadedFiles
    : undefined;
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const parsed = parseAttachments(raw);
  return typeof parsed === "string" ? [] : parsed;
}

export function parseAttachments(value: unknown): CloudLaunchAttachment[] | string {
  if (value === undefined || value === null) return [];
  if (!Array.isArray(value) || value.length > CLOUD_LAUNCH_MAX_FILES) return `A launch takes at most ${CLOUD_LAUNCH_MAX_FILES} files.`;
  const out: CloudLaunchAttachment[] = [];
  for (const entry of value) {
    const record = entry && typeof entry === "object" ? entry as Record<string, unknown> : null;
    const fileId = typeof record?.fileId === "string" && FILE_ID.test(record.fileId) ? record.fileId : null;
    const name = shortString(record?.name, 200);
    const contentType = shortString(record?.contentType, 120) ?? "application/octet-stream";
    const sizeBytes = typeof record?.sizeBytes === "number" && Number.isInteger(record.sizeBytes) ? record.sizeBytes : -1;
    if (!fileId || !name || sizeBytes < 0 || sizeBytes > CLOUD_LAUNCH_MAX_FILE_BYTES) return "A file on this launch can't be read.";
    if (out.some((file) => file.fileId === fileId)) return "A file is named twice on this launch.";
    const intent = record?.intent === "user_prompt" ? ("user_prompt" as const) : undefined;
    out.push({ fileId, name, contentType, sizeBytes, ...(intent ? { intent } : {}) });
  }
  return out;
}

/** A parsed start: a chat always names its first message (the launch id when the client left it out). */
export type ParsedLaunchRequest = CloudServerLaunchRequest & { [K in "chat" | "cli"]?: NonNullable<CloudServerLaunchRequest[K]> & { messageId: string } };

/** The Linux size a new computer with no lane is made at: Small when its request names none, null for one DAEX Cloud doesn't have or no longer makes. */
function newComputerSizeOf(body: Record<string, unknown>): CloudSize | null {
  const asked = askedSize(body);
  const size = asked === undefined ? cloudSizeForTier("small") : asked;
  return size && size.type !== "mac" && !isLegacySize(size) ? size : null;
}

// Preserve CLI parentage on both lane and runner launches. An agent start
// can route a card to its parent, but never claims a person's first proof.
function launchAgentOf(agent: unknown) {
  return agent === "chat" || agent === "cli" || agent === "automation" || agent === "mcp" ? agent : null;
}

export function parseLaunchRequest(body: Record<string, unknown>): ParsedLaunchRequest | string {
  const launchId = typeof body.launchId === "string" ? body.launchId.trim().toLowerCase() : "";
  if (!UUID.test(launchId)) return "A launch needs a launch id (a UUID).";
  const kind = body.kind === "cli" ? "lane" : body.kind === "chat" || body.kind === "lane" ? body.kind : null;
  if (!kind) return "A launch is a chat, a CLI session or a lane.";
  // Left out (the web, the phone): Small, ADE's default, which may move up (`CLOUD_AUTO_SIZE_STEPS`).
  const asked = askedSize(body);
  const sizeOmitted = asked === undefined;
  const size = sizeOmitted ? cloudSizeForTier(CLOUD_AUTO_SIZE.from) : asked;
  if (!size || size.type === "mac") return "That size isn't one DAEX Cloud offers.";
  // Linux (left out) or a Mac; anything else is refused as a size DAEX doesn't offer (the switch's own check is in `handleStart`).
  if (body.os != null && body.os !== "linux" && body.os !== "mac") return "That size isn't one DAEX Cloud offers.";
  const os = body.os === "mac" ? "mac" as const : undefined;
  const project = body.project && typeof body.project === "object" ? body.project as Record<string, unknown> : null;
  const origin = launchOriginOf(project?.origin);
  if (!origin) return "Choose a project available on DAEX Cloud or publish it to GitHub.";
  const checkoutMode = body.checkoutMode;
  if (checkoutMode !== undefined && checkoutMode !== "primary" && checkoutMode !== "new-lane") return "Choose a checkout mode.";
  const lane = body.lane && typeof body.lane === "object" ? body.lane as Record<string, unknown> : null;
  // The computer's launch reserves this id for its lane, which must be a UUID (`chatLaunchService.start`).
  // Left out (a new lane from the web or the phone): the launch id, so a retried start names the same lane.
  const laneId = checkoutMode === "primary" || lane?.id == null ? launchId
    : typeof lane.id === "string" && UUID.test(lane.id.trim().toLowerCase()) ? lane.id.trim().toLowerCase() : null;
  // Left out: a name from the first message, which the computer renames with the AI name.
  const laneNameOmitted = lane?.name == null;
  const laneName = laneNameOmitted ? laneNameFromPrompt(body.chat ?? body.cli ?? body.launch) : shortString(lane?.name, 200);
  if (!laneId || !laneName) return "A launch needs its lane's id (a UUID) and name.";
  const from = lane?.from == null ? null : typeof lane.from === "string" && BRANCH.test(lane.from.trim()) ? lane.from.trim() : undefined;
  const existingBranch = lane?.existingBranch == null ? null
    : typeof lane.existingBranch === "string" && BRANCH.test(lane.existingBranch.trim()) ? lane.existingBranch.trim() : undefined;
  if (from === undefined || existingBranch === undefined) return "That branch name can't be used.";
  if (checkoutMode === "primary" && (from || existingBranch || body.continueChat)) return "A main checkout cannot select another branch or lane.";
  if (from && existingBranch) return "A lane starts from a branch or works on one, not both.";
  // The app's pick for the lane's color; not a `#rrggbb` hex is left out (the computer picks one), never refused.
  const laneColor = cloudLaneColorOf(lane?.color);
  const selection = { launch: body.launch as Record<string, unknown> | undefined };
  const directPreset = cloudConnectionPreset(selection);
  const pinned = hasCloudConnection(selection);
  // Payer fields belong only to the validated launch controls. Never strip
  // a second choice from the compact request and then bill the first.
  for (const raw of [body, body.chat, body.cli, body.continueChat, body.launch, selection.launch?.chat] as Array<Record<string, unknown> | undefined>) {
    if (raw?.openCodeSelection !== undefined || raw?.connectionKeyVersion !== undefined || raw?.connectionPresetId !== undefined
      || (typeof raw?.presetId === "string" && isConnectionRoute(raw.presetId.trim()) && raw.presetId !== directPreset)
      || (pinned && (raw?.instanceId || raw?.credentialId || raw?.cloudKeyVersion !== undefined || raw?.preferApiKey
        || raw?.expectedCloudKeyVersion !== undefined || raw?.presetSnapshot || (raw?.presetId != null && raw.presetId !== directPreset)))) {
      return CLOUD_CONNECTION_MISMATCH;
    }
  }
  const validModel = (model: unknown): model is string =>
    typeof model === "string" && (directPreset ? validConnectionModel(model) : MODEL_ID.test(model));
  const create = (selection.launch?.chat as { create?: Record<string, unknown> } | undefined)?.create;
  const compact = body.chat as Record<string, unknown> | undefined;
  if (create?.expectedCloudKeyVersion !== undefined || compact?.automaticCloudKey !== undefined
    || (kind !== "chat" && (create?.cloudKeyVersion !== undefined || compact?.expectedCloudKeyVersion !== undefined))) {
    return "Choose the Cloud API key again.";
  }
  let chat: ParsedLaunchRequest["chat"];
  if (kind === "chat") {
    const raw = body.chat && typeof body.chat === "object" ? body.chat as Record<string, unknown> : null;
    const provider = typeof raw?.provider === "string" && /^[a-z][a-z0-9_-]{0,39}$/.test(raw.provider) ? raw.provider : null;
    const modelId = validModel(raw?.modelId) ? raw.modelId : null;
    const permissions = typeof raw?.permissions === "string" && CHAT_PERMISSION_MODES.has(raw.permissions) ? raw.permissions : null;
    const effort = raw?.effort == null ? null : typeof raw.effort === "string" && /^[a-z][a-z0-9_-]{0,39}$/.test(raw.effort) ? raw.effort : undefined;
    const prompt = typeof raw?.prompt === "string" ? raw.prompt : null;
    const messageId = raw?.messageId == null ? launchId : typeof raw.messageId === "string" && LAUNCH_MESSAGE_ID.test(raw.messageId) ? raw.messageId : null;
    if (!messageId) return "The first message's id can't be used.";
    if (!provider || !modelId || !permissions || effort === undefined || prompt == null) return "A chat launch needs its provider, model, permissions and first message.";
    if (prompt.length > CLOUD_LAUNCH_MAX_PROMPT_CHARS) return "The first message is too long.";
    const attachments = parseAttachments(raw?.attachments);
    if (typeof attachments === "string") return attachments;
    if (!prompt.trim() && attachments.length === 0) return "The first message is empty.";
    if (raw?.credentialId != null && raw.credentialId !== "default") return "Choose a valid Cloud credential.";
    const expected = raw?.expectedCloudKeyVersion !== undefined ? raw.expectedCloudKeyVersion : create?.cloudKeyVersion;
    const explicit = raw?.credentialId === "default" || create?.credentialId === "default";
    if (expected !== undefined && (!isCloudKeyVersion(expected) || !["claude", "codex", "antigravity", "grok"].includes(provider)
      || (create?.cloudKeyVersion !== undefined && (create.cloudKeyVersion !== expected || (create.credentialId === "default") !== explicit))
      || (raw?.expectedCloudKeyVersion !== undefined && (raw.credentialId === "default") !== explicit)
      || (create?.credentialId != null && create.credentialId !== "default")
      || (create?.provider != null && create.provider !== provider)
      || [create?.model, create?.modelId].some(id => id != null && id !== modelId)
      || create?.instanceId || create?.presetId || create?.presetSnapshot || raw?.instanceId || raw?.presetId || raw?.presetSnapshot
      || raw?.cloudKeyVersion !== undefined || (!explicit && (raw?.preferApiKey || raw?.disableAutomaticApiKey
        || body.disableAutomaticApiKey || body.credentialId || body.instanceId || body.presetId || body.cli)))) {
      return "Choose the Cloud API key again.";
    }
    chat = {
      ...(isCloudKeyVersion(expected) ? { expectedCloudKeyVersion: expected } : {}),
      ...(expected !== undefined && !explicit ? { automaticCloudKey: true as const } : {}),
      ...((raw?.credentialId === "default" || raw?.preferApiKey === true) ? { credentialId: "default" as const } : {}),
      provider,
      modelId,
      ...(effort ? { effort } : {}),
      permissions,
      ...(raw?.fast === true ? { fast: true } : {}),
      prompt,
      ...(attachments.length ? { attachments } : {}),
      messageId,
    };
  }
  const madeByRaw = body.madeBy && typeof body.madeBy === "object" ? body.madeBy as Record<string, unknown> : null;
  const agent = launchAgentOf(madeByRaw?.agent);
  if (madeByRaw?.kind === "agent" && !agent) return "Choose a supported agent type for this launch.";
  const madeBy: CloudServerLaunchRequest["madeBy"] = madeByRaw?.kind === "automation"
    ? { kind: "automation", ruleId: shortString(madeByRaw.ruleId, 120) }
    : madeByRaw?.kind === "agent" && agent
      ? { kind: "agent", agent, chatSessionId: shortString(madeByRaw.chatSessionId, 200) }
      : { kind: "person" };
  // What the app asked for; left out (the web and the phone send none) is
  // decided when the computer is made, from the stable image (`launchChannel`).
  const channel = readUpdateChannel(body.channel);
  // `capped`: an older ADE whose agent limits kept this launch at Small. It stays there, like a picked size.
  const sizeChoice: CloudLaunchSizeChoice | null = body.sizeChoice === "default" || body.sizeChoice === "picked"
    ? body.sizeChoice
    : body.sizeChoice === "capped" ? "picked" : sizeOmitted ? "default" : null;
  // Continue a saved chat on the new computer: needs the chat's own lane, named by the caller.
  let continueChat: CloudServerLaunchRequest["continueChat"];
  if (body.continueChat != null) {
    const raw = typeof body.continueChat === "object" && !Array.isArray(body.continueChat) ? body.continueChat as Record<string, unknown> : null;
    const machineKey = typeof raw?.machineKey === "string" && ROW_ID.test(raw.machineKey.trim()) ? raw.machineKey.trim() : null;
    const chatId = typeof raw?.chatId === "string" && ROW_ID.test(raw.chatId.trim()) ? raw.chatId.trim() : null;
    if (!machineKey || !chatId) return "The chat to continue can't be read.";
    if (raw?.kind != null && raw.kind !== "chat" && raw.kind !== "cli") return "The chat to continue can't be read.";
    if (kind !== "chat") return "Only a chat launch continues a chat.";
    if (lane?.id == null) return "A launch that continues a chat names the chat's lane.";
    continueChat = { machineKey, chatId, ...(raw?.kind === "cli" ? { kind: "cli" as const } : {}) };
  }
  // An ADE app's own launch args, kept as sent: the computer parses them as every entry's.
  let launch: Record<string, unknown> | null = null;
  if (body.launch != null) {
    if (typeof body.launch !== "object" || Array.isArray(body.launch)) return "The launch's settings can't be read.";
    if (jsonBytes(body.launch) > CLOUD_LAUNCH_MAX_ARGS_BYTES) return "The launch's settings are too big.";
    launch = body.launch as Record<string, unknown>;
  }
  let cli: ParsedLaunchRequest["cli"];
  if (kind === "lane" && (body.kind === "cli" || body.cli != null || launch?.kind === "cli")) {
    const raw = body.cli == null ? launch ?? body : typeof body.cli === "object" ? body.cli as Record<string, unknown> : null;
    const provider = shortString(raw?.provider, 40);
    const controls = launch?.cli as { model?: unknown } | undefined;
    const modelId = raw?.modelId ?? controls?.model;
    const prompt = raw?.prompt ?? "";
    const messageId = raw?.messageId ?? launchId;
    if (!provider || provider === "shell" || !/^[a-z][a-z0-9_-]{0,39}$/.test(provider) || !validModel(modelId)) return "Choose a valid CLI provider and model.";
    if (pinned && (raw?.provider !== provider || (launch?.provider != null && launch.provider !== provider)
      || (launch?.modelId != null && launch.modelId !== modelId))) return CLOUD_CONNECTION_MISMATCH;
    if (isAdeFreeModelId(modelId) || (typeof controls?.model === "string" && isAdeFreeModelId(controls.model))
      || (typeof launch?.modelId === "string" && isAdeFreeModelId(launch.modelId))) return ADE_FREE_MODELS_CHAT_ONLY_MESSAGE;
    if (typeof prompt !== "string" || prompt.length > CLOUD_LAUNCH_MAX_PROMPT_CHARS) return "The first message is invalid or too long.";
    if (typeof messageId !== "string" || !LAUNCH_MESSAGE_ID.test(messageId)) return "The first message's id can't be used.";
    const attachments = parseAttachments((body.cli != null || raw === body ? raw?.attachments : undefined) ?? launch?.cloudUploadedFiles);
    if (typeof attachments === "string") return attachments;
    cli = { provider, modelId, prompt, messageId, ...(attachments.length ? { attachments } : {}) };
    launch = { ...launch, kind: "cli", provider, modelId, prompt };
  }
  if (continueChat?.kind === "cli" && isAdeFreeModelId(chat?.modelId)) return ADE_FREE_MODELS_CHAT_ONLY_MESSAGE;
  const parsed: ParsedLaunchRequest = {
    launchId,
    kind,
    ...(cli ? { cli } : {}),
    ...(os ? { os } : {}),
    ...launchSizeFields(size),
    // A Mac has one size: nothing may move it.
    ...(os ? { sizeChoice: "picked" as const } : sizeChoice ? { sizeChoice } : {}),
    project: { origin },
    ...(checkoutMode ? { checkoutMode } : {}),
    lane: {
      id: laneId,
      name: laneName,
      ...(from ? { from } : {}),
      ...(existingBranch ? { existingBranch } : {}),
      // A lane on a branch keeps the branch's name.
      ...((lane?.autoName === true || laneNameOmitted) && !existingBranch ? { autoName: true } : {}),
      ...(laneColor ? { color: laneColor } : {}),
    },
    ...(chat ? { chat } : {}),
    madeBy,
    ...(channel ? { channel } : {}),
    ...(launch ? { launch } : {}),
    ...(continueChat ? { continueChat } : {}),
  };
  if (chat?.automaticCloudKey && !allowsAutomaticCloudKey(parsed)) return "Choose an available Cloud key for a new chat.";
  if (pinned) {
    try {
      if (!cloudLaunchConnection(parsed) || isAdeFreeModelId(chat?.modelId)) return CLOUD_CONNECTION_MISMATCH;
    } catch { return CLOUD_CONNECTION_MISMATCH; }
  }
  return parsed;
}

/**
 * A launch still `joining` or `needs_approval` once its join window closed
 * never signed its computer in (a computer with no token can't say so
 * itself), so it reads as failed. The row keeps its state: a computer that
 * did sign in at the last moment still reports `joined`.
 */
const joinNeverFinished = (row: LaunchRow, now: number): boolean =>
  (row.state === "joining" || row.state === "needs_approval") && row.join_expires_at != null && row.join_expires_at <= now;

/** A Retry still `retrying` this long stopped mid-delete (its Worker ended): the next Retry takes it over. */
const RETRY_HOLD_MS = 5 * 60_000;
const RETRY_STOPPED = "The retry stopped before its new computer was made. Retry again.";
const retryHoldStopped = (row: LaunchRow, now: number): boolean => now - row.updated_at >= RETRY_HOLD_MS;

/**
 * A failed launch whose computer the server kept for its use: the error says
 * the computer and its work are still there. A launch whose computer was
 * deleted with it unfinished has none in use (`recordOf`). The stored error
 * stays as it was, for the sweeps that match it.
 */
function keptComputerError(error: string | null, kind: string | null): string | null {
  if (isSignInNeverFinished(error)) return CLOUD_LAUNCH_SIGN_IN_TIMED_OUT_KEPT;
  return `${error?.trim() || (kind === "lane" ? "The lane didn't start." : "The chat didn't start.")} ${CLOUD_LAUNCH_COMPUTER_KEPT}`;
}

// Private fields on the stored request only. parseLaunchRequest builds the top-level object
// itself and never accepts these from the caller. No field goes to the CLI as a control.
type StoredRequest = CloudServerLaunchRequest & {
  _cliSignInAccount?: string;
  _cliSignInResumedAt?: number;
  /** The winning claim's own id (`CLOUD_CLI_CLAIM_HEADER`); null from a computer that sends none. */
  _cliSignInClaimId?: string | null;
};

// A computer may have resolved a named account during the wait. Keep only that slot when
// clearing the expired sign-in, never its link, code or terminal. Older rows use launch.cli.
const keepSignInAccountSql = `case when kind = 'lane' and json_valid(sign_in_json) and json_valid(request_json)
  then case when json_extract(sign_in_json, '$.provider') = json_extract(request_json, '$.cli.provider')
    and json_extract(sign_in_json, '$.providerInstanceId') is not null
    then json_set(request_json, '$._cliSignInAccount', json_extract(sign_in_json, '$.providerInstanceId'))
    else request_json end else request_json end`;

function retainedCliSignInOf(request: StoredRequest | null, stages: CloudLaunchStage[]): CloudLaunchRecord["retainedCliSignIn"] {
  const cli = request?.cli;
  const launch = request?.launch;
  const agents = stages.filter(stage => stage.id === AGENT_STAGE);
  if (!request || !cli || (cli.provider !== "claude" && cli.provider !== "codex") || request.os === "mac"
    || request.kind !== "lane" || request.chat || request.continueChat || cli.switchedFrom || cli.cloudKeyVersion != null
    || (request.madeBy && request.madeBy.kind !== "person") || launch?.parentGrant || launch?.chat
    || cloudLaunchIsUnattended(request) || hasCloudConnection(request) || request._cliSignInResumedAt != null
    || (launch?.kind != null && launch.kind !== "cli") || (launch?.provider != null && launch.provider !== cli.provider)
    || agents.length !== 1 || agents[0]?.status !== "pending") return;
  if (launch?.cli != null && (typeof launch.cli !== "object" || Array.isArray(launch.cli))) return;
  const controls = launch?.cli as Record<string, unknown> | undefined;
  const sources: Array<Record<string, unknown> | undefined> = [cli, controls, launch];
  const account = controls?.instanceId ?? request._cliSignInAccount;
  if (sources.some(c => c && ((c.instanceId != null && c.instanceId !== account)
    || ["credentialId", "presetId", "presetSnapshot", "cloudKeyVersion", "connectionKeyVersion", "keyVersion",
      "connection", "openCodeSelection", "preferApiKey", "orchestrationParentSessionId", "launchedBySessionId",
      "automationId", "inheritedUnattended"].some(key => c[key] != null)))) return;
  if (account != null && (typeof account !== "string" || !/^[A-Za-z0-9_-]{1,128}$/.test(account)
    || (request._cliSignInAccount != null && request._cliSignInAccount !== account))) return;
  return { provider: cli.provider, ...(account ? { providerInstanceId: account } : {}) };
}

export function recordOf(row: LaunchRow, now: number): CloudLaunchRecord {
  const neverJoined = joinNeverFinished(row, now);
  const retrying = row.state === "retrying";
  // A hold whose Worker stopped mid-delete reads as failed, so the caller's
  // Retry (a POST with `retry`) takes it over (`restartFailedLaunch`).
  const retryStopped = retrying && retryHoldStopped(row, now);
  const ended = neverJoined || retryStopped || row.state === "failed" || row.state === "cancelled";
  const stages = parseJsonColumn<CloudLaunchStage[]>(row.stages_json, [], { launchId: row.launch_id, column: "stages_json" });
  // A launch whose computer was deleted (`LAUNCH_COMPUTER_DELETED`) has none in use, whoever used it before.
  const computerDeleted = row.error === LAUNCH_COMPUTER_DELETED || row.error === LEGACY_LAUNCH_COMPUTER_DELETED || row.error === LAUNCH_ENDED_WITH_COMPUTER;
  // A row that failed with its computer although its agent had started (saved before `endLaunchOfComputerStatement`
  // told the two apart) reads as that statement ends one now.
  const agent = computerDeleted && row.state === "failed" && row.kind !== "machine" && row.kind !== "bot" && row.kind !== "runner"
    ? stages.find((stage) => stage.id === AGENT_STAGE)?.status : undefined;
  const endedQuietly = agent === "done" || agent === "warning";
  const cancelled = row.state === "cancelled" || endedQuietly;
  const computerInUse = !retrying && !cancelled && !computerDeleted && row.instance_id != null && (row.computer_used_at != null || row.sign_in_used_at != null);
  const error = neverJoined ? JOIN_NEVER_FINISHED : retryStopped ? RETRY_STOPPED : endedQuietly ? LAUNCH_ENDED_WITH_COMPUTER
    // No Retry runs a prompt that its agent may have taken (`restartFailedLaunch`), so the error promises none.
    : agent && agent !== "pending" && agent !== "skipped" ? COMPUTER_DELETED_AT_AGENT_START : row.error;
  const snapshot = retrying ? null : parseJsonColumn<CloudLaunchSnapshotInfo | null>(row.snapshot_info_json ?? null, null, { launchId: row.launch_id, column: "snapshot_info_json" });
  const terminalSignInStage = isSignInNeverFinished(error)
    ? stages.find(stage => stage.id === SIGN_IN_STAGE_ID && (stage.detail?.toLowerCase() === "claude" || stage.detail?.toLowerCase() === "codex"))
    : undefined;
  const request = row.kind === "machine" || row.kind === "bot" || row.kind === "runner" ? null
    : parseJsonColumn<StoredRequest | null>(row.request_json, null, { launchId: row.launch_id, column: "request_json" });
  const retainedCliSignIn = computerInUse && row.state === "failed" && row.kind === "lane"
    && row.lane_id && !row.session_id && !row.continue_chat_id && row.expires_at > now && endedInSignIn(error)
    ? retainedCliSignInOf(request, stages) : undefined;
  const cliSignInResumedAt = request?._cliSignInResumedAt;
  if (request) {
    delete request._cliSignInAccount;
    delete request._cliSignInResumedAt;
    delete request._cliSignInClaimId;
  }
  return {
    launchId: row.launch_id,
    state: neverJoined || retryStopped ? "failed" : retrying ? "making" : cancelled ? "cancelled" : row.state as CloudLaunchState,
    kind: row.kind === "chat" || row.kind === "lane" || row.kind === "machine" || row.kind === "bot" || row.kind === "runner" ? row.kind : null,
    ...recordSizeOf(sizeOfKey(row.size_id)),
    ...autoSizeOf(row),
    projectOrigin: row.project_origin,
    laneId: row.lane_id,
    laneName: row.lane_name,
    instanceId: retrying ? null : row.instance_id,
    // A computer with nothing on it (or a bot's / runner's) has no lane's facts: an app that reads `request` sees none.
    request,
    ...(retainedCliSignIn ? { retainedCliSignIn } : {}),
    ...(cliSignInResumedAt ? { cliSignInResumedAt } : {}),
    approval: !neverJoined && row.state === "needs_approval" && row.approval_url && row.join_user_code
      ? { url: row.approval_url, userCode: row.join_user_code }
      : null,
    // An ended launch runs nothing: a stage it left running reads failed on a failed launch, and not started
    // (`pending`, drawn as a step not done) on one the person cancelled, which failed nowhere.
    stages: ended ? stages.map((stage) => (stage.status === "running" ? { ...stage, status: cancelled ? "pending" as const : "failed" as const } : stage)) : stages,
    sessionId: row.session_id,
    error: retainedCliSignIn
      ? `${retainedCliSignIn.provider === "codex" ? "Codex" : "Claude"} sign-in ${isSignInNeverFinished(error) ? "timed out after 15 minutes" : "stopped when the computer restarted"}. Open the launch in Work to sign in on the same computer.`
      : terminalSignInStage
      ? `${terminalSignInStage.detail?.toLowerCase() === "codex" ? "Codex" : "Claude"} sign-in timed out after ${isMacLaunch(row) ? 10 : 15} minutes. Start again to sign in.${computerInUse ? " " + CLOUD_LAUNCH_COMPUTER_KEPT : ""}`
      : ended && computerInUse ? keptComputerError(error, row.kind) : error,
    ...(computerDeleted ? { computerDeleted } : {}),
    signIn: row.state === "waiting_for_sign_in" ? signInOfRow(row) : null,
    endNote: signInEndNoteOf({ ...row, state: neverJoined || retryStopped ? "failed" : row.state }, endedInSignIn(error)),
    machine: row.kind === "machine" ? machineFactsOf(row) : null,
    ...(row.kind === "bot" ? { bot: botLaunchFactsOf(row) } : {}),
    ...(row.kind === "runner" ? { runner: runnerLaunchFactsOf(row) } : {}),
    computerInUse,
    keptComputerId: row.state === "cancelled" && row.error === CLOUD_LAUNCH_CANCELLED_COMPUTER_KEPT ? row.instance_id : null,
    ...(row.kind !== "machine" && row.kind !== "bot" && isMacLaunch(row) ? { os: "mac" as const } : {}),
    ...(snapshot ? { snapshot } : {}),
    createdAt: row.created_at,
    // A join or a Retry that never finished failed at its limit; its row did not change then.
    updatedAt: neverJoined ? Math.max(row.updated_at, row.join_expires_at ?? 0) : retryStopped ? row.updated_at + RETRY_HOLD_MS : row.updated_at,
    expiresAt: row.expires_at,
  };
}

/**
 * A Mac launch's record with its Mac's state while it is made (queued,
 * starting), from its computer's row: what the launch card shows on its
 * computer step until the Mac's brain reports its own stages.
 */
export async function withMacFacts(env: CloudEnv, record: CloudLaunchRecord, userId: string): Promise<CloudLaunchRecord> {
  if (record.os !== "mac") return record;
  // The switch doesn't reach the account (any more): the record names nothing of the Mac.
  if (!await macReaches(env, userId)) {
    const { os: _os, mac: _mac, ...plain } = record;
    return plain;
  }
  if (!record.instanceId || !(record.state === "making" || record.state === "joining")) return { ...record, mac: null };
  const row = await env.DB.prepare("select * from cloud_computers where instance_id = ? and deleted_at is null").bind(record.instanceId).first<ComputerRow>();
  if (!row || !isMacRow(row) || row.mac_state === "running") return { ...record, mac: null };
  await withMacWaits(env, [row]);
  // The person stopped the Mac while its launch still joins: the card says so as Settings does.
  const personStopped = (await macsStoppedByPerson(env, [row])).has(row.instance_id);
  return { ...record, mac: macStateForClient(row, personStopped) };
}

/**
 * The join code for a Mac's first boot (`bootMac`), worked out again from
 * the launch's kept salt (the code is never stored): only while the launch
 * still joins on this computer. Null otherwise (a later boot of a signed-in
 * brain needs none).
 */
export async function macBootJoinCode(env: CloudEnv, launchId: string, instanceId: string, now: number): Promise<string | null> {
  const row = await readLaunch(env, launchId);
  if (!row || !row.join_salt || row.instance_id !== instanceId) return null;
  if (!(row.state === "joining" || row.state === "needs_approval")) return null;
  if (row.join_expires_at != null && row.join_expires_at <= now) return null;
  if (!await launchCodeStillJoins(env, row)) return null;
  return joinCodeOf(env, launchId, row.join_salt);
}

/** A `machine` launch's facts, kept in its `request_json`. */
function machineFactsOf(row: LaunchRow): CloudMachineLaunchFacts | null {
  const raw = parseJsonColumn<Record<string, unknown> | null>(row.request_json, null, { launchId: row.launch_id, column: "request_json" });
  if (!raw) return null;
  return {
    type: raw.type === "vm" ? "vm" : "default",
    name: typeof raw.name === "string" ? raw.name : "DAEX computer",
    movedFrom: typeof raw.movedFrom === "string" ? raw.movedFrom : null,
  };
}

function signInOfRow(row: LaunchRow): CloudLaunchSignIn | null {
  const stored = parseJsonColumn<CloudLaunchSignIn | null>(row.sign_in_json, null, { launchId: row.launch_id, column: "sign_in_json" });
  if (!stored) return null;
  // The server's own facts are added on a read (`withSignInFacts`); never what a computer wrote.
  const { freeModel: _freeModel, ownComputer: _ownComputer, charge: _charge, ...signIn } = stored;
  return signIn;
}

/** `declined`: they run here, and the account's stored answer is no; `consent`: no answer yet. */
export type FreeModelGate = { kind: "ok" } | { kind: "consent" } | { kind: "declined" } | { kind: "unavailable"; message: string };

/**
 * What the step shows that only the account knows. `daex`: the DAEX Free
 * Model the step can offer, with the account's gate for it; null when they
 * don't reach the account (`freeModelGateOf` answers `unavailable`).
 */
export type SignInExtras = {
  daex: { model: { modelId: string; label: string }; gate: Exclude<FreeModelGate, { kind: "unavailable" }> } | null;
  ownComputer: boolean;
};

/**
 * Whether DAEX Free Models can take a chat for this account now, from its
 * `freeModels` state: unavailable (not listed here, locked, paused), else the
 * account's answer. The one rule for the step's offer and its move.
 */
export function freeModelGateOf(free: CloudFreeModelsState | null | undefined): FreeModelGate {
  if (!free || !free.available) return { kind: "unavailable", message: "DAEX Free Models aren't available for your account here." };
  if (free.locked) return { kind: "unavailable", message: free.locked.sentence };
  if (free.throttle === "paused") return { kind: "unavailable", message: "DAEX Free Models are paused for your account right now." };
  if (free.consent === "declined") return { kind: "declined" };
  if (free.consent !== "granted") return { kind: "consent" };
  return { kind: "ok" };
}

/**
 * What a chat switches to from its sign-in step while DAEX Free Models can
 * take it: 1017, not the picker's first. This server moves the chat whatever
 * DAEX its cloud computer runs, and one from before 1214 can't run that.
 */
export const SWITCH_FREE_MODEL = adeFreeModelByAlias("deepseek-v4.1-flash")!;

/**
 * The launch's request as its reader can run it: a computer from before one
 * of the DAEX Free Models reads `SWITCH_FREE_MODEL` in its place, and starts
 * the chat on that instead of failing on a model it doesn't know.
 */
function requestForReader(request: CloudServerLaunchRequest | null | undefined, knownAliases: string | null): CloudServerLaunchRequest | null {
  const asked = adeFreeModelById(request?.chat?.modelId);
  if (!request?.chat || !asked || callerKnowsAdeFreeModel(asked, knownAliases)) return request ?? null;
  return { ...request, chat: { ...request.chat, modelId: SWITCH_FREE_MODEL.id } };
}

/**
 * OpenCode Zen's free model (no key, no ads; OpenCode is in every DAEX Cloud
 * image): what the step offers and switches to, for a client that knows it,
 * when DAEX Free Models can't take the chat (their switch, the country, a
 * lock, a pause) or the account said no to them. Always
 * `FREE_MODEL_FALLBACK_DEFAULT_ID`: the server has no copy of the model
 * manifest's `defaults.free`, which a client's new chat prefers
 * (`zenFreeDefaultModelId`), so the two can name different Zen models.
 */
const ZEN_SWITCH_MODEL = {
  modelId: FREE_MODEL_FALLBACK_DEFAULT_ID,
  label: getModelById(FREE_MODEL_FALLBACK_DEFAULT_ID)?.displayName ?? "Big Pickle",
};

/**
 * Whether this launch's chat can still move to a free model: a new chat, not
 * on a free model already (a DAEX Free Model or Zen's). A launch that
 * continues a saved chat (`continueChat`, the queued message's card) keeps
 * its chat's provider: it gets the step, not the move.
 */
function canSwitchToFreeModel(row: LaunchRow, request: CloudServerLaunchRequest | null): boolean {
  return row.kind === "chat" && row.state === "waiting_for_sign_in" && request?.chat != null && request.continueChat == null
    && !isFreeModelId(request.chat.modelId);
}

const CODEX_TERMINAL_UPGRADE_REASON = "Update DAEX to sign in to Codex on DAEX Cloud, or add an OpenAI API key in Settings.";

/** Hide unsupported flows, including their links and job handles, from older clients. */
export function adaptSignInForClient(signIn: CloudLaunchSignIn, client: Pick<LaunchRouteDeps, "codexTerminal" | "antigravityRemote">): CloudLaunchSignIn {
  const oldCodex = !client.codexTerminal && signIn.provider === "codex" && signIn.kind === "terminal";
  const oldAntigravity = !client.antigravityRemote && signIn.provider === "antigravity" && signIn.kind === "url_paste";
  if (!oldCodex && !oldAntigravity) return signIn;
  return {
    ...signIn,
    kind: "desktop",
    jobId: null,
    url: null,
    userCode: null,
    needsPastedCode: false,
    reason: oldCodex ? CODEX_TERMINAL_UPGRADE_REASON
      : "Update DAEX to sign in to Antigravity on DAEX Cloud, or save a Gemini API key in Settings → DAEX Cloud.",
  };
}

/**
 * Adds the server's facts to a waiting launch's sign-in: the cost line (from
 * its computer), the free-model way out and the own-computer line (from the
 * account, read once for all launches of a request). Never fails the read.
 */
async function withSignInFacts<T extends Pick<CloudLaunchRecord, "machineKey" | "signIn" | "endNote" | "retainedCliSignIn"> & { state?: string }>(
  env: CloudEnv,
  rows: Array<{ row: LaunchRow; answer: T }>,
  deps: Pick<LaunchRouteDeps, "signInExtras" | "zenFreeModel" | "codexTerminal" | "antigravityRemote">,
): Promise<void> {
  // An ended wait that had no free window: its note reads the computer's rate (a deleted computer's row stays).
  for (const { row, answer } of rows) {
    if (answer.retainedCliSignIn && row.instance_id) {
      const computer = await ownedComputer(env, row.user_id, row.instance_id);
      if (computer?.machine_key && computer.request_id === row.launch_id && computer.lane_id === row.lane_id) {
        answer.machineKey = computer.machine_key;
      } else delete answer.retainedCliSignIn;
    }
    if (answer.endNote || !row.instance_id || row.sign_in_free_at != null || row.sign_in_charged_at != null) continue;
    // Ended IN its sign-in step: the step was still running (or failed) when the launch ended, not finished.
    const reachedSignIn = parseJsonColumn<CloudLaunchStage[]>(row.stages_json, [], { launchId: row.launch_id, column: "stages_json" })
      .some((stage) => stage.id === SIGN_IN_STAGE_ID && (stage.status === "running" || stage.status === "failed"));
    if (!reachedSignIn || (answer.state !== "failed" && answer.state !== "cancelled")) continue;
    const computer = await env.DB.prepare("select multiplier_milli from cloud_computers where instance_id = ? and user_id = ?")
      .bind(row.instance_id, row.user_id).first<Pick<ComputerRow, "multiplier_milli">>().catch(() => null);
    answer.endNote = signInChargedEndNoteOf({ ...row, state: answer.state }, reachedSignIn, computer);
  }
  const waiting = rows.filter((entry) => entry.answer.signIn);
  if (!waiting.length) return;
  // Null: the account wasn't read, so no free way out is named (the move itself still asks the gate).
  let extras: SignInExtras | null = null;
  try {
    extras = (await deps.signInExtras?.()) ?? null;
  } catch (error) {
    reportCloudFailure("cloud.sign_in_extras_failed", { message: error instanceof Error ? error.name : "unknown" });
  }
  // A client that knows Zen's free model: Zen when DAEX Free Models don't reach the account or it said no
  // to them; else the DAEX Free Model (the move asks for a missing yes). Any other client: the DAEX Free
  // Model when they reach the account, else nothing (it says "free with ads" under the offer).
  const daex = extras?.daex && !(deps.zenFreeModel && extras.daex.gate.kind === "declined") ? extras.daex.model : null;
  const offered = extras ? daex ?? (deps.zenFreeModel ? ZEN_SWITCH_MODEL : null) : null;
  for (const { row, answer } of waiting) {
    const computer = row.instance_id ? await ownedComputer(env, row.user_id, row.instance_id).catch(() => null) : null;
    const request = parseJsonColumn<CloudServerLaunchRequest | null>(row.request_json, null, { launchId: row.launch_id, column: "request_json" });
    if (computer?.machine_key) answer.machineKey = computer.machine_key;
    answer.signIn = adaptSignInForClient({
      ...answer.signIn!,
      freeModel: offered && canSwitchToFreeModel(row, request) ? offered : null,
      ownComputer: extras?.ownComputer ?? false,
      charge: signInChargeOf(row, computer),
    }, deps);
  }
}

/** The computer's stage for its provider sign-in step (`SIGN_IN_STAGE` in ade-cli). */
const SIGN_IN_STAGE_ID = "sign_in";

/** The step's event, with the launch's provider. Never fails the caller. */
function noteSignInStep(env: CloudEnv, deps: Pick<LaunchRouteDeps, "waitUntil">, row: LaunchRow, step: CloudSignInStep, client: "desktop" | "web" | "ios" | "computer", now: number): void {
  try {
    const request = parseJsonColumn<CloudServerLaunchRequest | null>(row.request_json, null, { launchId: row.launch_id, column: "request_json" });
    const chat = request?.chat ?? request?.cli;
    const provider = chat?.provider ?? null;
    if (step === "signed_in" && (chat?.switchedFrom || (chat && isFreeModelId(chat.modelId))
      || (signInOfRow(row)?.provider && signInOfRow(row)?.provider !== provider))) return;
    captureCloudSignInStep(env, deps.waitUntil, row.user_id, { step, provider, client }, row.launch_id, now);
  } catch {
    // An event is never worth a failed request.
  }
}

/**
 * `computerDeletedBy` of an ended launch. Its own computer can be gone while its lane goes on, on the computer of a
 * move: while any of them is there, nobody deleted the lane. After that, the one deleted last says who.
 */
async function computerDeletedByOf(env: CloudEnv, row: LaunchRow): Promise<CloudLaunchRecord["computerDeletedBy"]> {
  const last = await env.DB.prepare(`
    with recursive lived (id, hop) as (
      select ?1, 0
      union all
      select m.target_instance_id, lived.hop + 1 from lived join cloud_computer_moves m on m.source_instance_id = lived.id and m.user_id = ?2
      where lived.hop < 50
    )
    select c.deleted_at, (select d.reason from cloud_delete_log d where d.instance_id = c.instance_id order by d.created_at limit 1) as reason
    from cloud_computers c where c.user_id = ?2 and (c.instance_id in (select id from lived) or c.lane_id = ?3)
    order by c.deleted_at is null desc, c.deleted_at desc limit 1
  `).bind(row.instance_id, row.user_id, row.lane_id).first<{ deleted_at: number | null; reason: string | null }>();
  if (last?.deleted_at == null) return undefined;
  return deletedByPerson({ reason: last.reason ?? "" }) ? "person" : "other";
}

/** One row of `GET /cloud/launches?active=1`. */
function summaryOf(row: LaunchRow, now: number): CloudLaunchSummary {
  const record = recordOf(row, now);
  const running = record.stages.find((stage) => stage.status === "running" || stage.status === "failed");
  return {
    launchId: record.launchId,
    state: record.state,
    kind: record.kind,
    projectOrigin: record.projectOrigin,
    laneId: record.laneId,
    laneName: record.laneName,
    instanceId: record.instanceId,
    approval: record.approval,
    sessionId: record.sessionId,
    error: record.error,
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
    stage: running ?? record.stages[record.stages.length - 1] ?? null,
    signIn: record.signIn ?? null,
    endNote: record.endNote ?? null,
    // A cancel's warning reads these from the list too (`daex cloud jobs cancel`, the phone).
    computerInUse: record.computerInUse ?? false,
    keptComputerId: record.keptComputerId ?? null,
    ...(record.computerDeleted ? { computerDeleted: true } : {}),
    ...(record.snapshot ? { snapshot: record.snapshot } : {}),
    ...(record.bot ? { bot: record.bot } : {}),
    provider: record.request?.chat?.provider ?? record.request?.cli?.provider ?? null,
    modelId: record.request?.chat?.modelId ?? record.request?.cli?.modelId ?? null,
    ...(record.retainedCliSignIn ? { retainedCliSignIn: record.retainedCliSignIn } : {}),
  };
}

/**
 * A launch's size. One with no tier names its nearest tier beside its own
 * shape: an app out before shapes reads no `sizeId` as "nothing new", and goes
 * on showing the Small it asked for on a computer that uses credits.
 */
const recordSizeOf = (size: CloudSize | null): Pick<CloudLaunchRecord, "sizeId" | "shapeId"> =>
  size && size.type !== "mac" ? launchSizeFields(size) : sizeFactsOf(size);

/** Why a launch's computer is bigger than its asked size, in the field a released app reads right: `autoSize` for a tier only. */
function autoSizeOf(row: LaunchRow): Pick<CloudLaunchRecord, "autoSize" | "autoSizeShape"> {
  if (row.auto_size !== "remembered" && row.auto_size !== "setup_memory") return { autoSize: null };
  const why = row.auto_size;
  const step = cloudAutoSizeStepTo(row.size_id);
  const size = sizeOfKey(row.size_id);
  if (step && size && !size.tier) {
    return { autoSize: null, autoSizeShape: { shapeId: size.id, sizeId: launchSizeFields(size).sizeId, why, note: cloudAutoSizeSentence(why, step) } };
  }
  return { autoSize: { from: CLOUD_AUTO_SIZE.from, to: CLOUD_AUTO_SIZE.to, why } };
}

/* ---- Sizing itself (CLOUD_AUTO_SIZE_STEPS) ---- */

/** The setup a launch runs, as `cloud_repo_sizes.setup_key` keys it: its lane template's id, or '' for the project's default. */
function setupKeyOf(request: CloudServerLaunchRequest | null): string {
  const laneConfig = request?.launch?.laneConfig;
  const templateId = laneConfig && typeof laneConfig === "object" ? (laneConfig as Record<string, unknown>).templateId : null;
  return shortString(templateId, 120) ?? "";
}

/**
 * The size a launch starts at: for a default-size launch, the step of
 * `CLOUD_AUTO_SIZE_STEPS` its repository's setup (same account, origin and
 * lane template) needed within `CLOUD_AUTO_SIZE_MEMORY_MS`, when that is
 * bigger than the size it asked for; otherwise the size it asked for. A
 * bigger size uses hours, so an account out of hours stays at the asked one
 * (its create would be refused `out_of_hours`; Small may still run). A
 * remembered size that can't be read starts at the size asked for, as does one
 * the provider has no room for, and the launch's setup moves it up again if it
 * needs to.
 */
async function startSizeOf(env: CloudEnv, userId: string, parsed: CloudServerLaunchRequest, now: number): Promise<{ size: CloudSize; remembered: boolean }> {
  const asked = launchSizeOf(parsed);
  const first = CLOUD_AUTO_SIZE_STEPS.findIndex((step) => step.from === asked.tier);
  if (parsed.sizeChoice !== "default" || first < 0) return { size: asked, remembered: false };
  try {
    const row = await env.DB.prepare(`
      select size_id from cloud_repo_sizes where user_id = ? and project_origin in (select value from json_each(?)) and setup_key = ? and recorded_at > ?
      order by recorded_at desc limit 1
    `).bind(userId, JSON.stringify(await projectKeysOf(env.DB, userId, parsed.project.origin)), setupKeyOf(parsed), now - CLOUD_AUTO_SIZE_MEMORY_MS).first<{ size_id: string }>();
    // Only a step from the asked size up: a saved Medium is never started smaller, or again as "remembered".
    const step = CLOUD_AUTO_SIZE_STEPS.slice(first).find((entry) => entry.to === row?.size_id);
    const size = step ? sizeOfKey(step.to) : null;
    if (size) {
      const account = await loadAccount(env, userId, now);
      const liveUsed = liveUsedMilli(account, await listComputers(env, userId), now) + await unsettledPhoneMilli(env, account, now);
      if (!isOutOfHoursFor(account, liveUsed, size.multiplierMilli)) return { size, remembered: true };
    }
  } catch (error) {
    reportCloudFailure("cloud.launch_repo_size_read_failed", { message: error instanceof Error ? error.message : "unknown" });
  }
  return { size: asked, remembered: false };
}

/**
 * The disk this repository's setup (same account, origin and lane template)
 * grew its computer to within `CLOUD_AUTO_SIZE_MEMORY_MS`, or null. With no
 * `setupKey` (a chat's runner, which has no lane template), the most any of
 * its setups needed. A read that fails (the table not there yet) is null: the
 * launch starts at 4 GB.
 */
async function rememberedSetupDiskGb(env: CloudEnv, userId: string, origin: string, setupKey: string | null, now: number): Promise<number | null> {
  try {
    const row = await env.DB.prepare(`
      select max(disk_gb) as disk_gb from cloud_repo_disks where user_id = ? and project_origin in (select value from json_each(?)) and (? is null or setup_key = ?) and recorded_at > ?
    `).bind(userId, JSON.stringify(await projectKeysOf(env.DB, userId, origin)), setupKey, setupKey, now - CLOUD_AUTO_SIZE_MEMORY_MS).first<{ disk_gb: number | null }>();
    return typeof row?.disk_gb === "number" ? row.disk_gb : null;
  } catch (error) {
    reportCloudFailure("cloud.launch_repo_disk_read_failed", { message: error instanceof Error ? error.message : "unknown" });
    return null;
  }
}

/** Post-launch auto-grows within this window after create are remembered (capped) so undersized repos start roomy next time. */
const POST_LAUNCH_DISK_MEMORY_WINDOW_MS = 2 * 60 * 60_000;
const POST_LAUNCH_DISK_MEMORY_CAP_GB = 16;

/**
 * Remembers `diskGb` for the repository of the launch on `computer` after the
 * provider grew that disk via an automatic system grow:
 * - During setup (before the agent starts): remembers the full `diskGb`.
 * - After the agent starts, within `POST_LAUNCH_DISK_MEMORY_WINDOW_MS` of
 *   computer creation: remembers up to `POST_LAUNCH_DISK_MEMORY_CAP_GB` so a
 *   repo that squeezed through setup with almost no headroom doesn't restart
 *   mid-chat on every future launch. Later grows (hours/days into a lane's life)
 *   record nothing so ad-hoc scratch data never inflates fresh lanes.
 * Best effort: a failure is reported, never thrown, so the grow stands.
 */
export async function rememberLaunchSetupDisk(env: CloudEnv, computer: ComputerRow, diskGb: number, now: number): Promise<void> {
  try {
    const row = await env.DB.prepare(`
      select launch_id, project_origin, request_json, state, stages_json from cloud_launches
      where instance_id = ? and user_id = ? and project_origin is not null
        and state not in ('draft', 'failed', 'cancelled', 'retrying')
      order by created_at desc limit 1
    `).bind(computer.instance_id, computer.user_id).first<{
      launch_id: string;
      project_origin: string;
      request_json: string | null;
      state: string;
      stages_json: string | null;
    }>();
    if (!row) return;
    const stages = parseJsonColumn<Array<{ id?: unknown; status?: unknown }>>(row.stages_json, [], { launchId: row.launch_id, column: "stages_json" });
    const agentStarted = row.state === "done" || stages.some((stage) => stage?.id === AGENT_STAGE && (stage.status ?? "pending") !== "pending");
    let recordedDiskGb = diskGb;
    if (agentStarted) {
      if (!Number.isFinite(computer.created_at) || now - computer.created_at > POST_LAUNCH_DISK_MEMORY_WINDOW_MS) return;
      recordedDiskGb = Math.min(diskGb, POST_LAUNCH_DISK_MEMORY_CAP_GB);
    }
    const request = parseJsonColumn<CloudServerLaunchRequest | null>(row.request_json, null, { launchId: row.launch_id, column: "request_json" });
    // The most this repository's setup needed: a launch that started smaller (the plan's
    // leftover, the 4 GB fallback) and grew only partway never lowers it, and leaves the
    // peak's own date and launch, so an old peak still ages out of the memory window. A
    // row past the window is replaced, as `rememberedSetupDiskGb` no longer reads it.
    // Every `cloud_repo_disks.*` here is the row before this update.
    const keepsPeak = "cloud_repo_disks.recorded_at > ? and cloud_repo_disks.disk_gb > excluded.disk_gb";
    const windowStart = now - CLOUD_AUTO_SIZE_MEMORY_MS;
    await env.DB.prepare(`
      insert into cloud_repo_disks (user_id, project_origin, setup_key, disk_gb, launch_id, recorded_at) values (?, ?, ?, ?, ?, ?)
      on conflict (user_id, project_origin, setup_key) do update set
        disk_gb = case when ${keepsPeak} then cloud_repo_disks.disk_gb else excluded.disk_gb end,
        launch_id = case when ${keepsPeak} then cloud_repo_disks.launch_id else excluded.launch_id end,
        recorded_at = case when ${keepsPeak} then cloud_repo_disks.recorded_at else excluded.recorded_at end
    `).bind(computer.user_id, row.project_origin, setupKeyOf(request), recordedDiskGb, row.launch_id, now, windowStart, windowStart, windowStart).run();
    logCloud("cloud.launch_repo_disk_recorded", { launchId: row.launch_id, diskGb: recordedDiskGb, postLaunch: agentStarted });
  } catch (error) {
    reportCloudFailure("cloud.launch_repo_disk_write_failed", { message: error instanceof Error ? error.message : "unknown" });
  }
}

/**
 * Whether `computer` may take the next step of `CLOUD_AUTO_SIZE_STEPS` for
 * `launchId`'s setup (a resize with `{ origin: "auto", launchId }`): the
 * launch is this account's, this computer is its computer, its size was ADE's
 * default, its agent hasn't started, and `to` is the step after the size it
 * is at (so each step is taken once, in order, and none past the last). On
 * yes, the statements that record the move with the resize's own batch (the
 * launch's size, and the repository remembered), so a resize the provider
 * refused records nothing.
 */
export async function launchAutoSizeCheck(
  env: CloudEnv,
  computer: ComputerRow,
  launchId: string,
  to: Pick<CloudSize, "id" | "tier">,
  now: number,
): Promise<{ ok: true; statements: D1PreparedStatement[] } | { ok: false; reason: CloudAutoSizeRefusal; step?: CloudAutoSizeStep }> {
  const row = UUID.test(launchId) ? await readLaunch(env, launchId) : null;
  if (!row || row.user_id !== computer.user_id || row.instance_id !== computer.instance_id) return { ok: false, reason: "not_launch" };
  if (row.state === "cancelled" || row.state === "retrying" || row.state === "draft") return { ok: false, reason: "not_launch" };
  const request = parseJsonColumn<CloudServerLaunchRequest | null>(row.request_json, null, { launchId, column: "request_json" });
  const step = CLOUD_AUTO_SIZE_STEPS.find((entry) => entry.from === row.size_id);
  if (request?.sizeChoice !== "default") return { ok: false, reason: "picked", step };
  // Only the launch's own setup: from its agent's start on, a bigger size is the person's to choose.
  if (row.state === "done" || agentStartedIn(row)) return { ok: false, reason: "started" };
  // One step at a time, each once: a launch already past this step (moved, or started there from memory), or a computer at another size.
  const from = step ? sizeOfKey(step.from) : null;
  if (
    !step || !from
    || sizeKeyOf(to) !== step.to
    || computer.type !== from.type || computer.cpu !== from.cpu || computer.memory_gb !== from.memoryGb
  ) {
    return { ok: false, reason: "moved" };
  }
  const origin = row.project_origin ?? request?.project.origin ?? null;
  // The most this repository's setup needed: a launch that started smaller than it remembers (no hours, no room)
  // and moved up only partway keeps the bigger size, with its own date and launch, as `rememberLaunchSetupDisk` does.
  const bigger = CLOUD_AUTO_SIZE_STEPS.slice(CLOUD_AUTO_SIZE_STEPS.indexOf(step) + 1).map((entry) => entry.to);
  return {
    ok: true,
    statements: [
      // Only the row this check read: a second move that raced this one finds it at the next size already.
      env.DB.prepare("update cloud_launches set size_id = ?, auto_size = 'setup_memory', updated_at = ? where launch_id = ? and size_id = ?")
        .bind(step.to, now, launchId, step.from),
      ...(origin
        ? [env.DB.prepare(`
            insert into cloud_repo_sizes (user_id, project_origin, setup_key, size_id, launch_id, recorded_at) values (?, ?, ?, ?, ?, ?)
            on conflict (user_id, project_origin, setup_key) do update set size_id = excluded.size_id, launch_id = excluded.launch_id, recorded_at = excluded.recorded_at
            where cloud_repo_sizes.recorded_at <= ? or cloud_repo_sizes.size_id not in (select value from json_each(?))
          `).bind(computer.user_id, origin, setupKeyOf(request), step.to, launchId, now, now - CLOUD_AUTO_SIZE_MEMORY_MS, JSON.stringify(bigger))]
        : []),
    ],
  };
}

/** The launch still continuing this chat on this lane (`continueChat`), if one is. */
export async function activeContinueLaunch(env: CloudEnv, userId: string, laneId: string, chatId: string): Promise<LaunchRow | null> {
  return await env.DB.prepare(`
    select * from cloud_launches where user_id = ? and lane_id = ? and continue_chat_id = ? and state not in ('failed', 'cancelled', 'done')
    order by created_at desc limit 1
  `).bind(userId, laneId, chatId).first<LaunchRow>();
}

export async function readLaunch(env: CloudEnv, launchId: string): Promise<LaunchRow | null> {
  return await env.DB.prepare("select * from cloud_launches where launch_id = ?").bind(launchId).first<LaunchRow>();
}

/** The caller's own launch, or null: another account's launch doesn't exist for it. */
async function ownLaunch(env: CloudEnv, userId: string, launchId: string): Promise<LaunchRow | null> {
  if (!UUID.test(launchId)) return null;
  const row = await readLaunch(env, launchId);
  return row && row.user_id === userId ? row : null;
}

/**
 * The clone identity of one of the account's projects (a merged one
 * names the project it became), or null: not the account's, removed, or local-only.
 */
async function accountProjectOrigin(env: CloudEnv, userId: string, raw: unknown): Promise<string | null> {
  if (typeof raw !== "string" || !raw.trim() || raw.length > 80) return null;
  let id = raw.trim();
  for (let hop = 0; hop < 3; hop += 1) {
    const row = await env.DB.prepare("select host, repo_key, removed_at, merged_into from account_projects where user_id = ? and id = ?")
      .bind(userId, id).first<{ host: string; repo_key: string; removed_at: number | null; merged_into: string | null }>();
    if (!row) return null;
    if (row.merged_into) {
      id = row.merged_into;
      continue;
    }
    if (row.removed_at != null || !row.repo_key.startsWith("repo:")) return null;
    // Direct publication can keep a display name different from the target repository.
    const identity = row.repo_key.slice("repo:".length);
    if (row.host === "daex") return GIT_ORIGIN.test(identity) ? identity : null;
    return row.host.toLowerCase() === "github.com" ? githubOriginOf(identity) : null;
  }
  return null;
}

async function currentLaunchOrigin(env: CloudEnv, userId: string, record: CloudLaunchRecord) {
  if (!record.request || !record.projectOrigin) return record.projectOrigin;
  const id = record.request.project.accountProjectId;
  const origin = id ? await accountProjectOrigin(env, userId, id) : await cloneOriginOf(env.DB, userId, record.projectOrigin);
  return origin ?? record.projectOrigin;
}

/** The made computer's name: the lane's, as the desktop names a lane's computer. */
const computerNameOf = (laneName: string): string => laneName.replace(/\s+/g, " ").trim().slice(0, 60) || "DAEX computer";

/* ---- Start ---- */

/** How much longer a Mac launch's join window stays open: the longest a start waits for a free Mac. */
/** Extra join window when a Mac waits in the queue before its brain can join (`CLOUD_MAC_QUEUE_JOIN_GRACE_MS`). */
const MAC_QUEUE_JOIN_GRACE_MS = CLOUD_MAC_QUEUE_JOIN_GRACE_MS;

/**
 * Whether a launch may name its size: a legacy one only to bring back a lane
 * kept without its computer at the size that one had, or for this launch's own Retry.
 */
async function mayLaunchAt(env: CloudEnv, userId: string, parsed: ParsedLaunchRequest): Promise<boolean> {
  const size = launchSizeOf(parsed);
  if (!isLegacySize(size)) return true;
  if ((await ownLaunch(env, userId, parsed.launchId))?.size_id === parsed.shapeId) return true;
  const kept = await env.DB.prepare("select 1 as n from cloud_lanes_without_computer where user_id = ? and lane_id = ? and type = ? and cpu = ? and memory_gb = ?")
    .bind(userId, parsed.lane.id, size.type, size.cpu, size.memoryGb).first<{ n: number }>();
  return kept != null;
}

async function handleStart(request: Request, env: CloudEnv, userId: string, deps: LaunchRouteDeps): Promise<Response> {
  const body = await readJson(request);
  if (!body) return badRequest(UNREADABLE_REQUEST_MESSAGE);
  if (body.kind === "machine") return await handleMachineStart(env, userId, body, deps);
  if (body.kind === "bot") return await handleBotStart(request, env, userId, body, deps);
  if (body.kind === "runner") return await handleRunnerStart(request, env, userId, body, deps);
  // One of the account's projects, named by id (the web, the phone): its current clone origin.
  const project = body.project && typeof body.project === "object" ? body.project as Record<string, unknown> : null;
  if (project?.accountProjectId != null) {
    const origin = await accountProjectOrigin(env, userId, project.accountProjectId);
    if (!origin) return badRequest("This project isn't available on DAEX Cloud.");
    if (project.origin != null) {
      const askedOrigin = launchOriginOf(project.origin);
      const known = await projectKeysOf(env.DB, userId, origin);
      if (!askedOrigin || !known.includes(askedOrigin)) return badRequest("The project and its origin don't match.");
    }
    body.project = { origin };
  }
  const parsed = parseLaunchRequest(body);
  if (typeof parsed === "string") return badRequest(parsed);
  if (!await mayLaunchAt(env, userId, parsed)) return badRequest(LEGACY_SIZE_MESSAGE);
  // A renamed repository's old remote URL (e.g. another machine's tab binding) still clones, loads
  // templates for, and hits warm snapshots under its current canonical address.
  const canonicalOrigin = await cloneOriginOf(env.DB, userId, parsed.project.origin);
  if (canonicalOrigin && canonicalOrigin !== parsed.project.origin) {
    parsed.project = { origin: canonicalOrigin };
  }
  if (typeof project?.accountProjectId === "string") parsed.project.accountProjectId = project.accountProjectId.trim();
  // The Mac exists only for an account the switch reaches: anyone else hears the plain size refusal.
  if (parsed.os === "mac" && !await macReaches(env, userId)) return badRequest("That size isn't one DAEX Cloud offers.");
  const retry = body.retry === true;
  let restarted = false;
  if (retry) {
    const taken = await refuseUpstreamRetry(env, userId, parsed.launchId, deps.now, deps.waitUntil);
    if (taken) return taken;
    const answer = await restartFailedLaunch(env, userId, parsed, deps);
    if (answer instanceof Response) return answer;
    restarted = answer === "restarted";
  }
  // The launch as this Retry found it, or made it above: a later Retry's restart moves its time.
  const taken = retry ? await ownLaunch(env, userId, parsed.launchId) : null;
  const exactSize = body.shapeId != null || body.cpu != null || body.memoryGb != null;
  const answer = await startServerLaunch(env, userId, parsed, deps, { retry, restarted, request, exactSize }).catch(async (error: unknown) => {
    // A provider's no (too many requests, say) is thrown, with the sentence that `providerCall` shows.
    if (taken) await endRefusedRetry(env, taken, error instanceof CloudProviderError ? error.message : undefined, deps.now);
    throw error;
  });
  if (taken && !answer.ok) {
    const refusal = await answer.clone().json().catch(() => null) as { error?: { message?: string } } | null;
    await endRefusedRetry(env, taken, refusal?.error?.message, deps.now);
  }
  return answer;
}

/**
 * A refused Retry leaves a failed launch, with this reason and the messages
 * that wait in it. Of two Retries at once, a computer reserved for the launch
 * wins: then nothing changes here, and the same when a later Retry took the
 * launch since (`updated_at`: as this Retry found it, or `now`, which its start
 * wrote when it claimed a draft). Once the launch ended here, no computer can be
 * reserved for it (`reserveComputer`).
 */
async function endRefusedRetry(env: CloudEnv, taken: LaunchRow, reason: string | undefined, now: number): Promise<void> {
  await env.DB.prepare(`
    update cloud_launches set state = 'failed', error = ?, updated_at = ?
    where launch_id = ? and updated_at in (?, ?) and state = 'making' and instance_id is null
      and not exists (select 1 from cloud_computers c where c.user_id = cloud_launches.user_id and c.request_id = cloud_launches.launch_id
        and c.deleted_at is null and c.mac_delete_after_save_at is null)
  `).bind(reason ?? "DAEX Cloud couldn't start this again.", now, taken.launch_id, taken.updated_at, now).run();
}

/** One launch at a time works in a project's main folder. */
const primaryBusy = (): Response => fail("primary_busy", "The main checkout is busy. Wait for it or start a new lane.", 409);

/**
 * Whether the computer reported its agent's stage: from then on the lane is the person's, never deleted for them.
 * `skipped`: the launch was stopped on the computer (an app's cancel asks it before this server), and its agent never ran.
 */
function agentStartedIn(row: LaunchRow): boolean {
  const stages = parseJsonColumn<CloudLaunchStage[]>(row.stages_json, [], { launchId: row.launch_id, column: "stages_json" });
  return stages.some((stage) => stage.id === AGENT_STAGE && stage.status !== "pending" && stage.status !== "skipped");
}

/**
 * A Retry of a launch whose computer failed before its agent started (it
 * couldn't join in time, clone or start): the failed computer is deleted,
 * and the launch goes back to `making` with no computer, which the start
 * below then makes again, under the same id. A computer the person used
 * (`launchComputerInUse`) is kept instead, as a plain computer of the
 * account, and the new one is made beside it within the computer limit.
 * Anything else (still running,
 * finished, an agent that started) is left as it is, and the start answers
 * it.
 *
 * The retry is claimed first, against the row this read saw: a join or a
 * report that landed since wins, and its computer is kept, and so does a use
 * noted since (it leaves `updated_at` alone). The claim marks
 * the launch `retrying` and keeps the old computer on it until the delete
 * finishes, so another start answers the launch instead of making or
 * adopting a computer, and the old computer's reports and joins are
 * refused. The record's deadline starts again. A delete the provider
 * refuses puts the launch back as failed with that computer, so a later
 * Retry deletes it instead of leaving it on the account.
 */
async function restartFailedLaunch(env: CloudEnv, userId: string, parsed: ParsedLaunchRequest, deps: LaunchRouteDeps): Promise<Response | "restarted" | null> {
  const { launchId } = parsed;
  const row = await ownLaunch(env, userId, launchId);
  if (!row) return null;
  const failed = row.state === "failed" || joinNeverFinished(row, deps.now)
    || (row.state === "retrying" && retryHoldStopped(row, deps.now));
  if (!failed || agentStartedIn(row)) return null;
  if (recordOf(row, deps.now).retainedCliSignIn) {
    return fail("sign_in_required", "Wake the original computer and sign in to continue this CLI.", 409);
  }
  // A Retry makes a new computer: refused before the failed one is deleted.
  const refusal = await deps.refuseNewLaunch?.();
  if (refusal) return refusal;
  // Check the original selection before the retry claims or releases the old
  // computer. A later boot rechecks the same revision before the opening turn.
  if (changedLaunchConnection(row, parsed)) return fail("key_unavailable", CLOUD_CONNECTION_MISMATCH, 409);
  const routeRefusal = await cloudChatStartRefusal(env, keepSelectedLaunchRoute(row, parsed), deps, true);
  if (routeRefusal) return routeRefusal;
  // A computer the person used stays theirs: the Retry makes a new one beside it, so the plan's limits count both.
  const keep = row.instance_id != null && await ownedComputer(env, userId, row.instance_id) != null && await launchComputerInUse(env, row, deps.now);
  if (keep) {
    const atLimit = await deps.planLimitRefusal?.(isMacLaunch(row));
    if (atLimit) return atLimit;
  }
  if (row.instance_id && !keep && !deps.provider) return fail("unavailable", "DAEX Cloud can't delete the failed computer right now. Try again soon.", 503);
  // One live launch per continued chat: a newer send already started another one, and the chat's messages go there.
  const continuing = () => fail("computer_busy", "This chat already continues on another new computer. Its messages go there.", 409);
  if (row.continue_chat_id && row.lane_id) {
    const other = await activeContinueLaunch(env, userId, row.lane_id, row.continue_chat_id);
    if (other && other.launch_id !== row.launch_id) return continuing();
  }
  const claim = () => env.DB.prepare(`
    update cloud_launches set state = 'retrying', join_expires_at = null, join_used_at = null, join_rejoins = 0,
      join_user_code = null, approval_url = null, stages_json = null, error = null, session_id = null, sign_in_json = null, updated_at = ?, expires_at = ?
    where launch_id = ? and user_id = ? and updated_at = ? and state = ? and (? or computer_used_at is ?)
  `).bind(deps.now, deps.now + CLOUD_LAUNCH_RECORD_TTL_MS, launchId, userId, row.updated_at, row.state, keep ? 1 : 0, row.computer_used_at ?? null).run();
  let claimed: Awaited<ReturnType<typeof claim>>;
  try {
    claimed = await claim();
  } catch (error) {
    // A send started the other launch between the read above and this claim (`cloud_launches_continue`).
    // Or another launch holds the project's main folder since this one failed (`cloud_launch_primary`).
    if (error instanceof Error && /UNIQUE/i.test(error.message)) return row.continue_chat_id ? continuing() : primaryBusy();
    throw error;
  }
  if ((claimed.meta?.changes ?? 0) !== 1) return null;
  if (row.instance_id && keep) {
    // A plain computer of the account from here: the Retry's create can't take it back as its own (`replayRequest`).
    await env.DB.prepare("update cloud_computers set request_id = null where instance_id = ? and user_id = ? and request_id = ?")
      .bind(row.instance_id, userId, launchId).run();
    logCloud("cloud.launch_computer_kept", { launchId, instanceId: row.instance_id, why: "retry" });
  } else if (row.instance_id) {
    try {
      await deleteLaunchComputer(env, deps.provider!, row, deps.now, { who: "launch_retry", reason: "launch_retried" });
    } catch (error) {
      // Back as it failed, holding its computer (a cancel meanwhile keeps its own state).
      await env.DB.prepare(`
        update cloud_launches set state = 'failed', error = ?, updated_at = ? where launch_id = ? and user_id = ? and state = 'retrying'
      `).bind(row.error ?? "The launch's computer failed.", deps.now, launchId, userId).run();
      reportCloudFailure("cloud.launch_retry_delete_failed", { launchId, code: error instanceof Error ? error.name : "unknown" });
      return fail("unavailable", "DAEX Cloud can't delete the failed computer right now. Try again soon.", 503);
    }
  }
  // Released for the start below; a cancel that landed meanwhile keeps the launch cancelled.
  const released = await env.DB.prepare(`
    update cloud_launches set state = 'making', instance_id = null,
      prior_wait_count = (case when prior_wait_day = cast(?1 as integer) / 86400000 then prior_wait_count else 0 end)
        + (case when sign_in_free_opened_at / 86400000 = cast(?1 as integer) / 86400000 and sign_in_charged_at is null then 1 else 0 end),
      prior_wait_day = cast(?1 as integer) / 86400000,
      sign_in_free_at = null, sign_in_used_at = null, sign_in_free_opened_at = null, sign_in_charged_at = null,
      computer_used_at = null, snapshot_info_json = null, created_at = ?1, updated_at = ?1
    where launch_id = ? and user_id = ? and state = 'retrying'
  `).bind(deps.now, launchId, userId).run();
  if ((released.meta?.changes ?? 0) !== 1) return null;
  // Pricing v3: the first message counted as the proof of the failed computer, deleted or kept (`countStoredFirstProof`).
  // It moves to the Retry's computer: without this, `firstMessageRate` sees it counted, so the new computer
  // starts at the full price, and a Free Small at 0 credits is refused. Only the failed computer's row goes,
  // and a kept computer's ad window ends with it, so one live computer holds the proof at a time and Retries
  // never add a second ad price. One that ran at the price with ads still counts the window it opened, so the
  // Retry's create uses one more of the account's (`releaseFirstProof`). The id is
  // the stored first start's (as `startServerLaunch` counted it), never one the Retry's body names.
  const stored = row.instance_id ? parseJsonColumn<CloudServerLaunchRequest | null>(row.request_json, null, { launchId, column: "request_json" }) : null;
  const opening = stored?.chat ?? stored?.cli;
  const firstMessageId = opening ? opening.messageId ?? launchId : null;
  if (row.instance_id && firstMessageId) {
    await releaseFirstProof(env as GravityEnv, userId, row.instance_id, firstMessageId, deps.now);
  }
  logCloud("cloud.launch_retried", { userId, launchId, instanceId: row.instance_id });
  return "restarted";
}

function changedLaunchConnection(existing: LaunchRow, parsed: ParsedLaunchRequest): boolean {
  const prior = parseJsonColumn<CloudServerLaunchRequest | null>(existing.request_json, null, { launchId: existing.launch_id, column: "request_json" });
  if (prior?.chat?.automaticCloudKey || parsed.chat?.automaticCloudKey) {
    return !prior?.chat?.automaticCloudKey || !parsed.chat?.automaticCloudKey
      || prior.chat.provider !== parsed.chat.provider || prior.chat.modelId !== parsed.chat.modelId
      || prior.chat.cloudKeyVersion !== parsed.chat.expectedCloudKeyVersion;
  }
  if (!hasCloudConnection(parsed) && (!prior || !hasCloudConnection(prior))) return false;
  try {
    return !prior || JSON.stringify(cloudLaunchConnection(prior)) !== JSON.stringify(cloudLaunchConnection(parsed))
      || prior.continueChat?.chatId !== parsed.continueChat?.chatId || prior.continueChat?.machineKey !== parsed.continueChat?.machineKey;
  } catch { return true; }
}

/**
 * Starts one launch, as `POST /cloud/launches` does: for the route, and for
 * an automation's run (C9) with no request. The same checks, the same one
 * create path; 201 for a computer this call made, 200 for a launch that was
 * already started, or the refusal.
 */
// A fresh computer has no machine-specific setup to fall back to. Check the
// account before provisioning. A restore or a custom setup needs the destination
// host to resolve its own route. No key material goes into the launch record.
// Check the account switch before provisioning. A disabled automatic Gemini
// key must stop the launch instead of falling back to a Google login.
async function nativeCloudKeyRefusal(
  deps: LaunchRouteDeps, provider: "claude" | "codex" | "antigravity" | "grok", version: string, explicit: boolean,
) {
  const allowed = await deps.cloudNativeKeyAllowed?.(provider, version, explicit).catch(() => null) ?? null;
  return allowed ? null : fail("key_unavailable", allowed === null
    ? "Couldn’t check Cloud key access. Try again."
    : "This key is off or the default changed. Check Cloud access in Providers.", 400);
}

async function cloudChatStartRefusal(env: Pick<CloudEnv, "CLOUD_CLAUDE_SUBSCRIPTION">, parsed: ParsedLaunchRequest, deps: LaunchRouteDeps, retry: boolean) {
  const chat = parsed.chat;
  if (chat?.automaticCloudKey && (!allowsAutomaticCloudKey(parsed) || !isCloudKeyVersion(chat.expectedCloudKeyVersion)
    || (retry && chat.cloudKeyVersion !== chat.expectedCloudKeyVersion))) {
    return fail("key_unavailable", "Start a new chat to confirm the Cloud API key.", 400);
  }
  if (hasCloudConnection(parsed)) {
    let direct;
    try { direct = cloudLaunchConnection(parsed); }
    catch { return fail("key_unavailable", CLOUD_CONNECTION_MISMATCH, 400); }
    if (!direct || !await deps.cloudConnectionAvailable?.(direct.route, direct.mode, !!parsed.continueChat).catch(() => false)) {
      return fail("key_unavailable", "This API connection changed or is unavailable on DAEX Cloud. Check the key and model in Providers.", 400);
    }
    parsed.disableAutomaticApiKey = true;
    return null;
  }
  const target = chat ?? parsed.cli;
  if (target && needsCloudConsoleKey(target.provider, target.modelId)) {
    return fail("key_unavailable", "Choose a Console key and plan in OpenCode before continuing.", 400);
  }
  if (parsed.continueChat) return null;
  const unattended = cloudLaunchIsUnattended(parsed);
  if (parsed.cli) {
    const { provider } = parsed.cli;
    const controls = (parsed.cli.switchedFrom ? undefined : parsed.launch?.cli) as
      { presetId?: unknown; credentialId?: unknown; instanceId?: unknown; cloudKeyVersion?: unknown } | undefined;
    const refusal = unattended && unattendedCloudCliRefusal(provider, controls);
    if (refusal) return fail("key_required", refusal, 400);
    // A CLI never opts in through the new-chat setting. A deliberately chosen
    // key is bound before we allocate a computer, just like the Chat route.
    if ((provider === "claude" || provider === "codex" || provider === "grok") && !controls?.presetId && controls?.credentialId === "default") {
      if (controls.instanceId) return fail("key_unavailable", "Choose one account or one API key for this CLI session.", 400);
      if (!retry && parsed.madeBy?.kind === "automation" && !deps.cloudKeyVersion) return null;
      const version = await deps.cloudKeyVersion?.(provider, true).catch(() => undefined);
      if (!isCloudKeyVersion(version) || (retry && parsed.cli.cloudKeyVersion !== version)
        || (controls.cloudKeyVersion !== undefined && controls.cloudKeyVersion !== version)) {
        return fail("key_unavailable", "The chosen API key changed or is unavailable. Check it in Providers before starting this CLI session.", 400);
      }
      const blocked = await nativeCloudKeyRefusal(deps, provider, version, true);
      if (blocked) return blocked;
      parsed.cli.cloudKeyVersion = version;
    } else if (parsed.cli.cloudKeyVersion !== undefined) {
      return fail("key_unavailable", "Start a new CLI session to change its sign-in.", 400);
    }
    return null;
  }
  if (!chat) return null;
  const { provider } = chat;
  if (provider !== "claude" && provider !== "codex" && provider !== "antigravity" && provider !== "grok") return null;
  const launch = parsed.launch as { chat?: { create?: Record<string, unknown> }; parentGrant?: unknown } | undefined;
  const create = chat.switchedFrom ? undefined : launch?.chat?.create;
  if (create?.presetId || (create?.credentialId && create.credentialId !== "default")) {
    return chat.expectedCloudKeyVersion === undefined ? null
      : fail("key_unavailable", "Choose one sign-in for the new Cloud chat.", 400);
  }
  // Confirmation records the slot for retry. It never grants a Settings
  // default the billing permission of an explicit per-chat override.
  const explicit = !chat.automaticCloudKey && (chat.credentialId === "default" || create?.credentialId === "default");
  const automation = parsed.madeBy?.kind === "automation";
  if (unattended && !explicit && provider !== "antigravity" && provider !== "grok") {
    return fail("key_required", "Cloud automations need an API key for Claude or Codex. Select Use key in the automation or choose another model.", 400);
  }
  // Scheduled starts have no account bearer token. The registered selection
  // is checked on the computer before any turn can run.
  if (automation && explicit && !deps.cloudKeyVersion) return null;
  const allowDefault = !retry && !unattended && !parsed.disableAutomaticApiKey && !chat.switchedFrom
    && (!parsed.madeBy || parsed.madeBy.kind === "person") && !launch?.parentGrant
    && !create?.instanceId && !create?.disableAutomaticApiKey;
  if ((allowDefault || explicit || chat.automaticCloudKey) && !create?.instanceId) {
    const version = await deps.cloudKeyVersion?.(provider, explicit).catch(() => undefined);
    // A Retry cannot turn an unversioned legacy selection or a replacement
    // into consent. Only the record, never the caller, supplies the old pin.
    if (isCloudKeyVersion(version) && (!retry || chat.cloudKeyVersion === version)) {
      if (chat.expectedCloudKeyVersion !== undefined && chat.expectedCloudKeyVersion !== version) {
        return fail("key_unavailable", "The Cloud API key changed. Review the new key before sending.", 400);
      }
      const blocked = await nativeCloudKeyRefusal(deps, provider, version, explicit);
      if (blocked) return blocked;
      delete chat.expectedCloudKeyVersion;
      chat.cloudKeyVersion = version;
      if (explicit) chat.credentialId = "default";
      return null;
    }
  }
  if (chat.automaticCloudKey) return fail("key_unavailable", "The Cloud default key is unavailable or turned off. Review it in Providers.", 400);
  if (!explicit && (provider === "antigravity" || provider === "grok")) {
    if (retry && chat.cloudKeyVersion !== undefined) {
      return fail("key_unavailable", "Start a new chat to confirm the Cloud API key.", 400);
    }
    return null;
  }
  if (planRunsInCloudChat(env, provider) && !explicit && !chat.expectedCloudKeyVersion && !chat.cloudKeyVersion) return null;
  return explicit
    ? fail("key_unavailable", "The chosen API key is unavailable on DAEX Cloud. Check its computers, test it or replace it in Providers.", 400)
    : fail("cli_only", cliOnlySubscriptionSentence(provider), 400);
}

/** Whether this provider's subscription may run in Cloud Chat (`providerPlans.ts`). The computer signs in, or has the saved sign-in. */
function planRunsInCloudChat(env: Pick<CloudEnv, "CLOUD_CLAUDE_SUBSCRIPTION" | "CLOUD_CODEX_SUBSCRIPTION">, provider: string): boolean {
  return provider === "claude" ? providerPlanSwitchOn(env.CLOUD_CLAUDE_SUBSCRIPTION) : provider === "codex" && providerPlanSwitchOn(env.CLOUD_CODEX_SUBSCRIPTION);
}

export async function startServerLaunch(
  env: CloudEnv,
  userId: string,
  parsed: ParsedLaunchRequest,
  deps: LaunchRouteDeps,
  /**
   * `retry`: a Retry, whose refusal never deletes a launch that was there before it, nor its messages.
   * `restarted`: this start follows a Retry that deleted the launch's failed computer (`restartFailedLaunch`).
   * `request`: a person's own start (the route), whose first message is its new computer's ad-price proof.
   * `exactSize`: the request named its size exactly, not only by a tier (`parsed` keeps no `shapeId` for one that has a tier).
   */
  options: { retry?: boolean; restarted?: boolean; request?: Request; exactSize?: boolean } = {},
): Promise<Response> {
  const { now } = deps;
  const launchId = parsed.launchId;
  // Saved CLI wake messages can enter here directly, without the HTTP launch parser.
  if (parsed.continueChat?.kind === "cli" && isAdeFreeModelId(parsed.chat?.modelId)) {
    return fail("invalid_model", ADE_FREE_MODELS_CHAT_ONLY_MESSAGE, 400);
  }

  const existing = await readLaunch(env, launchId);
  if (existing && existing.user_id === userId && existing.state !== "draft" && changedLaunchConnection(existing, parsed)) {
    return fail("key_unavailable", CLOUD_CONNECTION_MISMATCH, 409);
  }
  // A Retry of a chat the person moved to a free model: the request the record holds is what runs.
  if ((options.restarted || options.retry) && existing) {
    parsed = keepSelectedLaunchRoute(existing, parsed);
  }
  // The id finds a computer in the shared provider list, so it can only ever be one account's.
  if (existing && existing.user_id !== userId) return badRequest("That launch id can't be used.");
  if (existing && !parsed.shapeId) {
    const before = parseJsonColumn<CloudServerLaunchRequest | null>(existing.request_json, null, { launchId, column: "request_json" });
    // Nobody picked a size, and the app's Retry only repeats the one the launch moved up to: the size first asked for
    // stays, so a Retry with no hours or no room for the bigger one still starts there (`startSizeOf`).
    if (options.retry && !options.exactSize && before?.sizeChoice === "default" && parsed.sizeChoice === "default" && parsed.sizeId === recordSizeOf(sizeOfKey(existing.size_id)).sizeId) {
      parsed = { ...parsed, sizeId: before.sizeId };
    }
    // An app that knows only tiers sends its Retry without the `shapeId` the record gave it: the size stays.
    if (!options.exactSize && before?.shapeId && before.sizeId === parsed.sizeId) parsed = { ...parsed, shapeId: before.shapeId };
  }
  const replyRow = async (row: LaunchRow, status = 200): Promise<Response> => {
    const answer = recordOf(row, now);
    await withSignInFacts(env, [{ row, answer }], deps);
    return json(answer, status);
  };
  // The same launch again answers what it is now. A start whose create didn't
  // finish (`making` with no computer) goes on, and the create's own replay
  // gives back a computer an earlier attempt made.
  if (existing && existing.state !== "draft" && !(existing.state === "making" && !existing.instance_id)) {
    return await replyRow(existing, 200);
  }
  // One launch continues one chat on one lane: a second start (another device, a resend) answers the first.
  if (parsed.continueChat && (!existing || existing.state === "draft")) {
    const running = await activeContinueLaunch(env, userId, parsed.lane.id, parsed.continueChat.chatId);
    if (running) return await replyRow(running, 200);
  }
  // Only a launch that is new here: a start of one already making its computer goes on to the create's replay.
  if (!existing || existing.state === "draft") {
    const refusal = await deps.refuseNewLaunch?.();
    if (refusal) return refusal;
  }
  // restartFailedLaunch has already put a Retry back in "making".
  if (!existing || existing.state === "draft" || hasCloudConnection(parsed) || parsed.chat?.automaticCloudKey
    || (options.restarted && (parsed.chat?.credentialId || parsed.chat?.cloudKeyVersion || parsed.cli?.cloudKeyVersion))) {
    const routeRefusal = await cloudChatStartRefusal(env, parsed, deps, !!options.retry || !!options.restarted);
    if (routeRefusal) return routeRefusal;
  }
  if (!deps.provider) return fail("unavailable", "DAEX Cloud can't make a computer right now. Try again soon.", 503);
  if (!env.CLOUD_LAUNCH_JOIN_KEY?.trim()) {
    reportCloudFailure("cloud.launch_join_key_missing");
    return fail("unavailable", "DAEX Cloud can't start a lane here right now. Try again soon.", 503);
  }

  // A private repository with no git credential that follows the account: refused before anything is made.
  const guard = hostedRepoGuard(env, userId, parsed.project.origin);
  if (GIT_ORIGIN.test(parsed.project.origin)) {
    if (!await env.DB.prepare(`select 1 where ${guard.sql}`).bind(...guard.binds).first()) return notFound();
  } else if (deps.gitCheck) {
    const git = await deps.gitCheck(parsed.project.origin);
    if (!git.ok) {
      // A refusal a person can fix (install the App, connect GitHub), but one a
      // regression in the GitHub connect would multiply: Sentry sees one per
      // code an hour (`reportCloudFailure`), with the code as a tag only.
      reportCloudFailure(`cloud.launch_refused_git.${git.code}`, { userId, launchId, reason: git.code }, "cloud_git");
      // `github_app_not_installed` carries the page that fixes it (`installUrl`: the
      // App's install page, or the installation's settings when only this repository
      // is missing), why (`reason`) and the button's words (`actionLabel`).
      return fail(git.code, git.message, 403, git.code === "github_app_not_installed"
        ? { installUrl: git.installUrl, reason: git.reason, actionLabel: git.actionLabel }
        : undefined);
    }
  }

  // Files first: each one named must already be here, at the size it says (checked in parallel).
  const attachments = launchAttachmentsOf(parsed);
  if (attachments.length) {
    const bucket = env.CLOUD_CHATS;
    const heads = bucket
      ? await Promise.all(attachments.map((file) => bucket.head(r2KeyOf(userId, launchId, file.fileId))))
      : attachments.map(() => null);
    for (let index = 0; index < attachments.length; index += 1) {
      const file = attachments[index]!;
      const head = heads[index];
      if (!head || head.size !== file.sizeBytes) return badRequest(`Upload "${file.name}" first, then start the launch.`);
    }
  }

  // The unique index protects an exact origin. A primary launch that started
  // before publication or a rename still holds this project's checkout.
  if (parsed.checkoutMode === "primary") {
    const addresses = await projectKeysOf(env.DB, userId, parsed.project.origin);
    if (addresses.length > 1 && await env.DB.prepare(`
      select 1 from cloud_launches where user_id = ? and project_origin in (select value from json_each(?))
        and launch_id <> ? and state not in ('failed','cancelled','done')
        and json_valid(request_json) and json_extract(request_json, '$.checkoutMode') = 'primary' limit 1
    `).bind(userId, JSON.stringify(addresses), launchId).first()) return primaryBusy();
  }
  if ((options.retry || options.restarted) && !parsed.chat?.automaticCloudKey) parsed = { ...parsed, disableAutomaticApiKey: true };
  const requestJson = JSON.stringify(parsed);
  const expiresAt = now + CLOUD_LAUNCH_RECORD_TTL_MS;
  // A default-size launch of a repository whose setup needed a bigger size starts there (the request keeps what was asked).
  let salt = newJoinSalt();
  const [start, initialJoinCode] = await Promise.all([
    startSizeOf(env, userId, parsed, now),
    joinCodeOf(env, launchId, salt),
  ]);
  const autoSize = start.remembered ? "remembered" : null;
  let linuxSize = start.size;
  let remembered = start.remembered;
  // The join code's salt and hash land with the claim, before the provider is
  // called, so a retry after a lost create answer works the same code out again.
  let joinCode = initialJoinCode!;
  // One write: a draft becomes the launch, or a new row is the launch. A start
  // racing this one changes nothing here, goes on into the create, and is
  // answered by its replay (409 while the first create is in flight).
  const claim = async () => await env.DB.prepare(`
    insert into cloud_launches (launch_id, user_id, state, kind, size_id, auto_size, project_origin, lane_id, lane_name, request_json, join_salt, join_hash, created_at, updated_at, expires_at,
      continue_machine_key, continue_chat_id)
    select ?, ?, 'making', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? where ${guard.sql}
    on conflict (launch_id) do update set state = 'making', kind = excluded.kind, size_id = excluded.size_id, auto_size = excluded.auto_size,
      project_origin = excluded.project_origin, lane_id = excluded.lane_id, lane_name = excluded.lane_name,
      request_json = excluded.request_json, join_salt = excluded.join_salt, join_hash = excluded.join_hash,
      created_at = excluded.created_at, updated_at = excluded.updated_at, expires_at = excluded.expires_at,
      continue_machine_key = excluded.continue_machine_key, continue_chat_id = excluded.continue_chat_id
    where cloud_launches.user_id = excluded.user_id and cloud_launches.state = 'draft'
  `).bind(
    launchId, userId, parsed.kind, sizeKeyOf(start.size), autoSize, parsed.project.origin, parsed.lane.id, parsed.lane.name, requestJson, salt, await sha256Hex(joinCode), now, now, expiresAt,
    parsed.continueChat?.machineKey ?? null, parsed.continueChat?.chatId ?? null, ...guard.binds,
  ).run();
  let claimed: D1Result;
  try {
    claimed = await claim();
  } catch (error) {
    if (parsed.checkoutMode === "primary" && error instanceof Error && /UNIQUE.*project_origin/i.test(error.message)) {
      return primaryBusy();
    }
    // Two starts raced to continue the same chat: the unique index let one in, and this one answers it.
    if (parsed.continueChat && error instanceof Error && /UNIQUE/i.test(error.message)) {
      const running = await activeContinueLaunch(env, userId, parsed.lane.id, parsed.continueChat.chatId);
      if (running) return await replyRow(running, 200);
    }
    throw error;
  }
  const claimedDraft = existing?.state === "draft" && (claimed.meta?.changes ?? 0) === 1;
  if ((claimed.meta?.changes ?? 0) !== 1) {
    const row = await readLaunch(env, launchId);
    if (GIT_ORIGIN.test(parsed.project.origin) && (!row || row.state === "draft")) return notFound();
    if (!row || row.user_id !== userId) return badRequest("That launch id can't be used.");
    // Not ours to make: another start holds it (or it's a retry of one that never got a computer).
    if (!(row.state === "making" && !row.instance_id)) return await replyRow(row, 200);
    // A retry: the salt the first attempt kept, so the computer it may have made has this code.
    // Every claim writes the salt, so a `making` row always has one.
    if (!row.join_salt) {
      reportCloudFailure("cloud.launch_join_salt_missing", { launchId });
      return fail("unavailable", "DAEX Cloud can't start a lane here right now. Try again soon.", 500);
    }
    salt = row.join_salt;
    joinCode = (await joinCodeOf(env, launchId, salt))!;
    if (options.restarted) {
      // A Retry deleted the failed computer: nothing of the first attempt is
      // left to replay, so this start is a new one. It takes the size chosen
      // now (a repository that since needed Medium starts there) and the
      // request as sent now (its size choice is what a setup move checks).
      await env.DB.prepare(`
        update cloud_launches set size_id = ?, auto_size = ?, request_json = ?, updated_at = ?
        where launch_id = ? and user_id = ? and state = 'making' and instance_id is null
      `).bind(sizeKeyOf(start.size), autoSize, requestJson, now, launchId, userId).run();
    } else {
      // A create still in flight, or one whose answer was lost: the computer it may have made is the size it chose.
      linuxSize = sizeOfKey(row.size_id) ?? linuxSize;
      remembered = row.auto_size === "remembered";
    }
  }

  // The first message is row 1 of the launch's messages: sent once, as the chat's first message.
  // A draft's earlier start that was refused may have left one: the start that turned the
  // draft into the launch replaces it with its prompt, and so does a Retry (its prompt or
  // model may have changed, and the failed attempt's row 1 can't be delivered); any other
  // start keeps what is there.
  const opening = parsed.chat ?? parsed.cli;
  if (opening) {
    const first = firstMessageStatement(env, launchId, userId, opening, now);
    if (claimedDraft) await env.DB.batch([dropFirstMessageStatement(env, launchId), first]);
    else if (options.restarted) await env.DB.batch([dropFirstMessageStatement(env, launchId, "retry"), first]);
    else await first.run();
  }

  const size: CloudSize = parsed.os === "mac" ? MAC_SIZE : linuxSize;
  const metadata: Record<string, string> = {
    [CLOUD_LANE_METADATA.laneId]: parsed.lane.id,
    [CLOUD_LANE_METADATA.laneName]: parsed.lane.name,
    [CLOUD_LANE_METADATA.projectOrigin]: parsed.project.origin,
    // Known before the computer names it: a computer that outlives its launch (a cancel's keep) still says where its lane goes on.
    ...(parsed.lane.existingBranch ? { [CLOUD_LANE_METADATA.branch]: parsed.lane.existingBranch } : {}),
    [CLOUD_LAUNCH_METADATA.launchId]: launchId,
    ...(parsed.madeBy?.kind === "automation" ? { ade_made_by_agent: "automation" } : {}),
    ...(parsed.madeBy?.kind === "agent" ? { ade_made_by_agent: parsed.madeBy.agent } : {}),
    ...(parsed.madeBy?.kind === "agent" && parsed.madeBy.chatSessionId ? { ade_made_by_chat: parsed.madeBy.chatSessionId } : {}),
    created_by: "ade",
    // The same id as the launch: a repeated start finds the computer it made.
    ade_request_id: launchId,
  };
  // A Mac may wait in line for a free Mac (up to an hour) before its brain can join: its window holds that long too.
  const joinExpiresAt = now + CLOUD_LAUNCH_JOIN_TTL_MS + (parsed.os === "mac" ? MAC_QUEUE_JOIN_GRACE_MS : 0);
  const joinHash = await sha256Hex(joinCode);
  // Pricing v3: a person's first message (never an automation's or an agent's) is the new computer's proof
  // (`adProof.ts`), under the launch id or the saved chat or CLI's own id on continuation.
  // The app's later `/sent` of the same message is a repeat.
  const person = !parsed.madeBy || parsed.madeBy.kind === "person";
  // A person's chat on a DAEX Free Model: record the launching device's stand-in viewer once
  // the launch has passed validation and claimed its `cloud_launches` row (before `createAt`, so
  // timed-out starts adopted later by cron or polling still preserve the launching device's IP/UA).
  // `claimLaunchViewer` and `freeModelAdGate` only honor it once `instance_id` is linked, and any
  // refused/cancelled/failed create deletes it below.
  const launchViewerChatId = `launch:${launchId}`;
  const isPersonFreeModelChat = Boolean(parsed.chat && isAdeFreeModelId(parsed.chat.modelId) && person && options.request);
  if (isPersonFreeModelChat && options.request) {
    await noteFreeModelLaunch(env, userId, options.request, launchId, now).catch((error: unknown) => {
      reportCloudFailure("cloud.free_models.launch_note_failed", { message: error instanceof Error ? error.message : "unknown" });
    });
  }
  let adProof: FirstMessageProof | undefined;
  if (opening && person && options.request && (opening.prompt.trim() || opening.attachments?.length)) {
    // A continuation moves to a new computer. Check the saved kind across
    // machines, allowing an upload still in flight, never a known shell.
    const continued = parsed.continueChat;
    const copy = continued?.kind === "cli" ? await adCopyPlace(env, userId, continued.chatId, null) : null;
    if (!copy || copy.place === "unsaved" || (copy.place === "here" && copy.cli)) {
      adProof = { request: options.request, chatId: continued?.chatId ?? launchId, messageId: opening.messageId };
    }
  }
  const createStartedAt = Date.now();
  const isMac = parsed.os === "mac";
  const targets = await readUpdateTargets(env);
  const requestedChannel = isMac ? parsed.channel ?? "stable" : launchChannel(targets, parsed.channel);
  const effectiveChannel = requestedChannel === "beta" || (!isMac && await accountOnBeta(env, userId, now)) ? "beta" : "stable";
  const activeTemplateVersion = isMac ? null : channelTemplate(targets, effectiveChannel);
  // Strictly server-side snapshot lookup scoped to authenticated `userId`. Clients NEVER pass a snapshot name.
  const snapshotInstanceType = size.type === "default" || size.type === "vm" ? size.type : null;
  const snapshotsEligible = !isMac
    && (parsed.kind === "chat" || parsed.kind === "lane")
    && snapshotInstanceType != null
    && await repoSnapshotsEnabled(env);
  const { provider } = deps;
  const createAt = async (at: CloudSize): Promise<CreateComputerOutcome> => {
    // Written with the computer: the same start sent twice can fall back to the asked size in one and get the remembered one in the other.
    const madeAt = remembered && !isMac ? sizeKeyOf(at) : null;
    const resolvedSnapshot = snapshotsEligible && snapshotInstanceType
      ? await resolveLaunchSnapshot(env, {
        userId,
        repoOrigin: parsed.project.origin,
        setupKey: setupKeyOf(parsed),
        instanceType: snapshotInstanceType,
        channel: effectiveChannel,
        activeTemplateVersion,
        maxDiskGb: at.diskMaxGb,
        enabled: true,
      })
      : null;
    const serverEnv: Record<string, string> = {
      [CLOUD_LAUNCH_ENV.launchId]: launchId,
      [CLOUD_LAUNCH_ENV.join]: joinCode,
      ...(resolvedSnapshot
        ? {
          [CLOUD_SNAPSHOT_ENV.used]: "1",
          ...(resolvedSnapshot.commitSha ? { [CLOUD_SNAPSHOT_ENV.commitSha]: resolvedSnapshot.commitSha } : {}),
          ...(resolvedSnapshot.lockfileFingerprint ? { [CLOUD_SNAPSHOT_ENV.lockfileFingerprint]: resolvedSnapshot.lockfileFingerprint } : {}),
        }
        : {}),
    };
    return await deps.createComputer(userId, provider, {
      ...(adProof ? { adProof } : {}),
      // The disk this repository's setup needed before: no fill, restart and setup again.
      setupDiskGb: await rememberedSetupDiskGb(env, userId, parsed.project.origin, setupKeyOf(parsed), now),
      ...(resolvedSnapshot
        ? {
          repoSnapshot: {
            id: resolvedSnapshot.id,
            snapshotName: resolvedSnapshot.snapshotName,
            baseTemplateVersion: resolvedSnapshot.baseTemplateVersion,
            diskGb: resolvedSnapshot.diskGb,
            sizeBytes: resolvedSnapshot.sizeBytes,
            region: resolvedSnapshot.region,
          },
        }
        : {}),
      snapshotEligible: snapshotsEligible,
      body: {
        name: computerNameOf(parsed.lane.name),
        type: at.type,
        resources: { cpu: at.cpu, memory: at.memoryGb },
        metadata,
        // A Mac has no public ports: its brain reaches the account outward, and its wake is a new Mac.
        ...(isMac ? {} : { publicPorts: [{ port: WAKE_PORT, label: "ADE wake" }] }),
        // A Mac's drive brings its own DAEX, so the Linux image's launch floor doesn't move it to beta.
        channel: requestedChannel,
      },
      serverEnv,
      ...(isMac ? { mac: true } : {}),
      // A computer this call made: its join window opens with the adoption, in
      // one batch. It holds exactly this call's code, so the hash is rewritten to
      // match it (a start retried across a key rotation works the code out under
      // the new key); a replay keeps the hash the first attempt wrote.
      onMade: (instance) => {
        const actuallyUsedSnapshot = Boolean(resolvedSnapshot && instance.metadata[CLOUD_REPO_SNAPSHOT_METADATA] === "1");
        const finalSnapshotInfo: CloudLaunchSnapshotInfo | null = snapshotsEligible
          ? snapshotInfoFor(actuallyUsedSnapshot)
          : null;
        return [
          env.DB.prepare(`
            update cloud_launches
               set instance_id = ?,
                   size_id = coalesce(?, size_id),
                   auto_size = case when ? then ? else auto_size end,
                   join_hash = case when instance_id = ? and join_used_at is not null then join_hash else ? end,
                   join_expires_at = case
                     when instance_id = ? and join_used_at is not null then coalesce(join_expires_at, ?)
                     when instance_id = ? and join_expires_at is not null and join_expires_at > ? then join_expires_at
                     else ?
                   end,
                   join_used_at = case when instance_id = ? and join_used_at is not null then join_used_at else null end,
                   join_rejoins = case when instance_id = ? and join_used_at is not null then join_rejoins else 0 end,
                   join_user_code = case when instance_id = ? and join_used_at is not null then join_user_code else null end,
                   snapshot_info_json = ?,
                   state = case when state = 'making' then 'joining' else state end,
                   updated_at = ?
             where launch_id = ?
          `).bind(
            instance.id,
            madeAt,
            madeAt == null ? 0 : 1,
            at === size ? "remembered" : null,
            instance.id,
            joinHash,
            instance.id,
            joinExpiresAt,
            instance.id,
            joinExpiresAt,
            joinExpiresAt,
            instance.id,
            instance.id,
            instance.id,
            finalSnapshotInfo ? JSON.stringify(finalSnapshotInfo) : null,
            now,
            launchId,
          ),
        ];
      },
    });
  };
  let outcome: CreateComputerOutcome;
  try {
    outcome = await createAt(size);
  } catch (error) {
    // No room at the size this repository's setup needed before: the person asked for another one, so the launch
    // starts there, and its setup moves it up again if it needs to and there is room by then.
    if (!remembered || isMac || !isNoRoomError(error)) throw error;
    const asked = launchSizeOf(parsed);
    await env.DB.prepare("update cloud_launches set size_id = ?, auto_size = null, updated_at = ? where launch_id = ? and state = 'making' and instance_id is null")
      .bind(sizeKeyOf(asked), now, launchId).run();
    logCloud("cloud.launch_remembered_size_full", { launchId, remembered: size.id, asked: asked.id });
    outcome = await createAt(asked);
  }
  if (outcome.kind === "replayed") {
    // An earlier start made this computer, with the code worked out from the same salt.
    const replaySnapshotInfo: CloudLaunchSnapshotInfo | null = snapshotsEligible
      ? snapshotInfoFor(outcome.instance.metadata[CLOUD_REPO_SNAPSHOT_METADATA] === "1")
      : null;
    await env.DB.prepare(`
      update cloud_launches set instance_id = coalesce(instance_id, ?), join_expires_at = coalesce(join_expires_at, ?),
        snapshot_info_json = coalesce(snapshot_info_json, ?),
        state = case when state = 'making' then 'joining' else state end, updated_at = ?
      where launch_id = ?
    `).bind(outcome.instance.id, joinExpiresAt, replaySnapshotInfo ? JSON.stringify(replaySnapshotInfo) : null, now, launchId).run();
  } else if (outcome.kind !== "made") {
    // Refused (hours, computers, disk): nothing was made, and the launch goes
    // back to what it was (a draft keeps its files), so the same start can be
    // sent again once the reason is gone. A create still in flight keeps it.
    if (outcome.kind === "refused") {
      // One batch, messages first: they go only while the launch is still this unmade start.
      const dropLaunchViewer = isPersonFreeModelChat
        ? [env.DB.prepare("delete from cloud_free_model_viewers where user_id = ? and chat_id = ?").bind(userId, launchViewerChatId)]
        : [];
      if (existing?.state === "draft") {
        // Its first message goes too; the next start writes its own.
        await env.DB.batch([
          refusedStartMessagesStatement(env, launchId, "first"),
          env.DB.prepare("update cloud_launches set state = 'draft', expires_at = ?, updated_at = ? where launch_id = ? and state = 'making' and instance_id is null")
            .bind(existing.expires_at, now, launchId),
          ...dropLaunchViewer,
        ]);
      } else if (!options.retry || !existing) {
        // Its messages go with it; the same start sent again writes them again.
        await env.DB.batch([
          refusedStartMessagesStatement(env, launchId, "all"),
          env.DB.prepare("delete from cloud_launches where launch_id = ? and state = 'making' and instance_id is null").bind(launchId),
          ...dropLaunchViewer,
        ]);
      } else if (dropLaunchViewer.length) {
        await env.DB.batch(dropLaunchViewer);
      }
    }
    return createAnswerOf(outcome);
  }
  const after = (await readLaunch(env, launchId))!;
  // A cancel landed while the computer was being made: it goes now.
  if (after.state === "cancelled" && after.instance_id) await deleteLaunchComputer(env, deps.provider, after, deps.now, CANCEL_DELETE, { owe: true });
  if (isPersonFreeModelChat && (after.state === "cancelled" || after.state === "failed")) {
    await env.DB.prepare("delete from cloud_free_model_viewers where user_id = ? and chat_id = ?").bind(userId, launchViewerChatId).run().catch((error: unknown) => {
      reportCloudFailure("cloud.free_models.launch_note_cleanup_failed", { message: error instanceof Error ? error.message : "unknown" });
    });
  }
  // `createMs`: the provider's create alone (Lane 5's per-repository snapshots measure against it); `msSinceStart`: since the launch began.
  logCloud("cloud.launch_started", {
    userId,
    launchId,
    instanceId: after.instance_id,
    launchKind: parsed.kind,
    os: parsed.os === "mac" ? "mac" : "linux",
    replay: outcome.kind === "replayed",
    snapshotUsed: parseJsonColumn<CloudLaunchSnapshotInfo | null>(after.snapshot_info_json ?? null, null, { launchId, column: "snapshot_info_json" })?.used === true,
    createMs: Date.now() - createStartedAt,
    msSinceStart: msSinceLaunchStart(after, Date.now()),
  });
  return json(await withMacFacts(env, recordOf(after, now), userId), outcome.kind === "made" ? 201 : 200);
}

/* ---- A computer with nothing on it (`kind: "machine"`) ---- */

/**
 * The server setting that turns `machine` launches on: the ADE version that
 * runs them (`cloudBootLaunch.ts` signs in and stops). Unset (the default),
 * every `machine` launch, and so every server move, is refused with
 * `machine_launch_unavailable`, and an ADE app falls back to its own way.
 * Set, it is the new computer's `ADE_MIN_VERSION`: the image's entrypoint
 * installs it before the brain's first start, so an image whose own ADE
 * predates `machine` never reads the launch.
 */
export const MACHINE_LAUNCH_MIN_VERSION_SETTING = "machine_launch_min_version";
/** The same shape as a client's `ADE_MIN_VERSION` (`CLIENT_ENV` in routes.ts). */
const ADE_VERSION = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?$/;

/** The ADE version a `machine` launch's computer installs, or null while they're off. */
export async function machineLaunchMinVersion(env: CloudEnv): Promise<string | null> {
  const value = (await readSetting(env, MACHINE_LAUNCH_MIN_VERSION_SETTING))?.trim() ?? "";
  return ADE_VERSION.test(value) ? value : null;
}

export const MACHINE_LAUNCH_UNAVAILABLE = "machine_launch_unavailable";
const machineLaunchUnavailable = () =>
  fail(MACHINE_LAUNCH_UNAVAILABLE, "Making a computer from here needs the next DAEX update. Try again after it ships.", 409);

/** A `machine` launch to start: from `POST /cloud/launches`, or a move's new computer (`moves.ts`). */
export type MachineLaunchInput = {
  launchId: string;
  size: CloudSize;
  name: string;
  /** The app's update track, as asked; left out is chosen as for any launch (`launchChannel`). */
  channel: CloudUpdateChannel | null;
  /** A move: the computer this one replaces. Its disk carries over, under the plan's limits as a move. */
  moveFromInstanceId?: string | null;
  /** A server move onto a smaller disk (`CreateComputerExtras.moveDiskGb`). */
  moveDiskGb?: number | null;
  /** More metadata for the computer (a move's lane facts, `ade_moved_from`). */
  metadata?: Record<string, string>;
};

/** `POST /cloud/launches` with `kind: "machine"`: a person's new computer, from the web or the phone. */
async function handleMachineStart(env: CloudEnv, userId: string, body: Record<string, unknown>, deps: LaunchRouteDeps): Promise<Response> {
  const launchId = typeof body.launchId === "string" ? body.launchId.trim().toLowerCase() : "";
  if (!UUID.test(launchId)) return badRequest("A launch needs a launch id (a UUID).");
  const size = newComputerSizeOf(body);
  if (!size) return badRequest("That size isn't one DAEX Cloud offers.");
  const madeBy = body.madeBy && typeof body.madeBy === "object" ? body.madeBy as Record<string, unknown> : null;
  if (madeBy && madeBy.kind !== "person") return fail("person_only", "Only you can make a new computer this way. Ask in DAEX.", 403);
  if (body.name != null && !shortString(body.name, 60)) return badRequest("That name isn't valid.");
  return await startMachineLaunch(env, userId, {
    launchId,
    size,
    name: shortString(body.name, 60) ?? "DAEX computer",
    channel: readUpdateChannel(body.channel),
  }, deps);
}

/**
 * Starts a `machine` launch: the same one create path, join code and records
 * as a lane's (`startServerLaunch`), with no project, lane or chat. 201 for a
 * computer this call made, 200 for the same launch again, or the refusal. The
 * computer signs in, writes its machine key, and reports `done`.
 */
export async function startMachineLaunch(env: CloudEnv, userId: string, input: MachineLaunchInput, deps: LaunchRouteDeps): Promise<Response> {
  const { now } = deps;
  const { launchId, size } = input;
  const existing = await readLaunch(env, launchId);
  if (existing && (existing.user_id !== userId || existing.kind !== "machine")) return badRequest("That launch id can't be used.");
  // The same launch again answers what it is; a start whose create didn't finish goes on into the create's replay.
  if (existing && !(existing.state === "making" && !existing.instance_id)) return json(recordOf(existing, now), 200);
  const minVersion = await machineLaunchMinVersion(env);
  if (!minVersion) return machineLaunchUnavailable();
  if (!existing) {
    const refusal = await deps.refuseNewLaunch?.();
    if (refusal) return refusal;
  }
  if (!deps.provider) return fail("unavailable", "DAEX Cloud can't make a computer right now. Try again soon.", 503);
  if (!env.CLOUD_LAUNCH_JOIN_KEY?.trim()) {
    reportCloudFailure("cloud.launch_join_key_missing");
    return fail("unavailable", "DAEX Cloud can't make a computer right now. Try again soon.", 503);
  }
  let salt = existing?.join_salt ?? newJoinSalt();
  if (!existing) {
    const facts = { launchId, kind: "machine", ...sizeFactsOf(size), type: size.type, name: input.name, movedFrom: input.moveFromInstanceId ?? null };
    const firstHash = await sha256Hex((await joinCodeOf(env, launchId, salt))!);
    const claimed = await env.DB.prepare(`
      insert into cloud_launches (launch_id, user_id, state, kind, size_id, request_json, join_salt, join_hash, created_at, updated_at, expires_at)
      values (?, ?, 'making', 'machine', ?, ?, ?, ?, ?, ?, ?) on conflict (launch_id) do nothing
    `).bind(launchId, userId, sizeKeyOf(size), JSON.stringify(facts), salt, firstHash, now, now, now + CLOUD_LAUNCH_RECORD_TTL_MS).run();
    if ((claimed.meta?.changes ?? 0) !== 1) {
      // Another start of the same id got in first: answer it, or go on into its create's replay.
      const row = await readLaunch(env, launchId);
      if (!row || row.user_id !== userId || row.kind !== "machine") return badRequest("That launch id can't be used.");
      if (!(row.state === "making" && !row.instance_id)) return json(recordOf(row, now), 200);
      salt = row.join_salt ?? salt;
    }
  }
  const joinCode = (await joinCodeOf(env, launchId, salt))!;
  const joinHash = await sha256Hex(joinCode);
  const joinExpiresAt = now + CLOUD_LAUNCH_JOIN_TTL_MS;
  const outcome = await deps.createComputer(userId, deps.provider, {
    body: {
      name: computerNameOf(input.name),
      type: size.type,
      resources: { cpu: size.cpu, memory: size.memoryGb },
      metadata: {
        ...input.metadata,
        [CLOUD_LAUNCH_METADATA.launchId]: launchId,
        created_by: "ade",
        // The same id as the launch: a repeated start finds the computer it made.
        ade_request_id: launchId,
      },
      publicPorts: [{ port: WAKE_PORT, label: "ADE wake" }],
      channel: launchChannel(await readUpdateTargets(env), input.channel),
      ...(input.moveFromInstanceId ? { moveFromInstanceId: input.moveFromInstanceId } : {}),
    },
    ...(input.moveDiskGb ? { moveDiskGb: input.moveDiskGb } : {}),
    // The version that knows `machine`, installed before the first brain start.
    serverEnv: { [CLOUD_LAUNCH_ENV.launchId]: launchId, [CLOUD_LAUNCH_ENV.join]: joinCode, ADE_MIN_VERSION: minVersion },
    onMade: (instance) => [
      env.DB.prepare(`
        update cloud_launches
           set instance_id = ?,
               join_hash = case when instance_id = ? and join_used_at is not null then join_hash else ? end,
               join_expires_at = case
                 when instance_id = ? and join_used_at is not null then coalesce(join_expires_at, ?)
                 when instance_id = ? and join_expires_at is not null and join_expires_at > ? then join_expires_at
                 else ?
               end,
               join_used_at = case when instance_id = ? and join_used_at is not null then join_used_at else null end,
               join_rejoins = case when instance_id = ? and join_used_at is not null then join_rejoins else 0 end,
               join_user_code = case when instance_id = ? and join_used_at is not null then join_user_code else null end,
               state = case when state = 'making' then 'joining' else state end,
               updated_at = ?
         where launch_id = ?
      `).bind(
        instance.id,
        instance.id,
        joinHash,
        instance.id,
        joinExpiresAt,
        instance.id,
        joinExpiresAt,
        joinExpiresAt,
        instance.id,
        instance.id,
        instance.id,
        now,
        launchId,
      ),
    ],
  });
  if (outcome.kind === "replayed") {
    await env.DB.prepare(`
      update cloud_launches set instance_id = coalesce(instance_id, ?), join_expires_at = coalesce(join_expires_at, ?),
        state = case when state = 'making' then 'joining' else state end, updated_at = ?
      where launch_id = ?
    `).bind(outcome.instance.id, joinExpiresAt, now, launchId).run();
  } else if (outcome.kind !== "made") {
    // Refused (hours, disk, the move's own rules): nothing was made, and the same start may be sent again.
    if (outcome.kind === "refused") {
      await env.DB.prepare("delete from cloud_launches where launch_id = ? and state = 'making' and instance_id is null").bind(launchId).run();
    }
    return createAnswerOf(outcome);
  }
  const after = (await readLaunch(env, launchId))!;
  if (after.state === "cancelled" && after.instance_id) await deleteLaunchComputer(env, deps.provider, after, deps.now, CANCEL_DELETE, { owe: true });
  logCloud("cloud.launch_started", { userId, launchId, instanceId: after.instance_id, launchKind: "machine", replay: outcome.kind === "replayed" });
  return json(recordOf(after, now), outcome.kind === "made" ? 201 : 200);
}

/* ---- A bot's own computer (`kind: "bot"`, DAEX Scouts) ---- */

/**
 * Turns `bot` launches on: the oldest DAEX a bot computer may run (its brain
 * restores the bot from its account copy at boot). Unset (the default), every
 * `bot` launch is refused with `bot_launch_unavailable`, and an app keeps the
 * bot on one of the person's own computers. Set, it is the new computer's
 * `ADE_MIN_VERSION`, as for `machine` launches.
 */
export async function botLaunchMinVersion(env: CloudEnv): Promise<string | null> {
  const value = (await readSetting(env, CLOUD_BOT_LAUNCH_MIN_VERSION_SETTING))?.trim() ?? "";
  return ADE_VERSION.test(value) ? value : null;
}

const botLaunchUnavailable = () =>
  fail(CLOUD_BOT_LAUNCH_UNAVAILABLE_CODE, `A ${BRAND.BOT_NOUN} on ${BRAND.CLOUD_NAME} needs the next ${BRAND.NAME} update. Try again after it ships.`, 409);

/** A launch that may still make or hand over a bot's computer: not ended, not expired. */
const LIVE_BOT_LAUNCH_SQL = `state in ('making', 'joining', 'needs_approval', 'joined', 'waiting_for_sign_in', 'running', 'retrying') and expires_at > ?`;

/** SQL: a live launch of a bot of the account, for a write or a check that must not race one. Binds: user id, bot id, now. */
export const liveBotLaunchSql = `exists (select 1 from cloud_launches where user_id = ? and bot_id = ? and kind = 'bot' and ${LIVE_BOT_LAUNCH_SQL})`;

/** A `bot` launch's facts, kept in its `request_json`. */
function botLaunchFactsOf(row: LaunchRow): CloudBotLaunchFacts | null {
  const raw = parseJsonColumn<Record<string, unknown> | null>(row.request_json, null, { launchId: row.launch_id, column: "request_json" });
  const botId = row.bot_id ?? (typeof raw?.botId === "string" ? raw.botId : null);
  if (!botId) return null;
  return { botId, projectOrigin: typeof raw?.projectOrigin === "string" ? raw.projectOrigin : null };
}

/** The bot's project note as a canonical repository identity (`github.com/owner/name`), or null. */
function botProjectOriginOf(value: unknown): string | null | undefined {
  if (value == null) return null;
  const scope = typeof value === "string" ? accountRepoScopeKey(value.trim().slice(0, 300)) : null;
  return scope ? scope.slice("repo:".length) : undefined;
}

/**
 * What a start for a bot that already has a computer, or a launch on its way,
 * answers: that launch's record. A computer whose launch record expired is
 * answered as a finished launch of its own (its request id), so the app
 * follows the same record shape either way.
 */
async function liveBotLaunchAnswer(
  env: CloudEnv,
  userId: string,
  botId: string,
  now: number,
  deps: Pick<LaunchRouteDeps, "provider" | "wakeComputer">,
  wakeOptions?: { adProof?: { chatId: string; messageId: string }; origin?: "person" | "bot" },
): Promise<Response | null> {
  const computer = await liveBotComputer(env, userId, botId);
  if (computer) {
    // Its move to the other kind has two computers of the scout for a while: neither is handed over or woken, and no third is made.
    if (await env.DB.prepare(`select 1 as moving from cloud_computers c where c.instance_id = ? and not (${notInMoveSql("c")})`).bind(computer.instance_id).first()) {
      return fail("computer_busy", BOT_COMPUTER_MOVING_MESSAGE, 409);
    }
    // A resting scout computer (e.g. moved off cloud and back before release) must wake so its brain can re-claim home.
    if (isRestingStatus(computer.status)) {
      if (!deps.provider || !deps.wakeComputer) {
        return fail("unavailable", "DAEX Cloud can't wake computers right now. Try again soon.", 503);
      }
      const refused = await deps.wakeComputer(computer, wakeOptions);
      if (refused) return refused;
    } else {
      await noteUsed(env, computer.instance_id);
    }
    const made = await env.DB.prepare("select * from cloud_launches where user_id = ? and instance_id = ? and kind = 'bot' order by created_at desc limit 1")
      .bind(userId, computer.instance_id).first<LaunchRow>();
    if (made && made.expires_at > now && made.state !== "failed" && made.state !== "cancelled") return json(recordOf(made, now), 200);
    const facts = { kind: "bot", botId, projectOrigin: computer.bot_project_origin ?? null };
    return json(recordOf({
      launch_id: computer.request_id ?? computer.instance_id, user_id: userId, state: "done", kind: "bot", size_id: null, auto_size: null,
      project_origin: null, lane_id: null, lane_name: null, request_json: JSON.stringify(facts), instance_id: computer.instance_id,
      join_salt: null, join_hash: null, join_expires_at: null, join_used_at: null, join_rejoins: 0, join_user_code: null, approval_url: null,
      stages_json: null, error: null, session_id: null, sign_in_json: null, bot_id: botId,
      created_at: computer.created_at, updated_at: now, expires_at: now + CLOUD_LAUNCH_RECORD_TTL_MS,
    }, now), 200);
  }
  const live = await env.DB.prepare(`select * from cloud_launches where user_id = ? and bot_id = ? and kind = 'bot' and ${LIVE_BOT_LAUNCH_SQL} order by created_at desc limit 1`)
    .bind(userId, botId, now).first<LaunchRow>();
  return live ? json(recordOf(live, now), 200) : null;
}

/**
 * `POST /cloud/launches` with `kind: "bot"`: a bot's own computer
 * (`CloudBotLaunchRequest`). The `machine` launch's path (one create, join
 * code, records) with the bot's id in the computer's metadata and env. One
 * live computer per bot: a start for a bot that has one, or a launch on its
 * way, answers that launch (200); the claim and the reservation each check it
 * in their own single write, so two starts at once make one computer. The
 * computer counts toward the plan's computer limit like any other.
 */
async function handleBotStart(request: Request, env: CloudEnv, userId: string, body: Record<string, unknown>, deps: LaunchRouteDeps): Promise<Response> {
  const { now } = deps;
  const launchId = typeof body.launchId === "string" ? body.launchId.trim().toLowerCase() : "";
  if (!UUID.test(launchId)) return badRequest("A launch needs a launch id (a UUID).");
  const bot = body.bot && typeof body.bot === "object" ? body.bot as Record<string, unknown> : null;
  const botId = typeof bot?.botId === "string" ? bot.botId : "";
  if (!isBotId(botId)) return badRequest(`A ${BRAND.BOT_NOUN}'s computer needs its id.`);
  const rawProjectOrigin = botProjectOriginOf(bot?.projectOrigin);
  if (rawProjectOrigin === undefined) return badRequest("That project isn't a repository DAEX can read.");
  const projectOrigin = rawProjectOrigin
    ? (await cloneOriginOf(env.DB, userId, rawProjectOrigin)) ?? rawProjectOrigin
    : null;
  if (bot?.name != null && !shortString(bot.name, 60)) return badRequest("That name isn't valid.");
  const name = shortString(bot?.name, 60) ?? BRAND.BOT_NOUN;
  const size = newComputerSizeOf(body);
  if (!size) return badRequest("That size isn't one DAEX Cloud offers.");
  const madeBy = body.madeBy && typeof body.madeBy === "object" ? body.madeBy as Record<string, unknown> : null;
  if (madeBy && madeBy.kind !== "person" && !(madeBy.kind === "bot" && isBotId(madeBy.botId))) return badRequest("That launch can't be used.");
  const madeByBot = madeBy?.kind === "bot" ? madeBy.botId as string : null;
  const rawAdProof = !madeByBot && body.adProof && typeof body.adProof === "object" ? body.adProof as Record<string, unknown> : null;
  const proof = rawAdProof ? proofIds(rawAdProof.chatId, rawAdProof.messageId) : null;
  const adProof = proof ? { request, ...proof } : undefined;
  const wakeOptions = { ...(proof ? { adProof: proof } : {}), origin: (madeByBot ? "bot" : "person") as "bot" | "person" };

  const existing = await readLaunch(env, launchId);
  if (existing && (existing.user_id !== userId || existing.kind !== "bot" || botLaunchFactsOf(existing)?.botId !== botId)) return badRequest("That launch id can't be used.");
  // The same launch again answers what it is; a start whose create didn't finish goes on into the create's replay.
  if (existing && !(existing.state === "making" && !existing.instance_id)) return json(recordOf(existing, now), 200);
  const minVersion = await botLaunchMinVersion(env);
  if (!minVersion) return botLaunchUnavailable();
  if (!existing) {
    // One computer per bot: its computer, or the launch making it, is the answer.
    const live = await liveBotLaunchAnswer(env, userId, botId, now, deps, wakeOptions);
    if (live) return live;
    const refusal = await deps.refuseNewLaunch?.();
    if (refusal) return refusal;
  }
  if (!deps.provider) return fail("unavailable", "DAEX Cloud can't make a computer right now. Try again soon.", 503);
  if (!env.CLOUD_LAUNCH_JOIN_KEY?.trim()) {
    reportCloudFailure("cloud.launch_join_key_missing");
    return fail("unavailable", "DAEX Cloud can't make a computer right now. Try again soon.", 503);
  }
  let salt = existing?.join_salt ?? newJoinSalt();
  if (!existing) {
    const facts = { launchId, kind: "bot", botId, projectOrigin, ...sizeFactsOf(size), type: size.type, name, madeBy: madeByBot ? { kind: "bot", botId: madeByBot } : { kind: "person" }, ...(proof ? { adProof: proof } : {}) };
    const firstHash = await sha256Hex((await joinCodeOf(env, launchId, salt))!);
    // One write: claimed only while no other live launch is this bot's.
    const claimed = await env.DB.prepare(`
      insert into cloud_launches (launch_id, user_id, state, kind, size_id, request_json, join_salt, join_hash, bot_id, created_at, updated_at, expires_at)
      select ?, ?, 'making', 'bot', ?, ?, ?, ?, ?, ?, ?, ?
      where not ${liveBotLaunchSql}
      on conflict (launch_id) do nothing
    `).bind(
      launchId, userId, sizeKeyOf(size), JSON.stringify(facts), salt, firstHash, botId, now, now, now + CLOUD_LAUNCH_RECORD_TTL_MS,
      userId, botId, now,
    ).run();
    if ((claimed.meta?.changes ?? 0) !== 1) {
      const row = await readLaunch(env, launchId);
      if (!row) return await liveBotLaunchAnswer(env, userId, botId, now, deps, wakeOptions) ?? fail("computer_busy", BOT_COMPUTER_BUSY_MESSAGE, 409);
      // Another start of the same id got in first: answer it, or go on into its create's replay.
      if (row.user_id !== userId || row.kind !== "bot" || botLaunchFactsOf(row)?.botId !== botId) return badRequest("That launch id can't be used.");
      if (!(row.state === "making" && !row.instance_id)) return json(recordOf(row, now), 200);
      salt = row.join_salt ?? salt;
    }
  }
  const joinCode = (await joinCodeOf(env, launchId, salt))!;
  const joinHash = await sha256Hex(joinCode);
  const joinExpiresAt = now + CLOUD_LAUNCH_JOIN_TTL_MS;
  const outcome = await deps.createComputer(userId, deps.provider, {
    ...(adProof ? { adProof } : {}),
    body: {
      name: computerNameOf(`${name} · ${BRAND.BOTS_NAME}`),
      type: size.type,
      resources: { cpu: size.cpu, memory: size.memoryGb },
      metadata: {
        [CLOUD_LAUNCH_METADATA.launchId]: launchId,
        created_by: "ade",
        // A bot making a bot is an agent's computer (never priced for a person's message).
        ...(madeByBot ? { ade_made_by_agent: "bot" } : {}),
        // The same id as the launch: a repeated start finds the computer it made.
        ade_request_id: launchId,
      },
      publicPorts: [{ port: WAKE_PORT, label: "ADE wake" }],
      channel: launchChannel(await readUpdateTargets(env), readUpdateChannel(body.channel)),
    },
    serverEnv: { [CLOUD_LAUNCH_ENV.launchId]: launchId, [CLOUD_LAUNCH_ENV.join]: joinCode, ADE_MIN_VERSION: minVersion, [CLOUD_BOT_HOME_ENV]: botId },
    // The one way a computer becomes a bot's home: the server writes its metadata (`CLOUD_BOT_METADATA`).
    bot: { botId, projectOrigin: projectOrigin ?? null },
    onMade: (instance) => [
      env.DB.prepare(`
        update cloud_launches
           set instance_id = ?,
               join_hash = case when instance_id = ? and join_used_at is not null then join_hash else ? end,
               join_expires_at = case
                 when instance_id = ? and join_used_at is not null then coalesce(join_expires_at, ?)
                 when instance_id = ? and join_expires_at is not null and join_expires_at > ? then join_expires_at
                 else ?
               end,
               join_used_at = case when instance_id = ? and join_used_at is not null then join_used_at else null end,
               join_rejoins = case when instance_id = ? and join_used_at is not null then join_rejoins else 0 end,
               join_user_code = case when instance_id = ? and join_used_at is not null then join_user_code else null end,
               state = case when state = 'making' then 'joining' else state end,
               updated_at = ?
         where launch_id = ?
      `).bind(
        instance.id,
        instance.id,
        joinHash,
        instance.id,
        joinExpiresAt,
        instance.id,
        joinExpiresAt,
        joinExpiresAt,
        instance.id,
        instance.id,
        instance.id,
        now,
        launchId,
      ),
    ],
  });
  if (outcome.kind === "replayed") {
    await env.DB.prepare(`
      update cloud_launches set instance_id = coalesce(instance_id, ?), join_expires_at = coalesce(join_expires_at, ?),
        state = case when state = 'making' then 'joining' else state end, updated_at = ?
      where launch_id = ?
    `).bind(outcome.instance.id, joinExpiresAt, now, launchId).run();
  } else if (outcome.kind !== "made") {
    if (outcome.kind === "refused") {
      await env.DB.prepare("delete from cloud_launches where launch_id = ? and state = 'making' and instance_id is null").bind(launchId).run();
      // Another start's computer got the bot first (the reservation's own check): that one is the answer.
      const code = await outcome.response.clone().json().then((answer) => (answer as { error?: { code?: unknown } }).error?.code).catch(() => null);
      if (code === CLOUD_BOT_HAS_COMPUTER_CODE) return await liveBotLaunchAnswer(env, userId, botId, now, deps, wakeOptions) ?? fail("computer_busy", BOT_COMPUTER_BUSY_MESSAGE, 409);
    }
    return createAnswerOf(outcome);
  }
  const after = (await readLaunch(env, launchId))!;
  if (after.state === "cancelled" && after.instance_id) await deleteLaunchComputer(env, deps.provider, after, deps.now, CANCEL_DELETE, { owe: true });
  logCloud("cloud.launch_started", { userId, launchId, instanceId: after.instance_id, launchKind: "bot", replay: outcome.kind === "replayed" });
  return json(recordOf(after, now), outcome.kind === "made" ? 201 : 200);
}

/** The bot's computer is on either end of a move to the other kind. */
const BOT_COMPUTER_MOVING_MESSAGE = `This ${BRAND.BOT_NOUN}'s computer is moving to a new one. Try again when the move is done.`;
/** A bot's computer is still being made by a start whose launch record isn't readable yet. */
export const BOT_COMPUTER_BUSY_MESSAGE = `This ${BRAND.BOT_NOUN}'s computer is being made. Try again in a minute.`;

/* ---- A borrowed DAEX Cloud runner for a local chat (`kind: "runner"`) ---- */

function runnerLaunchFactsOf(row: LaunchRow): CloudRunnerLaunchFacts | null {
  const raw = parseJsonColumn<Record<string, unknown> | null>(row.request_json, null, { launchId: row.launch_id, column: "request_json" });
  const chatSessionId = row.runner_chat_id ?? (typeof raw?.chatSessionId === "string" ? raw.chatSessionId : null);
  if (!chatSessionId) return null;
  const os: CloudComputerOs = raw?.os === "mac" ? "mac" : "linux";
  const size = os === "mac" ? null : sizeOfKey(row.size_id) ?? sizeOfKey(raw?.shapeId ?? raw?.sizeId);
  const projectOrigin = typeof raw?.projectOrigin === "string" ? raw.projectOrigin : row.project_origin ?? null;
  const name = typeof raw?.name === "string" && raw.name.trim() ? raw.name.trim() : BRAND.CLOUD_NAME;
  const runnerLaneId = row.runner_lane_id ?? (typeof raw?.runnerLaneId === "string" && raw.runnerLaneId.trim() ? raw.runnerLaneId.trim() : null);
  const setupKey = typeof raw?.setupKey === "string" ? raw.setupKey.trim().slice(0, 120) : undefined;
  return {
    chatSessionId,
    ...(runnerLaneId ? { runnerLaneId } : {}),
    ...(setupKey !== undefined ? { setupKey } : {}),
    os,
    ...sizeFactsOf(size),
    projectOrigin,
    name,
  };
}

const RUNNER_COMPUTER_BUSY_MESSAGE = `This chat's ${BRAND.CLOUD_NAME} runner is already being started. Try again in a moment.`;

/** The refusal of a runner bigger than the one the chat has, or full where it has a standard one, which no resize changes. */
function runnerTooSmall(has: CloudSize, wanted: CloudSize, { starting = false }: { starting?: boolean } = {}): Response {
  const [why, wayOut, next] = cloudShapeLacksKind(has, wanted)
    ? ["isn't a full computer like", "delete it", "a full one"]
    : ["is smaller than", starting ? "resize or delete it" : "resize it or delete it", "a larger one"];
  const act = starting ? `Wait for it to finish, then ${wayOut}` : `${wayOut.charAt(0).toUpperCase()}${wayOut.slice(1)}`;
  return fail(
    "runner_too_small",
    `This chat already has a ${runnerSizeName(has)} ${BRAND.CLOUD_NAME} runner${starting ? " starting" : ""}, which ${why} ${runnerSizeName(wanted)}. ${act} before starting ${next}.`,
    409,
  );
}

/**
 * Reuses a live borrowed runner (or an in-flight runner launch) for the same
 * owner (lane, or legacy chat) + OS so repeated or concurrent tool calls share
 * one runner per OS. When `explicitSize` is set on Linux and the existing
 * runner is smaller than requested, refuses with a clear error instead of
 * silently creating a second VM.
 */
async function liveRunnerLaunchAnswer(
  env: CloudEnv,
  userId: string,
  owner: { chatId: string; laneId?: string | null },
  match: { os: CloudComputerOs; size: CloudSize; explicitSize?: boolean },
  now: number,
): Promise<Response | null> {
  const chatSessionId = owner.chatId;
  const runnerLaneId = owner.laneId ?? null;
  // The response names the requesting chat even when a lane owns the runner; the DB link keeps its original actor.
  const forRequester = (row: LaunchRow): LaunchRow =>
    runnerLaneId ? { ...row, runner_lane_id: runnerLaneId, runner_chat_id: chatSessionId } : row;
  const computer = await liveRunnerComputerForOwner(env, userId, { chatId: chatSessionId, laneId: runnerLaneId }, { os: match.os });
  if (computer) {
    const existingSize = cloudSizeFor(computer.type, computer.cpu, computer.memory_gb);
    if (match.os === "linux" && match.explicitSize && existingSize && !cloudShapeHolds(existingSize, match.size)) {
      return runnerTooSmall(existingSize, match.size);
    }
    const made = await env.DB.prepare("select * from cloud_launches where user_id = ? and instance_id = ? and kind = 'runner' order by created_at desc limit 1")
      .bind(userId, computer.instance_id).first<LaunchRow>();
    if (made && made.expires_at > now && made.state !== "failed" && made.state !== "cancelled") return json(recordOf(forRequester(made), now), 200);
    const os: CloudComputerOs = isMacRow(computer) ? "mac" : "linux";
    const setupKey = (made ? runnerLaunchFactsOf(made)?.setupKey : undefined) ?? "";
    const facts: CloudRunnerLaunchFacts = {
      chatSessionId,
      ...(runnerLaneId ? { runnerLaneId } : {}),
      setupKey,
      os,
      ...sizeFactsOf(existingSize),
      projectOrigin: computer.runner_project_origin ?? null,
      name: computer.name ?? BRAND.CLOUD_NAME,
    };
    return json(recordOf({
      launch_id: computer.request_id ?? computer.instance_id, user_id: userId, state: "done", kind: "runner",
      size_id: os === "mac" || !existingSize ? null : sizeKeyOf(existingSize), auto_size: null, project_origin: facts.projectOrigin, lane_id: null, lane_name: null,
      request_json: JSON.stringify({ kind: "runner", ...facts }), instance_id: computer.instance_id,
      join_salt: null, join_hash: null, join_expires_at: null, join_used_at: null, join_rejoins: 0, join_user_code: null,
      approval_url: null, stages_json: null, error: null, session_id: null, sign_in_json: null,
      runner_chat_id: chatSessionId, runner_lane_id: runnerLaneId,
      created_at: computer.created_at, updated_at: now, expires_at: now + CLOUD_LAUNCH_RECORD_TTL_MS,
    }, now), 200);
  }
  // Neither end of a pending move, a restarting runner nor a failed move's undo may stand in for a live runner. Refuse
  // before claiming a launch: the existing move/runner guards also stop duplicates, and no new computer is bought.
  if (await runnerOwnerFenced(env, userId, owner, match.os)) return fail("computer_busy", RUNNER_MOVE_BUSY_MESSAGE, 409);
  const ownerWhere = runnerLaneId ? "l.runner_lane_id = ?" : "l.runner_lane_id is null and l.runner_chat_id = ?";
  const liveRows = (await env.DB.prepare(`
    select l.* from cloud_launches l
    left join cloud_computers c on c.instance_id = l.instance_id and c.user_id = l.user_id
    where l.user_id = ? and ${ownerWhere} and l.kind = 'runner' and ${LIVE_BOT_LAUNCH_SQL.replace(/\b(state|expires_at)\b/g, "l.$1")}
      and (
        l.instance_id is null
        or (c.instance_id is not null and c.deleted_at is null and c.mac_delete_after_save_at is null and coalesce(c.status, '') not in ('failed', 'error', 'deleting', 'deleted')
          and ${runnerNotFencedSql("c")})
      )
    order by l.created_at desc limit 5
  `).bind(userId, runnerLaneId ?? chatSessionId, now).all<LaunchRow>()).results ?? [];
  for (const row of liveRows) {
    const facts = runnerLaunchFactsOf(row);
    if (!facts || facts.os !== match.os) continue;
    if (match.os === "linux") {
      const liveSize = sizeOfKey(facts.shapeId ?? facts.sizeId) ?? cloudSizeForTier("small")!;
      if (!cloudShapeHolds(liveSize, match.size)) {
        return runnerTooSmall(liveSize, match.size, { starting: true });
      }
    }
    return json(recordOf(forRequester(row), now), 200);
  }
  return null;
}

/**
 * `POST /cloud/launches` with `kind: "runner"`: boots a private DAEX Cloud
 * runner computer (Linux in any tier or Mac) owned by an existing local chat.
 * Counts toward the account's plan computer limit per tier (no 1-per-account cap),
 * resolves warm per-repo snapshots when `projectOrigin` is provided on Linux,
 * and supports Pricing v3 ad proofs from the owning local chat.
 */
async function handleRunnerStart(
  request: Request,
  env: CloudEnv,
  userId: string,
  body: Record<string, unknown>,
  deps: LaunchRouteDeps,
): Promise<Response> {
  const { now } = deps;
  const launchId = typeof body.launchId === "string" ? body.launchId.trim().toLowerCase() : "";
  if (!UUID.test(launchId)) return badRequest("A launch needs a launch id (a UUID).");
  const chatSessionId = typeof body.chatSessionId === "string" ? body.chatSessionId.trim() : "";
  if (!chatSessionId || !ROW_ID.test(chatSessionId)) return badRequest("A runner launch needs a valid chatSessionId.");
  const runnerLaneId = body.runnerLaneId == null ? null
    : typeof body.runnerLaneId === "string" && ROW_ID.test(body.runnerLaneId.trim()) ? body.runnerLaneId.trim() : undefined;
  if (runnerLaneId === undefined) return badRequest("A runner launch's runnerLaneId can't be used.");
  if (body.setupKey != null && (typeof body.setupKey !== "string" || body.setupKey.trim().length > 120)) return badRequest("A runner launch's setupKey can't be used.");
  const setupKey = typeof body.setupKey === "string" ? body.setupKey.trim() : "";
  const os: CloudComputerOs = body.os === "mac" ? "mac" : body.os == null || body.os === "linux" ? "linux" : ("" as CloudComputerOs);
  if (!os) return badRequest("Pick linux or mac for a runner.");
  const isMac = os === "mac";
  if (isMac && !await macReaches(env, userId)) return badRequest("DAEX Cloud Mac is not available on this account yet.");
  const sizeAsk = { ...body, sizeId: typeof body.sizeId === "string" ? body.sizeId.trim().toLowerCase() || null : body.sizeId };
  const explicitSize = !isMac && askedSize(sizeAsk) !== undefined;
  const size: CloudSize | null = isMac ? MAC_SIZE : newComputerSizeOf(sizeAsk);
  if (!size) return badRequest("That size isn't one DAEX Cloud offers.");
  const rawProjectOrigin = botProjectOriginOf(body.projectOrigin);
  if (rawProjectOrigin === undefined) return badRequest("That project isn't a repository DAEX can read.");
  const projectOrigin = rawProjectOrigin
    ? (await cloneOriginOf(env.DB, userId, rawProjectOrigin)) ?? rawProjectOrigin
    : null;
  if (body.name != null && !shortString(body.name, 60)) return badRequest("That name isn't valid.");
  const name = shortString(body.name, 60) ?? (isMac ? `${BRAND.CLOUD_NAME} Mac` : BRAND.CLOUD_NAME);
  const channelRequested = readUpdateChannel(body.channel);
  // Null for a Mac, never for Linux: the claim below tells the two apart by it.
  const sizeKey = isMac ? null : sizeKeyOf(size);
  const rawMadeBy = body.madeBy && typeof body.madeBy === "object" ? body.madeBy as Record<string, unknown> : null;
  const madeByAgent = rawMadeBy?.kind === "agent" ? launchAgentOf(rawMadeBy.agent) : null;
  const madeByChat = rawMadeBy?.kind === "agent"
    && typeof rawMadeBy.chatSessionId === "string"
    && ROW_ID.test(rawMadeBy.chatSessionId.trim())
    ? rawMadeBy.chatSessionId.trim()
    : null;

  const existing = await readLaunch(env, launchId);
  const existingFacts = existing ? runnerLaunchFactsOf(existing) : null;
  const existingLane = existing?.runner_lane_id ?? existingFacts?.runnerLaneId ?? null;
  const sameRunnerOwner = existing
    ? (runnerLaneId ? existingLane === runnerLaneId : existingLane == null && existingFacts?.chatSessionId === chatSessionId)
    : false;
  if (existing && (existing.user_id !== userId || existing.kind !== "runner" || !sameRunnerOwner)) {
    return badRequest("That launch id can't be used.");
  }
  const owner = { chatId: chatSessionId, laneId: runnerLaneId };
  if (existing && existingFacts?.os && existingFacts.os !== os) return badRequest("That launch id is for a different OS.");
  if (existing && !(existing.state === "making" && !existing.instance_id)) {
    // A lost acknowledgement may be retried after a move started or even
    // completed. Never hand an old machine key back as the active workspace.
    if (existing.instance_id && existing.state !== "failed" && existing.state !== "cancelled") {
      if (await runnerOwnerFenced(env, userId, owner, os)) return fail("computer_busy", RUNNER_MOVE_BUSY_MESSAGE, 409);
      const current = await liveRunnerComputerForOwner(env, userId, owner, { os });
      if (current?.instance_id !== existing.instance_id) {
        return fail("runner_replaced", "This runner changed. Request the current computer for this workspace.", 409);
      }
    }
    return json(recordOf(existing, now), 200);
  }
  if (!existing) {
    const reused = await liveRunnerLaunchAnswer(env, userId, owner, { os, size, explicitSize }, now);
    if (reused) return reused;
    const refusal = await deps.refuseNewLaunch?.();
    if (refusal) return refusal;
  }
  if (!deps.provider) return fail("unavailable", "DAEX Cloud can't make a computer right now. Try again soon.", 503);
  if (!env.CLOUD_LAUNCH_JOIN_KEY?.trim()) {
    reportCloudFailure("cloud.launch_join_key_missing");
    return fail("unavailable", "DAEX Cloud can't make a computer right now. Try again soon.", 503);
  }
  let salt = existing?.join_salt ?? newJoinSalt();
  if (!existing) {
    const facts: CloudRunnerLaunchFacts & { kind: "runner" } = {
      kind: "runner",
      chatSessionId,
      ...(runnerLaneId ? { runnerLaneId } : {}),
      setupKey,
      os,
      ...sizeFactsOf(size),
      projectOrigin,
      name,
    };
    const firstHash = await sha256Hex((await joinCodeOf(env, launchId, salt))!);
    // One write: claimed only while no other live runner launch for this owner (lane, or legacy chat) and OS is in flight.
    const ownerClaim = runnerLaneId ? "l.runner_lane_id = ?" : "l.runner_lane_id is null and l.runner_chat_id = ?";
    const claimed = await env.DB.prepare(`
      insert into cloud_launches (launch_id, user_id, state, kind, size_id, project_origin, request_json, join_salt, join_hash, runner_chat_id, runner_lane_id, created_at, updated_at, expires_at)
      select ?, ?, 'making', 'runner', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
      where not exists (
        select 1 from cloud_launches l
        left join cloud_computers c on c.instance_id = l.instance_id and c.user_id = l.user_id
        where l.user_id = ? and ${ownerClaim} and l.kind = 'runner'
          and ((? = 'mac' and l.size_id is null) or (? = 'linux' and l.size_id is not null))
          and ${LIVE_BOT_LAUNCH_SQL.replace(/\b(state|expires_at)\b/g, "l.$1")}
          and (
            l.instance_id is null
            or (c.instance_id is not null and c.deleted_at is null and c.mac_delete_after_save_at is null and coalesce(c.status, '') not in ('failed', 'error', 'deleting', 'deleted'))
          )
      )
      on conflict (launch_id) do nothing
    `).bind(
      launchId, userId, sizeKey, projectOrigin, JSON.stringify(facts), salt, firstHash, chatSessionId, runnerLaneId, now, now, now + CLOUD_LAUNCH_RECORD_TTL_MS,
      userId, runnerLaneId ?? chatSessionId, os, os, now,
    ).run();
    if ((claimed.meta?.changes ?? 0) !== 1) {
      const row = await readLaunch(env, launchId);
      if (!row) {
        return await liveRunnerLaunchAnswer(env, userId, owner, { os, size, explicitSize }, now)
          ?? fail("computer_busy", RUNNER_COMPUTER_BUSY_MESSAGE, 409);
      }
      const rowFacts = runnerLaunchFactsOf(row);
      const rowLane = row.runner_lane_id ?? rowFacts?.runnerLaneId ?? null;
      const sameRowOwner = runnerLaneId ? rowLane === runnerLaneId : rowLane == null && rowFacts?.chatSessionId === chatSessionId;
      if (row.user_id !== userId || row.kind !== "runner" || !sameRowOwner) {
        return badRequest("That launch id can't be used.");
      }
      if (!(row.state === "making" && !row.instance_id)) return json(recordOf(row, now), 200);
      // Atomically renew `making` before provisioning so a concurrent `failUnjoinedLaunches`
      // sweep cannot flip the launch to `failed` right before we create a computer.
      const renewed = await env.DB.prepare(
        "update cloud_launches set updated_at = ? where launch_id = ? and state = 'making' and instance_id is null",
      ).bind(now, launchId).run();
      if ((renewed.meta?.changes ?? 0) !== 1) {
        const latest = (await readLaunch(env, launchId)) ?? row;
        return json(recordOf(latest, now), 200);
      }
      salt = row.join_salt ?? salt;
    }
  }
  const joinCode = (await joinCodeOf(env, launchId, salt))!;
  const joinHash = await sha256Hex(joinCode);
  const joinExpiresAt = now + CLOUD_LAUNCH_JOIN_TTL_MS + (isMac ? MAC_QUEUE_JOIN_GRACE_MS : 0);

  const targets = await readUpdateTargets(env);
  const requestedChannel = isMac ? channelRequested ?? "stable" : launchChannel(targets, channelRequested);
  const effectiveChannel = requestedChannel === "beta" || (!isMac && await accountOnBeta(env, userId, now)) ? "beta" : "stable";
  const activeTemplateVersion = isMac ? null : channelTemplate(targets, effectiveChannel);
  const snapshotInstanceType = size.type === "default" || size.type === "vm" ? size.type : null;
  const snapshotsEligible = !isMac
    && projectOrigin != null
    && snapshotInstanceType != null
    && await repoSnapshotsEnabled(env);
  const resolvedSnapshot = snapshotsEligible && projectOrigin && snapshotInstanceType
    ? await resolveLaunchSnapshot(env, {
      userId,
      repoOrigin: projectOrigin,
      setupKey,
      instanceType: snapshotInstanceType,
      channel: effectiveChannel,
      activeTemplateVersion,
      maxDiskGb: size.diskMaxGb,
      enabled: true,
    })
    : null;

  const rawAdProof = body.adProof && typeof body.adProof === "object" ? body.adProof as Record<string, unknown> : null;
  const proofChatId = typeof rawAdProof?.chatId === "string" && ROW_ID.test(rawAdProof.chatId.trim()) ? rawAdProof.chatId.trim() : null;
  const proofMessageId = typeof rawAdProof?.messageId === "string" && ROW_ID.test(rawAdProof.messageId.trim()) ? rawAdProof.messageId.trim() : null;
  // One message lowers one computer's price: a chat on a cloud computer borrows at full price. A shared lane runner
  // takes a proof only from the actual requesting session (`proofChatId === chatSessionId`) with verified membership
  // to that lane; no membership or a Cloud parent fails closed. Legacy chat runners keep their per-chat check.
  let adProof: FirstMessageProof | undefined;
  if (proofChatId && proofMessageId) {
    if (runnerLaneId == null) {
      if (!(await chatHasOwnCloudComputer(env, userId, chatSessionId))) {
        adProof = { request, chatId: proofChatId, messageId: proofMessageId };
      }
    } else if (proofChatId === chatSessionId && await runnerMembershipMatchesLane(env, userId, proofChatId, runnerLaneId, now)) {
      adProof = { request, chatId: proofChatId, messageId: proofMessageId };
    }
  }

  const serverEnv: Record<string, string> = {
    [CLOUD_LAUNCH_ENV.launchId]: launchId,
    [CLOUD_LAUNCH_ENV.join]: joinCode,
    [CLOUD_RUNNER_ENV.chatId]: chatSessionId,
    ...(resolvedSnapshot
      ? {
        [CLOUD_SNAPSHOT_ENV.used]: "1",
        ...(resolvedSnapshot.commitSha ? { [CLOUD_SNAPSHOT_ENV.commitSha]: resolvedSnapshot.commitSha } : {}),
        ...(resolvedSnapshot.lockfileFingerprint ? { [CLOUD_SNAPSHOT_ENV.lockfileFingerprint]: resolvedSnapshot.lockfileFingerprint } : {}),
      }
      : {}),
  };

  const runnerFacts: CloudRunnerFacts = {
    chatId: chatSessionId,
    projectOrigin,
    ...(runnerLaneId ? { laneId: runnerLaneId } : {}),
    generation: 1,
  };
  const outcome = await deps.createComputer(userId, deps.provider, {
    ...(adProof ? { adProof } : {}),
    ...(isMac ? { mac: true } : {}),
    runner: runnerFacts,
    // As for a lane: the disk this repository's setup needed before, so its files and packages fit from the start.
    setupDiskGb: projectOrigin ? await rememberedSetupDiskGb(env, userId, projectOrigin, null, now) : null,
    ...(resolvedSnapshot
      ? {
        repoSnapshot: {
          id: resolvedSnapshot.id,
          snapshotName: resolvedSnapshot.snapshotName,
          baseTemplateVersion: resolvedSnapshot.baseTemplateVersion,
          diskGb: resolvedSnapshot.diskGb,
          sizeBytes: resolvedSnapshot.sizeBytes,
          region: resolvedSnapshot.region,
        },
      }
      : {}),
    // A borrowed runner can receive private files or dirty edits: it may use a warm snapshot but never becomes one.
    snapshotEligible: false,
    body: {
      name: computerNameOf(name),
      type: size.type,
      resources: { cpu: size.cpu, memory: size.memoryGb },
      metadata: {
        [CLOUD_LAUNCH_METADATA.launchId]: launchId,
        created_by: "ade",
        ...(madeByAgent ? { ade_made_by_agent: madeByAgent } : {}),
        ...(madeByChat ? { ade_made_by_chat: madeByChat } : {}),
        ade_request_id: launchId,
      },
      ...(isMac ? {} : { publicPorts: [{ port: WAKE_PORT, label: "ADE wake" }] }),
      channel: requestedChannel,
    },
    serverEnv,
    onMade: (instance) => [
      env.DB.prepare(`
        update cloud_launches
           set instance_id = ?,
               join_hash = case when instance_id = ? and join_used_at is not null then join_hash else ? end,
               join_expires_at = case
                 when instance_id = ? and join_used_at is not null then coalesce(join_expires_at, ?)
                 when instance_id = ? and join_expires_at is not null and join_expires_at > ? then join_expires_at
                 else ?
               end,
               join_used_at = case when instance_id = ? and join_used_at is not null then join_used_at else null end,
               join_rejoins = case when instance_id = ? and join_used_at is not null then join_rejoins else 0 end,
               join_user_code = case when instance_id = ? and join_used_at is not null then join_user_code else null end,
               state = case when state = 'making' then 'joining' else state end,
               updated_at = ?
         where launch_id = ?
      `).bind(
        instance.id,
        instance.id,
        joinHash,
        instance.id,
        joinExpiresAt,
        instance.id,
        joinExpiresAt,
        joinExpiresAt,
        instance.id,
        instance.id,
        instance.id,
        now,
        launchId,
      ),
    ],
  });
  if (outcome.kind === "replayed") {
    await env.DB.prepare(`
      update cloud_launches set instance_id = coalesce(instance_id, ?), join_expires_at = coalesce(join_expires_at, ?),
        state = case when state = 'making' then 'joining' else state end, updated_at = ?
      where launch_id = ?
    `).bind(outcome.instance.id, joinExpiresAt, now, launchId).run();
  } else if (outcome.kind !== "made") {
    if (outcome.kind === "refused") {
      await env.DB.prepare("delete from cloud_launches where launch_id = ? and state = 'making' and instance_id is null").bind(launchId).run();
      const code = await outcome.response.clone().json().then((answer) => (answer as { error?: { code?: unknown } }).error?.code).catch(() => null);
      if (code === CLOUD_RUNNER_HAS_COMPUTER_CODE) {
        return await liveRunnerLaunchAnswer(env, userId, owner, { os, size, explicitSize }, now)
          ?? fail("computer_busy", RUNNER_COMPUTER_BUSY_MESSAGE, 409);
      }
    }
    return createAnswerOf(outcome);
  }
  const after = (await readLaunch(env, launchId))!;
  if ((after.state === "cancelled" || after.state === "failed") && after.instance_id) {
    await deleteLaunchComputer(env, deps.provider, after, deps.now, CANCEL_DELETE, { owe: true });
  }
  logCloud("cloud.launch_started", { userId, launchId, instanceId: after.instance_id, launchKind: "runner", os, sizeId: sizeKey, replay: outcome.kind === "replayed" });
  return json(recordOf(after, now), outcome.kind === "made" ? 201 : 200);
}

/* ---- A server copy's sign-in (`copies.ts`) ---- */

/**
 * A server copy's fork joins as a `machine` launch's computer does, with the
 * same code rules (single use, 30 minutes, only its hash kept, bound to the
 * fork's instance id), but the provider's fork takes no env. So the launch
 * row is made before the fork (its id goes in the fork's metadata), bound to
 * the fork once it is made (`bindCopyLaunchStatement`), and its 30 minutes
 * start only when the server hands the fork its code (`openCopyLaunchJoin`).
 * Until then a join finds no window open. False when the launch id is
 * another account's or another kind's, or the join key isn't set.
 */
export async function prepareCopyLaunch(
  env: CloudEnv,
  userId: string,
  launchId: string,
  facts: { size: CloudSize | null; type: "default" | "vm"; name: string; copiedFrom: string },
  now: number,
): Promise<boolean> {
  const existing = await readLaunch(env, launchId);
  if (existing) return existing.user_id === userId && existing.kind === "machine";
  const salt = newJoinSalt();
  const code = await joinCodeOf(env, launchId, salt);
  if (!code) {
    reportCloudFailure("cloud.launch_join_key_missing");
    return false;
  }
  const request = { launchId, kind: "machine", ...sizeFactsOf(facts.size), type: facts.type, name: facts.name, movedFrom: null, copiedFrom: facts.copiedFrom };
  await env.DB.prepare(`
    insert into cloud_launches (launch_id, user_id, state, kind, size_id, request_json, join_salt, join_hash, created_at, updated_at, expires_at)
    values (?, ?, 'making', 'machine', ?, ?, ?, ?, ?, ?, ?) on conflict (launch_id) do nothing
  `).bind(launchId, userId, facts.size ? sizeKeyOf(facts.size) : null, JSON.stringify(request), salt, await sha256Hex(code), now, now, now + CLOUD_LAUNCH_RECORD_TTL_MS).run();
  const row = await readLaunch(env, launchId);
  return row?.user_id === userId && row.kind === "machine";
}

/** Binds a copy's launch to its fork, in the batch that adopts the fork (a launch already bound keeps its computer). */
export function bindCopyLaunchStatement(env: CloudEnv, launchId: string, instanceId: string, now: number): D1PreparedStatement {
  return env.DB.prepare("update cloud_launches set instance_id = ?, updated_at = ? where launch_id = ? and instance_id is null").bind(instanceId, now, launchId);
}

/**
 * Whether the join would still take this launch's code from its computer:
 * never used, or used by a sign-in nobody approved yet with rejoins left
 * (the join's own rule for a brain that restarted mid-sign-in).
 */
export async function launchCodeStillJoins(env: CloudEnv, launch: Pick<LaunchRow, "join_used_at" | "join_rejoins" | "join_user_code">): Promise<boolean> {
  if (launch.join_used_at == null) return true;
  return launch.join_rejoins < MAX_REJOINS && !(await signInApproved(env, launch.join_user_code));
}

/**
 * Opens a copy's join for its fork and works its code out again from the
 * kept salt (the code itself is never stored), for the one exec that hands
 * it over. The window opens once: handing the code again (a brain that lost
 * it) keeps the first 30 minutes. `signed_in` once the fork reported its
 * launch done; `closed` for a launch that ended or names another computer.
 */
export async function openCopyLaunchJoin(
  env: CloudEnv,
  launchId: string,
  instanceId: string,
  now: number,
): Promise<{ kind: "code"; code: string } | { kind: "signed_in" } | { kind: "closed" }> {
  const row = await readLaunch(env, launchId);
  if (!row || (row.instance_id != null && row.instance_id !== instanceId)) return { kind: "closed" };
  if (row.state === "done") return { kind: "signed_in" };
  const opened = await env.DB.prepare(`
    update cloud_launches set instance_id = coalesce(instance_id, ?), state = case when state = 'making' then 'joining' else state end,
      join_expires_at = coalesce(join_expires_at, ?), updated_at = ?
    where launch_id = ? and coalesce(instance_id, ?) = ? and state in ('making', 'joining', 'needs_approval')
  `).bind(instanceId, now + CLOUD_LAUNCH_JOIN_TTL_MS, now, launchId, instanceId, instanceId).run();
  const code = row.join_salt ? await joinCodeOf(env, launchId, row.join_salt) : null;
  if ((opened.meta?.changes ?? 0) !== 1 || !code) return { kind: "closed" };
  return { kind: "code", code };
}

/* ---- Stages ---- */

function parseStages(value: unknown): CloudLaunchStage[] | null {
  if (value === undefined) return null;
  if (!Array.isArray(value) || value.length > CLOUD_LAUNCH_MAX_STAGES) return null;
  const out: CloudLaunchStage[] = [];
  for (const entry of value) {
    const record = entry && typeof entry === "object" ? entry as Record<string, unknown> : null;
    const id = typeof record?.id === "string" && STAGE_ID.test(record.id) ? record.id : null;
    const status = typeof record?.status === "string" && STAGE_STATUSES.has(record.status as CloudLaunchStageStatus) ? record.status as CloudLaunchStageStatus : null;
    if (!id || !status) return null;
    out.push({ id, status, detail: clippedText(record?.detail, 300), error: clippedText(record?.error, 300) });
  }
  return out;
}

const COMPUTER_STATES: ReadonlySet<string> = new Set(["joined", "waiting_for_sign_in", "running", "done", "failed"]);
const SIGN_IN_KINDS: ReadonlySet<string> = new Set(CLOUD_REMOTE_SIGN_IN_KINDS);

/** The sign-in a waiting launch names, as the computer sent it: links and codes only, each checked. */
export function parseSignIn(value: unknown): CloudLaunchSignIn | null | undefined {
  if (value === undefined) return undefined;
  if (value === null) return null;
  const record = typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : null;
  const row = cloudRemoteSignInOf(record?.provider);
  if (!record || !row) return undefined;
  const isTerminalProvider = row.provider === "claude" || row.provider === "codex";
  const kind = isTerminalProvider ? "terminal" : typeof record.kind === "string" && SIGN_IN_KINDS.has(record.kind) ? record.kind as CloudLaunchSignIn["kind"] : row.remoteSignIn;
  const url = typeof record.url === "string" && record.url.length <= 2_000 && /^https:\/\/[^\s]+$/i.test(record.url.trim()) ? record.url.trim() : null;
  const jobId = typeof record.jobId === "string" && /^[A-Za-z0-9_-]{8,80}$/.test(record.jobId) ? record.jobId : null;
  return {
    provider: row.provider,
    label: row.label,
    kind,
    ...(isTerminalProvider && typeof record.providerInstanceId === "string"
      && /^[A-Za-z0-9_-]{1,128}$/.test(record.providerInstanceId)
      && (row.provider === "codex" || record.providerInstanceId !== "claude")
      ? { providerInstanceId: record.providerInstanceId } : {}),
    jobId: kind === "terminal" ? null : jobId,
    url: kind === "terminal" ? null : url,
    userCode: kind === "terminal" ? null : shortString(record.userCode, 64),
    needsPastedCode: kind !== "terminal" && record.needsPastedCode === true,
    signInId: kind === "api_key" ? row.accountSignIn : shortString(record.signInId, 40) ?? (isTerminalProvider ? row.accountSignIn : null),
    reason: kind === "terminal" ? null : clippedText(record.reason, 300),
    // A newer computer names when its wait ends; it also means its brain reports its terminals (`signInWait.ts`).
    ...(typeof record.expiresAt === "number" && Number.isFinite(record.expiresAt) && record.expiresAt > 0 ? { expiresAt: Math.round(record.expiresAt) } : {}),
  };
}

/** The time since a launch's start, for its timing logs; null for a row with no start. */
function msSinceLaunchStart(row: Pick<LaunchRow, "created_at">, now: number): number | null {
  return Number.isFinite(row.created_at) ? Math.max(0, now - row.created_at) : null;
}

/**
 * One log line per stage a report finishes (`cloud.launch_stage_done`) and
 * one when the launch ends (`cloud.launch_finished`), each with the time
 * since the launch's start: `computer`, `join`, `clone`, then the brain's own
 * (`fetch`, `checkout`, `environment`, `agent`), so a stage's length is the
 * gap between two lines. Ids, the stage's name and times only: never the
 * repository, a prompt or an error's text.
 */
function logStageTimings(row: LaunchRow, stages: CloudLaunchStage[] | null, state: string | null, now: number): void {
  const msSinceStart = msSinceLaunchStart(row, now);
  if (stages) {
    const before = new Map(parseJsonColumn<CloudLaunchStage[]>(row.stages_json, [], { launchId: row.launch_id, column: "stages_json" })
      .map((stage) => [stage.id, stage.status]));
    for (const stage of stages) {
      if (stage.status !== "done" || before.get(stage.id) === "done") continue;
      logCloud("cloud.launch_stage_done", { launchId: row.launch_id, stage: stage.id.slice(0, 40), launchKind: row.kind, msSinceStart });
    }
  }
  if ((state === "done" || state === "failed") && row.state !== state) {
    logCloud("cloud.launch_finished", { launchId: row.launch_id, state, launchKind: row.kind, msSinceStart });
  }
}

/**
 * The host has checked the person's new sign-in and the local checkout. Reserve the original
 * agent step before returning permission to start the PTY. A lost reply is not a second grant.
 * No new join, free wait, first-prompt discount or allocation. Follow-ups stay failed.
 */
async function resumeCliSignIn(request: Request, env: CloudEnv, row: LaunchRow, now: number): Promise<Response> {
  const body = await readJson(request);
  const machine = requestMachineKey(request);
  const record = recordOf(row, now);
  const cli = record.request?.cli;
  const closed = () => fail("launch_closed", "This CLI can't resume here. Check the original computer before starting it again.", 409);
  if (!body || Object.keys(body).some(key => !["instanceId", "laneId", "expectedUpdatedAt", "expectedProjectOrigin"].includes(key))) return badRequest(UNREADABLE_REQUEST_MESSAGE);
  if (!record.retainedCliSignIn || !cli || !machine || !row.instance_id || !row.lane_id
    || request.headers.get(CLOUD_INSTANCE_HEADER) !== row.instance_id || body.instanceId !== row.instance_id
    || body.laneId !== row.lane_id || body.expectedUpdatedAt !== row.updated_at
    || new URL(request.url).searchParams.get(CLOUD_CONNECTION_FEATURE) !== "1") return closed();
  const claimId = request.headers.get(CLOUD_CLI_CLAIM_HEADER);
  // Resolve renames before the one-shot claim. The stored request stays intact for the compare-and-set.
  const origin = await currentLaunchOrigin(env, row.user_id, record);
  if (body.expectedProjectOrigin !== undefined && body.expectedProjectOrigin !== origin) return closed();
  const stages = record.stages.map(stage => {
    if (stage.id === SIGN_IN_STAGE_ID) return { id: stage.id, status: "done", detail: cli.provider };
    if (stage.id === AGENT_STAGE) return { id: stage.id, status: "running" };
    return stage;
  });
  const [claim] = await env.DB.batch([
    env.DB.prepare(`
      update cloud_launches set state = 'running', error = null, sign_in_json = null, stages_json = ?,
        request_json = json_set(request_json, '$._cliSignInResumedAt', ?, '$._cliSignInClaimId', ?), updated_at = ?, expires_at = ?
      where launch_id = ? and user_id = ? and instance_id = ? and lane_id = ? and updated_at = ?
        and state = 'failed' and error = ? and session_id is null and request_json = ? and stages_json = ?
        and (computer_used_at is not null or sign_in_used_at is not null)
        and exists (select 1 from cloud_computers c where c.user_id = cloud_launches.user_id
          and c.instance_id = cloud_launches.instance_id and c.lane_id = cloud_launches.lane_id
          and c.request_id = cloud_launches.launch_id and c.machine_key = ? and c.status = 'running'
          and c.deleted_at is null and ${notDeletingSql("c")} and ${notInJobSql("c")})
        and not exists (select 1 from cloud_launches newer where newer.user_id = cloud_launches.user_id
          and newer.lane_id = cloud_launches.lane_id and newer.created_at > cloud_launches.created_at and newer.state <> 'draft')
        and exists (select 1 from cloud_launch_messages m where m.launch_id = cloud_launches.launch_id
          and m.user_id = cloud_launches.user_id and m.seq = 1 and m.message_id = ? and m.session_id is null
          and m.provider = ? and m.model_id = ? and m.text = ? and m.state = 'failed' and m.error in (?, ?, ?))
    `).bind(JSON.stringify(stages), now, claimId && UUID.test(claimId) ? claimId : null, now, now + CLOUD_LAUNCH_RECORD_TTL_MS,
      row.launch_id, row.user_id, row.instance_id, row.lane_id, row.updated_at, row.error, row.request_json,
      row.stages_json, machine, deleteClaimCutoff(now), cli.messageId ?? row.launch_id,
      cli.provider, cli.modelId, cli.prompt, SIGN_IN_NEVER_FINISHED, LEGACY_CLOUD_LAUNCH_SIGN_IN_TIMED_OUT, CLOUD_LAUNCH_SIGN_IN_INTERRUPTED),
    env.DB.prepare(`
      update cloud_launch_messages set state = 'queued', error = null, updated_at = ?
      where launch_id = ? and seq = 1 and changes() = 1
    `).bind(now, row.launch_id),
  ]);
  if (claim.meta?.changes !== 1) return closed();
  const claimed = await ownLaunch(env, row.user_id, row.launch_id);
  if (!claimed || claimed.state !== "running" || claimed.instance_id !== row.instance_id) return closed();
  const answer = recordOf(claimed, now);
  if (answer.request && origin) answer.projectOrigin = answer.request.project.origin = origin;
  return json(answer);
}

async function handleStages(request: Request, env: CloudEnv, row: LaunchRow, now: number, deps: Pick<LaunchRouteDeps, "waitUntil" | "onSnapshotReadyToBuild"> = {}): Promise<Response> {
  const body = await readJson(request);
  if (!body) return badRequest(UNREADABLE_REQUEST_MESSAGE);
  if (row.state === "cancelled" || row.state === "draft" || row.state === "retrying" || !row.instance_id) return fail("launch_closed", "This launch isn't running.", 409);
  let state = body.state === undefined ? null : typeof body.state === "string" && COMPUTER_STATES.has(body.state) ? body.state : undefined;
  const storedRequest = parseJsonColumn<StoredRequest | null>(row.request_json, null, { launchId: row.launch_id, column: "request_json" });
  const resumedAt = storedRequest?._cliSignInResumedAt;
  // The computer that won the claim never got the answer, so it can't name the generation. Its own claim id proves it.
  const lostClaim = body.cliSignInClaimId !== undefined;
  const sameAttempt = lostClaim
    ? resumedAt != null && body.cliSignInResumedAt === 0 && body.laneId === row.lane_id
      && row.state === "running" && row.session_id == null && state === "failed"
      && typeof body.cliSignInClaimId === "string" && body.cliSignInClaimId === storedRequest?._cliSignInClaimId
    : body.cliSignInResumedAt === resumedAt;
  if (!sameAttempt || (row.state === "failed" && recordOf(row, now).retainedCliSignIn)) {
    return fail("launch_closed", "This report is from a different launch attempt.", 409);
  }
  const primary = storedRequest?.checkoutMode === "primary";
  const primaryId = primary && typeof body.laneId === "string" && UUID.test(body.laneId) ? body.laneId : null;
  if (primary && primaryId && row.lane_id !== row.launch_id && row.lane_id !== primaryId) return badRequest("The main checkout changed.");
  if (primary && (state === "done" || state === "running") && !primaryId && row.lane_id === row.launch_id) {
    return fail("primary_unsupported", "This computer did not confirm its main checkout. Choose a new lane or update the computer.", 409);
  }
  const stages = parseStages(body.stages);
  const signIn = parseSignIn(body.signIn);
  if (state === undefined || (body.stages !== undefined && !stages) || signIn === undefined && body.signIn !== undefined) return badRequest(UNREADABLE_REQUEST_MESSAGE);
  // A launch waits on a sign-in only while it names one; any other state clears it.
  if (state === "waiting_for_sign_in" && !signIn) return badRequest("A launch waiting for a sign-in names the sign-in.");
  // A brain that restarts mid-wait reports its setup again ("joined", whatever its setup stages say)
  // ahead of its new wait (`runCloudBootLaunch` in cloudBootLaunch.ts): the same wait, not its end. The
  // launch stays waiting with its stored step, and nothing of an end runs (no charge of the wait, no
  // "signed in"). Only a finished sign-in (its stage done) or the state "running", "done" or "failed"
  // (a provider already signed in, a move to a free model, the chat started or the setup failed) ends it.
  const restartedWait = row.state === "waiting_for_sign_in" && state === "joined"
    && !(stages ?? []).some((stage) => (stage.id === SIGN_IN_STAGE_ID || stage.id === AGENT_STAGE) && stage.status !== "pending");
  if (restartedWait) state = null;
  // One wait per try: the restarted brain's new wait starts its own clock again, but the end
  // already stored holds (a finished sign-in, a cancel, a failure or a Retry clears it). The step's charge and its sweep read this end.
  const storedEnd = state === "waiting_for_sign_in" ? signInOfRow(row)?.expiresAt : undefined;
  if (signIn && typeof storedEnd === "number" && Number.isFinite(storedEnd) && (typeof signIn.expiresAt !== "number" || signIn.expiresAt > storedEnd)) signIn.expiresAt = storedEnd;
  const signInJson = state === "waiting_for_sign_in" ? JSON.stringify(signIn) : null;
  // A finished launch stays finished: a report that left the computer before the last one can land after it.
  if (row.state === "done" && state !== "done") return fail("launch_closed", "This launch already finished.", 409);
  // A launch the server ended (no join, no sign-in) is having its computer deleted: a late report doesn't revive it.
  if (row.state === "failed" && serverEnded(row.error) && state !== "failed") return fail("launch_closed", "This launch isn't running.", 409);
  const sessionId = body.sessionId === undefined ? undefined : shortString(body.sessionId, 120);
  const reported = body.error === undefined ? undefined : clippedText(body.error, 400);
  // A released computer reports the sign-in timeout in its earlier words: stored in the current ones.
  const error = isSignInNeverFinished(reported) ? SIGN_IN_NEVER_FINISHED : reported;
  // Refused for anything else, the launch keeps waiting and ends by its timeout, which cleans up an unused computer.
  const interrupted = error === CLOUD_LAUNCH_SIGN_IN_INTERRUPTED;
  if (interrupted && (state !== "failed" || row.state !== "waiting_for_sign_in" || row.kind !== "lane"
    || (row.computer_used_at == null && row.sign_in_used_at == null))) return fail("launch_closed", "This launch isn't waiting for that sign-in.", 409);
  if (resumedAt != null) {
    const accountMachine = requestMachineKey(request);
    const agents = stages?.filter(stage => stage.id === AGENT_STAGE);
    const agent = agents?.length === 1 ? agents[0] : undefined;
    if (!accountMachine || (await ownedComputer(env, row.user_id, row.instance_id))?.machine_key !== accountMachine
      || (body.laneId != null && body.laneId !== row.lane_id) || (sessionId != null && sessionId !== row.launch_id)
      || (row.session_id && sessionId !== row.session_id) || body.signIn != null || !agent
      || !(state === "running" && (agent.status === "running" && !sessionId || agent.status === "done" && sessionId === row.launch_id)
        || state === "done" && agent.status === "done" && sessionId === row.launch_id
        || state === "failed" && agent.status === "failed" && !sessionId)) {
      return fail("launch_closed", "This report doesn't match the resumed CLI.", 409);
    }
  }
  // A Mac that reports is signed in, and the person's from here: its screen and apps go past its brain, so nothing
  // could say later that nobody used it. No sweep and no Retry deletes it, and a cancel asks first (`launchComputerInUse`).
  const macUsedAt = isMacLaunch(row) ? now : null;
  const selection = body.selectedKey;
  if (selection !== undefined) {
    const stored = parseJsonColumn<CloudServerLaunchRequest | null>(row.request_json, null, { launchId: row.launch_id, column: "request_json" });
    if (!selection || typeof selection !== "object" || !("credentialId" in selection) || selection.credentialId !== "default"
      || !("provider" in selection) || !stored?.chat || stored.chat.provider !== selection.provider
      || !("cloudKeyVersion" in selection) || !isCloudKeyVersion(selection.cloudKeyVersion)
      || selection.cloudKeyVersion !== stored.chat.cloudKeyVersion
      || !["claude", "codex", "antigravity", "grok"].includes(stored.chat.provider) || stored.continueChat || stored.disableAutomaticApiKey
      || (stored.madeBy && stored.madeBy.kind !== "person") || stored.launch?.parentGrant || stored.chat.switchedFrom) {
      return badRequest("Invalid Cloud key selection.");
    }
  }
  const report = env.DB.prepare(`
    update cloud_launches set
      ${selection ? "request_json = json_set(request_json, '$.chat.credentialId', 'default'),"
        : error === SIGN_IN_NEVER_FINISHED || interrupted ? `request_json = ${keepSignInAccountSql},` : ""}
      state = coalesce(?, state), lane_id = coalesce(?, lane_id), computer_used_at = coalesce(computer_used_at, ?),
      stages_json = coalesce(?, stages_json),
      session_id = case when ? then ? else session_id end,
      error = case when ? then ? else error end,
      approval_url = case when ? is not null then null else approval_url end,
      sign_in_json = case when ? is not null then ? else sign_in_json end,
      updated_at = ?
    where launch_id = ? and instance_id = ? and state not in ('cancelled', 'retrying') and (state <> 'done' or ? = 'done')
      and (case when json_valid(request_json) then json_extract(request_json, '$._cliSignInResumedAt') end) is ?
      ${resumedAt != null ? "and (state = 'running' or state = ?) and (session_id is null or session_id = ?)" : ""}
      ${lostClaim ? "and state = 'running' and session_id is null and lane_id = ? and request_json = ?" : ""}
      ${selection ? "and request_json = ? and state not in ('failed', 'done')" : ""}
      ${interrupted ? "and state = 'waiting_for_sign_in' and (computer_used_at is not null or sign_in_used_at is not null)" : ""}
      and (? is null or lane_id = launch_id or lane_id = ?)
      and (state <> 'failed' or (coalesce(error, '') not in (?, ?, ?, ?, ?, ?) and coalesce(error, '') not in (select value from json_each(?))
        and instr(coalesce(error, ''), ?) <> 1) or ? = 'failed')
  `).bind(
    state, primaryId, macUsedAt, stages ? JSON.stringify(stages) : null,
    sessionId !== undefined ? 1 : 0, sessionId ?? null,
    error !== undefined ? 1 : 0, error ?? null,
    state,
    state, signInJson,
    now, row.launch_id, row.instance_id, state, resumedAt ?? null, ...(resumedAt != null ? [state, sessionId ?? null] : []),
    ...(lostClaim ? [row.lane_id, row.request_json] : []),
    ...(selection ? [row.request_json] : []), primaryId, primaryId,
    JOIN_NEVER_FINISHED, SIGN_IN_NEVER_FINISHED, LEGACY_CLOUD_LAUNCH_SIGN_IN_TIMED_OUT, CLOUD_LAUNCH_SIGN_IN_INTERRUPTED, LAUNCH_COMPUTER_DELETED, LEGACY_LAUNCH_COMPUTER_DELETED,
    JSON.stringify(STOPPED_ENDINGS), CLOUD_LAUNCH_OUT_OF_CREDITS, state,
  );
  // Bind both records in one transaction. A delayed stage from a different
  // checkout cannot replace the first lane id the worker confirmed.
  const writes = [report];
  if (primaryId) {
    writes.push(env.DB.prepare("update cloud_computers set lane_id = ? where user_id = ? and instance_id = ? and changes() = 1")
      .bind(primaryId, row.user_id, row.instance_id));
  }
  // Resume requires the failed opening message. Publishing the launch failure
  // first would leave it permanently unclaimable if the message write fails.
  if (state === "failed" && (error === SIGN_IN_NEVER_FINISHED || interrupted || resumedAt != null)) {
    writes.push(failQueuedMessagesStatement(env, row.launch_id, error || "The CLI didn’t start.", now, "afterLaunchUpdate"));
  }
  const written = writes.length > 1 ? (await env.DB.batch(writes))[0] : await report.run();
  // Only the computer this report was checked against, and never into a Retry
  // that claimed the launch since this request read it.
  if ((written.meta?.changes ?? 0) !== 1) return fail("launch_closed", "This launch isn't running.", 409);
  logStageTimings(row, stages, state, now);
  // The chat exists: the computer started it with the first message.
  if (sessionId) {
    await env.DB.batch([
      firstMessageDeliveredStatement(env, row.launch_id, sessionId, now),
      // A chat's message this launch carries reads delivered, even after an earlier try marked it failed.
      chatMessagesDeliveredStatement(env, row.launch_id, now),
    ]);
    // The follow-ups queued on the launch join the new chat's queue, so the chat shows a failed one.
    try {
      await carryLaunchMessagesToChat(env, row, sessionId, now);
    } catch (error) {
      // The report itself stands: only the chat's view of the follow-ups is missing.
      reportCloudFailure("cloud.launch_messages_carry_failed", { userId: row.user_id, launchId: row.launch_id, error: error instanceof Error ? error.name : "unknown" });
    }
  }
  // The computer gave up on the sign-in itself: its queued messages fail as with the server's
  // own timeout, and the minute cron deletes the computer (`failUnjoinedLaunches`).
  if (state === "failed" && error === SIGN_IN_NEVER_FINISHED) {
    noteSignInStep(env, deps, row, "timed_out", "computer", now);
  }
  // The sign-in step (`signInWait.ts`): its wait is free time on the computer from the first report;
  // once it ends signed in (the chat starts, on its provider or a free model) the wait is charged.
  if (state === "waiting_for_sign_in" && row.state !== "waiting_for_sign_in") {
    noteSignInStep(env, deps, row, "shown", "computer", now);
  }
  if (state === "waiting_for_sign_in" && signIn?.expiresAt != null && row.sign_in_free_opened_at == null && row.instance_id) {
    await openSignInFreeWait(env, row, await ownedComputer(env, row.user_id, row.instance_id), now, signIn.expiresAt);
  }
  // The sign-in finished: the wait is charged. Any later report of a chat on its way tries a charge
  // that failed again (`sign_in_charged_at` still empty); a charged one is never charged twice.
  if (resumedAt == null && (state === "joined" || state === "running" || state === "done") && row.sign_in_free_at != null && row.sign_in_charged_at == null) {
    await chargeSignInWait(env, row, now);
  }
  if (row.state === "waiting_for_sign_in" && (state === "joined" || state === "running" || state === "done")) {
    noteSignInStep(env, deps, row, "signed_in", "computer", now);
  }
  // Cold eligible Linux launch just finished setup (`state: "done"`): trigger the async
  // background fork -> scrub -> 12 s gate -> snapshot pipeline without blocking the user.
  // Never enqueue if the `environment` stage ended in a warning/failure (e.g. a failed
  // `phase: "background"` or `Start now` install) or is still running/pending — the box's
  // `node_modules` would be missing or half-written.
  if (state === "done" && row.state !== "done" && row.instance_id && row.project_origin && deps.onSnapshotReadyToBuild) {
    const snapInfo = parseJsonColumn<CloudLaunchSnapshotInfo | null>(row.snapshot_info_json ?? null, null, { launchId: row.launch_id, column: "snapshot_info_json" });
    if (snapInfo && snapInfo.eligible && !snapInfo.used && snapInfo.buildQueued) {
      const effectiveStages = stages && stages.length > 0
        ? stages
        : parseJsonColumn<CloudLaunchStage[]>(row.stages_json, [], { launchId: row.launch_id, column: "stages_json" });
      const envStage = effectiveStages.find((stage) => stage.id === "environment");
      if (envStage && envStage.status !== "done" && envStage.status !== "skipped") {
        logCloud("cloud.repo_snapshot_skipped_unclean_env", {
          launchId: row.launch_id,
          instanceId: row.instance_id,
          envStatus: envStage.status,
        });
      } else {
        const parsedReq = parseJsonColumn<CloudServerLaunchRequest | null>(row.request_json, null, { launchId: row.launch_id, column: "request_json" });
        const task = deps.onSnapshotReadyToBuild({
          userId: row.user_id,
          instanceId: row.instance_id,
          repoOrigin: row.project_origin,
          setupKey: setupKeyOf(parsedReq),
          now,
        }).catch((error: unknown) => {
          reportCloudFailure("cloud.repo_snapshot_enqueue_failed", {
            launchId: row.launch_id,
            instanceId: row.instance_id,
            message: error instanceof Error ? error.name : "unknown",
          });
        });
        if (deps.waitUntil) deps.waitUntil(task);
        else await task;
      }
    }
  }
  return json(recordOf((await readLaunch(env, row.launch_id))!, now));
}

/* ---- Cancel ---- */

const CANCEL_DELETE = { who: "launch_cancel", reason: "launch_cancelled" };

/**
 * Whether `computer` is still the launch's own: every launch tags the computer
 * it makes with its id (`ade_request_id`), and only a keep (a cancel's, a
 * Retry's) clears it. A launch's delete, its owed delete and the cancel sweep
 * never touch any other computer (the `leftByCancel` select holds the same
 * condition in SQL).
 */
const launchOwnsComputer = (computer: Pick<ComputerRow, "request_id">, launchId: string): boolean =>
  computer.request_id != null && computer.request_id === launchId;

/**
 * Deletes the computer of a launch that ended before its agent, through the
 * gate: only while the launch's row says so and nobody used the computer, or
 * when the person's cancel named it (`withoutCopy`). `owe`: the delete
 * of a cancel, which the server goes on with when the provider refuses it
 * (`owedDeletes.ts`). Every other caller gets a refusal thrown, as one of the
 * gate: the computer stays then.
 */
async function deleteLaunchComputer(
  env: CloudEnv,
  provider: CloudProvider,
  row: LaunchRow,
  now: number,
  why: { who: string; reason: string } = CANCEL_DELETE,
  { owe = false, withoutCopy = false }: { owe?: boolean; withoutCopy?: boolean } = {},
): Promise<"deleted" | "owed" | "none" | "not_its"> {
  if (!row.instance_id) return "none";
  const computer = await ownedComputer(env, row.user_id, row.instance_id);
  if (!computer) return "none";
  // A computer a keep gave to the person (a Retry stopped after its keep, a cancel that landed mid-Retry) stays.
  if (!launchOwnsComputer(computer, row.launch_id)) {
    logCloud("cloud.launch_delete_refused_kept", { launchId: row.launch_id, instanceId: computer.instance_id, reason: why.reason });
    return "not_its";
  }
  if (computer.mac_delete_after_save_at != null) {
    // Asked again: one more try now, not at the next sweep.
    const owed = parseJsonColumn<DeleteOwed | null>(computer.mac_delete_after_save_json ?? null, null, { launchId: row.launch_id, column: "mac_delete_after_save_json" });
    if (isMacRow(computer) || owed?.owed !== true) return isMacRow(computer) ? "deleted" : "owed";
    return await tryOwedDelete(env, provider, computer, owed, now) ? "deleted" : "owed";
  }
  const lane = continuedLaneOf(row, computer);
  const gone = await deleteThroughGate(env, provider, computer, why, { ask: { at: now, save: "none", ...(withoutCopy ? { note: { who: why.who, withoutCopy, body: null } } : {}) }, keepLane: lane && { reason: "freed", facts: lane }, owe });
  if (!gone.ok) throw new CloudProviderError(gone.reason, gone.code, 409);
  // A Mac whose drive still saves is gone for the person already, as a deleted one is.
  return gone.state === "owed" && owe && !isMacRow(computer) ? "owed" : "deleted";
}

/**
 * The lane that a continue launch's computer took from the lanes without a computer (its adoption ended that row,
 * `adoptionStatements`) while the launch never got the lane's chat. A delete of the computer by the launch (its
 * cancel, a Retry, a join or sign-in that never finished, the failed-continue sweep) keeps it: the close writes the
 * lane's row back, with the branch and shape the next continue starts from. Null for any other launch.
 */
function continuedLaneOf(row: LaunchRow, computer: ComputerRow): CloudLaneFacts | null {
  if (!row.continue_chat_id || !row.lane_id) return null;
  const facts = {
    laneId: computer.lane_id ?? row.lane_id,
    laneName: computer.lane_name ?? row.lane_name,
    projectOrigin: computer.lane_project_origin ?? row.project_origin,
    branch: computer.lane_branch ?? continuedBranchOf(row),
  };
  return facts.laneId && facts.laneName ? facts : null;
}

/** The reason of an undone move's delete of its new computer (`undoMove` in moves.ts), whose launch may have ended well. */
export const MOVE_UNDONE_DELETE_REASON = "move_failed";

/**
 * Whether an owed delete still may go. One that passed the gate before its
 * mark always does. The rest is for the marks of the server before the gate,
 * and can go once none is left. For a launch: it was cancelled, or was a
 * borrowed computer's and failed (its delete is owed as well: `handleRunnerStart`,
 * `leftByCancel`), it was never a keep, and the computer is still that launch's
 * (`request_id` cleared on keep); an undone move's new computer goes whatever its
 * launch says, as it may have signed in before the move failed and nobody ever
 * got it. For a borrowed computer whose chat went: it is still that chat's in
 * `cloud_chat_runners`. One deleted itself (`asked`) always goes.
 */
async function deleteStillOwed(env: CloudEnv, computer: ComputerRow, owed: DeleteOwed): Promise<boolean> {
  if (owed.passed) return true;
  if (owed.launchId != null) {
    if (!launchOwnsComputer(computer, owed.launchId)) return false;
    if (owed.reason === MOVE_UNDONE_DELETE_REASON) return true;
    const launch = await env.DB.prepare(`
      select 1 as owed from cloud_launches where launch_id = ? and user_id = ? and (state = 'cancelled' or (state = 'failed' and kind = 'runner')) and coalesce(error, '') <> ?
    `).bind(owed.launchId, computer.user_id, CLOUD_LAUNCH_CANCELLED_COMPUTER_KEPT).first<{ owed: number }>();
    return launch != null;
  }
  return owed.asked === true || owed.runnerChatId != null && await isBorrowedBy(env, computer, owed.runnerChatId);
}

/** An owed delete that may not go any more: the computer is the person's again, and its meter runs from now. */
async function dropDeleteOwed(env: CloudEnv, computer: ComputerRow, now: number): Promise<void> {
  await endFreeWindow(env, computer, now);
  await env.DB.prepare(`
    update cloud_computers set mac_delete_after_save_at = null, mac_delete_after_save_json = null where instance_id = ? and mac_delete_after_save_at = ?
  `).bind(computer.instance_id, computer.mac_delete_after_save_at).run();
  reportCloudFailure("cloud.delete_owed_dropped", { instanceId: computer.instance_id, requestId: computer.request_id });
}

const MAC_SAVE_STUCK_MS = 60 * 60_000;

/**
 * The computers whose delete waits: Macs marked while their drive saved, and
 * the owed ones (`owedDeletes.ts`). Each is deleted now, with the reason
 * its mark gives. A Mac still saving refuses again and stays marked for the
 * next tick; an owed one is one more `tryOwedDelete`.
 */
async function deleteOwedComputers(env: CloudEnv, provider: CloudProvider, now: number): Promise<void> {
  // Each kind has its own share of the tick, and owed deletes go in the order of their last try: deletes the
  // provider refuses for hours can't hide newer ones, or the Macs waiting on a save.
  const owedSql = markSql("$.owed");
  // A Mac NoMac refused outright waits `MAC_DELETE_REFUSED_RETRY_MS` between tries; deleted computers whose after-steps failed are retried.
  await finishAfterSteps(env, provider, now, UNJOINED_PER_TICK);
  const [macs, owedRows] = await Promise.all([
    env.DB.prepare(`
      select * from cloud_computers where mac_delete_after_save_at is not null and deleted_at is null and coalesce(${owedSql}, 0) <> 1
        and coalesce(${markSql("$.refusedAt")}, 0) <= ?
      order by mac_delete_after_save_at limit ?
    `).bind(now - MAC_DELETE_REFUSED_RETRY_MS, UNJOINED_PER_TICK).all<ComputerRow>(),
    env.DB.prepare(`
      select * from cloud_computers where mac_delete_after_save_at is not null and deleted_at is null and coalesce(${owedSql}, 0) = 1
      order by coalesce(json_extract(mac_delete_after_save_json, '$.triedAt'), mac_delete_after_save_at) limit ?
    `).bind(UNJOINED_PER_TICK).all<ComputerRow>(),
  ]);
  for (const computer of [...(macs.results ?? []), ...(owedRows.results ?? [])]) {
    const why = parseJsonColumn<{ who?: unknown; reason?: unknown; wasFree?: unknown; owed?: unknown; passed?: unknown; launchId?: unknown; runnerChatId?: unknown; asked?: unknown; tries?: unknown; after?: unknown; refusedTries?: unknown; stuckReported?: unknown } | null>(computer.mac_delete_after_save_json ?? null, null, { launchId: computer.request_id ?? computer.instance_id, column: "mac_delete_after_save_json" });
    // What the delete that marked it runs once the computer is gone (a Mac's or a borrowed computer's) runs here, once.
    const after = why?.after && typeof why.after === "object" ? why.after as AfterSteps : null;
    const args = {
      who: typeof why?.who === "string" ? why.who : after || why?.who === null ? null : "launch_cancel",
      reason: typeof why?.reason === "string" ? why.reason : "launch_cancelled",
    };
    const owed: DeleteOwed | null = why?.owed === true && (why.passed === true || typeof why.launchId === "string" || typeof why.runnerChatId === "string")
      ? {
          ...args,
          ...(after ? { after: after as DeleteOwed["after"] } : {}),
          owed: true,
          ...(why.wasFree === true ? { wasFree: true as const } : {}),
          ...(why.passed === true ? { passed: true as const } : {}),
          launchId: typeof why.launchId === "string" ? why.launchId : null,
          ...(typeof why.runnerChatId === "string" ? { runnerChatId: why.runnerChatId } : {}),
          ...(why.asked === true ? { asked: true as const } : {}),
          tries: typeof why.tries === "number" ? why.tries : 1,
          code: "",
          triedAt: now,
        }
      : null;
    if (owed && !await deleteStillOwed(env, computer, owed)) {
      await dropDeleteOwed(env, computer, now).catch((error: unknown) => {
        reportCloudFailure("cloud.delete_owed_drop_failed", { instanceId: computer.instance_id, code: providerCodeOf(error) });
      });
      continue;
    }
    if (owed) {
      if (await tryOwedDelete(env, provider, computer, owed, now) && after) await runAfterSteps(env, provider, computer, after, now, why?.reason);
      continue;
    }
    try {
      const pass = await passOwedDelete(env, provider, computer);
      if (!pass) continue;
      await deleteComputer(env, provider, pass, args, now);
      captureCloudWork(env, computer, why?.wasFree === true || computer.lane_keep_reason ? "free" : "delete", "completed", "after_retry", now);
      if (after) await runAfterSteps(env, provider, computer, after, now, why?.reason);
    } catch (error) {
      if (error instanceof CloudProviderError && error.code === TRY_AGAIN_CODE) {
        // A save takes minutes; one NoMac still refuses after an hour is a drive DAEX pays for and nobody uses.
        // Reported once a Mac; it is tried every tick still.
        if (now - (computer.mac_delete_after_save_at ?? now) > MAC_SAVE_STUCK_MS && why?.stuckReported !== true) {
          reportCloudFailure("cloud.mac_delete_after_save_stuck", { instanceId: computer.instance_id });
          await setMarkFacts(env, computer, { stuckReported: true });
        }
        continue;
      }
      if (error instanceof CloudProviderError && error.code === MAC_DELETE_FAILED_CODE) {
        // NoMac refused it outright: tried again `MAC_DELETE_REFUSED_RETRY_MS` later, reported on the first refusal
        // only. The mark keeps the count and the time (`refusedTries`, `refusedAt`), for the owner's look.
        const refusedTries = (typeof why?.refusedTries === "number" ? why.refusedTries : 0) + 1;
        await setMarkFacts(env, computer, { refusedTries, refusedAt: now });
        if (refusedTries === 1) reportCloudFailure("cloud.mac_delete_after_save_refused", { instanceId: computer.instance_id }, "cloud-mac");
        continue;
      }
      reportCloudFailure("cloud.mac_delete_after_save_failed", { instanceId: computer.instance_id, code: error instanceof CloudProviderError ? error.code : "unknown" });
    }
  }
}

/** How long a Mac NoMac refused to delete outright waits before the sweep tries it again. */
const MAC_DELETE_REFUSED_RETRY_MS = 60 * 60_000;

/**
 * A cancelled launch whose computer a keep already gave to the person (a
 * Retry's, `launchOwnsComputer`): it ends as a cancel's keep, so every screen
 * says the computer stayed (`keptComputerId`).
 */
async function noteKeptByOther(env: CloudEnv, row: LaunchRow, now: number): Promise<void> {
  await env.DB.prepare("update cloud_launches set error = ?, updated_at = ? where launch_id = ? and state = 'cancelled'")
    .bind(CLOUD_LAUNCH_CANCELLED_COMPUTER_KEPT, now, row.launch_id).run();
  row.state = "cancelled";
  row.error = CLOUD_LAUNCH_CANCELLED_COMPUTER_KEPT;
}

/** A cancelled launch whose computer someone used: it stays, a plain computer of the account. */
async function keepCancelledComputer(env: CloudEnv, row: LaunchRow, instanceId: string, now: number): Promise<void> {
  await env.DB.batch([
    env.DB.prepare("update cloud_launches set error = ?, updated_at = ? where launch_id = ? and state = 'cancelled'")
      .bind(CLOUD_LAUNCH_CANCELLED_COMPUTER_KEPT, now, row.launch_id),
    // The launch's create can't take it back as its own (`replayRequest`).
    env.DB.prepare("update cloud_computers set request_id = null where instance_id = ? and user_id = ? and request_id = ?")
      .bind(instanceId, row.user_id, row.launch_id),
  ]);
  row.error = CLOUD_LAUNCH_CANCELLED_COMPUTER_KEPT;
  row.instance_id = instanceId;
  // Pricing v3: as a Retry's keep, the chat that never started holds no ad price on it (`releaseFirstProof`).
  const stored = parseJsonColumn<(CloudServerLaunchRequest & { adProof?: { chatId?: string; messageId?: string } }) | null>(row.request_json, null, { launchId: row.launch_id, column: "request_json" });
  const opening = stored?.chat ?? stored?.cli;
  const firstMessageId = opening
    ? opening.messageId ?? row.launch_id
    : typeof stored?.adProof?.messageId === "string" ? stored.adProof.messageId : null;
  if (firstMessageId) await releaseFirstProof(env as GravityEnv, row.user_id, instanceId, firstMessageId, now);
  logCloud("cloud.launch_computer_kept", { launchId: row.launch_id, instanceId, why: "cancel" });
}

/**
 * The person's cancel of the queued message that started a continue launch
 * (`chatMessages.ts`): the launch's own cancel, with its rules for the
 * computer (deleted, or kept when someone used it; refused once the agent
 * started). Another account's launch doesn't exist for it.
 */
export async function cancelServerLaunch(env: CloudEnv, userId: string, launchId: string, deps: LaunchRouteDeps): Promise<Response> {
  const row = await readLaunch(env, launchId);
  if (!row || row.user_id !== userId) return fail("not_found", "DAEX Cloud has no such launch.", 404);
  return await handleCancel(env, row, deps);
}

async function handleCancel(env: CloudEnv, row: LaunchRow, deps: LaunchRouteDeps, request?: Request): Promise<Response> {
  const cannotDelete = () => fail("unavailable", "DAEX Cloud can't delete the computer right now. Delete it in Settings › DAEX Cloud.", 503);
  // The launch is cancelled; its computer's delete waits on the provider, and the server keeps trying (`owedDeletes.ts`).
  const deleteOwed = () => fail(CLOUD_COMPUTER_DELETE_OWED_CODE, CLOUD_LAUNCH_DELETE_OWED, 503);
  // Sent only after the person saw that someone used the computer and chose to delete that work too.
  // It names that computer; an older app names none.
  const query = request ? new URL(request.url).searchParams : null;
  const mayDeleteUsed = (instanceId: string): boolean =>
    query?.get("deleteComputer") === "1" && (query.get(CLOUD_LAUNCH_CANCEL_COMPUTER_QUERY) ?? instanceId) === instanceId;
  if (row.state === "cancelled") {
    // A delete that failed last time is tried again while the computer is still on the account; a kept one stays.
    const computer = row.instance_id && row.error !== CLOUD_LAUNCH_CANCELLED_COMPUTER_KEPT ? await ownedComputer(env, row.user_id, row.instance_id) : null;
    if (computer) {
      // The first cancel may not have written its keep yet: the same rule holds here, unless the delete is decided and owed.
      if (!mayDeleteUsed(computer.instance_id) && computer.mac_delete_after_save_at == null && await launchComputerInUse(env, row, deps.now)) {
        await keepCancelledComputer(env, row, computer.instance_id, deps.now);
        return json(recordOf(row, deps.now));
      }
      if (!deps.provider) return cannotDelete();
      const deleted = await deleteLaunchComputer(env, deps.provider, row, deps.now, CANCEL_DELETE, { owe: true, withoutCopy: mayDeleteUsed(computer.instance_id) });
      if (deleted === "owed") return deleteOwed();
      if (deleted === "not_its") await noteKeptByOther(env, row, deps.now);
    }
    return json(recordOf(row, deps.now));
  }
  // Its computer is gone, so no lane is left to delete in its place: this cancel is the only way to clear the launch.
  if (row.state === "failed" && row.instance_id && agentStartedIn(row) && !await ownedComputer(env, row.user_id, row.instance_id)) {
    await env.DB.prepare("update cloud_launches set state = 'cancelled', error = ?, updated_at = ? where launch_id = ? and state = 'failed' and instance_id = ?")
      .bind(LAUNCH_ENDED_WITH_COMPUTER, deps.now, row.launch_id, row.instance_id).run();
    return json(recordOf((await readLaunch(env, row.launch_id))!, deps.now));
  }
  const alreadyStarted = () => fail("launch_started", row.kind === "bot"
    ? `This ${BRAND.BOT_NOUN}'s computer already started. Delete it to stop it.`
    : "The lane already started. Delete its computer to stop it.", 409);
  if (row.state === "done" || agentStartedIn(row)) return alreadyStarted();
  // Closed first, so the computer's next write is refused and a create in
  // flight deletes what it made. The computer to delete is the one the row
  // holds after this write: a create that adopted one since the read above is
  // deleted here, never left behind. The agent's stage is checked again in the
  // same write: a report that it started, landing since the read, wins.
  const closed = await env.DB.prepare(`
    update cloud_launches set state = 'cancelled', approval_url = null, sign_in_json = null, updated_at = ? where launch_id = ? and state not in ('done', 'cancelled')
      and not exists (
        select 1 from json_each(case when json_valid(stages_json) then stages_json else '[]' end)
        where json_extract(value, '$.id') = ? and coalesce(json_extract(value, '$.status'), 'pending') not in ('pending', 'skipped')
      )
    returning instance_id
  `).bind(deps.now, row.launch_id, AGENT_STAGE).first<{ instance_id: string | null }>();
  const latest = (await readLaunch(env, row.launch_id))!;
  if (!closed) {
    // Another cancel won (its delete is retried like any), or the launch finished meanwhile.
    if (latest.state === "cancelled") return await handleCancel(env, latest, deps, request);
    return alreadyStarted();
  }
  let kept = false;
  if (closed.instance_id) {
    const target = { ...latest, instance_id: closed.instance_id };
    // Someone used the computer (a terminal, another chat): without the person's confirm, given after the
    // warning, the launch ends and the computer stays theirs, a plain computer, like a Retry's keep.
    kept = !mayDeleteUsed(closed.instance_id) && await ownedComputer(env, row.user_id, closed.instance_id) != null && await launchComputerInUse(env, target, deps.now);
    if (kept) {
      await keepCancelledComputer(env, latest, closed.instance_id, deps.now);
    } else {
      if (!deps.provider) return cannotDelete();
      const deleted = await deleteLaunchComputer(env, deps.provider, target, deps.now, CANCEL_DELETE, { owe: true, withoutCopy: mayDeleteUsed(closed.instance_id) });
      if (deleted === "not_its") {
        await noteKeptByOther(env, latest, deps.now);
        kept = true;
      }
      if (deleted === "owed") {
        logCloud("cloud.launch_cancelled", { userId: row.user_id, launchId: row.launch_id, instanceId: closed.instance_id, kept, owed: true });
        if (row.state === "waiting_for_sign_in" && request) noteSignInStep(env, deps, row, "cancelled", signInClientOf(request), deps.now);
        return deleteOwed();
      }
    }
  }
  logCloud("cloud.launch_cancelled", { userId: row.user_id, launchId: row.launch_id, instanceId: closed.instance_id, kept });
  if (row.state === "waiting_for_sign_in" && request) noteSignInStep(env, deps, row, "cancelled", signInClientOf(request), deps.now);
  // The answer carries the wait's end note, as a read does (a client shows it from this answer).
  const record = recordOf(latest, deps.now);
  await withSignInFacts(env, [{ row: latest, answer: record }], deps);
  return json(record);
}

/* ---- A waiting chat moves to DAEX Free Models ---- */

/**
 * Restore a confirmed key and its revision or a model switch made in the
 * sign-in step. A client that sends the first choice again (its own copy of
 * the request) starts the free model, not the sign-in the person skipped. A
 * different choice is the person's and goes as sent.
 */
function keepSelectedLaunchRoute(existing: LaunchRow, parsed: ParsedLaunchRequest): ParsedLaunchRequest {
  const stored = parseJsonColumn<CloudServerLaunchRequest | null>(existing.request_json, null, { launchId: existing.launch_id, column: "request_json" });
  const prior = stored?.cli;
  if (prior?.switchedFrom && parsed.cli && (prior.messageId ?? existing.launch_id) === parsed.cli.messageId
    && parsed.cli.provider === prior.switchedFrom.provider && parsed.cli.modelId === prior.switchedFrom.modelId) {
    return { ...parsed, cli: { ...parsed.cli, provider: prior.provider, modelId: prior.modelId, switchedFrom: prior.switchedFrom } };
  }
  if (prior?.cloudKeyVersion && parsed.cli && (prior.messageId ?? existing.launch_id) === parsed.cli.messageId
    && prior.provider === parsed.cli.provider && prior.modelId === parsed.cli.modelId) {
    return { ...parsed, cli: { ...parsed.cli, cloudKeyVersion: prior.cloudKeyVersion } };
  }
  // Setup can fail before the computer confirms the key slot. In that
  // case retry the saved revision under the same automatic billing rules,
  // and keep an unconfirmed legacy default key so Retry cannot drop it.
  if (stored?.chat && parsed.chat
    && (stored.chat.credentialId === "default"
      || (stored.chat.automaticCloudKey && parsed.chat.automaticCloudKey)
      || (stored.chat.cloudKeyVersion !== undefined && !stored.chat.automaticCloudKey && !stored.chat.switchedFrom))
    && (stored.chat.messageId ?? existing.launch_id) === parsed.chat.messageId
    && stored.chat.provider === parsed.chat.provider && stored.chat.modelId === parsed.chat.modelId) {
    return {
      ...parsed,
      chat: {
        ...parsed.chat,
        credentialId: stored.chat.credentialId,
        cloudKeyVersion: stored.chat.cloudKeyVersion,
        ...(stored.chat.switchedFrom ? { switchedFrom: stored.chat.switchedFrom } : {}),
      },
    };
  }
  const moved = stored?.chat?.switchedFrom;
  if (!moved || !stored?.chat || !parsed.chat) return parsed;
  if ((stored.chat.messageId ?? existing.launch_id) !== parsed.chat.messageId) return parsed;
  if (parsed.chat.provider !== moved.provider || parsed.chat.modelId !== moved.modelId) return parsed;
  return { ...parsed, chat: { ...parsed.chat, provider: stored.chat.provider, modelId: stored.chat.modelId, credentialId: stored.chat.credentialId, cloudKeyVersion: stored.chat.cloudKeyVersion, effort: null, fast: false, switchedFrom: moved } };
}

/**
 * `POST /cloud/launches/:launch/free-model`: the person's chat launch, while
 * it waits in its sign-in step, starts on a free model instead, with its
 * first message unchanged, on the same computer: the computer reads the new
 * provider and model on its next read of the launch and starts the chat.
 * The first DAEX Free Model when they can take the chat (409
 * `free_models_consent` while the account has no answer). For a client that
 * sends `CLOUD_LAUNCH_ZEN_QUERY`, OpenCode Zen's free model
 * (`ZEN_SWITCH_MODEL`, the one the step's `freeModel` then names) when they
 * can't or the account said no to them. Any other client gets 409
 * `free_models_unavailable` when they can't and `free_models_consent` after a
 * no. `modelId` in the body is the free model the button named: the chat starts
 * on that one or is refused, whatever the account's state became since. Once per
 * launch: a later call answers the record as it is.
 */
async function handleFreeModel(request: Request, env: CloudEnv, row: LaunchRow, deps: LaunchRouteDeps): Promise<Response> {
  const body = (await readJson(request)) ?? {};
  // An outside agent never takes this step for the person.
  if (body.origin === "mcp") return fail("outside_agent", "Only you can choose this for your chat.", 403);
  const stored = parseJsonColumn<CloudServerLaunchRequest | null>(row.request_json, null, { launchId: row.launch_id, column: "request_json" });
  const asked = shortString(body.modelId, 200);
  // Another device moved the chat first, to a free model this button didn't name: never told as this one's.
  const canonical = (modelId: string) => adeFreeModelById(modelId)?.id ?? modelId;
  const movedElsewhere = (modelId: string) => asked != null && canonical(asked) !== canonical(modelId);
  const elsewhere = () => fail("launch_not_waiting", "This chat already started on another free model.", 409);
  // Already on a free model (this call ran before): the same answer again.
  if (row.kind === "chat" && stored?.chat && isFreeModelId(stored.chat.modelId)) {
    if (movedElsewhere(stored.chat.modelId)) return elsewhere();
    const record = recordOf(row, deps.now);
    await withSignInFacts(env, [{ row, answer: record }], deps);
    return json(record);
  }
  if (!canSwitchToFreeModel(row, stored)) return fail("launch_not_waiting", "This chat isn't waiting for a sign-in any more.", 409);
  const gate: FreeModelGate = deps.freeModelGate ? await deps.freeModelGate() : { kind: "unavailable", message: "DAEX Free Models aren't available right now." };
  // Zen's free model needs no yes, so a button that named it asks nothing.
  const namedZen = deps.zenFreeModel === true && asked === ZEN_SWITCH_MODEL.modelId;
  // A client that doesn't know Zen's free model, or whose button named a DAEX one, never gets Zen's instead.
  const daexOnly = !deps.zenFreeModel || isAdeFreeModelId(asked);
  // No answer yet: the client asks, then calls again.
  if (!namedZen && (gate.kind === "consent" || (gate.kind === "declined" && daexOnly))) return fail("free_models_consent", "Turn on DAEX Free Models first.", 409);
  if (gate.kind === "unavailable" && daexOnly) return fail("free_models_unavailable", gate.message, 409);
  const toDaex = gate.kind === "ok" && !namedZen;
  const toModelId = toDaex ? SWITCH_FREE_MODEL.id : ZEN_SWITCH_MODEL.modelId;
  const chat = stored!.chat!;
  const next: CloudServerLaunchRequest = {
    ...stored!,
    // The first message, its attachments and its id stay as they are.
    // What it asked for first: a Retry that sends it again keeps the free model (`keepSelectedLaunchRoute`).
    chat: { ...chat, credentialId: undefined, cloudKeyVersion: undefined, automaticCloudKey: undefined, expectedCloudKeyVersion: undefined, provider: "opencode", modelId: toModelId, effort: null, fast: false, switchedFrom: chat.switchedFrom ?? { provider: chat.provider, modelId: chat.modelId } },
  };
  const written = await env.DB.prepare(`
    update cloud_launches set request_json = ?, updated_at = ? where launch_id = ? and state = 'waiting_for_sign_in' and request_json = ?
  `).bind(JSON.stringify(next), deps.now, row.launch_id, row.request_json).run();
  const latest = (await readLaunch(env, row.launch_id))!;
  if ((written.meta?.changes ?? 0) !== 1) {
    // Another call switched it, or the step ended meanwhile.
    const latestRequest = parseJsonColumn<CloudServerLaunchRequest | null>(latest.request_json, null, { launchId: latest.launch_id, column: "request_json" });
    if (latestRequest?.chat && isFreeModelId(latestRequest.chat.modelId)) return movedElsewhere(latestRequest.chat.modelId) ? elsewhere() : json(recordOf(latest, deps.now));
    return fail("launch_not_waiting", "This chat isn't waiting for a sign-in any more.", 409);
  }
  noteSignInStep(env, deps, row, "free_model", signInClientOf(request), deps.now);
  // The person watches this DAEX Free Models chat from here (`freeModels.ts`), as with a chat started on one.
  // Zen's free model shows no cards, so there is nothing to watch.
  if (toDaex) {
    await noteFreeModelLaunch(env as Parameters<typeof noteFreeModelLaunch>[0], row.user_id, request, row.launch_id, deps.now).catch((error: unknown) => {
      reportCloudFailure("cloud.free_models.launch_note_failed", { message: error instanceof Error ? error.message : "unknown" });
    });
  }
  logCloud("cloud.launch_free_model", { userId: row.user_id, launchId: row.launch_id, model: toDaex ? "daex" : "zen" });
  const record = recordOf(latest, deps.now);
  await withSignInFacts(env, [{ row: latest, answer: record }], deps);
  return json(record);
}

/**
 * `POST /cloud/launches/:launch/model`: switch a chat or CLI launch waiting in its
 * sign-in step to ANY available provider/model on the same already-booted cloud
 * computer (keeping the prompt, attachments, and VM intact). The cloud computer
 * reads the updated `request.chat` or `request.cli` on its next poll and either starts immediately
 * (if ready / free) or begins sign-in for the new provider.
 */
async function handleSwitchModel(request: Request, env: CloudEnv, row: LaunchRow, deps: LaunchRouteDeps): Promise<Response> {
  const body = (await readJson(request)) ?? {};
  if (body.origin === "mcp") return fail("outside_agent", "Only you can choose this for your chat.", 403);
  const nextProvider = typeof body.provider === "string" ? body.provider.trim().toLowerCase() : "";
  if (body.openCodeSelection !== undefined || body.connectionKeyVersion !== undefined
    || (typeof body.presetId === "string" && isConnectionRoute(body.presetId.trim()))) {
    return fail("invalid_model", "Start a new launch to use this API connection.", 400);
  }
  const nextModelId = typeof body.modelId === "string" ? body.modelId.trim() : "";
  if (needsCloudConsoleKey(nextProvider, nextModelId)) {
    return fail("invalid_model", "Start a new launch to choose an OpenCode Console key and plan.", 400);
  }
  const validProvider = nextProvider === "opencode" || cloudRemoteSignInOf(nextProvider) != null;
  if (!validProvider || !MODEL_ID.test(nextModelId)) {
    return fail("invalid_model", "Choose a valid provider and model.", 400);
  }
  if (isFreeModelId(nextModelId) && nextProvider !== "opencode") {
    return fail("invalid_model", "Free models must use the OpenCode provider.", 400);
  }
  const stored = parseJsonColumn<CloudServerLaunchRequest | null>(row.request_json, null, { launchId: row.launch_id, column: "request_json" });
  const chat = stored?.chat ?? stored?.cli;
  if (!stored || !chat || row.state !== "waiting_for_sign_in" || stored.continueChat != null) {
    return fail("launch_not_waiting", "This launch isn't waiting for a sign-in any more.", 409);
  }
  if (body.credentialId != null && body.credentialId !== "default") return fail("invalid_model", "Choose a valid Cloud credential.", 400);
  const explicit = body.credentialId === "default" || body.preferApiKey === true;
  if (body.expectedCloudKeyVersion !== undefined && (!explicit || !isCloudKeyVersion(body.expectedCloudKeyVersion))) {
    return fail("key_unavailable", "Choose the Cloud API key again.", 400);
  }
  if (explicit && (stored.cli || !["claude", "codex", "antigravity", "grok"].includes(nextProvider))) {
    return fail("invalid_model", "Choose a supported Chat model to use this key.", 400);
  }
  if (stored.cli && cloudLaunchIsUnattended(stored) && (chat.provider !== nextProvider || chat.modelId !== nextModelId)) {
    // Switching drops the old CLI's custom route. Don't start a subscription login in its place.
    const refusal = unattendedCloudCliRefusal(nextProvider);
    if (refusal) return fail("key_required", refusal, 400);
  }
  let cloudKeyVersion: string | undefined;
  const planProvider = nextProvider === "claude" || nextProvider === "codex";
  if (!stored.cli && ((planProvider && (explicit || !planRunsInCloudChat(env, nextProvider)))
    || (explicit && (nextProvider === "antigravity" || nextProvider === "grok")))) {
    if (!explicit) return fail("cli_only", cliOnlySubscriptionSentence(nextProvider), 400);
    cloudKeyVersion = await deps.cloudKeyVersion?.(nextProvider, true).catch(() => undefined);
    if (cloudKeyVersion) {
      const blocked = await nativeCloudKeyRefusal(deps, nextProvider, cloudKeyVersion, true);
      if (blocked) return blocked;
    }
    if (body.expectedCloudKeyVersion !== undefined && body.expectedCloudKeyVersion !== cloudKeyVersion) {
      return fail("key_unavailable", "The Cloud API key changed. Review the new key before sending.", 400);
    }
    if (!isCloudKeyVersion(cloudKeyVersion)) {
      return fail("key_unavailable", "Check or replace the chosen API key in Providers before switching this chat.", 400);
    }
  }
  if (stored.cli && isAdeFreeModelId(nextModelId)) return fail("invalid_model", ADE_FREE_MODELS_CHAT_ONLY_MESSAGE, 400);
  const sameChatRoute = stored.cli
    ? true
    : explicit
      ? stored.chat?.credentialId === "default" && stored.chat.cloudKeyVersion === cloudKeyVersion && !stored.chat.automaticCloudKey
      : stored.chat?.credentialId == null && stored.chat?.cloudKeyVersion === undefined && !stored.chat?.automaticCloudKey;
  if (chat.provider === nextProvider && chat.modelId === nextModelId && sameChatRoute) {
    const record = recordOf(row, deps.now);
    await withSignInFacts(env, [{ row, answer: record }], deps);
    return json(record);
  }
  const toDaexFree = isAdeFreeModelId(nextModelId);
  if (toDaexFree) {
    const gate: FreeModelGate = deps.freeModelGate ? await deps.freeModelGate() : { kind: "unavailable", message: "DAEX Free Models aren't available right now." };
    if (gate.kind === "consent" || gate.kind === "declined") return fail("free_models_consent", "Turn on DAEX Free Models first.", 409);
    if (gate.kind === "unavailable") return fail("free_models_unavailable", gate.message, 409);
  }
  const next: CloudServerLaunchRequest = stored.cli ? {
    ...stored,
    cli: { ...stored.cli, provider: nextProvider, modelId: nextModelId, cloudKeyVersion: undefined,
      switchedFrom: stored.cli.switchedFrom ?? { provider: chat.provider, modelId: chat.modelId } },
  } : {
    ...stored,
    chat: {
      ...stored.chat!,
      credentialId: explicit ? "default" : undefined,
      cloudKeyVersion,
      automaticCloudKey: undefined,
      expectedCloudKeyVersion: undefined,
      provider: nextProvider,
      modelId: nextModelId,
      effort: null,
      fast: false,
      switchedFrom: chat.switchedFrom ?? { provider: chat.provider, modelId: chat.modelId },
    },
  };
  const written = await env.DB.prepare(`
    update cloud_launches set request_json = ?, updated_at = ? where launch_id = ? and state = 'waiting_for_sign_in' and request_json = ?
  `).bind(JSON.stringify(next), deps.now, row.launch_id, row.request_json).run();
  const latest = (await readLaunch(env, row.launch_id))!;
  if ((written.meta?.changes ?? 0) !== 1) {
    const latestRequest = parseJsonColumn<CloudServerLaunchRequest | null>(latest.request_json, null, { launchId: latest.launch_id, column: "request_json" });
    const current = latestRequest?.chat ?? latestRequest?.cli;
    if (current?.provider === nextProvider && current.modelId === nextModelId
      && (stored.cli || (latestRequest?.chat?.credentialId === (explicit ? "default" : undefined)
        && latestRequest?.chat?.cloudKeyVersion === cloudKeyVersion
        && !latestRequest?.chat?.automaticCloudKey))) {
      return json(recordOf(latest, deps.now));
    }
    return fail("launch_not_waiting", "This chat isn't waiting for a sign-in any more.", 409);
  }
  if (isFreeModelId(nextModelId)) {
    noteSignInStep(env, deps, row, "free_model", signInClientOf(request), deps.now);
  }
  noteSignInStep(env, deps, row, "switched_model", signInClientOf(request), deps.now);
  if (toDaexFree) {
    await noteFreeModelLaunch(env as Parameters<typeof noteFreeModelLaunch>[0], row.user_id, request, row.launch_id, deps.now).catch((error: unknown) => {
      reportCloudFailure("cloud.free_models.launch_note_failed", { message: error instanceof Error ? error.message : "unknown" });
    });
  }
  logCloud("cloud.launch_switch_model", { userId: row.user_id, launchId: row.launch_id, provider: nextProvider, modelId: nextModelId });
  const record = recordOf(latest, deps.now);
  await withSignInFacts(env, [{ row: latest, answer: record }], deps);
  return json(record);
}

/* ---- The account-token routes ---- */

export async function routeLaunches(request: Request, path: string, env: CloudEnv, userId: string, routeDeps: LaunchRouteDeps): Promise<Response> {
  const url = new URL(request.url);
  // Only a client that says it knows Zen's free model at the sign-in step gets it offered (`CLOUD_LAUNCH_ZEN_QUERY`).
  // Only a client that sends `CLOUD_LAUNCH_CODEX_TERMINAL_QUERY=1` receives Codex `kind: "terminal"` sign-ins.
  const deps: LaunchRouteDeps = {
    ...routeDeps,
    zenFreeModel: url.searchParams.get(CLOUD_LAUNCH_ZEN_QUERY) === "1",
    antigravityRemote: url.searchParams.get(CLOUD_LAUNCH_ANTIGRAVITY_REMOTE_QUERY) === "1",
    codexTerminal: url.searchParams.get(CLOUD_LAUNCH_CODEX_TERMINAL_QUERY) === "1",
  };
  if (path === CLOUD_PATHS.launches) {
    if (request.method === "POST") return handleStart(request, env, userId, deps);
    if (request.method === "GET" && url.searchParams.get("active") === "1") return handleActiveList(env, userId, deps, url.searchParams.get("botId"));
    return notFound();
  }
  const route = launchRouteOf(path);
  if (!route) return notFound();
  const { launchId, action, rest } = route;
  if (action === "messages") {
    const row = await ownLaunch(env, userId, launchId);
    return row ? await routeLaunchMessages(request, env, row, rest, deps.now) : notFound();
  }
  if (action === "files" && rest.length === 1) {
    if (request.method === "PUT") return handlePutFile(request, env, userId, launchId, rest[0]!, deps.now);
    if (request.method === "GET") {
      if (!await takeRequest(env, userId, "launch_file_reads", deps.now)) return tooManyRequests();
      const row = await ownLaunch(env, userId, launchId);
      return row ? handleGetFile(env, row, rest[0]!) : notFound();
    }
    return notFound();
  }
  if (rest.length) return notFound();
  const row = await ownLaunch(env, userId, launchId);
  if (!row) {
    // A computer that signed in again reads its sign-in here, as a new one reads its launch.
    const signedIn = action === undefined && request.method === "GET" ? await finishComputerSignIn(env, userId, launchId, deps.now) : null;
    return signedIn ? json(signedIn) : notFound();
  }
  if (action === undefined) {
    if (request.method === "GET") {
      let current = row;
      if (current.state === "making" && !current.instance_id && deps.now - current.updated_at >= 10_000 && deps.adoptMakingLaunch) {
        const adoptedInstance = await deps.adoptMakingLaunch(current.launch_id);
        if (adoptedInstance) {
          // `lostStartLinkStatement` links `chat`/`lane`/`runner`/`bot` launches inside the adoption batch;
          // also link `machine` launches (and any previously adopted row) that hit an upstream create timeout.
          await linkAdoptedLaunchStatement(env, current.launch_id, adoptedInstance, deps.now).run();
        }
        current = (await ownLaunch(env, userId, launchId)) ?? current;
      }
      const record = recordOf(current, deps.now);
      if (record.request && url.searchParams.get(CLOUD_CONNECTION_FEATURE) !== "1"
        && (hasCloudConnection(record.request) || hasBoundLaunchPrompt(record.request))) {
        return fail("update_needed", "Update DAEX before opening this launch. This version can't verify the selected API connection.", 409);
      }
      if (record.request && record.projectOrigin) {
        const currentOrigin = await currentLaunchOrigin(env, userId, record);
        if (currentOrigin) record.projectOrigin = record.request.project.origin = currentOrigin;
      }
      if (record.request?.checkoutMode === "primary" && record.laneId) record.request.lane.id = record.laneId;
      record.request = requestForReader(record.request, new URL(request.url).searchParams.get(CLOUD_KNOWN_FREE_MODELS_QUERY));
      await withSignInFacts(env, [{ row: current, answer: record }], deps);
      if (current.instance_id && ["failed", "cancelled", "done"].includes(record.state)) {
        const by = await computerDeletedByOf(env, current);
        if (by) record.computerDeletedBy = by;
      }
      return json(await withMacFacts(env, record, userId));
    }
    if (request.method === "DELETE") return await followedBy(await handleCancel(env, row, deps, request), env, launchId, deps);
    return notFound();
  }
  if (action === "stages" && request.method === "PUT") return await followedBy(await handleStages(request, env, row, deps.now, deps), env, launchId, deps);
  if (action === "resume-cli-sign-in" && request.method === "POST") return resumeCliSignIn(request, env, row, deps.now);
  if (action === "free-model" && request.method === "POST") return await followedBy(await handleFreeModel(request, env, row, deps), env, launchId, deps);
  if (action === "model" && request.method === "POST") return await followedBy(await handleSwitchModel(request, env, row, deps), env, launchId, deps);
  return notFound();
}

/* ---- The caller's launches in progress ---- */

/** Most launches the active list answers. */
const ACTIVE_LIST_LIMIT = 50;
/** Ordinary failures stay for a day. Recoverable subscription CLIs stay until the stored request expires. */
const ACTIVE_FAILED_MS = 24 * 60 * 60_000;
/** A scout's failed launch stays discoverable via `?active=1&botId=` for one hour. */
const BOT_ACTIVE_FAILED_MS = 60 * 60_000;
const LIVE_BOT_STATES: ReadonlySet<string> = new Set(["making", "joining", "needs_approval", "joined", "waiting_for_sign_in", "running", "retrying"]);

async function handleActiveList(
  env: CloudEnv,
  userId: string,
  deps: Pick<LaunchRouteDeps, "now" | "signInExtras" | "zenFreeModel" | "codexTerminal" | "antigravityRemote">,
  botIdParam?: string | null,
): Promise<Response> {
  const now = deps.now;
  if (botIdParam != null) {
    if (!isBotId(botIdParam)) return json({ launches: [] } satisfies CloudLaunchList);
    const newest = await env.DB.prepare(`
      select * from cloud_launches
      where user_id = ? and kind = 'bot' and bot_id = ?
      order by created_at desc limit 1
    `).bind(userId, botIdParam).first<LaunchRow>();
    if (!newest) return json({ launches: [] } satisfies CloudLaunchList);
    const live = LIVE_BOT_STATES.has(newest.state) && newest.expires_at > now;
    const recentFailure = newest.state === "failed" && newest.updated_at > now - BOT_ACTIVE_FAILED_MS;
    if (!live && !recentFailure) return json({ launches: [] } satisfies CloudLaunchList);
    if (live && newest.instance_id) {
      const deleted = await env.DB.prepare("select 1 as gone from cloud_computers where instance_id = ? and deleted_at is not null limit 1")
        .bind(newest.instance_id).first<{ gone: number }>();
      if (deleted) return json({ launches: [] } satisfies CloudLaunchList);
    }
    const entries = [{ row: newest, answer: summaryOf(newest, now) }];
    await withSignInFacts(env, entries, deps);
    return json({ launches: entries.map((entry) => entry.answer) } satisfies CloudLaunchList);
  }
  const rows = (await env.DB.prepare(`
    select * from cloud_launches
    where user_id = ? and state not in ('draft', 'done', 'cancelled') and (state <> 'failed' or updated_at > ?
      or (kind = 'lane' and expires_at > ? and error in (?, ?, ?) and session_id is null
        and (computer_used_at is not null or sign_in_used_at is not null)))
      -- A computer with nothing on it is followed by its own caller (a move, the phone's new computer), never listed:
      -- an older app reads every row here as a chat or a lane.
      and coalesce(kind, '') not in ('machine', 'bot', 'runner')
      -- A launch still "in progress" on a deleted computer is not (one left from before the delete closed it).
      -- A failure stays for its window with its error and Retry; a Retry in flight stays too.
      and (state in ('failed', 'retrying')
        or not exists (select 1 from cloud_computers c where c.instance_id = cloud_launches.instance_id and c.deleted_at is not null))
      -- A failure a later launch of the same lane replaced has nothing left to retry, whatever became of that one.
      and (state <> 'failed' or lane_id is null or not exists (
        select 1 from cloud_launches later
        where later.user_id = cloud_launches.user_id and later.lane_id = cloud_launches.lane_id
          and later.created_at > cloud_launches.created_at and later.state <> 'draft'))
    order by (state = 'failed' and updated_at <= ?), created_at desc limit ?
  `).bind(userId, now - ACTIVE_FAILED_MS, now, SIGN_IN_NEVER_FINISHED, LEGACY_CLOUD_LAUNCH_SIGN_IN_TIMED_OUT, CLOUD_LAUNCH_SIGN_IN_INTERRUPTED,
    now - ACTIVE_FAILED_MS, ACTIVE_LIST_LIMIT).all<LaunchRow>()).results ?? [];
  // A stored failure can read as cancelled (`recordOf`): an ended launch, not listed.
  const entries = rows.map((row) => ({ row, answer: summaryOf(row, now) })).filter((entry) => entry.answer.state !== "cancelled");
  await withSignInFacts(env, entries, deps);
  // Only actual recoveries get the longer window. A missing computer, key route or started agent never does.
  const answer: CloudLaunchList = { launches: entries
    .filter(({ row, answer }) => row.state !== "failed" || row.updated_at > now - ACTIVE_FAILED_MS || answer.retainedCliSignIn)
    .map(entry => entry.answer) };
  return json(answer);
}

/** A write that changed the launch tells `onProgress` (an automation's run). Its failure never fails the write. */
async function followedBy(response: Response, env: CloudEnv, launchId: string, deps: LaunchRouteDeps): Promise<Response> {
  if (!deps.onProgress || !response.ok) return response;
  const row = await readLaunch(env, launchId);
  if (row) {
    await deps.onProgress(recordOf(row, deps.now)).catch((error: unknown) => {
      reportCloudFailure("cloud.launch_progress_follow_failed", { launchId, error: error instanceof Error ? error.message : "unknown" });
    });
  }
  return response;
}

/* ---- The join: the computer, with no account token ---- */

/** The page a person opens to approve the computer's device sign-in. */
function approvalPageOf(env: CloudEnv, request: Request, userCode: string): string {
  const origin = trustedHttpsOrigin(env.DEVICE_PAGE_ORIGIN, { requireExactOrigin: true }) ?? new URL(request.url).origin;
  return `${origin}/device?user_code=${encodeURIComponent(userCode)}`;
}

/** Whether the provider's own record says this computer was made for this launch. */
async function instanceIsLaunchs(provider: CloudProvider, instanceId: string, launchId: string): Promise<boolean | "unreadable"> {
  try {
    const instance = await provider.getInstance(instanceId);
    return instance.status !== "deleted" && instance.metadata[CLOUD_LAUNCH_METADATA.launchId] === launchId;
  } catch (error) {
    if (error instanceof CloudProviderError && error.status === 404) return false;
    reportCloudFailure("cloud.launch_join_check_failed", { launchId, code: error instanceof CloudProviderError ? error.code : "unknown" });
    return "unreadable";
  }
}

/** The join's sentence when the sign-in link couldn't be minted, by the device approval's error. */
const MINT_FAILED: Record<string, string> = {
  expired: "The computer's sign-in expired. It starts a new one.",
  not_found: "DAEX has no such sign-in. The computer starts a new one.",
  already_used: "That sign-in was already used. The computer starts a new one.",
};
const MINT_UNAVAILABLE = "DAEX's account service can't approve sign-ins right now. Try again in a moment.";

/**
 * Whether the device sign-in a launch's join named was approved: the computer
 * holds (or can still collect) its session, so it never needs to join again.
 */
async function signInApproved(env: CloudEnv, userCode: string | null): Promise<boolean> {
  if (!userCode) return false;
  const signIn = await findByUserCode(env, userCode);
  return signIn?.status === "approved" || signIn?.status === "consumed";
}

/**
 * The row a join's code is kept on: a launch's, or an existing computer's
 * that signs in again (`computerSignIn.ts`). Both tables have the same names
 * for the join's columns (migration 0146), so one join serves both.
 */
type JoinHome = {
  table: "cloud_launches" | "cloud_computer_sign_ins";
  idColumn: "launch_id" | "sign_in_id";
  row: Pick<LaunchRow, "user_id" | "state" | "instance_id" | "join_hash" | "join_expires_at" | "join_used_at" | "join_rejoins" | "join_user_code" | "created_at">;
};

async function readJoinHome(env: CloudEnv, id: string): Promise<JoinHome | null> {
  const launch = await readLaunch(env, id);
  if (launch) return { table: "cloud_launches", idColumn: "launch_id", row: launch };
  const signIn = await readComputerSignIn(env, id);
  return signIn && { table: "cloud_computer_sign_ins", idColumn: "sign_in_id", row: signIn };
}

/**
 * `POST /cloud/launches/:launch/join`. The code is checked before anything
 * else is read for the caller: its hash, then its time. The code is the only
 * proof; the header and the provider's metadata only name the computer, and
 * must name the launch's. A computer whose launch's create hasn't finished
 * (`making`, no computer recorded yet) is told to ask again
 * (`join_not_ready`). Claimed atomically while the launch is still joining,
 * then the link is minted for the launch's own account; a link that couldn't
 * be minted puts the claim back, so the computer can ask again with a fresh
 * sign-in. A code already spent may join again while the launch is
 * `joining` or `needs_approval` and the sign-in it named was not approved (a
 * brain that restarted mid-sign-in, a lost answer), at most `MAX_REJOINS`
 * times: that join names a fresh device sign-in, and an approval page shown
 * for the old one is withdrawn. A computer that signs in again joins here too
 * (`JoinHome`); no launch made it, so its own live row names it and not the
 * provider's metadata.
 */
export async function handleLaunchJoin(request: Request, env: CloudEnv, path: string, deps: { provider: CloudProvider | null; now: number }): Promise<Response> {
  const route = launchRouteOf(path);
  const launchId = route?.launchId ?? "";
  if (!UUID.test(launchId)) return notFound();
  const body = await readJson(request);
  if (!body) return badRequest(UNREADABLE_REQUEST_MESSAGE);
  const nonce = typeof body.nonce === "string" && body.nonce.length >= 20 && body.nonce.length <= 200 ? body.nonce : null;
  if (!nonce) return fail("join_refused", JOIN_REFUSED, 403);
  const home = await readJoinHome(env, launchId);
  if (!home?.row.join_hash || !constantTimeEqual(await sha256Hex(nonce), home.row.join_hash)) return fail("join_refused", JOIN_REFUSED, 403);
  const { table, idColumn, row } = home;
  const { now } = deps;
  // The create's answer was lost and no adoption (the minute tick, or a retried start) linked the computer yet: its code is right, its window not open.
  if (row.state === "making" && !row.instance_id) return joinNotReady();
  if (row.join_expires_at == null || row.join_expires_at <= now) return fail("join_expired", "This computer's join code expired. Cancel the launch and start it again.", 410);
  const joinExpiresAt = row.join_expires_at;
  const instanceId = request.headers.get(CLOUD_INSTANCE_HEADER)?.trim() ?? "";
  if (!instanceId || instanceId !== row.instance_id) {
    logCloud("cloud.launch_join_wrong_computer", { launchId });
    return fail("join_refused", JOIN_REFUSED, 403);
  }
  if (row.state === "cancelled" || row.state === "failed" || row.state === "done" || row.state === "retrying") return fail("launch_closed", "This launch isn't running.", 409);

  if (body.needsApproval === true) {
    // Only after the code was spent by this computer: it names the sign-in a person approves.
    if (row.join_used_at == null || !row.join_user_code) return fail("join_refused", JOIN_REFUSED, 403);
    if (row.state !== "joining" && row.state !== "needs_approval") return fail("launch_closed", "This launch is past its join.", 409);
    // A sign-in the person didn't approve in its 10 minutes is replaced by a
    // fresh one from the same computer; the person still approves it themselves.
    const freshCode = typeof body.userCode === "string" ? normalizeUserCode(body.userCode) : null;
    // A sign-in already approved is never swapped for another: the computer has its session.
    if (freshCode && freshCode !== row.join_user_code && await signInApproved(env, row.join_user_code)) {
      return fail("join_used", "This computer's join code was already used.", 409);
    }
    const userCode = freshCode ?? row.join_user_code;
    await env.DB.prepare(`
      update ${table} set state = 'needs_approval', join_user_code = ?, approval_url = ?, updated_at = ? where ${idColumn} = ? and state in ('joining', 'needs_approval')
    `).bind(userCode, approvalPageOf(env, request, userCode), now, launchId).run();
    logCloud("cloud.launch_needs_approval", { launchId });
    return json({ ok: true, state: "needs_approval", joinExpiresAt });
  }

  const rejoin = row.join_used_at != null;
  const joinUsed = () => fail("join_used", "This computer's join code was already used.", 409);
  if (rejoin && row.state !== "joining" && row.state !== "needs_approval") return joinUsed();
  if (rejoin && (row.join_rejoins >= MAX_REJOINS || await signInApproved(env, row.join_user_code))) {
    logCloud("cloud.launch_rejoin_refused", { launchId, rejoins: row.join_rejoins });
    return joinUsed();
  }
  const userCode = typeof body.userCode === "string" ? normalizeUserCode(body.userCode) : null;
  if (!userCode) return badRequest("The join needs the computer's sign-in code.");
  if (!deps.provider) return fail("unavailable", "DAEX Cloud can't check this computer right now. Try again soon.", 503);
  const isLaunchs = table === "cloud_launches" ? await instanceIsLaunchs(deps.provider, instanceId, launchId) : true;
  if (isLaunchs === "unreadable") return fail("unavailable", "DAEX Cloud can't check this computer right now. Try again soon.", 503);
  if (!isLaunchs) {
    reportCloudFailure("cloud.launch_join_metadata_mismatch", { launchId });
    return fail("join_refused", JOIN_REFUSED, 403);
  }
  // The claim holds only if nothing moved since the read: the same spend (none,
  // or the one a rejoin saw), the same rejoin count, the code, its time, the
  // computer, and a launch still joining (a cancel during the provider check
  // above wins). A rejoin counts against `MAX_REJOINS`.
  const rejoinCount = rejoin ? 1 : 0;
  const claimed = await env.DB.prepare(`
    update ${table} set join_used_at = ?, join_user_code = ?, approval_url = null, join_rejoins = join_rejoins + ?,
      state = case when state = 'needs_approval' then 'joining' else state end, updated_at = ?
    where ${idColumn} = ? and coalesce(join_used_at, 0) = ? and join_rejoins = ? and join_hash = ? and join_expires_at > ? and instance_id = ?
      and state in ('joining', 'needs_approval')
  `).bind(now, userCode, rejoinCount, now, launchId, row.join_used_at ?? 0, row.join_rejoins, row.join_hash, now, instanceId).run();
  if ((claimed.meta?.changes ?? 0) !== 1) {
    const latest = (await readJoinHome(env, launchId))?.row;
    return latest && latest.state !== "joining" && latest.state !== "needs_approval"
      ? fail("launch_closed", "This launch isn't running.", 409)
      : joinUsed();
  }
  const link = await mintDeviceApprovalLink(env, { userId: row.user_id, userCode, origin: new URL(request.url).origin }, resolveDeviceRequestOptions({}));
  if (!link.ok) {
    // Back to what the claim found: an unspent code stays unspent, and a rejoin that minted nothing isn't counted.
    logCloud("cloud.launch_join_mint_failed", { launchId, error: link.error, rejoin });
    await env.DB.prepare(`update ${table} set join_used_at = ?, join_user_code = ?, join_rejoins = join_rejoins - ? where ${idColumn} = ? and join_used_at = ?`)
      .bind(row.join_used_at, row.join_user_code, rejoinCount, launchId, now).run();
    // The app has a browser fallback without ticket configuration. A join needs it.
    if (link.status === 503) reportOperationalFailure("cloud.launch_ticket_unconfigured");
    return fail(link.error, MINT_FAILED[link.error] ?? MINT_UNAVAILABLE, link.status);
  }
  // The computer signs in to Clerk next, from this address: Clerk's "new device" email for that sign-in isn't sent
  // (`newDeviceEmail.ts`). Before the link is answered, so the note is there first. Never fails the join.
  // The network the computer joined from is ADE Cloud's own (Free Small's tripwire, `sponsoredSmall.ts`). Never fails the join.
  await Promise.all([
    expectCloudComputerSignIn(env, row.user_id, request, now),
    noteComputerJoin(env, instanceId, requestNetwork(request)).catch((error: unknown) => {
      reportCloudFailure("cloud.computer_join_network_failed", { message: error instanceof Error ? error.message : "unknown" });
    }),
  ]);
  logCloud("cloud.launch_joined", { launchId, userId: row.user_id, rejoin, msSinceStart: msSinceLaunchStart(row, now) });
  return json({ url: link.url, joinExpiresAt });
}

/* ---- The minute cron ---- */

/**
 * How long after its launch left `joining` a computer is still taken as just signed in: its first check-in can land
 * after the tick that sees the launch move on (an approval that took longer than the no-check-in limit).
 */
const JUST_JOINED_MS = 5 * 60_000;

/**
 * The computers the no-check-in sleep leaves awake: a launch still joining inside its window, or one that joined
 * and moved on in the last `JUST_JOINED_MS` (not failed or cancelled). A computer that signs in again likewise.
 */
export async function computersJoiningLaunches(env: CloudEnv, now: number): Promise<Set<string>> {
  const rows = (await env.DB.prepare(`
    select instance_id from cloud_launches where instance_id is not null and (
      (state in ('joining', 'needs_approval') and join_expires_at > ?)
      or (join_used_at is not null and state not in ('joining', 'needs_approval', 'failed', 'cancelled') and updated_at > ?)
    )
  `).bind(now, now - JUST_JOINED_MS).all<{ instance_id: string }>()).results ?? [];
  return new Set([...rows.map((row) => row.instance_id), ...await computersSigningIn(env, now)]);
}


/**
 * How long past its join window a launch whose computer never signed in is
 * left alone: a join claimed in the window's last minute can still have its
 * sign-in approved (10 minutes) and report `joined`.
 */
const JOIN_GIVE_UP_GRACE_MS = 15 * 60_000;
/** Most never-joined launches one tick ends; the rest wait for the next. */
const UNJOINED_PER_TICK = 20;
/**
 * A person's start that made nothing is ended this long after its start (or
 * its Retry). A start that is only slow holds its reservation until the tick
 * adopts its computer or, after `PENDING_TIMEOUT_MS` with nothing made,
 * releases it; only then, and never while a reservation or computer of its
 * request is left, is it ended.
 */
const MADE_NOTHING_AFTER_MS = PENDING_TIMEOUT_MS + 5 * 60_000;
/**
 * How long a launch may sit in its sign-in step with no word from its
 * computer before the server ends it and deletes the computer (each report
 * moves `updated_at`). The real end is the computer's: its wait
 * (`cloudSignInWaitMsFor`, 15 minutes, a cloud Mac 10) reports the timeout,
 * or, from a computer that names `expiresAt`, `CLOUD_SIGN_IN_END_GRACE_MS`
 * after it (`signInEndedSql`). This one is for an older computer gone silent.
 */
const SIGN_IN_WAIT_MS = 45 * 60_000;
/** The computer's own timeout reports the same error, so both end the same way. */
const SIGN_IN_NEVER_FINISHED = CLOUD_LAUNCH_SIGN_IN_TIMED_OUT;
/** The sign-in timeout in its current or earlier words (a released computer's report, an older row). */
const isSignInNeverFinished = (error: string | null | undefined): boolean =>
  error === SIGN_IN_NEVER_FINISHED || error === LEGACY_CLOUD_LAUNCH_SIGN_IN_TIMED_OUT;
/** Every ending in the sign-in step. The timeout sweeps read `isSignInNeverFinished`: an interrupted wait is never theirs. */
const endedInSignIn = (error: string | null | undefined): boolean =>
  isSignInNeverFinished(error) || error === CLOUD_LAUNCH_SIGN_IN_INTERRUPTED;
/** A waiting launch past its end: silent for `SIGN_IN_WAIT_MS`, or past the `expiresAt` its computer named plus the grace. Binds: the two cut-offs. */
const signInEndedSql = "(updated_at <= ? or coalesce(json_extract(sign_in_json, '$.expiresAt'), 9007199254740991) <= ?)";
/** The server's own endings: the computer is deleted with or after them, so no report brings the launch back. */
const serverEnded = (error: string | null): boolean => error === JOIN_NEVER_FINISHED || endedInSignIn(error)
  || error === LAUNCH_COMPUTER_DELETED || error === LEGACY_LAUNCH_COMPUTER_DELETED || stoppedEnded(error);
/** The endings `failStoppedLaunches` writes: its computer stays stopped, so no late report brings the launch back. */
const STOPPED_ENDINGS: readonly string[] = [CLOUD_LAUNCH_COMPUTER_STOPPED, ACCOUNT_BLOCKED_MESSAGE, ...Object.values(CLOUD_MAC_START_FAILED_SENTENCES)];
const stoppedEnded = (error: string | null): boolean =>
  error != null && (STOPPED_ENDINGS.includes(error) || error.startsWith(CLOUD_LAUNCH_OUT_OF_CREDITS));

/**
 * The launch states before its chat starts, where a stopped computer can't go
 * on by itself (`running`: its setup, until the agent's stage starts).
 */
const BEFORE_CHAT_STATES = ["joining", "needs_approval", "joined", "waiting_for_sign_in", "running"] as const;
/** The server's own stops, which nothing undoes by itself (a stopped computer doesn't wake on a request): the launch ends at once. */
const SERVER_STOP_REASONS: ReadonlySet<string> = new Set(["out_of_hours", "blocked", "user"]);
/**
 * Any other stop (one the provider reported, a Mac's: `boot_failed`,
 * `mac_switch_off`, …) ends the launch only after this long: the code that
 * stopped it may end the launch itself with its own sentence first, and a
 * launch whose state changed is left as it is. A Mac whose start failed for
 * good (`mac_start_failed`: no stopped Mac comes back by itself) doesn't wait,
 * except after the boot cap's own stop (`boot_failed`), and its launch ends
 * with the Mac's own sentence.
 */
const OTHER_STOP_GRACE_MS = 10 * 60_000;

/**
 * Launches whose computer the server stopped before the chat started (the
 * credits ran out, a block, a person's stop; `cloud_power_log` says which):
 * they fail at the next tick with why and what to do (any other stop after
 * `OTHER_STOP_GRACE_MS`), instead of a spinner until
 * the join or sign-in window ends. The stop already ended the meter; Retry
 * deletes the stopped computer and makes a new one. A free sign-in wait isn't
 * stopped at 0 credits (`stopAll` skips a free window), so it isn't ended here.
 */
async function failStoppedLaunches(env: CloudEnv, now: number, onProgress?: (record: CloudLaunchRecord) => Promise<void>): Promise<number> {
  const rows = (await env.DB.prepare(`
    select l.*, c.status_changed_at as stopped_at, c.type as computer_type, c.cpu as computer_cpu, c.memory_gb as computer_memory_gb,
      c.provider as computer_provider, c.mac_start_failed,
      (select p.reason from cloud_power_log p where p.instance_id = l.instance_id and p.action = 'stop' order by p.created_at desc limit 1) as stop_reason
    from cloud_launches l join cloud_computers c on c.instance_id = l.instance_id and c.user_id = l.user_id
    where l.state in (select value from json_each(?)) and c.status = 'stopped' and c.deleted_at is null limit ?
  `).bind(JSON.stringify(BEFORE_CHAT_STATES), UNJOINED_PER_TICK).all<LaunchRow & StoppedComputerFacts>()).results ?? [];
  let ended = 0;
  for (const row of rows) {
    // The agent started: the lane is the person's, and its chat ended or rests like any other.
    if (row.state === "running" && agentStartedIn(row)) continue;
    const macFailed = row.computer_provider === "nomac" && row.mac_start_failed && Object.hasOwn(CLOUD_MAC_START_FAILED_SENTENCES, row.mac_start_failed)
      ? CLOUD_MAC_START_FAILED_SENTENCES[row.mac_start_failed as keyof typeof CLOUD_MAC_START_FAILED_SENTENCES]
      : null;
    // The boot cap's own stop (`bootFailed`: stop, then mac_start_failed, then its launch end, three writes)
    // waits the grace like any other, so its own sentence wins; after it, the Mac's sentence ends the launch.
    const waits = !SERVER_STOP_REASONS.has(row.stop_reason ?? "") && (!macFailed || row.stop_reason === "boot_failed");
    if (waits && now - (row.stopped_at ?? now) < OTHER_STOP_GRACE_MS) continue;
    const small = cloudSizeFor(row.computer_type, row.computer_cpu, row.computer_memory_gb)?.tier === "small";
    const error = macFailed ?? await stoppedLaunchSentence(env, row.user_id, row.stop_reason, now, small).catch((cause: unknown) => {
      reportCloudFailure("cloud.launch_stopped_sentence_failed", { launchId: row.launch_id, message: cause instanceof Error ? cause.name : "unknown" });
      return CLOUD_LAUNCH_COMPUTER_STOPPED;
    });
    const failed = await env.DB.prepare(`
      update cloud_launches set state = 'failed', error = ?, approval_url = null, sign_in_json = null, updated_at = ?
      where launch_id = ? and instance_id = ? and state = ? and updated_at = ?
        and exists (select 1 from cloud_computers where instance_id = ? and status = 'stopped' and deleted_at is null)
    `).bind(error, now, row.launch_id, row.instance_id, row.state, row.updated_at, row.instance_id).run();
    if ((failed.meta?.changes ?? 0) !== 1) continue;
    ended += 1;
    logCloud("cloud.launch_computer_stopped", { userId: row.user_id, launchId: row.launch_id, instanceId: row.instance_id, reason: macFailed ? `mac_start_failed:${row.mac_start_failed}` : row.stop_reason ?? "unknown" });
    try {
      await failQueuedMessagesStatement(env, row.launch_id, error, now).run();
      const latest = await readLaunch(env, row.launch_id);
      if (latest && onProgress) await onProgress(recordOf(latest, now));
    } catch (cause) {
      reportCloudFailure("cloud.launch_stopped_end_failed", { launchId: row.launch_id, message: cause instanceof Error ? cause.name : "unknown" });
    }
  }
  return ended;
}

type StoppedComputerFacts = {
  stop_reason: string | null;
  stopped_at: number | null;
  computer_type: string | null;
  computer_cpu: number | null;
  computer_memory_gb: number | null;
  computer_provider: string | null;
  mac_start_failed: string | null;
};

/** Why a launch's computer stopped, and what the person can do, by the stop's reason and the computer's size. */
async function stoppedLaunchSentence(env: CloudEnv, userId: string, reason: string | null, now: number, small: boolean): Promise<string> {
  if (reason === "blocked") return ACCOUNT_BLOCKED_MESSAGE;
  if (reason !== "out_of_hours") return CLOUD_LAUNCH_COMPUTER_STOPPED;
  // The way out the out-of-credits refusal names for this account (`outOfHours` in routes.ts).
  const account = await loadAccount(env, userId, now);
  const currentPlan = boughtPlanIdOf(account);
  if (currentPlan !== "free") {
    const canUseExtra = stripeRules(account) === "paid";
    if (canUseExtra) {
      return CLOUD_LAUNCH_OUT_OF_CREDITS + CLOUD_LAUNCH_OUT_OF_CREDITS_WAY_OUT[currentPlan === "max" ? "credits_top" : "credits"];
    }
    return currentPlan === "max"
      ? `${CLOUD_LAUNCH_OUT_OF_CREDITS} Your credits renew automatically next period, or choose a plan in Settings › DAEX Cloud.`
      : `${CLOUD_LAUNCH_OUT_OF_CREDITS} Upgrade your plan in Settings › DAEX Cloud, or wait for your credits to renew.`;
  }
  if (account.free_github_hold != null) {
    const held = await freePlanGithubOf(env, account).catch(() => null);
    if (held && held.state !== "ok") return `${CLOUD_LAUNCH_OUT_OF_CREDITS} ${held.sentence}`;
  }
  if (hasNoFreePlan(account)) return CLOUD_LAUNCH_OUT_OF_CREDITS + CLOUD_LAUNCH_OUT_OF_CREDITS_WAY_OUT.plan;
  const gravity = env as Parameters<typeof smallUsesNoHours>[0];
  if (await smallUsesNoHours(gravity, account)) return CLOUD_LAUNCH_OUT_OF_CREDITS + CLOUD_LAUNCH_OUT_OF_CREDITS_WAY_OUT.small_free;
  const wayOut = await freeSmallWayOut(gravity, account);
  // A bigger computer: Retry makes the same size, which 0 credits refuses, so the way out is a new start on Small.
  if (wayOut && !small) return CLOUD_LAUNCH_OUT_OF_CREDITS + CLOUD_LAUNCH_OUT_OF_CREDITS_WAY_OUT[`${wayOut}_bigger`];
  return CLOUD_LAUNCH_OUT_OF_CREDITS + CLOUD_LAUNCH_OUT_OF_CREDITS_WAY_OUT[wayOut ?? "plan"];
}

/**
 * Launches whose computer never signed in, past the join window and a grace:
 * reads already showed them failed, and now the computer is deleted and the
 * row says failed, so it stops counting against the account's computers and
 * disk. The computer goes first: a delete that fails leaves the launch for the
 * next tick. `onProgress` follows each (an automation's run ends with it). One
 * indexed read when there are none.
 */
export async function failUnjoinedLaunches(
  env: CloudEnv,
  deps: { provider: CloudProvider | null; now?: number; onProgress?: (record: CloudLaunchRecord) => Promise<void> },
): Promise<number> {
  const now = deps.now ?? Date.now();
  let ended = await failStoppedLaunches(env, now, deps.onProgress);
  const rows = (await env.DB.prepare(`
    select * from cloud_launches where state in ('joining', 'needs_approval') and join_expires_at <= ? limit ?
  `).bind(now - JOIN_GIVE_UP_GRACE_MS, UNJOINED_PER_TICK).all<LaunchRow>()).results ?? [];
  const provider = deps.provider;
  if (!provider) return ended;
  for (const row of rows) {
    // Claimed first: a join that lands after this read finds the launch closed
    // (`launch_closed`), and one that landed before it makes this claim miss,
    // so a computer that did join is never deleted.
    const failed = await env.DB.prepare(`
      update cloud_launches set state = 'failed', error = ?, approval_url = null, updated_at = ?
      where launch_id = ? and state in ('joining', 'needs_approval') and join_expires_at <= ?
    `).bind(JOIN_NEVER_FINISHED, now, row.launch_id, now - JOIN_GIVE_UP_GRACE_MS).run();
    if ((failed.meta?.changes ?? 0) !== 1) continue;
    try {
      await deleteLaunchComputer(env, provider, row, now, { who: "launch_join", reason: "launch_never_joined" });
    } catch (error) {
      // The read below tries the delete again on later ticks, until the computer is gone.
      reportCloudFailure("cloud.launch_never_joined_end_failed", { launchId: row.launch_id, code: error instanceof CloudProviderError ? error.code : "unknown" });
    }
    try {
      ended += 1;
      logCloud("cloud.launch_never_joined", { userId: row.user_id, launchId: row.launch_id, instanceId: row.instance_id });
      const latest = await readLaunch(env, row.launch_id);
      if (latest && deps.onProgress) await deps.onProgress(recordOf(latest, now));
    } catch (error) {
      reportCloudFailure("cloud.launch_never_joined_end_failed", { launchId: row.launch_id, code: error instanceof CloudProviderError ? error.code : "unknown" });
    }
  }
  // A launch that waited on a provider sign-in too long: nothing of the agent
  // ran, so it ends like a computer that never joined (the computer gives up
  // on its own first; this is for one that stopped answering).
  const stalled = (await env.DB.prepare(`
    select * from cloud_launches where state = 'waiting_for_sign_in' and ${signInEndedSql} limit ?
  `).bind(now - SIGN_IN_WAIT_MS, now - CLOUD_SIGN_IN_END_GRACE_MS, UNJOINED_PER_TICK).all<LaunchRow>()).results ?? [];
  for (const row of stalled) {
    const [failed] = await env.DB.batch([
      env.DB.prepare(`
        update cloud_launches set state = 'failed', error = ?, request_json = ${keepSignInAccountSql}, sign_in_json = null, updated_at = ?
        where launch_id = ? and state = 'waiting_for_sign_in' and ${signInEndedSql}
      `).bind(SIGN_IN_NEVER_FINISHED, now, row.launch_id, now - SIGN_IN_WAIT_MS, now - CLOUD_SIGN_IN_END_GRACE_MS),
      failQueuedMessagesStatement(env, row.launch_id, SIGN_IN_NEVER_FINISHED, now, "afterLaunchUpdate"),
    ]);
    if ((failed.meta?.changes ?? 0) !== 1) continue;
    ended += 1;
    logCloud("cloud.launch_sign_in_never_finished", { userId: row.user_id, launchId: row.launch_id, instanceId: row.instance_id });
    try {
      // A computer the person used meanwhile stays (a terminal, another chat): only the chat didn't start.
      if (await launchComputerInUse(env, row, now)) logCloud("cloud.launch_computer_kept", { launchId: row.launch_id, instanceId: row.instance_id, why: "sign_in" });
      else await deleteLaunchComputer(env, provider, row, now, { who: "launch_sign_in", reason: "launch_sign_in_never_finished" });
      const latest = await readLaunch(env, row.launch_id);
      if (latest && deps.onProgress) await deps.onProgress(recordOf(latest, now));
    } catch (error) {
      reportCloudFailure("cloud.launch_sign_in_end_failed", { launchId: row.launch_id, code: error instanceof CloudProviderError ? error.code : "unknown" });
    }
  }
  // A launch failed here whose computer is still on the account (a delete that
  // failed, a Worker that stopped between the claim and the delete, or a
  // computer that reported its own sign-in timeout): delete it, unless the
  // person used it. A computer kept for its use is noted once (`computer_used_at`, or its use in the sign-in
  // wait's free window, `sign_in_used_at`) and never read here again, so it never holds a place another needs.
  const left = (await env.DB.prepare(`
    select l.* from cloud_launches l join cloud_computers c on c.instance_id = l.instance_id and c.user_id = l.user_id
    where l.state = 'failed' and l.error in (?, ?, ?, ?) and l.computer_used_at is null and l.sign_in_used_at is null and c.deleted_at is null and c.mac_delete_after_save_at is null limit ?
  `).bind(JOIN_NEVER_FINISHED, SIGN_IN_NEVER_FINISHED, MAC_BOOT_NEVER_FINISHED, LEGACY_CLOUD_LAUNCH_SIGN_IN_TIMED_OUT, UNJOINED_PER_TICK).all<LaunchRow>()).results ?? [];
  for (const row of left) {
    if (await launchComputerInUse(env, row, now)) {
      logCloud("cloud.launch_computer_kept", { launchId: row.launch_id, instanceId: row.instance_id, why: "left" });
      continue;
    }
    const why = isSignInNeverFinished(row.error)
      ? { who: "launch_sign_in", reason: "launch_sign_in_never_finished" }
      : row.error === MAC_BOOT_NEVER_FINISHED
        ? { who: "launch_join", reason: "launch_mac_boot_failed" }
        : { who: "launch_join", reason: "launch_never_joined" };
    await deleteLaunchComputer(env, provider, row, now, why).catch((error: unknown) => {
      reportCloudFailure("cloud.launch_never_joined_end_failed", { launchId: row.launch_id, code: error instanceof CloudProviderError ? error.code : "unknown" });
    });
  }
  // A failed launch that continued a lane with no computer, before its agent
  // ran: the new computer took the lane (its adoption ended the lane's row
  // here) but never made it, so every later send would go to a computer
  // without the lane or its chat. Its computer goes, and the lane is kept
  // without one again, so the next send starts a new computer as before.
  // Not after a stop on the computer (`skipped`): use after that was not
  // always noted, so only a person's Retry or Cancel deletes that one.
  const continued = (await env.DB.prepare(`
    select l.* from cloud_launches l join cloud_computers c on c.instance_id = l.instance_id and c.user_id = l.user_id
    where l.state = 'failed' and l.continue_chat_id is not null and l.lane_id is not null and l.computer_used_at is null and l.sign_in_used_at is null and c.deleted_at is null
      and not exists (
        select 1 from json_each(case when json_valid(l.stages_json) then l.stages_json else '[]' end)
        where json_extract(value, '$.id') = ? and coalesce(json_extract(value, '$.status'), 'pending') <> 'pending'
      )
    limit ?
  `).bind(AGENT_STAGE, UNJOINED_PER_TICK).all<LaunchRow>()).results ?? [];
  for (const row of continued) {
    try {
      // The person used it: it stays theirs, lane and all. The chat was never restored there (that runs once
      // the lane is ready), and a send to it still finds no computer by its own machine, so it starts a new
      // continue launch that restores it (`sendThroughLaunch` in chatMessages.ts).
      if (await launchComputerInUse(env, row, now)) {
        logCloud("cloud.launch_computer_kept", { launchId: row.launch_id, instanceId: row.instance_id, why: "continue" });
        continue;
      }
      const computer = await ownedComputer(env, row.user_id, row.instance_id!);
      if (!computer) continue;
      const lane = continuedLaneOf(row, computer);
      const gone = await deleteThroughGate(env, provider, computer, { who: "launch_continue", reason: "launch_continue_failed" }, { ask: { at: now, save: "none" }, keepLane: lane && { reason: "freed", facts: lane } });
      if (!gone.ok) continue;
      logCloud("cloud.launch_continue_failed_lane_kept", { userId: row.user_id, launchId: row.launch_id, instanceId: row.instance_id });
    } catch (error) {
      reportCloudFailure("cloud.launch_continue_failed_end_failed", { launchId: row.launch_id, code: error instanceof CloudProviderError ? error.code : "unknown" });
    }
  }
  // A person's start that made nothing: still `making`, no computer, and no
  // reservation or computer of its request left (the tick released it, or the
  // Worker stopped before reserving). Failed, so its card offers Retry instead
  // of "making" for a week.
  const unmade = (await env.DB.prepare(`
    select * from cloud_launches l
    where l.state = 'making' and l.instance_id is null and l.kind in ('chat', 'lane', 'runner', 'bot') and l.updated_at <= ?
      and not exists (select 1 from cloud_computers c where c.user_id = l.user_id and c.request_id = l.launch_id and c.deleted_at is null)
    limit ?
  `).bind(now - MADE_NOTHING_AFTER_MS, UNJOINED_PER_TICK).all<LaunchRow>()).results ?? [];
  for (const row of unmade) {
    // Claimed against the same rule: a start that reserved or linked a computer since this read is left alone.
    const failed = await env.DB.prepare(`
      update cloud_launches set state = 'failed', error = ?, updated_at = ?
      where launch_id = ? and state = 'making' and instance_id is null and updated_at <= ?
        and not exists (select 1 from cloud_computers c where c.user_id = cloud_launches.user_id and c.request_id = cloud_launches.launch_id and c.deleted_at is null)
    `).bind(row.kind === "bot" ? BOT_LAUNCH_MADE_NOTHING : LAUNCH_MADE_NOTHING, now, row.launch_id, now - MADE_NOTHING_AFTER_MS).run();
    if ((failed.meta?.changes ?? 0) !== 1) continue;
    ended += 1;
    logCloud("cloud.launch_made_nothing", { userId: row.user_id, launchId: row.launch_id });
    try {
      const latest = await readLaunch(env, row.launch_id);
      if (latest && deps.onProgress) await deps.onProgress(recordOf(latest, now));
    } catch (error) {
      reportCloudFailure("cloud.launch_made_nothing_follow_failed", { launchId: row.launch_id, code: error instanceof Error ? error.name : "unknown" });
    }
  }
  // A start cancelled before its computer was linked (the cancel found none
  // to delete): an adoption linked that computer since
  // (`lostStartLinkStatement`), and it goes now. Never one that joined: only a
  // computer with no machine key whose launch's join code was never used, and
  // never one the cancel kept for its use (`keptComputerId`) or a keep took
  // (`request_id` cleared; the link above matched it by `request_id`).
  const leftByCancel = (await env.DB.prepare(`
    select l.* from cloud_launches l join cloud_computers c on c.instance_id = l.instance_id and c.user_id = l.user_id
    where (l.state = 'cancelled' or (l.state = 'failed' and l.kind = 'runner')) and l.kind in ('chat', 'lane', 'runner', 'bot') and l.join_used_at is null and coalesce(l.error, '') <> ?
      and c.deleted_at is null and c.machine_key is null and c.mac_delete_after_save_at is null and c.request_id = l.launch_id
    limit ?
  `).bind(CLOUD_LAUNCH_CANCELLED_COMPUTER_KEPT, UNJOINED_PER_TICK).all<LaunchRow>()).results ?? [];
  for (const row of leftByCancel) {
    await deleteLaunchComputer(env, provider, row, now, CANCEL_DELETE, { owe: true }).catch((error: unknown) => {
      reportCloudFailure("cloud.launch_cancel_delete_failed", { launchId: row.launch_id, code: error instanceof CloudProviderError ? error.code : "unknown" });
    });
  }
  await deleteOwedComputers(env, provider, now).catch((error: unknown) => {
    reportCloudFailure("cloud.mac_delete_after_save_failed", { code: error instanceof Error ? error.name : "unknown" });
  });
  return ended;
}

/** The branch a continue launch named for its lane, from its stored request. */
function continuedBranchOf(row: LaunchRow): string | null {
  const request = parseJsonColumn<{ lane?: { existingBranch?: unknown } } | null>(row.request_json, null, { launchId: row.launch_id, column: "request_json" });
  const branch = request?.lane?.existingBranch;
  return typeof branch === "string" && branch.trim() ? branch.trim() : null;
}

/** Most launch records one tick deletes; the rest wait for the next. */
const EXPIRE_PER_TICK = 50;

/** Deletes launch records past `expires_at`, and their files. One indexed read when there are none. */
export async function expireCloudLaunches(env: CloudEnv, now = Date.now()): Promise<number> {
  const rows = (await env.DB.prepare("select launch_id, user_id from cloud_launches where expires_at < ? limit ?")
    .bind(now, EXPIRE_PER_TICK).all<Pick<LaunchRow, "launch_id" | "user_id">>()).results ?? [];
  if (rows.length === 0) return 0;
  const bucket = env.CLOUD_CHATS;
  if (!bucket) return 0;
  for (const row of rows) {
    // Every page: parallel uploads can leave more than the 10 a launch takes, and this is their only cleanup.
    let cursor: string | undefined;
    do {
      const listed = await bucket.list({ prefix: r2PrefixOf(row.user_id, row.launch_id), cursor, limit: 100 });
      if (listed.objects.length) await bucket.delete(listed.objects.map((object) => object.key));
      cursor = listed.truncated ? listed.cursor : undefined;
    } while (cursor);
  }
  await env.DB.batch(rows.flatMap((row) => [
    expiredLaunchMessagesStatement(env, row.launch_id, now),
    env.DB.prepare("delete from cloud_launches where launch_id = ? and expires_at < ?").bind(row.launch_id, now),
  ]));
  return rows.length;
}

/** Every launch of one account, for an account deletion. */
export async function deleteAccountLaunches(env: Pick<CloudEnv, "DB" | "CLOUD_CHATS">, userId: string): Promise<void> {
  const bucket = env.CLOUD_CHATS;
  if (bucket) {
    let cursor: string | undefined;
    do {
      const listed = await bucket.list({ prefix: `launches/${userId}/`, cursor, limit: 500 });
      if (listed.objects.length) await bucket.delete(listed.objects.map((object) => object.key));
      cursor = listed.truncated ? listed.cursor : undefined;
    } while (cursor);
  }
  await env.DB.batch([
    accountLaunchMessagesStatement(env, userId),
    env.DB.prepare("delete from cloud_launches where user_id = ?").bind(userId),
  ]);
}
