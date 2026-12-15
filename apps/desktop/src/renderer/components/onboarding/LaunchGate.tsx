import { useCallback, useEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { ArrowRight } from "@phosphor-icons/react";
import { GlassSignInCard } from "./GlassSignInCard";
import { GateBackdrop } from "./GateBackdrop";
import { WebSignInGate } from "./WebSignInGate";
import { accountGateMode, accountSessionState, useAccountStatus } from "../../lib/account";
import { isWebClientMode } from "../../lib/webClientMode";
import type { FirstRunResult } from "./FirstRunFlow";
import { prefetchOnboardingDiscovery, showFirstRunProjects } from "./firstRunActions";
import { FirstRunStep, useFirstRunSteps, type FirstRunPhase, type FirstRunStepId } from "./FirstRunSteps";
import "./launchGateGlass.css";
import { captureOnboarding, onboardingCountBucket, type OnboardingAction } from "../../onboarding/onboardingAnalytics";
import { notifyDesktopWindowReady } from "../../lib/windowReady";

type LaunchGateProps = { children: ReactNode };

export function LaunchGate({ children }: LaunchGateProps) {
  const webClient = isWebClientMode();
  if (webClient) return <WebLaunchGate>{children}</WebLaunchGate>;
  return <DesktopLaunchGate>{children}</DesktopLaunchGate>;
}

/**
 * The hosted client's gate is absolute: every byte it can show comes through
 * ADE Relay, and the relay only routes for a signed-in account. A signed-out
 * browser has nothing to pass through to, so it never offers one — not even in
 * the `recoverable` case the desktop gate handles.
 */
function WebLaunchGate({ children }: LaunchGateProps) {
  const { status } = useAccountStatus();

  if (status.signedIn) return children;

  return <WebSignInGate invite />;
}

type GateStep = FirstRunStepId | "sign-in";

const STEP_SHOWN: Record<GateStep, OnboardingAction> = {
  welcome: "onboarding_welcome_shown",
  "sign-in": "onboarding_sign_in_shown",
  projects: "onboarding_projects_shown",
};

/**
 * What the desktop gate shows (2 clean steps):
 * 1. Welcome + Sign in (until signed in)
 * 2. Bring your projects in (`FirstRunProjects`) — then lands directly on Focus Home
 */
function gateStep(checking: boolean, firstRun: FirstRunPhase, signedIn: boolean): GateStep | null {
  if (checking) return null;
  if (!signedIn) return "sign-in";
  return firstRun === "projects" ? "projects" : null;
}

/**
 * The desktop gate, in 2 steps:
 * 1. Welcome + Sign in
 * 2. Bring your projects in (`FirstRunProjects`)
 * A computer that finished or skipped setup before only ever sees sign-in.
 */
function DesktopLaunchGate({ children }: LaunchGateProps) {
  const initialResolved = Boolean(window.ade?.app?.initialLaunchGateResolved);
  const { status, loading: accountLoading } = useAccountStatus();
  const [launchStateLoading, setLaunchStateLoading] = useState(!initialResolved);
  const [resolved, setResolved] = useState(initialResolved);
  const setupResultRef = useRef<FirstRunResult | null>(null);
  // What setup added opens once the gate does. Leaving with nothing chosen
  // (Skip, or Continue with no project) is a skip in the funnel, not a finish.
  const keepSetupResult = useCallback((result: FirstRunResult) => {
    if (result.skipped) captureOnboarding("onboarding_skipped");
    else captureOnboarding("onboarding_completed", { count_bucket: onboardingCountBucket(result.rootPaths.length) });
    setupResultRef.current = result;
  }, []);
  const reportSkipped = useCallback(() => captureOnboarding("onboarding_skipped"), []);
  const steps = useFirstRunSteps({ enabled: !resolved, onFinish: keepSetupResult, onSkip: reportSkipped });
  const firstRun = steps.phase;
  const firstRunRef = useRef(firstRun);
  firstRunRef.current = firstRun;

  useEffect(() => {
    if (resolved) return;
    let cancelled = false;
    void window.ade.app.getLaunchGateState()
      .then((state) => {
        if (!cancelled) setResolved(state.resolved);
      })
      .catch(() => undefined)
      .finally(() => {
        if (!cancelled) setLaunchStateLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [resolved]);

  const enterAde = useCallback(() => {
    setResolved(true);
    void window.ade.app.resolveLaunchGate().catch(() => undefined);
    const setupResult = setupResultRef.current;
    setupResultRef.current = null;
    // Land cleanly on Focus Home with the top imported project pre-selected.
    if (setupResult) showFirstRunProjects(setupResult, { landOnHome: true });
  }, []);

  useEffect(() => {
    if (
      !resolved &&
      !launchStateLoading &&
      firstRun === "done" &&
      !accountLoading &&
      status.signedIn
    ) {
      enterAde();
    }
  }, [accountLoading, enterAde, firstRun, launchStateLoading, resolved, status.signedIn]);

  const checking = launchStateLoading || firstRun === "checking" || accountLoading;
  const step = gateStep(checking, firstRun, status.signedIn);
  const gateMode = accountGateMode(status);

  useEffect(() => {
    if (!step || resolved) return;
    notifyDesktopWindowReady();
    // Sign-in alone (firstRun === "done") is a signed-out return, not first run.
    if (step !== "sign-in" || firstRun === "projects") captureOnboarding(STEP_SHOWN[step]);
    // Warm project discovery while the user signs in so Step 2 opens ready.
    if (step === "sign-in" && firstRun === "projects") {
      void prefetchOnboardingDiscovery().catch(() => undefined);
    }
  }, [firstRun, resolved, step]);

  useEffect(() => {
    if (step !== "sign-in" || resolved) return;
    void window.ade.analytics?.capture({
      event: "ade_screen_viewed",
      properties: {
        screen: "onboarding",
        route_kind: "desktop",
        source: "renderer_startup",
      },
      dedupeKey: "desktop_launch_account_choice",
      minimumIntervalMs: 60 * 60_000,
    }).catch(() => undefined);
  }, [resolved, step]);

  if (resolved) return children;

  return (
    <div data-testid="launch-gate" className="ade-gate">
      <GateBackdrop />
      <div
        data-testid="launch-gate-drag-region"
        data-app-region="drag"
        aria-hidden="true"
        style={{
          position: "absolute",
          inset: "0 0 auto",
          height: 44,
          WebkitAppRegion: "drag",
        } as CSSProperties}
      />
      {step && step !== "sign-in" ? <FirstRunStep key={step} step={step} steps={steps} /> : null}
      {step === "sign-in" ? (
        <div className="ade-gate-stack" key="sign-in">
          <GlassSignInCard
            configured={status.configured !== false}
            subtitle={firstRun === "projects"
              ? "Run Claude, Codex and more on your computer or in the cloud."
              : undefined}
            // During first run, signing in moves straight to "Bring your projects in";
            // for returning users, the gate opens immediately.
            onSignedIn={() => {
              if (firstRunRef.current === "done") enterAde();
            }}
            sessionState={accountSessionState(status)}
            invite
          />
          {/*
            ADE requires an account, so `required` — no session has ever existed
            on this computer — has nothing to pass through to.

            `recoverable` is the opposite case: the user already signed in, and
            something took the session away. Their work is on this disk and
            blocking it would be a brick. They get one full screen, then the
            permanent shell bar nags on every surface until they sign in.
          */}
          {gateMode === "recoverable" ? (
            <button type="button" className="ade-gate-continue" onClick={enterAde}>
              Continue to your work
              <ArrowRight size={13} weight="bold" />
            </button>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}
