import { useSyncExternalStore } from "react";
import { parseCloudInviteCode } from "../../../../account-directory/src/cloud/inviteCode";

/**
 * A DAEX Cloud invite this computer (or browser) is holding for whoever signs
 * in next: from an invite link (`daex://invite/<CODE>`, the web app's
 * `?invite=<CODE>`), an invite link on the clipboard at sign-in, or typed into
 * the sign-in card's invite box. Kept in localStorage so it survives the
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
  if (current() === code) return;
  cached = code;
  try {
    if (code) window.localStorage.setItem(STORAGE_KEY, JSON.stringify({ code, savedAt: Date.now() } satisfies Stored));
    else window.localStorage.removeItem(STORAGE_KEY);
  } catch {
    // Storage off: the code is held for this session only.
  }
  for (const listener of listeners) listener();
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

/**
 * An invite link in some text (the clipboard): only a whole invite link, never
 * a bare 8-letter word, so an unrelated copy can't fill the box.
 */
export function inviteCodeFromLinkText(text: string | null | undefined): string | null {
  const value = text?.trim() ?? "";
  if (!value || value.length > 300 || !/^(https:\/\/(www\.)?ade-app\.dev\/invite\/|(daex|ade):\/\/invite\/)/i.test(value)) return null;
  return parseCloudInviteCode(value);
}
