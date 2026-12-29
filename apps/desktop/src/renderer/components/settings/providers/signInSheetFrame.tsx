/**
 * The frame of the Settings and first-setup sign-in sheets: what a flow shows
 * (`SignInSheetView`), drawn with the shared parts in the shared sheet dialog
 * (`SignInSheetDialog`). Each flow keeps its own file and its own calls:
 * `AccountSignInSheet`, `CliSignInSheet`, `TerminalSignInSheet`, and the
 * Antigravity and Cursor views in `ProviderSignInSheet`.
 */
import React, { useContext, useEffect, useMemo, useRef } from "react";
import { useSignInApiKey } from "./keys/SignInApiKey";
import type { DialogAction } from "../../ui/dialog";
import { Banner } from "../../ui/notice/Banner";
import type { OpenProjectBinding } from "../../../../shared/types";
import { SignInQueueContext } from "./signInQueue";
import { formatSignInFailureReport } from "./providerDiagnosticsReport";
import { captureProviderSetup } from "../../../onboarding/onboardingAnalytics";
import { isMachineFirstSettingsProvider } from "./providerPageModel";
import { useActiveSignInLock } from "./signInTransport";
import {
  OutputDisclosure,
  SignInAccountNote,
  SignInCodePanel,
  SignInFailure,
  SignInMismatch,
  SignInPasteBox,
  SignInSheetDialog,
  SignInSteps,
  SignInSuccess,
  signInMachineWords,
  signInPlace,
  signInRunning,
  useEnterOpensSignInPage,
  type SignInStage,
} from "./signInSheetParts";

/** How long "Signed in" stays up before the sheet closes itself. */
const SUCCESS_HOLD_MS = 1_400;
/** Status read while a host's sign-in runs (the same 1 s each flow used before). */
export const STATUS_POLL_MS = 1_000;

/** The machine one sheet signs in on. `pin` is null for the tab's own machine. */
export type SignInMachine = {
  pin: OpenProjectBinding | null;
  /** That machine is the computer in front of the person (its browser is this one). */
  isThisMachine: boolean;
  machineName: string;
};

/** What a flow shows; the frame draws it with the shared parts. */
export type SignInSheetView = {
  stage: SignInStage;
  /** A line beside step 1 while it runs ("Getting Kimi ready…"). */
  startHint?: string | null;
  /** The footer while the sign-in is checked ("Checking the code…" after a paste). */
  verifyingHint?: string | null;
  url: string | null;
  deviceCode: string | null;
  /** One line under the page buttons. */
  codeHint?: React.ReactNode;
  paste?: {
    label: string;
    placeholder?: string;
    value: string;
    onChange: (value: string) => void;
    onSubmit: () => void;
    submitting?: boolean;
    submitLabel?: string;
  } | null;
  /** More for step 2 (a license page, a terminal). */
  stepExtra?: React.ReactNode;
  /** Step 2's words when there is no browser. */
  approveLabel?: string;
  output?: string;
  /** The account ADE knew before the sign-in, or null. */
  expectedAccount: string | null;
  /** The account the provider names after it, or null. */
  account: string | null;
  failure?: { title: string; detail?: string | null; stopped?: boolean; extra?: React.ReactNode } | null;
  /** A passing error that does not end the sign-in (a refused code). */
  error?: string | null;
  /** The link to the machine is temporarily reconnecting while the sign-in stays alive. */
  reconnecting?: boolean;
  /** Replaces the default account reminder for flows with their own guidance. */
  accountNote?: React.ReactNode;
  /** The question asked before the sign-in starts. */
  form?: React.ReactNode;
};

type SignInSheetFrameProps = {
  providerId: string;
  providerLabel: string;
  /** The dialog's name, and the header's title. */
  title: string;
  machine: SignInMachine;
  /** A deferred Cloud wake has no machine pin to receive a key; only an account key can be added. */
  deferApiKey?: boolean;
  onApiKeySaved?: (here: boolean) => void;
  view: SignInSheetView;
  /** Close (Cancel, Esc, the ×, Close). A running sign-in is stopped by the owner. */
  onClose: () => void;
  onTryAgain?: () => void;
  /** Secondary action shown beside Try again when a sign-in fails (e.g. paste-code fallback). */
  secondaryFailureAction?: { label: string; onClick: () => void } | null;
  /** Keep the other account (the mismatch end state). */
  onKeep?: () => void;
  /** The form's button. */
  continueAction?: { label: string; onClick: () => void; disabled?: boolean } | null;
  width?: number;
  closeLabel?: string;
};

/**
 * A running sign-in whose pasted code is with the CLI and not answered yet
 * (`checkingCode`, set by the runner): the sheet shows the verifying stage.
 */
export function isCheckingCode(status: { state: string; checkingCode?: boolean } | null | undefined): boolean {
  return status?.state === "running" && status.checkingCode === true;
}

/** The verifying footer for a sign-in: "Checking the code…" after a paste, else null (the stage's own words). */
export function verifyingHintFor(status: { state: string; checkingCode?: boolean } | null | undefined): string | null {
  return isCheckingCode(status) ? "Checking the code…" : null;
}

function footerWords(view: SignInSheetView, machine: SignInMachine): string {
  if (view.reconnecting) return `Reconnecting to ${signInMachineWords(machine.isThisMachine, machine.machineName)}…`;
  if (view.stage === "starting") return view.startHint ?? "Starting the sign-in…";
  if (view.stage === "verifying") return view.verifyingHint ?? "Checking the sign-in…";
  return view.approveLabel ? "Waiting for the terminal" : "Waiting for you to approve in the browser";
}

export function SignInSheetFrame({
  providerId,
  providerLabel,
  title,
  machine,
  view,
  onClose,
  onTryAgain,
  secondaryFailureAction,
  onKeep,
  continueAction,
  deferApiKey = false,
  onApiKeySaved,
  width = 540,
  closeLabel,
}: SignInSheetFrameProps) {
  const rootRef = useRef<HTMLDivElement | null>(null);
  const queue = useContext(SignInQueueContext);
  const key = useSignInApiKey(providerId, providerLabel, machine.pin, (here, automatic) => {
    // A key for manual use only never takes over from this sign-in.
    onApiKeySaved?.(here && automatic);
    onClose();
  }, deferApiKey);
  const running = signInRunning(view.stage);
  useActiveSignInLock(running);
  const mismatch = view.stage === "mismatch" && view.expectedAccount && view.account;
  const pageUrl = view.stage === "waiting" ? view.url : null;
  useEnterOpensSignInPage(rootRef, key.sheet ? null : pageUrl, view.deviceCode);

  const lastReportedStageRef = useRef<string | null>(null);
  useEffect(() => {
    captureProviderSetup({ provider: providerId, outcome: "shown" });
  }, [providerId]);
  useEffect(() => {
    if (view.stage === lastReportedStageRef.current) return;
    if (view.stage === "done") {
      lastReportedStageRef.current = view.stage;
      captureProviderSetup({ provider: providerId, outcome: "completed" });
    } else if (view.stage === "mismatch") {
      lastReportedStageRef.current = view.stage;
      captureProviderSetup({ provider: providerId, outcome: "failed", reason: "wrong_account" });
    } else if (view.stage === "failed" && !view.failure?.stopped) {
      lastReportedStageRef.current = view.stage;
      captureProviderSetup({
        provider: providerId,
        outcome: "failed",
        reason: view.url ? "auth" : "start_failed",
      });
    } else if (view.stage === "starting" || view.stage === "waiting") {
      lastReportedStageRef.current = null;
    }
  }, [providerId, view.failure?.stopped, view.stage, view.url]);

  const report = useMemo(() => {
    const failure = view.failure;
    if (view.stage !== "failed" || !failure || failure.stopped) return null;
    return formatSignInFailureReport({
      provider: providerId,
      providerLabel,
      place: machine.isThisMachine ? "this computer" : "another computer",
      stage: view.url ? "after the sign-in page opened" : "before the sign-in page opened",
      title: failure.title,
      detail: failure.detail ?? null,
      output: view.output ?? null,
      secrets: [view.deviceCode, view.url],
    });
  }, [machine.isThisMachine, providerId, providerLabel, view]);

  const canAddKey = (!deferApiKey || isMachineFirstSettingsProvider(providerId)) && view.stage !== "done"
    && view.stage !== "mismatch" && view.stage !== "verifying";
  if (key.sheet) return key.sheet;
  const skip: DialogAction[] = queue && queue.at < queue.total ? [{ label: "Skip this computer", onClick: () => { queue.skip(); onClose(); }, variant: "secondary" }] : [];
  const actions: DialogAction[] = view.stage === "form" && continueAction
    ? [{ label: continueAction.label, onClick: continueAction.onClick, disabled: continueAction.disabled, variant: "solid" }]
    : running
      ? [{ label: "Cancel", onClick: onClose, variant: "secondary" }, ...skip]
      : view.stage === "failed"
        ? [
            { label: "Close", onClick: onClose, variant: "secondary" },
            ...skip,
            ...(secondaryFailureAction ? [{ label: secondaryFailureAction.label, onClick: secondaryFailureAction.onClick, variant: "secondary" as const }] : []),
            ...(onTryAgain ? [{ label: "Try again", onClick: onTryAgain, variant: "solid" as const }] : []),
          ]
        : [];

  return (
    <SignInSheetDialog
      providerId={providerId}
      title={title}
      place={queue ? `on ${signInMachineWords(machine.isThisMachine, machine.machineName)}, ${queue.at} of ${queue.total}` : signInPlace(machine.isThisMachine, machine.machineName)}
      turn={view.stage === "done"}
      running={running}
      closeLabel={closeLabel ?? `Close ${providerLabel} sign-in`}
      onClose={onClose}
      footerStatus={footerWords(view, machine)}
      actions={canAddKey ? [...key.actions, ...actions] : actions}
      width={width}
      rootRef={rootRef}
    >
      {view.error ? (
        <Banner layout="inline" model={{ id: `${providerId}-sign-in-error`, tone: "error", title: view.error }} />
      ) : null}
      {view.stage === "form" ? view.form : null}
      {view.stage === "form" || running ? (
        view.accountNote ?? <SignInAccountNote providerLabel={providerLabel} expectedAccount={view.expectedAccount} />
      ) : null}
      {running || view.stage === "done" ? (
        <SignInSteps stage={view.stage} approveLabel={view.approveLabel} startHint={view.startHint}>
          <SignInCodePanel
            url={view.url}
            deviceCode={view.deviceCode}
            hint={view.codeHint}
            focusOpen={!view.paste}
          />
          {view.paste ? (
            <SignInPasteBox
              label={view.paste.label}
              placeholder={view.paste.placeholder}
              value={view.paste.value}
              onChange={view.paste.onChange}
              onSubmit={view.paste.onSubmit}
              submitting={view.paste.submitting}
              submitLabel={view.paste.submitLabel}
              autoFocus
            />
          ) : null}
          {view.stepExtra}
        </SignInSteps>
      ) : null}
      {view.stage === "done" ? <SignInSuccess account={view.account} providerLabel={providerLabel} /> : null}
      {mismatch ? (
        <SignInMismatch
          expected={view.expectedAccount!}
          actual={view.account!}
          onKeep={onKeep ?? onClose}
          onTryAgain={onTryAgain ?? onClose}
        />
      ) : null}
      {view.stage === "failed" && view.failure ? (
        <SignInFailure
          title={view.failure.title}
          detail={view.failure.detail}
          report={report}
          tone={view.failure.stopped ? "neutral" : "crit"}
        >
          {view.failure.extra}
        </SignInFailure>
      ) : null}
      {view.stage !== "form" ? <OutputDisclosure output={view.output ?? ""} /> : null}
    </SignInSheetDialog>
  );
}

/** Close once "Signed in" has been seen, unless the account is the wrong one. */
export function useSuccessHold(stage: SignInStage, close: () => void): void {
  useEffect(() => {
    if (stage !== "done") return;
    const timer = window.setTimeout(close, SUCCESS_HOLD_MS);
    return () => window.clearTimeout(timer);
  }, [close, stage]);
}
