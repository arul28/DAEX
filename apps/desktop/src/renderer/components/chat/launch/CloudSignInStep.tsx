import { useState } from "react";
import { Clock } from "@phosphor-icons/react";
import { useStreamerMode } from "../../../lib/streamerMode";
import { cloudSignInStepWords, type CloudSignInStepFacts, type CloudSignInStepWords } from "../../../../shared/cloudSignInStep";
import { extractError } from "../../../lib/format";
import { useTicker } from "../../../lib/ticker";
import { askAdeFreeModelsConsentAnswer } from "../../shared/ModelPicker/AdeFreeModelsConsentDialog";
import { cn } from "../../ui/cn";
import { Banner } from "../../ui/notice";
import { CloudSignInCodeField, CopyHiddenCloudCode } from "./CloudSignInCodeField";
import { CloudSignInModelSwitcher } from "./CloudSignInModelSwitcher";

const CLOUD_LINUX_SIGN_IN_WAIT_MS = 30 * 60_000;
const CLOUD_MAC_SIGN_IN_WAIT_MS = 10 * 60_000;
/** Surface a friendly switch-model nudge after 4 minutes waiting (3 minutes on 10m Cloud Mac waits) with no code pasted. */
export const CLOUD_SIGN_IN_NUDGE_AFTER_MS = 4 * 60_000;
export const CLOUD_MAC_SIGN_IN_NUDGE_AFTER_MS = 3 * 60_000;

export type CloudSignInStepProps = {
  signIn: CloudSignInStepFacts;
  /** The DAEX Cloud computer that waits. */
  instanceId: string | null;
  /** The server launch, for switching models mid-wait; null for a queued message. */
  launchId: string | null;
  /** Currently selected model on the launch (so the switcher knows what's already active). */
  currentModelId?: string | null;
  /** Cloud computer OS ("linux" | "mac"), used to infer wait start from `expiresAt`. */
  cloudOs?: string | null;
  /** Optional override for nudge threshold (ms); defaults to 4 min (3 min on Mac). */
  nudgeAfterMs?: number;
  testId?: string;
  className?: string;
  metaClassName?: string;
  /** Something changed on the server (a code went, the chat moved): the caller reads the launch again. */
  onChanged?: () => void;
};

/**
 * A cloud start's provider sign-in step: what to do, what changed, the time
 * left, what the wait costs (the server's sentence), the pasted-code box, the
 * 3-5 minute stuck-sign-in nudge, and the ways out (1-click free model +
 * full model/provider switcher). The same on the desktop launch card, the web
 * setup card and the queued message card (`launchId` null: no switcher there).
 *
 * Every call here is an account call: the code goes by the computer's
 * instance id, model switching by the launch id. No pin.
 */
export function CloudSignInStep(props: CloudSignInStepProps) {
  const stepKey = `${props.launchId ?? ""}:${props.signIn.provider ?? ""}:${props.signIn.jobId ?? ""}:${props.currentModelId ?? ""}`;
  return <CloudSignInStepBody key={stepKey} {...props} />;
}

function CloudSignInStepBody({
  signIn,
  instanceId,
  launchId,
  currentModelId = null,
  cloudOs = null,
  nudgeAfterMs,
  testId,
  className,
  metaClassName,
  onChanged,
}: CloudSignInStepProps) {
  // Keep ticking on the shared minute channel while waiting on a launch so the
  // countdown AND the 3-5 minute nudge both update with zero extra timers.
  const now = useTicker(60_000, signIn.expiresAt != null || launchId != null);
  const streamerMode = useStreamerMode();
  const words = cloudSignInStepWords(signIn, now, streamerMode);
  const detail = words.detail ?? "";
  const meta = [words.timeLeft, words.charge].filter(Boolean).join(" ");

  const [mountedAt] = useState(() => Date.now());
  const [codeActive, setCodeActive] = useState(false);
  const [moved, setMoved] = useState(false);
  const [nudgeDismissed, setNudgeDismissed] = useState(false);

  const totalWaitMs = cloudOs === "mac" ? CLOUD_MAC_SIGN_IN_WAIT_MS : CLOUD_LINUX_SIGN_IN_WAIT_MS;
  const thresholdMs = nudgeAfterMs ?? (cloudOs === "mac" ? CLOUD_MAC_SIGN_IN_NUDGE_AFTER_MS : CLOUD_SIGN_IN_NUDGE_AFTER_MS);
  const waitStartedAt = signIn.expiresAt != null
    ? Math.min(mountedAt, signIn.expiresAt - totalWaitMs)
    : mountedAt;
  const elapsedMs = Math.max(0, now - waitStartedAt);
  const showWaitNudge = Boolean(launchId) && !codeActive && !moved && !nudgeDismissed && elapsedMs >= thresholdMs;

  return (
    <div className={className} data-testid={testId}>
      <Banner
        layout="inline"
        model={{
          id: testId ?? "cloud-sign-in-step",
          tone: "info",
          title: words.title,
          ...(detail ? { detail } : {}),
          extra: streamerMode && signIn.userCode ? <CopyHiddenCloudCode code={signIn.userCode} /> : undefined,
          ...(signIn.url ? { actions: [{ label: "Open sign-in", href: signIn.url }] } : {}),
        }}
      />
      {meta ? <p className={cn("mt-1.5 text-muted-fg", metaClassName)}>{meta}</p> : null}
      {signIn.needsPastedCode && signIn.jobId ? (
        <CloudSignInCodeField
          // A new link (a restart after a refused or expired code) starts the box fresh.
          key={`${signIn.jobId}:${signIn.url ?? ""}`}
          jobId={signIn.jobId}
          instanceId={instanceId}
          className={cn("mt-1.5", metaClassName)}
          onCodeActivity={setCodeActive}
          onSent={onChanged}
        />
      ) : null}
      {showWaitNudge ? (
        <div className={cn("mt-2", metaClassName)}>
          <Banner
            layout="inline"
            testId="cloud-sign-in-nudge"
            model={{
              id: `${testId ?? "cloud-sign-in"}-nudge`,
              tone: "info",
              report: false,
              icon: <Clock size={14} weight="bold" aria-hidden />,
              title: "Taking a while to sign in?",
              detail: "Switch to a free model or any other provider below — your prompt and this cloud computer stay ready.",
              dismiss: { onDismiss: () => setNudgeDismissed(true), label: "Dismiss tip" },
            }}
          />
        </div>
      ) : null}
      <CloudSignInWayOuts
        signIn={signIn}
        words={words}
        launchId={launchId}
        currentModelId={currentModelId}
        emphasizeWayOut={showWaitNudge}
        className={metaClassName}
        onChanged={() => {
          setMoved(true);
          onChanged?.();
        }}
      />
    </div>
  );
}

/** The ways out of the step: 1-click free model (when offered), full model/provider switcher (for launches), Share my sign-ins. */
function CloudSignInWayOuts({
  signIn,
  words,
  launchId,
  currentModelId,
  emphasizeWayOut,
  className,
  onChanged,
}: {
  signIn: CloudSignInStepFacts;
  words: CloudSignInStepWords;
  launchId: string | null;
  currentModelId: string | null;
  emphasizeWayOut: boolean;
  className?: string;
  onChanged?: () => void;
}) {
  const [freeMoved, setFreeMoved] = useState(false);
  const [anySwitched, setAnySwitched] = useState(false);
  const hasFreeButton = Boolean(launchId && signIn.freeModel && words.freeModelButton);

  return (
    <>
      {launchId ? (
        <div className={cn("mt-2 flex flex-col gap-1.5", className)}>
          <div className="flex flex-wrap items-center gap-2">
            {hasFreeButton ? (
              <FreeModelWayOut
                launchId={launchId}
                label={words.freeModelButton!}
                emphasize={emphasizeWayOut}
                disabled={anySwitched}
                onMoved={() => {
                  setFreeMoved(true);
                  onChanged?.();
                }}
              />
            ) : null}
            <CloudSignInModelSwitcher
              launchId={launchId}
              currentModelId={currentModelId}
              freeModelId={signIn.freeModel?.modelId ?? null}
              freeModelLabel={signIn.freeModel?.label ?? null}
              emphasize={emphasizeWayOut && !hasFreeButton}
              disabled={freeMoved}
              onSwitched={() => {
                setAnySwitched(true);
                onChanged?.();
              }}
            />
          </div>
          {hasFreeButton && words.freeModelNote && !freeMoved && !anySwitched ? (
            <p className="text-muted-fg">{words.freeModelNote}</p>
          ) : null}
        </div>
      ) : null}
      {words.ownComputer ? <p className={cn("mt-1.5 text-muted-fg", className)}>{words.ownComputer}</p> : null}
    </>
  );
}

/**
 * "Start with {model} instead": the same message on the same computer, on the
 * free model the server named (a DAEX Free Model, else OpenCode Zen's).
 */
function FreeModelWayOut({
  launchId,
  label,
  emphasize,
  disabled,
  onMoved,
}: {
  launchId: string;
  label: string;
  emphasize: boolean;
  disabled: boolean;
  onMoved?: () => void;
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [moved, setMoved] = useState(false);

  const move = async () => {
    if (busy || moved || disabled) return;
    setBusy(true);
    setError(null);
    try {
      const call = window.ade?.cloud?.launchFreeModel;
      if (!call) throw new Error("This app can't do that yet. Update it and try again.");
      let answer = await call({ launchId });
      // The account hasn't answered for DAEX Free Models yet: ask once, then try once more.
      // After a saved no, the server moves the chat to OpenCode Zen's free model instead.
      // A sheet closed with no answer saves nothing and sends nothing.
      if (!answer.ok && answer.code === "free_models_consent") {
        if (!(await askAdeFreeModelsConsentAnswer())) return;
        answer = await call({ launchId });
      }
      if (!answer.ok) {
        setError(answer.message);
        return;
      }
      setMoved(true);
      onMoved?.();
    } catch (cause) {
      setError(extractError(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="inline-flex flex-col items-start gap-1.5">
      <button
        type="button"
        className={cn("kit-btn", emphasize && !moved && "kit-btn-primary")}
        data-size="sm"
        data-testid="cloud-sign-in-free-model"
        disabled={disabled || busy || moved}
        onClick={() => void move()}
      >
        {moved ? "Starting the chat…" : busy ? "Switching…" : label}
      </button>
      {error ? (
        <Banner
          layout="inline"
          model={{
            id: `cloud-sign-in-free-model-error-${launchId}`,
            tone: "error",
            report: false,
            title: error,
          }}
        />
      ) : null}
    </div>
  );
}
