/**
 * A provider sign-in on this computer that a person finishes on another
 * screen (C8): `ade providers sign-in <provider> --remote`, which ADE's server
 * runs over exec when the phone or the web asks. It starts the agent CLI's own
 * sign-in in this brain, with the agent-CLI login runner Settings uses (it
 * outlives the short command), and answers with the link and code the CLI
 * printed. A pasted code goes to the runner's `submitCode` (`writeLoginCode`).
 *
 * `CLOUD_REMOTE_SIGN_IN` allows only agent-CLI device and pasted-code flows
 * here. Claude and Codex use a private terminal on the target computer, and
 * the table refuses `--remote` for both.
 */

import {
  CLOUD_SIGN_IN_CODE_REFUSED,
  CLOUD_SIGN_IN_CODE_RETRY,
  cloudRemoteSignInRefusal,
  cloudRemoteSignInOf,
  cloudRemoteSignInRuns,
  type CloudRemoteSignInState,
  type CloudRemoteSignInStatus,
} from "../../../../account-directory/src/cloud/contract";
import {
  isAgentCliLoginProvider,
  type AgentCliLoginStartArgs,
} from "../../../../desktop/src/shared/types/agentCliLogin";
import { isAntigravitySignInRunning, type AntigravitySignInState } from "../../../../desktop/src/shared/types/config";
import type { ProviderLoginState } from "../../../../desktop/src/shared/types/providerInstances";
import { BRAND } from "../../../../desktop/src/shared/brand";

/** The slice of a login runner's status this needs (the provider account runner and the agent CLI runner share it). */
type RunnerStatus = {
  loginId: string;
  state: ProviderLoginState;
  url: string | null;
  deviceCode?: string;
  awaitingCode: boolean;
  message?: string;
};

type Runner = {
  status: (loginId: string) => RunnerStatus;
  submitCode: (loginId: string, code: string) => RunnerStatus;
  /** Stops a running sign-in. Left out: it runs to its own timeout. */
  cancel?: (loginId: string) => unknown;
};

type AntigravityRunner = Pick<typeof import("../../../../desktop/src/main/services/ai/antigravitySignIn"),
  "startAntigravitySignIn" | "getAntigravitySignInState" | "completeAntigravitySignIn" | "cancelAntigravitySignIn">;

export type RemoteProviderSignInDeps = {
  antigravity: () => Promise<AntigravityRunner>;
  /** The agent CLIs with their own sign-in (Grok, Devin, Muse, Copilot, Droid, Kimi). */
  agentClis: () => Promise<Runner & { start: (args: AgentCliLoginStartArgs) => Promise<RunnerStatus> }>;
  sleep?: (ms: number) => Promise<void>;
};

/** How long a start waits for the CLI to print its link before it answers anyway (the status read shows it later). */
const FIRST_LINK_WAIT_MS = 9_000;
const FIRST_LINK_POLL_MS = 250;
/** Wait for a pasted code's verdict within the server's short exec. */
const VERDICT_WAIT_MS = 6_000;
const VERDICT_POLL_MS = 500;
/** Runner limit, independent of the cloud launch deadline. */
const MAX_REMOTE_TIMEOUT_MS = 30 * 60_000;

const AGENT_CLI = "c_";
const ANTIGRAVITY = "a_";

// Recognize only definitive validation, expiry and provider refusals. A
// transport error (including a process exit code) says nothing about the code.
function googleCodeRefused(message: string): boolean {
  return /paste the code|not an Antigravity sign-in code|sign-in expired|not approved|invalid_grant|did not accept that code|(?:invalid|expired|refused) code|code (?:is |was )?(?:invalid|expired|refused)/i.test(message);
}

function googleAnswer(jobId: string, flow: AntigravitySignInState): CloudRemoteSignInStatus {
  const stale = !flow.flowId || jobId !== ANTIGRAVITY + flow.flowId || flow.phase === "idle";
  const state: CloudRemoteSignInState = stale || flow.phase === "failed" || flow.phase === "cancelled" ? "failed"
    : flow.phase === "succeeded" ? "done" : flow.phase === "verifying" ? "verifying" : "running";
  const waiting = !stale && flow.phase === "waiting";
  const refused = !stale && flow.phase === "failed" && googleCodeRefused(flow.message ?? "");
  return {
    jobId, state, userCode: null,
    url: waiting ? flow.authorizationUrl : null,
    needsPastedCode: waiting && flow.acceptsCallbackUrl,
    reason: stale ? "This Antigravity sign-in is no longer running. Start it again."
      : state === "failed" ? flow.message ?? "Antigravity sign-in stopped." : null,
    ...(refused ? { verdict: "refused" as const, reason: CLOUD_SIGN_IN_CODE_REFUSED } : {}),
    ...((waiting && !flow.acceptsCallbackUrl) || state === "verifying" ? { codeSent: true } : {}),
  };
}

async function submitGoogleCode(
  runner: AntigravityRunner, jobId: string, code: string, sleep: (ms: number) => Promise<void>,
): Promise<CloudRemoteSignInStatus> {
  const flowId = jobId.slice(ANTIGRAVITY.length);
  let flow = await runner.getAntigravitySignInState();
  if (flow.flowId !== flowId) return googleAnswer(jobId, flow);
  if (flow.phase === "waiting" && flow.acceptsCallbackUrl) {
    try {
      flow = await runner.completeAntigravitySignIn({ flowId, callbackUrl: code });
    } catch (error) {
      // Validation rejects before writing to stdin. Never echo the submitted value.
      flow = await runner.getAntigravitySignInState();
      if (flow.flowId === flowId && flow.phase === "waiting" && flow.acceptsCallbackUrl) {
        if (!(error instanceof Error && googleCodeRefused(error.message))) throw error;
        return { ...googleAnswer(jobId, flow), verdict: "refused", reason: CLOUD_SIGN_IN_CODE_RETRY };
      }
    }
  }
  // stdin accepted the write, but Google has not necessarily accepted the code.
  const until = Date.now() + VERDICT_WAIT_MS;
  while (flow.flowId === flowId && flow.phase === "waiting" && !flow.acceptsCallbackUrl && Date.now() < until) {
    await sleep(VERDICT_POLL_MS);
    flow = await runner.getAntigravitySignInState();
  }
  const answer = googleAnswer(jobId, flow);
  if (flow.flowId !== flowId) return answer;
  if (answer.state === "done" || answer.state === "verifying") return { ...answer, verdict: "accepted", codeSent: true };
  if (answer.verdict === "refused") return { ...answer, codeSent: true };
  return { ...answer, verdict: null };
}

/** A runner's state as the phone and the web read it. */
const ANSWER_STATE: Record<ProviderLoginState, CloudRemoteSignInState> = {
  running: "pending",
  verifying: "pending",
  succeeded: "done",
  failed: "failed",
  cancelled: "failed",
};

function answerOf(jobId: string, status: RunnerStatus): CloudRemoteSignInStatus {
  const state = ANSWER_STATE[status.state] ?? "pending";
  return {
    jobId,
    state,
    url: status.url,
    userCode: status.deviceCode ?? null,
    needsPastedCode: status.awaitingCode,
    reason: state === "failed" ? status.message ?? (status.state === "cancelled" ? "The sign-in was stopped." : "The sign-in didn't finish.") : null,
  };
}

export function createRemoteProviderSignIn(deps: RemoteProviderSignInDeps) {
  const sleep = deps.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  // A code pasted on a job's current link, until that link changes or ends: the
  // launch wait reads it so a refused code's restart says so (`codeSent`).
  const codeSentOn = new Map<string, string | null>();
  const withCodeSent = (answer: CloudRemoteSignInStatus): CloudRemoteSignInStatus => {
    const sentOn = codeSentOn.get(answer.jobId);
    if (sentOn === undefined) return answer;
    // A new link (a restart) is a new page: the code was for the old one.
    if (answer.state === "pending" && sentOn !== answer.url) {
      codeSentOn.delete(answer.jobId);
      return answer;
    }
    return { ...answer, codeSent: true };
  };
  const timeoutOf = (options?: { timeoutMs?: number }): number | undefined =>
    typeof options?.timeoutMs === "number" && options.timeoutMs > 0 ? Math.min(MAX_REMOTE_TIMEOUT_MS, Math.round(options.timeoutMs)) : undefined;

  // Serialize the read/start pair. A launch and a queued message can arrive
  // together before either sees the other’s flow. Only the last waiter may
  // stop a login we started, and Settings owns any flow we merely joined.
  let googleStart: Promise<AntigravitySignInState> | undefined;
  let googleJob: { id: string; waiters: Set<string>; anonymous: number; owned: boolean } | undefined;
  const startOrJoinGoogle = async (runner: AntigravityRunner, timeoutMs?: number) => {
    const current = await runner.getAntigravitySignInState();
    const join = current.method === "oauth-personal" && current.transport === "paste" && isAntigravitySignInRunning(current);
    const flow = join ? current : await runner.startAntigravitySignIn({ method: "oauth-personal", transport: "paste", timeoutMs });
    if (!flow.flowId) throw new Error("Antigravity could not start sign-in.");
    const id = ANTIGRAVITY + flow.flowId;
    if (googleJob?.id !== id) googleJob = { id, waiters: new Set(), anonymous: 0, owned: !join };
    return flow;
  };

  const runnerOf = async (jobId: string): Promise<{ runner: Runner; loginId: string }> => {
    const trimmed = jobId.trim();
    if (trimmed.startsWith(AGENT_CLI)) return { runner: await deps.agentClis(), loginId: trimmed.slice(AGENT_CLI.length) };
    throw new Error("That sign-in is no longer running. Start it again.");
  };

  return {
    async start(provider: string, options?: { timeoutMs?: number; waiterId?: string }): Promise<CloudRemoteSignInStatus> {
      const row = cloudRemoteSignInOf(provider);
      if (!row) throw new Error(`${BRAND.NAME} doesn't know the provider "${provider}".`);
      if (!cloudRemoteSignInRuns(row)) throw new Error(cloudRemoteSignInRefusal(row));
      if (row.provider === "antigravity") {
        const runner = await deps.antigravity();
        googleStart ??= startOrJoinGoogle(runner, timeoutOf(options)).finally(() => { googleStart = undefined; });
        let flow = await googleStart;
        const flowId = flow.flowId;
        const jobId = ANTIGRAVITY + flowId;
        // A launch retries with the same id if it never received the link.
        // Unkeyed callers still represent one independent waiter per start.
        if (googleJob?.id === jobId) {
          if (options?.waiterId) googleJob.waiters.add(options.waiterId);
          else googleJob.anonymous++;
        }
        const until = Date.now() + FIRST_LINK_WAIT_MS;
        while (flow.flowId === flowId && Date.now() < until
          && (flow.phase === "starting" || (flow.phase === "waiting" && !flow.authorizationUrl))) {
          await sleep(FIRST_LINK_POLL_MS);
          flow = await runner.getAntigravitySignInState();
        }
        return googleAnswer(jobId, flow);
      }
      if (!isAgentCliLoginProvider(row.provider)) throw new Error(`${BRAND.NAME} can't run ${row.label}'s sign-in for another screen.`);
      const timeoutMs = timeoutOf(options);
      const runner = await deps.agentClis();
      let status = await runner.start({ provider: row.provider, ...(timeoutMs ? { timeoutMs } : {}) });
      const jobId = `${AGENT_CLI}${status.loginId}`;
      // Answer within the server's short exec: once the link (and a code, for a device flow) is out.
      const until = Date.now() + FIRST_LINK_WAIT_MS;
      while (status.state === "running" && !(status.url && (row.remoteSignIn !== "device" || status.deviceCode)) && Date.now() < until) {
        await sleep(FIRST_LINK_POLL_MS);
        status = runner.status(status.loginId);
      }
      return answerOf(jobId, status);
    },

    async status(jobId: string): Promise<CloudRemoteSignInStatus> {
      if (jobId.trim().startsWith(ANTIGRAVITY)) {
        const flow = await (await deps.antigravity()).getAntigravitySignInState();
        return googleAnswer(jobId.trim(), flow);
      }
      const { runner, loginId } = await runnerOf(jobId);
      return withCodeSent(answerOf(jobId, runner.status(loginId)));
    },

    /**
     * Passes the code on, then reads the sign-in for its verdict for up to
     * `VERDICT_WAIT_MS`: refused (it failed, or its link changed: the launch
     * wait already started a new one), accepted (the provider took it and DAEX
     * finishes), done, or still pending.
     */
    async submitCode(jobId: string, code: string): Promise<CloudRemoteSignInStatus> {
      const trimmed = code.trim();
      const id = jobId.trim();
      if (id.startsWith(ANTIGRAVITY)) return submitGoogleCode(await deps.antigravity(), id, trimmed, sleep);
      if (!trimmed) throw new Error("Paste the code the sign-in page showed.");
      const { runner, loginId } = await runnerOf(id);
      const before = runner.status(loginId);
      let raw = runner.submitCode(loginId, trimmed);
      let answer = answerOf(id, raw);
      codeSentOn.set(id, before.url);
      const until = Date.now() + VERDICT_WAIT_MS;
      for (;;) {
        if (answer.state === "done") return { ...answer, verdict: "accepted" };
        // A refusal, or a new link the wait already started after one: the code didn't work.
        if (answer.state === "failed" || (before.url && answer.url && answer.url !== before.url)) {
          return { ...answer, state: "failed", reason: CLOUD_SIGN_IN_CODE_REFUSED, verdict: "refused", codeSent: true };
        }
        if (raw.state === "verifying") return { ...answer, verdict: "accepted", codeSent: true };
        if (Date.now() >= until) return { ...answer, verdict: null, codeSent: true };
        await sleep(VERDICT_POLL_MS);
        raw = runner.status(loginId);
        answer = answerOf(id, raw);
      }
    },

    /** Stops a sign-in a launch's wait started (the wait ended). */
    async cancel(jobId: string, waiterId?: string): Promise<void> {
      const id = jobId.trim();
      if (id.startsWith(ANTIGRAVITY)) {
        const runner = await deps.antigravity();
        // A second waiter may still be reading the current flow.
        if (googleStart) await googleStart.catch(() => undefined);
        if (waiterId && googleJob?.id !== id) return;
        if (googleJob?.id === id) {
          if (waiterId) {
            if (!googleJob.waiters.delete(waiterId)) return;
          } else if (googleJob.anonymous > 0) {
            googleJob.anonymous--;
          }
          if (googleJob.waiters.size || googleJob.anonymous) return;
          const owned = googleJob.owned;
          googleJob = undefined;
          if (!owned) return;
        }
        await runner.cancelAntigravitySignIn({ flowId: id.slice(ANTIGRAVITY.length) });
        return;
      }
      codeSentOn.delete(id);
      const { runner, loginId } = await runnerOf(id);
      await runner.cancel?.(loginId);
    },
  };
}

export type RemoteProviderSignIn = ReturnType<typeof createRemoteProviderSignIn>;
