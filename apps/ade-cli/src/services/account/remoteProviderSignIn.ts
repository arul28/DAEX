/**
 * A provider sign-in on this computer that a person finishes on another
 * screen (C8): `ade providers sign-in <provider> --remote`, which ADE's server
 * runs over exec when the phone or the web asks. It starts the provider's own
 * sign-in in this brain, with the login runners the Settings sheet uses (they
 * outlive the short command), and answers with the link and code the CLI
 * printed. A pasted code goes to the runner's `submitCode` (`writeLoginCode`).
 *
 * `CLOUD_REMOTE_SIGN_IN` allows only device and pasted-code flows here.
 * Claude uses a private terminal on the target computer. The table refuses
 * `--remote` for it.
 */

import {
  CLOUD_SIGN_IN_CODE_REFUSED,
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

export type RemoteProviderSignInDeps = {
  /** Codex accounts: their account's id is needed (the default one). */
  providerAccounts: () => Promise<Runner & { start: (instanceId: string, options: { deviceAuth: boolean; timeoutMs?: number }) => RunnerStatus }>;
  defaultInstanceId: (provider: "codex") => Promise<string>;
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

const PROVIDER_ACCOUNT = "p_";
const AGENT_CLI = "c_";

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

  const runnerOf = async (jobId: string): Promise<{ runner: Runner; loginId: string }> => {
    const trimmed = jobId.trim();
    if (trimmed.startsWith(PROVIDER_ACCOUNT)) return { runner: await deps.providerAccounts(), loginId: trimmed.slice(PROVIDER_ACCOUNT.length) };
    if (trimmed.startsWith(AGENT_CLI)) return { runner: await deps.agentClis(), loginId: trimmed.slice(AGENT_CLI.length) };
    throw new Error("That sign-in is no longer running. Start it again.");
  };

  return {
    async start(provider: string, options?: { timeoutMs?: number }): Promise<CloudRemoteSignInStatus> {
      const row = cloudRemoteSignInOf(provider);
      if (!row) throw new Error(`${BRAND.NAME} doesn't know the provider "${provider}".`);
      if (!cloudRemoteSignInRuns(row)) throw new Error(cloudRemoteSignInRefusal(row));
      const timeoutMs = timeoutOf(options);
      let jobId: string;
      let runner: Runner;
      let status: RunnerStatus;
      if (row.provider === "codex") {
        const accounts = await deps.providerAccounts();
        // The browser is on another screen: Codex signs in with a device code.
        status = accounts.start(await deps.defaultInstanceId("codex"), { deviceAuth: true, ...(timeoutMs ? { timeoutMs } : {}) });
        runner = accounts;
        jobId = `${PROVIDER_ACCOUNT}${status.loginId}`;
      } else {
        if (!isAgentCliLoginProvider(row.provider)) throw new Error(`${BRAND.NAME} can't run ${row.label}'s sign-in for another screen.`);
        const clis = await deps.agentClis();
        status = await clis.start({ provider: row.provider, ...(timeoutMs ? { timeoutMs } : {}) });
        runner = clis;
        jobId = `${AGENT_CLI}${status.loginId}`;
      }
      // Answer within the server's short exec: once the link (and a code, for a device flow) is out.
      const until = Date.now() + FIRST_LINK_WAIT_MS;
      while (status.state === "running" && !(status.url && (row.remoteSignIn !== "device" || status.deviceCode)) && Date.now() < until) {
        await sleep(FIRST_LINK_POLL_MS);
        status = runner.status(status.loginId);
      }
      return answerOf(jobId, status);
    },

    async status(jobId: string): Promise<CloudRemoteSignInStatus> {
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
      if (!trimmed) throw new Error("Paste the code the sign-in page showed.");
      const id = jobId.trim();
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
    async cancel(jobId: string): Promise<void> {
      const id = jobId.trim();
      codeSentOn.delete(id);
      const { runner, loginId } = await runnerOf(id);
      await runner.cancel?.(loginId);
    },
  };
}

export type RemoteProviderSignIn = ReturnType<typeof createRemoteProviderSignIn>;
