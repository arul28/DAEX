/**
 * Device-login join loop for a newly booted DAEX Cloud computer
 * (`cloudBootLaunch.ts`). Signs the computer into the launch's account using
 * its one-time join code: direct HTTP ticket sign-in first (retrying
 * transient edge/network errors), headless Chromium fallback when a ticket is
 * unused, automatic rejoin retries on transient failure within the server's
 * `MAX_REJOINS` ceiling, and a final `needs_approval` fallback with fresh
 * 10-minute codes if human confirmation is genuinely required.
 */

import { CloudApiError } from "../../../../desktop/src/shared/cloudApiClient";
import type { CloudBootLaunchDeps } from "./cloudBootLaunch";
import type { HeadlessApprovalResult } from "./cloudHeadlessApproval";

/** A just-booted computer's device sign-in is tried this many times (each one retries the network itself; stays within server MAX_REJOINS = 5). */
const JOIN_ATTEMPTS = 4;
/** A device sign-in a person still has to approve: asked again this often, each a fresh 10-minute code, never past the join window. */
const APPROVAL_ROUNDS = 6;
/** The join's refusals a fresh device sign-in can get past (the code was given back, or the server was busy). */
const JOIN_RETRY_CODES: ReadonlySet<string> = new Set(["expired", "not_found", "already_used", "unavailable", "network", "timeout"]);
/** The server is still making this computer (its create answer was lost): asked again with a backoff, this long at most. */
const JOIN_NOT_READY_CODE = "join_not_ready";
const JOIN_NOT_READY_MAX_MS = 10 * 60_000;
const JOIN_NOT_READY_FIRST_DELAY_MS = 5_000;
const JOIN_NOT_READY_MAX_DELAY_MS = 60_000;
/** A device sign-in with less time left than this is replaced before it is named in a join. */
const LOGIN_MIN_LEFT_MS = 2 * 60_000;
/** The needs-approval report's refusals that end the wait: the join window closed, or the launch did. */
const JOIN_OVER_CODES: ReadonlySet<string> = new Set(["join_expired", "launch_closed", "join_refused"]);

type DeviceLoginHandle = Awaited<ReturnType<CloudBootLaunchDeps["account"]["startDeviceLogin"]>>;

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/**
 * Signs this computer in with its join code. True once signed in; false
 * when it can't (a code that isn't valid any more, the join window closed,
 * or no account server).
 */
export async function joinCloudBootLaunch(
  deps: CloudBootLaunchDeps,
  sleep: (ms: number) => Promise<void>,
): Promise<boolean> {
  const { launchId, instanceId, logger } = deps;
  const api = deps.api();
  const joinCode = deps.joinCode;
  if (!api || !joinCode) {
    logger.warn("cloud_boot_launch.cannot_join", { launchId, hasCode: Boolean(joinCode) });
    return false;
  }
  // The server's join window; unknown until its first answer.
  let joinEnds = Number.POSITIVE_INFINITY;
  const windowOpen = () => Date.now() < joinEnds;
  // Kept across a `join_not_ready` wait while it has time left, so the wait doesn't start a sign-in per ask.
  let pending: DeviceLoginHandle | null = null;
  // Kept across automatic rejoin retries: if the previous attempt's `/device/callback` landed late and the server
  // refuses our rejoin with `409 join_used` (`signInApproved` is true), we can still collect that completed session.
  let lastJoinedLogin: DeviceLoginHandle | null = null;
  let notReadySince: number | null = null;
  let notReadyDelay = JOIN_NOT_READY_FIRST_DELAY_MS;

  for (let attempt = 1; attempt <= JOIN_ATTEMPTS && windowOpen(); attempt += 1) {
    let login: DeviceLoginHandle;
    let url: string;
    try {
      login = pending && Date.parse(pending.expiresAt) - Date.now() > LOGIN_MIN_LEFT_MS
        ? pending
        : await deps.account.startDeviceLogin();
      pending = login;
      const answer = await api.joinLaunch(launchId, instanceId, { nonce: joinCode, userCode: login.userCode });
      if (typeof answer.joinExpiresAt === "number") joinEnds = answer.joinExpiresAt;
      if (!("url" in answer)) throw new Error("The account server answered the join without a link.");
      url = answer.url;
    } catch (error) {
      const code = error instanceof CloudApiError ? error.code : "unknown";
      if (code === JOIN_NOT_READY_CODE) {
        // The server is still making this computer: not a failed attempt, asked again with a backoff, for a bounded time.
        notReadySince ??= Date.now();
        if (Date.now() - notReadySince < JOIN_NOT_READY_MAX_MS) {
          logger.info("cloud_boot_launch.join_not_ready", { launchId, waitMs: notReadyDelay });
          await sleep(notReadyDelay);
          notReadyDelay = Math.min(notReadyDelay * 2, JOIN_NOT_READY_MAX_DELAY_MS);
          attempt -= 1;
          continue;
        }
        logger.warn("cloud_boot_launch.join_never_ready", { launchId, waitedMs: Date.now() - notReadySince });
        return false;
      }
      logger.warn("cloud_boot_launch.join_refused", { launchId, attempt, code, error: errorText(error) });
      // A refused join gets a fresh device sign-in next time (its code may have been given back or spent).
      pending = null;
      if (code === "join_used" && lastJoinedLogin) {
        // The server refuses a rejoin once the previous attempt's sign-in is already approved (`signInApproved`).
        if (await collectApprovedLogin(deps, lastJoinedLogin, windowOpen, sleep)) return true;
        return deps.account.isSignedIn();
      }
      // A network still coming up (`unknown`: the device sign-in itself), or a link that couldn't be minted.
      if (code === "unknown" || JOIN_RETRY_CODES.has(code)) {
        await sleep(3_000);
        continue;
      }
      return false;
    }
    pending = null;
    lastJoinedLogin = login;
    const controller = new AbortController();
    const opened: HeadlessApprovalResult = deps.approveHeadless
      ? await deps.approveHeadless(url, controller.signal).catch((error: unknown) => {
          logger.warn("cloud_boot_launch.headless_approval_failed", { launchId, error: errorText(error) });
          return "timed_out" as const;
        })
      : "closed";
    logger.info("cloud_boot_launch.headless_approval", { launchId, result: opened });
    if (opened === "signed_in" && await waitSignedIn(deps, login, joinEnds, sleep, true)) return true;
    // A callback that succeeded right before its response dropped leaves `login` approved on the server:
    // poll once before retrying or falling back so we never throw away a completed sign-in.
    if (opened !== "signed_in" && opened !== "cancelled") {
      try {
        const polled = await deps.account.pollDeviceLogin(login.sessionId);
        if (polled.status === "signed_in" || deps.account.isSignedIn()) return true;
      } catch (error) {
        logger.warn("cloud_boot_launch.poll_failed", { launchId, error: errorText(error) });
      }
    }
    // Transient approval errors (e.g. Cloudflare 522, 5xx, network timeout) or an approved link whose session
    // wasn't collected retry automatic join with a fresh device code before ever asking a person to approve.
    const retryAutomatic = opened === "timed_out" || opened === "signed_in";
    if (retryAutomatic && attempt < JOIN_ATTEMPTS && windowOpen()) {
      const delayMs = Math.min(attempt * 3_000, 15_000);
      logger.info("cloud_boot_launch.headless_approval_retrying", { launchId, attempt, result: opened, delayMs });
      await sleep(delayMs);
      continue;
    }
    // A person has to confirm: one tap in their own browser, a fresh code each 10 minutes, inside the join window.
    // The join's own sign-in link claimed the first code, and an approval page refuses a claimed code ("Sign-in
    // already started"), so the person gets a fresh one from the first round on.
    let current = login;
    try {
      current = await deps.account.startDeviceLogin();
    } catch (error) {
      logger.warn("cloud_boot_launch.device_login_failed", { launchId, error: errorText(error) });
    }
    for (let round = 0; round < APPROVAL_ROUNDS && windowOpen(); round += 1) {
      try {
        const answer = await api.joinLaunch(launchId, instanceId, { nonce: joinCode, needsApproval: true, userCode: current.userCode });
        if (typeof answer.joinExpiresAt === "number") joinEnds = answer.joinExpiresAt;
      } catch (error) {
        const code = error instanceof CloudApiError ? error.code : "unknown";
        logger.warn("cloud_boot_launch.needs_approval_failed", { launchId, code, error: errorText(error) });
        if (code === "join_used" && lastJoinedLogin) {
          if (await collectApprovedLogin(deps, lastJoinedLogin, windowOpen, sleep)) return true;
          return deps.account.isSignedIn();
        }
        if (JOIN_OVER_CODES.has(code)) return deps.account.isSignedIn();
      }
      if (await waitSignedIn(deps, current, joinEnds, sleep)) return true;
      if (deps.account.isSignedIn()) return true;
      if (!windowOpen()) break;
      try {
        current = await deps.account.startDeviceLogin();
      } catch (error) {
        logger.warn("cloud_boot_launch.device_login_failed", { launchId, error: errorText(error) });
        await sleep(3_000);
      }
    }
    return deps.account.isSignedIn();
  }
  if (!windowOpen()) logger.warn("cloud_boot_launch.join_window_closed", { launchId });
  return deps.account.isSignedIn();
}

/**
 * Bounded poll against a previously submitted device login when the server
 * rejects a rejoin/needs-approval update with `join_used` because that earlier
 * sign-in finished approving after a dropped callback response.
 */
async function collectApprovedLogin(
  deps: CloudBootLaunchDeps,
  login: DeviceLoginHandle,
  windowOpen: () => boolean,
  sleep: (ms: number) => Promise<void>,
): Promise<boolean> {
  let intervalSec = Math.max(2, login.intervalSec);
  for (let poll = 0; poll < 3 && windowOpen(); poll += 1) {
    await sleep(intervalSec * 1_000);
    try {
      const polled = await deps.account.pollDeviceLogin(login.sessionId);
      if (polled.status === "signed_in" || deps.account.isSignedIn()) return true;
      if (polled.status === "expired" || polled.status === "error") break;
      if (polled.intervalSec) intervalSec = Math.max(2, polled.intervalSec);
    } catch (pollError) {
      deps.logger.warn("cloud_boot_launch.poll_failed", { launchId: deps.launchId, error: errorText(pollError) });
    }
  }
  return deps.account.isSignedIn();
}

/** Polls one device sign-in until it ends or the join window closes; true when this computer is signed in. */
async function waitSignedIn(
  deps: CloudBootLaunchDeps,
  login: { sessionId: string; intervalSec: number; expiresAt: string },
  joinEnds: number,
  sleep: (ms: number) => Promise<void>,
  immediate = false,
): Promise<boolean> {
  let interval = Math.max(2, login.intervalSec);
  const until = Math.min(Date.parse(login.expiresAt) || Date.now() + 10 * 60_000, joinEnds);
  let skipNextSleep = immediate;
  while (Date.now() < until) {
    if (skipNextSleep) skipNextSleep = false;
    else await sleep(interval * 1_000);
    let polled: Awaited<ReturnType<CloudBootLaunchDeps["account"]["pollDeviceLogin"]>>;
    try {
      polled = await deps.account.pollDeviceLogin(login.sessionId);
    } catch (error) {
      deps.logger.warn("cloud_boot_launch.poll_failed", { launchId: deps.launchId, error: errorText(error) });
      continue;
    }
    if (polled.status === "signed_in") return true;
    if (polled.status === "expired" || polled.status === "error") return deps.account.isSignedIn();
    if (polled.intervalSec) interval = Math.max(2, polled.intervalSec);
  }
  return deps.account.isSignedIn();
}
