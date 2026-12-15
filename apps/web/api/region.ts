/**
 * Worker handler behind /api/region: whether this visitor's country needs a
 * yes before an advertising pixel may run (the EU and EEA, the UK and
 * Switzerland), from Cloudflare's own country for the request
 * (`request.cf.country`). The site asks once per browser session before it
 * loads Gravity's pixel (`src/lib/gravityPixel.ts`), and loads it only on
 * `{"adConsentRequired":false}`.
 *
 * Answers only that one boolean: never the country, the address or anything
 * else about the request. An unknown country counts as one that needs a yes.
 * Never cached, since the answer depends on the visitor.
 *
 * Deliberately analytics-free, like the other functions here (docs/logging.md).
 */

/** EU member states, the rest of the EEA, the UK and Switzerland. */
const CONSENT_REQUIRED = new Set([
  "AT", "BE", "BG", "HR", "CY", "CZ", "DK", "EE", "FI", "FR", "DE", "GR", "HU", "IE", "IT", "LV", "LT", "LU",
  "MT", "NL", "PL", "PT", "RO", "SK", "SI", "ES", "SE",
  "IS", "LI", "NO",
  "GB", "CH",
]);

export function adConsentRequired(country: unknown): boolean {
  const code = typeof country === "string" ? country.trim().toUpperCase() : "";
  // Cloudflare answers `XX` (unknown) and `T1` (Tor) too: neither is a country that needs no yes.
  if (!/^[A-Z]{2}$/.test(code) || code === "XX" || code === "T1") return true;
  return CONSENT_REQUIRED.has(code);
}

export default function region(request: Request): Response {
  const country = (request as Request & { cf?: { country?: unknown } }).cf?.country;
  return new Response(JSON.stringify({ adConsentRequired: adConsentRequired(country) }), {
    status: 200,
    headers: { "Content-Type": "application/json", "Cache-Control": "private, no-store" },
  });
}
