import { CloudPlanConnection } from "../CloudPlanConnection";
import { ONLY_CLOUD, ProviderApiKeySheet } from "../../settings/providers/keys/ProviderApiKeySheet";
import { useCloudKeyStatus } from "../useCloudChatRecovery";
import { accountReadStamp, isAccountReadCurrent, onAccountScopeChange } from "../../../state/accountScopedStorage";
import { planAccountIdFor, useProviderPlan } from "../../../lib/providerPlanSwitch";
import { captureError } from "../../../../shared/sentry/capture";
import { readRecord } from "../../../../shared/guards";
import type { AuthTerminalProvider, PendingInputRequest } from "../../../../shared/types";
import { providerBrand } from "../../settings/providers/providerBrand";
import { ProviderCardFrame } from "../providerCardFrame";
import "../providerSignInCard.css";
import { useEffect, type ReactNode, useState, useSyncExternalStore } from "react";
import { ProviderTerminalSignInSheet } from "../../settings/providers/ClaudeTerminalSignInSheet";
import { machineScopePin } from "../../../../shared/machineScope";
import { sameMachineKey } from "../../../../shared/machineAddress";
import { remoteTargetMachineKeyNow, useProjectMachines } from "../../../state/projectMachines";
import { refreshCloudMachines, subscribeCloudMachinesSnapshot, watchedCloudMachines } from "../../remoteTargets/useCloudMachines";
import { useCloudComputerName } from "../../remoteTargets/useCloudComputerName";
import { adeCloudCloudComputersNow, adeCloudInstanceIdForMachine, useAdeCloudLaneComputers } from "../../../state/adeCloudLaneIndex";
import { BRAND } from "../../../../shared/brand";
import { ArrowSquareOut, Check, CheckCircle, Clock, Key, Moon } from "@phosphor-icons/react";
import { connectMachine } from "../../../lib/machineConnect";
import { wakeUsesCredits } from "../../settings/providers/cloud/CloudProviderSignInSheet";
import { confirmDialog } from "../../ui/dialog/confirm";
import { useStreamerMode } from "../../../lib/streamerMode";
import { ADE_FREE_OPENCODE_PROVIDER_ID, isAdeFreeModelId } from "../../../../shared/adeFreeModels";
import { CLOUD_SIGN_IN_FREE_MODEL_NOTE, CLOUD_SIGN_IN_ZEN_MODEL_NOTE, cloudSignInStepWords, isCloudSignInRestart, isCloudSignInVerifying, type CloudSignInStepFacts, type CloudSignInStepWords } from "../../../../shared/cloudSignInStep";
import { isFreeModelId } from "../../../../shared/freeModels";
import { getModelById } from "../../../../shared/modelRegistry";
import { extractError } from "../../../lib/format";
import { openExternalUrl } from "../../../lib/openExternal";
import { useTicker } from "../../../lib/ticker";
import { useCloudAccount } from "../../../state/cloudAccountStore";
import { askAdeFreeModelsConsentAnswer, toastFreeModelsAdsOff } from "../../shared/ModelPicker/AdeFreeModelsConsentDialog";
import { ProviderLogo } from "../../shared/ProviderLogos";
import { cn } from "../../ui/cn";
import { Banner, NoticeCloseButton } from "../../ui/notice";
import { CloudSignInCodeField, CopyHiddenCloudCode, type CloudSignInCodeSent } from "./CloudSignInCodeField";
import { SpinnerRing } from "./stepCardParts";
import { CloudSignInModelSwitcher, type CloudSignInModelChoice } from "./CloudSignInModelSwitcher";

const CLOUD_LINUX_SIGN_IN_WAIT_MS = 15 * 60_000;
const CLOUD_MAC_SIGN_IN_WAIT_MS = 10 * 60_000;
/** Surface a friendly switch-model nudge after 4 minutes waiting (3 minutes on 10m Cloud Mac waits) with no code pasted. */
export const CLOUD_SIGN_IN_NUDGE_AFTER_MS = 4 * 60_000;
export const CLOUD_MAC_SIGN_IN_NUDGE_AFTER_MS = 3 * 60_000;
/**
 * The computer reads a model switch within about 40 s, then starts the chat or
 * shows the new sign-in. After this long with neither, the step comes back: the
 * computer never read it, or the new model needs this same provider's key.
 */
const SWITCH_PICKUP_MS = 90_000;
/** A sent code reads as being checked this long at most, unless the computer says that it still is. */
const CODE_CHECK_MS = 90_000;

export type CloudSignInStepProps = {
  cli?: boolean;
  signIn: CloudSignInStepFacts;
  /** The DAEX Cloud computer that waits. */
  instanceId: string | null;
  machineKey?: string | null;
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

/** What a switch shows. `label` null: a model whose name isn't known here. */
type ModelSwitch = { label: string | null; note: string | null; free: boolean };
/**
 * What the step says after a switch. The ads line goes with every DAEX Free
 * Model, whichever button took the person there, and with nothing else.
 */
function modelSwitchOf({ choice, from, fromModelId }: PendingSwitch, launchModelId: string | null): ModelSwitch {
  // Once the launch names the new model, that one counts: the server can start another free model than the one asked for.
  const started = fromModelId && launchModelId !== fromModelId ? launchModelId : null;
  // After a no to DAEX Free Models it starts one without ads.
  if (!started && choice.declined) return { label: null, note: CLOUD_SIGN_IN_ZEN_MODEL_NOTE, free: true };
  const modelId = started ?? choice.modelId;
  const label = modelId === choice.modelId ? choice.label : getModelById(modelId)?.displayName ?? null;
  if (isAdeFreeModelId(modelId)) return { label, note: CLOUD_SIGN_IN_FREE_MODEL_NOTE, free: true };
  if (isFreeModelId(modelId) || modelId === from.freeModel?.modelId) return { label, note: CLOUD_SIGN_IN_ZEN_MODEL_NOTE, free: true };
  return { label, note: from.charge?.sentence?.trim() || null, free: false };
}

/** A switch the computer hasn't read yet, and the model and sign-in it leaves. */
type PendingSwitch = { choice: CloudSignInModelChoice; from: CloudSignInStepFacts; fromModelId: string | null };

/** The last switch of each launch, shared by every card that shows the launch, also one opened later. */
const MAX_SWITCH_ENTRIES = 64;
const SWITCH_HISTORY_TTL_MS = 30 * 60_000;
const switches = new Map<string, { atMs: number; pending: PendingSwitch | null }>();
const switchListeners = new Set<() => void>();

function notifySwitches(): void {
  for (const listener of [...switchListeners]) listener();
}

onAccountScopeChange(() => {
  if (switches.size === 0) return;
  switches.clear();
  notifySwitches();
});

function subscribeSwitches(listener: () => void): () => void {
  switchListeners.add(listener);
  return () => { switchListeners.delete(listener); };
}

function pruneSwitches(now: number): void {
  for (const [id, entry] of switches) {
    if (entry.pending === null && now - entry.atMs >= SWITCH_HISTORY_TTL_MS) {
      switches.delete(id);
    }
  }
  if (switches.size <= MAX_SWITCH_ENTRIES) return;
  for (const [id, entry] of switches) {
    if (switches.size <= MAX_SWITCH_ENTRIES) break;
    if (entry.pending === null) switches.delete(id);
  }
  while (switches.size > MAX_SWITCH_ENTRIES) {
    const oldest = switches.keys().next().value;
    if (oldest === undefined) break;
    switches.delete(oldest);
  }
}

function setSwitch(launchId: string, atMs: number, pending: PendingSwitch | null): void {
  switches.delete(launchId);
  switches.set(launchId, { atMs, pending });
  pruneSwitches(Date.now());
  notifySwitches();
}

/** The computer read the switch, or never did: keep `atMs` so the new sign-in's wait timer starts from the switch. */
function endSwitch(launchId: string, pending: PendingSwitch): void {
  const last = switches.get(launchId);
  if (last?.pending === pending) setSwitch(launchId, last.atMs, null);
}

function beginSwitch(launchId: string, pending: PendingSwitch): void {
  setSwitch(launchId, Date.now(), pending);
  setTimeout(() => endSwitch(launchId, pending), SWITCH_PICKUP_MS);
}

/**
 * Whether the step still shows the sign-in the person switched away from. The
 * job id alone can't tell: Claude's never changes. A restart of the old sign-in
 * (a code that expired) also brings a new link or code, but says why. The end
 * time holds for one try of the launch, so a Retry has another.
 */
function isStillOldSignIn(from: CloudSignInStepFacts, now: CloudSignInStepFacts): boolean {
  if (from.kind !== now.kind || from.provider !== now.provider || from.expiresAt !== now.expiresAt) return false;
  // A job, link or code can arrive late in the old sign-in, so one that was missing says nothing.
  const replaced = (["url", "userCode", "jobId"] as const).some((key) => from[key] && now[key] && from[key] !== now[key]);
  return isCloudSignInRestart(now.reason ?? null) || !replaced;
}

/**
 * A cloud start's provider sign-in step, in the provider's own card (its
 * banner and logo, `ProviderCardFrame`): open the page, then
 * enter or paste its code; what changed, and the time left. Once the code went,
 * the same card says that the computer checks it, until the chat starts or the
 * computer asks again. In the card's foot, the 3-5 minute stuck-sign-in nudge and
 * the ways out (1-click free model + full model/provider switcher). The same on the desktop launch card, the web
 * setup card and the queued message card (`launchId` null: no switcher there).
 *
 * Every call here is an account call: the code goes by the computer's
 * instance id, model switching by the launch id. No pin.
 */
export function CloudSignInStep(props: CloudSignInStepProps) {
  const { launchId, instanceId, signIn, currentModelId = null, onChanged } = props;
  const last = useSyncExternalStore(subscribeSwitches, () => (launchId ? switches.get(launchId) : undefined));
  const pending = last?.pending ?? null;
  const waiting = pending !== null && isStillOldSignIn(pending.from, signIn);

  useEffect(() => {
    if (launchId && pending && !waiting) endSwitch(launchId, pending);
  }, [launchId, pending, waiting]);

  if (pending && waiting) return <SwitchedNotice {...props} switched={modelSwitchOf(pending, currentModelId)} />;

  // One sign-in on one launch. Not the model: the launch shows a switch seconds
  // after the click, long before the computer reads it.
  const stepKey = `${launchId ?? ""}:${instanceId}:${signIn.expiresAt}:${signIn.kind}:${signIn.provider}:${signIn.providerInstanceId ?? ""}:${signIn.jobId ?? ""}`;
  return (
    <CloudSignInStepBody
      key={stepKey}
      {...props}
      switchedAtMs={last?.atMs ?? 0}
      onSwitched={(choice) => {
        if (launchId) beginSwitch(launchId, { choice, from: signIn, fromModelId: currentModelId });
        onChanged?.();
      }}
    />
  );
}

/** While the computer picks up a switch: the old sign-in is gone, and only what happens next shows. */
function SwitchedNotice({ switched, testId, className, metaClassName }: CloudSignInStepProps & { switched: ModelSwitch }) {
  return (
    <div className={cn("flex flex-col gap-2 pb-1", className)} data-testid={testId}>
      <Banner
        layout="inline"
        testId="cloud-sign-in-switched"
        model={{
          id: `${testId ?? "cloud-sign-in"}-switched`,
          tone: "info",
          title: `Switched to ${switched.label ?? (switched.free ? "a free model" : "another model")}`,
          detail: switched.free
            ? "The chat starts in a moment, with the same prompt on this cloud computer."
            : "The chat starts in a moment, with the same prompt on this cloud computer. If this model needs a sign-in, it shows here.",
        }}
      />
      {switched.note ? <p className={cn("text-muted-fg", metaClassName)}>{switched.note}</p> : null}
    </div>
  );
}

/** One thing to do: its number (none when it is the only one), its words and its button. `field` goes under the words. */
function SignInStepLine({ mark, done = false, label, status = false, field, children }: {
  mark: ReactNode | null;
  done?: boolean;
  label: string;
  /** Said aloud as it changes. */
  status?: boolean;
  field?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <li className="ade-csi-step" data-plain={mark == null ? "" : undefined} data-done={done ? "" : undefined}>
      {mark == null ? null : <span className="ade-csi-mark" data-done={done ? "" : undefined} aria-hidden>{done ? <Check size={12} weight="bold" /> : mark}</span>}
      <span className="ade-csi-label" role={status ? "status" : undefined}>{label}</span>
      <span className="inline-flex items-center">{children}</span>
      {field ? <div className="ade-csi-field">{field}</div> : null}
    </li>
  );
}

function CloudSignInStepBody({
  cli = false,
  signIn,
  instanceId,
  machineKey,
  launchId,
  currentModelId = null,
  cloudOs = null,
  nudgeAfterMs,
  testId,
  className,
  metaClassName,
  onChanged,
  switchedAtMs,
  onSwitched,
}: CloudSignInStepProps & {
  /** When the person last switched the model, or 0: a new sign-in keeps the launch's end time, so only this says when it began. */
  switchedAtMs: number;
  onSwitched: (choice: CloudSignInModelChoice) => void;
}) {
  const terminal = signIn.kind === "terminal" || signIn.provider === "claude" || signIn.provider === "codex";
  const terminalProvider: AuthTerminalProvider = signIn.provider === "codex" ? "codex" : "claude";
  const { enabled: planInChat } = useProviderPlan(terminalProvider);
  const [signedIn, setSignedIn] = useState(false);
  const [mountedAt] = useState(() => Date.now());
  const [codeActive, setCodeActive] = useState(false);
  const [openedUrl, setOpenedUrl] = useState<string | null>(null);
  const [nudgeDismissed, setNudgeDismissed] = useState(false);
  const [wakingComputer, setWakingComputer] = useState(false);
  const [wakeError, setWakeError] = useState<string | null>(null);
  const [sent, setSent] = useState<{ outcome: CloudSignInCodeSent; atMs: number; url: string | null; reason: string | null } | null>(null);
  // Keep ticking on the shared channel only while non-terminal sign-in needs the
  // 3-5 minute nudge or the local post-send check window; terminal renders no timer.
  const now = useTicker(sent !== null ? 15_000 : 60_000, !terminal && (Boolean(launchId) || sent !== null));
  const streamerMode = useStreamerMode();
  const words = cloudSignInStepWords(signIn, streamerMode);
  const laneComputers = useAdeCloudLaneComputers();
  const cloudSnapshot = useSyncExternalStore(subscribeCloudMachinesSnapshot, watchedCloudMachines, watchedCloudMachines);
  const cloudMachine = cloudSnapshot?.state === "ok"
    ? cloudSnapshot.machines.find((candidate) => (instanceId && candidate.instanceId === instanceId) || (machineKey && sameMachineKey(machineKey, candidate.machineKey))) ?? null
    : null;
  const laneEntry = laneComputers.computers.find((candidate) => (instanceId && candidate.instanceId === instanceId) || (machineKey && sameMachineKey(machineKey, candidate.machineKey))) ?? null;
  const cloudComputerId = laneComputers.cloudComputers.find((candidate) => (instanceId && candidate.instanceId === instanceId) || (machineKey && sameMachineKey(machineKey, candidate.machineKey))) ?? null;
  const machineState = cloudMachine?.state ?? laneEntry?.state ?? null;
  const computerAsleep = machineState === "asleep" || machineState === "stopped";
  const resolvedMachineKey = machineKey?.trim() || cloudMachine?.machineKey || laneEntry?.machineKey || cloudComputerId?.machineKey || null;
  const knownName = useCloudComputerName({ instanceId: instanceId ?? cloudMachine?.instanceId ?? laneEntry?.instanceId }, "");
  const wakeCloudComputer = async () => {
    if (wakingComputer) return;
    setWakeError(null);
    const computerName = knownName || `your ${BRAND.CLOUD_NAME} computer`;
    const needsCreditConsent = cloudMachine == null
      || cloudSnapshot?.state !== "ok"
      || wakeUsesCredits(cloudMachine, cloudSnapshot.account);
    if (needsCreditConsent) {
      const ok = await confirmDialog({
        title: `Wake ${computerName}?`,
        message: cloudMachine
          ? `${computerName} is asleep and uses credits while it's awake. It goes back to sleep by itself.`
          : `${computerName} is asleep and may use credits while it's awake. It goes back to sleep by itself.`,
        confirmLabel: "Wake computer",
      });
      if (!ok) return;
    }
    setWakingComputer(true);
    try {
      if (resolvedMachineKey) {
        await connectMachine(resolvedMachineKey);
      } else if (instanceId && window.ade?.cloud?.machineAction) {
        const result = await window.ade.cloud.machineAction({ instanceId, action: "wake" });
        if (result && !result.ok) throw new Error(result.message || `Couldn't wake ${computerName}.`);
      } else {
        throw new Error(`Couldn't reach ${computerName} right now.`);
      }
      void refreshCloudMachines();
      onChanged?.();
    } catch (cause) {
      setWakeError(extractError(cause));
    } finally {
      setWakingComputer(false);
    }
  };
  const computerChecks = isCloudSignInVerifying(signIn);
  // From the send until the launch's next read shows what the computer makes of it. A new link or a refusal ends it.
  const justSent = sent !== null && sent.url === signIn.url && sent.reason === signIn.reason && now - sent.atMs < CODE_CHECK_MS;
  const verifying = !computerAsleep && (computerChecks || justSent);
  useEffect(() => {
    // The computer's own word counts from here, so the box is back at once when it asks for a code again.
    if (computerChecks) setSent(null);
  }, [computerChecks]);

  const pastes = signIn.needsPastedCode === true && Boolean(signIn.jobId) && !computerAsleep;
  const totalWaitMs = cloudOs === "mac" ? CLOUD_MAC_SIGN_IN_WAIT_MS : CLOUD_LINUX_SIGN_IN_WAIT_MS;
  const thresholdMs = nudgeAfterMs ?? (cloudOs === "mac" ? CLOUD_MAC_SIGN_IN_NUDGE_AFTER_MS : CLOUD_SIGN_IN_NUDGE_AFTER_MS);
  const waitStartedAt = Math.max(switchedAtMs, signIn.expiresAt != null
    ? Math.min(mountedAt, signIn.expiresAt - totalWaitMs)
    : mountedAt);
  const elapsedMs = Math.max(0, now - waitStartedAt);
  const showWaitNudge = !terminal && Boolean(launchId) && !codeActive && !verifying && !nudgeDismissed && elapsedMs >= thresholdMs;

  if (signedIn) return <ClaudeSignInReceipt provider={terminalProvider} />;
  if (terminal) {
    return (
      <CloudClaudeSignIn
        offerCloudSignIn
        provider={terminalProvider}
        instanceId={instanceId}
        accountId={signIn.providerInstanceId}
        allowApiKey={Boolean(launchId) && (!signIn.providerInstanceId || signIn.providerInstanceId === terminalProvider)}
        onKeySaved={onChanged}
        machineKey={machineKey}
        testId={testId}
        className={className}
        metaClassName={metaClassName}
        description={words.charge ?? undefined}
        onSignedIn={() => { setSignedIn(true); onChanged?.(); }}
      >
        {planInChat && !cli && launchId && currentModelId && (!signIn.providerInstanceId || signIn.providerInstanceId === terminalProvider) &&
          <CloudLaunchKeyOption provider={terminalProvider} launchId={launchId} modelId={currentModelId} onSwitched={onSwitched} />}
        {launchId && <CloudSignInModelSwitcher cli={cli} launchId={launchId} currentModelId={currentModelId} onSwitched={onSwitched} />}
      </CloudClaudeSignIn>
    );
  }
  const brandId = signIn.provider ?? signIn.label.toLowerCase();
  const brand = providerBrand(brandId);
  const neutral = brand.neutral ? "true" : undefined;
  // A brand whose banner is only a gradient shows its mark there too.
  const bannerMark = brand.logo.kind === "solid" && !brand.bannerArt && !brand.banner.backgroundImage ? brand.logo : null;
  const pageOpened = Boolean(signIn.url && openedUrl === signIn.url);
  const reasonIsInstruction = !signIn.userCode && (signIn.kind === "api_key" || signIn.kind === "desktop");
  const recoveryReason = !verifying && words.reason && !reasonIsInstruction ? words.reason : null;
  const numbered = Boolean(signIn.userCode) || pastes;
  return (
    <div className={cn("ade-csi pb-1", className)}>
      <ProviderCardFrame
        brandId={brandId}
        provider={brandId}
        signInCard
        testId={testId ?? "cloud-sign-in"}
        heading={verifying ? "Verifying sign-in…" : `Sign in to ${signIn.label}`}
        tools={(
          <>
            {bannerMark ? <span className="ade-csi-art" style={{ color: bannerMark.face }} aria-hidden>{bannerMark.mark(116)}</span> : null}
            <span className="ade-psc-place"><span>{`Your ${cli ? "session" : "chat"} starts as soon as you're in`}</span></span>
          </>
        )}
      >
        <p role="status" className={recoveryReason ? cn("m-0 leading-snug text-warning", metaClassName) : "sr-only"}>
          {recoveryReason ?? ""}
        </p>
        {verifying ? (
          <ol className="ade-csi-steps" data-testid="cloud-sign-in-verifying">
            <SignInStepLine mark={1} done label="Code sent" />
            <SignInStepLine
              mark={<SpinnerRing size={14} />}
              status
              label={justSent && sent.outcome === "accepted" ? "Code accepted. Starting the chat…" : `Waiting for ${signIn.label} to confirm it`}
            >
              {signIn.needsPastedCode ? (
                <button type="button" className="ade-psc-ghost" data-edge="end" onClick={() => { setSent(null); setCodeActive(false); }}>Enter another code</button>
              ) : signIn.url ? (
                <button type="button" className="ade-psc-ghost" data-edge="end" onClick={() => openExternalUrl(signIn.url!)}>Open sign-in again</button>
              ) : null}
            </SignInStepLine>
          </ol>
        ) : (
          <>
            {words.reason && reasonIsInstruction ? (
              <p className={cn("ade-icc-reason m-0", metaClassName)}>
                {words.reason}
              </p>
            ) : null}
            <ol className="ade-csi-steps empty:hidden">
              {signIn.url ? (
                <SignInStepLine mark={numbered ? 1 : null} done={numbered && pageOpened} label="Open the sign-in page">
                  {pastes && pageOpened ? (
                    <button type="button" className="ade-psc-ghost" data-edge="end" onClick={() => openExternalUrl(signIn.url!)}>
                      Open again
                      <ArrowSquareOut size={13} aria-hidden />
                    </button>
                  ) : (
                    <button
                      type="button"
                      className="ade-icc-primary ade-icc-primary-brand ade-psc-primary"
                      data-neutral={neutral}
                      onClick={() => { setOpenedUrl(signIn.url ?? null); openExternalUrl(signIn.url!); }}
                    >
                      Open sign-in
                      <ArrowSquareOut size={14} weight="bold" aria-hidden />
                    </button>
                  )}
                </SignInStepLine>
              ) : (signIn.kind === "url_paste" || signIn.kind === "device") && !words.reason && !signIn.userCode ? (
                <SignInStepLine mark={<SpinnerRing size={14} />} status label="Getting the sign-in link…" />
              ) : null}
              {signIn.userCode ? (
                <SignInStepLine mark={signIn.url ? 2 : null} label="Enter this code there">
                  <span className="ade-csi-code">
                    {streamerMode ? null : <span aria-label="Sign-in code">{signIn.userCode}</span>}
                    <CopyHiddenCloudCode code={signIn.userCode} />
                  </span>
                </SignInStepLine>
              ) : null}
              {pastes ? (
                <SignInStepLine
                  mark={signIn.url ? 2 : null}
                  label="Paste the code it shows"
                  field={(
                    <CloudSignInCodeField
                      // A new link (a restart after a refused or expired code) starts the box fresh.
                      key={`${signIn.jobId}:${signIn.url ?? ""}`}
                      jobId={signIn.jobId!}
                      instanceId={instanceId}
                      className={metaClassName}
                      sendClassName="ade-icc-primary ade-csi-send"
                      onCodeActivity={setCodeActive}
                      onSent={(outcome) => {
                        setSent({ outcome, atMs: Date.now(), url: signIn.url, reason: signIn.reason });
                        // The check is on screen now; if it ends with no word, the stuck-sign-in tip may show again.
                        setCodeActive(false);
                        onChanged?.();
                      }}
                    />
                  )}
                />
              ) : null}
            </ol>
          </>
        )}
        {words.charge ? <p className={cn("m-0 text-muted-fg", metaClassName)}>{words.charge}</p> : null}
        {computerAsleep ? (
          <div className={cn("flex flex-col gap-1.5", metaClassName)} data-testid="cloud-sign-in-wake-computer">
            <div className="flex flex-wrap items-center gap-2 text-muted-fg">
              <Moon size={13} weight="fill" aria-hidden />
              <span>{knownName || "This cloud computer"} went to sleep.</span>
              <button
                type="button"
                className="kit-btn kit-btn-primary"
                data-size="sm"
                disabled={wakingComputer}
                onClick={() => void wakeCloudComputer()}
              >
                {wakingComputer ? "Waking computer…" : "Wake computer"}
              </button>
            </div>
            {wakeError ? (
              <Banner
                layout="inline"
                model={{
                  id: `cloud-sign-in-wake-error-${instanceId ?? signIn.provider}`,
                  tone: "error",
                  report: false,
                  title: wakeError,
                }}
              />
            ) : null}
          </div>
        ) : null}
        {words.ownComputer ? <p className={cn("m-0 text-muted-fg", metaClassName)}>{words.ownComputer}</p> : null}
        {launchId ? (
          <CloudSignInWayOuts
            cli={cli}
            signIn={signIn}
            words={words}
            launchId={launchId}
            currentModelId={currentModelId}
            nudge={showWaitNudge}
            onDismissNudge={() => setNudgeDismissed(true)}
            className={metaClassName}
            onSwitched={onSwitched}
          />
        ) : null}
      </ProviderCardFrame>
    </div>
  );
}

/** The ways out of a launch's step: the free model (when offered) and the full model/provider switcher. */
function CloudSignInWayOuts({
  cli,
  signIn,
  words,
  launchId,
  currentModelId,
  nudge,
  onDismissNudge,
  className,
  onSwitched,
}: {
  signIn: CloudSignInStepFacts;
  cli: boolean;
  words: CloudSignInStepWords;
  launchId: string;
  currentModelId: string | null;
  /** The sign-in is taking long: say so, and lead with the way out. */
  nudge: boolean;
  onDismissNudge: () => void;
  className?: string;
  onSwitched: (choice: CloudSignInModelChoice) => void;
}) {
  const freeModel = !cli && words.freeModelButton ? signIn.freeModel ?? null : null;
  const consent = useCloudAccount(freeModel !== null)?.freeModels?.consent;
  // After a no the server starts another free model, one without ads, also before the launch names it.
  const adsDeclined = freeModel !== null && isAdeFreeModelId(freeModel.modelId) && consent === "declined";
  const freeModelNote = adsDeclined ? CLOUD_SIGN_IN_ZEN_MODEL_NOTE : words.freeModelNote;
  const [freeModelError, setFreeModelError] = useState<string | null>(null);

  return (
    <div className={cn("ade-csi-foot", className)}>
      {nudge ? (
        <div data-testid="cloud-sign-in-nudge" className="flex items-start gap-1.5 leading-snug text-muted-fg">
          <Clock size={12} weight="fill" aria-hidden className="mt-0.5 shrink-0" />
          <span role="status" className="min-w-0">Sign-in taking a while? Switch to another model. Your prompt and this cloud computer stay the same.</span>
          <NoticeCloseButton onClick={onDismissNudge} label="Dismiss tip" size={18} />
        </div>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        <span className="mr-auto whitespace-nowrap text-fg/55">
          {freeModel && freeModelNote ? freeModelNote : "Or switch model"}
        </span>
        {freeModel ? (
          <FreeModelWayOut
            launchId={launchId}
            modelId={adsDeclined ? null : freeModel.modelId}
            iconFamily={!adsDeclined && isAdeFreeModelId(freeModel.modelId) ? ADE_FREE_OPENCODE_PROVIDER_ID : "opencode"}
            label="Start with a free model instead"
            emphasize={nudge}
            onError={setFreeModelError}
            onMoved={() => onSwitched({ modelId: freeModel.modelId, label: freeModel.label, declined: adsDeclined })}
          />
        ) : null}
        <CloudSignInModelSwitcher
          cli={cli}
          launchId={launchId}
          currentModelId={currentModelId}
          freeModelId={freeModel?.modelId ?? null}
          freeModelLabel={freeModel?.label ?? null}
          emphasize={nudge && !freeModel}
          onSwitched={onSwitched}
        />
      </div>
      {freeModelError ? (
        // Its own row: under the button it would push the switcher aside.
        <Banner
          layout="inline"
          model={{
            id: `cloud-sign-in-free-model-error-${launchId}`,
            tone: "error",
            report: false,
            title: freeModelError,
            dismiss: { onDismiss: () => setFreeModelError(null) },
          }}
        />
      ) : null}
    </div>
  );
}

/**
 * "Start with {model} instead": the same message on the same computer, on the
 * free model the server named (a DAEX Free Model, else OpenCode Zen's).
 */
function FreeModelWayOut({
  launchId,
  modelId,
  iconFamily,
  label,
  emphasize,
  onError,
  onMoved,
}: {
  launchId: string;
  /** The free model `label` names, so no other one starts; null when it names none. */
  modelId: string | null;
  iconFamily: string;
  label: string;
  emphasize: boolean;
  onError: (message: string | null) => void;
  onMoved: () => void;
}) {
  const [busy, setBusy] = useState(false);

  const move = async () => {
    if (busy) return;
    setBusy(true);
    onError(null);
    try {
      const call = window.ade?.cloud?.launchFreeModel;
      if (!call) throw new Error("This app can't do that yet. Update it and try again.");
      const args = modelId ? { launchId, modelId } : { launchId };
      let answer = await call(args);
      // The account hasn't answered for DAEX Free Models yet: ask once, then try once more.
      // A no moves nothing by itself: this button then offers the free model without ads (`adsDeclined`),
      // which the server starts on the next press. A sheet closed with no answer saves nothing.
      if (!answer.ok && answer.code === "free_models_consent") {
        const consent = await askAdeFreeModelsConsentAnswer();
        if (consent === "declined") toastFreeModelsAdsOff("Start with a free model without ads, or turn ads on.");
        if (consent !== "granted") return;
        answer = await call(args);
      }
      if (!answer.ok) {
        onError(answer.message);
        return;
      }
      onMoved();
    } catch (cause) {
      onError(extractError(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <button
      type="button"
      className={cn("kit-btn inline-flex items-center gap-1.5 whitespace-nowrap", emphasize && "kit-btn-primary")}
      data-size="sm"
      data-testid="cloud-sign-in-free-model"
      disabled={busy}
      onClick={() => void move()}
    >
      <ProviderLogo family={iconFamily} size={14} className="shrink-0" />
      <span>{busy ? "Switching…" : label}</span>
    </button>
  );
}

/** Saving a key only changes future defaults. This launch needs its own confirmation. */
function CloudLaunchKeyOption({ provider, launchId, modelId, onSwitched }: {
  provider: AuthTerminalProvider;
  launchId: string;
  modelId: string;
  onSwitched: (choice: CloudSignInModelChoice) => void;
}) {
  const keys = useCloudKeyStatus(launchId);
  const status = keys[provider];
  const vendor = provider === "codex" ? "OpenAI" : "Anthropic";
  const usable = status === "saved" || status === "manual";
  const [editing, setEditing] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const switchToKey = async () => {
    if (busy || !usable) return;
    const stamp = accountReadStamp();
    setError(null);
    setBusy(true);
    try {
      if (!await confirmDialog({
        title: `Use your ${vendor} API key?`,
        message: `This sends the waiting prompt now. ${vendor} bills API usage separately from your subscription.`,
        confirmLabel: "Switch and send",
      }) || !isAccountReadCurrent(stamp)) return;
      const reply = await window.ade.cloud?.launchSwitchModel?.({
        launchId, provider, modelId, credentialId: "default", expectedCloudKeyVersion: keys.versions?.[provider],
      });
      if (!isAccountReadCurrent(stamp)) return;
      if (!reply?.ok) {
        setError(reply?.message ?? `Update ${BRAND.NAME} to switch this chat to your ${vendor} key.`);
        keys.refresh();
        return;
      }
      onSwitched({ modelId, label: `${vendor} API key`, declined: false });
    } catch (cause) {
      captureError(cause, { level: "warning", handled: true, fingerprint: ["cloud-launch", "key-switch", provider] });
      if (isAccountReadCurrent(stamp)) setError(extractError(cause));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="flex flex-col items-start gap-1.5">
      <button type="button" data-testid={`cloud-sign-in-${provider}-key-toggle`}
        aria-haspopup={status === "unknown" ? undefined : "dialog"}
        disabled={busy || status === "loading"}
        onClick={() => {
          if (usable) void switchToKey();
          else if (status === "unknown") keys.refresh();
          else setEditing(keys.readKey);
        }}
        className="inline-flex items-center gap-1 text-muted-fg underline-offset-2 hover:text-fg hover:underline">
        <Key size={12} aria-hidden />
        {busy ? "Switching…" : status === "loading" ? `Checking ${vendor} key…` : usable ? `Use ${vendor} API key · Billed separately`
          : status === "unknown" ? `Check for ${vendor} key again` : status === "absent" ? `Add ${vendor} API key` : `Manage ${vendor} API key`}
      </button>
      {status === "rejected" && <p role="status">{vendor} rejected the key. Test or replace it in Providers.</p>}
      {error && (
        <Banner
          layout="inline"
          model={{
            id: `cloud-launch-key-error-${provider}`,
            tone: "error",
            title: error,
            report: { surface: "cloud_launch_key_option", code: "cloud_launch_key_switch_failed" },
          }}
        />
      )}
      {editing && editing === keys.readKey && (
        <ProviderApiKeySheet provider={provider === "codex" ? "openai" : "anthropic"} defaultWhere={ONLY_CLOUD} open
          onClose={() => { setEditing(null); keys.refresh(); }} />
      )}
    </div>
  );
}

export function ClaudeSignInReceipt({ provider = "claude" }: { provider?: AuthTerminalProvider }) {
  const label = provider === "codex" ? "Codex" : "Claude";
  return (
    <p className="flex items-center gap-1.5 text-xs text-success" role="status">
      <CheckCircle size={14} weight="fill" aria-hidden />
      Signed in to {label} · Waiting for setup…
    </p>
  );
}

/** Use the same child computer and account routing in Chat and CLI parents. */
export function claudeCloudSignInTarget(request?: PendingInputRequest | null) {
  const login = readRecord(request?.providerMetadata?.claude_cloud_sign_in);
  if (!login || typeof login.instanceId !== "string" || !login.instanceId) return null;
  const provider: AuthTerminalProvider = login.provider === "codex" ? "codex" : "claude";
  return {
    provider,
    instanceId: login.instanceId,
    machineKey: typeof login.machineKey === "string" ? login.machineKey : undefined,
    launchId: typeof login.launchId === "string" ? login.launchId : undefined,
    accountId: typeof login.accountId === "string" ? login.accountId : undefined,
    expectedEmail: typeof login.expectedEmail === "string" ? login.expectedEmail : undefined,
  };
}

export function CloudClaudeSignIn({ launchId, offerCloudSignIn = Boolean(launchId), provider = "claude", instanceId, machineKey: launchKey, accountId, allowApiKey = Boolean(launchId), expectedEmail, description, children, onSignedIn, onKeySaved, testId, className, metaClassName }: {
  provider?: AuthTerminalProvider;
  /** The launch waits for this sign-in, so one saved for every Cloud computer can start it, in Chat or the CLI. */
  offerCloudSignIn?: boolean;
  testId?: string;
  className?: string;
  metaClassName?: string;
  children?: ReactNode;
  description?: string;
  instanceId: string | null;
  machineKey?: string | null;
  accountId?: string;
  expectedEmail?: string;
  launchId?: string;
  /** Offers "Use API key instead": a launch's step, not a computer's Settings page. */
  allowApiKey?: boolean;
  onSignedIn: () => void;
  onKeySaved?: () => void;
}) {
  const label = provider === "codex" ? "Codex" : "Claude";
  const [verifiedLaunch, setVerifiedLaunch] = useState<string | null>(null);
  const { machines } = useProjectMachines(true);
  const index = useAdeCloudLaneComputers();
  const machineKey = launchKey?.trim() || index.cloudComputers.find(c => c.instanceId === instanceId)?.machineKey;
  const target = machines.find(machine => {
    if (machine.isThisMachine || !machine.online) return false;
    // A connected target's runtime id can differ from its account machine key.
    const pairedKey = remoteTargetMachineKeyNow(machine.machineId);
    if (machineKey && pairedKey) return sameMachineKey(machineKey, pairedKey);
    return sameMachineKey(machineKey, machine.machineId) || (instanceId && adeCloudInstanceIdForMachine({
      hostname: machine.hostname, targetId: machine.machineId, machineKey: pairedKey,
    }, index) === instanceId);
  });
  const computerId = instanceId ?? index.cloudComputers.find(c => c.machineKey && sameMachineKey(machineKey, c.machineKey))?.instanceId;
  const computerName = useCloudComputerName({ instanceId: computerId }, BRAND.CLOUD_NAME);
  const computerState = index.computers.find(c => c.instanceId === computerId)?.state
    ?? index.cloudComputers.find(c => c.instanceId === computerId)?.facts?.state;
  const waking = computerState === "asleep" || computerState === "stopped" || computerState === "starting";
  const [open, setOpen] = useState<ReturnType<typeof machineScopePin> | null>(null);
  const [connecting, setConnecting] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const waitingForComputer = connecting;
  const plan = useProviderPlan(provider);
  const showChoice = plan.enabled && offerCloudSignIn && !expectedEmail && planAccountIdFor(provider, accountId) !== null;
  useEffect(() => {
    if (!target && !machineKey && instanceId) void refreshCloudMachines();
  }, [target, machineKey, instanceId]);
  const connect = async () => {
    if (target?.online) {
      setOpen(machineScopePin({ kind: "remote", targetId: target.machineId, name: target.machineName, hostname: target.hostname }));
    } else if (machineKey || instanceId) {
      setConnecting(true);
      setError(null);
      try {
        if (!machineKey) await refreshCloudMachines();
        const key = machineKey || adeCloudCloudComputersNow().find(c => c.instanceId === instanceId)?.machineKey;
        if (!key) throw new Error(`Couldn’t find ${computerName} to connect.`);
        const address = await connectMachine(key);
        if (address.kind !== "remote") throw new Error(`Couldn’t reach ${computerName}.`);
        setOpen(machineScopePin(address));
      } catch (cause) {
        captureError(cause, { level: "warning", handled: true, fingerprint: ["cloud-sign-in", "connect", provider] });
        setError(extractError(cause) || "Couldn’t connect. Try again.");
      }
      finally { setConnecting(false); }
    }
  };
  if (launchId && launchId === verifiedLaunch) {
    return <ClaudeSignInReceipt provider={provider} />;
  }
  return (
    <div className={className}>
      <ProviderCardFrame brandId={provider} heading={`Sign in to ${label}`} provider={provider} signInCard
        testId={testId ?? `${provider}-cloud-sign-in`} tools={<span className="ade-psc-place"><span>on {computerName}</span></span>}>
        {showChoice && <CloudPlanConnection provider={provider} account={accountId} computer={computerName} place={instanceId ?? launchKey} signIn={() => void connect()}
          busy={waitingForComputer || (!machineKey && !target && !instanceId)} onSaved={onKeySaved} />}
        {(!showChoice || description) && <p className={cn("ade-icc-reason", metaClassName)}>{description || `${label} signs in once on each cloud computer.`}</p>}
        <div className="flex flex-wrap items-center gap-2">
          {!showChoice && <button className="ade-icc-primary ade-icc-primary-brand" type="button" disabled={waitingForComputer || (!machineKey && !target && !instanceId)}
            onClick={() => void connect()}>
            Sign in to {label}
          </button>}
          {children}
          {error ? (
            <Banner
              layout="inline"
              model={{
                id: `cloud-sign-in-connect-error-${provider}`,
                tone: "error",
                title: error,
                actions: [{ label: "Try again", onClick: () => void connect() }],
                report: { surface: "cloud_sign_in_connect", code: "cloud_sign_in_connect_failed" },
              }}
            />
          ) : waitingForComputer ? (
              <span role="status" className="inline-flex items-center gap-1.5 text-xs text-muted-fg">
                <SpinnerRing size={13} />
                {waking ? "Waking" : "Connecting to"} {computerName}…
              </span>
            ) : null}
        </div>
        {open && <ProviderTerminalSignInSheet
          provider={provider}
          pin={open}
          instanceId={accountId}
          expectedEmail={expectedEmail}
          machineName={computerName}
          allowApiKey={Boolean(allowApiKey) && (!accountId || accountId === provider)}
          onClose={(ok, savedKey) => {
            setOpen(null);
            if (savedKey) onKeySaved?.();
            if (ok) {
              if (launchId) setVerifiedLaunch(launchId);
              onSignedIn();
            }
          }}
        />}
      </ProviderCardFrame>
    </div>
  );
}
