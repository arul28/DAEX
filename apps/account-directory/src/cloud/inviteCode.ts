/**
 * Cloud referral invite code format and parser.
 *
 * Kept in its own tiny module (and re-exported from `./contract`) so shared
 * deeplink parsing on the signed-out web page does not pull the full cloud
 * API contract into the startup bundle.
 */

/** Invite codes: this many characters of `CLOUD_INVITE_ALPHABET` (no 0/O/1/I/L). */
export const CLOUD_INVITE_CODE_LENGTH = 8;
export const CLOUD_INVITE_ALPHABET = "23456789ABCDEFGHJKMNPQRSTUVWXYZ";
/** The invite page on the website; the link is this plus the code. */
export const CLOUD_INVITE_URL_BASE = "https://ade-app.dev/invite/";
/** What the website's "Open in DAEX" button opens: the app fills the code at the top of Settings. */
export const CLOUD_INVITE_DEEPLINK_BASE = "daex://invite/";

export const cloudInviteLink = (code: string): string => `${CLOUD_INVITE_URL_BASE}${code}`;

/**
 * The code in what a person pasted: the invite link, the `ade://` link, or the
 * bare code, any case, with spaces or dashes. Null when it can't be one.
 */
export function parseCloudInviteCode(input: unknown): string | null {
  if (typeof input !== "string") return null;
  let text = input.trim();
  if (!text || text.length > 300) return null;
  const linked = text.match(/invite\/([^/?#\s]+)/i);
  if (linked) text = linked[1]!;
  const code = text.replace(/[\s-]+/g, "").toUpperCase();
  if (code.length !== CLOUD_INVITE_CODE_LENGTH) return null;
  for (const char of code) if (!CLOUD_INVITE_ALPHABET.includes(char)) return null;
  return code;
}

/** A promo code: 4 to 24 letters and digits that can't be a friend's invite code (`promoCodes.ts`). */
const PROMO_CODE = /^[A-Z0-9]{4,24}$/;

/** A code a person can enter for free credits: a friend's invite, or a promo code from an ad. */
export type CloudCode = { kind: "invite" | "promo"; code: string };

/**
 * Either kind of code in what a person typed, pasted or opened: an invite
 * link, a site link with `?code=` (or the web app's `?invite=`), or the bare
 * code, any case, with spaces or dashes. Null when it can't be one. The shape
 * alone decides the kind, so no promo code may look like an invite code.
 */
export function parseCloudCode(input: unknown): CloudCode | null {
  const invite = parseCloudInviteCode(input);
  if (invite) return { kind: "invite", code: invite };
  if (typeof input !== "string") return null;
  let text = input.trim();
  if (!text || text.length > 2_000) return null;
  const linked = text.match(/[?&](?:code|invite)=([^&#\s]+)/i) ?? text.match(/invite\/([^/?#\s]+)/i);
  if (linked) {
    try {
      text = decodeURIComponent(linked[1]!.replace(/\+/g, " "));
    } catch {
      return null;
    }
    const linkedInvite = parseCloudInviteCode(text);
    if (linkedInvite) return { kind: "invite", code: linkedInvite };
  }
  const code = text.replace(/[\s-]+/g, "").toUpperCase();
  return PROMO_CODE.test(code) ? { kind: "promo", code } : null;
}
