/**
 * Vercel serverless function behind /api/region: whether this visitor's
 * country needs a yes before an advertising pixel may run (the EU and EEA,
 * the UK and Switzerland), from Vercel's own country header. The site asks
 * once per browser session before it loads Gravity's pixel
 * (`src/lib/gravityPixel.ts`), and loads it only on `{"adConsentRequired":false}`.
 *
 * Answers only that one boolean: never the country, the address or anything
 * else about the request. An unknown country counts as one that needs a yes.
 * Never cached by a CDN, since the answer depends on the visitor.
 *
 * Deliberately analytics-free, like the other functions here (docs/logging.md).
 */

import { rejectDisallowedMethod, type VercelReq, type VercelRes } from "./releaseAssets.js";

/** EU member states, the rest of the EEA, the UK and Switzerland. */
const CONSENT_REQUIRED = new Set([
  "AT", "BE", "BG", "HR", "CY", "CZ", "DK", "EE", "FI", "FR", "DE", "GR", "HU", "IE", "IT", "LV", "LT", "LU",
  "MT", "NL", "PL", "PT", "RO", "SK", "SI", "ES", "SE",
  "IS", "LI", "NO",
  "GB", "CH",
]);

export function adConsentRequired(countryHeader: string | string[] | undefined): boolean {
  const country = (Array.isArray(countryHeader) ? countryHeader[0] : countryHeader)?.trim().toUpperCase() ?? "";
  if (!/^[A-Z]{2}$/.test(country)) return true;
  return CONSENT_REQUIRED.has(country);
}

export default function handler(req: VercelReq, res: VercelRes): void {
  if (rejectDisallowedMethod(req, res)) return;
  res.setHeader("Content-Type", "application/json");
  res.setHeader("Cache-Control", "private, no-store");
  res.status(200).end(JSON.stringify({ adConsentRequired: adConsentRequired(req.headers["x-vercel-ip-country"]) }));
}
