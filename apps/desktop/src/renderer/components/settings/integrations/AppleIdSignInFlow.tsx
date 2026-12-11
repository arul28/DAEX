import { useCallback, useEffect, useRef, useState } from "react";
import {
  ArrowLeft,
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
import type {
  AppStoreConnectStatus,
  AppleIdSignInSnapshot,
  AppleIdTwoFactorMethod,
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
}: {
  variant: "card" | "settings";
  projectKey?: string | null;
  disabled?: boolean;
  /** Increment to cancel any active Apple ID session from the parent (e.g. Esc / Not now). */
  cancelSignal?: number;
  onConnected: (status: AppStoreConnectStatus) => void;
  onSwitchToManual?: (prefill?: ManualP8Prefill) => void;
  onSigningInChange?: (active: boolean) => void;
}) {
  const api = window.ade?.appStoreConnect;
  const canUseAppleId = Boolean(api?.appleIdStart && api?.appleIdStatus && api?.appleIdSubmitCode);
  const isMac = isMacPlatform();

  const [appleId, setAppleId] = useState("");
  const [password, setPassword] = useState("");
  const [showPassword, setShowPassword] = useState(false);
  const [code, setCode] = useState("");
  const [snapshot, setSnapshot] = useState<AppleIdSignInSnapshot | null>(null);
  const [localError, setLocalError] = useState<string | null>(null);
  const [submitting, setSubmitting] = useState(false);

  const completedRef = useRef(false);
  const onConnectedRef = useRef(onConnected);
  onConnectedRef.current = onConnected;

  const sessionId = snapshot?.sessionId ?? null;
  const phase = snapshot?.phase ?? null;
  const active = Boolean(sessionId && phase && phase !== "completed" && phase !== "cancelled" && phase !== "error");

  useEffect(() => {
    onSigningInChange?.(active || submitting);
  }, [active, onSigningInChange, submitting]);

  // Cancel any live session on unmount so temp files and child processes are wiped immediately.
  const sessionIdRef = useRef<string | null>(null);
  sessionIdRef.current = active ? sessionId : null;
  useEffect(() => {
    return () => {
      if (sessionIdRef.current) {
        void window.ade?.appStoreConnect?.appleIdCancel?.(sessionIdRef.current).catch(() => undefined);
      }
    };
  }, []);

  const applySnapshot = useCallback((next: AppleIdSignInSnapshot) => {
    setSnapshot(next);
    if (next.phase === "completed" && next.status && !completedRef.current) {
      completedRef.current = true;
      setPassword("");
      setCode("");
      onConnectedRef.current(next.status);
    }
  }, []);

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
          setLocalError(err instanceof Error ? err.message : "Sign-in stopped unexpectedly.");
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
  }, [api, applySnapshot, sessionId, shouldPoll]);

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
    setLocalError(null);
    setSubmitting(true);
    completedRef.current = false;
    try {
      if (sessionId) {
        await api.appleIdCancel?.(sessionId).catch(() => undefined);
      }
      const next = await api.appleIdStart({
        appleId: trimmedEmail,
        password,
        method: options?.method ?? "auto",
        phoneId: options?.phoneId,
        projectKey: projectKey ?? null,
      });
      setCode("");
      applySnapshot(next);
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : "Could not start Apple sign-in.");
    } finally {
      setSubmitting(false);
    }
  }, [api, appleId, applySnapshot, disabled, password, projectKey, sessionId, submitting]);

  const submitCode = useCallback(async () => {
    if (!api?.appleIdSubmitCode || !sessionId || submitting || disabled) return;
    const digits = code.replace(/\D/g, "");
    if (digits.length !== 6) {
      setLocalError("Enter all 6 digits.");
      return;
    }
    setLocalError(null);
    setSubmitting(true);
    try {
      const next = await api.appleIdSubmitCode({ sessionId, code: digits });
      applySnapshot(next);
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : "Could not verify that code.");
    } finally {
      setSubmitting(false);
    }
  }, [api, applySnapshot, code, disabled, sessionId, submitting]);

  const pickTeam = useCallback(async (publicProviderId: string) => {
    if (!api?.appleIdSelectTeam || !sessionId || submitting || disabled) return;
    setLocalError(null);
    setSubmitting(true);
    try {
      const next = await api.appleIdSelectTeam({ sessionId, publicProviderId });
      applySnapshot(next);
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : "Could not select that team.");
    } finally {
      setSubmitting(false);
    }
  }, [api, applySnapshot, disabled, sessionId, submitting]);

  const confirmCreate = useCallback(async () => {
    if (!api?.appleIdConfirmCreate || !sessionId || submitting || disabled) return;
    setLocalError(null);
    setSubmitting(true);
    try {
      const next = await api.appleIdConfirmCreate({ sessionId });
      applySnapshot(next);
    } catch (err) {
      setLocalError(err instanceof Error ? err.message : "Could not create a new key.");
    } finally {
      setSubmitting(false);
    }
  }, [api, applySnapshot, disabled, sessionId, submitting]);

  const reset = useCallback(() => {
    if (sessionId) {
      void api?.appleIdCancel?.(sessionId).catch(() => undefined);
    }
    setSnapshot(null);
    setCode("");
    setLocalError(null);
  }, [api, sessionId]);

  const lastCancelSignalRef = useRef(cancelSignal);
  useEffect(() => {
    if (cancelSignal !== lastCancelSignalRef.current) {
      lastCancelSignalRef.current = cancelSignal;
      reset();
    }
  }, [cancelSignal, reset]);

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
      <div className="ade-asc-flow" data-variant={variant} data-ph-block="true" data-testid="asc-apple-2fa">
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
              maxLength={7}
              placeholder="000 000"
              value={code}
              autoFocus
              disabled={submitting || disabled}
              data-testid="asc-apple-2fa-input"
              className="ade-asc-input ade-asc-input-code"
              onChange={(event) => {
                setLocalError(null);
                setCode(event.target.value.replace(/[^\d\s]/g, "").slice(0, 7));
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

        {localError ? <p className="ade-asc-error" role="alert"><WarningCircle size={13} weight="fill" /> {localError}</p> : null}

        <div className="ade-asc-aux-row">
          {snapshot?.method !== "sms" ? (
            <button
              type="button"
              className="ade-asc-link"
              disabled={submitting || disabled}
              onClick={() => void startSignIn({ method: "sms" })}
            >
              <DeviceMobile size={12} /> Text code instead
            </button>
          ) : null}
          <button type="button" className="ade-asc-link ade-asc-link-muted" disabled={submitting} onClick={reset}>
            <ArrowLeft size={12} /> Back
          </button>
          {onSwitchToManual ? (
            <button type="button" className="ade-asc-link ade-asc-link-muted" disabled={submitting} onClick={() => { reset(); onSwitchToManual(); }}>
              Use .p8 key
            </button>
          ) : null}
        </div>
      </div>
    );
  }

  // Step 2b: Choose SMS phone number when the account has multiple trusted numbers
  if (phase === "needs_phone" && snapshot?.phones?.length) {
    return (
      <div className="ade-asc-flow" data-variant={variant} data-ph-block="true" data-testid="asc-apple-phones">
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
        <div className="ade-asc-aux-row">
          <button type="button" className="ade-asc-link ade-asc-link-muted" onClick={reset}>
            <ArrowLeft size={12} /> Back
          </button>
        </div>
      </div>
    );
  }

  // Step 2c: Choose Apple Developer team (only shown when > 1 team)
  if (phase === "needs_team" && snapshot?.teams?.length) {
    return (
      <div className="ade-asc-flow" data-variant={variant} data-ph-block="true" data-testid="asc-apple-teams">
        <div className="ade-asc-step-head">
          <UsersThree size={15} weight="duotone" className="ade-asc-step-icon" aria-hidden />
          <div>
            <div className="ade-asc-step-title">Choose your team</div>
            <div className="ade-asc-step-sub">Select which Apple Developer team to connect.</div>
          </div>
        </div>
        <div className="ade-asc-choices">
          {snapshot.teams.map((team) => (
            <button
              key={team.publicProviderId}
              type="button"
              className="ade-asc-choice"
              disabled={submitting || disabled}
              data-testid={`asc-apple-team-${team.publicProviderId}`}
              onClick={() => void pickTeam(team.publicProviderId)}
            >
              <span className="ade-asc-choice-title">{team.name}</span>
              <span className="ade-asc-choice-sub">{team.publicProviderId.slice(0, 8)}…</span>
            </button>
          ))}
        </div>
        <div className="ade-asc-aux-row">
          <button type="button" className="ade-asc-link ade-asc-link-muted" onClick={reset}>Cancel</button>
        </div>
      </div>
    );
  }

  // Step 2d: Existing "DAEX" Admin key detected — never blindly duplicate
  if (phase === "existing_key" && snapshot?.existingKey) {
    const existing = snapshot.existingKey;
    return (
      <div className="ade-asc-flow" data-variant={variant} data-ph-block="true" data-testid="asc-apple-existing-key">
        <div className="ade-asc-step-head">
          <Key size={15} weight="duotone" className="ade-asc-step-icon" aria-hidden />
          <div>
            <div className="ade-asc-step-title">
              This team already has a DAEX key ({existing.keyId})
            </div>
            <div className="ade-asc-step-sub">
              Apple only lets you download a key once. Create a fresh key, or switch to .p8 if you have that file.
            </div>
          </div>
        </div>
        <div className="ade-asc-actions">
          <button
            type="button"
            className="ade-asc-primary"
            disabled={submitting || disabled}
            data-testid="asc-apple-create-fresh"
            onClick={() => void confirmCreate()}
          >
            {submitting ? <SpinnerGap size={13} weight="bold" className="motion-safe:animate-spin" /> : null}
            Create new key
          </button>
          {onSwitchToManual ? (
            <button
              type="button"
              className="ade-asc-secondary"
              disabled={submitting}
              data-testid="asc-apple-reuse-p8"
              onClick={() => {
                const prefill = { keyId: existing.keyId, issuerId: snapshot.issuerId };
                reset();
                onSwitchToManual(prefill);
              }}
            >
              Use existing .p8 file
            </button>
          ) : null}
          <button type="button" className="ade-asc-link ade-asc-link-muted" disabled={submitting} onClick={reset}>
            Cancel
          </button>
        </div>
      </div>
    );
  }

  // In-flight progress state
  if (phase && BUSY_PHASES.has(phase)) {
    return (
      <div className="ade-asc-flow" data-variant={variant} data-testid="asc-apple-busy">
        <div className="ade-asc-progress">
          <SpinnerGap size={15} weight="bold" className="motion-safe:animate-spin ade-asc-progress-spin" />
          <span>{progressCopy(phase)}</span>
          <button type="button" className="ade-asc-link ade-asc-link-muted" style={{ marginLeft: "auto" }} onClick={reset}>
            Cancel
          </button>
        </div>
      </div>
    );
  }

  // Completed flash (parent typically transitions immediately)
  if (phase === "completed") {
    return (
      <div className="ade-asc-flow" data-variant={variant} data-testid="asc-apple-done">
        <div className="ade-asc-progress ade-asc-progress-ok">
          <CheckCircle size={15} weight="fill" />
          <span>Connected{snapshot?.teamName ? ` to ${snapshot.teamName}` : ""}.</span>
        </div>
      </div>
    );
  }

  // Step 1: Apple ID + Password (and inline error recovery if `phase === "error"`)
  const shownError = localError ?? (phase === "error" ? snapshot?.error ?? null : null);
  const suggestP8 = phase === "error" && snapshot?.suggestManualP8 === true;
  const canSubmit = !submitting && !disabled && appleId.trim().includes("@") && password.length > 0;

  return (
    <div className="ade-asc-flow" data-variant={variant} data-ph-block="true" data-testid="asc-apple-credentials">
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
            {submitting ? "Signing in…" : "Sign in"}
          </button>
        </div>
      </div>

      {shownError ? (
        <div className="ade-asc-error-box" role="alert" data-testid="asc-apple-error">
          <span className="ade-asc-error-text">
            <WarningCircle size={14} weight="fill" className="ade-asc-error-icon" />
            <span>{shownError}</span>
          </span>
          {suggestP8 && onSwitchToManual ? (
            <button
              type="button"
              className="ade-asc-secondary ade-asc-secondary-sm"
              onClick={() => {
                const prefill = snapshot?.issuerId ? { issuerId: snapshot.issuerId } : undefined;
                reset();
                onSwitchToManual(prefill);
              }}
            >
              Use .p8 key
            </button>
          ) : null}
        </div>
      ) : null}

      <div className="ade-asc-foot">
        <span className="ade-asc-trust">
          Signs in once on this computer to create your Apple API key. Your password is never saved.
        </span>
        {isMac ? (
          <button
            type="button"
            className="ade-asc-link ade-asc-link-muted"
            disabled={!canSubmit}
            title="Sign in with a connected USB FIDO2 security key"
            onClick={() => void startSignIn({ method: "security-key" })}
          >
            <Usb size={12} /> Security key
          </button>
        ) : null}
      </div>
    </div>
  );
}
