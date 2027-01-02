import { fnv1aHashHex } from "../../../shared/workGroups";
import type { HomeFirstPageGroup } from "../../../shared/types/productAnalytics";

/**
 * Local previews only: `?mockSimpleHome=1` shows the new first page and `=0` the classic one,
 * whoever is signed in. Read once at load, because the app's router drops the query string.
 */
export const MOCK_FIRST_PAGE: HomeFirstPageGroup | null = (() => {
  if (!import.meta.env.DEV || typeof window === "undefined") return null;
  const value = new URLSearchParams(window.location.search).get("mockSimpleHome");
  return value === "1" ? "new" : value === "0" ? "classic" : null;
})();

/**
 * Which first page an account gets on a Home with no projects: half of accounts get the new one, always
 * the same half. It reads the hash's first byte, not the last bit as the sample prompts test does
 * (`samplePromptsShownFor`): that bit only changes with the salt's parity, so both tests would pick the same people.
 */
export function homeFirstPageGroupFor(userId: string): HomeFirstPageGroup {
  if (MOCK_FIRST_PAGE) return MOCK_FIRST_PAGE;
  return Number.parseInt(fnv1aHashHex(`home-first-page:${userId}`).slice(0, 2), 16) < 128 ? "new" : "classic";
}
