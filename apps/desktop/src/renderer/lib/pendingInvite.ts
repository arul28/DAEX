import { useSyncExternalStore } from "react";
import { CLOUD_INVITE_DEEPLINK_BASE, CLOUD_INVITE_URL_BASE, parseCloudInviteCode } from "../../../../account-directory/src/cloud/inviteCode";

/**
 * A DAEX Cloud invite this computer (or browser) is holding for whoever signs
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

type Stored = { code: string; savedAt: number };

let cached: string | null | undefined;
const listeners = new Set<() => void>();

function read(): string | null {
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<Stored>;
    const code = parseCloudInviteCode(parsed.code);
    if (!code || typeof parsed.savedAt !== "number" || Date.now() - parsed.savedAt > KEEP_MS) {
      window.localStorage.removeItem(STORAGE_KEY);
      return null;
    }
    return code;
  } catch {
    return null;
  }
}

function current(): string | null {
  if (cached === undefined) cached = typeof window === "undefined" ? null : read();
  return cached;
}

function write(code: string | null): void {
  // Storage is written every time (another tab may have held a code this one
  // never saw); listeners hear only a change.
  const changed = current() !== code;
  cached = code;
  try {
    if (code) window.localStorage.setItem(STORAGE_KEY, JSON.stringify({ code, savedAt: Date.now() } satisfies Stored));
    else window.localStorage.removeItem(STORAGE_KEY);
  } catch {
    // Storage off: the code is held for this session only.
  }
  if (changed) for (const listener of listeners) listener();
}

// Another tab held or cleared a code: this one follows.
if (typeof window !== "undefined") {
  window.addEventListener("storage", (event) => {
    if (event.key !== STORAGE_KEY && event.key !== null) return;
    cached = read();
    for (const listener of listeners) listener();
  });
}

/** The held invite code, or null. */
export function pendingInviteCode(): string | null {
  return current();
}

/** Hold an invite from a link, a code or whatever was pasted; false when it can't be one. */
export function holdPendingInvite(input: unknown): boolean {
  const code = parseCloudInviteCode(input);
  if (!code) return false;
  write(code);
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
    current,
    () => null,
  );
}

/** Where an invite link starts: the website's link (with or without `www.`) and the app links, old scheme too. */
const INVITE_LINK_STARTS = [
  CLOUD_INVITE_URL_BASE,
  CLOUD_INVITE_URL_BASE.replace("https://", "https://www."),
  CLOUD_INVITE_DEEPLINK_BASE,
  CLOUD_INVITE_DEEPLINK_BASE.replace("daex://", "ade://"),
].map((start) => start.toLowerCase());

/**
 * An invite link in some text (the clipboard): only a whole invite link, never
 * a bare 8-letter word, so an unrelated copy can't fill the box.
 */
export function inviteCodeFromLinkText(text: string | null | undefined): string | null {
  const value = text?.trim() ?? "";
  if (!value || value.length > 300) return null;
  const lower = value.toLowerCase();
  if (!INVITE_LINK_STARTS.some((start) => lower.startsWith(start))) return null;
  return parseCloudInviteCode(value);
}
