// Starts ADE's Beta workflow (.github/workflows/beta.yml) every half hour.
//
// GitHub's own `schedule` trigger ran hours late for this repo and dropped the
// ticks it missed (2026-11-02: about one Beta run every 3.5-7.5 hours instead
// of every half hour), so Cloudflare's cron is the timer and the workflow's
// schedule is only a backup. This only starts the run. The workflow still
// decides whether a beta is due (green main commit, 3 h gap, something that
// ships changed), so a start that finds nothing to do ends in a minute.

export type BetaTimerEnv = {
  /**
   * Fine-grained GitHub token for arul28/DAEX with "Actions: read and write"
   * (wrangler secret). Unset, the timer does nothing.
   */
  GITHUB_BETA_DISPATCH_TOKEN?: string;
};

const WORKFLOW_URL = "https://api.github.com/repos/arul28/DAEX/actions/workflows/beta.yml";

// A 4xx means the token or the workflow is wrong, which only a person can fix,
// so it throws and reaches Sentry with GitHub's own reason ("Resource not
// accessible by personal access token", "Bad credentials"): a 403 alone does
// not say whether the token lost its access or expired. A 5xx, or a 403/429
// for a spent rate limit, is GitHub having a bad moment; the next tick tries again.
async function checkResponse(response: Response, step: string): Promise<boolean> {
  if (response.ok) return true;
  // A spent primary limit says `x-ratelimit-remaining: 0`; a secondary limit sends `retry-after`.
  const rateLimited = response.status === 429
    || (response.status === 403
      && (response.headers.get("x-ratelimit-remaining") === "0" || response.headers.has("retry-after")));
  if (response.status >= 500 || rateLimited) {
    console.warn("beta_timer.github_unavailable", { step, status: response.status, rateLimited });
    return false;
  }
  let reason = "";
  try {
    const body = (await response.json()) as { message?: unknown };
    if (typeof body.message === "string") reason = body.message.replace(/\s+/g, " ").slice(0, 160);
  } catch {
    // No JSON body: the status alone.
  }
  throw new Error(`beta timer: GitHub answered ${response.status} to ${step}${reason ? `: ${reason}` : ""}`);
}

export async function runBetaTimer(env: BetaTimerEnv): Promise<void> {
  const token = env.GITHUB_BETA_DISPATCH_TOKEN?.trim();
  if (!token) {
    console.log("beta_timer.no_token");
    return;
  }
  const headers = {
    accept: "application/vnd.github+json",
    authorization: `Bearer ${token}`,
    "user-agent": "ade-github-webhook-relay",
    "x-github-api-version": "2022-11-28",
  };

  // The owner pauses betas by disabling the workflow (`gh workflow disable
  // beta.yml`). A dispatch to a disabled workflow is a 4xx, which would reach
  // Sentry every tick, so read its state first and stand down quietly.
  const workflow = await fetch(WORKFLOW_URL, { headers });
  if (!await checkResponse(workflow, "read the workflow")) return;
  const { state } = (await workflow.json()) as { state?: string };
  if (state !== "active") {
    console.log("beta_timer.paused", { state: state ?? null });
    return;
  }

  // A beta that is building takes about 40 minutes. A start now would only
  // wait behind it in the workflow's concurrency group, so skip this tick.
  // Previews have their own group (beta.yml's run-name marks them), so they
  // never hold a beta back.
  const runs = await fetch(`${WORKFLOW_URL}/runs?per_page=10`, { headers });
  if (!await checkResponse(runs, "list runs")) return;
  const { workflow_runs: recent = [] } = (await runs.json()) as {
    workflow_runs?: Array<{ status?: string; display_title?: string }>;
  };
  if (recent.some((run) => run.status !== "completed" && !run.display_title?.startsWith("Beta preview"))) {
    console.log("beta_timer.run_active");
    return;
  }

  const dispatch = await fetch(`${WORKFLOW_URL}/dispatches`, {
    method: "POST",
    headers,
    body: JSON.stringify({ ref: "main" }),
  });
  if (!await checkResponse(dispatch, "start the workflow")) return;
  console.log("beta_timer.dispatched");
}
