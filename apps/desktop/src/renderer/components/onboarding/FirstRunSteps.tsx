import { lazy, Suspense, useCallback, useEffect, useState } from "react";
import { markPrivacyPolicyNoticeSeen } from "../../lib/privacyPolicyNotice";
import { isWebClientMode } from "../../lib/webClientMode";
import { markOnboardingStarted, skipOnboarding } from "../../onboarding/onboardingProgress";
import type { FirstRunResult } from "./FirstRunFlow";

// The step screens load when setup runs, not with every launch.
const FirstRunWelcome = lazy(() => import("./FirstRunFlow").then((module) => ({ default: module.FirstRunWelcome })));
const FirstRunProjects = lazy(() => import("./FirstRunFlow").then((module) => ({ default: module.FirstRunProjects })));

/**
 * The first-run step machine both hosts run:
 * - Desktop (`LaunchGate.tsx`): Step 1 Sign in -> Step 2 original
 *   `FirstRunProjects` ("Bring your projects in") -> lands cleanly on
 *   Focus Home with the top added project pre-selected in the Project Picker.
 *   Local agents auto-detect silently (and `ModelPicker` keeps all models visible).
 * - Replay (`OnboardingBootstrap.tsx`, "Show me around again"): shows
 *   `FirstRunProjects` on Desktop (or `FirstRunWelcome` on Web).
 * - Web first visit: lands straight on Focus Home with no blocking card.
 */

export type FirstRunStepId = "welcome" | "projects";

/** `checking` until the welcome state is read; `done` when setup is over or never needed. */
export type FirstRunPhase = "checking" | FirstRunStepId | "done";

export type FirstRunSteps = {
  phase: FirstRunPhase;
  /** Only the welcome card (ADE Web replay): no local setup steps follow it. */
  welcomeOnly: boolean;
  /** Start over at projects/welcome (the help menu's "Show me around again"). */
  restart: () => void;
  /** The welcome card's start button (Web replay). */
  start: () => void;
  skip: () => void;
  /** Escape: closes setup like Skip, but never skips the tour (one stray key must not turn it off on every device). */
  dismiss: () => void;
  finish: (result: FirstRunResult) => void;
};

export function useFirstRunSteps({
  enabled = true,
  welcomeOnly = false,
  onFinish,
  onSkip,
}: {
  /** False: read nothing and stay `done`. */
  enabled?: boolean;
  /** Only the welcome card: its start button finishes setup (ADE Web, which has no computer of its own to set up). */
  welcomeOnly?: boolean;
  /** Retained for caller compatibility; local agents auto-detect in the background. */
  skipAgents?: boolean;
  onFinish?: (result: FirstRunResult) => void;
  onSkip?: () => void;
} = {}): FirstRunSteps {
  const [phase, setPhase] = useState<FirstRunPhase>(enabled ? "checking" : "done");

  useEffect(() => {
    if (!enabled) return undefined;
    let cancelled = false;
    // Web lands straight on Focus Home (no blocking first-run card);
    // Desktop checks whether this computer has completed or dismissed setup.
    const due = isWebClientMode()
      ? Promise.resolve(false)
      : Promise.resolve()
        .then(() => window.ade.app.getWelcomeVideoState())
        .then((state) => !state.completedAt && !state.dismissedAt);
    void due
      .then((fresh) => {
        if (cancelled) return;
        // A replay that started while the state was being read wins.
        setPhase((current) => (current === "checking" ? (fresh ? (welcomeOnly ? "welcome" : "projects") : "done") : current));
      })
      .catch(() => {
        if (!cancelled) {
          console.warn("[onboarding] welcome state could not be read");
          setPhase((current) => (current === "checking" ? "done" : current));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [enabled, welcomeOnly]);

  const restart = useCallback(() => setPhase(welcomeOnly ? "welcome" : "projects"), [welcomeOnly]);

  const close = useCallback((skipTour: boolean) => {
    markPrivacyPolicyNoticeSeen();
    if (skipTour) skipOnboarding();
    else markOnboardingStarted();
    setPhase("done");
    void window.ade.app.markWelcomeVideoSeen("dismissed").catch(() => undefined);
    onSkip?.();
  }, [onSkip]);
  const skip = useCallback(() => close(true), [close]);
  const dismiss = useCallback(() => close(false), [close]);

  const finish = useCallback((result: FirstRunResult) => {
    // A user finishing first-run setup just agreed to the current policy; never
    // ambush them with "We updated our Privacy Policy" immediately afterward.
    markPrivacyPolicyNoticeSeen();
    markOnboardingStarted();
    setPhase("done");
    void window.ade.app.markWelcomeVideoSeen("completed").catch(() => undefined);
    onFinish?.(result);
  }, [onFinish]);

  const start = useCallback(() => {
    if (welcomeOnly) finish({ rootPaths: [] });
    else setPhase("projects");
  }, [finish, welcomeOnly]);

  return { phase, welcomeOnly, restart, start, skip, dismiss, finish };
}

/** One first-run card on the gate's glass. Give it `key={step}` so each step mounts fresh. */
export function FirstRunStep({ step, steps }: { step: FirstRunStepId; steps: FirstRunSteps }) {
  return (
    <div className="ade-gate-stack" data-step={step}>
      <Suspense fallback={null}>
        {step === "welcome" ? (
          <FirstRunWelcome
            onStart={steps.start}
            onSkip={steps.skip}
            skipLabel={steps.welcomeOnly ? "Skip the tour" : "Skip setup"}
          />
        ) : null}
        {step === "projects" ? (
          <FirstRunProjects
            onDone={steps.finish}
            onSkip={() => steps.finish({ rootPaths: [] })}
          />
        ) : null}
      </Suspense>
    </div>
  );
}
