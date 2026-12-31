import { useCallback, useEffect, useSyncExternalStore } from "react";
import { GITHUB_APP_CONFIRM_TTL_MS, GITHUB_APP_SIGN_IN_TTL_MS } from "../../../../account-directory/src/githubApp/contract";
import type {
  GitHubAccountAppAccountStatus,
  GitHubAccountAppConnectMode,
  GitHubAccountAppSetupAction,
  GitHubAccountAppSignInReadResult,
} from "../../shared/types";
import { cloudFreePlanOf, formatCloudFreeGithubDay } from "../../shared/adeCloud";
import type { GithubConnectEntrySurface } from "../../shared/githubConnectFunnel";
import { GITHUB_APP_INSTALL_URL } from "../../shared/github/githubAppIdentity";
import { registerAccountOwnedCache } from "../state/accountOwnedCaches";
import { refreshCloudAccountNow } from "../state/cloudAccountStore";
import { clearGithubCloudConnectIntent, hasGithubCloudConnectIntent, setGithubCloudReady } from "./githubCloudReturn";
import { refreshAccountGithubRepositoriesDetailed } from "./useAccountGithubReads";
import { navigateToAppTarget, openExternalUrl } from "./openExternal";
import { captureError, captureProblem } from "../../shared/sentry/capture";
import { isTransientNetworkError } from "../../shared/fetchTransportFailure";
import { READABLE_TOAST_DURATION_MS, dismissToast, showToast } from "../components/app/toast/toastStore";
import { BRAND } from "../../shared/brand";
import {
  captureGithubConnectFallback,
  captureGithubConnectResult,
  peekGithubConnectFlow,
  recordGithubConnectSignInId,
  settleGithubConnect,
  type SettledGithubConnect,
} from "../onboarding/onboardingAnalytics";

/**
 * The ADE account's GitHub App sign-in, as Settings shows it.
 *
 * Account-scoped: the sign-in lives in the account directory, not on a
 * machine, so there is one state for the window, whichever machine a Settings
 * page shows. The calls take no pin (see `registerGithubAccountAppIpc.ts`).
 *
 * A connect opens GitHub in the browser and reads how it ended every two
 * seconds, every ten once it has taken ten minutes, until the server says it
 * ended (see `SIGN_IN_MAX_MS`). The reads stop on their own; no timer runs
 * while nothing is pending.
 */

const SIGN_IN_POLL_MS = 2_000;
/** Most sign-ins end within minutes; one still open after this long is read less often. */
const SIGN_IN_SLOW_AFTER_MS = 10 * 60_000;
const SIGN_IN_SLOW_POLL_MS = 10_000;
/**
 * How long Settings follows a sign-in. The server decides when it ends: the
 * read says `expired` once GitHub's leg (an hour) or the confirm page's own
 * 10 minutes run out, so Settings keeps reading until the read is no longer
 * pending, up to both legs plus a minute.
 */
const SIGN_IN_MAX_MS = GITHUB_APP_SIGN_IN_TTL_MS + GITHUB_APP_CONFIRM_TTL_MS + 60_000;
/**
 * A usable answer older than this is read again when a page that shows it
 * opens. Another computer can disconnect, or connect a different GitHub user,
 * and this window hears of it only by asking.
 */
const STATUS_STALE_AFTER_MS = 30_000;
/** After "Sign in instead": every this many reads, ask whether the first tab made the grant. */
const RESTARTED_GRANT_CHECK_EVERY = 5;
/** When the connect that "Sign in instead" replaced began; null for a plain connect. */
let restartedSince: number | null = null;
/** The grant the account had when this connect began (its `connectedAt`): a grant after it must differ. */
let grantBefore: number | null = null;
let pollTick = 0;

export type GithubAccountAppSignInPhase =
  | { kind: "idle" }
  | { kind: "starting" }
  /** `connectMode`: which GitHub page opened (null from an older server). */
  | { kind: "waiting"; signInId: string; until: number; connectMode: GitHubAccountAppConnectMode | null }
  | { kind: "done"; githubLogin: string | null }
  | {
    kind: "failed";
    /**
     * - `denied`: the person cancelled on GitHub.
     * - `refused`: GitHub ended the sign-in with an error after it started.
     * - `expired`: the link ran out, or `SIGN_IN_MAX_MS` passed.
     * - `requested`: an organization's owners must approve the install first.
     * - `error`: the sign-in could not start.
     */
    reason: "denied" | "refused" | "expired" | "requested" | "error" | "unsupported" | "signed_out" | "rate_limited";
    message: string | null;
  };

type StoreSnapshot = {
  status: GitHubAccountAppAccountStatus | null;
  loaded: boolean;
  phase: GithubAccountAppSignInPhase;
};

type Store = {
  status: GitHubAccountAppAccountStatus | null;
  loaded: boolean;
  /** Epoch ms of the last answer (0 before the first). */
  loadedAt: number;
  /** Bumped on account changes so an older account's in-flight read cannot land. */
  generation: number;
  inFlight: Promise<GitHubAccountAppAccountStatus | null> | null;
  phase: GithubAccountAppSignInPhase;
  pollTimer: number | null;
  listeners: Set<() => void>;
  snapshot: StoreSnapshot;
};

const store: Store = {
  status: null,
  loaded: false,
  loadedAt: 0,
  generation: 0,
  inFlight: null,
  phase: { kind: "idle" },
  pollTimer: null,
  listeners: new Set(),
  snapshot: { status: null, loaded: false, phase: { kind: "idle" } },
};

function syncSnapshot(): void {
  store.snapshot = {
    status: store.status,
    loaded: store.loaded,
    phase: store.phase,
  };
}

function emit(): void {
  syncSnapshot();
  for (const listener of store.listeners) listener();
}

function subscribe(listener: () => void): () => void {
  store.listeners.add(listener);
  return () => {
    store.listeners.delete(listener);
  };
}

function getSnapshot(): StoreSnapshot {
  return store.snapshot;
}

/** The account App calls this window has; null on an older ADE. */
function accountAppApi() {
  const github = window.ade?.github;
  if (!github?.getAccountAppStatus || !github.startAccountAppSignIn || !github.readAccountAppSignIn || !github.signOutAccountApp) return null;
  return {
    getStatus: github.getAccountAppStatus,
    start: github.startAccountAppSignIn,
    read: github.readAccountAppSignIn,
    signOut: github.signOutAccountApp,
  };
}

export function refreshGithubAccountApp(): Promise<GitHubAccountAppAccountStatus | null> {
  const api = accountAppApi();
  if (!api) {
    store.loaded = true;
    emit();
    return Promise.resolve(null);
  }
  if (store.inFlight) return store.inFlight;
  const generation = store.generation;
  const pending = api.getStatus()
    .then((status) => {
      if (store.generation !== generation) return null;
      // Do not overwrite a previously known-good account sign-in with a
      // transient directory outage; sign-out / account switches clear via resetStore.
      if (!status.available && status.error === "unavailable" && store.status?.available) {
        return store.status;
      }
      store.status = status;
      if (status.available || status.error !== "unavailable") {
        store.loadedAt = Date.now();
      }
      // On hosted web, GitHub OAuth navigates away and returns to a fresh page
      // load with `phase: idle`. Settle any pending free-plan hold flow here.
      if (store.phase.kind === "idle") {
        const holdSignInId = peekGithubConnectFlow()?.signInId;
        if (holdSignInId) {
          // The web's return page settles a flow first (`finishGithubReturn`); this catches a return whose address lost its query.
          void api.read({ signInId: holdSignInId }).then((read) => {
            // A newer connect started meanwhile, or the return page settled this one: neither is this read's.
            if (store.generation !== generation || store.phase.kind !== "idle" || peekGithubConnectFlow()?.signInId !== holdSignInId) return;
            if (read?.ok && read.status !== "pending") {
              const settled = settleFromSignInRead(read, holdSignInId);
              if (read.status === "done") {
                const cloudIntent = hasGithubCloudConnectIntent();
                clearGithubCloudConnectIntent();
                void finishGithubConnect({ signInId: holdSignInId, settled, setupAction: read.setupAction ?? null, cloudIntent });
              }
            } else if (read?.ok === false && (read.error === "not_found" || read.error === "signed_out")) {
              settleGithubConnect({ signInId: holdSignInId, failure: read.error === "not_found" ? "expired" : "signed_out" });
            } else if (!read?.ok && status.connected) {
              settleGithubConnect({ signInId: holdSignInId, returnStatus: "ok" });
            }
          }).catch(() => undefined);
        }
      }
      return status;
    }, () => (store.generation === generation ? store.status : null))
    .finally(() => {
      if (store.generation !== generation) return;
      store.loaded = true;
      if (store.inFlight === pending) store.inFlight = null;
      emit();
    });
  store.inFlight = pending;
  return pending;
}

/** Refreshes only when stale (>30 s), never loaded, or last answer was unavailable. */
export function refreshGithubAccountAppIfStale(): Promise<GitHubAccountAppAccountStatus | null> {
  const stale = !store.loaded
    || !store.status?.available
    || Date.now() - store.loadedAt > STATUS_STALE_AFTER_MS;
  if (!stale || store.inFlight) return Promise.resolve(store.status);
  return refreshGithubAccountApp();
}

function setPhase(phase: GithubAccountAppSignInPhase): void {
  store.phase = phase;
  emit();
}

function stopPolling(): void {
  if (store.pollTimer != null) window.clearTimeout(store.pollTimer);
  store.pollTimer = null;
}

function schedulePoll(signInId: string, until: number, onDone: () => void): void {
  stopPolling();
  const startedAt = until - SIGN_IN_MAX_MS;
  const slow = Date.now() - startedAt >= SIGN_IN_SLOW_AFTER_MS;
  store.pollTimer = window.setTimeout(async () => {
    store.pollTimer = null;
    const api = accountAppApi();
    if (!api || store.phase.kind !== "waiting" || store.phase.signInId !== signInId) return;
    const result = await api.read({ signInId }).catch(() => null);
    if (store.phase.kind !== "waiting" || store.phase.signInId !== signInId) return;
    if (result?.ok && result.status === "done") {
      await completeConnect(signInId, settleFromSignInRead(result, signInId), result.githubLogin, result.setupAction ?? null, onDone);
      return;
    }
    // Ended without a grant from this sign-in. Another one of this connect may
    // have made it meanwhile (the install tab left open after "Sign in
    // instead" was confirmed after all): a grant made since this connect began
    // is this connect's.
    const ended = (result?.ok && (result.status === "failed" || result.status === "expired"))
      || (result && !result.ok && (result.error === "not_found" || result.error === "signed_out"))
      || Date.now() >= until;
    // After "Sign in instead" the first tab may still finish: look every few reads, not only at the end.
    const lookNow = ended || (restartedSince != null && (pollTick += 1) % RESTARTED_GRANT_CHECK_EVERY === 0);
    if (lookNow && await grantMadeSince(restartedSince ?? startedAt)) {
      if (store.phase.kind !== "waiting" || store.phase.signInId !== signInId) return;
      await completeConnect(signInId, settleGithubConnect({ signInId, returnStatus: "ok" }), store.status?.githubLogin ?? null, null, onDone);
      return;
    }
    if (store.phase.kind !== "waiting" || store.phase.signInId !== signInId) return;
    if (result?.ok && (result.status === "failed" || result.status === "expired")) {
      const reason = failedSignInReason(result);
      settleFromSignInRead(result, signInId);
      setPhase({
        kind: "failed",
        reason,
        message: null,
      });
      if (reason === "requested") showOrgApprovalToast(false);
      return;
    }
    // The server no longer knows the sign-in (it ran out), or this window
    // left the ADE account: polling longer cannot end differently.
    if (result && !result.ok && (result.error === "not_found" || result.error === "signed_out")) {
      const reason = result.error === "not_found" ? "expired" : "signed_out";
      settleGithubConnect({ signInId, failure: reason });
      setPhase({ kind: "failed", reason, message: null });
      return;
    }
    if (Date.now() >= until) {
      settleGithubConnect({ signInId, failure: "expired" });
      setPhase({ kind: "failed", reason: "expired", message: null });
      return;
    }
    schedulePoll(signInId, until, onDone);
  }, slow ? SIGN_IN_SLOW_POLL_MS : SIGN_IN_POLL_MS);
}

/** Room for this computer's clock against the server's, which stamps the grant. */
const GRANT_CLOCK_MARGIN_MS = 2 * 60_000;

/** The account's grant was made at or after `since` (re-read now; the server's clock, so with a margin). */
async function grantMadeSince(since: number): Promise<boolean> {
  const status = await refreshGithubAccountApp().catch(() => null);
  return Boolean(status?.available && status.connected && status.state === "active" && status.connectedAt != null
    && status.connectedAt !== grantBefore && status.connectedAt >= since - GRANT_CLOCK_MARGIN_MS);
}

/** A connect that made the grant: done, then the reads and words after it (`finishGithubConnect`). */
async function completeConnect(
  signInId: string,
  settled: SettledGithubConnect | null,
  githubLogin: string | null,
  setupAction: GitHubAccountAppSetupAction | null,
  onDone: () => void,
): Promise<void> {
  setPhase({ kind: "done", githubLogin });
  const cloudIntent = hasGithubCloudConnectIntent();
  clearGithubCloudConnectIntent();
  await finishGithubConnect({ signInId, settled, setupAction, cloudIntent });
  onDone();
}

/** A start that another account, or a Cancel, ended while it awaited. */
function startCancelled(generation: number): boolean {
  return store.generation !== generation || githubConnectInProgress()?.kind !== "starting";
}

export type GithubAccountAppSignInStartOutcome = "started" | "in_progress" | "failed";

/**
 * Opens GitHub in the browser and follows the sign-in until it ends. `mode`:
 * `install` for GitHub's Install & Authorize page, `authorize` for the
 * sign-in alone; left out, the account server picks (install for a first
 * connect).
 */
export async function startGithubAccountAppSignIn(
  onDone: () => void,
  options: { mode?: "auto" | "install" | "authorize"; pickAccount?: boolean } = {},
): Promise<GithubAccountAppSignInStartOutcome> {
  const api = accountAppApi();
  if (store.phase.kind === "starting" || store.phase.kind === "waiting") return "in_progress";
  if (!api) return "failed";
  restartedSince = null;
  pollTick = 0;
  const generation = store.generation;
  setPhase({ kind: "starting" });
  // The grant to tell a new one from is the account's now, not a cached read
  // (another device may have replaced it since); "starting" holds off a second start meanwhile.
  const before = (await refreshGithubAccountApp().catch(() => null)) ?? store.status;
  // Cancelled (or another account) while the grant was read: GitHub never opens.
  if (startCancelled(generation)) return "failed";
  grantBefore = before?.connected ? before.connectedAt : null;
  // `auto`: the account server picks GitHub's Install & Authorize for a first connect (no mode is the old sign-in only).
  let startThrew = false;
  const result = await api.start({
    mode: options.pickAccount ? "authorize" : (options.mode ?? "auto"),
    ...(options.pickAccount ? { pickAccount: true } : {}),
  }).catch((error: unknown) => {
    startThrew = true;
    reportGithubConnectError("start_threw", error);
    return {
      ok: false as const,
      error: isTransientNetworkError(error) ? "network" : "unavailable",
      message: null,
    };
  });
  // Cancelled while GitHub was opening: nothing waits on it.
  if (startCancelled(generation)) return "failed";
  if (!result.ok) {
    const reason = result.error === "unsupported" || result.error === "signed_out" || result.error === "rate_limited"
      ? result.error
      : "error";
    settleGithubConnect({ failure: reason === "error" ? "start_failed" : reason });
    // Signed out, an older server, and transient network drops are states, not faults; anything else is reported once.
    if (reason === "error" && !startThrew && !isTransientGithubConnectNetworkError(null, result.error)) {
      reportGithubConnectError(`start_${safeCode(result.error)}`, null);
    }
    setPhase({ kind: "failed", reason, message: result.message });
    return "failed";
  }
  const connectMode = result.connectMode ?? null;
  recordGithubConnectSignInId(result.signInId, connectMode);
  const until = Date.now() + SIGN_IN_MAX_MS;
  setPhase({ kind: "waiting", signInId: result.signInId, until, connectMode });
  schedulePoll(result.signInId, until, onDone);
  return "started";
}

/**
 * While waiting on GitHub's install page: "Already installed? Sign in
 * instead" ends this one and opens the sign-in alone. GitHub's install page
 * shows settings, not a way back, to someone whose account has the App
 * installed already.
 */
export async function restartGithubAccountAppSignInAsAuthorize(onDone: () => void): Promise<GithubAccountAppSignInStartOutcome> {
  const firstStartedAt = store.phase.kind === "waiting" ? store.phase.until - SIGN_IN_MAX_MS : Date.now();
  const firstGrantBefore = grantBefore;
  stopPolling();
  setPhase({ kind: "idle" });
  const outcome = await startGithubAccountAppSignIn(onDone, { mode: "authorize" });
  if (outcome === "started") {
    restartedSince = firstStartedAt;
    grantBefore = firstGrantBefore;
  }
  return outcome;
}

type SignInRead = Extract<GitHubAccountAppSignInReadResult, { ok: true }>;

function failedSignInReason(read: Pick<SignInRead, "status" | "resultCode">): "expired" | "denied" | "requested" | "refused" {
  if (read.status === "expired") return "expired";
  if (read.resultCode === "denied") return "denied";
  return read.resultCode === "requested" ? "requested" : "refused";
}

/** Settles the active connect from how the server says a sign-in ended (`done`, `failed` or `expired`). */
function settleFromSignInRead(read: SignInRead, signInId: string) {
  const details = { signInId, setupAction: read.setupAction ?? null, connectMode: read.connectMode ?? null };
  if (read.status === "done") return settleGithubConnect({ ...details, returnStatus: "ok" });
  const reason = failedSignInReason(read);
  return settleGithubConnect({ ...details, returnStatus: reason === "refused" ? "error" : reason, failure: reason });
}

const safeCode = (value: unknown): string => (typeof value === "string" && /^[a-z0-9_]{1,32}$/.test(value) ? value : "other");

function isTransientGithubConnectNetworkError(error: unknown, errorCode?: string | null): boolean {
  if (isTransientNetworkError(error)) return true;
  if (
    errorCode === "network"
    || errorCode === "github_unavailable"
    || errorCode === "rate_limited"
    || errorCode?.startsWith("github_unavailable_")
  ) {
    return true;
  }
  return false;
}

/**
 * An unexpected failure on the way to GitHub or back, to error tracking with
 * a closed `stage` (and optional closed `errorCode`) only: never a token, a
 * sign-in id, a login or a repository. Skips offline / transient network blips.
 */
function reportGithubConnectError(stage: string, error: unknown, errorCode?: string | null): void {
  if (isTransientGithubConnectNetworkError(error, errorCode)) return;
  const code = safeCode(stage);
  const detailCode = errorCode ? safeCode(errorCode) : null;
  const context = {
    level: "warning" as const,
    tags: {
      area: "github_connect",
      "github_connect.stage": code,
      ...(detailCode ? { "github_connect.error_code": detailCode } : {}),
    },
    fingerprint: detailCode ? ["github_connect", code, detailCode] : ["github_connect", code],
  };
  try {
    if (error instanceof Error) captureError(error, context);
    else captureProblem(detailCode ? `github_connect: ${code} (${detailCode})` : `github_connect: ${code}`, context);
  } catch {
    // Reporting never blocks a connect.
  }
}

/**
 * An organization's owners must approve the install: said the same on
 * Desktop and the web. `connected`: the sign-in saved a grant, so the
 * repositories show up once they approve; without one, connect again then.
 */
export function showOrgApprovalToast(connected: boolean): void {
  showToast({
    title: "Request sent to your organization",
    message: connected
      ? `Its owners need to approve ${BRAND.NAME} for GitHub. Its repositories show up in ${BRAND.NAME} once they do.`
      : `Its owners need to approve ${BRAND.NAME} for GitHub. Connect GitHub again once they do.`,
    durationMs: READABLE_TOAST_DURATION_MS,
  });
}

/** Opens GitHub's install page for more repositories (the App's own page lists the accounts it can go on). */
export function chooseGithubRepositoriesOnGithub(entry?: GithubConnectEntrySurface): void {
  captureGithubConnectFallback("grant_repos_retry", entry);
  openExternalUrl(GITHUB_APP_INSTALL_URL);
}

/** A GitHub rule's hold, as the funnel's closed failure reasons. */
const HELD_REASONS = { no_github: "github_missing", too_new: "github_too_new", used: "github_used", checking: "github_checking" } as const;

/** Sign-ins whose grant was already followed up (the web's return page and the status read can both see it). */
const finishedSignIns = new Set<string>();

/** A read after a grant: a throw is reported, then counts as unknown. */
async function readAfterGrant<T>(stage: string, read: () => Promise<T | null>): Promise<T | null> {
  try {
    return await read();
  } catch (error) {
    reportGithubConnectError(stage, error);
    return null;
  }
}

/** The web's "Didn't finish on GitHub?" offer; a connect that finishes takes it away. */
export const GITHUB_UNFINISHED_TOAST_ID = "github-connect-unfinished";

/**
 * After GitHub sent the person back with a grant (Desktop's poll, the web's
 * return page, a status read that found the grant): read again at once
 * everything a connect changes (the account's GitHub sign-in, the free
 * credits, the repositories it now sees), then say what is true, never more.
 * Once per `signInId`. The funnel's last step (`captureGithubConnectResult`)
 * carries how many repositories it sees.
 */
export async function finishGithubConnect(input: {
  signInId?: string | null;
  settled: SettledGithubConnect | null;
  setupAction: GitHubAccountAppSetupAction | null;
  cloudIntent: boolean;
}): Promise<void> {
  if (input.signInId) {
    if (finishedSignIns.has(input.signInId)) return;
    finishedSignIns.add(input.signInId);
  }
  dismissToast(GITHUB_UNFINISHED_TOAST_ID);
  const generation = store.generation;
  // Await `refreshGithubAccountApp()` BEFORE refreshing repositories so
  // `onGrantChanged("connected")` clears any cached negative `"not_connected"`
  // credential state before the direct GitHub read executes.
  const [, firstAccount] = await Promise.all([
    refreshGithubAccountApp().catch(() => null),
    // No cloud account (no access, signed out) is a state, not a failure.
    readAfterGrant("account_refresh_failed", refreshCloudAccountNow),
  ]);
  if (store.generation !== generation) return;
  // `list()` coalesces concurrent reads while no cloud write bumped the epoch,
  // so `firstAccount` may come from a read started before the new GitHub grant.
  // Once settled, a follow-up read is guaranteed to start strictly post-grant.
  const freshAccount = (await readAfterGrant("account_refresh_failed", refreshCloudAccountNow)) ?? firstAccount;
  if (store.generation !== generation) return;
  let reposCount: number | null = null;
  if (window.ade?.githubDirect) {
    try {
      const repos = await refreshAccountGithubRepositoriesDetailed();
      if (store.generation !== generation) return;
      if (repos.ok) {
        reposCount = repos.count;
      } else if (!repos.unsupported) {
        const directError = repos.error;
        if (directError?.reason !== "signed_out" && directError?.reason !== "account_changed") {
          const reason = directError?.reason && /^[a-z0-9_]{1,16}$/.test(directError.reason) ? directError.reason : null;
          const errorCode = directError
            ? (reason && `${directError.kind}_${reason}`.length <= 32 ? `${directError.kind}_${reason}` : directError.kind)
            : null;
          reportGithubConnectError("repos_refresh_failed", null, errorCode);
        }
      }
    } catch (error) {
      if (store.generation !== generation) return;
      reportGithubConnectError("repos_refresh_failed", error);
    }
  }
  if (store.generation !== generation) return;
  const hold = freshAccount?.rules === "free" ? cloudFreePlanOf(freshAccount).github : null;
  const stillHeld = hold != null && hold.state !== "ok";
  // `cloudIntent`: a GitHub rule held the free credits when the connect started (`connectGithubForCloud`).
  const unlocked = freshAccount?.rules === "free" && !stillHeld && input.cloudIntent;
  if (freshAccount) {
    captureGithubConnectResult({
      settled: input.settled,
      result: stillHeld ? "held" : unlocked ? "unlocked" : "connected",
      heldReason: stillHeld ? HELD_REASONS[hold.state as Exclude<typeof hold.state, "ok">] : undefined,
      reposCount,
    });
  }
  if (input.setupAction === "request") {
    showOrgApprovalToast(true);
    return;
  }
  const freeModelsLock = freshAccount?.rules === "free" ? (freshAccount.freeModels?.locked ?? null) : null;
  const heldReason = stillHeld
    ? hold.state
    : (freeModelsLock && freeModelsLock.reason !== "no_github" ? freeModelsLock.reason : null);
  if (heldReason && heldReason !== "no_github") {
    const rawLogin = hold?.githubLogin ?? freeModelsLock?.githubLogin ?? store.status?.githubLogin ?? null;
    const atLogin = rawLogin?.trim() ? `@${rawLogin.trim().replace(/^@/, "")}` : null;
    const oldEnoughAt = hold?.oldEnoughAt ?? freeModelsLock?.oldEnoughAt ?? null;
    const switchAction = {
      label: "Switch GitHub account",
      variant: "primary" as const,
      onClick: () => {
        void import("./githubConnect").then(({ connectGithubForCloud }) => {
          connectGithubForCloud(input.settled?.entry ?? "settings", { pickAccount: true, waitingToast: true });
        });
      },
    };
    const openCloudAction = {
      label: "View free plan status",
      variant: "secondary" as const,
      onClick: () => navigateToAppTarget({ kind: "settings", entryId: "integrations.ade-cloud", machineId: null }),
    };
    const isRefused = freshAccount?.freePlan?.state === "refused";
    if (heldReason === "used") {
      showToast({
        tone: "warning",
        title: atLogin ? `GitHub ${atLogin} is already used on another account` : "This GitHub account is already used on another account",
        message: stillHeld
          ? `GitHub is linked for repositories, but each GitHub account can only unlock one ${BRAND.NAME} Free plan. Switch to a different GitHub account (at least 30 days old), or pick a paid plan.`
          : `GitHub is linked for repositories, but each GitHub account can only unlock one ${BRAND.NAME} Free plan. Switch to a different GitHub account (at least 30 days old), add a card (no charge) for Free Models, or pick a paid plan.`,
        actions: [switchAction, openCloudAction],
        durationMs: READABLE_TOAST_DURATION_MS,
      });
      return;
    }
    if (heldReason === "too_new") {
      showToast({
        tone: "info",
        title: atLogin ? `GitHub ${atLogin} is under 30 days old` : "This GitHub account is under 30 days old",
        message: isRefused
          ? "GitHub is linked for repositories. This computer already used another account's free plan, so free credits aren't available here."
          : oldEnoughAt != null
            ? `GitHub is linked for repositories. Free credits unlock on ${formatCloudFreeGithubDay(oldEnoughAt)} — or switch GitHub accounts or add a card (no charge) to start now.`
            : "GitHub is linked for repositories. Free credits unlock when it is 30 days old — or switch GitHub accounts or add a card (no charge) to start now.",
        actions: isRefused ? [openCloudAction] : [switchAction, openCloudAction],
        durationMs: READABLE_TOAST_DURATION_MS,
      });
      return;
    }
    showToast({
      tone: "info",
      title: atLogin ? `Checking GitHub ${atLogin}` : "Checking your GitHub account",
      message: `GitHub is linked for repositories. ${BRAND.NAME} is checking whether it qualifies for your free plan and will update your status in a moment.`,
      actions: [switchAction, openCloudAction],
      durationMs: READABLE_TOAST_DURATION_MS,
    });
    return;
  }
  const noRepos = reposCount === 0;
  const chooseRepos = noRepos
    ? [{ label: "Choose repositories", variant: "secondary" as const, onClick: () => chooseGithubRepositoriesOnGithub(input.settled?.entry) }]
    : undefined;
  if (unlocked && freshAccount) {
    setGithubCloudReady(true);
    showToast({
      tone: "success",
      title: "GitHub connected",
      message: noRepos
        ? `Your free cloud computers are ready. Choose which repositories ${BRAND.NAME} can use on GitHub.`
        : "Your free cloud computers are ready.",
      actions: chooseRepos,
      durationMs: READABLE_TOAST_DURATION_MS,
    });
    return;
  }
  showToast({
    tone: "success",
    title: "GitHub connected",
    message: noRepos
      ? `Choose which repositories ${BRAND.NAME} can use on GitHub.`
      : `Your ${BRAND.NAME} account is linked to GitHub.`,
    actions: chooseRepos,
    ...(chooseRepos ? { durationMs: READABLE_TOAST_DURATION_MS } : {}),
  });
}

/** Where the account's GitHub sign-in stands now (outside React). */
export function githubAccountAppPhase(): GithubAccountAppSignInPhase {
  return store.phase;
}

/** The connect in progress (starting, or waiting on GitHub), or null. */
export function githubConnectInProgress(): Extract<GithubAccountAppSignInPhase, { kind: "starting" | "waiting" }> | null {
  return store.phase.kind === "starting" || store.phase.kind === "waiting" ? store.phase : null;
}

/** Runs `listener` on every sign-in change; returns the unsubscribe. */
export function subscribeGithubAccountApp(listener: () => void): () => void {
  return subscribe(listener);
}

/** Stops following a sign-in (the person closed the browser tab and gave up). */
export function cancelGithubAccountAppSignIn(): void {
  stopPolling();
  setPhase({ kind: "idle" });
}

/** Disconnects GitHub from the ADE account; every machine of the account stops using it. */
export async function signOutGithubAccountApp(): Promise<{
  ok: boolean;
  superseded?: boolean;
  deletedAtGitHub: boolean;
  revokeAtGitHubUrl: string | null;
}> {
  const api = accountAppApi();
  if (!api) return { ok: false, deletedAtGitHub: false, revokeAtGitHubUrl: null };
  const generation = store.generation;
  const result = await api.signOut().catch(() => ({ ok: false as const, error: "unavailable" }));
  if (store.generation !== generation) {
    return { ok: false, superseded: true, deletedAtGitHub: false, revokeAtGitHubUrl: null };
  }
  if (result.ok) {
    // Invalidate the removed authorization and any earlier in-flight read so a
    // subsequent transient "unavailable" status read cannot retain it.
    resetStore(false);
  } else {
    stopPolling();
    setPhase({ kind: "idle" });
  }
  await refreshGithubAccountApp();
  return result.ok
    ? { ok: true, deletedAtGitHub: result.deletedAtGitHub, revokeAtGitHubUrl: result.revokeAtGitHubUrl }
    : { ok: false, deletedAtGitHub: false, revokeAtGitHubUrl: null };
}

export function useGithubAccountApp() {
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);
  useEffect(() => {
    // Read again on each open while the last answer said "not available"
    // (signed out, the server not answering): a later sign-in must show the
    // Connect flow without a window reload. A usable answer is kept for a short
    // time only: a disconnect or a new connect on another computer must show
    // here too. The old answer stays on screen until the new one arrives.
    void refreshGithubAccountAppIfStale();
  }, []);
  const refresh = useCallback(() => refreshGithubAccountApp(), []);
  const status = snapshot.status;
  return {
    /** The account directory answered and has the GitHub App sign-in. */
    supported: Boolean(status?.available),
    loaded: snapshot.loaded || accountAppApi() === null,
    status,
    connected: Boolean(status?.available && status.connected && status.state === "active"),
    needsReauth: Boolean(status?.available && status.connected && status.state === "needs_reauth"),
    phase: snapshot.phase,
    /** A connect is starting or waiting on GitHub. */
    connecting: snapshot.phase.kind === "starting" || snapshot.phase.kind === "waiting",
    refresh,
  };
}

function resetStore(clearListeners: boolean): void {
  stopPolling();
  store.generation += 1;
  store.status = null;
  store.loaded = false;
  store.loadedAt = 0;
  store.inFlight = null;
  store.phase = { kind: "idle" };
  syncSnapshot();
  if (clearListeners) {
    store.listeners.clear();
  } else {
    emit();
  }
}

/** Drops cached account App status on sign-out or account change, and re-reads for mounted views. */
registerAccountOwnedCache("githubAccountApp", () => {
  resetStore(false);
  if (store.listeners.size > 0) {
    void refreshGithubAccountApp();
  }
});

/** Drops module-level state so one test cannot leak into the next. */
export function resetGithubAccountAppForTests(): void {
  resetStore(true);
}

/** Why a GitHub sign-in that failed didn't finish, and what to do next. */
export function githubSignInFailureDetail(phase: Extract<GithubAccountAppSignInPhase, { kind: "failed" }>): string {
  return phase.reason === "denied"
    ? "The sign-in was cancelled on GitHub, so nothing changed. Connect again to try once more."
    : phase.reason === "requested"
      ? "Request sent to your organization's owners. Connect again once they approve."
    : phase.reason === "refused"
      ? "GitHub didn't finish the sign-in, so nothing changed. Connect again to try once more."
    : phase.reason === "expired"
      ? "The sign-in link ran out before it was finished. Connect again to start a new one."
      : phase.reason === "rate_limited"
        ? "Too many sign-ins in a short time. Wait a few minutes, then connect again."
        : phase.reason === "signed_out"
          ? `Sign in to your ${BRAND.NAME} account first.`
          : phase.reason === "unsupported"
            ? `Your ${BRAND.NAME} account can't hold a GitHub sign-in yet.`
            : phase.message ?? `${BRAND.NAME} couldn't start the GitHub sign-in. Check your connection and try again.`;
}
