/**
 * Account calls of ADE with no computer: the account data each surface reads
 * from the ADE account server (never from a computer, and never with a
 * wake). The desktop main process and the web client run the same mapping
 * with their own `CloudApiClient`, so both clients send the same requests.
 *
 * - Every call is in a fixed list, and each argument is checked here. On
 *   the desktop, main runs this with input from the renderer.
 * - The answer is the server's result, or its refusal as data (code and the
 *   server's sentence): a surface shows the sentence, and it tells an older
 *   server (null result) from a failure.
 * - No call returns a secret value: `accountSecrets` lists names only.
 */

import { CloudApiError, type CloudApiClient, type CloudMentionAnswer } from "../cloudApiClient";
import { cloudSizeFields, cloudSizeIdOf, type CloudSizeId } from "../cloudTiers";
import {
  ACCOUNT_MODEL_FAVORITE_ID_MAX,
  ACCOUNT_MODEL_FAVORITES_MAX,
  CLOUD_ACCOUNT_SECRET_KINDS,
  CLOUD_LINEAR_OPS,
  type AccountLaneIndexRow,
  type AccountModelFavorites,
  type AccountSpendTotals,
  type CloudAccountSecretKind,
  type CloudAccountSecrets,
  type CloudAccountSignInsWithCarried,
  type CloudAccountState,
  type CloudAlwaysAllowState,
  type CloudAlwaysAllowUpdate,
  type CloudAutomationRun,
  type CloudAutomationSummary,
  type CloudBotCopySummary,
  type CloudBotShelf,
  type CloudCtoCopySummary,
  type CloudGitSummary,
  type CloudJiraIssueResult,
  type CloudJiraSearchResult,
  type CloudLaunchList,
  type CloudLaunchRecord,
  type CloudLinearOp,
  type CloudLinearQueryResult,
  type CloudMacViewLink,
  type CloudScoutTexts,
  type CloudSessionCopy,
  type CloudUpstreamHome,
  type CloudUpstreamIssueDetail,
  type CloudUpstreamGithub,
  type CloudUpstreamGithubDisconnected,
  type CloudUpstreamGithubSignIn,
  type CloudUpstreamGithubStart,
  type CloudUpstreamGithubStarted,
  type CloudUpstreamJoinAnswer,
  type CloudUpstreamTask,
  CLOUD_SCOUT_TEXT_PHOTO_MAX_BYTES,
} from "../../../../account-directory/src/cloud/contract";
import { normalizeCloudLinuxRefusedAt, parseCloudAlwaysAllowRulesStrict } from "../adeCloud";
import { BRAND } from "../brand";
import { isCodexPlanId, type CodexPlanSignIn, type CodexPlanSignInStatus } from "../providerPlans";
import { isBotId } from "../types/bots";
import { verifyRepoRefOf } from "../verify/verifyRoutes";
import { VERIFY_FEEDBACK, VERIFY_LIMITS, type VerifyFeedback, type VerifyFeedbackAnswer, type VerifyHome, type VerifyRepoConfigChange, type VerifyRun, type VerifyRunDetail, type VerifySavedRepo } from "../verify/verifyTypes";

import { apiDefaultMissingRevision, type ApiConnectionOperation, type ApiConnectionResult } from "../apiConnections";
import { parseConnectionChange } from "../connectionPreferences";

export type AdeCloudAccountCall =
  | { call: "apiConnections"; operation: ApiConnectionOperation; expectedUserId?: string }
  | { call: "account" }
  | { call: "signIns" }
  /** Signs a ChatGPT account in for every DAEX Cloud computer (`providerPlans.ts`): a code for ChatGPT's page, then its answer. */
  | { call: "codexSignInStart"; accountId: string }
  | { call: "codexSignInStatus"; accountId: string; signInId: string }
  | { call: "automations"; origin?: string | null }
  | { call: "automationRuns"; ruleId: string }
  | { call: "cto"; origin: string }
  /** A scout's memory copy (`GET /cloud/bots/:id/copy`); `origin` names a project CTO's repository (its legacy copy). Wakes nothing. */
  | { call: "botCopy"; botId: string; origin?: string | null }
  /** The skills every scout shares and the "about you" notes (`GET /cloud/bots/shelf`). Wakes nothing. */
  | { call: "botShelf"; origin?: string | null }
  | { call: "limits" }
  | { call: "saveLimits"; update: CloudAlwaysAllowUpdate }
  | { call: "accountSecrets"; kind?: CloudAccountSecretKind | null; origin?: string | null }
  | { call: "accountLanes"; project?: string | null; pr?: number | null }
  | { call: "modelFavorites" }
  /** The spend cap's counted dollars, for the editor (`shared/spendCap.ts`). */
  | { call: "spendTotals"; repoKey?: string | null; dayStart: number; weekStart: number }
  | { call: "changeModelFavorites"; add?: string[]; remove?: string[]; account?: string }
  | { call: "savedSession"; machineKey: string; sessionId: string }
  /** A resting lane's saved Git summary and changed file list (`GET /cloud/git/:m/:lane`). Wakes nothing. */
  | { call: "gitSummary"; machineKey: string; laneId: string }
  /** The `@` menu a resting computer saved for one project (`cloudMentionSnapshot.ts`), or with `part` only its models. */
  | { call: "mentionSnapshot"; machineKey: string; projectKey: string; laneId?: string | null; since?: number | null; part?: "models" }
  | { call: "linearQuery"; origin: string; op: CloudLinearOp; vars?: Record<string, unknown> }
  | { call: "jiraSearch"; origin: string; jql: string; fields?: string[]; maxResults?: number; nextPageToken?: string | null }
  | { call: "jiraIssue"; origin: string; key: string }
  /**
   * A view link for a running DAEX Cloud Mac's screen (`POST /cloud/instances/:id/mac-view`):
   * watch only unless `control`. Starts nothing. Null: an older server without the route.
   */
  | { call: "macView"; instanceId: string; control?: boolean }
  /** Starts a scout's DAEX Cloud computer (`POST /cloud/launches`, `kind: "bot"`). Works on web with no local brain. */
  /** `messageId`: the id of the first message it starts for, when the person wrote one. */
  | { call: "botLaunchStart"; launchId: string; botId: string; name: string; projectOrigin?: string | null; messageId?: string | null; /** The size picked for it; left out: Small. */ sizeId?: CloudSizeId | null }
  /** Reads a launch's live stage progress (`GET /cloud/launches/:id`). */
  | { call: "botLaunchStatus"; launchId: string }
  /** A scout's launch in progress or just failed (`GET /cloud/launches?botId=`), so a reopened page shows it again. */
  | { call: "activeLaunches"; botId: string }
  /** Cancels an in-flight launch (`DELETE /cloud/launches/:id`). */
  | { call: "cancelLaunch"; launchId: string }
  /** DAEX Upstream (`GET /cloud/upstream`): its projects, their open issues, and what this account started. */
  | { call: "upstreamHome" }
  | { call: "upstreamIssue"; repo: string; number: number }
  /** Takes an Upstream issue for a launch about to begin. The same launch again is the same task. */
  | { call: "upstreamStart"; repo: string; number: number; launchId: string }
  /** Sends an open source project to DAEX Upstream. Its rules file is on GitHub first. */
  | { call: "upstreamJoin"; repo: string }
  /** Whose GitHub account opens the person's Upstream pull requests, and the sign-in that connects one. */
  | { call: "upstreamGithub" }
  | { call: "upstreamGithubConnect"; start: CloudUpstreamGithubStart }
  | { call: "upstreamGithubSignIn"; id: string }
  | { call: "upstreamGithubDisconnect" }
  /** DAEX Verify: the page, one repository's settings (what is left out stays), a review by hand, and one review. */
  /** `available` false: without the repositories that could be added, which GitHub is asked for. */
  | { call: "verifyHome"; available?: boolean }
  | { call: "verifySaveRepo"; repo: string; config: VerifyRepoConfigChange }
  | { call: "verifyStart"; repo: string; prNumber: number }
  | { call: "verifyRun"; runId: string }
  | { call: "verifyCancel"; runId: string }
  /** `intended_behavior` also teaches the repository a rule. */
  | { call: "verifyFeedback"; runId: string; findingId: string; feedback: VerifyFeedback; note?: string }
  | { call: "verifyDeleteRule"; repo: string; ruleId: string }
  /** Texting a scout from the phone's Messages app (`/cloud/scout-texts`). Wakes nothing. */
  | { call: "scoutTexts" }
  /** Sets texting up, or moves it to another scout. `phone` may be left out for a move. `photo`: base64 JPEG for the contact. */
  | { call: "setUpScoutTexts"; botId: string; name: string; phone?: string | null; photo?: string | null }
  | { call: "turnOffScoutTexts" };

/** What each call answers. Null: an older server without the route (keep today's behavior). */
export type AdeCloudAccountResults = {
  account: CloudAccountState;
  apiConnections: ApiConnectionResult;
  signIns: CloudAccountSignInsWithCarried;
  codexSignInStart: CodexPlanSignIn;
  codexSignInStatus: CodexPlanSignInStatus;
  automations: CloudAutomationSummary[];
  automationRuns: CloudAutomationRun[];
  cto: CloudCtoCopySummary | null;
  botCopy: CloudBotCopySummary | null;
  botShelf: CloudBotShelf | null;
  limits: CloudAlwaysAllowState | null;
  saveLimits: CloudAlwaysAllowState | null;
  accountSecrets: CloudAccountSecrets | null;
  accountLanes: { lanes: AccountLaneIndexRow[] } | null;
  modelFavorites: AccountModelFavorites | null;
  spendTotals: AccountSpendTotals | null;
  changeModelFavorites: AccountModelFavorites | null;
  savedSession: CloudSessionCopy | null;
  gitSummary: CloudGitSummary | null;
  mentionSnapshot: CloudMentionAnswer | null;
  linearQuery: CloudLinearQueryResult | null;
  jiraSearch: CloudJiraSearchResult | null;
  jiraIssue: CloudJiraIssueResult | null;
  macView: CloudMacViewLink | null;
  botLaunchStart: CloudLaunchRecord;
  botLaunchStatus: CloudLaunchRecord | null;
  activeLaunches: CloudLaunchList | null;
  cancelLaunch: CloudLaunchRecord | null;
  upstreamHome: CloudUpstreamHome | null;
  upstreamIssue: CloudUpstreamIssueDetail;
  upstreamStart: CloudUpstreamTask;
  upstreamJoin: CloudUpstreamJoinAnswer;
  upstreamGithub: CloudUpstreamGithub;
  upstreamGithubConnect: CloudUpstreamGithubStarted;
  upstreamGithubSignIn: CloudUpstreamGithubSignIn;
  upstreamGithubDisconnect: CloudUpstreamGithubDisconnected;
  /** Null: an older server without DAEX Verify. */
  verifyHome: VerifyHome | null;
  verifySaveRepo: VerifySavedRepo;
  verifyStart: { run: VerifyRun };
  verifyRun: VerifyRunDetail;
  verifyCancel: { run: VerifyRun };
  verifyFeedback: VerifyFeedbackAnswer;
  verifyDeleteRule: { ok: true };
  scoutTexts: CloudScoutTexts | null;
  setUpScoutTexts: CloudScoutTexts;
  turnOffScoutTexts: CloudScoutTexts | null;
};

export type AdeCloudAccountCallName = AdeCloudAccountCall["call"];

/** The server's result, or its refusal: a surface always shows `message`. */
export type AdeCloudAccountAnswer<T> =
  | { ok: true; result: T }
  | { ok: false; code: string; status: number; message: string };

/**
 * What the web shows for Passwords: only the account's key opens a password,
 * and a browser never gets it (the push relay refuses every passwords route
 * to a browser). Agents on every computer, ADE Cloud too, still use them.
 */
export const WEB_PASSWORDS_SENTENCE =
  `Open ${BRAND.NAME} desktop or the iPhone to see and change Passwords. Agents on every computer, ${BRAND.CLOUD_NAME} too, still use them.`;

/** The sentence for a request that never reached the account server. */
export const ADE_CLOUD_ACCOUNT_UNREACHABLE = `${BRAND.NAME} couldn't reach your ${BRAND.NAME} account. Try again.`;
export const ADE_CLOUD_ACCOUNT_SIGNED_OUT = `Sign in to ${BRAND.NAME} to see this with no computer on.`;

const ID = /^[A-Za-z0-9_.:-]{1,128}$/;
const ORIGIN_MAX = 500;
const JQL_MAX = 4_000;
const VARS_MAX_BYTES = 16 * 1024;

class InvalidCall extends Error {}

function text(value: unknown, max: number): string | null {
  return typeof value === "string" && value.trim() && value.length <= max ? value.trim() : null;
}

function required(value: unknown, max: number, what: string): string {
  const parsed = text(value, max);
  if (!parsed) throw new InvalidCall(`${BRAND.NAME} couldn't read the ${what} for this request.`);
  return parsed;
}

function id(value: unknown, what: string): string {
  const parsed = text(value, 128);
  if (!parsed || !ID.test(parsed)) throw new InvalidCall(`${BRAND.NAME} couldn't read the ${what} for this request.`);
  return parsed;
}

function codexPlanId(value: unknown): string {
  if (!isCodexPlanId(value)) throw new InvalidCall(`${BRAND.NAME} couldn't read the ChatGPT account for this request.`);
  return value;
}

function upstreamIssueOf(call: Record<string, unknown>): { repo: string; number: number } {
  const repo = required(call.repo, 200, "project");
  if (typeof call.number !== "number" || !Number.isSafeInteger(call.number) || call.number <= 0) throw new InvalidCall(`${BRAND.NAME} couldn't read the issue for this request.`);
  return { repo, number: call.number };
}

/** A GitHub repository's `owner/name`, which goes into a path as it is. */
function verifyRepo(value: unknown): string {
  const ref = verifyRepoRefOf(required(value, 200, "repository"));
  if (!ref) throw new InvalidCall("Name a repository as owner/name.");
  return `${ref.owner}/${ref.repo}`;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function alwaysAllowUpdate(value: unknown): CloudAlwaysAllowUpdate {
  const given = record(value);
  const alwaysAllow = parseCloudAlwaysAllowRulesStrict(record(given.limits).alwaysAllow);
  if (!alwaysAllow) throw new InvalidCall(`${BRAND.NAME} couldn't read the always-allowed list to save.`);
  const ifRevision = given.ifRevision === null ? null : text(given.ifRevision, 200);
  const { linuxRefusedAt, linuxLastNoAt } = record(given.limits);
  const no = {
    ...(linuxRefusedAt !== undefined ? { linuxRefusedAt: normalizeCloudLinuxRefusedAt(linuxRefusedAt) } : {}),
    ...(linuxLastNoAt !== undefined ? { linuxLastNoAt: normalizeCloudLinuxRefusedAt(linuxLastNoAt) } : {}),
  };
  return { limits: { alwaysAllow, ...no }, ...(given.ifRevision !== undefined ? { ifRevision } : {}) };
}

/** A list of model ids for a favorites change; an empty list when none was sent. */
function modelIds(value: unknown): string[] {
  if (value == null) return [];
  if (!Array.isArray(value) || value.length > ACCOUNT_MODEL_FAVORITES_MAX) throw new InvalidCall(`${BRAND.NAME} couldn't read the favorite models to save.`);
  const out: string[] = [];
  for (const raw of value) {
    const id = text(raw, ACCOUNT_MODEL_FAVORITE_ID_MAX);
    if (!id) throw new InvalidCall(`${BRAND.NAME} couldn't read the favorite models to save.`);
    if (!out.includes(id)) out.push(id);
  }
  return out;
}

function linearVars(value: unknown): Record<string, unknown> | undefined {
  if (value == null) return undefined;
  const vars = record(value);
  let size = 0;
  try {
    size = JSON.stringify(vars).length;
  } catch {
    throw new InvalidCall(`${BRAND.NAME} couldn't read this Linear request.`);
  }
  if (size > VARS_MAX_BYTES) throw new InvalidCall("This Linear request is too large.");
  return vars;
}

/** Runs one account call. Never throws: a failure comes back as data with a sentence. */
export async function runAdeCloudAccountCall(
  api: CloudApiClient | null,
  given: unknown,
): Promise<AdeCloudAccountAnswer<unknown>> {
  if (!api) return { ok: false, code: "signed_out", status: 401, message: ADE_CLOUD_ACCOUNT_SIGNED_OUT };
  const call = record(given);
  try {
    return { ok: true, result: await dispatch(api, call) };
  } catch (error) {
    if (error instanceof InvalidCall) return { ok: false, code: "invalid", status: 400, message: error.message };
    if (error instanceof CloudApiError) {
      return { ok: false, code: error.code || "unavailable", status: error.status, message: error.message || ADE_CLOUD_ACCOUNT_UNREACHABLE };
    }
    return { ok: false, code: "network", status: 0, message: ADE_CLOUD_ACCOUNT_UNREACHABLE };
  }
}

async function dispatch(api: CloudApiClient, call: Record<string, unknown>): Promise<unknown> {
  switch (call.call) {
    case "account":
      return await api.account();
    case "upstreamHome":
      return await api.upstreamHome();
    case "upstreamIssue": {
      const issue = upstreamIssueOf(call);
      return await api.upstreamIssue(issue.repo, issue.number);
    }
    case "upstreamJoin":
      return await api.upstreamJoin({ repo: required(call.repo, 200, "project") });
    case "upstreamGithub":
      return await api.upstreamGithub();
    case "upstreamGithubConnect": {
      const { client, returnTo, pickAccount } = record(call.start);
      if (client !== "desktop" && client !== "web") throw new InvalidCall(`${BRAND.NAME} couldn't read this request.`);
      return await api.upstreamGithubConnect({ client, ...(client === "web" ? { returnTo: required(returnTo, 2_000, "page") } : {}), pickAccount: pickAccount === true });
    }
    case "upstreamGithubSignIn":
      return await api.upstreamGithubSignIn(id(call.id, "sign-in"));
    case "upstreamGithubDisconnect":
      return await api.upstreamGithubDisconnect();
    case "verifyHome":
      return await api.verifyHome(call.available !== false);
    case "verifySaveRepo":
      // The server reads the settings (`parseVerifyRepoConfig`) and says what is wrong with them.
      return await api.verifySaveRepo(verifyRepo(call.repo), record(call.config) as VerifyRepoConfigChange);
    case "verifyStart": {
      if (typeof call.prNumber !== "number" || !Number.isSafeInteger(call.prNumber) || call.prNumber <= 0) throw new InvalidCall("Name a pull request by its number.");
      return await api.verifyStart(verifyRepo(call.repo), { prNumber: call.prNumber });
    }
    case "verifyRun":
      return await api.verifyRun(id(call.runId, "review"));
    case "verifyCancel":
      return await api.verifyCancel(id(call.runId, "review"));
    case "verifyFeedback": {
      const feedback = call.feedback === null ? null : VERIFY_FEEDBACK.find((entry) => entry === call.feedback);
      if (feedback === undefined) throw new InvalidCall("Say whether the finding is intended behavior or helpful.");
      const note = text(call.note, VERIFY_LIMITS.feedbackNote);
      if (!note && typeof call.note === "string" && call.note.trim()) throw new InvalidCall(`Keep the note to ${VERIFY_LIMITS.feedbackNote} characters.`);
      return await api.verifyFeedback(id(call.runId, "review"), id(call.findingId, "finding"), { feedback, ...(note ? { note } : {}) });
    }
    case "verifyDeleteRule":
      return await api.verifyDeleteRule(verifyRepo(call.repo), id(call.ruleId, "rule"));
    case "upstreamStart":
      return await api.upstreamStart({ ...upstreamIssueOf(call), launchId: id(call.launchId, "launch") });
    case "apiConnections": {
      const operation = record(call.operation);
      const owner = call.expectedUserId === undefined ? undefined : required(call.expectedUserId, 256, "account");
      if (operation.action === "preferences") return await api.apiConnections({ action: "preferences" }, owner);
      if (operation.action === "changePreference") {
        if (apiDefaultMissingRevision(operation.change)) throw new CloudApiError("Refresh the saved API key before choosing it.", "stale", 409);
        const change = parseConnectionChange(operation.change);
        if (!change) throw new InvalidCall("Check the connection and computer selection.");
        return await api.apiConnections({ action: "changePreference", change, revision: required(operation.revision, 40, "revision") }, owner);
      }
      return await api.apiConnections(operation as ApiConnectionOperation, owner);
    }
    case "signIns":
      return await api.accountSignIns();
    case "codexSignInStart":
      return await api.startCodexSignIn(codexPlanId(call.accountId));
    case "codexSignInStatus":
      return await api.readCodexSignIn(codexPlanId(call.accountId), id(call.signInId, "sign-in"));
    case "automations":
      return await api.listAutomations(text(call.origin, ORIGIN_MAX));
    case "automationRuns":
      return await api.automationRuns(id(call.ruleId, "automation"));
    case "cto":
      return await api.ctoCopy(required(call.origin, ORIGIN_MAX, "repository"));
    case "botCopy": {
      if (!isBotId(call.botId)) throw new InvalidCall(`That isn't a ${BRAND.BOT_NOUN}'s id.`);
      return await api.botCopy(call.botId, text(call.origin, ORIGIN_MAX));
    }
    case "botShelf":
      return await api.botShelf(text(call.origin, ORIGIN_MAX));
    case "limits":
      return await api.alwaysAllow();
    case "saveLimits":
      return await api.saveAlwaysAllow(alwaysAllowUpdate(call.update));
    case "accountSecrets": {
      const kind = typeof call.kind === "string" && (CLOUD_ACCOUNT_SECRET_KINDS as readonly string[]).includes(call.kind)
        ? call.kind as CloudAccountSecretKind
        : undefined;
      if (call.kind != null && !kind) throw new InvalidCall(`${BRAND.NAME} can't list that kind of secret.`);
      return await api.accountSecrets({ ...(kind ? { kind } : {}), origin: text(call.origin, ORIGIN_MAX) });
    }
    case "accountLanes": {
      const pr = typeof call.pr === "number" && Number.isInteger(call.pr) && call.pr > 0 ? call.pr : null;
      return await api.accountLanes({ project: text(call.project, ORIGIN_MAX), pr });
    }
    case "modelFavorites":
      return await api.modelFavorites();
    case "spendTotals": {
      const repoKey = call.repoKey == null ? null : text(call.repoKey, ORIGIN_MAX);
      if (call.repoKey != null && !repoKey) throw new InvalidCall(`${BRAND.NAME} couldn't read the project for this request.`);
      const dayStart = Number(call.dayStart);
      const weekStart = Number(call.weekStart);
      if (!Number.isFinite(dayStart) || !Number.isFinite(weekStart)) throw new InvalidCall(`${BRAND.NAME} couldn't read the day for this request.`);
      return await api.spendTotals({ repoKey, dayStart, weekStart });
    }
    case "changeModelFavorites": {
      const add = modelIds(call.add);
      const remove = modelIds(call.remove);
      if (!add.length && !remove.length) throw new InvalidCall(`${BRAND.NAME} couldn't read the favorite models to save.`);
      // The server compares it with the caller's user id. A supplied account is always sent, never dropped.
      const account = call.account == null ? undefined : text(call.account, 512);
      if (account === null) throw new InvalidCall(`${BRAND.NAME} couldn't read the account for these favorites.`);
      return await api.changeModelFavorites({ add, remove, ...(account ? { account } : {}) });
    }
    case "savedSession":
      return await api.savedSession(id(call.machineKey, "computer"), id(call.sessionId, "session"));
    case "gitSummary":
      return await api.gitSummary(id(call.machineKey, "computer"), id(call.laneId, "lane"));
    case "mentionSnapshot":
      return await api.mentionSnapshot(id(call.machineKey, "computer"), {
        projectKey: required(call.projectKey, ORIGIN_MAX, "repository"),
        laneId: call.laneId ? id(call.laneId, "lane") : null,
        since: typeof call.since === "number" && Number.isFinite(call.since) ? call.since : null,
        ...(call.part === "models" ? { part: call.part } : {}),
      });
    case "linearQuery": {
      const op = typeof call.op === "string" && (CLOUD_LINEAR_OPS as readonly string[]).includes(call.op) ? call.op as CloudLinearOp : null;
      if (!op) throw new InvalidCall(`${BRAND.NAME} can't run that Linear request.`);
      const vars = linearVars(call.vars);
      return await api.linearQuery({ origin: required(call.origin, ORIGIN_MAX, "repository"), op, ...(vars ? { vars } : {}) });
    }
    case "jiraSearch": {
      const fields = Array.isArray(call.fields)
        ? call.fields.filter((field): field is string => typeof field === "string" && field.length <= 100).slice(0, 50)
        : undefined;
      const maxResults = typeof call.maxResults === "number" && Number.isInteger(call.maxResults)
        ? Math.min(100, Math.max(1, call.maxResults))
        : undefined;
      return await api.jiraSearch({
        origin: required(call.origin, ORIGIN_MAX, "repository"),
        jql: required(call.jql, JQL_MAX, "Jira search"),
        ...(fields ? { fields } : {}),
        ...(maxResults ? { maxResults } : {}),
        nextPageToken: text(call.nextPageToken, 2_000),
      });
    }
    case "jiraIssue":
      return await api.jiraIssue({ origin: required(call.origin, ORIGIN_MAX, "repository"), key: id(call.key, "Jira issue") });
    case "macView": {
      if (call.control !== undefined && typeof call.control !== "boolean") throw new InvalidCall(`${BRAND.NAME} couldn't read this screen request.`);
      return await api.macView(id(call.instanceId, "computer"), { control: call.control === true });
    }
    case "botLaunchStart": {
      if (!isBotId(call.botId)) throw new InvalidCall(`That isn't a ${BRAND.BOT_NOUN}'s id.`);
      const launchId = id(call.launchId, "launch");
      const name = required(call.name, 60, "name");
      const projectOrigin = text(call.projectOrigin, ORIGIN_MAX);
      const messageId = text(call.messageId, 64);
      const size = cloudSizeIdOf(call.sizeId);
      return await api.startLaunch({
        launchId,
        kind: "bot",
        bot: { botId: call.botId, name, projectOrigin: projectOrigin ?? null },
        ...(size ? cloudSizeFields(size) : {}),
        ...(messageId ? { adProof: { chatId: launchId, messageId } } : {}),
      });
    }
    case "botLaunchStatus":
      return await api.launchStatus(id(call.launchId, "launch"));
    case "activeLaunches":
      if (!isBotId(call.botId)) throw new InvalidCall(`That isn't a ${BRAND.BOT_NOUN}'s id.`);
      return await api.activeBotLaunches(call.botId);
    case "cancelLaunch":
      return await api.cancelLaunch(id(call.launchId, "launch"));
    case "scoutTexts":
      return await api.scoutTexts();
    case "setUpScoutTexts": {
      if (!isBotId(call.botId)) throw new InvalidCall(`That isn't a ${BRAND.BOT_NOUN}'s id.`);
      return await api.setUpScoutTexts({
        botId: call.botId,
        name: required(call.name, 60, "name"),
        phone: text(call.phone, 40),
        // A photo that can't be used is left out: the contact still has the name and number.
        photo: text(call.photo, Math.ceil(CLOUD_SCOUT_TEXT_PHOTO_MAX_BYTES / 3) * 4),
      });
    }
    case "turnOffScoutTexts":
      return await api.turnOffScoutTexts();
    default:
      throw new InvalidCall(`${BRAND.NAME} doesn't know this account request.`);
  }
}

/** The bridge's typed form: what a surface calls through `window.ade.adeCloud.accountCall`. */
export type AdeCloudAccountCallFn = <C extends AdeCloudAccountCall>(
  call: C,
) => Promise<AdeCloudAccountAnswer<AdeCloudAccountResults[C["call"]]>>;
