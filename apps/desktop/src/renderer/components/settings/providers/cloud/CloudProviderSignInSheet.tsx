/**
 * Signs a provider in on one of the account's cloud computers, for ADE Web
 * with no computer of the person's own to do it on: the provider's own sign-in
 * runs there (`POST /cloud/instances/:id/sign-ins`), the person approves it in
 * this browser, and that computer saves the login to the account.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import { CLOUD_SIGN_IN_CODE_REFUSED } from "../../../../../../../account-directory/src/cloud/contract";
import type { CloudMachine, CloudMachinesResult } from "../../../../../shared/adeCloud";
import { cloudComputerPriceOf } from "../../../../../shared/cloudAdPriceWords";
import type { CloudRemoteSignInStatus } from "../../../../../shared/accountCloudLaunches";
import { CloudApiError } from "../../../../../shared/cloudApiClient";
import { BRAND } from "../../../../../shared/brand";
import { extractError } from "../../../../lib/format";
import { refreshCloudMachines, watchedCloudMachines, watchedCloudMachinesError } from "../../../remoteTargets/useCloudMachines";
import { isCloudRunnerMachine } from "../../../../state/adeCloudLaneIndex";
import { Dialog } from "../../../ui/dialog";
import { linkHost, type SignInStage } from "../signInSheetParts";
import { SignInSheetFrame, useSuccessHold, type SignInSheetView } from "../signInSheetFrame";
import { useSignInPoll } from "../signInTransport";

/** Each read runs a short command on the computer, so it is asked less often than a connected one. */
const CLOUD_STATUS_POLL_MS = 3_000;
/** How long a sent code reads as being checked; after it the box comes back for another try. */
const CODE_CHECK_MS = 20_000;
/** Consecutive 5xx status reads (~30 s) before a dead/gone sign-in fails instead of polling forever. */
const MAX_CONSECUTIVE_SERVER_POLL_ERRORS = 10;

type CloudAccountPricing = Pick<NonNullable<CloudMachinesResult["account"]>, "pricing"> | null | undefined;

/** Whether running this computer awake can use credits (an unknown size or a priced Small counts as one that does). */
export function machineUsesCredits(machine: CloudMachine, account?: CloudAccountPricing): boolean {
  const listed = cloudComputerPriceOf(account, machine.instanceId);
  if (listed) return listed.rateMilli > 0 || listed.otherRateMilli > 0;
  return machine.hoursRate !== 0;
}

/** Whether waking this computer uses credits (one already awake or starting is not woken here). */
export const wakeUsesCredits = (machine: CloudMachine, account?: CloudAccountPricing): boolean =>
  machine.state !== "running" && machine.state !== "starting" && machineUsesCredits(machine, account);

/** Whether a Cloud remote sign-in job is still in flight and should keep polling. */
function isCloudJobActive(state: CloudRemoteSignInStatus["state"] | undefined): boolean {
  return state === "pending" || state === "running" || state === "verifying";
}

/**
 * The computer a sign-in runs on: one that is awake, then one already waking,
 * else one that wakes without credits, else the first that can wake. Never a
 * Mac (it starts slowly and costs far more) or a computer a chat borrowed.
 */
export function cloudComputerForSignIn(
  machines: readonly CloudMachine[],
  account?: CloudAccountPricing,
): CloudMachine | null {
  const usable = machines.filter((machine) =>
    (machine.state === "running" || machine.state === "starting" || machine.state === "asleep" || machine.state === "stopped")
    && machine.os !== "mac" && !isCloudRunnerMachine(machine) && !machine.signedOut && !machine.pastDue && !machine.unavailable);
  return usable.find((machine) => machine.state === "running")
    ?? usable.find((machine) => machine.state === "starting")
    ?? usable.find((machine) => !wakeUsesCredits(machine, account))
    ?? usable[0]
    ?? null;
}

type Job = Pick<CloudRemoteSignInStatus, "jobId" | "state" | "url" | "userCode" | "needsPastedCode" | "reason">;

export function CloudProviderSignInSheet({ providerId, providerLabel, machine, account, onClose, onSignedIn }: {
  providerId: string;
  providerLabel: string;
  machine: CloudMachine;
  account?: CloudAccountPricing;
  onClose: () => void;
  onSignedIn: (machineName: string) => void;
}) {
  // The computer picked when the sheet opened: its state moves while it wakes, the sign-in stays on it.
  const [{ instanceId, name, asksFirst, usesCredits }] = useState(() => ({
    instanceId: machine.instanceId,
    name: machine.name ?? "your cloud computer",
    asksFirst: wakeUsesCredits(machine, account),
    usesCredits: machineUsesCredits(machine, account),
  }));
  const [confirmed, setConfirmed] = useState(!asksFirst);
  const [job, setJob] = useState<Job | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [reconnecting, setReconnecting] = useState(false);
  const [code, setCode] = useState("");
  const [sending, setSending] = useState(false);
  const [codeError, setCodeError] = useState<string | null>(null);
  const [codeSentAt, setCodeSentAt] = useState<number | null>(null);
  const [checkingRetry, setCheckingRetry] = useState(false);
  /** The newest start: an answer to an older one, or one after the sheet closed, is dropped. */
  const attempt = useRef(0);
  const mountedRef = useRef(true);
  const serverPollErrors = useRef(0);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const start = useCallback(async () => {
    const mine = ++attempt.current;
    serverPollErrors.current = 0;
    setJob(null);
    setFailure(null);
    setCode("");
    setSending(false);
    setCodeError(null);
    setCodeSentAt(null);
    setReconnecting(false);
    try {
      const api = window.ade?.cloudLaunches;
      if (!api) throw new Error(`Sign in to ${BRAND.NAME} to add an account.`);
      const started = await api.startSignIn(instanceId, providerId);
      if (mountedRef.current && mine === attempt.current) setJob({ ...started, state: "pending", reason: null });
    } catch (error) {
      if (mountedRef.current && mine === attempt.current) setFailure(extractError(error));
    }
  }, [instanceId, providerId]);

  // One start per open, and one when the person agrees to wake the computer.
  const startedRef = useRef(false);
  useEffect(() => {
    if (!confirmed || startedRef.current) return;
    startedRef.current = true;
    void start();
  }, [confirmed, start]);

  useEffect(() => {
    if (codeSentAt === null) return undefined;
    const left = CODE_CHECK_MS - (Date.now() - codeSentAt);
    if (left <= 0) {
      setCodeSentAt(null);
      return undefined;
    }
    const timer = window.setTimeout(() => setCodeSentAt(null), left);
    return () => window.clearTimeout(timer);
  }, [codeSentAt]);

  const apply = useCallback((next: Job) => {
    const active = isCloudJobActive(next.state);
    if (!active) {
      setReconnecting(false);
      setCodeSentAt(null);
    }
    setJob((last) => {
      if (!active) return next;
      // Preserve the sign-in link/code while the job moves across pending/running/verifying
      // if a follow-up status omits them, without dropping the new state or reason.
      if (!next.url && !next.userCode && last) {
        return { ...last, ...next, url: last.url, userCode: last.userCode };
      }
      return next;
    });
  }, []);

  const jobId = isCloudJobActive(job?.state) ? job!.jobId : null;
  useSignInPoll({
    active: jobId !== null && !sending,
    intervalMs: CLOUD_STATUS_POLL_MS,
    reconnectIntervalMs: CLOUD_STATUS_POLL_MS,
    onReconnecting: setReconnecting,
    onError: (error) => {
      if (mountedRef.current) setFailure(extractError(error));
    },
    poll: async () => {
      const read = window.ade?.cloudLaunches?.signInStatus;
      if (!jobId || !read) return "stop";
      const mine = attempt.current;
      try {
        const next = await read(instanceId, jobId);
        serverPollErrors.current = 0;
        if (mountedRef.current && mine === attempt.current) apply(next);
        return true;
      } catch (error) {
        if (!mountedRef.current || mine !== attempt.current) return "stop";
        if (error instanceof CloudApiError) {
          // 0: no network or timeout — keep reconnecting while the sign-in runs on the computer.
          if (error.status === 0) return false;
          // 5xx: retry brief hiccups, then fail if the job is gone or the brain stopped answering.
          if (error.status >= 500) {
            serverPollErrors.current += 1;
            if (serverPollErrors.current <= MAX_CONSECUTIVE_SERVER_POLL_ERRORS) return false;
            setFailure(extractError(error));
            return "stop";
          }
        }
        throw error;
      }
    },
  });

  const sendCode = async () => {
    const value = code.trim();
    const send = window.ade?.cloud?.sendLaunchSignInCode;
    if (!value || !jobId || !send || sending) return;
    const mine = attempt.current;
    setSending(true);
    setCodeError(null);
    try {
      // Confirm a credit-using computer is still awake via the non-waking status read
      // before posting the code, since `POST .../code` wakes a sleeping computer.
      if (usesCredits) {
        const read = window.ade?.cloudLaunches?.signInStatus;
        if (!read) throw new Error(`${BRAND.NAME} couldn't check whether ${name} is still awake. Try again.`);
        const live = await read(instanceId, jobId);
        if (!mountedRef.current || mine !== attempt.current) return;
        if (!isCloudJobActive(live.state)) {
          apply(live);
          return;
        }
      }
      const answer = await send({ instanceId, jobId, code: value });
      if (!mountedRef.current || mine !== attempt.current) return;
      if (answer.verdict === "refused" && answer.state !== "failed") {
        setCodeError(answer.reason ?? CLOUD_SIGN_IN_CODE_REFUSED);
        if (isCloudJobActive(answer.state)) {
          apply(answer);
        }
      } else if (answer.state === "failed" || answer.state === "done") {
        setCode("");
        apply(answer);
      } else {
        setCode("");
        setCodeSentAt(Date.now());
        apply(answer);
      }
    } catch (error) {
      if (mountedRef.current && mine === attempt.current) setCodeError(extractError(error));
    } finally {
      if (mountedRef.current && mine === attempt.current) setSending(false);
    }
  };

  const tryAgain = useCallback(async () => {
    if (checkingRetry) return;
    // A computer that uses credits may have gone to sleep since this sheet opened:
    // re-check its state before retrying so Try again never wakes it without a click.
    if (usesCredits && (job !== null || !asksFirst)) {
      setCheckingRetry(true);
      const mine = attempt.current;
      try {
        await refreshCloudMachines();
      } finally {
        if (mountedRef.current) setCheckingRetry(false);
      }
      if (!mountedRef.current || mine !== attempt.current) return;
      const latest = watchedCloudMachinesError() === null ? watchedCloudMachines() : null;
      const fresh = latest?.state === "ok" && !latest.computersUnread
        ? latest.machines.find((candidate) => candidate.instanceId === instanceId) ?? null
        : null;
      const freshAwake = fresh?.state === "running" || fresh?.state === "starting";
      if (!freshAwake) {
        startedRef.current = false;
        setJob(null);
        setFailure(null);
        setCode("");
        setCodeError(null);
        setCodeSentAt(null);
        setReconnecting(false);
        setConfirmed(false);
        return;
      }
    }
    void start();
  }, [asksFirst, checkingRetry, instanceId, job, start, usesCredits]);

  const failed = failure !== null || job?.state === "failed";
  const checkingCode = codeSentAt !== null || job?.state === "verifying";
  const stage: SignInStage = !confirmed ? "form"
    : failed ? "failed"
      : job?.state === "done" ? "done"
        : sending || checkingCode ? "verifying"
          : !job || (!job.url && !job.userCode) ? "starting"
            : "waiting";

  const signedIn = job?.state === "done";
  const onSignedInRef = useRef(onSignedIn);
  onSignedInRef.current = onSignedIn;
  useEffect(() => {
    if (signedIn) onSignedInRef.current(name);
  }, [name, signedIn]);
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const close = useCallback(() => onCloseRef.current(), []);
  useSuccessHold(stage, close);

  const host = linkHost(job?.url ?? null) ?? "the sign-in page";
  const view: SignInSheetView = {
    stage,
    startHint: job ? `Waiting for ${providerLabel}'s sign-in link…` : `Getting ${name} ready…`,
    verifyingHint: checkingCode || sending ? "Checking the code…" : null,
    url: job?.url ?? null,
    deviceCode: job?.userCode ?? null,
    codeHint: job?.userCode
      ? `On ${host}, enter this code, then approve.`
      : job?.needsPastedCode
        ? "The page shows a code once you approve. Paste it below."
        : "Sign in there, then approve.",
    paste: job?.needsPastedCode && job.state !== "verifying"
      ? {
          label: "Paste the code from the sign-in page",
          value: code,
          onChange: (next) => { setCode(next); setCodeError(null); },
          onSubmit: () => void sendCode(),
          submitting: sending,
        }
      : null,
    expectedAccount: null,
    account: null,
    error: codeError,
    reconnecting,
    failure: failed
      ? { title: job ? "Sign-in did not complete." : "The sign-in could not start.", detail: failure ?? job?.reason ?? null }
      : null,
    form: (
      <p className="m-0 text-[13px] leading-5">
        {`You sign in on your cloud computer ${name}. It's asleep, and it uses credits while it's awake. It goes back to sleep by itself.`}
      </p>
    ),
  };

  return (
    <SignInSheetFrame
      providerId={providerId}
      providerLabel={providerLabel}
      title={`Sign in to ${providerLabel}`}
      deferApiKey
      machine={{ pin: null, isThisMachine: false, machineName: name }}
      view={view}
      onClose={onClose}
      onTryAgain={() => void tryAgain()}
      continueAction={{ label: "Wake it and sign in", onClick: () => setConfirmed(true) }}
    />
  );
}

/** Nothing usable to sign in on right now: the first chat makes the computer and asks there. */
export function SignInAtFirstChatDialog({ providerLabel, hasOtherComputers = false, onStart, onClose }: {
  providerLabel: string;
  hasOtherComputers?: boolean;
  onStart: () => void;
  onClose: () => void;
}) {
  return (
    <Dialog
      open
      onOpenChange={(open) => { if (!open) onClose(); }}
      title={`Sign in to ${providerLabel}`}
      description={hasOtherComputers
        ? `None of your cloud computers can run this sign-in right now. Start a chat to make one and sign in to ${providerLabel} there.`
        : `You don't have a cloud computer to sign in on yet. ${BRAND.NAME} makes one when you start a chat, and asks you to sign in to ${providerLabel} there.`}
      size="sm"
      actions={[
        { label: `Start a chat with ${providerLabel}`, onClick: onStart },
        { label: "Cancel", onClick: onClose },
      ]}
    />
  );
}
