import { subscribeVisibleTurnFinished } from "../../../lib/visibleTurnFinished";
import { reportQuietFailure } from "../../../lib/quietFailure";
import { lazy, Suspense, useEffect, useState } from "react";
import type { ProductSurvey } from "../../../../shared/types/productSurveys";
import { onboardingSettledBeforeThisLaunch } from "../../../onboarding/onboardingProgress";
import { unaskedAllowed } from "../../../onboarding/unaskedBudget";

/** See `main.ts`: written out at each use, or the bundler keeps the code. */
declare const __ADE_DEV_HARNESS__: boolean | undefined;

const SurveyCard = lazy(() => import("./SurveyCard"));

/**
 * How long the window must have been in use (focused) before a survey may
 * appear. A minute after opening, the first design, put the card in front of
 * people 15 seconds after their project opened, as they started to work: two
 * of the first seven hid it within half a minute and one called ADE "in your
 * face" (2026-11-05). Ten minutes of use is a session that is under way.
 */
const ASK_AFTER_USE_MS = 10 * 60_000;

/**
 * When the shared unasked budget is spent at that point (an automatic What's
 * new opened today), the window checks again after this much more use instead
 * of giving up until the next launch: a window left open for days could
 * otherwise never show a survey. The budget still decides; this only re-asks.
 */
const RECHECK_AFTER_USE_MS = 45 * 60_000;

// Wait for a fresh successful turn after the focused-use budget is met.
export function SurveyHost(): JSX.Element | null {
  const [survey, setSurvey] = useState<ProductSurvey | null>(null);

  useEffect(() => {
    if (typeof __ADE_DEV_HARNESS__ === "boolean" && __ADE_DEV_HARNESS__ && window.ade?.app?.devHarness) return undefined;
    const bridge = window.ade?.analytics?.surveys;
    if (!bridge || !onboardingSettledBeforeThisLaunch()) return undefined;
    let cancelled = false;
    let eligible = false;
    let deadline = 0;
    let page = "";
    let idle: number | undefined;
    // Moves on with each touch of the window: an answer for an older idle spell waits for the next quiet spell.
    let idleGeneration = 0;
    let asking = false;
    let askAgain = false;
    let bufferedSurvey: ProductSurvey | null = null;
    const quiet = () => {
      if (!document.hasFocus() || document.hidden || location.href !== page || Date.now() >= deadline) return false;
      if (document.querySelector('[role="dialog"],[role="menu"],[role="alertdialog"],[data-onboarding-tour], [data-launch-state="running"],[aria-label="Stop generating"],[data-onboarding-hint]')) return false;
      const active = document.activeElement;
      if (active instanceof HTMLInputElement || active instanceof HTMLTextAreaElement || (active instanceof HTMLElement && active.isContentEditable)) return false;
      return !Array.from(document.querySelectorAll('textarea,[contenteditable="true"]')).some((el) =>
        el.getClientRects().length && (el instanceof HTMLTextAreaElement ? el.value : el.textContent)?.trim());
    };
    const drop = () => { idleGeneration += 1; deadline = 0; window.clearTimeout(idle); };
    const askService = async () => {
      // One request at a time: the spell that ended during it asks once it is back.
      if (asking) {
        askAgain = true;
        return;
      }
      if (!quiet() || !unaskedAllowed()) return;
      if (bufferedSurvey) {
        const next = bufferedSurvey;
        bufferedSurvey = null;
        eligible = false;
        drop();
        setSurvey(next);
        return;
      }
      const generation = idleGeneration;
      asking = true;
      askAgain = false;
      const next = await bridge.getEligible().catch((error: unknown) => {
        reportQuietFailure("survey", "eligibility", error);
        return null;
      });
      asking = false;
      if (cancelled) return;
      if (next && generation === idleGeneration && quiet() && unaskedAllowed()) {
        eligible = false;
        drop();
        setSurvey(next);
      } else {
        if (next) bufferedSurvey = next;
        if (askAgain) void askService();
      }
    };
    const activity = (event?: Event) => {
      idleGeneration += 1;
      askAgain = false;
      window.clearTimeout(idle);
      if (event instanceof KeyboardEvent && event.key === "Enter" && !event.shiftKey) return drop();
      if (!deadline || Date.now() + 15000 >= deadline) return;
      idle = window.setTimeout(() => void askService(), 15000);
    };
    const unsubscribe = subscribeVisibleTurnFinished(({ completedAt }) => {
      if (!eligible || document.hidden || !document.hasFocus()) return;
      deadline = completedAt + 120000;
      page = location.href;
      activity();
    });
    const events = ["keydown", "pointerdown", "pointermove", "wheel", "touchstart", "input"];
    for (const event of events) window.addEventListener(event, activity, { passive: true, capture: true });
    window.addEventListener("blur", drop);
    document.addEventListener("visibilitychange", drop);
    let usedMs = 0;
    let askAfterMs = ASK_AFTER_USE_MS;
    let focusedAt: number | null = null;
    let timer: number | null = null;
    const stop = () => {
      if (focusedAt != null) usedMs += performance.now() - focusedAt;
      focusedAt = null;
      if (timer != null) window.clearTimeout(timer);
      timer = null;
    };
    const stopCounting = () => {
      window.removeEventListener("focus", start);
      window.removeEventListener("blur", stop);
      stop();
    };
    const ask = () => {
      timer = null;
      // Asked before the service picks one, so a survey is never used up on a
      // day it may not show. Held back: count another stretch of use and ask again.
      if (!unaskedAllowed()) {
        usedMs = 0;
        askAfterMs = RECHECK_AFTER_USE_MS;
        focusedAt = null;
        if (document.hasFocus()) start();
        return;
      }
      stopCounting();
      eligible = true;
    };
    function start() {
      if (focusedAt != null) return;
      focusedAt = performance.now();
      timer = window.setTimeout(ask, Math.max(0, askAfterMs - usedMs));
    }
    window.addEventListener("focus", start);
    window.addEventListener("blur", stop);
    if (document.hasFocus()) start();
    return () => {
      cancelled = true;
      unsubscribe();
      drop();
      window.removeEventListener("blur", drop);
      document.removeEventListener("visibilitychange", drop);
      for (const event of events) window.removeEventListener(event, activity, true);
      stopCounting();
    };
  }, []);

  if (!survey) return null;
  return (
    <Suspense fallback={null}>
      <SurveyCard survey={survey} onDone={() => setSurvey(null)} />
    </Suspense>
  );
}
