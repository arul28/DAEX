import { useSyncExternalStore } from "react";
import { parseCloudCode, type CloudCode } from "../../../../account-directory/src/cloud/inviteCode";

/**
 * A DAEX Cloud code (a friend's invite, or an ad's promo code) this computer (or browser) is holding for whoever signs
 * in next: from the web app's `?invite=<CODE>` on a signed-out visit, an
 * invite link on the clipboard at sign-in, or typed into the sign-in card's
 * invite box. Kept in localStorage so it survives the
 * browser round trip of a sign-in and an app restart.
 *
 * `PendingInviteRedeemer` enters it for the account once one is signed in,
 * then clears it. The server checks every rule (30 days, one invite, not your
 * own), so a held code is only ever a suggestion.
 */

const STORAGE_KEY = "ade.pendingInvite.v1";
/** A code held this long without a sign-in is dropped. */
const KEEP_MS = 30 * 24 * 60 * 60_000;

/** `linked`: it came with a link, not from the person's hand or clipboard. */
type Held = CloudCode & { linked: boolean };
type Stored = { code: string; savedAt: number; linked?: boolean };

let cached: Held | null | undefined;
const listeners = new Set<() => void>();

function read(): Held | null {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<Stored>;
    const code = parseCloudCode(parsed.code);
    if (!code || typeof parsed.savedAt !== "number" || Date.now() - parsed.savedAt > KEEP_MS) {
      window.localStorage.removeItem(STORAGE_KEY);
      return null;
    }
    return { ...code, linked: parsed.linked === true };
  } catch {
    return null;
  }
}

function current(): Held | null {
  if (cached === undefined) cached = typeof window === "undefined" ? null : read();
  return cached;
}

function write(held: Held | null): void {
  // Other tabs don't follow the held code live: a tab still signed in to
  // another account must never enter it. So a hold always writes storage, and
  // a clear removes it only when it is this tab's own code (or none), never a
  // code another tab held since. Listeners hear only a change.
  const own = current();
  const changed = own?.code !== held?.code;
  // The same code keeps its object, so a listener's snapshot stays equal.
  if (changed || own?.linked !== held?.linked) cached = held;
  try {
    if (held) window.localStorage.setItem(STORAGE_KEY, JSON.stringify({ code: held.code, savedAt: Date.now(), ...(held.linked ? { linked: true } : {}) } satisfies Stored));
    else {
      const stored = read();
      if (stored === null || stored.code === own?.code) window.localStorage.removeItem(STORAGE_KEY);
    }
  } catch {
    // Storage off: the code is held for this session only.
  }
  if (changed) for (const listener of listeners) listener();
}

/** The held code of either kind, or null. */
export function pendingInviteCode(): string | null {
  return current()?.code ?? null;
}

/** The held code when it is a promo code: a new account's sign-up carries it to the server. */
export function pendingPromoCode(): string | null {
  const held = current();
  return held?.kind === "promo" ? held.code : null;
}

/** The held code came with a link rather than from the person. */
export function pendingInviteIsLinked(): boolean {
  return current()?.linked === true;
}

/**
 * Hold a code from a link, or whatever was typed or pasted; false when it
 * can't be one. The website adds an ad's promo code to its links by itself, so
 * a linked one never replaces a friend's invite already held.
 */
export function holdPendingInvite(input: unknown, options: { linked?: boolean } = {}): boolean {
  const code = parseCloudCode(input);
  if (!code) return false;
  const linked = options.linked === true;
  if (linked && code.kind === "promo" && current()?.kind === "invite") return true;
  write({ ...code, linked });
  return true;
}

export function clearPendingInvite(): void {
  write(null);
}

export function usePendingInviteCode(): string | null {
  return useSyncExternalStore(
    (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    pendingInviteCode,
    () => null,
  );
}
