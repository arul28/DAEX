/**
 * The home hero's headline, ready for an A/B test on the PostHog flag
 * `hero_headline_variant`. The first render, on the server and in the
 * browser, is always the control, so there is no flash and no layout shift.
 *
 * The flag comes with the session-replay client (`marketingReplay.ts`),
 * which loads after the page is idle and only while website analytics is on.
 * Its answer is kept in this browser and used from the next page load, so a
 * headline never changes in front of the visitor. Add a variant by adding
 * its key and words to `HERO_HEADLINES`; an unknown key shows the control.
 */
import { useSyncExternalStore } from "react";

export const HERO_HEADLINE_FLAG = "hero_headline_variant";

export const HERO_HEADLINES = {
  control: "Every coding agent. Every machine.",
} as const satisfies Record<string, string>;

export type HeroHeadlineVariant = keyof typeof HERO_HEADLINES;

const STORAGE_KEY = "daex.hero-headline-variant.v1";

function isVariant(value: unknown): value is HeroHeadlineVariant {
  return typeof value === "string" && Object.prototype.hasOwnProperty.call(HERO_HEADLINES, value);
}

/** Keeps the flag's answer for the next page load. Anything unknown clears it. */
export function rememberHeroHeadlineVariant(value: unknown): void {
  try {
    if (isVariant(value) && value !== "control") window.localStorage.setItem(STORAGE_KEY, value);
    else window.localStorage.removeItem(STORAGE_KEY);
  } catch {
    // Without site data the control shows.
  }
}

let snapshot: HeroHeadlineVariant | null = null;

/** Read once per page load, so a later answer never swaps the headline in view. */
function readVariant(): HeroHeadlineVariant {
  if (snapshot) return snapshot;
  let stored: string | null = null;
  try {
    stored = window.localStorage.getItem(STORAGE_KEY);
  } catch {
    stored = null;
  }
  snapshot = isVariant(stored) ? stored : "control";
  return snapshot;
}

const subscribe = () => () => {};

/** The headline's two lines: "Every coding agent." and "Every machine." */
export function useHeroHeadline(): { variant: HeroHeadlineVariant; lines: [string, string] } {
  const variant = useSyncExternalStore(subscribe, readVariant, () => "control" as const);
  const text = HERO_HEADLINES[variant];
  const at = text.indexOf(". ");
  return { variant, lines: at < 0 ? [text, ""] : [text.slice(0, at + 1), text.slice(at + 2)] };
}
