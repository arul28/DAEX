/**
 * A promo code's reward, in the words every surface shows (website, sign-in,
 * the DAEX Cloud page, Settings, toasts, the CLI; the iPhone's copy is
 * `PromoRewardWords` in SyncService+Cloud.swift). Two short lines at most, one
 * once it is paid: each must fit its box without wrapping.
 */
export type PromoRewardWords = { title: string; when: string | null };

/** `credits` as the app shows them ("300"); null while the amount isn't known. */
export function promoRewardWords(credits: string | null, paid = false): PromoRewardWords {
  const title = credits ? `${credits} free credits` : "Free credits";
  return paid ? { title: `${title} added`, when: null } : { title, when: "Added on your first cloud use" };
}

/** The reward card's tooltip: true, but not worth a line of the message. */
export const PROMO_KEEPS = "These credits never expire";

/** A promo code's public answer: what it gives a new account, that it can't be used now, or no answer. */
export type PromoOffer =
  | { state: "open"; credits: string | null }
  | { state: "closed" }
  | { state: "unavailable" };

/**
 * `GET /invites/<CODE>` on the account server (no sign-in). Sends nothing but
 * the code. Never throws.
 */
export async function lookUpPromoOffer(directoryBaseUrl: string | null, code: string, fetchImpl: typeof fetch = fetch): Promise<PromoOffer> {
  if (!directoryBaseUrl) return { state: "unavailable" };
  try {
    const response = await fetchImpl(`${directoryBaseUrl.replace(/\/+$/, "")}/invites/${encodeURIComponent(code)}`, {
      credentials: "omit",
      signal: AbortSignal.timeout(8_000),
    });
    if (response.status === 404) return { state: "closed" };
    const body = response.ok ? (await response.json()) as { promo?: { credits?: unknown } } : null;
    if (!body?.promo) return { state: "unavailable" };
    const { credits } = body.promo;
    return { state: "open", credits: typeof credits === "number" && credits > 0 ? credits.toLocaleString("en-US") : null };
  } catch {
    return { state: "unavailable" };
  }
}
