import type { CloudPromoUse } from "../../shared/adeCloud";

/**
 * What this computer (or browser) already said about an account's promo code,
 * so each change is told once: accepted, then "+300 credits" when it pays. The
 * website adds an ad's code to its links for 30 days, so a refused one is also
 * kept, and the same link doesn't bring the same answer back every visit.
 *
 * Keyed by the account's own invite code and the promo code; never an email.
 */

export type PromoNotice = CloudPromoUse["state"] | "not_added";

const STORAGE_KEY = "ade.promoNotices.v1";
const MAX_ENTRIES = 40;

/** Storage off: kept for this session only. */
let memory: Record<string, PromoNotice> = {};

function read(): Record<string, PromoNotice> {
  try {
    const parsed: unknown = JSON.parse(window.localStorage.getItem(STORAGE_KEY) ?? "{}");
    if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return { ...memory, ...(parsed as Record<string, PromoNotice>) };
  } catch {
    // Unreadable: what this session saw.
  }
  return memory;
}

const keyOf = (accountCode: string, promoCode: string): string => `${accountCode}:${promoCode}`;

export function promoNotice(accountCode: string, promoCode: string): PromoNotice | null {
  return read()[keyOf(accountCode, promoCode)] ?? null;
}

export function notePromo(accountCode: string, promoCode: string, notice: PromoNotice): void {
  const key = keyOf(accountCode, promoCode);
  const { [key]: _old, ...others } = read();
  memory = Object.fromEntries([...Object.entries(others), [key, notice] as const].slice(-MAX_ENTRIES));
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(memory));
  } catch {
    // Kept in memory.
  }
}
