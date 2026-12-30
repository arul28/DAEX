import { useEffect, useRef, useState } from "react";
import { BRAND } from "../../../../shared/brand";
import { cloudLaunchComputerGone, isCloudCliSignInLaunch } from "../../../../shared/cloudLaunchCard";
import { sameMachineKey } from "../../../../shared/machineAddress";
import type { ChatLaunchSnapshot, RemoteOpenProjectBinding } from "../../../../shared/types";
import { modelLabel } from "../../../lib/connectionModelLabel";
import { projectPinOnMachine } from "../../../lib/machineConnect";
import { accountReadStamp, isAccountReadCurrent } from "../../../state/accountScopedStorage";
import { applyChatLaunchSnapshot, getChatLaunchEntry, refreshChatLaunch } from "../../../state/chatLaunchStore";
import { useCloudComputerName } from "../../remoteTargets/useCloudComputerName";
import { ProviderTerminalSignInSheet } from "../../settings/providers/ClaudeTerminalSignInSheet";
import { confirmDialog } from "../../ui/dialog/confirm";
import { ProviderCardFrame } from "../providerCardFrame";
import { LaneSetupCard } from "./LaneSetupCard";

type Props = {
  snapshot: ChatLaunchSnapshot;
  onDismiss: () => void;
  compact?: boolean;
};

/** Sign-in precedes PTY creation. Opening this row must never wake or retry the launch. */
export function CloudCliLaunchCard(props: Props) {
  const { snapshot, compact } = props;
  if (!isCloudCliSignInLaunch(snapshot)) return null;
  if (snapshot.phase !== "failed") {
    return <LaneSetupCard variant="compact" snapshot={snapshot} showTitle={!compact} />;
  }
  const key = JSON.stringify([snapshot.launchId, snapshot.cloud?.instanceId, snapshot.cloud?.machineKey, snapshot.cloud?.retainedCliSignIn]);
  return <ExpiredSignIn key={key} {...props} />;
}

function ExpiredSignIn({ snapshot, onDismiss, compact }: Props) {
  const { launchId, laneId, cloud } = snapshot;
  const instanceId = cloud?.instanceId;
  const machineKey = cloud?.machineKey;
  const retained = cloud?.retainedCliSignIn;
  const provider = retained?.provider ?? cloud?.cliSignInProvider ?? "claude";
  const label = provider === "codex" ? "Codex" : "Claude";
  const name = useCloudComputerName({ instanceId }, BRAND.CLOUD_NAME);
  const [owner] = useState(accountReadStamp);
  const [step, setStep] = useState<"idle" | "connecting" | "login" | "ready" | "starting" | "unconfirmed">("idle");
  const [pin, setPin] = useState<RemoteOpenProjectBinding | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const busy = useRef(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const resume = window.ade.chatLaunch.resumeCloudCliSignIn;
  const accountCall = window.ade.adeCloud?.accountCall;
  const supported = Boolean(retained && machineKey && instanceId && resume && accountCall);
  const current = () => {
    const row = getChatLaunchEntry(launchId)?.snapshot;
    return mounted.current && isAccountReadCurrent(owner) && row?.phase === "failed" && isCloudCliSignInLaunch(row)
      && row.laneId === laneId && row.cloud?.instanceId === instanceId && sameMachineKey(row.cloud?.machineKey, machineKey)
      && row.cloud?.retainedCliSignIn?.provider === provider
      && row.cloud.retainedCliSignIn.providerInstanceId === retained?.providerInstanceId;
  };

  const connect = async () => {
    if (busy.current || !current() || !accountCall || !cloud || !machineKey || !instanceId || !retained) return;
    busy.current = true;
    setProblem(null);
    setStep("connecting");
    try {
      // A retained row can be days old. Check it without spending credits before reaching the computer.
      const answer = await accountCall({ call: "botLaunchStatus", launchId });
      const server = answer.ok && answer.result;
      if (!server || !current() || server.state !== "failed" || server.sessionId || cloudLaunchComputerGone(server)
        || server.launchId !== launchId || server.laneId !== laneId || server.instanceId !== instanceId
        || !sameMachineKey(server.machineKey, machineKey) || server.retainedCliSignIn?.provider !== provider
        || server.retainedCliSignIn.providerInstanceId !== retained.providerInstanceId) {
        refreshChatLaunch(launchId);
        setProblem("Couldn’t confirm this launch is still waiting. Check the lane before continuing.");
        setStep("idle");
        return;
      }
      if (!await confirmDialog({
        title: `Connect to ${name}?`,
        message: "If this Cloud computer is asleep, it will wake and may use credits. You can review the launch after signing in.",
        confirmLabel: "Wake and sign in",
      }) || !current()) {
        setStep("idle");
        return;
      }
      const target = await projectPinOnMachine(machineKey, { originUrl: cloud.projectOrigin });
      if (!target.pin || !current()) throw new Error();
      setPin(target.pin);
      setStep("login");
    } catch {
      setProblem("Couldn’t connect to the original Cloud project. Try again.");
      setStep("idle");
    } finally {
      busy.current = false;
    }
  };

  const start = async () => {
    if (busy.current || step !== "ready" || !pin || !instanceId || !resume || !current()) return;
    busy.current = true;
    setStep("starting");
    try {
      const result = await resume({ launchId, laneId, instanceId }, pin);
      if (!isAccountReadCurrent(owner)) return;
      if (result.launchId !== launchId || result.laneId !== laneId || result.kind !== "cli"
        || result.cloud?.instanceId !== instanceId || result.cloud.binding?.targetId !== pin.targetId
        || (result.sessionId != null && result.sessionId !== launchId)
        || (result.phase !== "running" && result.phase !== "completed")) throw new Error();
      applyChatLaunchSnapshot(pin, result);
    } catch {
      if (!isAccountReadCurrent(owner)) return;
      // A transport failure after dispatch is not proof that the prompt never ran.
      setStep("unconfirmed");
      refreshChatLaunch(launchId);
    } finally {
      busy.current = false;
    }
  };

  return (
    <section className="flex min-w-0 flex-col gap-3">
      {!compact && <h2 className="mx-2 break-words text-base font-medium">{snapshot.laneName}</h2>}
      <ProviderCardFrame brandId={provider} provider={provider} signInCard tools={null} testId="cloud-cli-recovery" heading={
        step === "ready" ? `Signed in to ${label}` : step === "unconfirmed" ? "Check the CLI" : `Sign in to ${label}`
      }>
        <p className="ade-icc-reason">
          {step === "unconfirmed" ? "Couldn’t confirm whether the CLI started. Check Work on this computer before starting another session."
            : step === "ready" || step === "starting" ? `Continue your original request in ${snapshot.laneName} on ${name}.`
              : retained ? `Sign-in timed out before the CLI started. Your request is saved on ${name}.`
                : snapshot.error || "The CLI stopped before sign-in finished."}
        </p>
        {retained && snapshot.modelId && <p className="break-words text-xs text-muted-fg" title={snapshot.modelId}>{modelLabel(snapshot.modelId)}</p>}
        {!supported && <p className="ade-icc-reason">Open the original lane to check sign-in. This launch can’t continue automatically.</p>}
        <div className="flex flex-wrap items-center gap-2">
          {supported && step !== "unconfirmed" && <button type="button" className="ade-icc-primary ade-icc-primary-brand"
            disabled={step !== "idle" && step !== "ready"}
            onClick={() => void (step === "ready" ? start() : connect())}>
            {step === "ready" ? "Continue in CLI" : step === "starting" ? "Starting…" : step === "connecting" ? "Connecting…" : "Wake and sign in"}
          </button>}
          {(step === "idle" || step === "unconfirmed") && <button type="button" className="kit-btn" data-size="sm" onClick={onDismiss}>Hide</button>}
        </div>
        {problem && <p className="ade-icc-reason" role="alert">{problem}</p>}
        {step === "login" && pin && <ProviderTerminalSignInSheet provider={provider} pin={pin} machineName={name}
          instanceId={retained?.providerInstanceId} allowApiKey={false} fallbackToDefaultAccount={false}
          onClose={(verified) => setStep(verified && current() ? "ready" : "idle")} />}
      </ProviderCardFrame>
    </section>
  );
}
