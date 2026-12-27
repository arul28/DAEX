/**
 * Signs a provider in on one of the account's cloud computers, for ADE Web
 * with no computer of the person's own to do it on: the provider's own sign-in
 * runs there (`POST /cloud/instances/:id/sign-ins`), the person approves it in
 * this browser, and that computer saves the login to the account.
 */
import { useCallback, useEffect, useRef, useState } from "react";
import type { CloudMachine } from "../../../../../shared/adeCloud";
import type { CloudRemoteSignInStatus } from "../../../../../shared/accountCloudLaunches";
import { CloudApiError } from "../../../../../shared/cloudApiClient";
import { BRAND } from "../../../../../shared/brand";
import { extractError } from "../../../../lib/format";
import { Dialog } from "../../../ui/dialog";
import { linkHost, type SignInStage } from "../signInSheetParts";
import { SignInSheetFrame, useSuccessHold, type SignInSheetView } from "../signInSheetFrame";
import { useSignInPoll } from "../signInTransport";

/** Each read runs a short command on the computer, so it is asked less often than a connected one. */
const CLOUD_STATUS_POLL_MS = 3_000;
/** How long a sent code reads as being checked; after it the box comes back for another try. */
const CODE_CHECK_MS = 20_000;

/** Whether waking this computer uses credits (a size this app doesn't know counts as one that does). */
const wakeUsesCredits = (machine: CloudMachine): boolean => machine.state !== "running" && machine.hoursRate !== 0;

/**
 * The computer a sign-in runs on: one that is awake, else one that wakes
 * without credits, else the first that can wake. Never a Mac (it starts slowly
 * and costs far more) or a computer a chat borrowed.
 */
export function cloudComputerForSignIn(machines: readonly CloudMachine[]): CloudMachine | null {
  const usable = machines.filter((machine) => (machine.state === "running" || machine.state === "asleep" || machine.state === "stopped")
    && machine.os !== "mac" && !machine.runnerChatId && !machine.signedOut && !machine.pastDue && !machine.unavailable);
  return usable.find((machine) => machine.state === "running")
    ?? usable.find((machine) => !wakeUsesCredits(machine))
    ?? usable[0]
    ?? null;
}

type Job = Pick<CloudRemoteSignInStatus, "jobId" | "state" | "url" | "userCode" | "needsPastedCode" | "reason">;

export function CloudProviderSignInSheet({ providerId, providerLabel, machine, onClose, onSignedIn }: {
  providerId: string;
  providerLabel: string;
  machine: CloudMachine;
  onClose: () => void;
  onSignedIn: (machineName: string) => void;
}) {
  // The computer picked when the sheet opened: its state moves while it wakes, the sign-in stays on it.
  const [{ instanceId, name, asksFirst }] = useState(() => ({
    instanceId: machine.instanceId,
    name: machine.name ?? "your cloud computer",
    asksFirst: wakeUsesCredits(machine),
  }));
  const [confirmed, setConfirmed] = useState(!asksFirst);
  const [job, setJob] = useState<Job | null>(null);
  const [failure, setFailure] = useState<string | null>(null);
  const [reconnecting, setReconnecting] = useState(false);
  const [code, setCode] = useState("");
  const [sending, setSending] = useState(false);
  const [codeError, setCodeError] = useState<string | null>(null);
  const [codeSentAt, setCodeSentAt] = useState<number | null>(null);
  /** The newest start: an answer to an older one, or one after the sheet closed, is dropped. */
  const attempt = useRef(0);
  useEffect(() => () => { attempt.current += 1; }, []);

  const start = useCallback(async () => {
    const mine = ++attempt.current;
    setJob(null);
    setFailure(null);
    setCode("");
    setCodeError(null);
    setCodeSentAt(null);
    setReconnecting(false);
    try {
      const api = window.ade?.cloudLaunches;
      if (!api) throw new Error(`Sign in to ${BRAND.NAME} to add an account.`);
      const started = await api.startSignIn(instanceId, providerId);
      if (mine === attempt.current) setJob({ ...started, state: "pending", reason: null });
    } catch (error) {
      if (mine === attempt.current) setFailure(extractError(error));
    }
  }, [instanceId, providerId]);

  // One start per open, and one when the person agrees to wake the computer.
  const startedRef = useRef(false);
  useEffect(() => {
    if (!confirmed || startedRef.current) return;
    startedRef.current = true;
    void start();
  }, [confirmed, start]);

  const apply = useCallback((next: Job) => {
    setJob((last) => {
      if (next.state !== "pending") return next;
      // A computer still waking answers with no link yet: keep the one on screen.
      if (!next.url && !next.userCode && last) return { ...last };
      return next;
    });
  }, []);

  const jobId = job?.state === "pending" ? job.jobId : null;
  useSignInPoll({
    active: jobId !== null && !sending,
    intervalMs: CLOUD_STATUS_POLL_MS,
    reconnectIntervalMs: CLOUD_STATUS_POLL_MS,
    onReconnecting: setReconnecting,
    onError: (error) => setFailure(extractError(error)),
    poll: async () => {
      const read = window.ade?.cloudLaunches?.signInStatus;
      if (!jobId || !read) return "stop";
      const mine = attempt.current;
      try {
        const next = await read(instanceId, jobId);
        if (mine === attempt.current) apply(next);
        return true;
      } catch (error) {
        // The computer didn't answer this once (0: no network). The sign-in still runs there.
        if (error instanceof CloudApiError && (error.status === 0 || error.status >= 500)) return false;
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
      const answer = await send({ instanceId, jobId, code: value });
      if (mine !== attempt.current) return;
      setCode("");
      setCodeSentAt(Date.now());
      apply(answer);
    } catch (error) {
      if (mine === attempt.current) setCodeError(extractError(error));
    } finally {
      setSending(false);
    }
  };

  const failed = failure !== null || job?.state === "failed";
  const checkingCode = codeSentAt !== null && Date.now() - codeSentAt < CODE_CHECK_MS;
  const stage: SignInStage = !confirmed ? "form"
    : failed ? "failed"
      : job?.state === "done" ? "done"
        : !job || (!job.url && !job.userCode) ? "starting"
          : sending || checkingCode ? "verifying" : "waiting";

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
    verifyingHint: codeSentAt !== null || sending ? "Checking the code…" : null,
    url: job?.url ?? null,
    deviceCode: job?.userCode ?? null,
    codeHint: job?.userCode
      ? `On ${host}, enter this code, then approve.`
      : job?.needsPastedCode
        ? "The page shows a code once you approve. Paste it below."
        : "Sign in there, then approve.",
    paste: job?.needsPastedCode
      ? { label: "Paste the code from the sign-in page", value: code, onChange: setCode, onSubmit: () => void sendCode(), submitting: sending }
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
      machine={{ pin: null, isThisMachine: false, machineName: name }}
      view={view}
      onClose={onClose}
      onTryAgain={() => void start()}
      continueAction={{ label: "Wake it and sign in", onClick: () => setConfirmed(true) }}
    />
  );
}

/** Nothing to sign in on yet: the first chat makes the computer and asks there. */
export function SignInAtFirstChatDialog({ providerLabel, onStart, onClose }: { providerLabel: string; onStart: () => void; onClose: () => void }) {
  return (
    <Dialog
      open
      onOpenChange={(open) => { if (!open) onClose(); }}
      title={`Sign in to ${providerLabel}`}
      description={`You don't have a cloud computer to sign in on yet. ${BRAND.NAME} makes one when you start a chat, and asks you to sign in to ${providerLabel} there.`}
      size="sm"
      actions={[
        { label: `Start a chat with ${providerLabel}`, onClick: onStart },
        { label: "Cancel", onClick: onClose },
      ]}
    />
  );
}
