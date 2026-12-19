/**
 * The Gravity ad click that brought a visitor to DAEX, carried from the
 * marketing site (daex.dev) to the sign-up on DAEX Web (app.ade-app.dev) and
 * on to the account server, which reports the sign-up and a first paid plan to
 * Gravity's Conversions API (`apps/account-directory/src/cloud/gravityAdvertiser.ts`).
 *
 * The sites are on different domains, so the click travels in one URL
 * parameter (`?daex_gr=`), base64url JSON: the site adds it to links into the
 * web app and to the desktop/CLI sign-in hop (`daex.dev/continue`, see
 * `withSiteAttributionHop`); the web app keeps it and hands it to Clerk as
 * sign-up metadata; the account server re-checks every field here before it
 * stores anything. Every side drops it for a visitor who turned website
 * analytics off or whose browser sends Global Privacy Control.
 *
 * Gravity's click parameters are opaque: `grclid` (the click), `grcpid`
 * (campaign), `grpuid` (publisher), `gradid` (ad), `grsig` (their signature),
 * `graid` and `oppref` (optional). Gravity asks for all of them, unchanged, on
 * every conversion; `oppref` alone attributes nothing, so a click needs
 * `grclid` or `grcpid`.
 */

export const GRAVITY_CLICK_PARAMS = ["grclid", "grcpid", "grpuid", "gradid", "grsig", "graid", "oppref"] as const;
export type GravityClickParam = (typeof GRAVITY_CLICK_PARAMS)[number];
export type GravityClick = Partial<Record<GravityClickParam, string>>;

/** The query parameter the click travels in between DAEX's own sites. */
export const GRAVITY_ATTRIBUTION_PARAM = "daex_gr";
/**
 * `?daex_gm=0` on a link from daex.dev into the web app: this browser turned
 * website analytics off there, or sends Global Privacy Control, so the web
 * app must not mark its sign-up for Gravity measurement either.
 */
export const GRAVITY_MEASURE_PARAM = "daex_gm";
/**
 * `?daex_gt=<ms>` beside a `daex_gr` from daex.dev: when daex.dev added the
 * click to this link, which it does only while it measures the browser. A
 * link made after the web app took daex.dev's "no" shows the person turned
 * website analytics back on there; an older saved link does not.
 */
export const GRAVITY_LINK_TIME_PARAM = "daex_gt";
/** A click older than this is dropped everywhere (Gravity attributes within 7 days today; its docs say that can change). */
export const GRAVITY_ATTRIBUTION_MAX_AGE_MS = 30 * 24 * 60 * 60_000;
/** An encoded click longer than this is refused unread. */
export const GRAVITY_ATTRIBUTION_MAX_ENCODED = 4_096;
/** Clock skew allowed between the browser that captured the click and the server. */
const FUTURE_SKEW_MS = 10 * 60_000;

/** Gravity's ids are opaque printable ASCII; Stripe's 500-character metadata limit bounds them in their own docs. */
const CLICK_VALUE = /^[\x21-\x7E]{1,512}$/;
/** The Gravity pixel's visitor and session ids (`getCAPIData().user_data`). */
const PIXEL_ID_VALUE = /^[A-Za-z0-9._:-]{1,128}$/;
/** `client_context` keys from the pixel's `getCAPIData()`, one level of nesting, short primitives only. */
const CONTEXT_KEYS = new Set(["timezone", "screen", "viewport", "platform", "connection", "language", "languages"]);
const CONTEXT_STRING_MAX = 96;
const CONTEXT_NESTED_KEYS_MAX = 8;

export type GravityClientContext = Record<string, string | number | boolean | Record<string, string | number | boolean>>;

export type GravityAttribution = {
  click: GravityClick;
  /** The Gravity pixel's own ids on daex.dev, when it had loaded. */
  visitorId?: string;
  sessionId?: string;
  clientContext?: GravityClientContext;
  /** The landing page, origin and path only (no query). */
  landingUrl?: string;
  /** When the click was captured (ms). Kept as it was when the pixel data is refreshed. */
  capturedAt: number;
};

/** Wire form: short keys, so the parameter stays small. */
type WireAttribution = {
  c: GravityClick;
  v?: string;
  s?: string;
  x?: GravityClientContext;
  u?: string;
  t: number;
};

function cleanClick(value: unknown): GravityClick | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const source = value as Record<string, unknown>;
  const click: GravityClick = {};
  for (const key of GRAVITY_CLICK_PARAMS) {
    const raw = source[key];
    if (typeof raw === "string" && CLICK_VALUE.test(raw)) click[key] = raw;
  }
  return click.grclid || click.grcpid ? click : null;
}

function cleanPrimitive(value: unknown): string | number | boolean | undefined {
  if (typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
  if (typeof value === "string") {
    const trimmed = value.trim();
    return trimmed && trimmed.length <= CONTEXT_STRING_MAX ? trimmed : undefined;
  }
  return undefined;
}

function cleanContext(value: unknown): GravityClientContext | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const out: GravityClientContext = {};
  for (const [key, raw] of Object.entries(value as Record<string, unknown>)) {
    if (!CONTEXT_KEYS.has(key)) continue;
    const primitive = cleanPrimitive(raw);
    if (primitive !== undefined) {
      out[key] = primitive;
      continue;
    }
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
    const nested: Record<string, string | number | boolean> = {};
    let count = 0;
    for (const [innerKey, innerRaw] of Object.entries(raw as Record<string, unknown>)) {
      if (count >= CONTEXT_NESTED_KEYS_MAX || !/^[A-Za-z_]{1,32}$/.test(innerKey)) continue;
      const inner = cleanPrimitive(innerRaw);
      if (inner === undefined) continue;
      nested[innerKey] = inner;
      count += 1;
    }
    if (count > 0) out[key] = nested;
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

/** `https://daex.dev/pricing` from any https URL on a DAEX site; null for anything else. */
function cleanLandingUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 512) return undefined;
  try {
    const url = new URL(value);
    if (url.protocol !== "https:") return undefined;
    const host = url.hostname.toLowerCase();
    const daex = host === "daex.dev" || host.endsWith(".daex.dev") || host === "ade-app.dev" || host.endsWith(".ade-app.dev");
    return daex ? `${url.origin}${url.pathname}` : undefined;
  } catch {
    return undefined;
  }
}

/** Whether a Gravity click's capture timestamp is fresh (not expired and within allowed clock skew). */
export function isGravityAttributionFresh(capturedAt: number, nowMs: number): boolean {
  return capturedAt <= nowMs + FUTURE_SKEW_MS && nowMs - capturedAt <= GRAVITY_ATTRIBUTION_MAX_AGE_MS;
}

/**
 * The attribution with every field checked, or null when it holds no usable
 * click or is older than `GRAVITY_ATTRIBUTION_MAX_AGE_MS` at `nowMs`. Unknown
 * fields are dropped, never passed on.
 */
export function sanitizeGravityAttribution(value: unknown, nowMs: number): GravityAttribution | null {
  if (!value || typeof value !== "object" || Array.isArray(value)) return null;
  const source = value as Record<string, unknown>;
  const click = cleanClick(source.click);
  const capturedAt = source.capturedAt;
  if (!click || typeof capturedAt !== "number" || !Number.isFinite(capturedAt)) return null;
  if (!isGravityAttributionFresh(capturedAt, nowMs)) return null;
  const out: GravityAttribution = { click, capturedAt: Math.floor(capturedAt) };
  if (typeof source.visitorId === "string" && PIXEL_ID_VALUE.test(source.visitorId)) out.visitorId = source.visitorId;
  if (typeof source.sessionId === "string" && PIXEL_ID_VALUE.test(source.sessionId)) out.sessionId = source.sessionId;
  const context = cleanContext(source.clientContext);
  if (context) out.clientContext = context;
  const landingUrl = cleanLandingUrl(source.landingUrl);
  if (landingUrl) out.landingUrl = landingUrl;
  return fitWithinWireLimit(out);
}

/**
 * Every reader refuses a `?daex_gr=` value over `GRAVITY_ATTRIBUTION_MAX_ENCODED`,
 * so an attribution that would encode longer sheds its optional fields, the
 * least useful first; a click that is too long on its own is no click.
 */
function fitWithinWireLimit(attribution: GravityAttribution): GravityAttribution | null {
  const fits = (value: GravityAttribution) => encodeGravityAttribution(value).length <= GRAVITY_ATTRIBUTION_MAX_ENCODED;
  let out = attribution;
  for (const field of ["clientContext", "landingUrl", "sessionId", "visitorId"] as const) {
    if (fits(out)) return out;
    const { [field]: _dropped, ...rest } = out;
    out = rest;
  }
  return fits(out) ? out : null;
}

function base64UrlEncode(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64UrlDecode(value: string): string {
  const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((value.length + 3) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return new TextDecoder().decode(bytes);
}

/** The `?daex_gr=` value for a checked attribution. */
export function encodeGravityAttribution(attribution: GravityAttribution): string {
  const wire: WireAttribution = {
    c: attribution.click,
    t: attribution.capturedAt,
    ...(attribution.visitorId ? { v: attribution.visitorId } : {}),
    ...(attribution.sessionId ? { s: attribution.sessionId } : {}),
    ...(attribution.clientContext ? { x: attribution.clientContext } : {}),
    ...(attribution.landingUrl ? { u: attribution.landingUrl } : {}),
  };
  return base64UrlEncode(JSON.stringify(wire));
}

/** A `?daex_gr=` value back to a checked attribution, or null for anything malformed, empty or stale. */
export function decodeGravityAttribution(value: unknown, nowMs: number): GravityAttribution | null {
  if (typeof value !== "string" || !value || value.length > GRAVITY_ATTRIBUTION_MAX_ENCODED) return null;
  if (!/^[A-Za-z0-9_-]+$/.test(value)) return null;
  let wire: Partial<WireAttribution>;
  try {
    wire = JSON.parse(base64UrlDecode(value)) as Partial<WireAttribution>;
  } catch {
    return null;
  }
  if (!wire || typeof wire !== "object") return null;
  return sanitizeGravityAttribution({
    click: wire.c,
    capturedAt: wire.t,
    visitorId: wire.v,
    sessionId: wire.s,
    clientContext: wire.x,
    landingUrl: wire.u,
  }, nowMs);
}

/** Gravity's click parameters from a landing URL's query, or null when it carries no usable click. */
export function gravityClickFromSearch(search: string): GravityClick | null {
  let params: URLSearchParams;
  try {
    params = new URLSearchParams(search);
  } catch {
    return null;
  }
  const raw: Record<string, string> = {};
  for (const key of GRAVITY_CLICK_PARAMS) {
    const value = params.get(key);
    if (value) raw[key] = value;
  }
  return cleanClick(raw);
}
