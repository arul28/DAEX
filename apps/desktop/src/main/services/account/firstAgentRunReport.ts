import { CloudApiError, createCloudApiClient } from "../../../shared/cloudApiClient";
import type { AccountAuthService } from "../../../../../ade-cli/src/services/account/accountAuthService";
import { ACCOUNT_REQUEST_TIMEOUT_MS, accountTokenWithin, DESKTOP_CLOUD_TOKEN_WAIT_MS } from "../adeCloud/cloudAccess";
import type { AgentChatTurnSettledEvent } from "../chat/agentChatService";

/** After a failed report, the next settled turn waits this long before trying again. */
const RETRY_AFTER_MS = 10 * 60_000;

type Account = Pick<AccountAuthService, "getStatus" | "getAccessToken">;

/** Process-wide: a host builds a reporter per project, and the report is per account. */
const state = { reported: new Set<string>(), inFlight: false, retryAt: 0, unsupported: false };

/**
 * Tells the account server once that the signed-in account ran an agent
 * (`POST /cloud/first-agent-run`), so a Gravity ad that brought the account
 * is credited with someone who uses DAEX, not only a sign-up (account-directory
 * `cloud/gravityAdvertiser.ts`; the server does nothing for an account no
 * Gravity ad brought, one with ads off, or a second report).
 *
 * Counts only a completed chat turn a person started: not an automation, a
 * scheduled wake or a restart resume. Nothing is sent while product analytics
 * is off. One report per account per process once the server has it; a
 * failure tries again on a turn at least ten minutes later, and an older
 * server without the route (404) ends it for the process.
 */
export function createFirstAgentRunReporter(deps: {
  analyticsEnabled: () => boolean;
  account: () => Account | null;
  baseUrl: () => string;
  logger?: { info(message: string, meta?: Record<string, unknown>): void };
  now?: () => number;
}): (event: AgentChatTurnSettledEvent) => void {
  const now = deps.now ?? Date.now;

  const report = async (account: Account, userId: string, baseUrl: string) => {
    try {
      await createCloudApiClient({
        baseUrl,
        timeoutMs: ACCOUNT_REQUEST_TIMEOUT_MS,
        accessToken: (options) => accountTokenWithin(account, DESKTOP_CLOUD_TOKEN_WAIT_MS, options),
      }).reportFirstAgentRun();
      state.reported.add(userId);
    } catch (error) {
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
      const status = account?.getStatus();
      const userId = status?.signedIn ? status.userId : null;
      if (!account || !userId || state.reported.has(userId)) return;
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
