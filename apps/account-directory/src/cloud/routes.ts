import { routeRunnerMembership } from "./runnerMembership";
import { laneRunnerReleaseStatements } from "./laneRunnerStatements";
import { BRAND } from "../../../desktop/src/shared/brand";
import { tightUnverifiedCreates, unverifiedLimit } from "./unverifiedBackstop";
import { adsOnHere, countStoredFirstProof, firstMessageRoom, freeSmallWayOut, messageTurnIds, newComputerFullRateMilli, nextProofDayAt, noRoomOf, noteActivityReport, noteOutsideAgentWork, proofDayFull, readWakePrice, syncComputerPrice, wakeRateMilli, type ProofAnswer } from "./adPrice";
import { firstMessageRate, proofIds, proveWakeMessage } from "./adProof";
import { authenticate } from "../callerToken";
import { accountTokenStaleResponse, refuseSignedOutMachine } from "../machineGrants";
import { accountWithUnsettledPhones, liveUsedWithPhones } from "./credits";
import { TIMED_WAKE_CAP_FREE, effectiveTimedWakeStreak, handleCloudWakeRequest, isCloudWakeRequest, type LinuxTimedWakeCheck, type MacTimedWake } from "../cloudWake";
import { readBoundedJson } from "../sinkUtils";
import { captureCloudAction, captureCloudSafety, cloudActionTracker, type CloudActionOrigin, type CloudRefusal, type CloudRefusedAction, type CloudWaitUntil } from "./analytics";
import { captureAdoptedComputerAction, cloudSnapshotModeOf, computerActionOriginOf } from "./adoptedActionAnalytics";
import { CloudBillingError, accountReturnUrl, createCheckoutUrl, createFreeUnlockUrl, createPortalUrl, pickPlanCleanup, setExtraHours, webReturnUrl, type BillingReturnUrlFor } from "./billing";
import { parseSustainedCpuReport, recordSustainedCpu } from "./abuseSignals";
import { buildAccountState } from "./accountState";
import { handleCloudBootstrap } from "./bootstrap";
import { deleteSavedChatsForLaneEverywhere, routeSavedChats } from "./chats";
import { handleUploadPrProof } from "./prProof";
import { readComputerSignal, settleFreePlanComputer } from "./freePlan";
import { freePlanGithubOf, isFreeGithubHeld, isUnverifiedFreeAccount, settleFreePlanGithub, settleIfFreeGithubHeld } from "./freePlanGithub";
import { isFreeAccountNetworkBlocked } from "./freeNetworks";
import { payPromoQuietly } from "./promoCodes";
import { routeReferrals } from "./referrals";
import { routeFirstAgentRun } from "./gravityAdvertiser";
import { routeSurveyRewards } from "./surveyRewards";
import { adsCountryHas, routeSponsored, type GravityEnv } from "./gravity";
import { freeModelsAccountState, routeFreeModels } from "./freeModels";
import { endSignInFreeAt, reportNamesWork } from "./signInWait";
import { clearTimerWakeMark, noteTimerWake, noteUsed, usedStatement } from "./timerIdle";
import { freeRuleCharges, noteComputerNetwork, rateMilliFor, smallUsesNoHours, smallUsesNoHoursToday } from "./sponsoredSmall";
import { pricingV3Mode, pricingV3Reaches } from "./sponsoredSwitch";
import { readConsent, requestNetwork, sponsoredRequester } from "./sponsoredConsent";
import { matchTrustedWebClientOrigin, trustedHttpsOrigin } from "../trustedOrigin";
import { cancelServerLaunch, freeModelGateOf, handleLaunchJoin, isLaunchJoinRequest, launchAutoSizeCheck, rememberLaunchSetupDisk, routeLaunches, startServerLaunch, SWITCH_FREE_MODEL, type LaunchRouteDeps } from "./launches";
import { noteCommandUse, noteLaunchComputerUse } from "./launchComputerUse";
import { createAnswerOf, createInProgress, type CreateComputerExtras, type CreateComputerOutcome, type ReplayOutcome } from "./createOutcome";
import { botMoveRefusal, handleMoveStart, routeMoves, type MoveRouteDeps } from "./moves";
import { handleFreeStart, routeFrees } from "./frees";
import { COMPUTER_IN_MOVE_MESSAGE, COMPUTER_RESIZING_MESSAGE, computerJobBusy, computersInJobs, deleteClaimCutoff, jobStartRefusal, notDeletingSql, notInJobSql, notMovingSql, notUpdatingSql, serverJobHolds } from "./jobs";
import { moveFitRefusal } from "./moveFit";
import { signInComputer } from "./computerSignIn";
import { handleCopyStart, routeCopies, type CopyRouteDeps } from "./copies";
import { enqueueRepoSnapshotForComputer, markSnapshotMissing, refreshSnapshotFromVerify, routeRepoSnapshots } from "./repoSnapshots";
import { relayCallerOf, serverGitCheck, type RelayEnv } from "./accountVault";
import { eligibleCloudKey, routeAccountSignIns } from "./accountSignIns";
import { apiConnectionPath, routeApiConnections } from "./apiConnections";
import { apiBase, connectionPreferencesPath, isLoopback, matchesConsoleSource, OPEN_CODE_CONSOLE_BASE_URL, openCodeConsoleModelSource, type ApiConnectionResult } from "../../../desktop/src/shared/apiConnections";
import { isConnectionEnabled, preferredConnection } from "../../../desktop/src/shared/connectionPreferences";
import { nativeKeyProvider } from "../../../desktop/src/shared/types/apiCredentials";
import { directConnectionReason } from "../../../desktop/src/shared/connectionCompatibility";
import { sameNativeKey } from "../../../desktop/src/shared/nativeKeyLink";
import { DAEX_CLOUD_WHERE_KEY, whereAllowsMachine } from "../whereScope";
import { routeAccountSecrets } from "./accountSecrets";
import { routeBotCopy, routeBotShelf, routeCtoCopy } from "./ctoCopy";
import { BOT_HAS_COMPUTER_MESSAGE, LIVE_BOT_COMPUTER_SQL, botFactsApplied, botFactsOf, botFactsStatement, botLinkLaunched, liveBotComputer, liveBotComputerBinds, type CloudBotFacts } from "./botComputers";
import {
  LAUNCH_RUNNER_CHAT_ACTOR_SQL,
  LAUNCH_RUNNER_CHAT_SQL,
  LIVE_LANE_RUNNER_OF_LAUNCH_SQL,
  LIVE_RUNNER_OF_LAUNCH_SQL,
  RUNNER_HAS_COMPUTER_MESSAGE,
  chatsOnLiveComputers,
  handleRunnerChatMove,
  liveLaneRunnerOfLaunchBinds,
  liveRunnerOfLaunchBinds,
  releaseBorrowedComputersForDeletedComputer,
  releaseBorrowedComputersForLane,
  runnerFactsOfComputer,
  runnerMetadataOf,
  type CloudRunnerFacts,
} from "./runnerComputers";
import { handleDeletedAccountsList, isDeletedAccountsListRequest } from "../accountErasure";
import { ACCOUNT_DELETED_MESSAGE, deletionRecorded } from "./deletedAccount";
import { claimEventWakeSlot, handleInternalEventWake, isInternalEventWakeRequest, routeEventWakeSubscription, settleWake, webhookListenerWantsHook, type EventWakeOutcome, type RestingComputerWake } from "./eventWakes";
import { routePrWakeSubscription } from "./prWakes";
import { routeJiraIssue, routeJiraSearch, routeLinearQuery } from "./integrations";
import { routeCloudAlwaysAllow } from "./alwaysAllow";
import { carryLaunchMessagesForComputer, routeChatMessages, routeComputerMessages, type ChatWake } from "./chatMessages";
import { routeSessionEdits } from "./sessionEdits";
import { movePendingEditsStatements } from "./sessionEditRows";
import { routeSessionCopies } from "./sessionCopies";
import { routeGitSummaries } from "./gitSummaries";
import { routeMentionSnapshots } from "./mentionSnapshots";
import { routeForkCapsules } from "./forkCapsules";
import { handleProjectOverview } from "./projectOverview";
import { handleCloudModels } from "./models";
import { handleAutomationDelivery, isAutomationDeliveryRequest, noteAutomationLaunchProgress, routeAutomations } from "./automations";
import { routeProjectComputersDelete } from "./projectComputers";
import { routeSignIns } from "./signIns";
import {
  endLaneStatement,
  laneFactsOf,
  laneFactsOfRow,
  laneFactsStatement,
  mergeLaneFacts,
  routeLanesWithoutComputer,
  type CloudLaneFacts,
} from "./lanesWithoutComputer";
import { computerSpendFacts, listShownComputersWithSpend, parseDiskUsageReport, recordDiskUsage, withUseFacts } from "./diskUsage";
import { scoutsHomedOn } from "./scoutFacts";
import { handleScoutTextsWebhook, isScoutTextsRequest, isScoutTextsWebhookRequest, routeScoutTexts } from "./scoutTexts";
import { handleAgent37Webhook, isAgent37WebhookRequest, parseActivityReport, readComputerStatus, recordActivity } from "./computerStatus";
import { ignoredFilesStatement, keepIdleComputer, parseIgnoredFiles, recordIdleUse } from "./idleCleanup";
import { IDLE_REWOKEN_ACTION, idleSleepBusy, noteIdleRefused, queuedDuringSleep } from "./idleSleep";
import {
  CLOUD_KEPT_LANE_MACHINE_KEY_METADATA,
  CLOUD_BLOCKED_READ_ROUTES,
  CLOUD_COMPUTER_FEATURES,
  CLOUD_COMPUTER_COMMANDS,
  CLOUD_EDGE_PATHS,
  CLOUD_PATHS,
  CLOUD_COMPUTER_LIMIT_CODE,
  CLOUD_BOT_HAS_COMPUTER_CODE,
  CLOUD_BOT_METADATA,
  CLOUD_RUNNER_HAS_COMPUTER_CODE,
  CLOUD_RUNNER_METADATA,
  CLOUD_OUTSIDE_AGENT_FREE_CODE,
  CLOUD_OUTSIDE_AGENT_FREE_MESSAGE,
  CLOUD_COMPUTER_SIGNED_OUT_REFUSAL,
  CLOUD_PLAN_PAST_DUE_SENTENCE,
  CLOUD_COMPUTER_UNAVAILABLE_SENTENCE,
  CLOUD_MAC_START_FAILED_SENTENCES,
  CLOUD_MAC_UNSUPPORTED_SENTENCES,
  type CloudComputerAction,
  type CloudComputerSignInAnswer,
  cloudAutoSizeRefusalSentence,
  computerLimitSentence,
  overPlanLimitsMoveSentence,
  overPlanLimitsSentence,
  type CloudAccess,
  type CloudComputerLimitDetail,
  type CloudComputerLimitLane,
  type CloudDiskRefusalReason,
  type CloudFreePlanGithub,
  type CloudOutOfHoursDetail,
  type CloudInstance,
  type CloudPlanId,
  CLOUD_INSTANCE_ID,
  CLOUD_NO_FREE_PLAN_WAY_OUT,
  CLOUD_COMPUTER_KEPT_CODE,
  CLOUD_LAUNCH_CANCELLED_COMPUTER_KEPT,
  CLOUD_LAUNCH_ANTIGRAVITY_REMOTE_QUERY,
  CLOUD_LAUNCH_CODEX_TERMINAL_QUERY,
  CLOUD_LAUNCH_FAILED_COMPUTER_KEPT,
  CLOUD_LAUNCH_CLEANUP_DELETE_REASON,
  CLOUD_REPO_SNAPSHOT_METADATA,
  CLOUD_SNAPSHOT_ENV,
  CLOUD_SAVE_ADE_TOO_OLD_SENTENCE,
  CLOUD_SAVE_FILES_LEFT_SENTENCE,
  CLOUD_WORK_NOT_SAVED_CODE,
} from "./contract";
import { overPlanInForce, readPlanCleanupChoiceIds, readPlanCleanupPick } from "./planCleanup";
import { commandWith, readResult } from "./computerCommands";
import { WORK_CHANGED_CODE, deleteThroughGate, tookItsPlace } from "./deleteGate";
import { BACKUP_INCOMPLETE_CODE, BACKUP_NOT_CURRENT_CODE, unfreezeComputer, type DeleteRefusal } from "./deleteSave";
import { keepForgottenLaneStatements, markRestedWithBackups, removeCopiesOfMovedLane, routeLaneBackups } from "./laneBackups";
import { routeDeletedLanes } from "./deletedLanes";
import { routeLaneArchive, routeLaneArchiveAsks, routeRunnerChatsArchived, routeRunnerLane } from "./laneArchive";
import { afterComputerDeleted, afterDeleteOptionsFor, deleteSavedDataWithComputer, dropAfterSteps } from "./computerDeleteAfter";
import { prepareStopBackupReportId } from "./cron";
import { freeCapRefuses } from "./costReport";
import { ACCOUNT_BLOCKED_MESSAGE, accountBlocked, isCloudBlocked, isCloudBlockedForRequest, newWorkRefusal } from "./blocks";
import { handleExpoGoFile, isExpoGoFileRequest } from "./phoneExpoGo";
import { enforcePhoneAllowance, handleNomacWebhook, handlePhoneViewer, isNomacWebhookRequest, isPhoneViewerRequest, routePhone } from "./phones";
import { enforceBlockAfterCreate, handleCloudOwnerRequest, isCloudOwnerRequest } from "./safety";
import { INSTANCE_LIST_TTL_S, keepInstanceList } from "./instanceListCache";
import { boundedDisplayText } from "../../../worker-common/src/displayText";
import { ROW_ID, UNREADABLE_REQUEST_MESSAGE, badRequest, fail, json, jsonWithEtag, knowsPricingV3, readJson, tooManyRequests } from "./http";
import {
  AWAKE_COMPUTER_CAP,
  CLOUD_PLANS,
  DISK_ON_CREATE_GB,
  DISK_STEP_GB,
  LEGACY_SIZE_MESSAGE,
  SMALL_NO_CARDS_RATE_MILLI,
  MOST_OFFERED_DISK_GB,
  SMALL_SHAPE,
  WAKE_PORT,
  askedSize,
  cloudSizeFor,
  isLegacySize,
  isMeteredStatus,
  isPaidPlanId,
  isRestingStatus,
  keepsItsDisk,
  nextPlanOffer,
  setupStartDiskGb,
  snapshotStartDiskGb,
  tierOf,
  type CloudSize,
  type V3Rate,
} from "./plans";
import { reportProviderFailure } from "../operationalFailures";
import { CloudProviderError, TRY_AGAIN_CODE, cloudErrorMessage, isNoRoomError, type CloudProvider } from "./provider";
import { createComputerProvider } from "./computerProvider";
import { templateDriveFor } from "./macDrives";
import { hiddenMacInstance, isMacRow, macExecRefusal, macsStoppedByPerson, touchMac, viewMac } from "./macProvider";
import { macIdleStopMinutes, macReaches } from "./macSwitch";
import { routeUpstream } from "./upstream";
import {
  handleVerifyEvent,
  isVerifyEventRequest,
  publishVerifyRunForCaller,
  reportVerifySnapshotForCaller,
  routeVerify,
  updateVerifyRunForCaller,
} from "./verify";
import { handleVerifyRunnerRequest, isVerifyRunnerRequest } from "./verifyCloudRunner";
import {
  accountComputerCount,
  accountComputerCountSql,
  accountDiskLimitOf,
  boughtPlanIdOf,
  cloudOffers,
  computerLimitOf,
  computerLimitPlanOf,
  diskDayStatement,
  hasNoFreePlan,
  isCompAccount,
  limitsPlanIdOf,
  planDiskGb,
  planDiskSql,
  planIdOf,
  logCloud,
  nameMachineAfterComputerStatement,
  reportCloudFailure,
  stripeRules,
  PENDING_TIMEOUT_MS,
  AWAKE_CAP_COUNT_SQL,
  CLOUD_ENV_METADATA,
  adoptionStatements,
  cloudEnvironmentOf,
  goneFromProviderStatements,
  isOutOfHours,
  isOutOfHoursFor,
  isOwnEnvironment,
  isPendingId,
  liveUsedMilli,
  PAID_RULES_SQL,
  isProduction,
  loadAccount,
  newPendingId,
  ownedComputer,
  powerLogStatement,
  readSetting,
  restartStretchStatements,
  sanitizeWakeDetail,
  settleStatements,
  statusChangeStatements,
  statusGuard,
  takeFromDeletes,
  takeRequest,
  isSignedOut,
  withBotLinks,
  RESIZE_UNANSWERED_ACTION,
  type AccountRow,
  type CloudEnv,
  type CloudRequestBucket,
  type ComputerRow,
} from "./store";
import { readCloudSettings, type CloudSettings } from "./settings";
import {
  CloudUpdateInProgressError,
  MAC_TEMPLATE_VERSION,
  applyUpdateBootStatements,
  automaticTemplate,
  automaticUpdateTarget,
  accountOnBeta,
  channelOfComputer,
  channelTemplate,
  followAccountTrack,
  isRollbackInFlight,
  isUpdateOrRollbackInFlight,
  isWakeBootUpdateInFlight,
  needsFailedUpdateRollbackOnWake,
  readUpdateChannel,
  readUpdateTargets,
  recordBootReport,
  rollbackFailedRestingUpdate,
  startCloudUpdate,
  triesNewerImage,
  updateCheckOf,
  withUpdateFacts,
} from "./updates";

/**
 * The ADE Cloud routes (README, "ADE Cloud account"; shapes in `contract.ts`).
 * Each mirrors one `CloudProvider` method: the owner check, the limits and the
 * pinned template are enforced here so a client can't talk around them.
 */

const PREFIX = "/cloud";
const MAX_METADATA_ENTRIES = 32;
const MAX_ENV_ENTRIES = 64;
/**
 * What a client may put in a new computer's env: only the ADE release it
 * installs on boot (`ADE_MIN_VERSION`, infra/ade-cloud/template/ade-entrypoint.sh),
 * as a version. Everything else is dropped: older desktops sent the person's
 * saved ADE Cloud keys and Claude token here (`OPENAI_API_KEY`,
 * `CLAUDE_CODE_OAUTH_TOKEN`, …), and the host keeps a computer's env in plain
 * text for its whole life. A new computer's brain takes every sign-in from the
 * account vault instead (Cloud 4 step 2b).
 */
const CLIENT_ENV = { ADE_MIN_VERSION: /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.]+)?$/ } as const satisfies Record<string, RegExp>;
const MAX_STRING = 4096;
const MAX_COMMAND = 100_000;
const MAX_EXEC_TIMEOUT_MS = 15 * 60_000;

const NOT_FOUND_MESSAGE = "DAEX Cloud has no such computer.";
const notFound = () => fail("not_found", NOT_FOUND_MESSAGE, 404);
/**
 * At 0 hours only the sizes that use hours are refused, so the sentence says
 * Small keeps working; an account with no free plan (`hasNoFreePlan`), or
 * whose Small uses hours (`smallUsesNoHours`), hears the plain sentence. A
 * GitHub rule holding the free credits is the reason itself: its sentence,
 * with the hold for the client (`CloudOutOfHoursDetail`).
 */
/** Free under Pricing v3: how its Small still works with no credits (`freeSmallWayOut`). */
const SMALL_WAY_OUT = {
  ads_on: " Small computers keep working in chats with ads: send a message to start one.",
  ads_off: " With ads on, Small computers keep working.",
} as const;
/** Which refusal for want of room: a sleeping computer's wake, or a new computer's create. */
type NoAdRoomKind = "wake" | "create";
/** "in about 3 hours": when the room comes back at the latest (`noRoomOf`), or "later" when nothing says. */
const roomWaitWords = (at: number | null, now: number): string => {
  if (at == null) return "later";
  const minutes = Math.max(1, Math.ceil((at - now) / 60_000));
  if (minutes < 60) return `in about ${minutes} minute${minutes === 1 ? "" : "s"}`;
  const hours = Math.round(minutes / 60);
  return `in about ${hours} hour${hours === 1 ? "" : "s"}`;
};
/**
 * Free under Pricing v3 with no credits: a Small whose message was refused
 * the price with ads only for want of room (`adPrice.ts` `noRoomOf`), in
 * words true for its case. Its own computer's room (`computer`): a look at
 * the newest reply in one of its chats is a card request there, which backs
 * it. The account's (`account`): a card request backs only its own computer,
 * so a wake still comes back with a look in its own chats, and a new
 * computer only with time.
 */
const noAdRoomSentence = (which: NoAdRoomKind, room: { pool: "computer" | "account"; at: number | null }, now: number): string => {
  const wait = roomWaitWords(room.at, now);
  const why = room.pool === "computer"
    ? "This Small computer already started several times today with no ad seen in its chats"
    : "Your account already started several cloud computers today with no ad seen in their chats";
  return which === "wake"
    ? `You're out of DAEX Cloud credits for this period. ${why}, so this message can't start ${room.pool === "computer" ? "it" : "this Small computer"} at the price with ads. Open one of its chats and look at the newest reply, then send again, or try again ${wait}.`
    : `You're out of DAEX Cloud credits for this period. ${why}, so this message can't start a new Small computer at the price with ads. Try again ${wait}.`;
};
/**
 * Free under Pricing v3 with no credits: a Small whose message the account's
 * proofs for the day refused (`adPrice.ts` `PROOFS_A_DAY`). No message or look
 * helps until the UTC day starts over, so it says when that is.
 */
const adDayFullSentence = (which: NoAdRoomKind, now: number): string =>
  `You're out of DAEX Cloud credits for this period, and your account reached today's limit for messages at the price with ads, so this message can't start ${which === "wake" ? "this" : "a new"} Small computer. It works again tomorrow: the day starts over at midnight UTC, ${roomWaitWords(nextProofDayAt(now), now)}.`;
/** A Small's shape: standard, never a Mac or a full computer (the legacy `vm-2x4` has its CPU and memory). The size whose price with ads Free runs at with no credits. */
const isSmallShape = (shape: { type: string; cpu: number; memoryGb: number }): boolean => shape.type === "default" && shape.cpu === SMALL_SHAPE.cpu && shape.memoryGb === SMALL_SHAPE.memoryGb;
const outOfHoursSentence = (smallFree: boolean, wayOut: keyof typeof SMALL_WAY_OUT | null): string => (smallFree
  ? "You're out of DAEX Cloud credits for this period. Small computers don't use credits, so they keep working."
  : `You're out of DAEX Cloud credits for this period.${wayOut ? SMALL_WAY_OUT[wayOut] : ""}`);
/**
 * Free under Pricing v3 at 0 credits, a lane an agent or an automation starts (`ade_made_by_agent`): it has
 * no message of the person's behind it, so it starts at the full price (a routed card may move it to the price
 * with ads only once it runs). The way out of `SMALL_WAY_OUT` (a message) is not this lane's: the person's own
 * start of it is, with ads on (`ads_on`; with ads off, `ads_off`, turning them on comes first). `null`: no ads
 * where the person is, the paid ways only.
 */
const agentLaneOutOfHours = (wayOut: keyof typeof SMALL_WAY_OUT | null): string => `You're out of DAEX Cloud credits for this period. ${
  wayOut === "ads_on" ? "A lane an agent or an automation starts has no message of yours behind it, so it starts at the full price, which needs credits. Start the lane yourself, or pick a plan in Settings › DAEX Cloud › Plans."
  : wayOut === "ads_off" ? "A lane an agent or an automation starts has no message of yours behind it, so it starts at the full price, which needs credits. Turn ads on and start the lane yourself, or pick a plan in Settings › DAEX Cloud › Plans."
  : "A lane an agent or an automation starts runs at the full price, which needs credits. Pick a plan in Settings › DAEX Cloud › Plans."}`;
/**
 * Free's Small refusals with no credits as a refusal says them, each with its agent lane's own words: each way
 * out of `SMALL_WAY_OUT`, and (`freeUnderV3`: Free, Pricing v3 reaching the account) none, where ads don't reach
 * the account or aren't offered where it is. Another plan, or an account Pricing v3 doesn't reach, keeps its
 * own words for that one.
 */
const agentLaneSentenceFor = (said: string, freeUnderV3: boolean): string | null => {
  for (const wayOut of Object.keys(SMALL_WAY_OUT) as (keyof typeof SMALL_WAY_OUT)[]) {
    if (said === outOfHoursSentence(false, wayOut)) return agentLaneOutOfHours(wayOut);
  }
  return freeUnderV3 && said === outOfHoursSentence(false, null) ? agentLaneOutOfHours(null) : null;
};
/** Free with no free plan on this computer (`free_refused_at`, one free plan per computer): every size stops, so the refusal says why. */
const refusedFreePlan = (account?: Pick<AccountRow, "plan" | "comp_plan" | "free_refused_at">): boolean => account?.plan === "free" && !isCompAccount(account) && account.free_refused_at != null;
const outOfHours = (account?: Pick<AccountRow, "plan" | "comp_plan" | "free_refused_at" | "free_github_hold">, smallFree = true, freeGithub: CloudFreePlanGithub | null = null, wayOut: keyof typeof SMALL_WAY_OUT | null = null) => fail(
  "out_of_hours",
  freeGithub?.sentence ?? (refusedFreePlan(account)
    ? `You're out of DAEX Cloud credits for this period.${CLOUD_NO_FREE_PLAN_WAY_OUT}`
    : outOfHoursSentence(Boolean(account && smallFree && !hasNoFreePlan(account)), wayOut)),
  402,
  freeGithub?.sentence ? { freeGithub } satisfies CloudOutOfHoursDetail : undefined,
);
const badDiskStep = () => badRequest(`Disk grows in steps of ${DISK_STEP_GB} GB.`);
const noProviderKey = () => fail("unavailable", cloudErrorMessage("no_provider_key", 503), 503);
/** Another change took the computer's disk while this one ran. */
const diskChanged = () => fail("disk_limit", "This computer's disk changed while this ran. Try again.", 409);

const CANT_MAKE_COMPUTER_MESSAGE = "DAEX Cloud can't make a computer right now. Try again soon.";
/** A free account at the owner's free-use cap: nothing new, no disk growth. Never names why. */
const cantMakeComputer = () => fail("unavailable", CANT_MAKE_COMPUTER_MESSAGE, 503);
const cantGrowDisk = () => fail("disk_limit", "DAEX Cloud can't grow this disk right now. Try again later.", 403, { reason: "unavailable" satisfies CloudDiskRefusalReason });

type Refused = { response: Response; refusal: CloudRefusal };

/** What every handler gets from the request: one clock, and a way to finish work after the response. */
type CloudRequestContext = { now: number; waitUntil: CloudWaitUntil };

function diskRefusal(code: string, message: string, reason: CloudDiskRefusalReason, refusal: CloudRefusal): Refused {
  return { response: fail(code, message, 403, { reason }), refusal };
}

/*
 * ---- The computer limit (Pricing v2) ----
 *
 * Each plan has a number of cloud computers, asleep or not
 * (`CLOUD_PLANS[].computerLimit`, `computerLimitOf`). A create, a copy and a
 * new lane's launch past it are refused with 403 `computer_limit`; the
 * error carries `CloudComputerLimitDetail` beside `code` and `message`, flat
 * on `error`, for the limit card. The count is part of the reservation's one
 * conditional insert (`reserveComputer`), so two creates at once can't both
 * take the last slot. A move replaces its computer, so its count leaves its
 * own source out: a move from an account at or under its limit passes. Other
 * moves still running count as two (their sources may outlive them), so two
 * moves at once from an account at its limit can't both pass, and an account
 * already over its limit is refused a move like a create.
 */

/** The account's made computers, least recently used first, for the limit card. Empty when they can't be read. */
async function computerLimitLanes(env: CloudEnv, userId: string): Promise<CloudComputerLimitLane[]> {
  try {
    const rows = await env.DB.prepare(`
      select instance_id, coalesce(lane_name, name, instance_id) as label, status, last_awake_at, (lane_id is not null and lane_name is not null) as has_lane from cloud_computers
      where user_id = ? and deleted_at is null and instance_id not like 'pending:%' and mac_delete_after_save_at is null
      order by coalesce(last_awake_at, created_at), instance_id limit 30
    `).bind(userId).all<{ instance_id: string; label: string; status: string; last_awake_at: number | null; has_lane: number }>();
    return (rows.results ?? []).map((row) => ({ instanceId: row.instance_id, laneName: row.label, awake: isMeteredStatus(row.status), lastAwakeAt: row.last_awake_at, hasLane: row.has_lane === 1 }));
  } catch (error) {
    logCloud("cloud.computer_limit_lanes_failed", { userId, error: error instanceof Error ? error.message : "unknown" });
    return [];
  }
}

/** The refusal at the computer limit, with what the card shows. */
async function computerLimitRefusal(env: CloudEnv, account: AccountRow, now: number): Promise<Refused> {
  const planId = computerLimitPlanOf(account);
  const detail: CloudComputerLimitDetail = {
    planId,
    limit: computerLimitOf(account),
    total: await accountComputerCount(env, account.user_id, now, null, !await macReaches(env, account.user_id)),
    lanes: await computerLimitLanes(env, account.user_id),
    nextPlan: nextPlanOffer(planId, cloudOffers(env)),
  };
  logCloud("cloud.computer_limit_reached", { userId: account.user_id, plan: planId, limit: detail.limit, total: detail.total });
  return { response: fail(CLOUD_COMPUTER_LIMIT_CODE, computerLimitSentence(detail), 403, detail), refusal: "computer_limit" };
}

/**
 * A copy's, a server copy's or a server move's early answer at the limit (the
 * reservation checks again in the same write as the insert). `moveFrom` is a
 * move's source, left out of its count.
 */
async function computerLimitCheck(env: CloudEnv, account: AccountRow, now: number, moveFrom: string | null = null): Promise<Refused | null> {
  return await accountComputerCount(env, account.user_id, now, moveFrom, !await macReaches(env, account.user_id)) >= computerLimitOf(account) ? computerLimitRefusal(env, account, now) : null;
}

/*
 * ---- Outside agents (Pricing v2) ----
 *
 * An outside agent (an app connected through ADE MCP) may start ADE Cloud
 * work only on a paid plan (`CloudPlanFacts.outsideAgents`). It marks itself
 * `ade_made_by_agent: "mcp"` on a create or copy, `madeBy.agent: "mcp"` on a
 * launch (which reaches `createComputer` with that metadata), and `origin:
 * "mcp"` on a start, a resize, a server copy and a sent message. Reads stay allowed.
 */
const isOutsideAgentMetadata = (metadata: Record<string, string>): boolean => metadata.ade_made_by_agent === "mcp";

/** 403 `outside_agent_free_plan` with the sentence the agent passes on, on free-plan rules (`past_due` included); else null. */
function outsideAgentRefusal(account: AccountRow, outsideAgent: boolean): Refused | null {
  if (!outsideAgent || CLOUD_PLANS[limitsPlanIdOf(account)].outsideAgents) return null;
  return { response: fail(CLOUD_OUTSIDE_AGENT_FREE_CODE, CLOUD_OUTSIDE_AGENT_FREE_MESSAGE, 403), refusal: "outside_agent_free" };
}

/*
 * ---- The awake cap ----
 *
 * No plan limits how many computers an account has. One safety cap holds how
 * many are awake (or being made) at once, `AWAKE_COMPUTER_CAP`: no real
 * person should reach it, and it is never shown as a plan limit. A wake at
 * the cap waits a few seconds for one to fall asleep, so a send while lanes
 * wake and sleep doesn't fail at random; a create is refused at once. Each
 * time the cap is hit it is logged and reported, so the owner sees it.
 */
const AWAKE_CAP_WAIT_MS = 12_000;
const AWAKE_CAP_POLL_MS = 3_000;
const TOO_MANY_AWAKE_MESSAGE = "Too many of your computers are awake at once. Put one you aren't using to sleep, then try again.";
const tooManyAwake = (): Refused => ({ response: fail("too_many_awake", TOO_MANY_AWAKE_MESSAGE, 429), refusal: "awake_cap" });

/** How many of the account's computers count toward the cap now, `except` left out (the one about to wake). */
async function awakeCount(env: CloudEnv, userId: string, now: number, except = ""): Promise<number> {
  const row = await env.DB.prepare(`select count(*) as n from cloud_computers where user_id = ? and deleted_at is null and instance_id <> ? and ${AWAKE_CAP_COUNT_SQL}`)
    .bind(userId, except, now - PENDING_TIMEOUT_MS).first<{ n: number }>();
  return row?.n ?? 0;
}

function reportAwakeCap(userId: string, action: "wake" | "create", awake: number): void {
  reportCloudFailure("cloud.awake_cap_reached", { userId, action, awake, cap: AWAKE_COMPUTER_CAP });
}

/**
 * Null when `computer` may wake: it is awake already, or the account has room
 * under the cap, now or within `waitMs` (re-read every few seconds, as
 * computers fall asleep). Else the refusal.
 */
async function awakeRoom(env: CloudEnv, computer: ComputerRow, now: number, waitMs = 0): Promise<Refused | null> {
  if (isMeteredStatus(computer.status)) return null;
  const started = Date.now();
  for (;;) {
    const awake = await awakeCount(env, computer.user_id, now, computer.instance_id);
    if (awake < AWAKE_COMPUTER_CAP) {
      if (Date.now() > started) logCloud("cloud.awake_cap_waited", { userId: computer.user_id, waitedMs: Date.now() - started });
      return null;
    }
    if (Date.now() - started + AWAKE_CAP_POLL_MS > waitMs) {
      reportAwakeCap(computer.user_id, "wake", awake);
      return tooManyAwake();
    }
    await new Promise((resolve) => setTimeout(resolve, AWAKE_CAP_POLL_MS));
  }
}

const COMPUTER_DELETING_MESSAGE = "DAEX Cloud is deleting this computer because it went unused. DAEX saved its work and kept the lane. Your next message to the lane starts a new computer.";
/** A person's delete (`claimComputerDelete`), or a lane's move from its saved copy: no idle cleanup holds the computer. */
const COMPUTER_GOING_MESSAGE = "DAEX Cloud is deleting this computer. If its lane moved to another machine, open the lane there.";

const computerDeleting = (computer: ComputerRow): Response =>
  fail("computer_deleting", computer.idle_claimed_at == null ? COMPUTER_GOING_MESSAGE : COMPUTER_DELETING_MESSAGE, 409);

const useNotRecorded = (): Response => fail("unavailable", "DAEX Cloud couldn't record that you're using this computer, so it didn't run that. Try again in a moment.", 503);

/**
 * Marks real use for the idle cleanup before the person's request runs
 * (`recordIdleUse`). A response when the request must not run: the cleanup
 * already claimed the delete, or the use couldn't be recorded while its save
 * holds the computer (the save would delete it without seeing this use).
 * `report`: the request only says a person used it, so any failed write refuses it.
 */
async function idleMarkRefusal(env: CloudEnv, computer: ComputerRow, now: number, person = true, report = false): Promise<Response | null> {
  const use = await recordIdleUse(env, computer, now, person);
  if (use === "deleting") return computerDeleting(computer);
  if (use === "unrecorded" || (report && use === "unmarked")) return useNotRecorded();
  return null;
}

/** `idleMarkRefusal`, for a request that wakes a resting computer: taken from any delete in the same write that checks for one. */
async function idleUseRefusal(env: CloudEnv, computer: ComputerRow, now: number, person = true, report = false): Promise<Response | null> {
  const refused = await idleMarkRefusal(env, computer, now, person, report);
  if (refused) return refused;
  if (!isMeteredStatus(computer.status) && !await takeFromDeletes(env, computer.instance_id, now)) return computerDeleting(computer);
  return null;
}

/** A disk grown past what this size's disk can grow to. */
function growRefusal(size: CloudSize, diskGb: number): Refused | null {
  if (diskGb <= size.diskMaxGb) return null;
  return diskRefusal("disk_limit", `A ${size.label} computer's disk grows to ${size.diskMaxGb} GB.${size.diskMaxGb < MOST_OFFERED_DISK_GB ? " A bigger size holds more." : ""}`, "tier_limit", "tier_limit");
}

/**
 * A size that can't hold the disk `source` has now (a disk never shrinks).
 * Null too for a disk from before a cap came down that the size keeps
 * (`keepsItsDisk`).
 */
function holdRefusal(source: Pick<ComputerRow, "type" | "cpu" | "memory_gb">, size: CloudSize, diskGb: number): Refused | null {
  if (diskGb <= size.diskMaxGb || keepsItsDisk(source, size)) return null;
  return diskRefusal("disk_limit", `This computer's disk is ${diskGb} GB, more than a ${size.label} computer holds (${size.diskMaxGb} GB). Pick a bigger size.`, "tier_limit", "tier_limit");
}

/**
 * Past the disk the Free plan has for all of an account's computers together
 * (`accountDiskLimitOf`). `diskGb` is what a new computer would hold, or what
 * `computerId` would after its grow. A move is not asked: it replaces its
 * computer's disk. Nor is a Mac: its drive is outside the plan's disk. The
 * paid plans have their own sentence, which the iPhone leaves out (App Store
 * 3.1.1, `cloudPhoneWords`).
 */
async function planDiskRefusal(env: CloudEnv, account: AccountRow, diskGb: number, computerId = ""): Promise<Refused | null> {
  const limitGb = accountDiskLimitOf(account);
  if (limitGb == null) return null;
  const totalGb = await planDiskGb(env, account.user_id, computerId) + diskGb;
  if (totalGb <= limitGb) return null;
  logCloud("cloud.plan_disk_reached", { userId: account.user_id, limitGb, totalGb });
  return diskRefusal("disk_limit", `The Free plan has ${limitGb} GB of disk for all your cloud computers together, and this would take ${totalGb} GB. Free up or delete a cloud computer you don't use. Paid plans have no such limit.`, "plan_disk", "plan_disk");
}

/** `planDiskRefusal`'s rule inside the write that takes the disk, so two requests at once can't both take the last of it. */
function planDiskGuard(account: AccountRow, diskGb: number, computerId = ""): { sql: string; binds: unknown[] } {
  const limitGb = accountDiskLimitOf(account);
  return limitGb == null ? { sql: "", binds: [] }
    : { sql: `and ${planDiskSql} + ? <= ?`, binds: [account.user_id, computerId, diskGb, limitGb] };
}

/** A shape kept only for the computers that run at it (`isLegacySize`): this one doesn't, so it can't change to it. */
function legacyRefusal(source: Pick<ComputerRow, "type" | "cpu" | "memory_gb"> | null, size: CloudSize): Response | null {
  if (!isLegacySize(size)) return null;
  if (source && size.type === source.type && size.cpu === source.cpu && size.memoryGb === source.memory_gb) return null;
  return badRequest(LEGACY_SIZE_MESSAGE);
}

/**
 * Over the plan in force (a cheaper plan started with more computers than it
 * allows, and nobody picked what goes): a new computer is refused until the
 * person cleans up or picks in ADE. Nothing is ever freed for it.
 */
function overPlanLimits(env: CloudEnv, account: AccountRow, computers: ComputerRow[], action: "create" | "move" = "create"): Refused | null {
  const over = overPlanInForce(env, account, computers);
  const sentence = action === "move" ? overPlanLimitsMoveSentence : overPlanLimitsSentence;
  return over ? { response: fail("over_plan_limits", sentence(over), 403), refusal: "over_plan_limits" } : null;
}

/** The plan (and whether it is gifted) to label an event with, for a route that didn't load the account. */
async function planFactsFor(env: CloudEnv, userId: string): Promise<{ plan: CloudPlanId; comp: boolean }> {
  const row = await env.DB.prepare("select plan, paid_plan, stripe_status, comp_plan from cloud_accounts where user_id = ?")
    .bind(userId).first<Pick<AccountRow, "plan" | "paid_plan" | "stripe_status" | "comp_plan">>();
  return row ? { plan: planIdOf(row), comp: isCompAccount(row) } : { plan: "free", comp: false };
}

export function isCloudRequest(url: URL): boolean {
  return url.pathname === PREFIX || url.pathname.startsWith(`${PREFIX}/`);
}

function stringMap(value: unknown, maxEntries: number): Record<string, string> | null {
  if (value === undefined) return {};
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length > maxEntries) return null;
  const out: Record<string, string> = {};
  for (const [key, entry] of entries) {
    if (typeof entry !== "string" || key.length > 200 || entry.length > MAX_STRING) return null;
    out[key] = entry;
  }
  return out;
}

/** Metadata only the server writes: its environment tag, repo snapshot tag, bot home, and borrowed chat runner ownership. */
const SERVER_METADATA_KEYS: readonly string[] = [
  CLOUD_ENV_METADATA,
  CLOUD_REPO_SNAPSHOT_METADATA,
  CLOUD_BOT_METADATA.botId,
  CLOUD_BOT_METADATA.projectOrigin,
  CLOUD_RUNNER_METADATA.chatId,
  CLOUD_RUNNER_METADATA.projectOrigin,
];

/**
 * A client's metadata. The server's own entries (`SERVER_METADATA_KEYS`) are
 * dropped before the count: the server writes environment/bot/runner tags over
 * any client value (and `CLOUD_REPO_SNAPSHOT_METADATA` is create-time
 * provenance recorded durably on `cloud_launches.snapshot_info_json`, not
 * re-injected on later `PUT /metadata` writes), so a map read back from a
 * computer still fits when written again. A client never names a bot's home:
 * only the `bot` launch does (`CreateComputerExtras.bot`).
 */
function clientMetadataOf(value: unknown): Record<string, string> | null {
  if (value && typeof value === "object" && !Array.isArray(value) && SERVER_METADATA_KEYS.some((key) => Object.hasOwn(value, key))) {
    const sent = { ...(value as Record<string, unknown>) };
    for (const key of SERVER_METADATA_KEYS) delete sent[key];
    return stringMap(sent, MAX_METADATA_ENTRIES);
  }
  return stringMap(value, MAX_METADATA_ENTRIES);
}

/** The bot entries a computer's metadata carries: the server's, from the `bot` launch or the row it wrote. */
function botMetadataOf(bot: { botId: string; projectOrigin: string | null } | null | undefined): Record<string, string> {
  if (!bot?.botId) return {};
  return { [CLOUD_BOT_METADATA.botId]: bot.botId, ...(bot.projectOrigin ? { [CLOUD_BOT_METADATA.projectOrigin]: bot.projectOrigin } : {}) };
}

const shortText = (value: unknown, max: number): string | null => {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed ? trimmed.slice(0, max) : null;
};

/** A computer's name, as the dashboard, the machine list and the provider show it: control and format characters out (`boundedDisplayText`). */
const computerName = (value: unknown): string | null => boundedDisplayText(value, 60);

/** The one provider every route holds: Agent 37 for Linux, NoMac for a Mac, by the computer (`createComputerProvider`). */
function providerFor(env: CloudEnv, waitUntil?: CloudWaitUntil): CloudProvider | null {
  return createComputerProvider(env, fetch, { waitUntil });
}

// These contract errors retain the upstream success status for callers and retry policy.
function reportUnreadableProviderResponse(error: CloudProviderError, step: "provider_call" | "wake_url_check"): void {
  if (error.code !== "bad_response" || error.status < 200 || error.status >= 300) return;
  reportProviderFailure("cloud.provider_bad_response", {
    provider: "agent37", step: error.operation, surface: step, code: "bad_response",
  }, "cloud", { status: error.status, outcome: "returned_502", retryable: false });
}

/** Runs a provider call; its failure becomes the plain sentence the client shows. */
async function providerCall(run: () => Promise<Response>): Promise<Response> {
  try {
    return await run();
  } catch (error) {
    if (error instanceof CloudProviderError) {
      // The provider refusing ADE's own key is ours to fix, not the person's sign-in.
      const providerAuth = error.status === 401 || error.status === 403;
      if (providerAuth || error.status >= 500 || error.status === 0) reportCloudFailure("cloud.provider_call_failed", { code: error.code, status: error.status, step: error.operation });
      else reportUnreadableProviderResponse(error, "provider_call");
      const status = !providerAuth && error.status >= 400 && error.status < 600 ? error.status : 502;
      return fail(error.code, error.message, status);
    }
    throw error;
  }
}

/**
 * A Mac at 0 credits: the Small way out names a Linux computer, which doesn't
 * help a person who asked for a Mac. The words name what runs a Mac (credits
 * from a plan, or extra credits on a paid one) and a Small Linux computer as
 * the other choice where it keeps working for this account.
 */
const MAC_WAY_OUT = {
  credits: " A Mac runs on credits: turn on extra credits in Settings › DAEX Cloud to keep going, or use a Small Linux computer, which uses none.",
  plan: " A Mac runs on credits: pick a plan in Settings › DAEX Cloud › Plans.",
  small_free: " A Mac runs on credits from a plan, or use a Small Linux computer, which uses none.",
  ads_on: " A Mac runs on credits from a plan, or use a Small Linux computer, which keeps working in chats with ads.",
  ads_off: " A Mac runs on credits from a plan, or turn ads on and use a Small Linux computer.",
} as const;

/** A Mac's out-of-credits sentence with its way out (`MAC_WAY_OUT`). */
const macOutOfHoursSentence = (way: string): string => `You're out of DAEX Cloud credits for this period.${way}`;

function macOutOfHours(account: AccountRow, smallFree: boolean, freeGithub: CloudFreePlanGithub | null, wayOut: keyof typeof SMALL_WAY_OUT | null): Response {
  // A GitHub hold names itself, for a Mac too.
  if (freeGithub?.sentence) return outOfHours(account, smallFree, freeGithub, wayOut);
  const way = stripeRules(account) === "paid" ? MAC_WAY_OUT.credits
    : isCompAccount(account) ? MAC_WAY_OUT.small_free
    : refusedFreePlan(account) ? CLOUD_NO_FREE_PLAN_WAY_OUT
    : hasNoFreePlan(account) ? MAC_WAY_OUT.plan
      : smallFree ? MAC_WAY_OUT.small_free
        : MAC_WAY_OUT[wayOut ?? "plan"];
  return fail("out_of_hours", macOutOfHoursSentence(way), 402);
}

/** Whether `requestId` or `laneId` belongs to a DAEX Upstream task for `userId`. */
async function isUpstreamTaskRef(env: Pick<CloudEnv, "DB">, userId: string, requestId: string | null | undefined, laneId: string | null | undefined): Promise<boolean> {
  const ids = [requestId, laneId].filter((value): value is string => typeof value === "string" && value.length > 0);
  if (ids.length === 0) return false;
  const row = await env.DB.prepare(
    ids.length === 1
      ? "select 1 as found from cloud_upstream_tasks where user_id = ? and launch_id = ? limit 1"
      : "select 1 as found from cloud_upstream_tasks where user_id = ? and launch_id in (?, ?) limit 1",
  ).bind(userId, ...ids).first<{ found: number }>();
  return Boolean(row);
}

/**
 * The account, its computers, and whether a computer at a rate may not run
 * for lack of hours (`isOutOfHoursFor`: Small never uses hours, except on an
 * account with no free plan). Upstream computers draw from the account's
 * separate monthly Upstream credits first.
 */
async function getAccountContext(env: CloudEnv, userId: string, now: number): Promise<{
  account: AccountRow;
  computers: ComputerRow[];
  /** `mac`: a cloud Mac's refusal names what runs a Mac (`macOutOfHours`). `upstream`: an Upstream computer draws from monthly Upstream credits first. */
  outOfHoursFor: (multiplierMilli: number, mac?: boolean, upstream?: boolean) => Refused | null;
  /** The same check at the rate the computer runs at, as it is (Pricing v3's price now). */
  outOfHoursAt: (rateMilli: number, mac?: boolean, upstream?: boolean) => Refused | null;
  /** Small runs without hours for this account now (`smallUsesNoHours`). */
  smallFree: boolean;
  /** Settled free-plan GitHub state when `account.free_github_hold != null`, else null. */
  freeGithub: CloudFreePlanGithub | null;
  /**
   * The refusal of a Small whose message found no room at the price with ads (`noAdRoomSentence`, and
   * `roomAt`: when room comes back at the latest); a GitHub hold, or an account with no free plan, still
   * hears its own reason. `instanceId`: the computer a wake is for (null for a create).
   */
  noAdRoom: (which: NoAdRoomKind, instanceId: string | null) => Promise<Refused>;
  /** The refusal of a Small whose message the account's proofs for the day refused (`adDayFullSentence`); a GitHub hold, or no free plan, keeps its own. */
  adDayFull: (which: NoAdRoomKind) => Refused;
}> {
  let account = await loadAccount(env, userId, now);
  if (await settleIfFreeGithubHeld(env, account, { now, waitUntil: undefined })) {
    account = await loadAccount(env, userId, now);
  }
  // Read the account, its computers and any running credits phones in one atomic
  // batch (avoiding a separate listComputers query) while checking smallUsesNoHours
  // and any free-plan GitHub hold in parallel.
  const [snapshot, smallFree, freeGithub] = await Promise.all([
    accountWithUnsettledPhones(env, account.user_id, now),
    smallUsesNoHours(env, account),
    account.free_github_hold != null
      ? freePlanGithubOf(env, account).catch((error: unknown) => {
        reportCloudFailure("cloud.free_plan.github_read_failed", { userId: account.user_id, message: error instanceof Error ? error.message : "unknown" });
        return null;
      })
      : Promise.resolve(null),
  ]);
  const computers = snapshot.computers;
  const liveUsed = snapshot.liveUsedMilli ?? liveUsedMilli(account, computers, now);
  const upstreamLeftMilli = snapshot.upstreamCredits?.leftMilli ?? 0;
  const held = freeGithub && freeGithub.state !== "ok" ? freeGithub : null;
  // Free under Pricing v3 with no credits left: the refusal says how its Small keeps working. Read only then.
  const wayOut = !smallFree && !hasNoFreePlan(account) && isOutOfHours(account, liveUsed) ? await freeSmallWayOut(env as GravityEnv, account) : null;
  const refusal = (mac: boolean) => (mac ? macOutOfHours(account, smallFree, held, wayOut) : outOfHours(account, smallFree, held, wayOut));
  return {
    account,
    computers,
    smallFree,
    freeGithub,
    outOfHoursFor: (multiplierMilli, mac = false, upstream = false) => {
      if (upstream && upstreamLeftMilli > 0) return null;
      const rate = multiplierMilli === 0 && !smallFree ? SMALL_NO_CARDS_RATE_MILLI : multiplierMilli;
      return isOutOfHoursFor(account, liveUsed, rate) ? { response: refusal(mac), refusal: "out_of_hours" } : null;
    },
    outOfHoursAt: (rateMilli, mac = false, upstream = false) => {
      if (upstream && upstreamLeftMilli > 0) return null;
      return isOutOfHoursFor(account, liveUsed, rateMilli) ? { response: refusal(mac), refusal: "out_of_hours" } : null;
    },
    noAdRoom: async (which, instanceId) => {
      if (held || hasNoFreePlan(account)) return { response: refusal(false), refusal: "out_of_hours" };
      const room = await noRoomOf(env as GravityEnv, account.user_id, instanceId, now);
      const detail: CloudOutOfHoursDetail = { adProof: "no_room", ...(room.at != null ? { roomAt: room.at } : {}) };
      return { response: fail("out_of_hours", noAdRoomSentence(which, room, now), 402, detail), refusal: "out_of_hours" };
    },
    adDayFull: (which) => (held || hasNoFreePlan(account)
      ? { response: refusal(false), refusal: "out_of_hours" }
      : { response: fail("out_of_hours", adDayFullSentence(which, now), 402), refusal: "out_of_hours" }),
  };
}

/**
 * Why `computer` may not wake now (0 hours on a size that uses them), or null.
 * `multiplierMilli` is the rate it wakes at: a resize's new size.
 */
async function wakeBlocker(
  env: CloudEnv,
  computer: ComputerRow,
  now: number,
  multiplierMilli = computer.multiplier_milli,
): Promise<{ blocked: Refused | null; account: AccountRow; noAdRoom: (which: NoAdRoomKind, instanceId: string | null) => Promise<Refused>; adDayFull: (which: NoAdRoomKind) => Refused }> {
  const { account, computers, freeGithub, outOfHoursFor, outOfHoursAt, noAdRoom, adDayFull } = await getAccountContext(env, computer.user_id, now);
  if (isFreeGithubHeld(account)) {
    return {
      account,
      noAdRoom,
      adDayFull,
      blocked: {
        response: fail("free_github_hold", freeGithub?.sentence ?? "This account's free plan is on hold.", 403),
        refusal: "free_github_hold",
      },
    };
  }
  // Pricing v3: the computer wakes at the price it has now (a Small on Free with a live proof at the
  // price with ads, 0; a paid plan's Small, 0), not its size's rule. A resize keeps the size's rule.
  const v3Rate = multiplierMilli === computer.multiplier_milli ? await wakeRateMilli(env as GravityEnv, account, computer, now) : null;
  const mac = isMacRow(computer);
  const upstream = computer.upstream ?? Boolean(computers.find((entry) => entry.instance_id === computer.instance_id)?.upstream);
  return { account, noAdRoom, adDayFull, blocked: v3Rate != null ? outOfHoursAt(v3Rate, mac, upstream) : outOfHoursFor(multiplierMilli, mac, upstream) };
}

/**
 * A wake at 0 credits after its message's proof (`proveWakeMessage`): still
 * refused, a Small whose message found no room, or met the account's proofs
 * for the day, says so, not that Small keeps working in chats with ads.
 */
async function wakeAfterProof(env: CloudEnv, computer: ComputerRow, now: number, proof: ProofAnswer | null): Promise<{ blocked: Refused | null; account: AccountRow }> {
  const { account, blocked, noAdRoom, adDayFull } = await wakeBlocker(env, (await ownedComputer(env, computer.user_id, computer.instance_id)) ?? computer, now);
  const small = !isMacRow(computer) && isSmallShape({ type: computer.type, cpu: computer.cpu, memoryGb: computer.memory_gb });
  if (blocked?.refusal !== "out_of_hours" || !small || !proof || proof.counted) return { account, blocked };
  if (proof.noRoom) return { account, blocked: await noAdRoom("wake", computer.instance_id) };
  // Past a bound (`not_cloud`, the contract's only word for it): the day's proofs, when they are what refused it.
  if (proof.reason === "not_cloud" && await proofDayFull(env as GravityEnv, account.user_id, now)) return { account, blocked: adDayFull("wake") };
  return { account, blocked };
}

/**
 * A start or wake of an existing computer reads the block fresh: the request
 * check's answer can be 30 s old (`isCloudBlockedForRequest`).
 */
async function blockedNow(env: CloudEnv, userId: string): Promise<Response | null> {
  return await isCloudBlocked(env, userId) ? accountBlocked() : null;
}

/** The instance routes a Mac refuses (`mac_unsupported`), each with the action it names. */
const MAC_REFUSED_ROUTES: Readonly<Record<string, CloudComputerAction>> = {
  "POST resize": "resize",
  "POST fork": "copy",
  "POST copy": "copy",
  "POST move": "move",
  "POST update": "update",
  "POST backups": "backup",
  "POST signed-url": "signed_url",
  "POST public-ports": "public_ports",
  "PUT auto-sleep": "auto_sleep",
};

/** The instance actions that start, restart or wake the computer. */
const WAKING_ACTIONS: ReadonlySet<string> = new Set(["POST start", "POST sign-in", "POST update", "POST resize", "POST move", "POST free"]);

/**
 * Writes the status from a provider answer, on change only. A wake (a person's
 * start, an event wake, a chat message's, a read that sees it running) goes on
 * the price `/cloud/account` answers now (Pricing v3) in the same batch, not
 * at the rate it slept at until the next tick.
 */
async function recordStatus(
  env: CloudEnv,
  computer: ComputerRow,
  status: string,
  now: number,
  reason: string,
  wakeDetail: string | null = null,
): Promise<void> {
  if (computer.status === status) return;
  const wakePrice = computer.awake_since == null && isMeteredStatus(status) ? await readWakePrice(env as GravityEnv, computer) : null;
  const statements = statusChangeStatements(env, computer, status, now, reason, undefined, wakeDetail);
  if (wakePrice && computer.awake_since != null) statements.push(...wakePrice(computer, now));
  if (statements.length) await env.DB.batch(statements);
}

/**
 * One wake of a resting computer the server makes on its own: an event wake
 * (`eventWakes.ts`), a pull request wake (`prWakes.ts`) or a Mac's timed wake
 * (`cloudWake.ts`). The checks a person's wake makes, without waiting at the
 * awake cap. It is use like any other wake: its time bills hours and it
 * restarts the idle cleanup's clock, but for a timed one on Free
 * (`timerIdle.ts`). Linux and Mac alike: the provider sends a Mac's start to
 * NoMac, and refuses a Mac the Mac switch hides.
 */
async function eventWakeComputer(env: CloudEnv, computer: ComputerRow, now: number, reason: "event_wake" | "pr_wake" | "timed_wake" | "lane_share_wake" = "event_wake"): Promise<EventWakeOutcome> {
  const provider = providerFor(env);
  if (!provider) return "failed";
  if (await wakesForNothing(env, computer)) return "refused:computer_unavailable";
  if (await isCloudBlocked(env, computer.user_id) || await isFreeAccountNetworkBlocked(env, computer.user_id, now)) return "refused:account_blocked";
  const { blocked } = await wakeBlocker(env, computer, now);
  if (blocked) return `refused:${blocked.refusal}`;
  if (await awakeRoom(env, computer, now)) return "refused:too_many_awake";
  // A delete holds it (an idle cleanup's, or a move from its saved copy): a wake now would put work after the save.
  if (!await takeFromDeletes(env, computer.instance_id, now)) return "refused:computer_deleting";
  await wakeOrUpdateComputer(env, provider, computer, now, reason);
  return "woken";
}

/**
 * A wake the server makes on its own of one resting computer, read fresh:
 * `gone` when it isn't there (or isn't a Mac, with `requireMac`), `awake`
 * when it already runs or starts, `refused:computer_unavailable` when it
 * failed or is still being made (a later try can't do better), else an event
 * wake under `reason`. A provider refusal (4xx but 429: the Mac switch off,
 * no credits at NoMac's start) is `refused:<code>`, so a caller drops it
 * instead of trying again; any other throw is `failed`, tried again later.
 */
async function wakeRestingComputer(
  env: CloudEnv,
  userId: string,
  instanceId: string,
  now: number,
  reason: "event_wake" | "pr_wake" | "timed_wake" | "lane_share_wake",
  options: { requireMac?: boolean } = {},
): Promise<EventWakeOutcome | "gone"> {
  const computer = await ownedComputer(env, userId, instanceId);
  if (!computer || (options.requireMac && !isMacRow(computer))) return "gone";
  if (computer.status === "failed" || computer.status === "provisioning") return "refused:computer_unavailable";
  if (computer.status !== "sleeping" && computer.status !== "stopped") {
    // The event counts as use here too, as it would have by waking the computer.
    if (reason !== "timed_wake") await noteUsed(env, instanceId);
    return "awake";
  }
  try {
    return await eventWakeComputer(env, computer, now, reason);
  } catch (error) {
    if (error instanceof CloudProviderError && error.status >= 400 && error.status < 500 && error.status !== 429) return `refused:${error.code}`;
    reportCloudFailure("cloud.resting_wake_failed", { instanceId, reason, error: error instanceof Error ? error.name : "unknown" });
    return "failed";
  }
}

/**
 * Fallback wake for a text to a scout whose cloud computer rests without an
 * event-wake listener for this hook (e.g. texting turned on while asleep, or
 * only other webhook rules registered). Uses the same wake slot, cooldown,
 * and normal event-wake checks as the relay path.
 */
async function wakeScoutForText(env: CloudEnv, userId: string, botId: string, hookId: string, now: number): Promise<void> {
  const computer = await liveBotComputer(env, userId, botId);
  if (!computer) return;
  // A person's text is use, also while one of the scout's own routines has the computer awake.
  await noteUsed(env, computer.instance_id);
  if (!isRestingStatus(computer.status)) return;
  const listener = await env.DB.prepare("select filter_json from cloud_event_wakes where instance_id = ? and user_id = ? and topic = ? limit 1")
    .bind(computer.instance_id, userId, `hooks-account:${userId}`).first<{ filter_json: string | null }>();
  if (listener && webhookListenerWantsHook(listener.filter_json, hookId)) return;
  const claimed = await claimEventWakeSlot(env, computer, now, { newSleep: true });
  if (!claimed) return;
  let outcome: EventWakeOutcome = "failed";
  try {
    const raw = await wakeRestingComputer(env, userId, computer.instance_id, claimed.claimAt, "event_wake");
    outcome = raw === "gone" ? "awake" : raw;
  } catch (error) {
    reportCloudFailure("cloud.event_wake_failed", { instanceId: computer.instance_id, error: error instanceof Error ? error.name : "unknown" });
  }
  await settleWake(env, claimed, "hooks-account", outcome);
}

/**
 * The pull request wakes' wake (`runCloudPrWakes`): Linux or Mac, under
 * `pr_wake`. A computer another wake or an update holds is not awake yet, and
 * that wake can fail: `refused:computer_updating` keeps the change for later.
 */
export function prWakeComputer(env: CloudEnv): RestingComputerWake {
  return async (row, now) => {
    const outcome = await wakeRestingComputer(env, row.user_id, row.instance_id, now, "pr_wake");
    // `woken` too: a wake that lost the update to another one only knows that the other still runs.
    if (outcome !== "awake" && outcome !== "woken") return outcome;
    const status = (await ownedComputer(env, row.user_id, row.instance_id))?.status ?? "";
    return status === "updating" || isRestingStatus(status) ? "refused:computer_updating" : outcome;
  };
}

/**
 * A lane share guest's wake of the owner's resting computer
 * (`laneShares/links.ts`), under `lane_share_wake`: the same checks as any
 * server-made wake (block, credits, the awake cap). The guest wake allowance
 * was checked before this is called.
 */
export function laneShareGuestWake(env: CloudEnv): (giverUserId: string, instanceId: string, now: number) => Promise<string> {
  return (giverUserId, instanceId, now) => wakeRestingComputer(env, giverUserId, instanceId, now, "lane_share_wake");
}

/** A Mac's timed wake (`runCloudWakes`), under `timed_wake`. */
export function macTimedWake(env: CloudEnv): MacTimedWake {
  return (row, now) => wakeRestingComputer(env, row.user_id, row.instance_id, now, "timed_wake", { requireMac: true });
}

/**
 * Gate for a Linux computer's timed wake (`runCloudWakes`) before pinging its
 * wake URL: enforces the same block, credits, awake-cap, and delete-claim
 * checks as Mac/event wakes, and skips computers that are already awake. One
 * whose last update failed is woken here (`woken`), as every other wake does it:
 * the ping would start the image that failed again.
 */
export function linuxTimedWakeCheck(env: CloudEnv): LinuxTimedWakeCheck {
  return async (row, now) => {
    const computer = await ownedComputer(env, row.user_id, row.instance_id);
    if (!computer) return "gone";
    if (computer.status === "failed" || computer.status === "provisioning") return "refused:computer_unavailable";
    if (computer.status !== "sleeping" && computer.status !== "stopped") {
      // D1 can still say `running` after Agent 37 auto-slept the box because the
      // status sweep runs concurrently with `runCloudWakes`. Confirm live provider
      // status before dropping the scheduled wake.
      const provider = providerFor(env);
      if (!provider || typeof provider.getInstance !== "function") return "awake";
      let live: CloudInstance;
      try {
        live = await provider.getInstance(computer.instance_id);
      } catch (error) {
        if (error instanceof CloudProviderError && error.status === 404) return "gone";
        throw error;
      }
      if (live.status === "failed" || live.status === "provisioning") return "refused:computer_unavailable";
      if (live.status !== "sleeping" && live.status !== "stopped") return "awake";
      await recordStatus(env, computer, live.status, now, "seen_by_tick");
      // Its idle clock is kept only now that the row says it rests, before anything below wakes it.
      await noteTimerWake(env, row, now);
    }
    if (computer.update_state === "failed") return wakeRestingComputer(env, row.user_id, row.instance_id, now, "timed_wake");
    if (await wakesForNothing(env, computer)) return "refused:computer_unavailable";
    if (await isCloudBlocked(env, computer.user_id) || await isFreeAccountNetworkBlocked(env, computer.user_id, now)) return "refused:account_blocked";
    const { blocked } = await wakeBlocker(env, computer, now);
    if (blocked) return `refused:${blocked.refusal}`;
    if (await awakeRoom(env, computer, now)) return "refused:too_many_awake";
    if (!await takeFromDeletes(env, computer.instance_id, now)) return "refused:computer_deleting";
    return "ok";
  };
}

async function markGone(env: CloudEnv, computer: ComputerRow, now: number): Promise<void> {
  await env.DB.batch(goneFromProviderStatements(env, computer, now));
}

/** The create's launch, when it ended with no computer (a second Retry was refused meanwhile, `endRefusedRetry`), or a later Retry has just taken it: it gets none from here. */
const ENDED_LAUNCH_SQL = "select error from cloud_launches where launch_id = ? and user_id = ? and (state = 'retrying' or (state = 'failed' and instance_id is null))";

/**
 * A reservation that makes the awake cap and the computer limit hold under
 * concurrent creates: the counts are in the same write as the insert, and the
 * reservation itself counts until it is made or `PENDING_TIMEOUT_MS` passes
 * (`accountComputerCountSql`). A move replaces its computer, so its count
 * leaves its own source out, while every other running move's source counts
 * (`accountComputerCountSql`'s `moveFrom`): a source still there after `MOVE_GRACE_MS` counts again
 * (the tick's `endMoves`), so two moves at once must not both take the last
 * slot. It records its source in `moving_from`, and the pair counts once in
 * the account's own count while the move runs.
 */
async function reserveComputer(env: CloudEnv, account: AccountRow, args: {
  soft?: boolean;
  size: CloudSize;
  diskGb: number;
  moveFromInstanceId: string | null;
  /** A move that replaces its source's disk, so it adds none (`planDiskRefusal`). A move off a Mac does: a Mac's drive isn't the plan's. */
  replacesDisk?: boolean;
  /** The move is a server's own (`moves.ts`): the live job on the source is this move. */
  serverMove?: boolean;
  name: string | null;
  requestId: string;
  templateVersion: string | null;
  channel: "stable" | "beta";
  /** The lane the computer is for, kept on its row from the start. */
  lane: CloudLaneFacts;
  /**
   * The bot the computer is home to (`botComputers.ts`). A bot's own launch is refused here when the bot
   * already has a live computer; a CTO home an older desktop makes is not, and records no bot then.
   */
  bot?: CloudBotFacts | null;
  /** The local chat borrowing this runner computer (`runnerComputers.ts`), if any. */
  runner?: CloudRunnerFacts | null;
  /**
   * Pricing v3: the create's gate priced it at the ad price for a person's first message: it runs at
   * those rates from its first minute, and keeps the message until it counts (`countStoredFirstProof`).
   */
  adPrice?: { rates: V3Rate; proof: { chatId: string; messageId: string } } | null;
  now: number;
}): Promise<{ ok: true; pendingId: string; adPriceTaken?: true | "room" | "day" } | ({ ok: false } & Refused) | { ok: false; response: Response; refusal: null } | { ok: false; replay: true }> {
  const pendingId = newPendingId();
  // The ad price is one message's for one computer (a retried create under another request id names the same
  // message, so it opens no second window): this write decides it, so of two creates naming the
  // message only one gets it; the other is reserved at the full price (`adPriceTaken`). So does the room
  // for a window-opening message (`firstMessageRoom`): of two creates at the last room, one gets it.
  const room = args.adPrice ? firstMessageRoom(account.user_id, args.now) : null;
  const taken = args.adPrice ? { sql: FIRST_PROOF_TAKEN_SQL, binds: firstProofTakenBinds(account.user_id, args.adPrice.proof.messageId) } : null;
  const adPriceRefused = taken && room
    ? { sql: `(${taken.sql} or not (${room.day.sql}) or not (${room.room.sql}))`, binds: [...taken.binds, ...room.day.binds, ...room.room.binds] }
    : null;
  const proofGuard = adPriceRefused ? { sql: `and not ${adPriceRefused.sql}`, binds: adPriceRefused.binds } : { sql: "", binds: [] };
  const cutoff = args.now - PENDING_TIMEOUT_MS;
  const hideMacs = !await macReaches(env, account.user_id);
  const count = accountComputerCountSql("?", { moveFrom: args.moveFromInstanceId, cutoff, hideMacs });
  // Free's Small uses hours while the account shows no sponsored cards (`gravity.ts` `smallUsesNoHours`).
  const rate = args.adPrice ? args.adPrice.rates.adMilli
    : args.size.tier === "small" ? rateMilliFor(args.size, await smallUsesNoHours(env, account)) : await newComputerFullRateMilli(env as GravityEnv, account.user_id, args.size);
  // One live computer per bot, in this same write: a bot's own create is refused when another holds the bot (a
  // move leaves its source out); a legacy CTO home's create goes ahead and records no bot then (`botComputers.ts`).
  const botId = args.bot?.botId ?? null;
  const liveBot = botId ? { sql: LIVE_BOT_COMPUTER_SQL, binds: liveBotComputerBinds(account.user_id, botId, args.moveFromInstanceId, args.now) } : null;
  const botGuard = liveBot && !args.bot?.legacyCto ? { sql: `and not ${liveBot.sql}`, binds: liveBot.binds } : { sql: "", binds: [] };
  // One live runner computer per (owner, OS), in this same write (a move leaves its source out).
  // A lane owner checks its lane launch/link only; a legacy chat owner checks `lane_id is null` chat rows only.
  const runnerChatId = args.runner?.chatId ?? null;
  const runnerLaneId = args.runner?.laneId ?? null;
  const runnerOs = args.size.type === "mac" ? "mac" as const : "linux" as const;
  const liveRunner = !runnerChatId ? null
    : runnerLaneId
      ? { sql: LIVE_LANE_RUNNER_OF_LAUNCH_SQL, binds: liveLaneRunnerOfLaunchBinds(args.requestId, account.user_id, runnerLaneId, runnerOs, args.moveFromInstanceId, args.now) }
      : { sql: LIVE_RUNNER_OF_LAUNCH_SQL, binds: liveRunnerOfLaunchBinds(args.requestId, account.user_id, runnerChatId, runnerOs, args.moveFromInstanceId, args.now) };
  const runnerGuard = liveRunner ? { sql: `and not ${liveRunner.sql}`, binds: liveRunner.binds } : { sql: "", binds: [] };
  // A move's source as it is now, not as it was read: in no other move or job, and no resize or delete on its way, nor an
  // update of an app's move (a server's waits one out in its `wake`).
  const sourceGuard = args.moveFromInstanceId
    ? {
      sql: `and exists (select 1 from cloud_computers src where src.instance_id = ? and src.deleted_at is null and src.disk_reserved_at is null and ${notDeletingSql("src")} and ${args.serverMove ? notMovingSql("src") : `${notUpdatingSql("src")} and ${notInJobSql("src")}`})`,
      binds: [args.moveFromInstanceId, deleteClaimCutoff(args.now)],
    }
    : { sql: "", binds: [] };
  const addsDisk = !args.replacesDisk && args.size.type !== "mac";
  const diskGuard = addsDisk ? planDiskGuard(account, args.diskGb) : { sql: "", binds: [] };
  const insert = env.DB.prepare(`
    insert into cloud_computers (instance_id, user_id, request_id, type, cpu, memory_gb, disk_gb, multiplier_milli, template_version, name, status, status_changed_at, last_awake_at, created_at, moving_from, channel,
      lane_id, lane_name, lane_project_origin, lane_branch, ad_full_milli, ad_first_proof)
    select ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'provisioning', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
    where (select count(*) from cloud_computers where user_id = ? and deleted_at is null and ${AWAKE_CAP_COUNT_SQL}) < ?
      and ${count.sql} < ?
      and not exists (select 1 from cloud_computers where request_id = ? and user_id <> ?)
      and not exists (select 1 from cloud_computers where request_id = ? and user_id = ? and deleted_at is null and mac_delete_after_save_at is null)
      and not exists (${ENDED_LAUNCH_SQL})
      and not exists (select 1 from cloud_accounts a where a.user_id = ? and (a.deleted_at is not null or exists (select 1 from account_erasures e where e.user_id = a.user_id)))
      ${sourceGuard.sql}
      ${botGuard.sql}
      ${runnerGuard.sql}
      ${proofGuard.sql}
      ${diskGuard.sql}
  `).bind(
    pendingId, account.user_id, args.requestId, args.size.type, args.size.cpu, args.size.memoryGb, args.diskGb, rate,
    args.templateVersion, args.name, args.now, args.now, args.now, args.moveFromInstanceId, args.channel,
    args.lane.laneId, args.lane.laneName, args.lane.projectOrigin, args.lane.branch,
    args.adPrice?.rates.fullMilli ?? null, args.adPrice ? JSON.stringify([args.adPrice.proof.chatId, args.adPrice.proof.messageId]) : null,
    account.user_id, cutoff, AWAKE_COMPUTER_CAP,
    account.user_id, ...count.binds, args.soft ? 1 : computerLimitOf(account),
    args.requestId, account.user_id,
    args.requestId, account.user_id,
    args.requestId, account.user_id,
    account.user_id,
    ...sourceGuard.binds,
    ...botGuard.binds,
    ...runnerGuard.binds,
    ...proofGuard.binds,
    ...diskGuard.binds,
  );
  // Its bot and runner links, in the same batch (`cloud_computers` is at D1's column cap).
  const batchStatements: D1PreparedStatement[] = [insert];
  if (liveBot && botId) {
    batchStatements.push(env.DB.prepare(`
      insert into cloud_bot_computers (instance_id, user_id, bot_id, bot_project_origin, launched, created_at)
      select ?, ?, ?, ?, ?, ? where exists (select 1 from cloud_computers where instance_id = ? and user_id = ?) and not ${liveBot.sql}
    `).bind(pendingId, account.user_id, botId, args.bot?.projectOrigin ?? null, args.bot?.launched ? 1 : 0, args.now, pendingId, account.user_id, ...liveBot.binds));
  }
  if (liveRunner && runnerChatId) {
    const actorSql = runnerLaneId ? LAUNCH_RUNNER_CHAT_ACTOR_SQL : LAUNCH_RUNNER_CHAT_SQL;
    batchStatements.push(env.DB.prepare(`
      insert into cloud_chat_runners (instance_id, user_id, chat_id, lane_id, generation, project_origin, created_at)
      select ?, ?, ${actorSql}, ?, ?, ?, ?
      where exists (select 1 from cloud_computers where instance_id = ? and user_id = ?) and not ${liveRunner.sql}
    `).bind(
      pendingId, account.user_id,
      args.requestId, account.user_id, runnerChatId,
      runnerLaneId, args.runner?.generation ?? 1, args.runner?.projectOrigin ?? null, args.now,
      pendingId, account.user_id,
      ...liveRunner.binds,
    ));
  }
  const [result] = batchStatements.length > 1 ? await env.DB.batch(batchStatements) : [await insert.run()];
  if (result?.meta.changes === 1) return { ok: true, pendingId };
  // A twin request with this id got its row in first (D1 runs one write at a
  // time, so only one insert can pass the check): answer as a repeat. A
  // computer whose launch delete waits (a Mac's save, an owed delete) is gone
  // for the person: a Retry's create makes a new one, never takes it back.
  const ownTwin = await env.DB.prepare("select 1 as taken from cloud_computers where request_id = ? and user_id = ? and deleted_at is null and mac_delete_after_save_at is null limit 1")
    .bind(args.requestId, account.user_id).first<{ taken: number }>();
  if (ownTwin) return { ok: false, replay: true };
  // The tag finds a lost create in the shared provider list, so it can only ever be one account's.
  const tagTaken = await env.DB.prepare("select 1 as taken from cloud_computers where request_id = ? and user_id <> ? limit 1")
    .bind(args.requestId, account.user_id).first<{ taken: number }>();
  if (tagTaken) return { ok: false, response: badRequest("That request can't be used."), refusal: null };
  const ended = await env.DB.prepare(ENDED_LAUNCH_SQL).bind(args.requestId, account.user_id).first<{ error: string | null }>();
  if (ended) return { ok: false, response: fail("launch_closed", ended.error ?? "This launch isn't running.", 409), refusal: null };
  // Deleted since this create was let in (`newWorkRefusal`).
  if (await deletionRecorded(env, account.user_id)) return { ok: false, response: fail("not_found", ACCOUNT_DELETED_MESSAGE, 404), refusal: null };
  if (botGuard.sql && liveBot) {
    const held = await env.DB.prepare(`select ${liveBot.sql} as held`).bind(...liveBot.binds).first<{ held: number }>();
    if (held?.held) return { ok: false, response: fail(CLOUD_BOT_HAS_COMPUTER_CODE, BOT_HAS_COMPUTER_MESSAGE, 409), refusal: null };
  }
  if (runnerGuard.sql && liveRunner) {
    const held = await env.DB.prepare(`select ${liveRunner.sql} as held`).bind(...liveRunner.binds).first<{ held: number }>();
    if (held?.held) return { ok: false, response: fail(CLOUD_RUNNER_HAS_COMPUTER_CODE, RUNNER_HAS_COMPUTER_MESSAGE, 409), refusal: null };
  }
  if (adPriceRefused && taken && room) {
    // Why the ad price went: the message was taken, or the account's room for a window-opening message was
    // (`room`, so a Small's refusal at the full price says so), or the day's proofs.
    const read = await env.DB.prepare(`select (${taken.sql}) as message, not (${room.day.sql}) as day, not (${room.room.sql}) as room`)
      .bind(...taken.binds, ...room.day.binds, ...room.room.binds).first<{ message: number; day: number; room: number }>();
    if (read?.message || read?.day || read?.room) {
      const full = await reserveComputer(env, account, { ...args, adPrice: null });
      return full.ok ? { ...full, adPriceTaken: read.message ? true : read.day ? "day" : "room" } : full;
    }
  }
  const awake = await awakeCount(env, account.user_id, args.now);
  if (awake >= AWAKE_COMPUTER_CAP) {
    reportAwakeCap(account.user_id, "create", awake);
    return { ok: false, ...tooManyAwake() };
  }
  if (await accountComputerCount(env, account.user_id, args.now, args.moveFromInstanceId, hideMacs) >= computerLimitOf(account)) {
    return { ok: false, ...await computerLimitRefusal(env, account, args.now) };
  }
  const overDisk = addsDisk ? await planDiskRefusal(env, account, args.diskGb) : null;
  if (overDisk) return { ok: false, ...overDisk };
  // A create that lost a race for room somebody gave back since: the next try can take it.
  if (args.moveFromInstanceId == null) return { ok: false, response: cantMakeComputer(), refusal: null };
  // What's left: the computer to move started a resize, an update, a delete or another move meanwhile.
  const source = args.moveFromInstanceId ? await ownedComputer(env, account.user_id, args.moveFromInstanceId) : null;
  const response = (source?.idle_deleting_at ?? 0) >= deleteClaimCutoff(args.now) ? computerDeleting(source!) : source && isUpdateOrRollbackInFlight(source) ? fail("update_in_progress", new CloudUpdateInProgressError().message, 409)
    : fail("computer_busy", source?.disk_reserved_at != null ? COMPUTER_RESIZING_MESSAGE : COMPUTER_IN_MOVE_MESSAGE, 409);
  return { ok: false, response, refusal: null };
}

/** A first message counted already, or kept by a live computer's reservation to count (`ad_first_proof`, `[chat id, message id]`). */
const FIRST_PROOF_TAKEN_SQL = `(exists (select 1 from cloud_ad_proofs where user_id = ? and turn_id in (?, ?, ?))
  or exists (select 1 from cloud_computers where user_id = ? and deleted_at is null and ad_first_proof is not null
    and case when json_valid(ad_first_proof) then json_extract(ad_first_proof, '$[1]') end = ?))`;
const firstProofTakenBinds = (userId: string, messageId: string): string[] => [userId, ...messageTurnIds(messageId), userId, messageId];

/** A create's env without what says it starts from a repository snapshot: the snapshot didn't fit or didn't work. */
function withoutSnapshotEnv(env: Record<string, string>): Record<string, string> {
  const { [CLOUD_SNAPSHOT_ENV.used]: _used, [CLOUD_SNAPSHOT_ENV.commitSha]: _commit, [CLOUD_SNAPSHOT_ENV.lockfileFingerprint]: _lockfile, ...rest } = env;
  return rest;
}

async function releasePending(env: CloudEnv, pendingId: string): Promise<void> {
  await env.DB.batch([
    env.DB.prepare("delete from cloud_computers where instance_id = ?").bind(pendingId),
    env.DB.prepare("delete from cloud_bot_computers where instance_id = ?").bind(pendingId),
    env.DB.prepare("delete from cloud_chat_runners where instance_id = ?").bind(pendingId),
  ]);
}

/**
 * A made computer's last steps, after its adoption: for the create or copy
 * that made it, and again for each replay that returns it (the first request
 * may have died after the provider made the computer, before these ran). Each
 * is safe to repeat: a block that landed stops it and cuts it off the
 * internet, an outside agent's computer runs its work at the full price, and
 * the first message its create was priced at the ad price for counts once
 * (`countStoredFirstProof`, never a message the replay names). An accepted
 * promo code's credits land with the account's first computer (`promoCodes.ts`).
 */
async function finishMadeComputer(
  env: CloudEnv,
  provider: CloudProvider,
  userId: string,
  instance: CloudInstance,
  now: number,
  options: { hadAdFirstProof?: boolean; waitUntil?: CloudWaitUntil } = {},
): Promise<void> {
  await enforceBlockAfterCreate(env, provider, userId, instance.id, now);
  if (isOutsideAgentMetadata(instance.metadata)) await noteOutsideAgentWork(env as GravityEnv, { instance_id: instance.id, user_id: userId }, now);
  await payPromoQuietly(env, userId, { now, waitUntil: options.waitUntil });
  if (options.hadAdFirstProof === false) return;
  const unproved = await env.DB.prepare("select instance_id, created_at, ad_first_proof from cloud_computers where instance_id = ? and deleted_at is null and ad_first_proof is not null")
    .bind(instance.id).first<Pick<ComputerRow, "instance_id" | "created_at" | "ad_first_proof">>();
  // Reload a fresh account after the provider boot so billing window & usage are never stale.
  if (unproved) await countStoredFirstProof(env as GravityEnv, await loadAccount(env, userId, now), unproved, now);
}

/** `replayRequest`, with a returned computer's last steps run again (`finishMadeComputer`). */
async function replayAndFinish(env: CloudEnv, provider: CloudProvider, userId: string, requestId: string, now: number, waitUntil?: CloudWaitUntil): Promise<ReplayOutcome | null> {
  const replay = await replayRequest(env, provider, userId, requestId, now, waitUntil);
  if (replay?.kind === "replayed") await finishMadeComputer(env, provider, userId, replay.instance, Date.now(), { waitUntil });
  return replay;
}

/**
 * A create or copy that names a request id this account already used gets the
 * computer that request made, so a retried request (a lost answer, a client
 * that restarted mid-create) never makes a second one or holds a second slot.
 * Null when there is none to give, and a fresh create may go ahead:
 * - no live row: never used, or its computer was deleted or never made;
 * - its computer is gone from the provider (the row is closed here);
 * - its reservation is older than `PENDING_TIMEOUT_MS` and the provider has
 *   no computer with its tag (the row is released; the tick would drop it).
 * A reservation still inside that time with no computer yet is a create in
 * flight: 409 `create_in_progress`, and the client asks again in a moment.
 */
async function replayRequest(env: CloudEnv, provider: CloudProvider, userId: string, requestId: string, now: number, waitUntil?: CloudWaitUntil): Promise<ReplayOutcome | null> {
  const row = await env.DB.prepare("select * from cloud_computers where user_id = ? and request_id = ? and deleted_at is null and mac_delete_after_save_at is null order by created_at desc limit 1")
    .bind(userId, requestId).first<ComputerRow>();
  if (!row) return null;
  if (!isPendingId(row.instance_id)) {
    try {
      const instance = await provider.getInstance(row.instance_id);
      // The first create may have died before its batch ended the lane's row: the lane has this computer.
      const ended = endLaneStatement(env, userId, row.lane_id ?? laneFactsOf(instance.metadata).laneId);
      const statements = [...statusChangeStatements(env, row, instance.status, now, "seen"), ...(ended ? [ended] : [])];
      if (statements.length) await env.DB.batch(statements);
      logCloud("cloud.create_replayed", { userId, instanceId: row.instance_id });
      return { kind: "replayed", instance };
    } catch (error) {
      if (!(error instanceof CloudProviderError && error.status === 404)) throw error;
      await markGone(env, row, now);
      return null;
    }
  }
  // The first answer was lost, or the provider is still making it: its tag finds it.
  const instance = (await provider.listInstances())
    .find((entry) => entry.metadata.ade_request_id === requestId && entry.status !== "deleted" && isOwnEnvironment(env, entry));
  if (instance) {
    const [adopted] = await env.DB.batch(adoptionStatements(env, { pendingId: row.instance_id, instance, machineKey: instance.metadata.ade_machine_key ?? null, now, reason: "create_replayed" }));
    if (adopted?.meta.changes === 1) {
      logCloud("cloud.create_replayed", { userId, instanceId: instance.id, adopted: true });
      await captureAdoptedComputerAction(env, waitUntil, { row, instance, now });
      return { kind: "replayed", instance };
    }
  }
  if (now - row.created_at > PENDING_TIMEOUT_MS) {
    await releasePending(env, row.instance_id);
    return null;
  }
  return { kind: "in_progress" };
}

/** Only a provider's clear no means nothing was made. Timeouts and 5xx can leave a running computer, so its reservation stays for adoption. */
const providerMadeNothing = (error: unknown): boolean =>
  error instanceof CloudProviderError && ((error.status >= 400 && error.status < 500) || isNoRoomError(error));

/** Upstream proxy or client timeout (`HTTP 524` from Cloudflare in front of Agent 37, or abort timeout) where the provider may still finish booting or waking the computer seconds later. */
const isOriginTimeoutError = (error: unknown): error is CloudProviderError =>
  error instanceof CloudProviderError && (error.status === 524 || error.code === "timeout");

const AWAKE_OR_WAKING_STATUSES = new Set(["running", "starting", "waking", "updating"]);

/**
 * Starts or wakes a computer, reconciling Cloudflare `524` / request timeouts
 * against `getInstance` before surfacing a failure. If the provider already
 * transitioned the computer to `running`/`starting`/`waking`/`updating`, return
 * that status cleanly; otherwise surface a retryable `try_again` (503) so
 * clients retry instead of hard-failing with `http_524`.
 */
async function startInstanceResilient(
  provider: CloudProvider,
  instanceId: string,
  reason: string,
): Promise<string> {
  try {
    return await provider.startInstance(instanceId, reason);
  } catch (error) {
    if (!isOriginTimeoutError(error)) throw error;
    const seen = await provider.getInstance(instanceId).catch(() => null);
    logCloud("cloud.start_origin_timeout_checked", {
      instanceId,
      reason,
      code: error.code,
      status: error.status,
      providerStatus: seen?.status ?? null,
    });
    if (seen && AWAKE_OR_WAKING_STATUSES.has(seen.status)) {
      return seen.status;
    }
    throw new CloudProviderError(cloudErrorMessage(TRY_AGAIN_CODE, 503), TRY_AGAIN_CODE, 503);
  }
}

/**
 * Starts a computer that has an automatic update claimed while resting
 * (e.g. provider swapped the image and left it asleep), keeping the free
 * window if `/booted` hasn't already settled the update.
 */
async function finishRestingUpdateWake(
  env: CloudEnv,
  provider: CloudProvider,
  computer: ComputerRow,
  now: number,
  wakeReason: string,
): Promise<string> {
  if (wakeReason === "automated_message") await noteTimerWake(env, computer, now);
  let status: string;
  try {
    status = await startInstanceResilient(provider, computer.instance_id, wakeReason);
  } catch (error) {
    if (wakeReason === "automated_message") await clearTimerWakeMark(env, computer.instance_id);
    throw error;
  }
  const applied = await applyUpdateBootStatements(env, computer, status, now);
  if (!applied) {
    // Either non-metered (`starting`/`waking`) or `/booted` already settled the
    // update before this start returned: record status on the fresh row.
    const fresh = await ownedComputer(env, computer.user_id, computer.instance_id);
    if (fresh) await recordStatus(env, fresh, status, now, wakeReason);
  }
  if (wakeReason === "automated_message" && isMeteredStatus(status)) {
    await clearTimerWakeMark(env, computer.instance_id);
  }
  return status;
}

/**
 * The answer of a wake whose computer another request changed first: its state
 * when it is awake or that update still runs. Null when the other request
 * ended and left it asleep, so this wake goes on, from the row as it is now.
 */
async function wokenByAnother(env: CloudEnv, provider: CloudProvider, computer: ComputerRow): Promise<{ status: string; updated: boolean } | null> {
  const seen = await provider.getInstance(computer.instance_id).catch(() => null);
  if (seen && AWAKE_OR_WAKING_STATUSES.has(seen.status)) return { status: seen.status, updated: true };
  const row = await ownedComputer(env, computer.user_id, computer.instance_id);
  if (!row || isUpdateOrRollbackInFlight(row)) return { status: "updating", updated: true };
  // The provider gave no answer, and the row says it runs: a start or an update now would interrupt it.
  if (!seen && AWAKE_OR_WAKING_STATUSES.has(row.status)) return { status: row.status, updated: true };
  Object.assign(computer, row);
  return null;
}

/**
 * Puts a computer stranded on a failed update image back on the version before
 * (`rollbackFailedRestingUpdate`), as its wake. Null when it could not: the
 * wake goes on without it. A refusal that a later try can't change throws.
 */
async function goBackOnWake(
  env: CloudEnv,
  provider: CloudProvider,
  computer: ComputerRow,
  now: number,
  wakeReason: string,
  waitUntil?: CloudWaitUntil,
): Promise<{ status: string; updated: boolean } | null> {
  const rolled = await rollbackFailedRestingUpdate(env, provider, computer, now, { waitUntil });
  if (rolled.outcome === "already_in_flight") return await wokenByAnother(env, provider, computer);
  if (rolled.outcome === "rolled_back") {
    let status = rolled.status;
    if (!isMeteredStatus(status) && status !== "starting" && status !== "waking") {
      status = await finishRestingUpdateWake(env, provider, computer, now, wakeReason);
    }
    return { status, updated: true };
  }
  if (rolled.outcome === "rollback_failed") {
    const providerError = rolled.providerError;
    if (
      providerError
      && (providerError.code === "instance_suspended"
        || (providerError.status >= 400 && providerError.status < 500 && providerError.status !== 429))
    ) {
      throw providerError;
    }
    logCloud("cloud.wake_rollback_fallback", {
      instanceId: computer.instance_id,
      wakeReason,
      code: providerError?.code ?? "unknown",
    });
  }
  return null;
}

/**
 * Wakes a computer, updating a resting Linux computer to its channel's checked
 * automatic image (`auto_update_<channel>`) first when behind. Updating on
 * wake keeps computers current even if an older brain's idle updater could not
 * run, rides a free billing window until the boot report arrives, and falls
 * back to a normal wake on any provider update failure so wakes never break.
 * Macs update themselves on boot in `supervise.sh`.
 */
async function wakeOrUpdateComputer(
  env: CloudEnv,
  provider: CloudProvider,
  computer: ComputerRow,
  now: number,
  wakeReason: string,
  waitUntil?: CloudWaitUntil,
  wakeDetail: string | null = null,
): Promise<{ status: string; updated: boolean }> {
  // Written here, not only with the status: a wake that updates first is recorded as the update's.
  // Automated bot/remote wakes stamp `woke_at` via `noteTimerWake` so async Mac `start_watch` and
  // Linux `seen_by_tick` transitions preserve `cloud_timer_idle` instead of treating the wake as person use.
  const isAutomatedWake = wakeReason === "automated_message";
  if (isAutomatedWake) await noteTimerWake(env, computer, now);
  else if (wakeReason !== "timed_wake") await noteUsed(env, computer.instance_id);
  // Persist pending wake attribution before waking so async Linux `seen`/`seen_by_tick`, Mac `startMac` -> `mac.ready`,
  // and wake-update transitions all carry `wake_detail` onto `cloud_power_log`.
  if (wakeDetail) {
    await env.DB.prepare(`
      insert into cloud_wake_guards (instance_id, pending_wake_detail, updated_at)
      values (?, ?, ?)
      on conflict (instance_id) do update set pending_wake_detail = excluded.pending_wake_detail, updated_at = excluded.updated_at
    `).bind(computer.instance_id, wakeDetail, now).run().catch((error: unknown) => {
      reportCloudFailure("cloud.wake_detail_stash_failed", { instanceId: computer.instance_id, message: error instanceof Error ? error.message : "unknown" });
    });
  }
  const finishWake = async (result: { status: string; updated: boolean }) => {
    if (isAutomatedWake && isMeteredStatus(result.status)) await clearTimerWakeMark(env, computer.instance_id);
    return result;
  };
  try {
    // Already mid-update or mid-rollback: if coming up/running, don't issue a competing start;
    // if left asleep after the provider swapped the image, finish booting it.
    if (isUpdateOrRollbackInFlight(computer)) {
      if (AWAKE_OR_WAKING_STATUSES.has(computer.status)) {
        return await finishWake({ status: computer.status, updated: true });
      }
      if (computer.status === "sleeping" || computer.status === "stopped") {
        const status = await finishRestingUpdateWake(env, provider, computer, now, wakeReason);
        return await finishWake({ status, updated: true });
      }
    }
    const restingLinux = !isMacRow(computer) && (computer.status === "sleeping" || computer.status === "stopped");
    if (restingLinux) {
      let targets = await readUpdateTargets(env);
      await followAccountTrack(env, computer, now, { targets });
      // Stranded on a failed update image whose computer went to rest before rolling back:
      // roll it back to its compatible `previous_template` instead of booting the dead image again.
      // When that didn't work before, a newer channel image goes first, and going back is what a refusal of it leaves.
      const stranded = needsFailedUpdateRollbackOnWake(computer);
      const newerFirst = stranded && triesNewerImage(computer, targets, now);
      if (stranded && !newerFirst) {
        const back = await goBackOnWake(env, provider, computer, now, wakeReason, waitUntil);
        if (back) return await finishWake(back);
        // Not possible now (the disk, the cooldown, a passing refusal): a newer channel image can
        // still rescue it, else it wakes as it is. The settings can have changed while the provider answered.
        targets = await readUpdateTargets(env);
        await followAccountTrack(env, computer, now, { targets });
      }
      const target = automaticUpdateTarget(computer, targets, now);
      if (target) {
        let started: { status: string; templateVersion: string } | null = null;
        try {
          started = await startCloudUpdate(env, provider, computer, {
            reason: "wake",
            target,
            expectsReport: true,
            now,
            waitUntil,
            onFreeWindowClosed: (closedAt) => syncComputerPrice(env as GravityEnv, computer, closedAt),
          });
        } catch (error) {
          if (error instanceof CloudProviderError && error.code === "instance_suspended") throw error;
          if (error instanceof CloudUpdateInProgressError) {
            // Another concurrent wake already claimed the update: never issue a competing start while it runs.
            const other = await wokenByAnother(env, provider, computer);
            if (other) return await finishWake(other);
          }
          logCloud("cloud.wake_update_fallback", {
            instanceId: computer.instance_id,
            wakeReason,
            code: error instanceof CloudProviderError ? error.code : error instanceof CloudUpdateInProgressError ? "claimed_by_another" : "unknown",
          });
        }
        if (started) {
          let status = started.status;
          // Some providers swap the image while leaving a sleeping instance asleep:
          // start it right away outside the update fallback catch so a transient
          // start failure never degrades into an unmetered fallback wake.
          if (!isMeteredStatus(status) && status !== "starting" && status !== "waking") {
            status = await finishRestingUpdateWake(env, provider, computer, now, wakeReason);
          }
          return await finishWake({ status, updated: true });
        }
        if (newerFirst) {
          const back = await goBackOnWake(env, provider, computer, now, wakeReason, waitUntil);
          if (back) return await finishWake(back);
        }
      }
    }
    const status = await startInstanceResilient(provider, computer.instance_id, wakeReason);
    await recordStatus(env, computer, status, now, wakeReason, wakeDetail);
    return await finishWake({ status, updated: false });
  } catch (error) {
    if (isAutomatedWake) await clearTimerWakeMark(env, computer.instance_id);
    throw error;
  }
}

/** The create's tags: its request id (the client's, or a new one) and this server's environment, which no client sets. */
const withRequestId = (env: CloudEnv, metadata: Record<string, string>): { metadata: Record<string, string>; requestId: string } => {
  const requestId = metadata.ade_request_id || crypto.randomUUID();
  return { metadata: { ...metadata, ade_request_id: requestId, [CLOUD_ENV_METADATA]: cloudEnvironmentOf(env) }, requestId };
};

const onlyWakePorts = (ports: unknown): Array<{ port: number; label: string }> | null => {
  if (ports === undefined) return [];
  if (!Array.isArray(ports)) return null;
  const out: Array<{ port: number; label: string }> = [];
  for (const entry of ports) {
    const record = entry && typeof entry === "object" ? entry as Record<string, unknown> : null;
    if (record?.port !== WAKE_PORT) return null;
    out.push({ port: WAKE_PORT, label: shortText(record.label, 60) ?? "ADE wake" });
  }
  return out;
};

/** The size a create asks for (`askedSize`); an app before `shapeId` sends `type` and `resources`. */
function createSizeOf(body: Record<string, unknown>): CloudSize | null | undefined {
  const resources = body.resources && typeof body.resources === "object" ? body.resources as Record<string, unknown> : null;
  return askedSize({ shapeId: body.shapeId, type: body.type, cpu: resources?.cpu, memoryGb: resources?.memoryGb ?? resources?.memory, sizeId: body.sizeId });
}

async function handleCreate(request: Request, env: CloudEnv, userId: string, provider: CloudProvider, ctx: CloudRequestContext): Promise<Response> {
  const body = await readJson(request);
  if (!body) return badRequest(UNREADABLE_REQUEST_MESSAGE);
  // Pricing v3: the app makes a new lane's computer for a person's first message (`adProof`, as on `/start`).
  const raw = body.adProof && typeof body.adProof === "object" ? body.adProof as Record<string, unknown> : null;
  const ids = raw ? proofIds(raw.chatId, raw.messageId) : null;
  return createAnswerOf(await createComputer(env, userId, provider, { clientRequest: request, body, refuseLegacySize: true, ...(ids ? { adProof: { request, ...ids } } : {}) }, ctx));
}

/**
 * `createComputer` for a run nobody's request started (an automation's
 * webhook delivery, a scheduled run): the GitHub rules of the free plan are
 * settled first, as a launch's request settles them, so the hours check reads
 * a settled hold.
 */
export async function createComputerSettled(env: CloudEnv, userId: string, provider: CloudProvider, extras: CreateComputerExtras, ctx: CloudRequestContext): Promise<CreateComputerOutcome> {
  if (await isFreeAccountNetworkBlocked(env, userId, ctx.now)) return { kind: "refused", response: accountBlocked() };
  await settleFreePlanGithub(env, await loadAccount(env, userId, ctx.now), ctx);
  return createComputer(env, userId, provider, extras, ctx);
}

/**
 * The one way a computer is made (`POST /cloud/instances` and the server
 * launcher): the same replay, limits, reservation, billing and metadata.
 * `createAnswerOf` turns the outcome into the route's answer.
 */
export async function createComputer(env: CloudEnv, userId: string, provider: CloudProvider, extras: CreateComputerExtras, { now, waitUntil }: CloudRequestContext): Promise<CreateComputerOutcome> {
  const refused = (response: Response): CreateComputerOutcome => ({ kind: "refused", response });
  const { body } = extras;
  const size = createSizeOf(body);
  if (!size) return refused(badRequest("That size isn't one DAEX Cloud offers."));
  // A Mac comes only from the server launcher's Mac lane (it checked the switch): a bare create, a move or a copy can't make one.
  if (size.type === "mac" && !extras.mac) {
    return refused(await macReaches(env, userId)
      ? fail("mac_unsupported", CLOUD_MAC_UNSUPPORTED_SENTENCES.machine_launch, 409, { action: "machine_launch" })
      : badRequest("That size isn't one DAEX Cloud offers."));
  }
  const name = computerName(body.name) ?? "DAEX computer";
  const sentMetadata = clientMetadataOf(body.metadata);
  // Bot, runner, and copy provenance come from the server only, never raw create metadata.
  if (sentMetadata) delete sentMetadata.ade_copied_from;
  const clientMetadata = sentMetadata ? { ...sentMetadata, ...botMetadataOf(extras.bot), ...runnerMetadataOf(extras.runner as CloudRunnerFacts | null | undefined) } : null;
  const requestedEnv = stringMap(body.env, MAX_ENV_ENTRIES);
  const publicPorts = onlyWakePorts(body.publicPorts);
  if (!clientMetadata || !requestedEnv || !publicPorts) return refused(badRequest(UNREADABLE_REQUEST_MESSAGE));
  // The client's env is cut to `CLIENT_ENV`: no sign-in an older desktop
  // sends reaches the host, and a client can't name a launch or its join code
  // (the server's own entries). Only the dropped names are logged, never a value.
  const keptEnv: Record<string, string> = {};
  const droppedEnv: string[] = [];
  for (const [envName, value] of Object.entries(requestedEnv)) {
    const shape = Object.hasOwn(CLIENT_ENV, envName) ? CLIENT_ENV[envName as keyof typeof CLIENT_ENV] : null;
    if (shape?.test(value)) keptEnv[envName] = value;
    else droppedEnv.push(envName.slice(0, 64));
  }
  if (droppedEnv.length) logCloud("cloud.create_env_dropped", { userId, names: droppedEnv.sort() });
  const clientEnv = { ...keptEnv, ...extras.serverEnv };
  // The app's own update track, or the account's (`accountOnBeta`): the computer starts from that channel's image and follows it.
  const asked = body.channel === undefined ? "stable" : readUpdateChannel(body.channel);
  if (!asked) return refused(badRequest("That update channel isn't one DAEX knows."));

  // A repeat of a request this account made gets that computer, before any
  // limit: it is not a new computer, so hours or the computer limit can't refuse it.
  const repeatedId = clientMetadata.ade_request_id;
  if (repeatedId) {
    const replay = await replayAndFinish(env, provider, userId, repeatedId, now, waitUntil);
    if (replay) return replay;
  }
  // A move may still ask for a legacy full computer: apps in use move a 2 CPU, 4 GB or a 4 CPU, 32 GB computer to that very shape.
  const isMove = body.moveFromInstanceId !== undefined;
  const legacySize = extras.refuseLegacySize && !isMove ? legacyRefusal(null, size) : null;
  if (legacySize) return refused(legacySize);

  const [onBeta, targets, accountCtx] = await Promise.all([
    asked === "beta" ? Promise.resolve(true) : accountOnBeta(env, userId, now),
    readUpdateTargets(env),
    getAccountContext(env, userId, now),
  ]);
  const channel = onBeta ? "beta" : "stable";
  // A Mac has no image: its drive brings its own DAEX, so no Linux template is needed.
  const templateVersion = size.type === "mac" ? MAC_TEMPLATE_VERSION : channelTemplate(targets, channel);
  if (!templateVersion || (size.type === "mac" && !await templateDriveFor(env, { channel }))) {
    reportCloudFailure("cloud.create_refused_no_template_version", { userId, channel });
    return refused(fail("template_unset", CANT_MAKE_COMPUTER_MESSAGE, 503));
  }
  const { account, computers, outOfHoursFor, outOfHoursAt, noAdRoom, adDayFull } = accountCtx;
  // A deleted account, the owner's kill switch (a move replaces a computer, so it still runs) and the hourly limit.
  // Before its network's limits, so a refused request takes none of the network's room.
  const newWork = await newWorkRefusal(env, userId, isMove ? "move" : "create", now, waitUntil);
  if (newWork) return refused(newWork);
  const network = extras.clientRequest && (!isMove || size.tier !== "small") ? await unverifiedLimit(env, extras.clientRequest, account, "cloud_create", now, waitUntil) : null;
  if (network?.refusal) return refused(network.refusal);
  const soft = network?.soft ?? await tightUnverifiedCreates(env, account.user_id, now);
  const gateOpen = (await readCloudSettings(env)).free_github_gate === "open";
  const enforceClosedGate = isMove || clientMetadata.ade_made_by_agent === "automation" || isProduction(env) || account.unverified_admitted_at != null;
  if (isFreeGithubHeld(account) && (gateOpen || (enforceClosedGate && account.free_github_hold !== "no_github"))) {
    const hold = accountCtx.freeGithub ?? await freePlanGithubOf(env, account);
    return refused(fail("free_github_hold", hold.sentence ?? "This account's free plan is on hold.", 403));
  }
  if ((!isMove || size.tier !== "small") && await isUnverifiedFreeAccount(env, account)) {
    if (enforceClosedGate && !gateOpen) {
      return refused(fail("github_required", "Connect GitHub or add a card to start a new computer.", 403));
    }
    if (soft && (size.tier !== "small" || computers.length >= 1)) {
      captureCloudSafety(env, waitUntil, account.user_id, "unverified_ip_rate_limited", "cloud_create_soft", now, { operation: "cloud_create" });
      return refused(fail("unverified_ip_rate_limited", "Connect GitHub or add a card to use more than one Small computer.", 429));
    }
  }
  const action = isMove ? "move" : "create";
  const { metadata, requestId } = withRequestId(env, clientMetadata);
  const { track, refuse } = cloudActionTracker({ env, waitUntil, userId, plan: planIdOf(account), comp: isCompAccount(account), origin: computerActionOriginOf(clientMetadata), key: requestId, refusedAction: action, now });
  // An outside agent (ADE MCP) on the free plan: a create, a move and a new lane's launch alike.
  const outside = outsideAgentRefusal(account, isOutsideAgentMetadata(clientMetadata));
  if (outside) return refused(refuse(outside));
  // Pricing v3: a person's first message for it (never an agent's or an automation's) is its proof,
  // so it starts at the price with ads, and the hours check reads that price (Free's Small: 0).
  const firstProof = extras.adProof && !isMove && !clientMetadata.ade_made_by_agent ? extras.adProof : null;
  const first = firstProof ? await firstMessageRate(env as GravityEnv, account, size, firstProof, now, waitUntil) : null;
  const adRates = first?.rates ?? null;
  // Only the size being made: a Small computer never uses hours.
  const moveSource = isMove && typeof body.moveFromInstanceId === "string"
    ? computers.find((computer) => computer.instance_id === body.moveFromInstanceId) ?? null
    : null;
  const isUpstream = Boolean(moveSource?.upstream) || await isUpstreamTaskRef(env, userId, requestId, laneFactsOf(metadata).laneId);
  const empty = adRates ? outOfHoursAt(adRates.adMilli, size.type === "mac", isUpstream) : outOfHoursFor(size.multiplierMilli, size.type === "mac", isUpstream);
  // A Small at 0 credits whose first message lost the price with ads for want of room (`noAdRoom`) or to the
  // day's proofs (`adDayFull`) says which; any other refusal keeps its own words.
  const adPriceRefusal = async (refusal: Refused, why: "room" | "day" | null | undefined): Promise<Refused> => {
    if (!why || refusal.refusal !== "out_of_hours" || !isSmallShape(size)) return refusal;
    return why === "room" ? await noAdRoom("create", null) : adDayFull("create");
  };
  if (empty) {
    // A lane an agent or an automation starts: its own words (`agentLaneOutOfHours`), never "send a message".
    if (clientMetadata.ade_made_by_agent && empty.refusal === "out_of_hours" && isSmallShape(size)) {
      const said = await empty.response.clone().json().then((answer) => (answer as { error?: { message?: unknown } }).error?.message).catch(() => null);
      const freeUnderV3 = freeRuleCharges(account) && (await pricingV3Reaches(env as GravityEnv, userId, await pricingV3Mode(env as GravityEnv)));
      const own = typeof said === "string" ? agentLaneSentenceFor(said, freeUnderV3) : null;
      if (own) return refused(refuse({ response: fail("out_of_hours", own, 402), refusal: "out_of_hours" }));
    }
    return refused(refuse(await adPriceRefusal(empty, first?.noRoom ? "room" : first?.dayFull ? "day" : null)));
  }
  // The owner's cap limits free use only: a paid account is never refused here.
  if (await freeCapRefuses(env, account, now, waitUntil)) return refused(refuse({ response: cantMakeComputer(), refusal: "owner_limit" }));
  // An account over its plan gets no new computer, a move's included: a move whose source outlives it would add one.
  const over = overPlanLimits(env, account, computers, action);
  if (over) return refused(refuse(over));

  // A move carries the old computer's disk; a plain create starts at the smallest, or at its repository's setup disk.
  // A Mac's drive is its own fixed size (`CLOUD_MAC_SHAPE`), outside the plan's disk.
  // A head start (the setup disk, a snapshot) stays inside the room the Free plan has left, so it never refuses a create.
  const planDiskLimitGb = isMove || size.type === "mac" ? null : accountDiskLimitOf(account);
  const startsWithin = { diskMaxGb: planDiskLimitGb == null ? size.diskMaxGb : Math.min(size.diskMaxGb, planDiskLimitGb - await planDiskGb(env, userId)) };
  let diskGb = size.type === "mac" ? size.diskMaxGb : setupStartDiskGb(startsWithin, extras.setupDiskGb);
  let repoSnapshot = size.type !== "mac" && !isMove && extras.repoSnapshot && extras.repoSnapshot.diskGb <= startsWithin.diskMaxGb
    ? extras.repoSnapshot
    : null;
  if (repoSnapshot) {
    const snapshotDiskGb = snapshotStartDiskGb(startsWithin, repoSnapshot);
    if (snapshotDiskGb > diskGb) diskGb = snapshotDiskGb;
  }
  let recordedTemplateVersion = repoSnapshot ? repoSnapshot.baseTemplateVersion : templateVersion;
  let moveFromInstanceId: string | null = null;
  let replacesDisk = false;
  let lane = laneFactsOf(metadata);
  // A `bot` launch's bot; otherwise only the legacy CTO-home marker (`botFactsOf`), which names no bot id of its own.
  let bot: CloudBotFacts = extras.bot ? { botId: extras.bot.botId, projectOrigin: extras.bot.projectOrigin, legacyCto: false, launched: true } : botFactsOf(metadata);
  let runner: CloudRunnerFacts | null = (extras.runner as CloudRunnerFacts | null | undefined) ?? null;
  if (isMove) {
    const source = typeof body.moveFromInstanceId === "string" ? await ownedComputer(env, userId, body.moveFromInstanceId) : null;
    if (!source) return refused(notFound());
    // One move at a time per computer: a chain (A to B, then B to C) would leave both A and B out of the count.
    // A server move's own create (no `clientRequest`) is the live job on its source, checked when it started.
    if (extras.clientRequest) {
      const collision = await moveCollision(env, source, now);
      if (collision) return refused(collision);
    } else if (!await env.DB.prepare(`select 1 as free from cloud_computers c where c.instance_id = ? and ${notMovingSql("c")}`).bind(source.instance_id).first()) {
      return refused(fail("computer_busy", COMPUTER_IN_MOVE_MESSAGE, 409));
    }
    // An app's own copy to the other kind leaves a scout's chat and memory behind: the computer's own scout, or one the
    // person moved onto it, which only the account knows. The server's move takes them along.
    if (extras.clientRequest && source.type !== size.type) {
      const scouts = source.bot_id ? [source.bot_id] : await scoutsHomedOn(env, userId, { instanceId: source.instance_id, machineKey: source.machine_key }).catch(() => "unread" as const);
      if (scouts === "unread") return refused(fail("unavailable", `${BRAND.NAME} couldn't check which ${BRAND.BOTS_NOUN} live on this computer, so it can't move just now. Try again soon.`, 503));
      if (scouts?.length) return refused(botMoveRefusal());
    }
    // A computer the person picked to free for a cheaper plan goes; moving it would race the delete.
    if (readPlanCleanupChoiceIds(account).includes(source.instance_id)) {
      return refused(fail("computer_busy", "DAEX is freeing this computer for your plan, so it can't move now.", 409));
    }
    // Within one kind a move is a resize by another name.
    const legacy = source.type === size.type ? legacyRefusal(source, size) : null;
    if (legacy) return refused(legacy);
    // Smaller than the source's only for a server move, which checked that the files fit.
    diskGb = extras.moveDiskGb ?? source.disk_gb;
    moveFromInstanceId = source.instance_id;
    replacesDisk = source.type !== "mac";
    // The lane moves with its computer, even when the client's metadata left it out. So does its bot.
    lane = mergeLaneFacts(lane, laneFactsOfRow(source));
    if (source.bot_id) {
      bot = { botId: source.bot_id, projectOrigin: source.bot_project_origin ?? null, legacyCto: false, launched: await botLinkLaunched(env, source.instance_id) };
      // A launched one's own name goes on the new computer too. A CTO's from before Scouts carries its older mark (`make` in moves.ts).
      if (bot.launched) Object.assign(metadata, botMetadataOf({ botId: source.bot_id, projectOrigin: bot.projectOrigin }));
    }
    // A runner's ownership follows the move, with the next workspace generation.
    if (source.runner_chat_id || source.runner_lane_id) {
      runner = {
        chatId: source.runner_chat_id ?? "",
        laneId: source.runner_lane_id ?? null,
        projectOrigin: source.runner_project_origin ?? null,
        generation: (source.runner_generation ?? 1) + 1,
      };
      Object.assign(metadata, runnerMetadataOf(runner));
    }
    const tooBig = holdRefusal(source, size, diskGb);
    if (tooBig) return refused(refuse(tooBig));
  }
  // The adoption ends the lane's kept record, so the new computer is told where the lane's work was saved.
  // Read before the reservation: a read that fails leaves nothing behind.
  const kept = lane.laneId && !isMove
    ? await env.DB.prepare("select former_machine_key as machine_key from cloud_lanes_without_computer where user_id = ? and lane_id = ?").bind(userId, lane.laneId).first<{ machine_key: string | null }>()
    : null;
  if (kept?.machine_key) metadata[CLOUD_KEPT_LANE_MACHINE_KEY_METADATA] = kept.machine_key;
  // The computer limit is checked in the reservation's own write (a move's count leaves its source out).
  const adPrice = adRates && firstProof ? { rates: adRates, proof: { chatId: firstProof.chatId, messageId: firstProof.messageId } } : null;
  const reserve = () => reserveComputer(env, account, { soft, size, diskGb, moveFromInstanceId, replacesDisk, serverMove: isMove && !extras.clientRequest, name, requestId, templateVersion: recordedTemplateVersion, channel, lane, bot, runner, adPrice, now });
  let reservation = await reserve();
  if (!reservation.ok && "refusal" in reservation && reservation.refusal === "plan_disk" && !isMove && diskGb > DISK_ON_CREATE_GB) {
    // Another request took some of the room since it was read: no head start, rather than no computer.
    diskGb = DISK_ON_CREATE_GB;
    repoSnapshot = null;
    recordedTemplateVersion = templateVersion;
    reservation = await reserve();
  }
  if (!reservation.ok) {
    if ("replay" in reservation) return await replayAndFinish(env, provider, userId, requestId, now, waitUntil) ?? { kind: "in_progress" };
    return refused(reservation.refusal ? refuse({ response: reservation.response, refusal: reservation.refusal }) : reservation.response);
  }
  if (reservation.adPriceTaken) {
    // Another create took the message, or the last room for a window-opening message, first: this one is at the
    // full price, and its hours are checked at it. A Small that lost the last room (or met the day's proofs) says so, as above.
    const fullEmpty = outOfHoursFor(size.multiplierMilli, size.type === "mac", isUpstream);
    if (fullEmpty) {
      await releasePending(env, reservation.pendingId);
      return refused(refuse(await adPriceRefusal(fullEmpty, reservation.adPriceTaken === true ? null : reservation.adPriceTaken)));
    }
  }

  try {
    let usedSnapshot = Boolean(repoSnapshot);
    let instance: CloudInstance | null = null;
    let createEnv = repoSnapshot ? clientEnv : withoutSnapshotEnv(clientEnv);
    if (repoSnapshot) {
      try {
        instance = await provider.createInstance({
          template: repoSnapshot.snapshotName,
          name,
          type: size.type,
          ...(repoSnapshot.region ? { region: repoSnapshot.region } : {}),
          resources: { cpu: size.cpu, memory: size.memoryGb, disk: diskGb },
          ...(Object.keys(clientEnv).length ? { env: clientEnv } : {}),
          metadata: { ...metadata, [CLOUD_REPO_SNAPSHOT_METADATA]: "1" },
          ...(publicPorts.length ? { publicPorts } : {}),
        });
      } catch (snapError) {
        if (!(snapError instanceof CloudProviderError) || (snapError.code !== "not_found" && snapError.code !== "invalid_request" && snapError.code !== TRY_AGAIN_CODE)) {
          throw snapError;
        }
        logCloud("cloud.repo_snapshot_create_fallback", { userId, snapshotId: repoSnapshot.id, code: snapError.code });
        if (snapError.code === "not_found") {
          await markSnapshotMissing(env, userId, repoSnapshot.id, now).catch((err) => {
            logCloud("cloud.repo_snapshot_mark_missing_failed", {
              snapshotId: repoSnapshot.id,
              error: err instanceof Error ? err.message.slice(0, 160) : String(err).slice(0, 160),
            });
          });
        }
        usedSnapshot = false;
        recordedTemplateVersion = templateVersion;
        createEnv = withoutSnapshotEnv(clientEnv);
        if (recordedTemplateVersion !== repoSnapshot.baseTemplateVersion) {
          await env.DB.prepare("update cloud_computers set template_version = ? where instance_id = ?")
            .bind(recordedTemplateVersion, reservation.pendingId).run().catch((err) => {
              logCloud("cloud.repo_snapshot_fallback_template_update_failed", {
                pendingId: reservation.pendingId,
                error: err instanceof Error ? err.message.slice(0, 160) : String(err).slice(0, 160),
              });
            });
        }
      }
    }
    instance ??= await provider.createInstance({
      template: templateVersion,
      name,
      type: size.type,
      resources: { cpu: size.cpu, memory: size.memoryGb, disk: diskGb },
      ...(Object.keys(createEnv).length ? { env: createEnv } : {}),
      metadata,
      ...(publicPorts.length ? { publicPorts } : {}),
    });
    // Billed disk only once the provider made it (a move's source stays out while the move runs).
    // The adoption also ends the lane's row in "Lanes without a computer", in this one batch.
    const adoptedAt = Date.now();
    const [adopted] = await env.DB.batch([
      ...adoptionStatements(env, {
        pendingId: reservation.pendingId,
        instance,
        machineKey: metadata.ade_machine_key ?? null,
        now: adoptedAt,
        reason: "create",
        snapshotId: usedSnapshot ? repoSnapshot?.id : undefined,
      }),
      diskDayStatement(env, account, now),
      ...(extras.onMade?.(instance) ?? []),
    ]);
    // A block that landed while the provider made it (a launch mid-create), an outside agent's work, its first message.
    await finishMadeComputer(env, provider, userId, instance, Date.now(), { hadAdFirstProof: Boolean(adPrice && !reservation.adPriceTaken), waitUntil });
    const cloudSnapshot = cloudSnapshotModeOf({
      usedSnapshot,
      snapshotEligible: Boolean(extras.snapshotEligible),
      isMac: size.type === "mac",
    });
    if (adopted?.meta.changes === 1) track({ action, tier: tierOf(size), ...(action === "create" ? { cloudSnapshot } : {}) });
    return { kind: "made", instance, answer: withUpdateFacts(instance, { channel, template_version: recordedTemplateVersion, update_state: null, update_reason: null, update_started_at: null, updated_at: null, update_error: null, provider: size.type === "mac" ? "nomac" : null }, targets) };
  } catch (error) {
    if (isOriginTimeoutError(error)) {
      // Cloudflare in front of Agent 37 cuts synchronous creates at ~120 s with
      // HTTP 524 even while the VM finishes provisioning seconds later. Probe
      // once for immediate adoption; otherwise keep the `pending:` reservation
      // and answer `create_in_progress` (409) so desktop, iOS, and web clients
      // keep following the same launch instead of creating a duplicate VM.
      const replayed = await replayAndFinish(env, provider, userId, requestId, Date.now(), waitUntil).catch((probeError) => {
        logCloud("cloud.create_origin_timeout_probe_failed", {
          userId,
          requestId,
          code: probeError instanceof CloudProviderError ? probeError.code : probeError instanceof Error ? probeError.name : "unknown",
        });
        return null;
      });
      if (replayed?.kind === "replayed") return replayed;
      logCloud("cloud.create_origin_timeout_in_progress", { userId, requestId, code: error.code, status: error.status });
      return { kind: "in_progress" };
    }
    if (providerMadeNothing(error)) await releasePending(env, reservation.pendingId);
    if (error instanceof CloudProviderError && (error.code === "not_found" || error.code === "invalid_request")) {
      reportCloudFailure("cloud.create_refused_template", { userId, templateVersion, code: error.code });
      return refused(fail("template_unavailable", CANT_MAKE_COMPUTER_MESSAGE, 503));
    }
    throw error;
  }
}

/** A copy's size, disk and room on the account, worked out once its rules said yes (`planFork`). */
type ForkPlan = {
  soft: boolean;
  account: AccountRow;
  size: CloudSize;
  diskGb: number;
  track: ReturnType<typeof cloudActionTracker>["track"];
  refuse: ReturnType<typeof cloudActionTracker>["refuse"];
};

/**
 * A copy's rules (the owner's switch, outside agents, hours, the computer
 * limit, size, disk), for the copy
 * route and the server copy (`copies.ts`) alike, so a server copy is refused
 * at its start for exactly what would refuse its fork.
 */
async function planFork(
  env: CloudEnv,
  computer: ComputerRow,
  body: Record<string, unknown>,
  metadataIn: Record<string, string>,
  { now, waitUntil }: CloudRequestContext,
  clientRequest?: Request,
): Promise<{ ok: true; plan: ForkPlan } | { ok: false; response: Response }> {
  const no = (response: Response) => ({ ok: false as const, response });
  const { account, computers, freeGithub, outOfHoursFor } = await getAccountContext(env, computer.user_id, now);
  const { track, refuse } = cloudActionTracker({
    env, waitUntil, userId: computer.user_id, plan: planIdOf(account), comp: isCompAccount(account), origin: computerActionOriginOf(metadataIn), key: computer.instance_id, refusedAction: "copy", now,
  });
  const newWork = await newWorkRefusal(env, computer.user_id, "copy", now, waitUntil);
  if (newWork) return no(newWork);
  const outside = outsideAgentRefusal(account, isOutsideAgentMetadata(metadataIn));
  if (outside) return no(refuse(outside));
  const resources = body.resources && typeof body.resources === "object" ? body.resources as Record<string, unknown> : null;
  const asked = body.shapeId != null ? askedSize({ shapeId: body.shapeId })
    : resources ? cloudSizeFor(computer.type, resources.cpu ?? computer.cpu, resources.memoryGb ?? resources.memory ?? computer.memory_gb)
    : body.sizeId != null ? askedSize({ sizeId: body.sizeId })
    : cloudSizeFor(computer.type, computer.cpu, computer.memory_gb);
  // A copy is its original's kind.
  const size = asked?.type === computer.type ? asked : null;
  if (!size) return no(badRequest("That size isn't one DAEX Cloud offers."));
  const legacy = legacyRefusal(computer, size);
  if (legacy) return no(legacy);
  const network = clientRequest ? await unverifiedLimit(env, clientRequest, account, "cloud_create", now, waitUntil) : null;
  if (network?.refusal) return no(network.refusal);
  // A queued copy runs without its original HTTP request. Recheck the
  // account's recorded network limits before reserving the computer.
  const soft = network?.soft ?? await tightUnverifiedCreates(env, account.user_id, now);
  const gateOpen = (await readCloudSettings(env)).free_github_gate === "open";
  const enforceClosedGate = isProduction(env) || account.unverified_admitted_at != null;
  if (isFreeGithubHeld(account) && (gateOpen || (enforceClosedGate && account.free_github_hold !== "no_github"))) {
    const hold = freeGithub ?? await freePlanGithubOf(env, account);
    return no(fail("free_github_hold", hold.sentence ?? "This account's free plan is on hold.", 403));
  }
  if (await isUnverifiedFreeAccount(env, account)) {
    if (enforceClosedGate && !gateOpen) {
      return no(fail("github_required", "Connect GitHub or add a card to start a new computer.", 403));
    }
    if (soft && (size.tier !== "small" || computers.length >= 1)) {
      return no(fail("unverified_ip_rate_limited", "Connect GitHub or add a card to use more than one Small computer.", 429));
    }
  }
  // Only the copy's own size: a Small copy never uses hours.
  // A copy receives a fresh identity outside `cloud_upstream_tasks`, so it meters against regular credits.
  const empty = outOfHoursFor(size.multiplierMilli, false, false);
  if (empty) return no(refuse(empty));
  if (await freeCapRefuses(env, account, now, waitUntil)) return no(refuse({ response: cantMakeComputer(), refusal: "owner_limit" }));
  const over = overPlanLimits(env, account, computers);
  if (over) return no(refuse(over));
  // A copy adds a computer: refused at the limit now (the reservation checks again in its own write).
  const atLimit = await computerLimitCheck(env, account, now);
  if (atLimit) return no(refuse(atLimit));

  const requestedDisk = typeof resources?.disk === "number" ? resources.disk : computer.disk_gb;
  if (!Number.isInteger(requestedDisk)) return no(badRequest("That disk size isn't valid."));
  if (requestedDisk < computer.disk_gb) return no(badRequest("A copy's disk can't be smaller than the original's."));
  if (requestedDisk !== computer.disk_gb && requestedDisk % DISK_STEP_GB !== 0) return no(badDiskStep());
  // A copy holds the whole disk of its original, one over today's cap too; it never starts any bigger than that.
  const tooBig = (requestedDisk === computer.disk_gb ? holdRefusal(computer, size, requestedDisk) : growRefusal(size, requestedDisk))
    ?? (size.type === "mac" ? null : await planDiskRefusal(env, account, requestedDisk));
  if (tooBig) return no(refuse(tooBig));
  return { ok: true, plan: { account, size, soft, diskGb: requestedDisk, track, refuse } };
}

/** Why a copy of `computer` with this fork body would be refused now, or null when it may go ahead (the server copy's start). */
export async function forkRefusal(env: CloudEnv, computer: ComputerRow, body: Record<string, unknown>, ctx: CloudRequestContext, clientRequest?: Request): Promise<Response | null> {
  const metadataIn = clientMetadataOf(body.metadata);
  if (!metadataIn) return badRequest(UNREADABLE_REQUEST_MESSAGE);
  const planned = await planFork(env, computer, body, metadataIn, ctx, clientRequest);
  return planned.ok ? null : planned.response;
}

/**
 * The one way a computer is copied (`POST /cloud/instances/:id/fork` and the
 * server copy): the same replay, rules, reservation, billing and metadata as
 * a create. `extras.onMade`'s statements land in the fork's adoption batch.
 */
export async function forkComputer(env: CloudEnv, computer: ComputerRow, provider: CloudProvider, extras: Pick<CreateComputerExtras, "body" | "onMade" | "clientRequest">, ctx: CloudRequestContext): Promise<CreateComputerOutcome> {
  const refused = (response: Response): CreateComputerOutcome => ({ kind: "refused", response });
  const { body } = extras;
  const { now } = ctx;
  const metadataIn = clientMetadataOf(body.metadata);
  if (!metadataIn) return refused(badRequest(UNREADABLE_REQUEST_MESSAGE));
  // A repeat of a copy this account asked for gets that computer, before any
  // limit, as a repeated create does.
  if (metadataIn.ade_request_id) {
    const replay = await replayAndFinish(env, provider, computer.user_id, metadataIn.ade_request_id, now, ctx.waitUntil);
    if (replay) return replay;
  }
  const planned = await planFork(env, computer, body, metadataIn, ctx, extras.clientRequest);
  if (!planned.ok) return refused(planned.response);
  const { account, size, diskGb, track, refuse } = planned.plan;

  const { metadata: taggedMetadata, requestId } = withRequestId(env, metadataIn);
  const metadata: Record<string, string> = { ...taggedMetadata, ade_copied_from: computer.instance_id };
  const name = computerName(body.name);
  const reservation = await reserveComputer(env, account, {
    size,
    soft: planned.plan.soft,
    diskGb,
    moveFromInstanceId: null,
    name: name ?? computer.name,
    requestId,
    templateVersion: computer.template_version,
    // A copy follows its original's channel.
    channel: channelOfComputer(computer),
    lane: laneFactsOf(metadata),
    now,
  });
  if (!reservation.ok) {
    if ("replay" in reservation) return await replayAndFinish(env, provider, computer.user_id, requestId, now, ctx.waitUntil) ?? { kind: "in_progress" };
    return refused(reservation.refusal ? refuse({ response: reservation.response, refusal: reservation.refusal }) : reservation.response);
  }
  try {
    const instance = await provider.forkInstance(computer.instance_id, {
      ...(name ? { name } : {}),
      resources: { cpu: size.cpu, memory: size.memoryGb, disk: diskGb },
      metadata,
    });
    const [adopted] = await env.DB.batch([
      ...adoptionStatements(env, { pendingId: reservation.pendingId, instance, machineKey: metadata.ade_machine_key ?? null, now: Date.now(), reason: "copy" }),
      diskDayStatement(env, account, now),
      ...(extras.onMade?.(instance) ?? []),
    ]);
    await finishMadeComputer(env, provider, computer.user_id, instance, Date.now(), { waitUntil: ctx.waitUntil });
    if (adopted?.meta.changes === 1) track({ action: "copy", tier: tierOf(size) });
    return { kind: "made", instance, answer: instance };
  } catch (error) {
    if (providerMadeNothing(error)) await releasePending(env, reservation.pendingId);
    throw error;
  }
}

/** `forkComputer` for a step nobody's request runs (the minute cron's server copy): the free plan's GitHub rules are settled first, as `createComputerSettled` does. */
export async function forkComputerSettled(env: CloudEnv, computer: ComputerRow, provider: CloudProvider, extras: Pick<CreateComputerExtras, "body" | "onMade" | "clientRequest">, ctx: CloudRequestContext): Promise<CreateComputerOutcome> {
  if (await isFreeAccountNetworkBlocked(env, computer.user_id, ctx.now)) return { kind: "refused", response: accountBlocked() };
  await settleFreePlanGithub(env, await loadAccount(env, computer.user_id, ctx.now), ctx);
  return forkComputer(env, computer, provider, extras, ctx);
}

async function handleFork(request: Request, env: CloudEnv, computer: ComputerRow, provider: CloudProvider, ctx: CloudRequestContext): Promise<Response> {
  const body = await readJson(request);
  if (!body) return badRequest(UNREADABLE_REQUEST_MESSAGE);
  return createAnswerOf(await forkComputer(env, computer, provider, { body, clientRequest: request }, ctx));
}

/**
 * A resize on an awake computer. The provider refuses a resize (like a
 * restart or a restore) of a sleeping one with `invalid_request`, so a
 * sleeping computer is woken first, under the same rules as any wake (hours,
 * at the new size's rate), and the wake is recorded so its time is metered. The row
 * can be a minute behind the provider: a refusal on a computer the row calls
 * awake reads the provider once, and wakes and asks again if it sleeps.
 *
 * Here and not on each client: every resize (a person's size change, `ade
 * cloud resize`, the dashboard, a computer's own disk grow) comes through this
 * route, and only the server knows the wake rules and the meter.
 */
async function resizeAwake(
  env: CloudEnv,
  computer: ComputerRow,
  provider: CloudProvider,
  resize: { cpu: number; memory: number; disk?: number },
  now: number,
  /** The rate it runs at after the resize: the wake is held to the new size's hours rule. */
  multiplierMilli: number,
  /** False for a computer that resizes itself: on Free its timers' clock stays (`timerIdle.ts`). */
  person: boolean,
): Promise<{ status: string } | { blocked: Refused } | { refused: Response }> {
  const wake = async (): Promise<{ blocked: Refused } | { refused: Response } | null> => {
    const { blocked } = await wakeBlocker(env, computer, now, multiplierMilli);
    if (blocked) return { blocked };
    const capped = await awakeRoom(env, { ...computer, status: "sleeping" }, now);
    if (capped) return { blocked: capped };
    // As every wake: it is use, and a delete that holds the computer refuses it in the same write.
    const deleting = await idleUseRefusal(env, { ...computer, status: "sleeping" }, now, person);
    if (deleting) return { refused: deleting };
    const status = await provider.startInstance(computer.instance_id, "resize");
    await recordStatus(env, computer, status, now, person ? "resize" : "auto_resize");
    return null;
  };
  let woken = false;
  if (computer.status === "sleeping") {
    const stopped = await wake();
    if (stopped) return stopped;
    woken = true;
  } else if (isRestingStatus(computer.status)) {
    // A resize can start a stopped one: use, never while a delete holds it. Refused by the provider, its
    // backup mark stays off until its next rest: put back, it could let a delete past a Start running beside this.
    const deleting = await idleUseRefusal(env, computer, now, person);
    if (deleting) return { refused: deleting };
  }
  try {
    return { status: await provider.resizeInstance(computer.instance_id, resize) };
  } catch (error) {
    if (woken || !(error instanceof CloudProviderError && error.code === "invalid_request")) throw error;
    const live = await provider.getInstance(computer.instance_id).catch(() => null);
    if (live?.status !== "sleeping") throw error;
    // The row said awake; the provider says asleep. Take its word for the meter too.
    // The provider gives no time it fell asleep, so the stretch up to now is
    // metered: at most the row's lag (about a minute), accepted.
    if (computer.status !== "sleeping") await recordStatus(env, computer, "sleeping", now, "resize");
    const stopped = await wake();
    if (stopped) return stopped;
    return { status: await provider.resizeInstance(computer.instance_id, resize) };
  }
}

async function handleResize(request: Request, env: CloudEnv, computer: ComputerRow, provider: CloudProvider, { now, waitUntil }: CloudRequestContext): Promise<Response> {
  const body = await readJson(request);
  if (!body) return badRequest(UNREADABLE_REQUEST_MESSAGE);
  const { account, outOfHoursFor, smallFree } = await getAccountContext(env, computer.user_id, now);
  // The computer's own disk grower says so (`auto`), and an outside agent (`mcp`); anything else is a person or their agent.
  const origin: CloudActionOrigin = body.origin === "auto" ? "system" : body.origin === "mcp" ? "agent" : "person";
  const refusedAction: CloudRefusedAction = body.disk !== undefined ? "grow" : "tier_change";
  const { track, refuse } = cloudActionTracker({ env, waitUntil, userId: computer.user_id, plan: planIdOf(account), comp: isCompAccount(account), origin, key: computer.instance_id, refusedAction, now });
  // An outside agent on the free plan: a resize may wake an asleep computer, as a start would.
  const outside = outsideAgentRefusal(account, body.origin === "mcp");
  if (outside) return refuse(outside);
  const memory = body.memoryGb ?? body.memory;
  const size = body.shapeId != null ? askedSize({ shapeId: body.shapeId })
    : body.sizeId != null && body.cpu == null && memory == null ? askedSize({ sizeId: body.sizeId })
    : cloudSizeFor(body.type ?? computer.type, body.cpu ?? computer.cpu, memory ?? computer.memory_gb);
  if (!size) return badRequest("That size isn't one DAEX Cloud offers.");
  if (size.type !== computer.type) return badRequest("A resize keeps the computer's kind. Move it to change between standard and full.");
  const shapeChanges = size.cpu !== computer.cpu || size.memoryGb !== computer.memory_gb;
  // A resize restarts the computer, which would cut a copy that runs on it: a person's, an agent's and its own
  // disk grow alike. A move that only waits for the agents (up to a day) lets a grow through: they still need the disk,
  // and the move makes nothing while the grow runs (`make`). Read here; asked again by the write that takes the computer.
  const jobOptions = { waitingMoveOk: !shapeChanges && body.disk !== undefined };
  const freeOfJobs = notInJobSql("cloud_computers", jobOptions);
  const inJob = async (): Promise<Response | null> => {
    const busy = await computerJobBusy(env, computer.instance_id, jobOptions);
    return busy ? fail("computer_busy", busy, 409) : null;
  };
  const jobbed = await inJob();
  if (jobbed) return jobbed;
  // An update waits for its computer's boot report, which this restart would cut: the update would then be rolled back.
  const updating = () => fail("update_in_progress", new CloudUpdateInProgressError().message, 409);
  if (isUpdateOrRollbackInFlight(computer)) return updating();
  const legacy = legacyRefusal(computer, size);
  if (legacy) return legacy;
  const limited = await tierChangeRefusal(env, account, size, { now, waitUntil }, request);
  if (limited) return limited;
  // The size it runs at after: at 0 hours a resize to Small (or a Small's disk grow) goes ahead, one to a bigger size doesn't.
  const empty = outOfHoursFor(size.multiplierMilli, false, Boolean(computer.upstream));
  if (empty) return refuse(empty);

  if (body.disk !== undefined && (typeof body.disk !== "number" || !Number.isInteger(body.disk))) return badRequest("That disk size isn't valid.");
  // The provider's size, not the row's: a grow whose answer was lost leaves the row ahead, and a retry must still ask for it.
  const currentDisk = body.disk === undefined ? computer.disk_gb : (await provider.getInstance(computer.instance_id)).resources?.disk ?? computer.disk_gb;
  let nextDisk = currentDisk;
  if (typeof body.disk === "number") {
    if (body.disk < currentDisk) return badRequest("A computer's disk can only grow.");
    nextDisk = body.disk;
  }
  // A server launch's setup moving its own computer up a size (`CLOUD_AUTO_SIZE_STEPS`): only the
  // computer's own brain sends it, only for a launch whose size was ADE's default, and each step once.
  // The launch and the repository are recorded with the resize itself, never for a refused one.
  let launchStatements: D1PreparedStatement[] = [];
  if (body.launchId !== undefined) {
    if (typeof body.launchId !== "string" || origin !== "system" || body.disk !== undefined) {
      return badRequest("That size change isn't valid.");
    }
    const check = await launchAutoSizeCheck(env, computer, body.launchId.trim().toLowerCase(), size, now);
    if (!check.ok) return fail("size_kept", cloudAutoSizeRefusalSentence(check.reason, check.step), 409, { reason: check.reason });
    launchStatements = check.statements;
  }
  if (nextDisk !== currentDisk) {
    if (nextDisk % DISK_STEP_GB !== 0) return badDiskStep();
    const tooBig = growRefusal(size, nextDisk);
    if (tooBig) return refuse(tooBig);
    // A disk grow restarts the computer, so only the computer can say it's safe.
    if (isMeteredStatus(computer.status) && body.computerIdle !== true) {
      return fail("computer_busy", "A disk can only grow while the computer is idle.", 409);
    }
    // Already this size on the row: a retry, whose room is already held.
    if (nextDisk !== computer.disk_gb && await freeCapRefuses(env, account, now, waitUntil)) return refuse({ response: cantGrowDisk(), refusal: "owner_limit" });
  } else {
    // A disk never shrinks, so a smaller size must still hold it.
    const tooBig = shapeChanges ? holdRefusal(computer, size, currentDisk) : null;
    if (tooBig) return refuse(tooBig);
  }
  // Taken in one write, as the claim of a grow and of a size change alike: a move, an update or a delete that began since
  // the read above refuses it, and one that begins from here on is refused by it (a person's own delete goes over it).
  // One resize runs at a time: another waits for this one's end, or tries again over it once it ended with no answer. A
  // request that died is settled by `cron.ts`.
  const before = { diskGb: computer.disk_gb, reservedAt: computer.disk_reserved_at ?? null, confirmedGb: computer.disk_confirmed_gb ?? null };
  // Not under a bigger unanswered grow this one follows: a refusal gives that one's disk back (`releaseReservation`).
  const claimedDisk = nextDisk === currentDisk ? before.diskGb : Math.max(nextDisk, before.diskGb);
  // Not a retry of a grow already on the row: its room is held.
  const addsDisk = nextDisk !== currentDisk && nextDisk > before.diskGb;
  const diskGuard = addsDisk ? planDiskGuard(account, nextDisk, computer.instance_id) : { sql: "", binds: [] };
  const claimed = await env.DB.prepare(`
    update cloud_computers set disk_gb = ?, disk_reserved_at = ?, disk_confirmed_gb = coalesce(disk_confirmed_gb, disk_gb)
    where instance_id = ? and deleted_at is null and disk_gb = ? and disk_reserved_at is ? and ${notDeletingSql("cloud_computers")} and ${notUpdatingSql("cloud_computers")} and ${freeOfJobs}
      and (disk_reserved_at is null or exists (select 1 from cloud_power_log pl
        where pl.instance_id = cloud_computers.instance_id and pl.action = '${RESIZE_UNANSWERED_ACTION}' and pl.created_at = cloud_computers.disk_reserved_at))
      ${diskGuard.sql}
  `).bind(claimedDisk, now, computer.instance_id, before.diskGb, before.reservedAt, deleteClaimCutoff(now), ...diskGuard.binds).run();
  if (claimed.meta.changes !== 1) {
    const since = await ownedComputer(env, computer.user_id, computer.instance_id);
    if (!since) return notFound();
    if ((since.idle_deleting_at ?? 0) >= deleteClaimCutoff(now)) return computerDeleting(since);
    const busy = await inJob();
    if (busy) return busy;
    if (isUpdateOrRollbackInFlight(since)) return updating();
    // Before the resize on its way: waiting for that one makes no room.
    const overDisk = addsDisk ? await planDiskRefusal(env, account, nextDisk, computer.instance_id) : null;
    if (overDisk) return refuse(overDisk);
    return since.disk_reserved_at != null ? fail("computer_busy", COMPUTER_RESIZING_MESSAGE, 409) : diskChanged();
  }

  const resize: { cpu: number; memory: number; disk?: number } = { cpu: size.cpu, memory: size.memoryGb };
  if (nextDisk !== currentDisk) resize.disk = nextDisk;
  /** Nothing was resized: the row reads as before this claim, with the unanswered one it followed (`cron.ts` settles that). */
  const releaseReservation = async (): Promise<void> => {
    await env.DB.prepare("update cloud_computers set disk_gb = ?, disk_reserved_at = ?, disk_confirmed_gb = ? where instance_id = ? and disk_reserved_at = ?")
      .bind(before.diskGb, before.reservedAt, before.confirmedGb, computer.instance_id, now).run();
  };
  // A size change says nothing about an unanswered disk grow it followed: that grow's claim comes back. Any other done resize leaves none.
  const after = nextDisk !== currentDisk ? { diskGb: nextDisk, reservedAt: null, confirmedGb: null }
    : before.confirmedGb != null && before.confirmedGb !== before.diskGb ? before
    : { ...before, reservedAt: null, confirmedGb: null };
  // The provider call and every write after it run to the end even when the
  // caller goes away. A resize the computer asks for itself (a disk grow, a
  // setup's move up a size) restarts that computer within seconds, which drops
  // its request, and Cloudflare cancels a request's unfinished work when its
  // client disconnects: the size, the hours stretch and the launch record were
  // then never written, and the computer ran Medium billed as a Small.
  const finish = (async (): Promise<Response> => {
    let status: string;
    try {
      const awake = await resizeAwake(env, computer, provider, resize, now, size.multiplierMilli, origin !== "system");
      if ("blocked" in awake) {
        await releaseReservation();
        return refuse(awake.blocked);
      }
      if ("refused" in awake) {
        await releaseReservation();
        return awake.refused;
      }
      status = awake.status;
    } catch (error) {
      // An answer that was lost may still resize it: held until a retry, or until the provider's list settles it (`cron.ts`).
      if (providerMadeNothing(error)) await releaseReservation();
      else await powerLogStatement(env, computer, RESIZE_UNANSWERED_ACTION, "resize", now).run()
        .catch((logError: unknown) => reportCloudFailure("cloud.resize_unanswered_unsaved", { instanceId: computer.instance_id, message: logError instanceof Error ? logError.message : "unknown" }));
      throw error;
    }
    const statements: D1PreparedStatement[] = [];
    // The time so far is charged at the old size; the new size starts its own stretch here.
    const rate = rateMilliFor(size, smallFree);
    if (rate !== computer.multiplier_milli && computer.awake_since != null && computer.awake_since <= now) {
      statements.push(...restartStretchStatements(env, computer, now));
    }
    computer.multiplier_milli = rate;
    // A new size or a bigger disk is use, on a computer that rests too: its idle days count again from now
    // (a warning from before no longer holds, `idleStateOf`), so a grow never makes it due at once.
    computer.last_awake_at = now;
    statements.push(
      // Its own claim ends with it, so a confirmed grow counts as billed disk from here. The tick may have settled that
      // claim first; when another resize runs since, the size is that one's to write.
      // Off any ad price (`ad_full_milli`): Pricing v3 puts the new size on its price right after.
      env.DB.prepare(`update cloud_computers set cpu = ?, memory_gb = ?, multiplier_milli = ?, last_awake_at = ?, ad_full_milli = null,
          disk_gb = case when disk_reserved_at is null then max(disk_gb, ?) else ? end,
          disk_confirmed_gb = case when disk_reserved_at is null then null else ? end,
          disk_reserved_at = case when disk_reserved_at is null then null else ? end
        where instance_id = ? and (disk_reserved_at is null or disk_reserved_at = ?)`)
        .bind(size.cpu, size.memoryGb, rate, now, nextDisk, after.diskGb, after.confirmedGb, after.reservedAt, computer.instance_id, now),
      ...statusChangeStatements(env, computer, status, now, origin === "system" ? "auto_resize" : "resize"),
      ...launchStatements,
      // Off a Free computer's timers' clock too (`timerIdle.ts`), unless the computer grew itself.
      ...(origin === "system" ? [] : [usedStatement(env, computer.instance_id)]),
    );
    // The bigger disk is billed only now that the provider made it; a refused grow gave its room back above.
    if (nextDisk !== currentDisk) statements.push(diskDayStatement(env, account, now));
    await env.DB.batch(statements);
    computer.ad_full_milli = null;
    await syncComputerPrice(env as GravityEnv, computer, now);
    // The computer's own grow during a launch's setup: the next launch of that repository starts at this disk.
    // Best effort, after the grow is recorded, so it can never undo or block one.
    if (nextDisk !== currentDisk && origin === "system") await rememberLaunchSetupDisk(env, computer, nextDisk, now);
    if (shapeChanges) track({ action: "tier_change", tier: tierOf(size) });
    if (nextDisk !== currentDisk) track({ action: "grow", tier: tierOf(size) });
    return json({ status });
  })();
  // A caller that is still here gets the error below and the router reports it;
  // one that went away (the restarting computer) leaves only this log line.
  waitUntil?.(finish.then(() => undefined, (error: unknown) => {
    logCloud("cloud.resize_finish_failed", { instanceId: computer.instance_id, error: error instanceof Error ? error.message : String(error) });
  }));
  return await finish;
}

const PREPARE_FOR_SLEEP_COMMAND = commandWith(CLOUD_COMPUTER_COMMANDS.prepareForSleep);
/** The 20 s prepare, the wait for ADE to answer, and room for the exec itself. */
const PREPARE_FOR_SLEEP_TIMEOUT_MS = 60_000;

/**
 * The computer's freeze holds 30 s after its prepare answered
 * (`CLOUD_SLEEP_FREEZE_AFTER_PREPARE_MS`). A sleep that lands later than this
 * may come after the freeze ended, so the save does not count.
 */
const SLEEP_MARK_WITHIN_MS = 20_000;

/** What the person's Sleep prepare did: the backup report the computer may rest with, whether new work is frozen on it, and when it answered. */
type SleepPrepare = { reportId: string | null; frozen: boolean; answeredAt: number };

/**
 * The person's Sleep of an awake computer: its ADE first stops the running
 * turns and saves the chats, then saves the lanes' backups in the time left
 * (`prepare-stop --for-sleep`). A sleep freezes the computer, so a turn it
 * cuts would else read Done in its saved copy while it sleeps; now it reads
 * Stopped. Best effort: the sleep goes ahead whatever the prepare says. A
 * computer that is not awake is not woken.
 *
 * The report counts only when the computer also froze new work from the
 * start of the prepare until the sleep (`frozen`). Without the freeze, a
 * turn that starts after the lanes' backups could write files the backup
 * does not have, and a move from the saved copy would then delete them. An
 * older ADE ignores `--for-sleep` and does not freeze: its computer sleeps,
 * but not saved.
 */
async function prepareForPersonSleep(provider: CloudProvider, computer: ComputerRow): Promise<SleepPrepare> {
  try {
    const instance = await provider.getInstance(computer.instance_id);
    if (!isMeteredStatus(instance.status)) return { reportId: null, frozen: false, answeredAt: Date.now() };
    const result = await provider.exec(computer.instance_id, PREPARE_FOR_SLEEP_COMMAND, PREPARE_FOR_SLEEP_TIMEOUT_MS);
    const read = result.exitCode === 0 ? readResult(result.stdout) : null;
    const frozen = read?.frozen === true;
    const reportId = frozen ? prepareStopBackupReportId(result.stdout) : null;
    logCloud("cloud.sleep_prepared", { instanceId: computer.instance_id, exitCode: result.exitCode, backups: reportId != null, frozen });
    return { reportId, frozen, answeredAt: Date.now() };
  } catch (error) {
    logCloud("cloud.sleep_prepare_failed", { instanceId: computer.instance_id, code: error instanceof CloudProviderError ? error.code : "unknown" });
    return { reportId: null, frozen: false, answeredAt: Date.now() };
  }
}

async function handleSleepLike(env: CloudEnv, computer: ComputerRow, provider: CloudProvider, now: number, reason: string, backupReportId: string | null = null): Promise<Response> {
  const { blocked } = await wakeBlocker(env, computer, now);
  // Only the person's Sleep: the computer's own idle sleep comes when nothing runs, with its own save.
  const person = reason === "user";
  const prepare: SleepPrepare = person ? await prepareForPersonSleep(provider, computer) : { reportId: backupReportId, frozen: false, answeredAt: Date.now() };
  try {
    // While wakes are refused a sleeping computer would still wake on any request, so it stops instead.
    const status = blocked ? await provider.stopInstance(computer.instance_id, reason) : await provider.sleepInstance(computer.instance_id, reason);
    // The person's Sleep: only while the computer's freeze still held when it slept.
    const inFreeze = !person || Date.now() - prepare.answeredAt <= SLEEP_MARK_WITHIN_MS;
    if (person) await noteUsed(env, computer.instance_id);
    await recordStatus(env, computer, status, now, reason);
    // After the status write: a cleanup may delete it with no wake only once it rests with current backups.
    if (prepare.reportId && inFreeze) await markRestedWithBackups(env, computer.instance_id, prepare.reportId, now);
    return json({ status });
  } catch (error) {
    // The computer stays awake: it takes new work again now, not when its freeze runs out.
    if (prepare.frozen) await unfreezeComputer(env, provider, computer.instance_id);
    if (error instanceof CloudProviderError && error.status === 400) return json({ status: computer.status });
    throw error;
  }
}

/**
 * The drain right after a wake. A pause of a few seconds looks like none to the brain, whose freeze would hold the
 * message to its limit. `sleptAt`, a time the computer was asleep, ends that sleep's freeze only: a Sleep or a delete
 * that starts after this wake keeps its own.
 */
const drainAfterWake = (provider: CloudProvider, instanceId: string, sleptAt: number) =>
  provider.exec(instanceId, `${CLOUD_COMPUTER_COMMANDS.drainMessages} --slept-at=${sleptAt}`, DRAIN_EXEC_TIMEOUT_MS);

/** How often, and how many times, a wake right after a sleep reads whether the provider has the computer asleep yet. */
const REWAKE_STATE_WAIT_MS = 2_000;
const REWAKE_STATE_TRIES = 8;
/** A row that rests for less than this can name a computer still on its way down (its time is the start of the sleep's request). */
const JUST_RESTED_MS = 2 * 60_000;

/**
 * The provider's status of a computer that just went to rest, once it is down: a start before that answers for one
 * still on its way there, which then sleeps with the work it was started for. `running`: it did not go down.
 */
async function settledStatus(provider: CloudProvider, instanceId: string): Promise<string | null> {
  for (let tries = 1; ; tries += 1) {
    const seen = await provider.getInstance(instanceId).then((instance) => instance.status, () => null);
    if (seen !== "running" || tries >= REWAKE_STATE_TRIES) return seen;
    await new Promise((resolve) => setTimeout(resolve, REWAKE_STATE_WAIT_MS));
  }
}

/**
 * After the computer's own idle sleep, or the person's Sleep: a message queued
 * for it during the sleep (`queuedDuringSleep`) found the computer still
 * running, so the queue only asked it to drain, and its freeze refused that.
 * The server wakes it again, once for that message: a real wake (a `wake`
 * row, the idle count starts over), and its brain drains the queue at the
 * wake. On Linux the start waits until the provider has the computer asleep,
 * so it never answers for a computer still on its way down; one that never
 * gets there did not sleep, and its brain drains when its freeze lifts. A
 * Mac's stop saves its drive first: the start is a new session, which
 * `startMac` holds until the save is done (the tick starts it), and the new
 * session's brain drains at its start.
 */
async function rewakeForQueuedMessage(env: CloudEnv, computer: ComputerRow, provider: CloudProvider, now: number, options: { personSleep?: boolean } = {}): Promise<void> {
  const messageId = await queuedDuringSleep(env, computer, now, options);
  if (!messageId) return;
  const current = await ownedComputer(env, computer.user_id, computer.instance_id);
  // Still running per the server (the provider refused the sleep), on its way up for someone else, or deleted meanwhile:
  // the brain drains it.
  if (!current || (current.status !== "sleeping" && current.status !== "stopped")) return;
  // Written first: a failure below never wakes it twice for the same message.
  await powerLogStatement(env, current, IDLE_REWOKEN_ACTION, messageId, now).run();
  logCloud("cloud.idle_sleep_rewoken", { instanceId: current.instance_id, messageId });
  const { blocked } = await wakeBlocker(env, current, now);
  if (blocked) {
    logCloud("cloud.idle_sleep_rewake_refused", { instanceId: current.instance_id, refusal: blocked.refusal });
    return;
  }
  const mac = isMacRow(current);
  if (!mac) {
    const seen = await settledStatus(provider, current.instance_id);
    // Someone else wakes it already: one start is enough. That wake may not say that the computer slept.
    if (seen === "starting" || seen === "waking") {
      await drainAfterWake(provider, current.instance_id, Date.now()).catch(() => undefined);
      return;
    }
    if (seen === "running") {
      // It never went down: it did not sleep, and its brain drains the queue when its freeze lifts.
      logCloud("cloud.idle_sleep_rewake_still_running", { instanceId: current.instance_id });
      return;
    }
  }
  const sleptAt = Date.now();
  const woken = await wakeOrUpdateComputer(env, provider, current, now, IDLE_REWOKEN_ACTION, undefined, "server:user_message:idle_rewoken");
  // The brain drains at the wake too; this covers an image whose brain doesn't.
  // When an image update started on wake, the freshly booted brain drains on start.
  if (mac || woken.updated) return;
  await drainAfterWake(provider, current.instance_id, sleptAt);
}

/** Puts a computer to rest (`handleSleepLike`), then `rewakeForQueuedMessage`: only when this call is what put it to rest. */
async function sleepThenRewake(
  env: CloudEnv,
  computer: ComputerRow,
  provider: CloudProvider,
  { now, waitUntil }: Pick<CloudRequestContext, "now" | "waitUntil">,
  reason: "user" | "idle_request",
  backupReportId: string | null = null,
): Promise<Response> {
  const before = computer.status;
  const slept = await handleSleepLike(env, computer, provider, now, reason, backupReportId);
  // The status write above changes the row; a refused sleep leaves it.
  if (computer.status === before || isMeteredStatus(computer.status)) return slept;
  const rewake = rewakeForQueuedMessage(env, computer, provider, now, { personSleep: reason === "user" }).catch((error: unknown) => {
    reportCloudFailure("cloud.idle_sleep_rewake_failed", { instanceId: computer.instance_id, message: error instanceof Error ? error.message : "unknown" });
  });
  if (waitUntil) waitUntil(rewake);
  else await rewake;
  return slept;
}

/**
 * Wakes one owned computer under the standard wake policy: optional account
 * block and signed-out checks, `wakeBlocker` (+ Pricing v3 `proveWakeMessage`
 * when a person provides `adProof`), `awakeRoom` (with wait), `idleUseRefusal`,
 * and `wakeOrUpdateComputer`. Returns `{ status }` on success or a refusal `Response`.
 */
/** Records genuine human computer activity: advances `last_active_at` and clears wake-thrash & timed-wake streaks/cooldowns. */
function humanComputerActivityStatements(env: CloudEnv, instanceId: string, now: number): D1PreparedStatement[] {
  return [
    env.DB.prepare("update cloud_computers set last_active_at = max(coalesce(last_active_at, 0), ?) where instance_id = ? and deleted_at is null")
      .bind(now, instanceId),
    env.DB.prepare(`
      insert into cloud_wake_guards (instance_id, guard_active_at, zero_work_wake_streak, wake_guard_until, timed_wake_streak, timed_wake_streak_active_at, timed_wake_window_start, timed_wake_last_at, updated_at)
      values (?, ?, 0, null, 0, null, null, null, ?)
      on conflict (instance_id) do update set
        guard_active_at = max(coalesce(cloud_wake_guards.guard_active_at, 0), excluded.guard_active_at),
        zero_work_wake_streak = 0, wake_guard_until = null,
        timed_wake_streak = 0, timed_wake_streak_active_at = null, timed_wake_window_start = null, timed_wake_last_at = null,
        updated_at = excluded.updated_at
    `).bind(instanceId, now, now),
  ];
}

async function wakeOwnedComputer(
  request: Request,
  env: CloudEnv,
  computer: ComputerRow,
  provider: CloudProvider,
  { now, waitUntil }: CloudRequestContext,
  options: {
    reason: string;
    adProof?: { chatId?: unknown; messageId?: unknown } | null;
    /** Who is waking it: `"mcp"` refuses on free plans; `"bot"` skips person ad-proof and tracks refusals as `"agent"`. */
    caller?: "person" | "mcp" | "bot";
    /** Check account block and signed-out status here (used when the route has not checked them already). */
    checkAccountAndSignIn?: boolean;
    /** Explicit user-initiated message or manual Start click: bypasses and resets the zero-work wake-thrash guard. */
    explicitHumanWake?: boolean;
    /** Sanitized `surface:reason:action` attribution persisted to `cloud_power_log.wake_detail`. */
    wakeDetail?: string | null;
    /** Only this fixed category may accompany a blocked wake report. */
    wakeRequestClass?: "machine_call" | "user_command" | "agent_work" | "unattributed_start" | "bot_launch" | "other";
  },
): Promise<{ status: string } | Response> {
  if (options.checkAccountAndSignIn) {
    const accountBlock = await blockedNow(env, computer.user_id);
    if (accountBlock) return accountBlock;
    if (await wakesForNothing(env, computer)) return fail("computer_unavailable", CLOUD_COMPUTER_SIGNED_OUT_REFUSAL, 409);
  }
  const caller = options.caller ?? "person";
  // Zero-work auto-wake thrash guard (Linux + Mac): explicit human messages/manual starts (including
  // person-initiated scout launches carrying `adProof`) always pass and reset streaks; repeated
  // automated/background wakes with 0 work across 3+ idle cycles are held back cleanly.
  const explicitHumanWake = options.explicitHumanWake === true || (caller === "person" && options.adProof != null);
  if (!explicitHumanWake && isRestingStatus(computer.status)) {
    const guard = await env.DB.prepare("select zero_work_wake_streak, wake_guard_until from cloud_wake_guards where instance_id = ?")
      .bind(computer.instance_id).first<{ zero_work_wake_streak: number | null; wake_guard_until: number | null }>()
      .catch((error: unknown) => {
        reportCloudFailure("cloud.wake_guard_read_failed", { instanceId: computer.instance_id, message: error instanceof Error ? error.message : "unknown" });
        return null;
      });
    if (guard?.wake_guard_until != null && now < guard.wake_guard_until) {
      const retryAfterSec = Math.max(1, Math.ceil((guard.wake_guard_until - now) / 1000));
      const streak = guard.zero_work_wake_streak ?? 0;
      const wakeDetail = options.wakeDetail ?? null;
      await powerLogStatement(env, computer, "wake_blocked_thrash", options.reason, now, wakeDetail).run().catch((error: unknown) => {
        reportCloudFailure("cloud.wake_blocked_log_failed", { instanceId: computer.instance_id, message: error instanceof Error ? error.message : "unknown" });
      });
      logCloud("cloud.wake_blocked_thrash", { instanceId: computer.instance_id, streak, wakeDetail, retryAfterSec });
      if (streak === 3 || streak === 6) {
        reportCloudFailure("cloud.wake_blocked_thrash", {
          instanceId: computer.instance_id, streak, wakeDetail: wakeDetail ?? "none", retryAfterSec,
        }, "cloud", { wakeRequestClass: options.wakeRequestClass ?? "other" });
      }
      const refused = fail(
        "cloud_wake_thrash_guard",
        "This computer slept repeatedly without active work. Send a message or click Start to wake it.",
        429,
        { retryAfterSec },
      );
      const headers = new Headers(refused.headers);
      headers.set("retry-after", String(retryAfterSec));
      return new Response(refused.body, { status: refused.status, headers });
    }
  }
  let { account, blocked } = await wakeBlocker(env, computer, now);
  // `caller: "mcp"`: an outside agent waking the computer for work, refused on the free plan.
  const outside = outsideAgentRefusal(account, caller === "mcp");
  // Pricing v3: a person's message wakes it (`adProof`): at 0 credits that message is its proof first,
  // so a Small on Free with ads on wakes at the price with ads (`adProof.ts`).
  if (blocked?.refusal === "out_of_hours" && !outside && caller === "person" && options.adProof) {
    const proof = await proveWakeMessage(env as GravityEnv, request, account, computer, options.adProof.chatId, options.adProof.messageId, now, waitUntil);
    ({ account, blocked } = await wakeAfterProof(env, computer, now, proof));
  }
  const { refuse } = cloudActionTracker({
    env,
    waitUntil,
    userId: computer.user_id,
    plan: planIdOf(account),
    comp: isCompAccount(account),
    origin: outside || caller === "bot" ? "agent" : "person",
    key: computer.instance_id,
    refusedAction: "wake",
    now,
  });
  // Every wake is use, so none goes through at 0 hours (a Small computer's does). The lanes' work reads from their backups with no wake.
  if (outside || blocked) return refuse((outside ?? blocked)!);
  // At the awake cap, a wake waits a few seconds for another computer to sleep before it says so.
  const capped = await awakeRoom(env, computer, now, AWAKE_CAP_WAIT_MS);
  if (capped) return refuse(capped);
  // Before the provider is asked: an idle cleanup in flight sees this start before its delete.
  const refused = await idleUseRefusal(env, computer, now);
  if (refused) return refused;
  if (explicitHumanWake) {
    await env.DB.batch(humanComputerActivityStatements(env, computer.instance_id, now)).catch((error: unknown) => {
      reportCloudFailure("cloud.wake_guard_reset_failed", { instanceId: computer.instance_id, message: error instanceof Error ? error.message : "unknown" });
    });
    computer.last_active_at = Math.max(computer.last_active_at ?? 0, now);
  }
  try {
    const { status } = await wakeOrUpdateComputer(env, provider, computer, now, options.reason, waitUntil, options.wakeDetail ?? null);
    return { status };
  } catch (error) {
    // The provider holds a computer whose plan payment failed: the server's sentence (CONTRACTS 5), not the provider's.
    if (error instanceof CloudProviderError && error.code === "instance_suspended") return fail("plan_past_due", CLOUD_PLAN_PAST_DUE_SENTENCE, 402);
    throw error;
  }
}

async function handleStart(request: Request, env: CloudEnv, computer: ComputerRow, provider: CloudProvider, ctx: CloudRequestContext): Promise<Response> {
  const body = await readJson(request);
  if (!body) return badRequest(UNREADABLE_REQUEST_MESSAGE);
  const adProof = body.adProof && typeof body.adProof === "object" ? body.adProof as Record<string, unknown> : null;
  const wakeReason = typeof body.wakeReason === "string" ? body.wakeReason.trim() : null;
  const machineCall = body.cause === "machine_call";
  // Classify before sanitizing. Removing punctuation could turn an unknown reason into a known one.
  const wakeRequestClass = machineCall ? "machine_call"
    : !wakeReason ? (body.origin === "mcp" ? "agent_work" : "unattributed_start")
    : wakeReason === "user_command" || wakeReason === "agent_work" ? wakeReason : "other";
  const wakeDetail = sanitizeWakeDetail({ surface: body.clientSurface, reason: wakeReason, action: body.wakeAction });
  const explicitHumanWake = adProof != null
    || (!machineCall && (wakeReason === "user_message" || wakeReason === "manual_wake" || wakeReason === "user_button"));
  // `cause: "machine_call"`: DAEX started it for a `--machine` call (an agent's or a CLI command's), not a person's Start;
  // the power log says so. It changes nothing else about the start.
  const result = await wakeOwnedComputer(request, env, computer, provider, ctx, {
    reason: machineCall ? "machine_call" : "user",
    wakeRequestClass,
    adProof,
    caller: body.origin === "mcp" ? "mcp" : "person",
    explicitHumanWake,
    wakeDetail,
  });
  return result instanceof Response ? result : json(result);
}

/**
 * A wake never brings a lost sign-in back, so it would only use credits:
 * refused for a resting computer that lost it (`computerSignIn.ts`). "Sign in
 * again" is what wakes one.
 */
async function wakesForNothing(env: CloudEnv, computer: ComputerRow): Promise<boolean> {
  return isRestingStatus(computer.status) && await isSignedOut(env, computer.instance_id);
}

/**
 * "Sign in again" on a computer that lost its DAEX sign-in (`computerSignIn.ts`),
 * one step for each request: the client asks again until `done`. A resting
 * computer wakes first, by the rules of a person's start. Only the first
 * request wakes it: `started` marks the ones after it, so a computer that
 * went back to rest meanwhile (the person's own Sleep) stays there.
 */
async function handleSignIn(request: Request, env: CloudEnv, computer: ComputerRow, provider: CloudProvider, ctx: CloudRequestContext): Promise<Response> {
  // Its launch, move or copy signs it in: a second code would end the first. Before a wake, which uses credits.
  const settingUp = await env.DB.prepare("select 1 as busy from cloud_launches where instance_id = ? and state in ('making', 'joining', 'needs_approval', 'retrying') limit 1")
    .bind(computer.instance_id).first();
  if (settingUp || (await computersInJobs(env)).has(computer.instance_id)) {
    return fail("computer_busy", "This computer is still being set up, moved or copied. Try again when that is done.", 409);
  }
  if (computer.status === "running") {
    // The row can still say `running` after the provider put it to sleep, and a command would wake it past the checks of a start.
    const live = await provider.getInstance(computer.instance_id).catch(() => null);
    if (live && isRestingStatus(live.status)) await recordStatus(env, computer, live.status, ctx.now, "seen_by_tick");
  }
  if (isRestingStatus(computer.status)) {
    if ((await readJson(request.clone() as Request))?.started === true) return fail("computer_asleep", "It stopped before it signed in. Try again.", 409);
    // "Sign in again" is an explicit human recovery action; never block it on the zero-work wake-thrash guard.
    const started = await wakeOwnedComputer(request, env, computer, provider, ctx, {
      reason: "user",
      caller: "person",
      explicitHumanWake: true,
      wakeDetail: "server:sign_in",
    });
    return started instanceof Response ? started : json({ state: "waking" } satisfies CloudComputerSignInAnswer);
  }
  const refused = await idleUseRefusal(env, computer, ctx.now);
  if (refused) return refused;
  if (computer.status !== "running") return json({ state: "waking" } satisfies CloudComputerSignInAnswer);
  const answer = await signInComputer(env, provider, computer, ctx.now);
  return answer ? json(answer) : fail("sign_in_failed", "This computer didn't take its new sign-in. Try again in a moment.", 503);
}

/** A person's Sleep or Stop while a server move copies the computer's files: it would cut the copy, and leave its DAEX paused after the undo. */
async function restRefusal(env: CloudEnv, computer: ComputerRow): Promise<Response | null> {
  const moving = await serverJobHolds(env, computer.instance_id, "move");
  return moving ? fail("computer_busy", moving, 409) : null;
}

async function handleStop(env: CloudEnv, computer: ComputerRow, provider: CloudProvider, now: number): Promise<Response> {
  const moving = await restRefusal(env, computer);
  if (moving) return moving;
  const status = await provider.stopInstance(computer.instance_id, "user");
  // A person's Stop is use, also of a computer a timer woke.
  await noteUsed(env, computer.instance_id);
  await recordStatus(env, computer, status, now, "user");
  return json({ status });
}

/** How long the computer's own update waits for the provider before it answers `started` anyway. */
const IDLE_UPDATE_ANSWER_WAIT_MS = 8_000;

/**
 * Moves the computer to its channel's image (`updates.ts`). A person's update
 * (no reason, or `manual`) always runs; the computer's own (`idle`) runs only
 * while it is running and says it is idle, and only when it is behind the
 * image a passed check allowed.
 */
async function handleUpdate(request: Request, env: CloudEnv, computer: ComputerRow, provider: CloudProvider, { now, waitUntil }: CloudRequestContext): Promise<Response> {
  const body = await readJson(request);
  if (!body) return badRequest(UNREADABLE_REQUEST_MESSAGE);
  const reason = body.reason === undefined || body.reason === "manual" ? "manual" : body.reason === "idle" ? "idle" : null;
  if (!reason) return badRequest("That update reason isn't one DAEX Cloud knows.");
  const targets = await readUpdateTargets(env);
  await followAccountTrack(env, computer, now, { targets, waitUntil });
  const channel = channelOfComputer(computer);
  let templateVersion: string | null;
  if (reason === "idle") {
    // It restarts the computer, so only the computer can say it's safe.
    if (body.computerIdle !== true || computer.status !== "running") {
      return fail("computer_busy", "A computer updates itself only while it's idle.", 409);
    }
    templateVersion = automaticUpdateTarget(computer, targets, now);
    if (!templateVersion) return json({ status: computer.status, templateVersion: computer.template_version, started: false });
  } else {
    templateVersion = channelTemplate(targets, channel);
  }
  if (!templateVersion) {
    reportCloudFailure("cloud.update_refused_no_template_version", { userId: computer.user_id, instanceId: computer.instance_id, channel });
    return fail("template_unset", CANT_MAKE_COMPUTER_MESSAGE, 503);
  }
  if (isUpdateOrRollbackInFlight(computer)) return fail("update_in_progress", new CloudUpdateInProgressError().message, 409);
  // It restarts the computer, as a resize does: never while a move, a job, a resize or a delete works on it. Its own write asks again (`startCloudUpdate`).
  const heldRefusal = async (): Promise<Response | null> => {
    const held = await jobStartRefusal(env, computer.instance_id, now);
    if (!held) return null;
    return held.code === "computer_deleting" ? computerDeleting(computer) : fail(held.code, held.message, 409);
  };
  const held = await heldRefusal();
  if (held) return held;
  const { blocked } = await wakeBlocker(env, computer, now);
  if (blocked) return blocked.response;
  // An update wakes a sleeping computer, so it counts toward the awake cap like any wake.
  const capped = await awakeRoom(env, computer, now);
  if (capped) return capped.response;
  if (reason === "manual") {
    // It is use, as every wake: an idle cleanup in flight sees it before its delete. A resting computer keeps its saved rest
    // until the update boots it: from the update's own claim on, every delete waits for it.
    const refused = await idleMarkRefusal(env, computer, now);
    if (refused) return refused;
  }
  try {
    // Saved with the update: whether this image sends a boot report decides its rollback, whatever the channel says later.
    const expectsReport = automaticTemplate(targets, channel) === templateVersion;
    if (reason === "idle" && waitUntil) {
      // The computer asking is the one the update restarts: its link drops
      // mid-request, which can cancel this request. The update runs on its
      // own (its power log and free window are written before the provider
      // is asked, `startCloudUpdate`). The answer waits a few seconds for the
      // provider: a quick refusal reaches the computer, which then sleeps as
      // usual; still waiting, the computer only needs to know it started.
      const update = startCloudUpdate(env, provider, computer, {
        reason,
        target: templateVersion,
        expectsReport,
        now,
        waitUntil,
        onFreeWindowClosed: (closedAt) => syncComputerPrice(env as GravityEnv, computer, closedAt),
      });
      waitUntil(update.then(
        () => undefined,
        (error: unknown) => {
          if (error instanceof CloudUpdateInProgressError) return;
          reportCloudFailure("cloud.idle_update_failed", { instanceId: computer.instance_id, code: error instanceof CloudProviderError ? error.code : "unknown" });
        },
      ));
      let timer: ReturnType<typeof setTimeout> | undefined;
      const settled = await Promise.race([
        update.then(
          (started) => ({ kind: "started" as const, started }),
          (error: unknown) => ({ kind: "failed" as const, error }),
        ),
        new Promise<{ kind: "pending" }>((resolve) => { timer = setTimeout(() => resolve({ kind: "pending" }), IDLE_UPDATE_ANSWER_WAIT_MS); }),
      ]);
      clearTimeout(timer);
      if (settled.kind === "failed") throw settled.error;
      if (settled.kind === "started") return json({ ...settled.started, started: true });
      return json({ status: "updating", templateVersion, started: true });
    }
    const started = await startCloudUpdate(env, provider, computer, {
      reason,
      target: templateVersion,
      expectsReport,
      now,
      waitUntil,
      onFreeWindowClosed: (closedAt) => syncComputerPrice(env as GravityEnv, computer, closedAt),
    });
    return json({ ...started, started: true });
  } catch (error) {
    if (!(error instanceof CloudUpdateInProgressError)) throw error;
    // Another update got in first, or something else that works on the computer did.
    return await heldRefusal() ?? fail("update_in_progress", error.message, 409);
  }
}

/** A failed launch's computer someone used: the sweeps keep it (`launchComputerInUse`), with its `request_id`. */
async function keptByFailedLaunch(env: CloudEnv, computer: ComputerRow): Promise<boolean> {
  const row = await env.DB.prepare(`
    select 1 as kept from cloud_launches where instance_id = ? and user_id = ? and state = 'failed'
      and (computer_used_at is not null or sign_in_used_at is not null) limit 1
  `).bind(computer.instance_id, computer.user_id).first<{ kept: number }>();
  return row != null;
}

async function handleDelete(request: Request, env: CloudEnv, computer: ComputerRow, provider: CloudProvider, context: CloudRequestContext): Promise<Response> {
  const body = await readJson(request);
  if (!body) return badRequest(UNREADABLE_REQUEST_MESSAGE);
  // Goes on when the caller goes away, but Cloudflare ends it 30 seconds later, and a save can take minutes. What was
  // asked is written down with the claim, so the minute tick finishes it, or says that it didn't happen (`deleteAsks.ts`).
  const finish = deleteComputerAsAsked(env, computer, provider, body, context);
  context.waitUntil?.(finish.then(() => undefined, (error: unknown) => {
    logCloud("cloud.delete_finish_failed", { instanceId: computer.instance_id, error: error instanceof Error ? error.message : String(error) });
  }));
  return await finish;
}

/** Has a computer do what clients changed on its sessions now. Only one that is on: an edit never wakes one. */
async function tellOfEdits(provider: CloudProvider, computer: Pick<ComputerRow, "instance_id" | "status" | "idle_claimed_at">): Promise<void> {
  if (computer.status !== "running" || computer.idle_claimed_at != null) return;
  // The provider's word: a command wakes a computer that fell asleep since the row was written.
  if (!isMeteredStatus((await provider.getInstance(computer.instance_id)).status)) return;
  await provider.exec(computer.instance_id, CLOUD_COMPUTER_COMMANDS.drainMessages, DRAIN_EXEC_TIMEOUT_MS);
}

/**
 * After an app's own size change, what clients changed on the old computer's sessions is the new one's to do
 * (`handOverEditsOfLeftComputer`, or the close of the old one). It is on with its projects open, and reads its edits at
 * a start or a wake only. Not lost when this fails: its next wake does them.
 */
async function tellNewComputerOfEdits(env: CloudEnv, provider: CloudProvider, old: ComputerRow, waitUntil?: CloudWaitUntil): Promise<void> {
  const tell = async () => {
    const target = await env.DB.prepare(`
      select t.* from cloud_computers t
      where t.user_id = ?2 and t.deleted_at is null and t.mac_delete_after_save_at is null
        and (t.moving_from = ?1 or t.instance_id in (select target_instance_id from cloud_computer_moves where source_instance_id = ?1 and user_id = ?2))
        and exists (select 1 from cloud_session_edits e where e.user_id = ?2 and e.machine_key = t.machine_key)
      order by t.created_at desc limit 1
    `).bind(old.instance_id, old.user_id).first<ComputerRow>();
    if (target) await tellOfEdits(provider, target);
  };
  const told = tell().catch((error: unknown) =>
    logCloud("cloud.moved_edits_nudge_failed", { userId: old.user_id, instanceId: old.instance_id, message: error instanceof Error ? error.message : "unknown" }));
  if (waitUntil) waitUntil(told);
  else await told;
}

/**
 * An app's own size change can't delete the old computer, so both go on (`moveHere`, `cloudMachineCopy.ts`; a server's
 * move does the same in `keepSource`). The app asks for that delete only once the new one has the files, so what
 * clients changed meanwhile is the new one's to do.
 */
async function handOverEditsOfLeftComputer(env: CloudEnv, computer: ComputerRow): Promise<void> {
  try {
    const target = await env.DB.prepare(`
      select instance_id, machine_key from cloud_computers
      where user_id = ? and moving_from = ? and deleted_at is null and mac_delete_after_save_at is null
        and machine_key is not null and instance_id not like 'pending:%'
      order by created_at desc limit 1
    `).bind(computer.user_id, computer.instance_id).first<{ instance_id: string; machine_key: string }>();
    if (!target || !computer.machine_key || target.machine_key === computer.machine_key) return;
    await env.DB.batch(movePendingEditsStatements(env, { userId: computer.user_id, fromMachineKey: computer.machine_key, toMachineKey: target.machine_key, besideInstanceId: target.instance_id }));
  } catch (error) {
    reportCloudFailure("cloud.left_computer_edits_failed", { instanceId: computer.instance_id, message: error instanceof Error ? error.message : "unknown" });
  }
}

/**
 * The gate's refusal as an answer. `savedOnly`: a delete that never saves (`onlyIfSaved`, `onlyIfRestedAt`), whose
 * clients wake the computer and try again on the codes they know.
 */
function refusedDelete({ code, reason, unsaved }: DeleteRefusal, { savedOnly, checked, user, asks }: { savedOnly: boolean; checked: boolean; user: boolean; asks: boolean }): Response {
  if (code === "computer_deleting") return fail(code, "This lane is being deleted.", 409);
  if (unsaved && (user || !savedOnly)) {
    // Older apps cannot ask the person about deleting without a copy. A confirmed save still works on every version.
    const needsCloudUpdate = reason === CLOUD_SAVE_FILES_LEFT_SENTENCE || reason === CLOUD_SAVE_ADE_TOO_OLD_SENTENCE;
    if (user && !asks) {
      const next = needsCloudUpdate ? "Then open the lane once so its Cloud computer can update too." : reason;
      return fail(CLOUD_WORK_NOT_SAVED_CODE, `Update DAEX before deleting this lane. ${next}`, 409);
    }
    const why = needsCloudUpdate ? "Open this lane once to update DAEX on its Cloud computer, then try again." : reason;
    return fail(CLOUD_WORK_NOT_SAVED_CODE, asks ? why : `${why} Nothing was deleted. To delete the lane without a saved copy, update DAEX and delete it again.`, 409);
  }
  if (!savedOnly) return fail(code, reason, 409);
  return fail(code === BACKUP_INCOMPLETE_CODE || (code === WORK_CHANGED_CODE && !checked) ? BACKUP_NOT_CURRENT_CODE : code, reason, 409);
}

/**
 * `DELETE /cloud/instances/:id` once its body is read (`who`, `reason`,
 * `keepLane`, `onlyIfRestedAt`): the delete a person's Settings, a lane's
 * Delete and the server's own scout release (`botComputerRelease.ts`) all go
 * through, so billing, backups and the lists close the same way. `origin`
 * names a server job for analytics (a body's `who` reads as an agent's), and
 * `claimed` says that job took the delete's claim itself, at this `now`.
 * `released`: the chat that had it borrowed is deleted, and nobody asks for
 * the computer; false once the chat is back.
 */
export async function deleteComputerAsAsked(
  env: CloudEnv,
  computer: ComputerRow,
  provider: CloudProvider,
  body: Record<string, unknown>,
  { now, waitUntil }: CloudRequestContext,
  { origin, claimed = false, released }: { origin?: "system"; claimed?: boolean; released?: () => Promise<boolean> } = {},
): Promise<Response> {
  const who = shortText(body.who, 200);
  // A launch's own cleanup never deletes a computer kept for someone's work: a cancel's or a Retry's keep
  // (`request_id` cleared there, and nowhere else) or a failed launch's used computer the sweeps keep. Apps already
  // out delete "their own computers" after a cancel made on the web or the phone, or one the server answered with a
  // keep. The person's own delete (Settings, the lane's Delete) still goes.
  if (shortText(body.reason, 200) === CLOUD_LAUNCH_CLEANUP_DELETE_REASON) {
    const keptBy = computer.request_id == null ? "keep" : await keptByFailedLaunch(env, computer) ? "failed_launch" : null;
    if (keptBy) {
      logCloud("cloud.kept_computer_cleanup_refused", { userId: computer.user_id, instanceId: computer.instance_id, who, keptBy });
      return fail(CLOUD_COMPUTER_KEPT_CODE, keptBy === "failed_launch" ? CLOUD_LAUNCH_FAILED_COMPUTER_KEPT : CLOUD_LAUNCH_CANCELLED_COMPUTER_KEPT, 409);
    }
  }
  // "Keep the lane on a fresh computer": the lane outlives its computer.
  const keepLane = body.keepLane && typeof body.keepLane === "object" && !Array.isArray(body.keepLane)
    ? body.keepLane as Record<string, unknown>
    : null;
  // A move from the saved copy: the computer goes only while it rests with every lane saved. A delete whose
  // work check read the saved copy (`onlyIfRestedAt`) goes only while it still rests from that same rest:
  // a start since (by any device) may have made work the check never saw.
  const restedAt = typeof body.onlyIfRestedAt === "number" && Number.isFinite(body.onlyIfRestedAt) ? body.onlyIfRestedAt : null;
  const onlyIfSaved = keepLane?.onlyIfSaved === true || restedAt != null;
  const reason = shortText(body.reason, 200) ?? (keepLane ? "freed" : "user");
  // A legacy app deletes a chat's borrowed computer itself with `who: "chat <id>"`; lane-owned runners are shared
  // property and must never be released by that chat cleanup (or by the server's chat-deleted release path).
  const scopedRelease = origin === "system" && released != null && reason === "lane_deleted";
  if (computer.runner_lane_id && !scopedRelease && (released != null || reason === "chat_deleted" || /^chat \S+$/.test(who ?? ""))) {
    logCloud("cloud.runner_lane_chat_delete_refused", { userId: computer.user_id, instanceId: computer.instance_id, who, reason });
    return fail("runner_shared_by_lane", "This runner is shared by a lane and can't be deleted by a chat.", 409);
  }
  // "Delete anyway" of a computer the idle cleanup couldn't save, from an app that doesn't send `withoutCopy` there: it keeps
  // the lane and names no branch, or keeps the chats of a computer with no lane. The person read why DAEX keeps it.
  const deletesHeld = computer.idle_held_at != null && !onlyIfSaved && (keepLane ? !shortText(keepLane.branchRef, 300) : body.keepChats === true && !computer.lane_id);
  // Deleting a computer deletes its saved chats, CLI/shell copies and Git summaries
  // too, unless the caller explicitly asked to keep chats or is finishing a move
  // (including a scout moved off DAEX Cloud, which also keeps its lane backups).
  const afterOptions = afterDeleteOptionsFor(reason, { keepChats: body.keepChats === true });
  /** What runs once the computer is gone, as a mark keeps it for the sweep. */
  const after = { personDeletedLane: reason === "user", laneId: computer.lane_id ?? null, machineKey: computer.machine_key ?? null, laneName: computer.lane_name ?? null, laneOrigin: computer.lane_project_origin ?? null, laneBranch: computer.lane_branch ?? null, ...afterOptions };
  /** Hidden from the person before its provider let it go: release what its chats borrowed, then drop its saved
   * chats, CLI/shell copies, capsules and Git summaries, so no ghost "Computer deleted" lane lingers meanwhile.
   * Backups and @ menus wait for the sweep's `afterComputerDeleted`. */
  const dropSavedData = async (): Promise<void> => {
    if (afterOptions.keepChats) return;
    const runnersOk = await releaseBorrowedComputersForDeletedComputer(env, computer, reason === "user", { provider, now, waitUntil });
    if (runnersOk) await deleteSavedDataWithComputer(env, computer, reason === "user", now);
  };
  // Both an agent deleting its own computer and an older app releasing a chat's borrowed computer send
  // `reason: "user"`. Only the chat marker distinguishes them from a person's delete, which can omit `who`.
  const persons = origin == null && !/^chat \S+$/.test(who ?? "") && (reason === "user" || reason === "freed");
  // The person was told what they lose, and said to delete this computer anyway. A move from the saved copy never says it.
  const withoutCopy = (body.withoutCopy === true && (!onlyIfSaved || restedAt != null)) || deletesHeld;
  const gone = await deleteThroughGate(env, provider, computer, { who, reason }, {
    ask: {
      at: now,
      heldByCaller: claimed,
      // A delete that counts on the computer's rest waits for an update, which boots it.
      notUpdating: onlyIfSaved,
      waits: released != null,
      save: onlyIfSaved ? "rest" : "make",
      // The chats go with a lane the person deletes; every other delete keeps them, so the save must have them.
      // So does what a borrowed computer's own brain saved: its chat is deleted.
      chatsGo: released != null || (!keepLane && body.keepChats !== true && reason === "user"),
      restedAt,
      // An app's own size change that ended. One that names no such computer is a delete like any other: its work is saved first.
      replaced: reason === "moved" && !onlyIfSaved && await tookItsPlace(env, computer) != null,
      ...(released ? { stands: released } : persons || withoutCopy
        ? { note: { who, withoutCopy, body: persons ? { who, reason, keepChats: body.keepChats, keepLane, onlyIfRestedAt: restedAt, ...(keepLane ? {} : { after }) } : null } }
        : {}),
    },
    keepLane: keepLane ? { reason: "freed", branch: shortText(keepLane.branchRef, 300), required: true } : null,
    after,
    // Often deleted when nobody looks any more: one the provider refuses is the sweep's to finish.
    owe: released != null || computer.runner_chat_id != null || computer.runner_lane_id != null,
  }).catch(async (error: unknown) => {
    if (reason === "moved") {
      await handOverEditsOfLeftComputer(env, computer);
      await tellNewComputerOfEdits(env, provider, computer, waitUntil);
    }
    throw error;
  });
  if (!gone.ok) {
    if (reason === "moved" && !onlyIfSaved) {
      await handOverEditsOfLeftComputer(env, computer);
      await tellNewComputerOfEdits(env, provider, computer, waitUntil);
    }
    return refusedDelete(gone, { savedOnly: onlyIfSaved, checked: restedAt != null, user: reason === "user", asks: body.saveFirst === true });
  }
  if (!keepLane) {
    if (gone.state === "owed") await dropSavedData();
    // The close wrote these steps down: this request can be cut off here, and the sweep does what is left then.
    else if (await afterComputerDeleted(env, { ...computer, deleted_at: now }, reason === "user", afterOptions, { provider, now, waitUntil })) await dropAfterSteps(env, computer);
  }
  if (reason === "moved") await tellNewComputerOfEdits(env, provider, computer, waitUntil);
  const size = cloudSizeFor(computer.type, computer.cpu, computer.memory_gb);
  // An agent's delete names its chat; a person's desktop leaves `who` unset.
  const deletedPlan = await planFactsFor(env, computer.user_id);
  captureCloudAction(env, waitUntil, computer.user_id, { action: "delete", plan: deletedPlan.plan, ...(deletedPlan.comp ? { comp: true } : {}), origin: origin ?? (who ? "agent" : "person"), tier: tierOf(size) }, computer.instance_id, now);
  return json({ deleted: true });
}

async function handleExec(request: Request, env: CloudEnv, computer: ComputerRow, provider: CloudProvider, { now }: CloudRequestContext): Promise<Response> {
  const body = await readJson(request);
  if (!body) return badRequest(UNREADABLE_REQUEST_MESSAGE);
  const command = typeof body.command === "string" ? body.command : "";
  if (!command || command.length > MAX_COMMAND) return badRequest("That command can't be run.");
  const timeoutMs = typeof body.timeoutMs === "number" && Number.isFinite(body.timeoutMs)
    ? Math.min(MAX_EXEC_TIMEOUT_MS, Math.max(1_000, Math.round(body.timeoutMs)))
    : undefined;
  // A Mac is never started for a command (`macExecRefusal`): nothing runs, so nothing is billed.
  const macRefusal = isMacRow(computer) ? macExecRefusal(computer) : null;
  if (macRefusal) return fail("try_again", macRefusal, 409);
  const onlyIfRunning = body.onlyIfRunning === true;
  // Before every command, whatever it is for: its launch may not take the computer away as unused after it.
  const useRefusal = async (): Promise<Response | null> => {
    const use = await noteCommandUse(env, computer.instance_id, now);
    return use === "noted" ? null : use === "deleting" ? computerDeleting(computer) : useNotRecorded();
  };
  if (onlyIfRunning) {
    // Check live provider status so a box that just slept is never woken by a read-only/cleanup exec.
    let live: { status: string };
    try {
      live = await provider.getInstance(computer.instance_id);
    } catch (error) {
      if (error instanceof CloudProviderError && error.status === 404) {
        return fail("computer_asleep", "This computer is asleep.", 409);
      }
      reportCloudFailure("cloud.exec_running_check_failed", {
        instanceId: computer.instance_id,
        code: error instanceof CloudProviderError ? error.code : "unknown",
      });
      return fail("try_again", "Couldn't check this computer's status right now. Try again in a moment.", 502);
    }
    if (!isMeteredStatus(live.status)) {
      return fail("computer_asleep", "This computer is asleep.", 409);
    }
    const refused = await useRefusal();
    if (refused) return refused;
    return json(await provider.exec(computer.instance_id, command, timeoutMs));
  }
  const asleep = !isMeteredStatus(computer.status);
  if (asleep) {
    const accountBlock = await blockedNow(env, computer.user_id);
    if (accountBlock) return accountBlock;
    const { blocked } = await wakeBlocker(env, computer, now);
    if (blocked) return blocked.response;
    const capped = await awakeRoom(env, computer, now, AWAKE_CAP_WAIT_MS);
    if (capped) return capped.response;
  }
  // A person's command during an idle cleanup's save calls its delete off. Not run unless both are recorded.
  const refused = await useRefusal() ?? await idleUseRefusal(env, computer, now, true, true);
  if (refused) return refused;
  if (computer.status === "sleeping" || computer.status === "stopped") {
    // A command wakes a sleeping computer: woken here and its status saved, so the awake cap counts it.
    await recordStatus(env, computer, await provider.startInstance(computer.instance_id, "exec"), now, "exec");
  }
  return json(await provider.exec(computer.instance_id, command, timeoutMs));
}

async function handleTemplate(env: CloudEnv, provider: CloudProvider): Promise<Response> {
  const templateVersion = await readSetting(env, "template_version");
  if (!templateVersion) return json({ exists: false });
  return json({ exists: await provider.hasTemplate(templateVersion) });
}

async function buildInstancesPayload(
  env: CloudEnv,
  userId: string,
  provider: CloudProvider,
  preloaded?: {
    shownWithSpend?: { rows: ComputerRow[]; settled: Map<string, number> | null };
    settings?: CloudSettings;
    macShown?: boolean;
  },
  waitUntil?: CloudWaitUntil,
): Promise<{ data: CloudInstance[] }> {
  // The rows and each computer's settled spend this period, from one snapshot.
  const [{ rows, settled: spent }, targets] = await Promise.all([
    preloaded?.shownWithSpend !== undefined
      ? Promise.resolve(preloaded.shownWithSpend)
      : listShownComputersWithSpend(env, userId),
    readUpdateTargets(env),
  ]);
  // A Mac the switch doesn't reach reads as a plain stopped computer whose wake answers one sentence (`hiddenMacInstance`).
  const macHidden = rows.some(isMacRow) && !(preloaded?.macShown ?? await macReaches(env, userId, preloaded?.settings));
  // Agent 37's list is kept a few seconds (`instanceListCache.ts`), except right after this account's rows changed.
  const changedSince = Date.now() - INSTANCE_LIST_TTL_S * 1000;
  const fresh = rows.some((row) => isPendingId(row.instance_id) || row.created_at > changedSince || row.status_changed_at > changedSince);
  // The account's Macs come from `rows` (read above): no second read of the Mac rows.
  const all = await provider.listInstances(keepInstanceList(env, fresh), { rows });
  const owned = new Set<string>();
  const pendingRequestIds = new Map<string, string>();
  const rowById = new Map<string, ComputerRow>();
  for (const row of rows) {
    if (isPendingId(row.instance_id)) {
      if (row.request_id) pendingRequestIds.set(row.request_id, row.instance_id);
    } else {
      owned.add(row.instance_id);
      rowById.set(row.instance_id, row);
    }
  }
  // A create cancelled or lost in flight: the client finds it by its request tag.
  const now = Date.now();
  // The lane each computer holds, kept on its row (a computer made before the row kept it, or a branch named since).
  // A CTO home made before bots is its project's bot (`botComputers.ts`); the list names it only once its row does.
  const botBackfills: Array<{ at: number; row: ComputerRow; metadata: Record<string, string> }> = [];
  const laneUpdates: D1PreparedStatement[] = [];
  for (const instance of all) {
    const row = rowById.get(instance.id);
    if (!row) continue;
    const statement = laneFactsStatement(env, instance.id, row, instance.metadata);
    if (statement) laneUpdates.push(statement);
    const bot = botFactsStatement(env, instance.id, row, instance.metadata, now);
    if (bot) {
      botBackfills.push({ at: laneUpdates.length, row, metadata: instance.metadata });
      laneUpdates.push(bot);
    }
  }
  if (laneUpdates.length) {
    const results = await env.DB.batch(laneUpdates);
    for (const backfill of botBackfills) if (results[backfill.at]?.meta.changes === 1) botFactsApplied(backfill.row, backfill.metadata);
  }
  for (const instance of all) {
    const pendingId = pendingRequestIds.get(instance.metadata.ade_request_id ?? "");
    if (pendingId && !owned.has(instance.id) && isOwnEnvironment(env, instance)) {
      const [adopted] = await env.DB.batch(adoptionStatements(env, { pendingId, instance, machineKey: instance.metadata.ade_machine_key ?? null, now, reason: "create_adopted" }));
      if (adopted?.meta.changes === 1) {
        owned.add(instance.id);
        const pending = rows.find((row) => row.instance_id === pendingId);
        if (pending) {
          rowById.set(instance.id, pending);
          await captureAdoptedComputerAction(env, waitUntil, { row: pending, instance, now });
        }
      }
    }
  }
  // A lane-owned runner is never a chat's property: no runnerChatInstanceIds on its list row.
  const borrowingChats = rows.flatMap((row) => !row.runner_lane_id && row.runner_chat_id ? [row.runner_chat_id] : []);
  const [personStopped, chatComputers] = await Promise.all([
    macsStoppedByPerson(env, [...rowById.values()]),
    borrowingChats.length
      // Once more: a client that isn't told can't name what a delete takes along.
      ? chatsOnLiveComputers(env, userId, borrowingChats).catch(() => chatsOnLiveComputers(env, userId, borrowingChats)).catch((error: unknown) => {
          reportCloudFailure("cloud.runner_chat_place_read_failed", { userId, message: error instanceof Error ? error.message : "unknown" });
          return null;
        })
      : null,
  ]);
  return {
    data: all
      .filter((instance) => owned.has(instance.id))
      .map((instance) => {
        const row = rowById.get(instance.id);
        // Unread spend is left out, never shown as 0.
        const spend = spent ? computerSpendFacts(row, spent.get(instance.id), now) : {};
        if (macHidden && row && isMacRow(row)) return { ...hiddenMacInstance(row), ...spend };
        const chatPlace = row?.runner_chat_id && !row.runner_lane_id && chatComputers ? { runnerChatInstanceIds: chatComputers.get(row.runner_chat_id) ?? [] } : {};
        return { ...withUseFacts(withUpdateFacts(instance, row, targets), row, personStopped.has(instance.id)), ...spend, ...chatPlace };
      }),
  };
}

async function handleList(request: Request, env: CloudEnv, userId: string, provider: CloudProvider, waitUntil?: CloudWaitUntil): Promise<Response> {
  return await jsonWithEtag(request, await buildInstancesPayload(env, userId, provider, undefined, waitUntil));
}

async function tierChangeRefusal(env: CloudEnv, account: AccountRow, size: CloudSize, { now, waitUntil }: CloudRequestContext, request?: Request): Promise<Response | null> {
  await settleIfFreeGithubHeld(env, account, { now, waitUntil });
  const gateOpen = (await readCloudSettings(env)).free_github_gate === "open";
  if (isFreeGithubHeld(account) && (size.tier === "small" || gateOpen || account.free_github_hold !== "no_github")) {
    const hold = await freePlanGithubOf(env, account);
    return fail("free_github_hold", hold.sentence ?? "This account's free plan is on hold.", 403);
  }
  if (size.tier === "small") return null;
  const network = request ? await unverifiedLimit(env, request, account, "cloud_create", now, waitUntil) : null;
  if (network?.refusal) return network.refusal;
  if (await isUnverifiedFreeAccount(env, account) && !gateOpen) {
    return fail("github_required", "Connect GitHub or add a card to use a larger computer.", 403);
  }
  if (network?.soft ?? await tightUnverifiedCreates(env, account.user_id, now)) {
    return fail("unverified_ip_rate_limited", "Connect GitHub or add a card to use a larger computer.", 429);
  }
  return null;
}

/**
 * What already works on `source`, so a move of it can't start: another move
 * or server job, an update or a disk grow (each restarts it, which would cut
 * the copy), or a delete. A start is use: a cleanup that is only saving it
 * then leaves it.
 */
async function moveCollision(env: CloudEnv, source: ComputerRow, now: number): Promise<Response | null> {
  const busy = await computerJobBusy(env, source.instance_id);
  if (busy) return fail("computer_busy", busy, 409);
  if (isUpdateOrRollbackInFlight(source)) return fail("update_in_progress", new CloudUpdateInProgressError().message, 409);
  if (source.disk_reserved_at != null) return fail("computer_busy", COMPUTER_RESIZING_MESSAGE, 409);
  return await idleMarkRefusal(env, source, now);
}

/**
 * A server move's rules, asked before it starts (`handleMoveStart`): the same
 * ones its create checks again when it makes the new computer
 * (`createComputer` with `moveFromInstanceId`), so a move that can't run is
 * refused at once and never makes anything. Null when it may start.
 */
async function moveRefusal(env: CloudEnv, source: ComputerRow, size: CloudSize, { now, waitUntil }: CloudRequestContext, request?: Request): Promise<Response | null> {
  const userId = source.user_id;
  const { account, computers, outOfHoursFor } = await getAccountContext(env, userId, now);
  const { refuse } = cloudActionTracker({ env, waitUntil, userId, plan: planIdOf(account), comp: isCompAccount(account), origin: "person", key: source.instance_id, refusedAction: "move", now });
  const newWork = await newWorkRefusal(env, userId, "move", now, waitUntil);
  if (newWork) return newWork;
  const limited = await tierChangeRefusal(env, account, size, { now, waitUntil }, request);
  if (limited) return limited;
  // The size it moves to: a move to a Small never uses hours.
  const empty = outOfHoursFor(size.multiplierMilli, false, Boolean(source.upstream));
  if (empty) return refuse(empty);
  if (await freeCapRefuses(env, account, now, waitUntil)) return refuse({ response: cantMakeComputer(), refusal: "owner_limit" });
  const collision = await moveCollision(env, source, now);
  if (collision) return collision;
  if (readPlanCleanupChoiceIds(account).includes(source.instance_id)) {
    return fail("computer_busy", "DAEX is freeing this computer for your plan, so it can't move now.", 409);
  }
  // As its create checks: an account over its plan gets no move, and the count leaves only this source out.
  const over = overPlanLimits(env, account, computers, "move") ?? await computerLimitCheck(env, account, now, source.instance_id);
  if (over) return refuse(over);
  // The files must fit, not the whole disk: a move to the other kind makes a new one.
  const tooBig = moveFitRefusal(source, size, now);
  if (tooBig) return refuse(diskRefusal("disk_limit", tooBig, "tier_limit", "tier_limit"));
  return null;
}

function moveDepsFor(env: CloudEnv, provider: CloudProvider | null, ctx: CloudRequestContext, request?: Request): MoveRouteDeps {
  return {
    provider,
    now: ctx.now,
    waitUntil: ctx.waitUntil,
    // The step runs after this request: its own clock, and the free plan's GitHub rules settled as a launch's are.
    createComputer: (userId, launchProvider, extras) => createComputerSettled(env, userId, launchProvider, extras, { now: Date.now(), waitUntil: ctx.waitUntil }),
    forkComputer: (source, jobProvider, extras) => forkComputerSettled(env, source, jobProvider, extras, { now: Date.now(), waitUntil: ctx.waitUntil }),
    refusal: (source, size) => moveRefusal(env, source, size, ctx, request),
  };
}

/** A server copy's deps: a move's, with the copy's own rules (a fork's). */
function copyDepsFor(env: CloudEnv, provider: CloudProvider | null, ctx: CloudRequestContext, request: Request): CopyRouteDeps {
  return { ...moveDepsFor(env, provider, ctx), refusal: (source, forkBody) => forkRefusal(env, source, forkBody, ctx, request) };
}

const instanceRoutes: Record<string, (request: Request, env: CloudEnv, computer: ComputerRow, provider: CloudProvider, ctx: CloudRequestContext) => Promise<Response>> = {
  "POST sleep": async (_request, env, computer, provider, ctx) => await restRefusal(env, computer) ?? await sleepThenRewake(env, computer, provider, ctx, "user"),
  // The computer's own sleep. `backupReportId` names the backup report it made just before: it rests with those backups.
  "POST idle": async (request, env, computer, provider, { now, waitUntil }) => {
    const body = await readJson(request).catch(() => null);
    const reportId = typeof body?.backupReportId === "string" ? body.backupReportId : null;
    // A person just started something for it: it stays awake, and its brain asks again after its idle wait.
    const busy = await idleSleepBusy(env, computer, now);
    if (busy) {
      await noteIdleRefused(env, computer, busy, now);
      return fail("computer_busy", "This computer just got work, so it stays awake for now.", 409);
    }
    // A move, a copy or a free works on it: asleep, it would stop halfway.
    const held = await serverJobHolds(env, computer.instance_id);
    if (held) return fail("computer_busy", held, 409);
    return await sleepThenRewake(env, computer, provider, { now, waitUntil }, "idle_request", reportId);
  },
  "POST start": async (request, env, computer, provider, ctx) =>
    await wakesForNothing(env, computer) ? fail("computer_unavailable", CLOUD_COMPUTER_SIGNED_OUT_REFUSAL, 409) : await handleStart(request, env, computer, provider, ctx),
  "POST sign-in": handleSignIn,
  "POST stop": (_request, env, computer, provider, { now }) => handleStop(env, computer, provider, now),
  "POST update": handleUpdate,
  // The computer asks whether it should update itself (its idle step), and reports in after each brain start.
  "GET update-check": async (_request, env, computer, _provider, { now, waitUntil }) => {
    const targets = await readUpdateTargets(env);
    await followAccountTrack(env, computer, now, { targets, waitUntil });
    return json(updateCheckOf(computer, targets, now));
  },
  "POST booted": async (request, env, computer, provider, { now, waitUntil }) => {
    const body = await readJson(request);
    if (!body) return badRequest(UNREADABLE_REQUEST_MESSAGE);
    const adeVersion = shortText(body.adeVersion, 64);
    const dbHealthy = typeof body.dbHealthy === "boolean" ? body.dbHealthy : undefined;
    const dbCompatLevel = typeof body.dbCompatLevel === "number" && Number.isInteger(body.dbCompatLevel) && body.dbCompatLevel > 0
      ? body.dbCompatLevel
      : undefined;
    const dbHealthError = shortText(body.dbHealthError, 500);
    const bootResult = await recordBootReport(env, computer, adeVersion, now, {
      health: dbHealthy !== undefined || dbCompatLevel !== undefined || dbHealthError !== null
        ? { dbHealthy, dbCompatLevel, dbHealthError }
        : undefined,
      provider,
      waitUntil,
    });
    const { sleepWhenIdle, closedFreeWindow } = bootResult;
    // Pricing v3: whenever an automatic update/rollback free window just closed, sync metering immediately.
    if (closedFreeWindow) await syncComputerPrice(env as GravityEnv, computer, now);
    if (!bootResult.dbHealthy) {
      return json({
        ok: true,
        sleepWhenIdle: false,
        dbHealthy: false,
        rollbackOutcome: bootResult.rollbackOutcome,
      });
    }
    // The message queue reads the features (`chatWakeFor`). Every report replaces them: an older image sends none.
    const features = featuresOf(body.features);
    await env.DB.prepare("update cloud_computers set ade_version = coalesce(?, ade_version), ade_version_at = ?, ade_features = ? where instance_id = ?")
      .bind(adeVersion, now, features, computer.instance_id).run();
    if (adeVersion) computer.ade_version = adeVersion;
    // A DAEX Cloud Mac asks for no update: its next session starts on the channel written here.
    // Run after updating `computer.ade_version` so safe return-to-Stable sees the freshly reported version.
    await followAccountTrack(env, computer, now, { waitUntil });
    // A message queued before its first report (not known yet) that this DAEX can't drain fails now, with the update's words.
    if (!features?.split(",").includes("chat_queue")) {
      await env.DB.prepare("update cloud_chat_messages set state = 'failed', error = ?, updated_at = ? where instance_id = ? and via_launch = 0 and state = 'queued'")
        .bind(UPDATE_NEEDED_MESSAGE, now, computer.instance_id).run();
    }
    // A Mac stops when it rests, after the server's own minutes (`mac_idle_stop_minutes`); Linux keeps the brain's 3.
    return json({ ok: true, sleepWhenIdle, ...(isMacRow(computer) ? { idleMinutes: await macIdleStopMinutes(env) } : {}) });
  },
  // The computer's own measure of its disk and its last work, sent at its idle step.
  "POST disk-usage": async (request, env, computer, _provider, { now }) => {
    const body = await readJson(request);
    const report = parseDiskUsageReport(body, now);
    if (!report) return badRequest(UNREADABLE_REQUEST_MESSAGE);
    await recordDiskUsage(env, computer, report);
    // The ignored files a delete would lose (idle cleanup). Unreadable is left out, never a failed report.
    const ignored = body?.ignored == null ? null : parseIgnoredFiles(body.ignored, now);
    if (body?.ignored != null && !ignored) logCloud("cloud.ignored_files_unreadable", { instanceId: computer.instance_id });
    if (ignored) await ignoredFilesStatement(env, computer.instance_id, ignored).run();
    return json({ ok: true });
  },
  // "Keep it" on an idle cleanup warning: the idle clock restarts with no wake and no hours.
  "POST keep": async (_request, env, computer, _provider, { now, waitUntil }) => {
    if (!(await keepIdleComputer(env, waitUntil, await loadAccount(env, computer.user_id, now), computer, now))) {
      return fail("computer_deleting", `Too late to keep it. ${COMPUTER_DELETING_MESSAGE}`, 409);
    }
    return json({ ok: true });
  },
  // The computer's brain: its work started or stopped, or its count of agents changed (never on a timer).
  "POST activity": async (request, env, computer, _provider, { now, waitUntil }) => {
    const report = parseActivityReport(await readJson(request), now);
    if (!report) return badRequest(UNREADABLE_REQUEST_MESSAGE);
    // Pricing v3: CLI sessions, automations and an outside agent's turn give it the full price
    // (`adPrice.ts`). Only from the newest report: one sent late never undoes a newer one.
    if (await recordActivity(env, computer, report, now, waitUntil)) {
      await noteActivityReport(env as GravityEnv, computer, report, now);
      if (reportNamesWork(report)) {
        // Work during a launch's free sign-in wait: the meter runs from here (`signInWait.ts`).
        if (computer.free_wake_started_at != null) await endSignInFreeAt(env, computer, now);
        // Work before a launch's chat started: the server keeps the computer for the person (`launchComputerInUse`).
        await noteLaunchComputerUse(env, computer.instance_id, now);
      }
    }
    // The network its brain calls from, for Free Small's tripwire (`sponsoredSmall.ts`). Never fails the report.
    await noteComputerNetwork(env, computer, requestNetwork(request)).catch((error: unknown) => {
      reportCloudFailure("cloud.computer_network_failed", { message: error instanceof Error ? error.message : "unknown" });
    });
    return json({ ok: true });
  },
  // A lane's status menu, read when it opens: never wakes the computer (`computerStatus.ts`).
  "GET status": async (_request, env, computer, provider, { now }) => json(await readComputerStatus(env, provider, computer, now)),
  // The computer's own report of hours near full CPU with no chat turn or agent working: a line in the owner's daily report.
  "POST cpu-report": async (request, env, computer, _provider, { now }) => {
    const report = parseSustainedCpuReport(await readJson(request), now);
    if (!report) return badRequest(UNREADABLE_REQUEST_MESSAGE);
    await recordSustainedCpu(env, computer, report, now);
    return json({ ok: true });
  },
  "POST resize": handleResize,
  "POST fork": handleFork,
  // A copy run here a step at a time, signed in with no app open (`copies.ts`).
  "POST copy": (request, env, computer, provider, ctx) => handleCopyStart(request, env, computer, copyDepsFor(env, provider, ctx, request)),
  // To the other kind (Standard ↔ Full), run here a step at a time (`moves.ts`).
  "POST move": (request, env, computer, provider, ctx) => handleMoveStart(request, env, computer, moveDepsFor(env, provider, ctx, request)),
  "POST free": (request, env, computer, provider, ctx) => handleFreeStart(request, env, computer, {
    ...moveDepsFor(env, provider, ctx),
    // A resting computer wakes to push its work: the same rules as a command's wake (hours, the awake cap).
    wakeRefusal: async () => {
      if (isMeteredStatus(computer.status)) return null;
      const { blocked } = await wakeBlocker(env, computer, ctx.now);
      if (blocked) return blocked.response;
      return (await awakeRoom(env, computer, ctx.now, AWAKE_CAP_WAIT_MS))?.response ?? null;
    },
  }),
  "POST exec": handleExec,
  // A link to a running Mac's screen (`viewMac`): watch only unless `control` is true. A Linux computer, or a Mac
  // that isn't on, is refused with 409; nothing is started for it.
  "POST mac-view": async (request, env, computer, _provider, { now }) => {
    const body = await readJson(request);
    if (!body || (body.control !== undefined && typeof body.control !== "boolean")) return badRequest(UNREADABLE_REQUEST_MESSAGE);
    const link = await viewMac(env, computer, body.control === true, now);
    await noteUsed(env, computer.instance_id);
    await env.DB.batch(humanComputerActivityStatements(env, computer.instance_id, now)).catch((error: unknown) => {
      reportCloudFailure("cloud.mac_view_guard_reset_failed", { instanceId: computer.instance_id, message: error instanceof Error ? error.message : "unknown" });
    });
    return json(link);
  },
  "POST backups": async (_request, _env, computer, provider) => json(await provider.createBackup(computer.instance_id)),
  "POST signed-url": async (request, _env, computer, provider) => {
    const body = await readJson(request);
    const port = typeof body?.port === "number" && Number.isInteger(body.port) && body.port > 0 && body.port < 65536 ? body.port : null;
    const ttlSeconds = typeof body?.ttlSeconds === "number" && Number.isFinite(body.ttlSeconds) ? Math.round(body.ttlSeconds) : null;
    if (port == null || ttlSeconds == null || ttlSeconds <= 0 || ttlSeconds > 86_400) return badRequest("That link request isn't valid.");
    return json(await provider.signedUrl(computer.instance_id, { port, ttlSeconds }));
  },
  "POST public-ports": async (request, _env, computer, provider) => {
    const body = await readJson(request);
    if (body?.port !== WAKE_PORT) return badRequest("Only DAEX's own wake port can be opened.");
    return json(await provider.addPublicPort(computer.instance_id, { port: WAKE_PORT, label: shortText(body.label, 60) ?? "ADE wake" }));
  },
  "PUT auto-sleep": async (request, _env, computer, provider) => {
    const body = await readJson(request);
    if (typeof body?.autoSleep !== "boolean") return badRequest(UNREADABLE_REQUEST_MESSAGE);
    const seconds = typeof body.idleTimeoutSeconds === "number" ? Math.round(body.idleTimeoutSeconds) : undefined;
    if (seconds !== undefined && (seconds < 300 || seconds > 86_400)) return badRequest("That sleep time isn't valid.");
    await provider.setAutoSleep(computer.instance_id, { autoSleep: body.autoSleep, ...(seconds !== undefined ? { idleTimeoutSeconds: seconds } : {}) });
    return json({ ok: true });
  },
  "PUT name": async (request, env, computer, provider) => {
    const body = await readJson(request);
    const name = computerName(body?.name);
    if (!name) return badRequest("That name isn't valid.");
    await provider.setInstanceName(computer.instance_id, name);
    await env.DB.prepare("update cloud_computers set name = ? where instance_id = ?").bind(name, computer.instance_id).run();
    return json({ ok: true });
  },
  "PUT metadata": async (request, env, computer, provider) => {
    const body = await readJson(request);
    const sent = body ? clientMetadataOf(body.metadata) : null;
    if (!sent) return badRequest(UNREADABLE_REQUEST_MESSAGE);
    // The environment tag is the server's: a client can't move its computer to another server. So are
    // bot/runner ownership tags (written back from the row). `CLOUD_REPO_SNAPSHOT_METADATA` is stripped
    // and intentionally not re-injected: create-time snapshot state lives on `cloud_launches.snapshot_info_json`.
    const metadata: Record<string, string> = {
      ...sent,
      ...botMetadataOf(computer.bot_id ? { botId: computer.bot_id, projectOrigin: computer.bot_project_origin ?? null } : null),
      ...runnerMetadataOf(runnerFactsOfComputer(computer)),
      [CLOUD_ENV_METADATA]: cloudEnvironmentOf(env),
    };
    await provider.setInstanceMetadata(computer.instance_id, metadata);
    const machineKey = metadata.ade_machine_key ?? null;
    const statements: D1PreparedStatement[] = [];
    if (machineKey !== computer.machine_key) {
      statements.push(env.DB.prepare("update cloud_computers set machine_key = ? where instance_id = ?").bind(machineKey, computer.instance_id));
      const named = machineKey ? nameMachineAfterComputerStatement(env, computer, machineKey) : null;
      if (named) statements.push(named);
    }
    const lane = laneFactsStatement(env, computer.instance_id, computer, metadata);
    if (lane) statements.push(lane);
    const bot = botFactsStatement(env, computer.instance_id, computer, metadata, Date.now());
    if (bot) statements.push(bot);
    if (statements.length) await env.DB.batch(statements);
    // Its chat launch's follow-ups waited for this key to join the chat.
    if (machineKey && machineKey !== computer.machine_key) await carryLaunchMessagesForComputer(env, computer.instance_id, Date.now());
    return json({ ok: true });
  },
};

const INSTANCE_TELEMETRY_ACTIONS = new Set(["activity", "disk-usage", "booted", "cpu-report", "idle"]);

async function routeInstance(request: Request, env: CloudEnv, provider: CloudProvider, userId: string, instanceId: string, action: string | undefined, ctx: CloudRequestContext): Promise<Response> {
  const { now } = ctx;
  if (!CLOUD_INSTANCE_ID.test(instanceId)) return notFound();
  const instanceBucket = request.method === "GET" || (action !== undefined && INSTANCE_TELEMETRY_ACTIONS.has(action))
    ? "instance_read"
    : "instance_action";
  if (!await takeRequest(env, userId, instanceBucket, now)) return tooManyRequests();
  const computer = await ownedComputer(env, userId, instanceId);
  // A launch's Mac that waits only for its delete (`deleteLaunchComputer`) is gone for the person: its own read
  // answers as the list does, so a client holding it from an earlier list lets it go at once.
  if (!computer || computer.mac_delete_after_save_at != null) return notFound();
  if (isMacRow(computer)) {
    // The switch doesn't reach this account: a plain stopped computer that can't wake (`hiddenMacInstance`); it can
    // still be deleted. Its drive stays under the cleanup clock.
    if (!await macReaches(env, userId)) {
      if (action === undefined && request.method === "GET") return json(hiddenMacInstance(computer));
      if (action === undefined && request.method === "DELETE") return handleDelete(request, env, computer, provider, ctx);
      return fail("computer_unavailable", CLOUD_COMPUTER_UNAVAILABLE_SENTENCE, 409);
    }
    const refusedAction = action === undefined ? null : MAC_REFUSED_ROUTES[`${request.method} ${action}`];
    if (refusedAction) return fail("mac_unsupported", CLOUD_MAC_UNSUPPORTED_SENTENCES[refusedAction], 409, { action: refusedAction });
    // A drive the provider deleted: nothing can start on it.
    if (computer.mac_start_failed === "drive_lost" && action !== undefined && WAKING_ACTIONS.has(`${request.method} ${action}`)) {
      return fail("mac_unsupported", CLOUD_MAC_START_FAILED_SENTENCES.drive_lost, 409, { action: "start" });
    }
  }
  if (action === undefined) {
    if (request.method === "GET") {
      try {
        const instance = await provider.getInstance(instanceId);
        await recordStatus(env, computer, instance.status, now, "seen");
        await laneFactsStatement(env, instanceId, computer, instance.metadata)?.run();
        const backfill = await botFactsStatement(env, instanceId, computer, instance.metadata, now)?.run();
        if (backfill?.meta.changes === 1) botFactsApplied(computer, instance.metadata);
        const personStopped = await macsStoppedByPerson(env, [computer]);
        return json(withUseFacts(withUpdateFacts(instance, computer, await readUpdateTargets(env)), computer, personStopped.has(instanceId)));
      } catch (error) {
        if (error instanceof CloudProviderError && error.status === 404) await markGone(env, computer, now);
        throw error;
      }
    }
    if (request.method === "DELETE") return handleDelete(request, env, computer, provider, ctx);
    return notFound();
  }
  const key = `${request.method} ${action}`;
  const handler = instanceRoutes[key];
  if (!handler) return notFound();
  if (WAKING_ACTIONS.has(key)) {
    const blocked = await blockedNow(env, userId);
    if (blocked) return blocked;
  }
  return handler(request, env, computer, provider, ctx);
}

/**
 * A timed wake must name the caller's own computer and that computer's own
 * wake address. A Mac has none: it sends no address (the wake route refuses
 * one), and only while the Mac switch lets the account reach its Macs.
 */
async function refuseForeignWake(body: Record<string, unknown> | null, env: CloudEnv, userId: string): Promise<Response | null> {
  // A malformed body is the wake route's to answer.
  if (typeof body?.instanceId !== "string") return null;
  const instanceId = body.instanceId.trim();
  if (body.url == null || body.url === "") {
    const computer = await ownedComputer(env, userId, instanceId);
    if (!computer) return notFound();
    if (isMacRow(computer) && !await macReaches(env, userId)) return fail("computer_unavailable", CLOUD_COMPUTER_UNAVAILABLE_SENTENCE, 409);
    // A Linux computer with no address is the wake route's to refuse.
    return null;
  }
  if (typeof body.url !== "string") return null;
  if (!await ownedComputer(env, userId, instanceId)) return notFound();
  const provider = providerFor(env);
  if (!provider) return noProviderKey();
  const normalized = (url: string) => url.trim().replace(/\/+$/, "").toLowerCase();
  let wakeUrl: string | null = null;
  try {
    wakeUrl = (await provider.getInstance(instanceId)).publicPorts.find((port) => port.port === WAKE_PORT)?.url ?? null;
  } catch (error) {
    if (error instanceof CloudProviderError) {
      reportUnreadableProviderResponse(error, "wake_url_check");
      return fail(error.code, error.message, 502);
    }
    throw error;
  }
  return wakeUrl && normalized(wakeUrl) === normalized(body.url) ? null : badRequest("That isn't this computer's wake address.");
}

const BILLING_PATHS = new Set<string>([CLOUD_PATHS.billingCheckout, CLOUD_PATHS.billingPortal, CLOUD_PATHS.billingExtraHours, CLOUD_PATHS.billingPlanCleanup, CLOUD_PATHS.billingFreeUnlock]);

/**
 * Where Stripe sends the person back: this server's own page, or the hosted
 * web client when the request asks for it (`returnTo: "web"`). The web
 * address is this server's own `WEB_CLIENT_ORIGIN`, never one the request
 * names, so no request can make Stripe send anyone anywhere else. Null for a
 * `returnTo` this server can't honour (an unknown value, or no web client).
 */
function billingReturnOf(env: CloudEnv, url: URL, returnTo: unknown, requestOrigin: string | null): BillingReturnUrlFor | null {
  if (returnTo === undefined) return accountReturnUrl(env, url.origin);
  if (returnTo !== "web") return null;
  const webOrigin = matchTrustedWebClientOrigin(requestOrigin, env)
    ?? trustedHttpsOrigin(env.WEB_CLIENT_ORIGIN, { requireExactOrigin: true });
  return webOrigin ? webReturnUrl(webOrigin) : null;
}

/** `POST /cloud/billing/checkout`: buy a plan, or change to another one. */
async function routeCheckout(
  env: CloudEnv,
  userId: string,
  body: Record<string, unknown>,
  back: BillingReturnUrlFor,
  offers: ReturnType<typeof cloudOffers>,
  { now, waitUntil }: CloudRequestContext,
): Promise<Response> {
  // Builds that know one paid plan send no body: that's Plus.
  if (body.plan !== undefined && !(body.plan === "plus" || (body.plan === "pro" && offers.pro) || (body.plan === "max" && offers.max))) {
    return badRequest("That plan isn't one DAEX Cloud offers.");
  }
  // A downgrade's pick: the computers ADE frees, and whether their work is pushed first.
  const cleanup = body.cleanup === undefined ? undefined : readPlanCleanupPick(body.cleanup);
  if (cleanup === null) return badRequest("Name the computers to free and whether to push their work first.");
  // A build from before Max reads a Max plan as Plus, so its "Move to Pro" would be a silent downgrade.
  // Builds that know Max say so (`knowsMax`); an older one changes a Max plan only in the billing portal.
  if (body.knowsMax !== true) {
    const bought = await env.DB.prepare("select plan, paid_plan, comp_plan from cloud_accounts where user_id = ?").bind(userId).first<Pick<AccountRow, "plan" | "paid_plan" | "comp_plan">>();
    if (bought && boughtPlanIdOf(bought) === "max") {
      logCloud("cloud.plan_change_old_build_refused", { userId });
      return fail("update_needed", "Update DAEX to change your Max plan, or change it in Manage billing.", 409);
    }
  }
  return json(await createCheckoutUrl(env, userId, back, now, isPaidPlanId(body.plan) ? body.plan : undefined, waitUntil, cleanup));
}

/** The billing routes, or null when `path` isn't one of them. */
async function routeBilling(request: Request, url: URL, path: string, env: CloudEnv, userId: string, { now, waitUntil }: CloudRequestContext): Promise<Response | null> {
  if (!BILLING_PATHS.has(path)) return null;
  if (request.method !== "POST") return notFound();
  if (!await takeRequest(env, userId, "billing", now)) return tooManyRequests();
  const offers = cloudOffers(env);
  try {
    // The desktop sends the portal no body, which reads as `{}`.
    const body = await readJson(request);
    if (!body) return badRequest(UNREADABLE_REQUEST_MESSAGE);
    if (path === CLOUD_PATHS.billingPortal || path === CLOUD_PATHS.billingFreeUnlock || path === CLOUD_PATHS.billingCheckout) {
      const back = billingReturnOf(env, url, body.returnTo, request.headers.get("origin"));
      if (!back) return badRequest("DAEX Cloud can't send you back there after billing.");
      if (path === CLOUD_PATHS.billingPortal) return json(await createPortalUrl(env, userId, back, now));
      // A card saved with no charge starts the free hours of a GitHub account younger than 30 days.
      if (path === CLOUD_PATHS.billingFreeUnlock) return json(await createFreeUnlockUrl(env, userId, back, { now, waitUntil }));
      return await routeCheckout(env, userId, body, back, offers, { now, waitUntil });
    }
    if (path === CLOUD_PATHS.billingPlanCleanup) {
      const pick = readPlanCleanupPick(body);
      if (!pick) return badRequest("Name the computers to free and whether to push their work first.");
      await pickPlanCleanup(env, userId, body.planId, pick, now);
      return json(await buildAccountState(env, userId, now, request));
    }
    if (typeof body.enabled !== "boolean") return badRequest(UNREADABLE_REQUEST_MESSAGE);
    await setExtraHours(env, userId, body.enabled, now);
    // A running phone may use extra credits: off, it is held to the balance at once.
    if (!body.enabled) await enforcePhoneAllowance(env, userId, now);
    return json(await buildAccountState(env, userId, now, request));
  } catch (error) {
    if (error instanceof CloudBillingError) return fail(error.code, error.message, error.status);
    throw error;
  }
}

/**
 * When a request settles the free plan for its computer: `use` for what
 * spends hours (a create or move, a copy, a wake), `read` for the account and
 * referral reads, null for the rest (they need no answer about it).
 */
function freePlanMomentOf(method: string, path: string): "read" | "use" | null {
  if (method === "GET" && (path === CLOUD_PATHS.account || path === CLOUD_PATHS.bootstrap || path === CLOUD_PATHS.referrals)) return "read";
  if (method !== "POST") return null;
  // A phone start settles them in `phones.ts`, once its access is known.
  if (path === CLOUD_PATHS.instances) return "use";
  const action = instanceRouteOf(path)?.action;
  return action === "start" || action === "fork" || action === "copy" ? "use" : null;
}

/**
 * A launch's start and an automation's Run now also make a computer. The
 * computer's free-plan claim never moved on them (a server launch may carry no
 * computer id), but the GitHub rules are the server's own, so they settle there too.
 */
function startsComputerElsewhere(method: string, path: string): boolean {
  if (method !== "POST") return false;
  return path === CLOUD_PATHS.launches || (path.startsWith(`${CLOUD_PATHS.automations}/`) && path.endsWith("/run"));
}

/** `/cloud/instances/<id>/<action>/<rest...>`, or null for any other path. */
function instanceRouteOf(path: string): { instanceId: string; action: string | undefined; rest: string[] } | null {
  if (!path.startsWith(`${CLOUD_PATHS.instances}/`)) return null;
  const [instanceId = "", action, ...rest] = path.slice(CLOUD_PATHS.instances.length + 1).split("/");
  return { instanceId, action, rest };
}

const CORS_METHODS = "GET, POST, PUT, DELETE";
// `x-ade-pricing`: the web client says it knows Pricing v3 (`CLOUD_PRICING_HEADER`).
const CORS_HEADERS = new Set(["authorization", "content-type", "x-ade-correlation-id", "x-ade-pricing", "if-none-match"]);

function withCors(response: Response, origin: string): Response {
  const headers = new Headers(response.headers);
  headers.set("access-control-allow-origin", origin);
  const existingExpose = headers.get("access-control-expose-headers");
  if (!existingExpose) {
    headers.set("access-control-expose-headers", "ETag");
  } else if (!existingExpose.split(",").some((header) => header.trim().toLowerCase() === "etag")) {
    headers.set("access-control-expose-headers", `${existingExpose}, ETag`);
  }
  headers.set("vary", "Origin");
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

/** A blocked account's GET of a route it may still read (CONTRACTS 4). */
function blockedMayRead(method: string, path: string): boolean {
  if (method !== "GET") return false;
  if (LAUNCH_FILE_ROUTE.test(path)) return false;
  return CLOUD_BLOCKED_READ_ROUTES.some((route) => path === route || path.startsWith(`${route}/`));
}

const EVENT_WAKES_ROUTE = /^\/cloud\/instances\/([^/]+)\/event-wakes$/;
const PR_WAKES_ROUTE = /^\/cloud\/instances\/([^/]+)\/pr-wakes$/;
/** `GET /cloud/bots/:botId/copy` (`cloudBotCopyPath`). */
const BOT_COPY_ROUTE = /^\/cloud\/bots\/([^/]+)\/copy$/;
/** `PUT /cloud/launches/:launch/files/:file`: a file for a launch or a queued message. */
const LAUNCH_FILE_ROUTE = /^\/cloud\/launches\/[^/]+\/files\/[^/]+$/;
/** `PUT /cloud/chats/:m/:c/proof/:artifact`: a saved chat's proof picture, from the computer's rest save. */
const CHAT_PROOF_ROUTE = /^\/cloud\/chats\/[^/]+\/[^/]+\/proof\/[^/]+$/;

/** The minute budget a write to these rows counts against (`takeRequest`); null for a read or another route. */
function writeBucketOf(path: string, method: string): CloudRequestBucket | null {
  if (method === "GET" || method === "HEAD" || method === "OPTIONS") return null;
  if ([CLOUD_PATHS.sessions, CLOUD_PATHS.git, CLOUD_PATHS.mentions, CLOUD_PATHS.capsules, CLOUD_PATHS.backups].some((route) => path.startsWith(`${route}/`))) return "uploads";
  if (path === CLOUD_PATHS.prProof || LAUNCH_FILE_ROUTE.test(path) || CHAT_PROOF_ROUTE.test(path)) return "uploads";
  // Saved-chat writes share the generous uploads budget (1,200/min); queued chat messages enforce their own dedicated limiter.
  if (path.startsWith(`${CLOUD_PATHS.chats}/`) && !chatMessagesRouteOf(path)) return "uploads";
  if (path === CLOUD_PATHS.launches && method === "POST") return "launch_write";
  if (path === CLOUD_EDGE_PATHS.limits || EVENT_WAKES_ROUTE.test(path) || PR_WAKES_ROUTE.test(path) || path.startsWith(`${CLOUD_PATHS.snapshots}/`)) return "settings";
  return null;
}

/** `/cloud/chats/:m/:c/messages[/:msg]`. */
function chatMessagesRouteOf(path: string): { machineKey: string; chatId: string; rest: string[] } | null {
  if (!path.startsWith(`${CLOUD_PATHS.chats}/`)) return null;
  const segments = path.slice(CLOUD_PATHS.chats.length + 1).split("/").map((segment) => {
    try {
      return decodeURIComponent(segment);
    } catch {
      return "";
    }
  });
  const [machineKey, chatId, action, ...rest] = segments;
  if (action !== "messages" || !machineKey || !chatId || !ROW_ID.test(machineKey) || !ROW_ID.test(chatId)) return null;
  return { machineKey, chatId, rest };
}

/** What a start of a server launch needs, for `POST /cloud/launches` and the queue's continue launch alike. */
function launchDepsFor(request: Request, env: CloudEnv, userId: string, provider: CloudProvider | null, ctx: CloudRequestContext): LaunchRouteDeps {
  const authorization = request.headers.get("authorization");
  // Read the same redacted, account-scoped metadata the picker sees.
  // Never read an unscoped credential into the launch service.
  const read = async (path: string): Promise<ApiConnectionResult> => {
    const url = new URL(path, request.url);
    const result = await routeApiConnections(new Request(url, { headers: request.headers }), url, path, env, userId);
    if (!result.ok) throw new Error("Couldn't check Cloud API connections.");
    return await result.json() as ApiConnectionResult;
  };
  return {
    provider,
    now: ctx.now,
    createComputer: (launchUserId, launchProvider, extras) => createComputer(env, launchUserId, launchProvider, { ...extras, clientRequest: request }, ctx),
    // When a create hit an upstream timeout and left a `pending:` reservation,
    // a launch status poll adopts the computer immediately instead of waiting
    // for the next minute cron tick.
    adoptMakingLaunch: provider
      ? async (launchId) => {
        const replayed = await replayAndFinish(env, provider, userId, launchId, ctx.now, ctx.waitUntil).catch((error) => {
          logCloud("cloud.launch_adopt_failed", {
            userId,
            launchId,
            code: error instanceof CloudProviderError ? error.code : error instanceof Error ? error.name : "unknown",
          });
          return null;
        });
        return replayed?.kind === "replayed" ? replayed.instance : null;
      }
      : undefined,
    gitCheck: (origin) => serverGitCheck(env, authorization, origin, userId),
    // A new launch makes a computer: the owner's kill switch and the hourly limit (never a replay of one).
    refuseNewLaunch: () => newWorkRefusal(env, userId, "launch", ctx.now, ctx.waitUntil),
    planLimitRefusal: async (isMac) => {
      const account = await loadAccount(env, userId, ctx.now);
      return (await computerLimitCheck(env, account, ctx.now) ?? (isMac ? null : await planDiskRefusal(env, account, DISK_ON_CREATE_GB)))?.response ?? null;
    },
    onProgress: (record) => noteAutomationLaunchProgress(env, record, { now: ctx.now }),
    waitUntil: ctx.waitUntil,
    onSnapshotReadyToBuild: async (args) => {
      await enqueueRepoSnapshotForComputer(
        env,
        {
          userId: args.userId,
          instanceId: args.instanceId,
          repoOrigin: args.repoOrigin,
          setupKey: args.setupKey,
          now: args.now,
        },
        { provider, jobDeps: moveDepsFor(env, provider, ctx), waitUntil: ctx.waitUntil },
      );
    },
    signInExtras: async () => {
      const account = await loadAccount(env, userId, ctx.now);
      const free = await freeModelsAccountState(env as GravityEnv, account, sponsoredRequester(request), ctx.now, request);
      const gate = freeModelGateOf(free);
      // A computer of the person's own: a machine of the account that is not one of its cloud computers.
      const own = await env.DB.prepare(`
        select 1 as one from machines m where m.user_id = ?
          and not exists (select 1 from cloud_computers c where c.user_id = m.user_id and c.machine_key = m.machine_key)
        limit 1
      `).bind(userId).first<{ one: number }>();
      return {
        daex: gate.kind !== "unavailable" ? { model: { modelId: SWITCH_FREE_MODEL.id, label: SWITCH_FREE_MODEL.displayName }, gate } : null,
        ownComputer: own != null,
      };
    },
    freeModelGate: async () => {
      const account = await loadAccount(env, userId, ctx.now);
      return freeModelGateOf(await freeModelsAccountState(env as GravityEnv, account, sponsoredRequester(request), ctx.now, request));
    },
    cloudKeyVersion: async (provider, explicit) => (await eligibleCloudKey(env, request.headers.get("authorization"), provider, explicit))?.keyVersion,
    cloudNativeKeyAllowed: async (harness, version, explicit) => {
      // Grok Build has one connection and no per-harness preference picker.
      // Check the same scoped, non-rejected key and its Cloud consent again.
      if (harness === "grok") {
        return (await eligibleCloudKey(env, request.headers.get("authorization"), harness, explicit))?.keyVersion === version;
      }
      const { preferences } = await read(connectionPreferencesPath);
      const vendor = nativeKeyProvider(harness);
      if (!preferences || !vendor) return false;
      const id = `key:${vendor}:default` as const;
      const target = { machineKey: DAEX_CLOUD_WHERE_KEY, harness };
      if (!isConnectionEnabled(preferences, target, id)) return false;
      const pinned = preferredConnection(preferences, target);
      return explicit || !pinned || (pinned.id === id && pinned.keyVersion === version);
    },
    cloudConnectionAvailable: async (route, mode, continuing) => {
      const { connections, nativeKeys } = await read(apiConnectionPath);
      const row = connections?.find(item => item.id === route.id);
      const base = row && apiBase(row.baseUrl);
      if (!row || !base || isLoopback(base) || base.protocol !== "https:" || row.revision !== route.revision
        || !whereAllowsMachine(row.where, null, true)) return false;
      if (route.harness === "opencode" && route.source) {
        // A Console key may cover both plans. The saved full registry id,
        // including the plan, is the only model the launch can request.
        if (row.openCodeConsole !== true || row.baseUrl !== OPEN_CODE_CONSOLE_BASE_URL || row.format !== "chat"
          || row.nativeKeyRef || !row.keyTail || row.headerNames.length || !matchesConsoleSource(row, "opencode", route.source)
          || !row.models.includes(route.model) || openCodeConsoleModelSource(route.model) !== route.source) return false;
      } else if (row.openCodeConsole || !(row.harnesses ?? ["opencode"]).includes(route.harness)
        || directConnectionReason(row, route.harness, mode, route.model)) return false;
      if (row.nativeKeyRef && !nativeKeys?.some(source => sameNativeKey(source.nativeKeyRef, row.nativeKeyRef)
        && whereAllowsMachine(source.where, null, true))) return false;
      if (continuing) return true;
      const { preferences } = await read(connectionPreferencesPath);
      return !!preferences && isConnectionEnabled(preferences, {
        machineKey: DAEX_CLOUD_WHERE_KEY, harness: route.harness,
      }, `api:${route.id}`);
    },
    wakeComputer: provider
      ? async (computer, options) => {
        const result = await wakeOwnedComputer(request, env, computer, provider, ctx, {
          reason: "bot_launch",
          wakeRequestClass: "bot_launch",
          adProof: options?.adProof,
          caller: options?.origin === "bot" ? "bot" : "person",
          checkAccountAndSignIn: true,
        });
        return result instanceof Response ? result : null;
      }
      : undefined,
  };
}

/**
 * `POST /cloud/instances/:id/use`, from the computer: real work on it (a
 * message drained, a person at its terminal). Moves `last_active_at`, which
 * calls an idle cleanup's delete off (`cameBack`, `claimDelete`), and marks
 * the use during a save like a person's start (`recordIdleUse`).
 *
 * `busy`: a Mac's brain keeps it awake, also for the launch's own clone and
 * sign-in wait. That is no person's use: their first work during the wait is
 * its own report (`noteRemoteWork` in cloudComputerRest.ts).
 */
async function handleComputerUse(request: Request, env: CloudEnv, computer: ComputerRow, now: number, waitUntil?: CloudWaitUntil): Promise<Response> {
  const busy = (await readJson(request))?.busy === true;
  // Only genuine user/agent work (`!busy`) advances `last_active_at` and resets wake-guard/timed-wake streaks.
  // Keep-awake pings (`busy: true`, sent every 5 min on Macs) must never mask an idle or hung computer as active.
  if (!busy) {
    await env.DB.batch(humanComputerActivityStatements(env, computer.instance_id, now));
    computer.last_active_at = Math.max(computer.last_active_at ?? 0, now);
  }
  // A Mac's busy brain: keep NoMac's idle clock from stopping it only while real work is present (fresh running
  // agents, fresh non-agent active work such as a shell build, recent `last_active_at` < 90m to cover older brains'
  // 60m `/use` throttle & quiet builds, or the first 30m after wake for initial launch clone/sign-in).
  // Fail safe (`allowTouch = true`) if D1 is transiently unreadable so a DB blip never drops a live keepalive.
  if (isMacRow(computer)) {
    let allowTouch = !busy;
    if (!allowTouch) {
      const recentlyWoken = now - (computer.last_awake_at ?? computer.created_at) < 30 * 60_000;
      const recentlyActive = computer.last_active_at != null && now - computer.last_active_at < 90 * 60_000;
      if (recentlyWoken || recentlyActive) {
        allowTouch = true;
      } else {
        try {
          const [activity, guard, machine, paidRow] = await Promise.all([
            env.DB.prepare("select running_agents, reported_at from cloud_computer_activity where instance_id = ?")
              .bind(computer.instance_id).first<{ running_agents: number; reported_at: number }>(),
            env.DB.prepare("select guard_active_at, active_work_at, timed_wake_streak, timed_wake_streak_active_at, timed_wake_window_start from cloud_wake_guards where instance_id = ?")
              .bind(computer.instance_id).first<{
                guard_active_at: number | null;
                active_work_at: number | null;
                timed_wake_streak: number | null;
                timed_wake_streak_active_at: number | null;
                timed_wake_window_start: number | null;
              }>(),
            computer.machine_key
              ? env.DB.prepare("select last_seen_at from machines where user_id = ? and machine_key = ?")
                .bind(computer.user_id, computer.machine_key).first<{ last_seen_at: number | null }>()
              : Promise.resolve(null),
            env.DB.prepare(`select 1 as paid from cloud_accounts where user_id = ? and (${PAID_RULES_SQL})`)
              .bind(computer.user_id).first<{ paid: number }>(),
          ]);
          const effectiveLastActiveAt = Math.max(computer.last_active_at ?? 0, guard?.guard_active_at ?? 0) || null;
          const staleHumanWork = effectiveLastActiveAt == null || now - effectiveLastActiveAt >= 90 * 60_000;
          const cappedFreeCron = paidRow == null && staleHumanWork && effectiveTimedWakeStreak(guard, now) >= TIMED_WAKE_CAP_FREE;
          const brainAlive = (activity?.reported_at != null && now - activity.reported_at < 15 * 60_000)
            || (machine?.last_seen_at != null && now - machine.last_seen_at < 15 * 60_000);
          const activeWork = !cappedFreeCron && (
            (activity?.running_agents ?? 0) > 0
            || (guard?.active_work_at != null && now - guard.active_work_at < 30 * 60_000)
            || !staleHumanWork
          );
          allowTouch = activeWork && brainAlive;
        } catch (error) {
          reportCloudFailure("cloud.mac_touch_guard_read_failed", { instanceId: computer.instance_id, message: error instanceof Error ? error.message : "unknown" });
          allowTouch = true;
        }
      }
    }
    if (allowTouch) {
      const touch = touchMac(env, computer, now).catch((error: unknown) => {
        reportCloudFailure("cloud.mac_touch_failed", { message: error instanceof Error ? error.message : "unknown" }, "cloud-mac");
      });
      if (waitUntil) waitUntil(touch);
      else await touch;
    }
  }
  // A busy report says only that something runs there, a timer's work too: it isn't a person's use (`timerIdle.ts`).
  if (!busy) {
    // A person at its terminal during a launch's free sign-in wait: the meter runs from here.
    if (computer.free_wake_started_at != null) await endSignInFreeAt(env, computer, now);
    // Before the launch's chat started, the server keeps the computer for the person (`launchComputerInUse`).
    await noteLaunchComputerUse(env, computer.instance_id, now);
  }
  // Not taken unless it is recorded: the computer sends it again (`noteRemoteWork`).
  const refused = await idleUseRefusal(env, computer, now, !busy, true);
  return refused ?? json({ ok: true });
}

/** The known features of a boot report, as the stored comma list; null when it sent none. */
function featuresOf(value: unknown): string | null {
  if (!Array.isArray(value)) return null;
  const known = CLOUD_COMPUTER_FEATURES.filter((feature) => value.includes(feature));
  return known.length ? known.join(",") : null;
}

const UPDATE_NEEDED_MESSAGE = "This computer runs an older DAEX that can't take messages while it sleeps. Open the lane and update the computer, then send again.";
/** Long enough for a woken computer's ADE to start and send what waits; a drain that runs longer goes on by itself. */
const DRAIN_EXEC_TIMEOUT_MS = 120_000;

/**
 * The queue's wake (CONTRACTS 3.1): every check `/start` makes, before the
 * message is stored, then the wake and the drain after the answer.
 */
function chatWakeFor(request: Request, env: CloudEnv, userId: string, provider: CloudProvider | null, ctx: CloudRequestContext, launchDeps: LaunchRouteDeps): ChatWake {
  const { now } = ctx;
  // The plan's refusals, for every send: the account's block, an outside agent
  // on the free plan, credits at `multiplierMilli` (the computer's size, or the
  // one a move that holds the send lands on, as `moveRefusal` checked it).
  // `message`: a person's message it is (Pricing v3: at 0 credits it is the computer's proof first, `adProof.ts`).
  const planRefusal = async (computer: ComputerRow, outsideAgent: boolean, multiplierMilli = computer.multiplier_milli, message?: { chatId: string; messageId: string }): Promise<Response | null> => {
    const accountBlock = await blockedNow(env, computer.user_id);
    if (accountBlock) return accountBlock;
    // A Mac the switch doesn't reach: refused before anything is stored, and no other computer is made for the lane.
    if (isMacRow(computer) && !await macReaches(env, computer.user_id)) return fail("computer_unavailable", CLOUD_COMPUTER_UNAVAILABLE_SENTENCE, 409);
    let { account, blocked } = await wakeBlocker(env, computer, now, multiplierMilli);
    if (blocked?.refusal === "out_of_hours" && !outsideAgent && message && multiplierMilli === computer.multiplier_milli) {
      const proof = await proveWakeMessage(env as GravityEnv, request, account, computer, message.chatId, message.messageId, now, ctx.waitUntil);
      ({ account, blocked } = await wakeAfterProof(env, computer, now, proof));
    }
    const outside = outsideAgentRefusal(account, outsideAgent);
    if (outside) {
      cloudActionTracker({ env, waitUntil: ctx.waitUntil, userId: computer.user_id, plan: planIdOf(account), comp: isCompAccount(account), origin: "agent", key: computer.instance_id, refusedAction: "wake", now }).refuse(outside);
      return outside.response;
    }
    return blocked?.response ?? null;
  };
  return {
    heldCheck: async (computer, { outsideAgent }, landsOn) => await planRefusal(computer, outsideAgent, landsOn?.multiplierMilli),
    check: async (computer, { outsideAgent, message }) => {
      const planRefused = await planRefusal(computer, outsideAgent, computer.multiplier_milli, message);
      if (planRefused) return planRefused;
      const wakeUpdating = isWakeBootUpdateInFlight(computer);
      if (computer.update_state === "updating" && !wakeUpdating) return fail("update_in_progress", new CloudUpdateInProgressError().message, 409);
      // A computer whose boot report didn't list `chat_queue` can't drain, and the image a
      // wake would update it to may have no drain either: the client wakes it and sends.
      // No report yet (a slow first boot, or a report that failed and retries) is not known
      // yet, not older: the message is kept, the wake boots it, and its report decides.
      if (computer.ade_version_at != null && !computer.ade_features?.split(",").includes("chat_queue")) {
        return fail("update_needed", UPDATE_NEEDED_MESSAGE, 409);
      }
      const awake = isMeteredStatus(computer.status);
      // A Mac is never past due (only Agent 37 suspends a computer), so it skips the list.
      if (!awake && provider && !isMacRow(computer)) {
        // The provider suspends a computer whose plan payment failed: the server's own sentence, before anything is stored.
        // Pass `[computer]` so `computerProvider.listInstances` calls Agent 37 while skipping Mac lookups.
        const listed = (await provider.listInstances(keepInstanceList(env, false), { rows: [computer] })).find((instance) => instance.id === computer.instance_id);
        if (listed?.pastDue) return fail("plan_past_due", CLOUD_PLAN_PAST_DUE_SENTENCE, 402);
      }
      const capped = await awakeRoom(env, computer, now, AWAKE_CAP_WAIT_MS);
      if (capped) return capped.response;
      const refused = await idleUseRefusal(env, computer, now, !outsideAgent && Boolean(message));
      if (refused) return refused;
      return { state: awake && !wakeUpdating && computer.idle_claimed_at == null ? "awake" : "waking" };
    },
    wakeAndDrain: async (computer, at, options) => {
      if (!provider) {
        reportCloudFailure("cloud.no_provider_key");
        return;
      }
      const humanActivity = options?.humanActivity !== false;
      const wakeReason = humanActivity ? "chat_message" : "automated_message";
      // Only a person's message clears timer-idle, advances `last_active_at`, and resets wake/timed-wake guards;
      // automated bot asks, MCP outside-agent sends, and remote-completion wakes preserve idle & timed-wake accounting.
      if (humanActivity) {
        await noteUsed(env, computer.instance_id);
        await env.DB.batch(humanComputerActivityStatements(env, computer.instance_id, now)).catch((error: unknown) => {
          reportCloudFailure("cloud.chat_wake_guard_reset_failed", { instanceId: computer.instance_id, message: error instanceof Error ? error.message : "unknown" });
        });
        computer.last_active_at = Math.max(computer.last_active_at ?? 0, now);
      }
      // Signed out, it is never woken or updated: the message is kept, and read when its brain starts after "Sign in
      // again". One that runs is still told: it can have signed in just now, and it reads its messages at its start
      // only. A failed read stops no message: nothing asks for this wake again.
      if (await isSignedOut(env, computer.instance_id).catch(() => false)) {
        if (!isRestingStatus(computer.status) && (await provider.getInstance(computer.instance_id).catch(() => null))?.status === "running") {
          at("drain");
          await provider.exec(computer.instance_id, CLOUD_COMPUTER_COMMANDS.drainMessages, DRAIN_EXEC_TIMEOUT_MS);
        }
        return;
      }
      if (isWakeBootUpdateInFlight(computer)) {
        // Already waking via an image update: if left asleep after the provider
        // swapped the image, finish booting it; if already running, ask it to
        // drain in case its startup drain ran just before this message arrived;
        // while still updating, the freshly booted brain drains on start.
        if (computer.status === "sleeping" || computer.status === "stopped") {
          const seen = await provider.getInstance(computer.instance_id).catch(() => null);
          if (!seen || !AWAKE_OR_WAKING_STATUSES.has(seen.status)) {
            at("wake");
            await finishRestingUpdateWake(env, provider, computer, now, wakeReason);
          }
        } else if (computer.status === "running" && !isMacRow(computer)) {
          await provider.exec(computer.instance_id, CLOUD_COMPUTER_COMMANDS.drainMessages, DRAIN_EXEC_TIMEOUT_MS).catch(() => undefined);
        }
        return;
      }
      const wasAwake = isMeteredStatus(computer.status) && computer.idle_claimed_at == null;
      // Asleep, or on its way up from that. One that still runs with a cleanup's claim on it did not sleep. The time is
      // not later than the row's read, or than the start of a wake under way: a new Sleep may have come since.
      let sleptAt = isMeteredStatus(computer.status) || isMacRow(computer) ? null : isRestingStatus(computer.status) ? now : computer.status_changed_at;
      if (sleptAt != null && isRestingStatus(computer.status) && now - computer.status_changed_at < JUST_RESTED_MS) {
        at("check_status");
        const seen = await settledStatus(provider, computer.instance_id);
        if (seen) sleptAt = seen === "running" ? null : Date.now();
      }
      let updated = false;
      if (!wasAwake) {
        at("wake");
        ({ updated } = await wakeOrUpdateComputer(env, provider, computer, now, wakeReason, undefined, humanActivity ? "server:user_message:chat_message" : "server:automated_message:chat_message"));
      }
      // A Mac that just started (`starting`/`waking`) or a Linux computer that just
      // started an image update on wake drains the queue when its brain boots; calling
      // exec while it is still booting/updating fails. A Mac that is already running
      // (including one that was idle-claimed and kept its brain across `startInstance`)
      // and a Linux computer resumed without an image update gets exec.
      if (!updated && (!isMacRow(computer) || isMeteredStatus(computer.status))) {
        at("drain");
        if (sleptAt != null) await drainAfterWake(provider, computer.instance_id, sleptAt);
        else await provider.exec(computer.instance_id, CLOUD_COMPUTER_COMMANDS.drainMessages, DRAIN_EXEC_TIMEOUT_MS);
      }
    },
    // A person's message to a resting chat: its proof for the new computer (`startServerLaunch`).
    startLaunch: (parsed) => startServerLaunch(env, userId, parsed, launchDeps, { request }),
    cancelLaunch: (launchId) => cancelServerLaunch(env, userId, launchId, launchDeps),
  };
}

/**
 * `/cloud/*` straight from a browser and a phone (C7). CORS is the
 * directory's rule (`handleRequest`): only the hosted web client's exact
 * origin, never `*`; a native caller sends no Origin and passes. Any other
 * Origin is refused before the token, D1 or the provider is touched.
 */
export async function handleCloudRequest(request: Request, env: CloudEnv, waitUntil?: CloudWaitUntil): Promise<Response> {
  const requestOrigin = request.headers.get("origin");
  const corsOrigin = matchTrustedWebClientOrigin(requestOrigin, env);
  if (request.method === "OPTIONS") {
    if (!corsOrigin) return fail("origin_not_allowed", "This origin can't call DAEX Cloud.", 403);
    const wanted = request.headers.get("access-control-request-method")?.toUpperCase() ?? "";
    if (!CORS_METHODS.split(", ").includes(wanted)) return fail("bad_request", "That method isn't allowed here.", 405);
    const requested = (request.headers.get("access-control-request-headers") ?? "")
      .split(",").map((header) => header.trim().toLowerCase()).filter(Boolean);
    if (requested.some((header) => !CORS_HEADERS.has(header))) return fail("origin_not_allowed", "Those headers aren't allowed.", 403);
    return new Response(null, {
      status: 204,
      headers: {
        "access-control-allow-origin": corsOrigin,
        "access-control-allow-headers": [...CORS_HEADERS].join(", "),
        "access-control-allow-methods": `${CORS_METHODS}, OPTIONS`,
        "access-control-max-age": "600",
        vary: "Origin",
      },
    });
  }
  if (requestOrigin && !corsOrigin) return fail("origin_not_allowed", "This origin can't call DAEX Cloud.", 403);
  const response = await routeCloudRequest(request, env, waitUntil);
  return corsOrigin ? withCors(response, corsOrigin) : response;
}

async function routeCloudRequest(request: Request, env: CloudEnv, waitUntil?: CloudWaitUntil): Promise<Response> {
  const url = new URL(request.url);
  const path = url.pathname.replace(/\/+$/, "") || "/";
  // The owner's block routes: CLOUD_OWNER_TOKEN is the proof, never an account token.
  if (isCloudOwnerRequest(path)) {
    return providerCall(() => handleCloudOwnerRequest(request, env, path, { provider: providerFor(env), now: Date.now(), waitUntil }));
  }
  // NoMac's webhook: its own signature is the proof, never an account token.
  if (isNomacWebhookRequest(path, request.method)) return handleNomacWebhook(request, env, Date.now(), waitUntil);
  // The phone viewer page is static: the view link's `#` part (never sent here) names the phone.
  if (isPhoneViewerRequest(path, request.method)) return handlePhoneViewer();
  // Expo Go for a phone to download: the link's own signature is the proof, never an account token.
  if (isExpoGoFileRequest(path, request.method)) return handleExpoGoFile(request, env, Date.now());
  // The provider's status webhook: its Standard Webhooks signature is the proof, never an account token.
  if (isAgent37WebhookRequest(path, request.method)) return handleAgent37Webhook(request, env, Date.now(), { provider: providerFor(env), waitUntil });
  // Photon's events for people texting their scout: its Standard Webhooks signature is the proof.
  if (isScoutTextsWebhookRequest(path, request.method)) {
    return handleScoutTextsWebhook(request, env, Date.now(), waitUntil, {
      wakeBotComputer: (userId, botId, hookId, at) => wakeScoutForText(env, userId, botId, hookId, at),
    });
  }
  // The new computer's join has no account token yet: its one-time code is the proof.
  if (isLaunchJoinRequest(path, request.method)) {
    return providerCall(() => handleLaunchJoin(request, env, path, { provider: providerFor(env), now: Date.now() }));
  }
  // The webhook relay's forward of a cloud automation's delivery: the hook's own signature is the proof.
  if (isAutomationDeliveryRequest(path, request.method)) {
    const now = Date.now();
    const provider = providerFor(env);
    return providerCall(() => handleAutomationDelivery(request, env, path, {
      provider,
      now,
      createComputer: (userId, launchProvider, extras) => createComputerSettled(env, userId, launchProvider, extras, { now, waitUntil }),
    }));
  }
  // The webhook relay's read of the accounts deleted in the last day: the same shared secret.
  if (isDeletedAccountsListRequest(path)) return handleDeletedAccountsList(request, env);
  // The webhook relay's event wake: its shared secret is the proof, no account token.
  if (isInternalEventWakeRequest(path)) {
    const answered = providerCall(() => handleInternalEventWake(request, env, (computer, now) => eventWakeComputer(env, computer, now), Date.now(), waitUntil));
    // The relay hangs up after 10 s and a computer can take longer to start: held, so a wake it began still finishes.
    waitUntil?.(answered.catch(() => undefined));
    return answered;
  }
  // The webhook relay's word about a pull request, for DAEX Verify: the same shared secret.
  if (isVerifyEventRequest(path)) {
    const now = Date.now();
    const provider = providerFor(env, waitUntil);
    return handleVerifyEvent(request, env, now, { provider, waitUntil, jobDeps: moveDepsFor(env, provider, { now, waitUntil }) });
  }
  // Scoped single-run Verify runner callbacks (bearer token hashed in `cloud_verify_runners`, never a Clerk JWT or vault access).
  if (isVerifyRunnerRequest(path)) {
    const now = Date.now();
    const provider = providerFor(env, waitUntil);
    const cloudDeps = { provider, waitUntil, jobDeps: moveDepsFor(env, provider, { now, waitUntil }) };
    return providerCall(() => handleVerifyRunnerRequest(
      request,
      env,
      path,
      now,
      {
        updateRun: (userId, runId, body, at) => updateVerifyRunForCaller(env, userId, runId, body, at, cloudDeps),
        publishRun: (userId, runId, at) => publishVerifyRunForCaller(env, userId, runId, at, cloudDeps),
        reportSnapshot: (userId, repo, body, at) => reportVerifySnapshotForCaller(
          env,
          userId,
          repo,
          body,
          at,
          (snapshotAt, targetRepo, { environmentConfig }, lastRefreshAt) =>
            refreshSnapshotFromVerify(
              env,
              { userId, repo: targetRepo, at: snapshotAt, policy: environmentConfig.snapshotRefreshPolicy, lastRefreshAt, now: at },
              { provider, jobDeps: cloudDeps.jobDeps, waitUntil, eagerFork: true },
            ),
        ),
      },
      provider,
    ));
  }
  const caller = await authenticate(request, env);
  if (!caller.ok) {
    return caller.reason === "authentication unavailable"
      ? fail("unavailable", "DAEX Cloud can't check your sign-in right now. Try again soon.", 503)
      : fail("unauthorized", "Sign in to DAEX to use DAEX Cloud.", 401);
  }
  // A computer removed from the account (its key in `X-ADE-Machine-Key`) is
  // signed out here too; the routes that hold secrets also want a token
  // issued after the account's latest removal.
  const secrets = holdsAccountSecrets(path);
  const signedOut = await refuseSignedOutMachine(
    request,
    caller.userId,
    env,
    secrets ? { tokenIssuedAtMs: caller.tokenIssuedAtMs } : undefined,
  );
  if (signedOut) return signedOut;
  // The relay calls made for this request carry its computer's key. On a
  // secrets route, a relay that asked for a renewed token is answered the same
  // way here. Any other route keeps its own answer: it reads a vault it
  // couldn't open as unknown.
  const relayCaller = relayCallerOf(request);
  const callerEnv: RelayEnv = { ...env, relayCaller };
  const routed = await routeAccountRequest(request, callerEnv, url, path, caller.userId, waitUntil);
  if (secrets && relayCaller.tokenStale) {
    await routed.body?.cancel().catch(() => {});
    return accountTokenStaleResponse();
  }
  return knowsPricingV3(request) ? wayOutHere(request, env, caller.userId, routed) : todaysOutOfHours(env, caller.userId, routed);
}

/**
 * Free's ways out, `[ads off, ads on, no ads here]`, for Linux and for a Mac:
 * the last is what a never-asked account hears where there are no ads (the
 * paid ways only). Built with the same functions that write the refusal, so
 * they can't drift apart.
 */
const WAY_OUT_SETS: readonly (readonly [off: string, on: string, none: string])[] = [
  [outOfHoursSentence(false, "ads_off"), outOfHoursSentence(false, "ads_on"), outOfHoursSentence(false, null)],
  [macOutOfHoursSentence(MAC_WAY_OUT.ads_off), macOutOfHoursSentence(MAC_WAY_OUT.ads_on), macOutOfHoursSentence(MAC_WAY_OUT.plan)],
  [agentLaneOutOfHours("ads_off"), agentLaneOutOfHours("ads_on"), agentLaneOutOfHours(null)],
];

/**
 * An app that knows Pricing v3: the `out_of_hours` refusal is written with no
 * request (`freeSmallWayOut`), so it can name the wrong way out for this
 * request's place: "with ads on" where the person's next message already
 * starts Small at the price with ads (ads start on, never answered), "send a
 * message" where that message wouldn't count (a notice delivered in one state,
 * asked from one where ads start off), or either where there are no ads at
 * all. Worded for this request's place: ads on here (`adsOnHere`), ads
 * offered here, or none here (the paid ways only, whatever was answered
 * elsewhere).
 */
async function wayOutHere(request: Request, env: CloudEnv, userId: string, response: Response): Promise<Response> {
  if (response.status !== 402) return response;
  const body = await response.clone().json().catch(() => null) as { error?: { code?: unknown; message?: unknown } } | null;
  const message = body?.error?.code === "out_of_hours" ? body.error.message : undefined;
  const sentences = WAY_OUT_SETS.find((set) => set.slice(0, 2).includes(message as string));
  if (!sentences) return response;
  const who = sponsoredRequester(request);
  const now = Date.now();
  const here = !adsCountryHas(env as GravityEnv, who.country) ? sentences[2]
    : sentences[adsOnHere(env as GravityEnv, await readConsent(env, userId), await loadAccount(env, userId, now), who, true, now) ? 1 : 0];
  return here === message ? response : fail("out_of_hours", here, 402);
}

/**
 * The sentences only `outOfHours` writes when it names no GitHub hold, and an agent's lane's words for them: the
 * ones an old app reads as before Pricing v3.
 */
const OUT_OF_HOURS_SENTENCES: ReadonlySet<string> = new Set(
  [null, ...Object.keys(SMALL_WAY_OUT) as (keyof typeof SMALL_WAY_OUT)[]].flatMap((wayOut) => [outOfHoursSentence(false, wayOut), agentLaneOutOfHours(wayOut)]),
);

/**
 * Old apps, until the minimum version blocks them: an `out_of_hours` refusal
 * to an app with no `X-ADE-Pricing: 3` reads as before Pricing v3. It can't
 * prove a message (`/cloud/sponsored/sent`) to wake Small at the price with
 * ads, so no such way out; Small is named free by its look, as it runs for it.
 */
async function todaysOutOfHours(env: CloudEnv, userId: string, response: Response): Promise<Response> {
  if (response.status !== 402) return response;
  const body = await response.clone().json().catch(() => null) as { error?: { code?: unknown; message?: unknown; freeGithub?: unknown } } | null;
  const error = body?.error;
  if (error?.code !== "out_of_hours" || error.freeGithub != null || typeof error.message !== "string" || !OUT_OF_HOURS_SENTENCES.has(error.message)) return response;
  const account = await loadAccount(env, userId, Date.now());
  return outOfHours(account, await smallUsesNoHoursToday(env as GravityEnv, account));
}

/** The cloud routes that read the account vault's secrets or use its credentials (`refuseSignedOutMachine`'s `secrets`). */
function holdsAccountSecrets(path: string): boolean {
  return path === apiConnectionPath || path.startsWith(apiConnectionPath + "/")
    || path === CLOUD_PATHS.signIns
    || path.startsWith(`${CLOUD_PATHS.signIns}/`)
    || path === CLOUD_PATHS.upstreamGithubToken
    || path === CLOUD_EDGE_PATHS.limits
    || path === CLOUD_EDGE_PATHS.accountSecrets
    || path === CLOUD_EDGE_PATHS.cto
    || path === CLOUD_EDGE_PATHS.botsShelf
    || BOT_COPY_ROUTE.test(path)
    || path === CLOUD_EDGE_PATHS.linearQuery
    || path === CLOUD_EDGE_PATHS.jiraSearch
    || path === CLOUD_EDGE_PATHS.jiraIssue;
}

async function routeAccountRequest(request: Request, env: CloudEnv, url: URL, path: string, userId: string, waitUntil?: CloudWaitUntil): Promise<Response> {
  const caller = { userId };
  // Every account may use ADE Cloud, except one the owner blocked (`safety.ts`).
  const blocked = await isCloudBlockedForRequest(env, caller.userId, request);
  if (path === CLOUD_PATHS.access) {
    // Older apps still ask before they show ADE Cloud. A blocked account still reads what it has.
    if (request.method !== "GET") return fail("not_found", NOT_FOUND_MESSAGE, 404);
    return json((blocked ? { enabled: false, readOnly: true, reason: ACCOUNT_BLOCKED_MESSAGE } : { enabled: true }) satisfies CloudAccess);
  }
  // A blocked account reads what ADE Cloud keeps for it (GET only, `CLOUD_BLOCKED_READ_ROUTES`) and does nothing.
  if (blocked && !blockedMayRead(request.method, path)) {
    captureCloudSafety(env, waitUntil, caller.userId, "blocked_route_hit", "cloud", Date.now(), { operation: "cloud" });
    return accountBlocked();
  }
  if (blocked && path === CLOUD_PATHS.account) {
    return await jsonWithEtag(request, { ...(await buildAccountState(env, caller.userId, Date.now(), request)), blocked: true });
  }
  if (blocked && path === CLOUD_PATHS.bootstrap) {
    return await handleCloudBootstrap({
      request,
      env,
      userId: caller.userId,
      now: Date.now(),
      blocked: true,
    });
  }
  if (isCloudWakeRequest(url)) {
    if (!await takeRequest(env, caller.userId, "cloud_wake", Date.now())) return tooManyRequests();
    // Scheduled work is refused at 0 hours; a timed wake would break the stop.
    if (request.method === "PUT") {
      const accountBlock = await blockedNow(env, caller.userId);
      if (accountBlock) return accountBlock;
      // Read once: the ownership check and the wake handler share this body.
      // Reading a clone with the bounded reader can wait on the other branch.
      const body = await readBoundedJson(request, 4096);
      const refused = await refuseForeignWake(body, env, caller.userId);
      if (refused) return refused;
      // At 0 hours only a computer whose size uses hours can't take a timed wake: a Small one can.
      const computer = typeof body?.instanceId === "string" ? await ownedComputer(env, caller.userId, body.instanceId.trim()) : null;
      if (computer) {
        const { blocked } = await wakeBlocker(env, computer, Date.now());
        if (blocked) return blocked.response;
      }
      return handleCloudWakeRequest(request, env, Date.now(), body, caller.userId);
    }
    return handleCloudWakeRequest(request, env, Date.now(), undefined, caller.userId);
  }

  if (path === apiConnectionPath || path.startsWith(apiConnectionPath + "/")) {
    const expectedUserId = url.searchParams.get("expectedUserId");
    if (expectedUserId !== null && expectedUserId !== userId) {
      return fail("stale", "Your account changed. Reopen Providers.", 409);
    }
    const bucket = request.method === "POST" ? "api_connection_checks" : "api_connections";
    if (!await takeRequest(env, userId, bucket, Date.now())) return tooManyRequests();
    return routeApiConnections(request, url, path, env, userId);
  }

  const provider = providerFor(env, waitUntil);
  const now = Date.now();
  const ctx: CloudRequestContext = { now, waitUntil };
  // Enforce write buckets before preloading/settling account state so flooded launch/upload POSTs reject cheaply.
  const writeBucket = writeBucketOf(path, request.method);
  if (writeBucket && !await takeRequest(env, caller.userId, writeBucket, now)) return tooManyRequests();
  // One free plan per computer (`freePlan.ts`) and per GitHub account (`freePlanGithub.ts`): settled before the request's own hours check.
  const freePlanMoment = freePlanMomentOf(request.method, path);
  let preloadedAccount: AccountRow | undefined;
  if (freePlanMoment || startsComputerElsewhere(request.method, path)) {
    preloadedAccount = await loadAccount(env, caller.userId, now);
    const computerChanged = freePlanMoment
      ? await settleFreePlanComputer(env, preloadedAccount, readComputerSignal(request), freePlanMoment, ctx)
      : false;
    const githubChanged = await settleFreePlanGithub(env, preloadedAccount, ctx);
    // If either settle updated `cloud_accounts` (e.g. `included_milli`,
    // `free_refused_at`, or `free_github_hold`), reload fresh in `buildAccountState`.
    if (computerChanged || githubChanged) preloadedAccount = undefined;
    // An accepted promo code not paid yet, on an account that has used DAEX Cloud: a start's own payment that failed,
    // or a computer the tick adopted. One primary-key read when there is none.
    if (freePlanMoment === "read" && await payPromoQuietly(env, caller.userId, ctx) !== "none") preloadedAccount = undefined;
  }
  if (path === CLOUD_PATHS.account) {
    return request.method === "GET"
      ? await jsonWithEtag(request, await buildAccountState(env, caller.userId, now, request, { account: preloadedAccount }))
      : notFound();
  }
  if (path === CLOUD_PATHS.bootstrap) {
    if (request.method !== "GET") return notFound();
    const includeInstances = url.searchParams.get("instances") !== "0";
    return await handleCloudBootstrap({
      request,
      env,
      userId: caller.userId,
      now,
      blocked: false,
      preloadedAccount,
      loadInstances: includeInstances && provider
        ? (preloaded) => buildInstancesPayload(env, caller.userId, provider, preloaded, ctx.waitUntil)
        : undefined,
    });
  }
  // The ADE Cloud iPhone: no computer, so no provider (`phones.ts`). Chat links and Revyl driver polls have their own buckets.
  if (path === CLOUD_PATHS.phoneChat && request.method === "POST") {
    if (!await takeRequest(env, caller.userId, "phone_chat", now)) return tooManyRequests();
  } else if (path === CLOUD_PATHS.phoneCall && request.method === "POST") {
    if (!await takeRequest(env, caller.userId, "phone_call", now)) return tooManyRequests();
  } else if (path === CLOUD_PATHS.phone || path.startsWith(`${CLOUD_PATHS.phone}/`)) {
    if (!await takeRequest(env, caller.userId, request.method === "GET" ? "phone_read" : "phone_write", now)) return tooManyRequests();
  }
  const phone = await routePhone(request, path, env, caller.userId, now, waitUntil);
  if (phone) return phone;
  const referrals = await routeReferrals(request, path, env, caller.userId, ctx);
  if (referrals) return referrals;
  // A first agent run, for a Gravity ad that brought the account (`gravityAdvertiser.ts`): one row write, no provider.
  if (path === CLOUD_PATHS.firstAgentRun && !await takeRequest(env, caller.userId, "first_agent_run", now)) return tooManyRequests();
  const firstAgentRun = await routeFirstAgentRun(request, path, env, caller.userId, waitUntil);
  if (firstAgentRun) return firstAgentRun;
  const surveyRewards = await routeSurveyRewards(request, path, env, caller.userId, ctx);
  if (surveyRewards) return surveyRewards;
  const billing = await routeBilling(request, url, path, env, caller.userId, ctx);
  if (billing) return billing;
  // Sponsored cards and the Index (`gravity.ts`): rows and Gravity only, no provider.
  if (path.startsWith("/cloud/sponsored/")) {
    // A person's messages and starts have their own minute (one each, on every device): a proof never waits on a card's.
    // Answers about cards have their own hour.
    const bucket = path === CLOUD_PATHS.sponsoredSent ? "sponsored_sent" : path === CLOUD_PATHS.sponsoredStarted ? "sponsored_started"
      : path === CLOUD_PATHS.sponsoredConsent ? "sponsored_consent" : "sponsored";
    // Ad POSTs take this same minute in handleAd, after recognizing the read-only blocker probe.
    const adPost = path === CLOUD_PATHS.sponsoredAd && request.method === "POST";
    if (!adPost && !await takeRequest(env, caller.userId, bucket, now)) {
      return tooManyRequests(bucket !== "sponsored_consent" ? undefined
        : knowsPricingV3(request) ? "Too many answers about ads from this account in the last hour. Try again later."
          : "Too many answers about sponsored cards from this account in the last hour. Try again later.");
    }
    const sponsored = await routeSponsored(request, path, env, caller.userId, now, waitUntil);
    if (sponsored) return sponsored;
  }
  // ADE Free Models (`freeModels.ts`): rows and Gravity only, no provider. Each route takes its own minute.
  if (path.startsWith("/cloud/free-models/")) {
    const freeModels = await routeFreeModels(request, path, env, caller.userId, now, waitUntil);
    if (freeModels) return freeModels;
  }
  // DAEX Upstream (`upstream.ts`): rows and GitHub's public API only, no provider.
  const upstream = await routeUpstream(request, url, path, env, caller.userId, now, waitUntil);
  if (upstream) return upstream;
  // DAEX Verify (`verify.ts`): rows, GitHub, webhook relay, and zero-token disposable Cloud runners.
  if (path.startsWith(`${CLOUD_PATHS.verify}/`)) {
    const cloudDeps = { provider, waitUntil, jobDeps: moveDepsFor(env, provider, ctx) };
    return providerCall(async () => (await routeVerify(request, path, env, caller.userId, now, (at, repo, { environmentConfig }, lastRefreshAt) =>
      refreshSnapshotFromVerify(env, { userId: caller.userId, repo, at, policy: environmentConfig.snapshotRefreshPolicy, lastRefreshAt, now }, { provider, jobDeps: cloudDeps.jobDeps, waitUntil, eagerFork: true }), cloudDeps)) ?? notFound());
  }
  // ADE without a computer: rows and R2 only; a send wakes or launches through the provider.
  if (path === CLOUD_PATHS.projectsOverview) {
    return request.method === "GET" ? handleProjectOverview(url, env, caller.userId, now, request) : notFound();
  }
  if (path === CLOUD_PATHS.sessions || path.startsWith(`${CLOUD_PATHS.sessions}/`)) return routeSessionCopies(request, url, path, env, caller.userId, now, waitUntil, provider);
  if (path === CLOUD_PATHS.git || path.startsWith(`${CLOUD_PATHS.git}/`)) return routeGitSummaries(request, url, path, env, caller.userId, now);
  if (path.startsWith(`${CLOUD_PATHS.mentions}/`)) return routeMentionSnapshots(request, url, path, env, caller.userId, now);
  if (path.startsWith(`${CLOUD_PATHS.capsules}/`)) return routeForkCapsules(request, path, env, caller.userId, now);
  // Lane backups: rows and R2 only, so a person gets their work back with no wake and no hours.
  if (path === CLOUD_PATHS.backups || path.startsWith(`${CLOUD_PATHS.backups}/`)) return routeLaneBackups(request, url, path, env, caller.userId, now);
  // Per-repo warm snapshots: strictly scoped to the authenticated account.
  if (path === CLOUD_PATHS.snapshots || path.startsWith(`${CLOUD_PATHS.snapshots}/`)) {
    return providerCall(async () => (await routeRepoSnapshots(request, env, caller.userId, path, {
      provider,
      now,
      waitUntil,
      jobDeps: moveDepsFor(env, provider, ctx),
    })) ?? notFound());
  }
  const chatMessages = chatMessagesRouteOf(path);
  if (chatMessages) {
    return providerCall(() => routeChatMessages(request, env, caller.userId, chatMessages.machineKey, chatMessages.chatId, chatMessages.rest, {
      now,
      waitUntil,
      antigravityRemote: url.searchParams.get(CLOUD_LAUNCH_ANTIGRAVITY_REMOTE_QUERY) === "1",
      codexTerminal: url.searchParams.get(CLOUD_LAUNCH_CODEX_TERMINAL_QUERY) === "1",
      wake: chatWakeFor(request, env, caller.userId, provider, ctx, launchDepsFor(request, env, caller.userId, provider, ctx)),
    }));
  }
  const computerRoute = instanceRouteOf(path);
  if (computerRoute && (computerRoute.action === "messages" || computerRoute.action === "use")) {
    if (!CLOUD_INSTANCE_ID.test(computerRoute.instanceId)) return notFound();
    const computer = await ownedComputer(env, caller.userId, computerRoute.instanceId);
    if (!computer) return notFound();
    if (computerRoute.action === "messages") return routeComputerMessages(request, env, computer, computerRoute.rest, now);
    if (computerRoute.rest.length || request.method !== "POST") return notFound();
    return handleComputerUse(request, env, computer, now, waitUntil);
  }
  // Hosted PR proof upload fallback (ADE-343): R2 + D1 daily cap, no provider.
  if (path === CLOUD_PATHS.prProof) {
    return handleUploadPrProof(request, url, env, caller.userId, now);
  }
  // Saved chats need no provider: they stay readable when the computer can't be.
  if (path === CLOUD_PATHS.chats || path.startsWith(`${CLOUD_PATHS.chats}/`)) {
    const edited = await routeSessionEdits(request, path, env, caller.userId, now, waitUntil, async (computer) => {
      if (provider) await tellOfEdits(provider, computer);
    }, provider);
    if (edited) return edited;
    return routeSavedChats(request, url, path, env, caller.userId, now, waitUntil, provider);
  }
  if (path === CLOUD_PATHS.runnerChatsArchived) return routeRunnerChatsArchived(request, env, caller.userId, now);
  if (path === CLOUD_PATHS.runnerMembership) return routeRunnerMembership(request, env, caller.userId, now);
  if (path === CLOUD_PATHS.runnerLane) return routeRunnerLane(request, env, caller.userId, now);
  if (path === CLOUD_PATHS.runnerChat) return handleRunnerChatMove(request, env, caller.userId, now);
  // Lanes without a computer are rows only: readable with no provider, like saved chats.
  if (path === CLOUD_PATHS.lanesWithoutComputer || path.startsWith(`${CLOUD_PATHS.lanesWithoutComputer}/`)) {
    // A forgotten lane's chats under every computer go with it; its saved work is kept for the undo.
    // A lane moved to the person's own machine keeps what moved there (and its backups when that lane has other work).
    return routeLanesWithoutComputer(request, path, env, caller.userId, async (laneId, keep) => {
      if (!keep && !await releaseBorrowedComputersForLane(env, caller.userId, laneId, { provider, now, waitUntil })) {
        throw new Error("The computers this lane's chats borrowed could not be released.");
      }
      await deleteSavedChatsForLaneEverywhere(env, caller.userId, laneId, keep?.toMachineKey ?? null);
      if (!keep) return [
        ...laneRunnerReleaseStatements(env, caller.userId, laneId, now, "kept"),
        ...await keepForgottenLaneStatements(env, caller.userId, laneId, now),
      ];
      return keep.keepBackups ? [] : removeCopiesOfMovedLane(env, caller.userId, laneId, now, keep.verifiedGit);
    }, () => macReaches(env, caller.userId));
  }
  if (path === CLOUD_PATHS.deletedLanes || path.startsWith(`${CLOUD_PATHS.deletedLanes}/`)) return routeDeletedLanes(request, path, env, caller.userId, now);
  if (path === CLOUD_PATHS.laneArchive) return routeLaneArchiveAsks(request, env, caller.userId);
  if (path.startsWith(`${CLOUD_PATHS.laneArchive}/`)) return routeLaneArchive(request, path, env, provider, caller.userId, now);
  // The account vault's ADE Cloud sign-ins, for the web (status only), and the model list: no provider needed.
  if (path === CLOUD_PATHS.signIns || path.startsWith(`${CLOUD_PATHS.signIns}/`)) {
    if (!await takeRequest(env, caller.userId, "vault_reads", now)) return tooManyRequests();
    return routeAccountSignIns(request, path, env, caller.userId, now, waitUntil);
  }
  // Account data and integrations with no computer; no provider needed.
  if (path === CLOUD_EDGE_PATHS.limits) return routeCloudAlwaysAllow(request, env);
  if (path === CLOUD_EDGE_PATHS.accountSecrets) {
    if (!await takeRequest(env, caller.userId, "vault_reads", now)) return tooManyRequests();
    return routeAccountSecrets(request, url, env, caller.userId);
  }
  if (path === CLOUD_EDGE_PATHS.cto) {
    if (!await takeRequest(env, caller.userId, "vault_reads", now)) return tooManyRequests();
    return routeCtoCopy(request, url, env, caller.userId);
  }
  // DAEX Scouts: a bot's memory copy and the shared shelf, from the account vault with the caller's bearer; nothing wakes.
  const botCopy = BOT_COPY_ROUTE.exec(path);
  if (path === CLOUD_EDGE_PATHS.botsShelf || botCopy) {
    if (!await takeRequest(env, caller.userId, "bot_reads", now)) return tooManyRequests();
    if (botCopy) {
      let botId = "";
      try {
        botId = decodeURIComponent(botCopy[1]!);
      } catch {
        return notFound();
      }
      return routeBotCopy(request, url, env, caller.userId, botId);
    }
    return routeBotShelf(request, url, env, userId);
  }
  // Texting a scout from Messages: rows, Photon and the two relays, no computer.
  if (isScoutTextsRequest(path)) return routeScoutTexts(request, path, env, caller.userId, now, waitUntil);
  if (path === CLOUD_EDGE_PATHS.linearQuery) return routeLinearQuery(request, env, caller.userId, now, waitUntil);
  if (path === CLOUD_EDGE_PATHS.jiraSearch) return routeJiraSearch(request, env, caller.userId, now);
  if (path === CLOUD_EDGE_PATHS.jiraIssue) return routeJiraIssue(request, env, caller.userId, now);
  const eventWakes = EVENT_WAKES_ROUTE.exec(path);
  if (eventWakes) return CLOUD_INSTANCE_ID.test(eventWakes[1]!) ? routeEventWakeSubscription(request, env, caller.userId, eventWakes[1]!, now) : notFound();
  const prWakes = PR_WAKES_ROUTE.exec(path);
  if (prWakes) return CLOUD_INSTANCE_ID.test(prWakes[1]!) ? routePrWakeSubscription(request, env, caller.userId, prWakes[1]!, now) : notFound();
  if (path === CLOUD_PATHS.models) return handleCloudModels(request, env, caller.userId);
  // The server launcher: a launch's record reads with no provider; only the start and a cancel need it.
  if (path === CLOUD_PATHS.launches || path.startsWith(`${CLOUD_PATHS.launches}/`)) {
    return providerCall(() => routeLaunches(request, path, env, caller.userId, launchDepsFor(request, env, caller.userId, provider, ctx)));
  }
  // Automations on ADE Cloud: rows only, except a run's start (Run now), which makes a computer.
  if (path === CLOUD_PATHS.automations || path.startsWith(`${CLOUD_PATHS.automations}/`)) {
    const checkAutomationGate = async (): Promise<Response | null> => {
      const account = preloadedAccount ?? await loadAccount(env, caller.userId, now);
      const network = await unverifiedLimit(env, request, account, "cloud_create", now, waitUntil);
      if (network.refusal) return network.refusal;
      await settleIfFreeGithubHeld(env, account, { now, waitUntil });
      const gateOpen = (await readCloudSettings(env)).free_github_gate === "open";
      if (isFreeGithubHeld(account) && (gateOpen || account.free_github_hold !== "no_github")) {
        const hold = await freePlanGithubOf(env, account);
        return fail("free_github_hold", hold.sentence ?? "This account's free plan is on hold.", 403);
      }
      if (await isUnverifiedFreeAccount(env, account) && !gateOpen) {
        return fail("github_required", "Connect GitHub or add a card to run cloud automations.", 403);
      }
      return null;
    };
    if (request.method === "POST" && (path === CLOUD_PATHS.automations || path.endsWith("/run"))) {
      const refused = await checkAutomationGate();
      if (refused) return refused;
    }
    return providerCall(() => routeAutomations(request, url, path, env, caller.userId, {
      provider,
      now,
      checkRegisterGate: checkAutomationGate,
      // The request was counted above, including runs queued for later.
      createComputer: (userId, launchProvider, extras) => createComputer(env, userId, launchProvider, extras, ctx),
    }));
  }
  // A server move's record reads with no provider; a cancel undoes what the move made when one is there.
  if (path === CLOUD_PATHS.moves || path.startsWith(`${CLOUD_PATHS.moves}/`)) {
    return providerCall(() => routeMoves(request, path, env, caller.userId, moveDepsFor(env, provider, ctx)));
  }
  // A server free's record; a watched one runs its due step after the answer.
  if (path.startsWith(`${CLOUD_PATHS.frees}/`)) return providerCall(() => routeFrees(request, path, env, caller.userId, moveDepsFor(env, provider, ctx)));
  // A server copy's record reads with no provider; a watched one runs its due step after the answer, and a cancel deletes the copy.
  if (path === CLOUD_PATHS.copies || path.startsWith(`${CLOUD_PATHS.copies}/`)) {
    return providerCall(() => routeCopies(request, path, env, caller.userId, moveDepsFor(env, provider, ctx)));
  }
  // The job's rows only; the minute cron does the work.
  if (path === CLOUD_PATHS.projectComputersDelete || path.startsWith(`${CLOUD_PATHS.projectComputersDelete}/`)) {
    return routeProjectComputersDelete(request, path, env, caller.userId, now);
  }
  if (!provider) {
    reportCloudFailure("cloud.no_provider_key");
    return noProviderKey();
  }
  return providerCall(async () => {
    if (path === CLOUD_PATHS.instances) {
      if (request.method === "GET") return handleList(request, env, caller.userId, provider, ctx.waitUntil);
      if (request.method === "POST") return handleCreate(request, env, caller.userId, provider, ctx);
      return notFound();
    }
    if (path.startsWith(`${CLOUD_PATHS.templates}/`) && request.method === "GET") return handleTemplate(env, provider);
    const instanceRoute = instanceRouteOf(path);
    if (instanceRoute) {
      if (instanceRoute.action === "sign-ins") {
        if (!CLOUD_INSTANCE_ID.test(instanceRoute.instanceId)) return notFound();
        if (!await takeRequest(env, caller.userId, request.method === "GET" ? "instance_read" : "instance_action", now)) return tooManyRequests();
        const computer = await ownedComputer(env, caller.userId, instanceRoute.instanceId);
        if (!computer) return notFound();
        // A status poll (`GET`) reads without waking or cancelling idle cleanup; only `POST` starts/submits sign-in.
        if (request.method !== "GET") {
          const refused = await idleUseRefusal(env, computer, now);
          if (refused) return refused;
        }
        return routeSignIns(request, computer, instanceRoute.rest, {
          provider,
          isAwake: isMeteredStatus(computer.status),
          startStopped: async () => recordStatus(env, computer, await provider.startInstance(computer.instance_id, "sign_in"), now, "sign_in"),
          env,
          waitUntil: ctx.waitUntil,
          now,
          wakeBlocked: async () => (await blockedNow(env, caller.userId))
            ?? (await wakeBlocker(env, computer, now)).blocked?.response
            ?? (await awakeRoom(env, computer, now))?.response ?? null,
        });
      }
      if (instanceRoute.rest.length) return notFound();
      return routeInstance(request, env, provider, caller.userId, instanceRoute.instanceId, instanceRoute.action, ctx);
    }
    return notFound();
  });
}
