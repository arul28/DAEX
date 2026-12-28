import { CloudApiError, createCloudApiClient } from "../../../shared/cloudApiClient";
import { ACCOUNT_REQUEST_TIMEOUT_MS, accountTokenWithin, DESKTOP_CLOUD_TOKEN_WAIT_MS } from "../adeCloud/cloudAccess";
import type { AgentChatTurnSettledEvent } from "../chat/agentChatService";

/** After a failed report, the next settled turn waits this long before trying again. */
const RETRY_AFTER_MS = 10 * 60_000;
/**
 * Once a report succeeds for an account in this process, wait at least this
 * long before reporting another settled turn so long-running apps also credit
 * a second-day return (`ReturnedSecondDay`) without missing the 20-hour
 * server threshold after a mid-day restart, second computer, or clock skew.
 */
const REPORT_COOLDOWN_MS = 4 * 60 * 60_000;

/** The account service, as `cloudAccess` takes it (no import across the app boundary). */
type Account = Parameters<typeof accountTokenWithin>[0];

class AccountChangedError extends Error {}

function signedInAs(account: Account): string | null {
  const status = account.getStatus();
  return status?.signedIn ? status.userId : null;
}

/** Process-wide: a host builds a reporter per project, and the report is per account. */
const state = { reportedAt: new Map<string, number>(), inFlight: false, retryAt: 0, unsupported: false };

/**
 * Tells the account server once that the signed-in account ran an agent
 * (`POST /cloud/first-agent-run`), so a Gravity ad that brought the account
 * is credited with someone who uses DAEX, not only a sign-up (account-directory
 * `cloud/gravityAdvertiser.ts`; the server does nothing for an account no
 * Gravity ad brought, one with ads off, or a second report).
 *
 * Counts only a completed chat turn a person started: not an automation, a
 * scheduled wake or a restart resume. Nothing is sent while product analytics
 * is off. Reports at most once every four hours per account per process once
 * the server has it; a failure tries again on a turn at least ten minutes
 * later, and an older server without the route (404) ends it for the process.
 */
export function createFirstAgentRunReporter(deps: {
  analyticsEnabled: () => boolean;
  account: () => Account | null;
  baseUrl: () => string | null;
  logger?: { info(message: string, meta?: Record<string, unknown>): void };
  now?: () => number;
}): (event: AgentChatTurnSettledEvent) => void {
  const now = deps.now ?? Date.now;

  const report = async (account: Account, userId: string, baseUrl: string) => {
    try {
      await createCloudApiClient({
        baseUrl,
        timeoutMs: ACCOUNT_REQUEST_TIMEOUT_MS,
        accessToken: async (options) => {
          const token = await accountTokenWithin(account, DESKTOP_CLOUD_TOKEN_WAIT_MS, options);
          // A token refresh that waited through a sign-in to another account returns that account's token.
          if (signedInAs(account) !== userId) throw new AccountChangedError();
          return token;
        },
      }).reportFirstAgentRun();
      state.reportedAt.set(userId, now());
    } catch (error) {
      // Another account signed in meanwhile: nothing was sent for it, and the first stays unreported for a later turn.
      if (error instanceof AccountChangedError) return;
      if (error instanceof CloudApiError && error.status === 404) state.unsupported = true;
      else state.retryAt = now() + RETRY_AFTER_MS;
      deps.logger?.info("account.first_agent_run_report_failed", {
        status: error instanceof CloudApiError ? error.status : null,
        code: error instanceof CloudApiError ? error.code : null,
      });
    } finally {
      state.inFlight = false;
    }
  };

  return (event) => {
    if (event.status !== "completed" || event.sessionSurface === "automation" || event.trigger !== "user") return;
    if (state.inFlight || state.unsupported || now() < state.retryAt) return;
    try {
      if (!deps.analyticsEnabled()) return;
      const account = deps.account();
      const userId = account ? signedInAs(account) : null;
      if (!account || !userId) return;
      const lastReportedAt = state.reportedAt.get(userId);
      if (lastReportedAt !== undefined && now() - lastReportedAt < REPORT_COOLDOWN_MS) return;
      const baseUrl = deps.baseUrl();
      if (!baseUrl) return;
      state.inFlight = true;
      void report(account, userId, baseUrl);
    } catch {
      // A sign-in or config read that throws costs this report, never the turn.
      state.inFlight = false;
    }
  };
}
