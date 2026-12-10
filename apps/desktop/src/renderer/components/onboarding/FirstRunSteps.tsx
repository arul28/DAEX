import { lazy, Suspense, useCallback, useEffect, useState } from "react";
import { isWebClientMode } from "../../lib/webClientMode";
import { markOnboardingStarted, skipOnboarding } from "../../onboarding/onboardingProgress";
import type { FirstRunResult } from "./FirstRunFlow";

// The step screens load when setup runs, not with every launch.
const FirstRunSetup = lazy(() => import("./FirstRunSetup").then((module) => ({ default: module.FirstRunSetup })));
const FirstRunWelcome = lazy(() => import("./FirstRunFlow").then((module) => ({ default: module.FirstRunWelcome })));

/**
 * The first-run step machine both hosts run:
 * - Desktop (`LaunchGate.tsx`): Step 1 Sign in -> Step 2 combined "Ready your
 *   workspace" (`FirstRunSetup`: local agents + recent git projects) -> lands
 *   directly on Chat-First Home with the top imported project pre-selected.
 * - Replay (`OnboardingBootstrap.tsx`, "Show me around again"): shows
 *   `FirstRunSetup` on Desktop (or `FirstRunWelcome` on Web).
 * - Web first visit: lands straight on Chat-First Home with no blocking card.
 */

export type FirstRunStepId = "welcome" | "setup";

/** `checking` until the welcome state is read; `done` when setup is over or never needed. */
export type FirstRunPhase = "checking" | FirstRunStepId | "done";

export type FirstRunSteps = {
  phase: FirstRunPhase;
  /** Only the welcome card (ADE Web replay): no local setup steps follow it. */
  welcomeOnly: boolean;
  /** Skip the local agents section (replay over a remote project tab). */
  skipAgents: boolean;
  /** Start over at setup (the help menu's "Show me around again"). */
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
  skipAgents = false,
  welcomeOnly = false,
  onFinish,
  onSkip,
}: {
  /** False: read nothing and stay `done`. */
  enabled?: boolean;
  /** Only the welcome card: its start button finishes setup (ADE Web, which has no computer of its own to set up). */
  welcomeOnly?: boolean;
  /**
   * Omit the local agents section when replaying over a remote project tab.
   */
  skipAgents?: boolean;
  onFinish?: (result: FirstRunResult) => void;
  onSkip?: () => void;
} = {}): FirstRunSteps {
  const [phase, setPhase] = useState<FirstRunPhase>(enabled ? "checking" : "done");

  useEffect(() => {
    if (!enabled) return undefined;
    let cancelled = false;
    // Web lands straight on Chat-First Home (no blocking first-run card);
    // Desktop checks whether this computer has completed or dismissed setup.
    const due = isWebClientMode()
      ? Promise.resolve(false)
      : Promise.resolve()
        .then(() => window.ade.app.getWelcomeVideoState())
        .then((state) => !state.completedAt && !state.dismissedAt);
    void due
      .then((fresh) => {
        if (cancelled) return;
        if (fresh && !welcomeOnly) markOnboardingStarted();
        // A replay that started while the state was being read wins.
        setPhase((current) => (current === "checking" ? (fresh ? (welcomeOnly ? "welcome" : "setup") : "done") : current));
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

  const restart = useCallback(() => setPhase(welcomeOnly ? "welcome" : "setup"), [welcomeOnly]);

  const close = useCallback((skipTour: boolean) => {
    if (skipTour) skipOnboarding();
    else markOnboardingStarted();
    setPhase("done");
    void window.ade.app.markWelcomeVideoSeen("dismissed").catch(() => undefined);
    onSkip?.();
  }, [onSkip]);
  const skip = useCallback(() => close(true), [close]);
  const dismiss = useCallback(() => close(false), [close]);

  const finish = useCallback((result: FirstRunResult) => {
    setPhase("done");
    void window.ade.app.markWelcomeVideoSeen("completed").catch(() => undefined);
    onFinish?.(result);
  }, [onFinish]);

  const start = useCallback(() => {
    if (welcomeOnly) finish({ rootPaths: [] });
    else setPhase("setup");
  }, [finish, welcomeOnly]);

  return { phase, welcomeOnly, skipAgents, restart, start, skip, dismiss, finish };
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
        {step === "setup" ? (
          <FirstRunSetup
            skipAgents={steps.skipAgents}
            onDone={steps.finish}
            onSkip={() => steps.finish({ rootPaths: [] })}
          />
        ) : null}
      </Suspense>
    </div>
  );
}
