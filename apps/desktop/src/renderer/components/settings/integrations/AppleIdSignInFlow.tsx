import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import {
  ArrowLeft,
  Check,
  CheckCircle,
  DeviceMobile,
  Eye,
  EyeSlash,
  Key,
  ShieldCheck,
  SpinnerGap,
  Usb,
  UsersThree,
  WarningCircle,
} from "@phosphor-icons/react";
import {
  appleIdTeamsLeft,
  type AppStoreConnectStatus,
  type AppleIdSignInSnapshot,
  type AppleIdTwoFactorMethod,
} from "../../../../shared/appStoreConnect";
import { isMacPlatform } from "../../../lib/platform";
import "./appleIdSignInFlow.css";

const POLL_INTERVAL_MS = 450;

const BUSY_PHASES = new Set<AppleIdSignInSnapshot["phase"]>([
  "authenticating",
  "verifying_code",
  "waiting_security_key",
  "checking_keys",
  "creating_key",
  "verifying_key",
]);

function progressCopy(phase: AppleIdSignInSnapshot["phase"]): string {
  switch (phase) {
    case "authenticating":
      return "Signing in to Apple…";
    case "waiting_security_key":
      return "Touch your USB security key…";
    case "verifying_code":
      return "Verifying code…";
    case "checking_keys":
      return "Checking team keys…";
    case "creating_key":
      return "Creating your Apple API key…";
    case "verifying_key":
      return "Verifying with Apple…";
    default:
      return "Connecting…";
  }
}

/** Sign in → Verify → Choose team → Done: which step a phase belongs to. */
const SIGN_IN_STEPS = ["Sign in", "Verify", "Choose team", "Done"] as const;

function stepForPhase(phase: AppleIdSignInSnapshot["phase"] | null): number {
  switch (phase) {
    case "needs_2fa":
    case "needs_phone":
    case "waiting_security_key":
    case "verifying_code":
      return 1;
    case "needs_team":
    case "checking_keys":
    case "existing_key":
    case "creating_key":
    case "verifying_key":
      return 2;
    case "completed":
      return 3;
    default:
      return 0;
  }
}

function SignInSteps({ current }: { current: number }) {
  return (
    <ol className="ade-asc-steps" aria-label="Sign-in steps">
      {SIGN_IN_STEPS.map((label, index) => {
        const state = index < current ? "done" : index === current ? "current" : "todo";
        return (
          <li key={label} data-state={state} aria-current={state === "current" ? "step" : undefined}>
            <span className="ade-asc-steps-dot" aria-hidden>
              {state === "done" ? <Check size={10} weight="bold" /> : index + 1}
            </span>
            <span className="ade-asc-steps-label">{label}</span>
          </li>
        );
      })}
    </ol>
  );
}

/** One step of the flow: its frame, with the Settings stepper on top. */
function FlowFrame({ variant, step, testId, phBlock, children }: {
  variant: "card" | "settings";
  step: number;
  testId?: string;
  /** Keeps typed credentials out of session replay. */
  phBlock?: boolean;
  children: ReactNode;
}) {
  return (
    <div className="ade-asc-flow" data-variant={variant} data-ph-block={phBlock ? "true" : undefined} data-testid={testId}>
      {variant === "settings" ? <SignInSteps current={step} /> : null}
      {children}
    </div>
  );
}

export type ManualP8Prefill = {
  keyId?: string | null;
  issuerId?: string | null;
};

/**
 * Shared 1-click Apple ID onboarding flow used by both the in-chat connect
 * card (`variant="card"`) and Settings › App Store Connect (`variant="settings"`).
 *
 * Runs strictly on this local computer's brain (`window.ade.appStoreConnect.appleId*`).
 * Never displays walls of text: step 1 (Apple ID + password) -> step 2 (6-digit code)
 * -> optional team picker -> Connected!
 */
export function AppleIdSignInFlow({
  variant,
  projectKey,
  disabled = false,
  cancelSignal = 0,
  onConnected,
  onSwitchToManual,
  onSigningInChange,
  onCancelStarted,
  resume,
  connectedIssuerIds,
}: {
  variant: "card" | "settings";
  projectKey?: string | null;
  disabled?: boolean;
  /** Increment to cancel any active Apple ID session from the parent (e.g. Esc / Not now). */
  cancelSignal?: number;
  onConnected: (status: AppStoreConnectStatus) => void;
  onSwitchToManual?: (prefill?: ManualP8Prefill) => void;
  onSigningInChange?: (active: boolean) => void;
  /** Notifies the parent of the in-flight cancel promise so switching tabs cannot overlap with `.p8` submission. */
  onCancelStarted?: (promise: Promise<unknown>) => void;
  /**
   * A finished sign-in that is still signed in to Apple (`appleIdWarmSession`):
   * the flow opens on the team step, so another team needs no second sign-in.
   */
  resume?: AppleIdSignInSnapshot | null;
  /** Issuer IDs already connected: those teams show as connected and can't be picked again. */
  connectedIssuerIds?: readonly string[];
}) {
  const api = window.ade?.appStoreConnect;
  const canUseAppleId = Boolean(api?.appleIdStart && api?.appleIdStatus && api?.appleIdSubmitCode);
  const isMac = isMacPlatform();

  const [appleId, setAppleId] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [code, setCode] = useState("");
  const [snapshot, setSnapshot] = useState<AppleIdSignInSnapshot | null>(resume ?? null);
  const [localError, setLocalError] = useState<string | null>(null);
  const [selectedTeam, setSelectedTeam] = useState<string | null>(() => {
    // Adding a team with one left to add: that one is already picked.
    const left = appleIdTeamsLeft(resume?.teams, [...(connectedIssuerIds ?? []), ...(resume?.connectedTeamIds ?? [])]);
    return left.length === 1 ? left[0]!.publicProviderId : null;
  });
  const passwordRef = useRef<HTMLInputElement>(null);
  const [submitting, setSubmitting] = useState(false);

  const completedRef = useRef(false);
  const mountedRef = useRef(true);
  const opGenRef = useRef(0);
  const onConnectedRef = useRef(onConnected);
  onConnectedRef.current = onConnected;
  const onSigningInChangeRef = useRef(onSigningInChange);
  onSigningInChangeRef.current = onSigningInChange;
  const onCancelStartedRef = useRef(onCancelStarted);
  onCancelStartedRef.current = onCancelStarted;

  const sessionId = snapshot?.sessionId ?? null;
  const phase = snapshot?.phase ?? null;
  const active = Boolean(sessionId && phase && phase !== "completed" && phase !== "cancelled" && phase !== "error");

  useEffect(() => {
    onSigningInChangeRef.current?.(active || submitting);
  }, [active, submitting]);

  const cancelSessionId = useCallback((id: string | null | undefined) => {
    if (!id) return;
    const cancelFn = window.ade?.appStoreConnect?.appleIdCancel;
    if (!cancelFn) return;
    const promise = cancelFn(id).catch(() => undefined);
    onCancelStartedRef.current?.(promise);
  }, []);

  // Cancel any live or in-flight starting session on unmount so temp files and child processes are wiped immediately,
  // and always reset parent signing-in state so switching tabs never leaves the card stuck.
  const sessionIdRef = useRef<string | null>(null);
  const startPromiseRef = useRef<Promise<AppleIdSignInSnapshot | null> | null>(null);
  const cancelLiveOrStarting = useCallback((fallbackId?: string | null) => {
    const liveId = sessionIdRef.current ?? fallbackId ?? null;
    sessionIdRef.current = null;
    if (liveId) {
      cancelSessionId(liveId);
    }
    const pendingStart = startPromiseRef.current;
    startPromiseRef.current = null;
    if (pendingStart) {
      const cancelFn = window.ade?.appStoreConnect?.appleIdCancel;
      const promise = pendingStart
        .then((started) => {
          if (started?.sessionId && started.sessionId !== liveId && cancelFn) {
            return cancelFn(started.sessionId).catch(() => undefined);
          }
          return undefined;
        })
        .catch(() => undefined);
      onCancelStartedRef.current?.(promise);
    }
  }, [cancelSessionId]);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      opGenRef.current += 1;
      onSigningInChangeRef.current?.(false);
      cancelLiveOrStarting();
    };
  }, [cancelLiveOrStarting]);

  const clearSecrets = useCallback(() => {
    setPassword("");
    setShowPassword(false);
    setCode("");
  }, []);

  const applySnapshot = useCallback((next: AppleIdSignInSnapshot) => {
    const isTerminal = next.phase === "error" || next.phase === "cancelled" || next.phase === "completed";
    sessionIdRef.current = isTerminal ? null : (next.sessionId ?? null);
    setSnapshot(next);
    if (next.phase === "needs_team" && next.teams?.length === 1) setSelectedTeam(next.teams[0]!.publicProviderId);
    if (next.phase === "error" || next.phase === "cancelled") {
      clearSecrets();
    } else if (next.phase === "completed" && next.status && !completedRef.current) {
      completedRef.current = true;
      clearSecrets();
      onConnectedRef.current(next.status);
    } else if (
      next.phase === "needs_team"
      || next.phase === "existing_key"
      || next.phase === "checking_keys"
      || next.phase === "creating_key"
      || next.phase === "verifying_key"
    ) {
      // Login succeeded; password is never needed again in this flow.
      setPassword("");
      setShowPassword(false);
    }
  }, [clearSecrets]);

  // Poll while the local session is actively waiting on Apple or minting the key.
  const shouldPoll = Boolean(sessionId && phase && BUSY_PHASES.has(phase));
  useEffect(() => {
    if (!shouldPoll || !sessionId || !api?.appleIdStatus) return undefined;
    let cancelled = false;
    const poll = async () => {
      try {
        const next = await api.appleIdStatus!(sessionId);
        if (!cancelled) applySnapshot(next);
      } catch (err) {
        if (!cancelled) {
          void api.appleIdCancel?.(sessionId).catch(() => undefined);
          clearSecrets();
          setLocalError(err instanceof Error && err.message ? err.message : "Sign-in stopped unexpectedly.");
          setSnapshot(null);
        }
      }
    };
    const timer = window.setInterval(() => {
      void poll();
    }, POLL_INTERVAL_MS);
    return () => {
      cancelled = true;
      window.clearInterval(timer);
    };
  }, [api, applySnapshot, clearSecrets, sessionId, shouldPoll]);

  const startSignIn = useCallback(async (options?: { method?: AppleIdTwoFactorMethod; phoneId?: number }) => {
    if (!api?.appleIdStart || submitting || disabled) return;
    const trimmedEmail = appleId.trim();
    if (!trimmedEmail || !trimmedEmail.includes("@")) {
      setLocalError("Enter your Apple ID email.");
      return;
    }
    if (!password) {
      setLocalError("Enter your Apple ID password.");
      return;
    }
    const gen = ++opGenRef.current;
    setLocalError(null);
    setSubmitting(true);
    completedRef.current = false;
    let startPromise: Promise<AppleIdSignInSnapshot> | null = null;
    try {
      const prevSessionId = sessionIdRef.current ?? sessionId;
      sessionIdRef.current = null;
      if (prevSessionId) {
        await api.appleIdCancel?.(prevSessionId).catch(() => undefined);
      }
      if (!mountedRef.current || opGenRef.current !== gen) return;
      startPromise = api.appleIdStart({
        appleId: trimmedEmail,
        password,
        method: options?.method ?? "auto",
        phoneId: options?.phoneId,
        projectKey: projectKey ?? null,
      });
      startPromiseRef.current = startPromise;
      const next = await startPromise;
      const alreadyClaimedByCancel = startPromiseRef.current !== startPromise;
      if (startPromiseRef.current === startPromise) {
        startPromiseRef.current = null;
      }
      if (!mountedRef.current || opGenRef.current !== gen) {
        if (!alreadyClaimedByCancel) {
          cancelSessionId(next.sessionId);
        }
        return;
      }
      // Record the live sessionId synchronously BEFORE React renders so an
      // unmount between this await and the next paint still cancels it cleanly.
      const isTerminal = next.phase === "error" || next.phase === "cancelled" || next.phase === "completed";
      sessionIdRef.current = isTerminal ? null : (next.sessionId ?? null);
      setCode("");
      applySnapshot(next);
    } catch (err) {
      if (startPromise && startPromiseRef.current === startPromise) {
        startPromiseRef.current = null;
      }
      if (!mountedRef.current || opGenRef.current !== gen) return;
      clearSecrets();
      setLocalError(err instanceof Error && err.message ? err.message : "Could not start Apple sign-in.");
    } finally {
      if (mountedRef.current && opGenRef.current === gen) {
        setSubmitting(false);
      }
    }
  }, [api, appleId, applySnapshot, cancelSessionId, clearSecrets, disabled, password, projectKey, sessionId, submitting]);

  const submitCode = useCallback(async () => {
    if (!api?.appleIdSubmitCode || !sessionId || submitting || disabled) return;
    const digits = code.replace(/\D/g, "");
    if (digits.length !== 6) {
      setLocalError("Enter all 6 digits.");
      return;
    }
    const gen = opGenRef.current;
    setLocalError(null);
    // Clear verification digits immediately upon submission so a later challenge starts empty.
    setCode("");
    setSubmitting(true);
    try {
      const next = await api.appleIdSubmitCode({ sessionId, code: digits });
      if (!mountedRef.current || opGenRef.current !== gen) return;
      applySnapshot(next);
    } catch (err) {
      if (!mountedRef.current || opGenRef.current !== gen) return;
      setLocalError(err instanceof Error && err.message ? err.message : "Could not verify that code.");
    } finally {
      if (mountedRef.current && opGenRef.current === gen) {
        setSubmitting(false);
      }
    }
  }, [api, applySnapshot, code, disabled, sessionId, submitting]);

  const pickTeam = useCallback(async (publicProviderId: string) => {
    if (submitting || disabled) return;
    if (!api?.appleIdSelectTeam || !sessionId) {
      setLocalError("Sign in again or use an existing .p8 key.");
      return;
    }
    const gen = opGenRef.current;
    setLocalError(null);
    setSubmitting(true);
    // From here the brain may list keys and mint one: record the session now, so
    // leaving (or Cancel) during the call cancels it, also when the flow
    // resumed a finished sign-in and never held it as live.
    sessionIdRef.current = sessionId;
    try {
      const next = await api.appleIdSelectTeam({ sessionId, publicProviderId });
      if (!mountedRef.current || opGenRef.current !== gen) return;
      applySnapshot(next);
    } catch (err) {
      if (!mountedRef.current || opGenRef.current !== gen) return;
      setLocalError(err instanceof Error && err.message || "We couldn’t connect this team. Try again.");
    } finally {
      if (mountedRef.current && opGenRef.current === gen) {
        setSubmitting(false);
      }
    }
  }, [api, applySnapshot, disabled, sessionId, submitting]);

  const confirmCreate = useCallback(async () => {
    if (submitting || disabled) return;
    if (!api?.appleIdConfirmCreate || !sessionId) {
      setLocalError("Sign in again or use an existing .p8 key.");
      return;
    }
    const gen = opGenRef.current;
    setLocalError(null);
    setSubmitting(true);
    try {
      const next = await api.appleIdConfirmCreate({ sessionId });
      if (!mountedRef.current || opGenRef.current !== gen) return;
      applySnapshot(next);
    } catch (err) {
      if (!mountedRef.current || opGenRef.current !== gen) return;
      setLocalError(err instanceof Error && err.message || "We couldn’t create the key. Check your Apple permissions and try again.");
    } finally {
      if (mountedRef.current && opGenRef.current === gen) {
        setSubmitting(false);
      }
    }
  }, [api, applySnapshot, disabled, sessionId, submitting]);

  const reset = useCallback(() => {
    opGenRef.current += 1;
    cancelLiveOrStarting(sessionId);
    setSubmitting(false);
    setSnapshot(null);
    setSelectedTeam(null);
    clearSecrets();
    setLocalError(null);
  }, [cancelLiveOrStarting, clearSecrets, sessionId]);

  const lastCancelSignalRef = useRef(cancelSignal);
  useEffect(() => {
    if (cancelSignal !== lastCancelSignalRef.current) {
      lastCancelSignalRef.current = cancelSignal;
      reset();
    }
  }, [cancelSignal, reset]);

  const shownError = localError || snapshot?.error || (phase === "error" ? "Sign-in failed. Try again." : null);
  const expired = /expir|session (?:not found|ended)|sign in again/i.test(shownError ?? "");
  // The service knows when a .p8 key would not help (a wrong password, a
  // locked account): then no key option is offered.
  const suggestP8 = snapshot?.suggestManualP8 === false ? false : phase === "error" || !!snapshot?.suggestManualP8;
  const team = snapshot?.teams?.find((option) => option.publicProviderId === selectedTeam);
  const teamName = snapshot?.teamName || team?.name;
  useEffect(() => {
    if (shownError && !submitting) passwordRef.current?.focus();
  }, [shownError, submitting]);
  const alert = shownError ? (
    <div className="ade-asc-error-box" role="alert" data-testid="asc-apple-error">
      <span className="ade-asc-error-text">
        <WarningCircle size={14} weight="fill" className="ade-asc-error-icon" />
        <span>{shownError}</span>
      </span>
      {expired && active ? (
        <button type="button" className="ade-asc-secondary" onClick={reset}>Sign in again</button>
      ) : null}
      {suggestP8 && onSwitchToManual ? (
        <button
          type="button"
          className="ade-asc-secondary ade-asc-secondary-sm"
          onClick={() => {
            const prefill = snapshot?.createdKey
              ? { keyId: snapshot.createdKey.keyId, issuerId: snapshot.createdKey.issuerId }
              : snapshot?.issuerId
                ? { issuerId: snapshot.issuerId }
                : undefined;
            reset();
            onSwitchToManual(prefill);
          }}
        >
          Use .p8 key
        </button>
      ) : null}
    </div>
  ) : null;
  const revocation = "Revoke it anytime in App Store Connect under Users and Access → Integrations.";
  if (!canUseAppleId) {
    return (
      <div className="ade-asc-flow" data-variant={variant}>
        <p className="ade-asc-trust">
          Open DAEX on your computer to sign in with Apple ID, or connect with an existing .p8 key.
        </p>
      </div>
    );
  }

  // Step 2: 6-digit 2FA code
  if (phase === "needs_2fa") {
    const cleanDigits = code.replace(/\D/g, "");
    return (
      <FlowFrame variant={variant} step={stepForPhase(phase)} testId="asc-apple-2fa" phBlock>
        <div className="ade-asc-step-head">
          <ShieldCheck size={15} weight="duotone" className="ade-asc-step-icon" aria-hidden />
          <div>
            <div className="ade-asc-step-title">Enter verification code</div>
            <div className="ade-asc-step-sub">
              {snapshot?.method === "sms"
                ? `Sent via text message${snapshot.phoneHint ? ` to ${snapshot.phoneHint}` : ""}.`
                : "Sent to your trusted Apple devices."}
            </div>
          </div>
        </div>

        <div className="ade-asc-code-row">
          <div className="ade-asc-field ade-asc-field-code">
            <label className="ade-asc-label" htmlFor={`asc-2fa-${variant}`}>6-digit code</label>
            <input
              id={`asc-2fa-${variant}`}
              type="text"
              inputMode="numeric"
              autoComplete="one-time-code"
              placeholder="000 000"
              value={code.replace(/^(\d{3})(\d+)/, "$1 $2")}
              autoFocus
              disabled={submitting || disabled}
              data-testid="asc-apple-2fa-input"
              className="ade-asc-input ade-asc-input-code"
              onChange={(event) => {
                setLocalError(null);
                setCode(event.target.value.replace(/\D/g, "").slice(0, 6));
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter" && cleanDigits.length === 6) {
                  event.preventDefault();
                  void submitCode();
                }
              }}
            />
          </div>
          <button
            type="button"
            className="ade-asc-primary"
            disabled={submitting || disabled || cleanDigits.length !== 6}
            data-testid="asc-apple-2fa-submit"
            onClick={() => void submitCode()}
          >
            {submitting ? <SpinnerGap size={13} weight="bold" className="motion-safe:animate-spin" /> : null}
            Verify
          </button>
        </div>

        {alert}
        <div className="ade-asc-aux-row">
          <button type="button" className="ade-asc-link" disabled={submitting || disabled}
            onClick={() => void startSignIn({ method: snapshot?.method === "sms" ? "sms" : "auto" })}>
            Resend code
          </button>
          <button type="button" className="ade-asc-link" disabled={submitting || disabled}
            onClick={() => void startSignIn({ method: snapshot?.method === "sms" ? "auto" : "sms" })}>
            {snapshot?.method === "sms" ? "Use a trusted device instead" : "Text code instead"}
          </button>
          <button type="button" className="ade-asc-link ade-asc-link-muted" disabled={submitting} onClick={reset}>
            <ArrowLeft size={12} /> Back
          </button>
        </div>
      </FlowFrame>
    );
  }

  // Step 2b: Choose SMS phone number when the account has multiple trusted numbers
  if (phase === "needs_phone" && snapshot?.phones?.length) {
    return (
      <FlowFrame variant={variant} step={stepForPhase(phase)} testId="asc-apple-phones" phBlock>
        <div className="ade-asc-step-head">
          <DeviceMobile size={15} weight="duotone" className="ade-asc-step-icon" aria-hidden />
          <div>
            <div className="ade-asc-step-title">Choose a trusted phone</div>
            <div className="ade-asc-step-sub">Apple will text your 6-digit verification code.</div>
          </div>
        </div>
        <div className="ade-asc-choices">
          {snapshot.phones.map((phone) => (
            <button
              key={phone.id}
              type="button"
              className="ade-asc-choice"
              disabled={submitting || disabled}
              onClick={() => void startSignIn({ method: "sms", phoneId: phone.id })}
            >
              <span className="ade-asc-choice-title">{phone.number}</span>
              <span className="ade-asc-choice-action">Send code</span>
            </button>
          ))}
        </div>
        {alert}
        <div className="ade-asc-aux-row">
          <button type="button" className="ade-asc-link" disabled={submitting || disabled} onClick={() => void startSignIn()}>
            Use a trusted device instead
          </button>
          <button type="button" className="ade-asc-link ade-asc-link-muted" onClick={reset}>
            <ArrowLeft size={12} /> Back
          </button>
        </div>
      </FlowFrame>
    );
  }

  // Step 2c: Confirm or choose Apple Developer team before creating any key
  if (phase === "needs_team" && snapshot?.teams?.length) {
    const left = new Set(appleIdTeamsLeft(snapshot.teams, [...(connectedIssuerIds ?? []), ...(snapshot.connectedTeamIds ?? [])]).map((team) => team.publicProviderId));
    const isConnected = (id: string) => !left.has(id);
    const singleTeam = snapshot.teams.length === 1 && !isConnected(snapshot.teams[0]!.publicProviderId);
    return (
      <FlowFrame variant={variant} step={stepForPhase(phase)} testId="asc-apple-teams" phBlock>
        <div className="ade-asc-step-head">
          <UsersThree size={15} weight="duotone" className="ade-asc-step-icon" aria-hidden />
          <div>
            <div className="ade-asc-step-title">{singleTeam ? "Confirm your team" : "Choose your team"}</div>
            <div className="ade-asc-step-sub">
              DAEX checks for an existing key first.
            </div>
          </div>
        </div>
        {!singleTeam && (
          <div className="ade-asc-choices">
            {snapshot.teams.map((option) => (
              <button
                key={option.publicProviderId}
                type="button"
                className="ade-asc-choice"
                aria-pressed={selectedTeam === option.publicProviderId}
                disabled={submitting || disabled || isConnected(option.publicProviderId)}
                data-testid={"asc-apple-team-" + option.publicProviderId}
                onClick={() => { setSelectedTeam(option.publicProviderId); setLocalError(null); }}
              >
                <span className="ade-asc-choice-title">{option.name}</span>
                {snapshot.teams?.some((other) => other.name === option.name && other !== option) && (
                  <span className="ade-asc-choice-sub">{option.publicProviderId}</span>
                )}
                {isConnected(option.publicProviderId)
                  ? <span className="ade-asc-choice-sub">Connected</span>
                  : selectedTeam === option.publicProviderId && <CheckCircle size={16} weight="fill" />}
              </button>
            ))}
          </div>
        )}
        {team && (
          <>
            <p className="ade-asc-step-sub">
              DAEX uses an Admin key to upload your builds and send them to testers for <strong>{team.name}</strong>. It stays encrypted in your DAEX vault. {revocation}
            </p>
            <button type="button" className="ade-asc-primary" disabled={submitting || disabled || expired}
              onClick={() => void pickTeam(team.publicProviderId)}>
              {submitting ? "Checking keys…" : "Allow DAEX to create an Admin key"}
            </button>
          </>
        )}
        {alert}
        {resume ? null : (
          <div className="ade-asc-aux-row">
            <button type="button" className="ade-asc-link ade-asc-link-muted" disabled={submitting} onClick={reset}>Cancel sign-in</button>
          </div>
        )}
      </FlowFrame>
    );
  }

  // Step 2d: Existing "DAEX" Admin key detected (or empty listing whose team-key
  // check could not be confirmed) — never blindly create a duplicate key.
  if (phase === "existing_key" && snapshot) {
    const existing = snapshot.existingKey ?? null;
    return (
      <FlowFrame variant={variant} step={stepForPhase(phase)} testId="asc-apple-existing-key" phBlock>
        <div className="ade-asc-step-head">
          <Key size={15} weight="duotone" className="ade-asc-step-icon" aria-hidden />
          <div>
            <div className="ade-asc-step-title">
              {existing
                ? `${teamName || "This team"} already has a DAEX key (${existing.keyId})`
                : "Confirm creating a new Admin API key"}
            </div>
            <div className="ade-asc-step-sub">
              {existing
                ? "Use your saved .p8 file. Apple only lets you download it once."
                : "Apple couldn’t confirm the existing keys. Use a saved .p8 file if you have one."}
              {" "}A new key gives DAEX <strong>Admin</strong> access to <strong>{teamName || "this team"}</strong>. {revocation}
            </div>
          </div>
        </div>
        {alert}
        <div className="ade-asc-actions">
          {onSwitchToManual ? (
            <button
              type="button"
              className="ade-asc-primary"
              disabled={submitting || disabled}
              data-testid="asc-apple-reuse-p8"
              onClick={() => {
                const prefill = existing
                  ? { keyId: existing.keyId, issuerId: snapshot.issuerId }
                  : snapshot.issuerId
                    ? { issuerId: snapshot.issuerId }
                    : undefined;
                reset();
                onSwitchToManual(prefill);
              }}
            >
              Use existing key
            </button>
          ) : null}
          <button type="button" className="ade-asc-secondary" disabled={submitting || disabled || expired}
            data-testid="asc-apple-create-fresh" onClick={() => void confirmCreate()}>
            {submitting ? "Creating…" : existing ? "Create another Admin key" : "Create Admin key"}
          </button>
          <button type="button" className="ade-asc-link ade-asc-link-muted" disabled={submitting} onClick={reset}>
            Cancel sign-in
          </button>
        </div>
      </FlowFrame>
    );
  }

  // In-flight progress state
  if (phase && BUSY_PHASES.has(phase)) {
    return (
      <FlowFrame variant={variant} step={stepForPhase(phase)} testId="asc-apple-busy">
        <div className="ade-asc-progress">
          <SpinnerGap size={15} weight="bold" className="motion-safe:animate-spin ade-asc-progress-spin" />
          <span>{progressCopy(phase)} {teamName}</span>
          <button type="button" className="ade-asc-link ade-asc-link-muted" style={{ marginLeft: "auto" }} onClick={reset}>
            Cancel sign-in
          </button>
        </div>
        {["checking_keys", "creating_key", "verifying_key"].includes(phase) && (
          <p className="ade-asc-step-sub">Leaving cancels sign-in. If Apple already created a key, revoke it in Users and Access → Integrations.</p>
        )}
        {alert}
      </FlowFrame>
    );
  }

  // Completed flash (parent typically transitions immediately)
  if (phase === "completed") {
    return (
      <FlowFrame variant={variant} step={stepForPhase(phase)} testId="asc-apple-done">
        <div className="ade-asc-progress ade-asc-progress-ok">
          <CheckCircle size={15} weight="fill" />
          <span>Connected{snapshot?.teamName ? ` to ${snapshot.teamName}` : ""}.</span>
        </div>
      </FlowFrame>
    );
  }

  // Step 1: Apple ID + Password (and inline error recovery if `phase === "error"`)
  // The card has its own ".p8 key" tab; Settings offers the key as a quiet link.
  const showManualLink = Boolean(onSwitchToManual) && variant === "settings";
  const canSubmit = !submitting && !disabled && appleId.trim().includes("@") && password.length > 0;

  return (
    <FlowFrame variant={variant} step={stepForPhase(phase)} testId="asc-apple-credentials" phBlock>
      <div className="ade-asc-grid">
        <div className="ade-asc-field">
          <label className="ade-asc-label" htmlFor={`asc-email-${variant}`}>Apple ID</label>
          <input
            id={`asc-email-${variant}`}
            type="email"
            autoComplete="username"
            spellCheck={false}
            autoCapitalize="off"
            autoCorrect="off"
            placeholder="you@icloud.com"
            value={appleId}
            autoFocus={variant === "card"}
            disabled={submitting || disabled}
            data-testid="asc-apple-id-input"
            className="ade-asc-input"
            onChange={(event) => {
              setLocalError(null);
              if (phase === "error") setSnapshot(null);
              setAppleId(event.target.value);
            }}
            onKeyDown={(event) => {
              if (event.key === "Enter" && canSubmit) {
                event.preventDefault();
                void startSignIn();
              }
            }}
          />
        </div>

        <div className="ade-asc-field">
          <label className="ade-asc-label" htmlFor={`asc-password-${variant}`}>Password</label>
          <span className="ade-asc-input-wrap">
            <input
              ref={passwordRef}
              id={`asc-password-${variant}`}
              type={showPassword ? "text" : "password"}
              autoComplete="current-password"
              spellCheck={false}
              placeholder="Apple ID password"
              value={password}
              disabled={submitting || disabled}
              data-testid="asc-apple-password-input"
              className="ade-asc-input"
              onChange={(event) => {
                setLocalError(null);
                if (phase === "error") setSnapshot(null);
                setPassword(event.target.value);
              }}
              onKeyDown={(event) => {
                if (event.key === "Enter" && canSubmit) {
                  event.preventDefault();
                  void startSignIn();
                }
              }}
            />
            <button
              type="button"
              className="ade-asc-eye"
              aria-label={showPassword ? "Hide password" : "Show password"}
              title={showPassword ? "Hide password" : "Show password"}
              disabled={submitting || disabled}
              onClick={() => setShowPassword((prev) => !prev)}
            >
              {showPassword ? <EyeSlash size={13} /> : <Eye size={13} />}
            </button>
          </span>
        </div>

        <div className="ade-asc-submit-cell">
          <button
            type="button"
            className="ade-asc-primary"
            disabled={!canSubmit}
            data-testid="asc-apple-submit"
            onClick={() => void startSignIn()}
          >
            {submitting ? <SpinnerGap size={13} weight="bold" className="motion-safe:animate-spin" /> : null}
            {submitting ? "Signing in…" : expired ? "Sign in again" : "Sign in"}
          </button>
        </div>
      </div>

      {alert}

      <div className="ade-asc-foot">
        <span className="ade-asc-trust">
          Your password is never saved. You’ll confirm your team before DAEX creates a key.
        </span>
        {isMac || showManualLink ? (
          <span className="ade-asc-foot-links">
            {isMac ? (
              <button
                type="button"
                className="ade-asc-link ade-asc-link-muted"
                disabled={!canSubmit}
                title={canSubmit ? "Sign in with a connected USB FIDO2 security key" : "Enter your Apple ID and password first"}
                onClick={() => void startSignIn({ method: "security-key" })}
              >
                <Usb size={12} /> Use a security key
              </button>
            ) : null}
            {showManualLink ? (
              <button
                type="button"
                className="ade-asc-link ade-asc-link-muted"
                disabled={submitting}
                data-testid="asc-settings-manual-toggle"
                onClick={() => onSwitchToManual?.()}
              >
                <Key size={12} /> Use a .p8 key instead
              </button>
            ) : null}
          </span>
        ) : null}
      </div>
    </FlowFrame>
  );
}
