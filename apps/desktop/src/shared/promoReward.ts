import { BRAND } from "./brand";

/**
 * A promo code's reward, in the words every surface shows (website, sign-in,
 * the DAEX Cloud page, Settings, toasts, the CLI; the iPhone has its own copy
 * in `CloudPromoReward.swift`). `buys` is the server's own sentence, from the
 * person's live rates (`apps/account-directory/src/cloud/creditsBuy.ts`).
 */
export type PromoRewardWords = { title: string; buys: string | null; when: string | null; keeps: string };

export function promoRewardWords({ credits, buys, paid = false, beforeSignIn = false }: {
  /** As the app shows them ("300"); null while the amount isn't known. */
  credits: string | null;
  buys?: string | null;
  paid?: boolean;
  /** Nobody is signed in: only a new account gets them, and that is said. */
  beforeSignIn?: boolean;
}): PromoRewardWords {
  const amount = credits ? `${credits} free credits` : "free credits";
  return {
    title: paid ? `${credits ? amount : "Your free credits"} added` : `You've got ${amount}`,
    buys: buys || null,
    when: paid ? null : `${beforeSignIn ? "For new accounts. " : ""}They arrive the first time you use ${BRAND.CLOUD_NAME}.`,
    keeps: "They never expire.",
  };
}

/** A promo code's public answer: what it gives a new account, that it can't be used now, or no answer. */
export type PromoOffer =
  | { state: "open"; credits: string | null; buys: string | null }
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
    const body = response.ok ? (await response.json()) as { promo?: { credits?: unknown; buys?: unknown } } : null;
    if (!body?.promo) return { state: "unavailable" };
    const { credits, buys } = body.promo;
    return {
      state: "open",
      credits: typeof credits === "number" && credits > 0 ? credits.toLocaleString("en-US") : null,
      buys: typeof buys === "string" && buys ? buys : null,
    };
  } catch {
    return { state: "unavailable" };
  }
}
