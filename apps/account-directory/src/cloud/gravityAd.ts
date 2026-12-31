import type { ModelUsage } from "@gravity-ai/api";
import { isGravityUrl, type CloudPaidPlanId, type CloudSponsoredAd, type CloudSponsoredGravityAd, type CloudSponsoredPick, type CloudSponsoredRenderer, type CloudSponsoredSurface } from "./contract";
import { boughtPlanIdOf, reportCloudFailure, type AccountRow } from "./store";

// Gravity's answers in DAEX's shapes (`gravity.ts` asks, this module reads):
// an ad as a card (the checked links and copy, the design for Gravity's own
// renderer, the advertiser's icon inlined for the desktop app), an Index
// answer as a pick, and a free-model chat's usage in Gravity's shape.

export const httpsUrl = (value: unknown): string | null => {
  if (typeof value !== "string") return null;
  try {
    const url = new URL(value);
    return url.protocol === "https:" ? url.toString() : null;
  } catch {
    return null;
  }
};
/** One of Gravity's own https links, or null: a card opens nothing else. */
export const gravityLink = (value: unknown): string | null => (isGravityUrl(value) ? httpsUrl(value) : null);
export const plainText = (value: unknown, max: number): string => (typeof value === "string" ? value.replace(/\s+/g, " ").trim().slice(0, max) : "");

/** One of Gravity's ads as a card, or null when it lacks what a card needs. */
export function adOfGravity(raw: unknown, test: boolean, renderer: CloudSponsoredRenderer | null): CloudSponsoredAd | null {
  if (!raw || typeof raw !== "object") return null;
  const ad = raw as Record<string, unknown>;
  const clickUrl = gravityLink(ad.clickUrl);
  const brand = plainText(ad.brandName, 80);
  const text = plainText(ad.adText, 300);
  if (!clickUrl || !brand || !text) return null;
  const impUrl = gravityLink(ad.impUrl);
  return {
    id: crypto.randomUUID(),
    brand,
    title: plainText(ad.title, 120) || brand,
    text,
    cta: plainText(ad.cta, 40) || null,
    clickUrl,
    impUrl,
    favicon: httpsUrl(ad.favicon),
    test,
    ...(renderer ? { gravity: gravityAdOf(ad, clickUrl, impUrl, renderer) } : {}),
  };
}

/** Gravity's designs are a few kilobytes; anything far past that is not one. */
const MAX_RENDERER_SPEC_CHARS = 32_000;
const optionalText = (value: unknown, max: number): string | undefined => plainText(value, max) || undefined;

/**
 * Gravity's ad for its own renderer: its design and copy, in its own field
 * names, with the links already checked. Only what ADE draws goes through: a
 * frame, a prompt action, an MCP connect or a data unit is left out (the
 * request asks for none), so the renderer falls back to the design.
 */
function gravityAdOf(ad: Record<string, unknown>, clickUrl: string, impUrl: string | null, renderer: CloudSponsoredRenderer): CloudSponsoredGravityAd {
  const render = ad.render && typeof ad.render === "object" ? ad.render as Record<string, unknown> : null;
  const mode = render?.mode === "spec" || render?.mode === "native" ? render.mode : null;
  let spec = typeof ad.renderer_spec === "string" ? (() => {
    try { return JSON.parse(ad.renderer_spec as string) as unknown; } catch { return null; }
  })() : ad.renderer_spec;
  if (!spec || typeof spec !== "object" || Array.isArray(spec) || JSON.stringify(spec).length > MAX_RENDERER_SPEC_CHARS) spec = null;
  const out: CloudSponsoredGravityAd = {
    adText: plainText(ad.adText, 300),
    clickUrl,
    ...(impUrl ? { impUrl } : {}),
    ...(mode ? { render: { mode, ...(typeof render?.layout === "string" ? { layout: render.layout.slice(0, 40) } : {}) } } : {}),
    ...(ad.hasDeeplink === true ? { hasDeeplink: true } : {}),
  };
  const texts: Array<[keyof CloudSponsoredGravityAd, number]> = [
    ["title", 120], ["cta", 40], ["brandName", 80], ["placement", 40], ["placement_id", 120], ["campaignId", 120],
    ["variant", 80], ["experiment_id", 120], ["composition_id", 120], ["renderer_key", 120],
  ];
  for (const [field, max] of texts) {
    const value = optionalText(ad[field], max);
    if (value) (out as Record<string, unknown>)[field] = value;
  }
  for (const field of ["url", "favicon", "brandImage"] as const) {
    const value = httpsUrl(ad[field]);
    if (value) out[field] = value;
  }
  if (spec && renderer === "psp1") {
    const design = spec as Record<string, unknown>;
    const fields = out as Record<string, unknown>;
    spec = { ...design, root: withRowSpacers(design.root, (node) => psp1Draws(node, fields)) };
  }
  if (spec) out.renderer_spec = spec as Record<string, unknown>;
  return out;
}

const isObject = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === "object" && !Array.isArray(value);

/** An empty, ungated `box` whose only style is `grow: 1`: a flexible gap, nothing drawn. */
function isGrowGap(node: unknown): boolean {
  if (!isObject(node) || node.type !== "box" || node.showIf !== undefined || (Array.isArray(node.children) && node.children.length > 0)) return false;
  const style = isObject(node.style) ? node.style : {};
  const keys = Object.keys(style);
  return keys.length === 1 && Number(style.grow) === 1;
}

/** The ad fields a PSP-1 design can bind (`SpecConstants.bindableFields` in Gravity's Swift SDK). */
const PSP1_FIELDS = new Set(["adText", "title", "cta", "brandName", "url", "favicon", "brandImage"]);

/**
 * Whether Gravity's Swift SDK draws a node for this ad (`SpecAdView`'s
 * `willRender`): a `showIf` field must be filled, text must resolve to
 * something (a `{field}` it can't fill becomes nothing), and an image needs
 * its link. The SDK leaves out children that draw nothing before it places
 * spacers, so a spacer on one of them would be lost.
 */
function psp1Draws(node: Record<string, unknown>, fields: Record<string, unknown>): boolean {
  const value = (name: unknown) => (typeof name === "string" && PSP1_FIELDS.has(name) && typeof fields[name] === "string" ? fields[name] as string : "");
  if (node.showIf !== undefined && !value(node.showIf)) return false;
  if (node.type === "box" || node.type === "link") return true;
  if (node.type === "image") return node.bind !== undefined ? Boolean(value(node.bind)) : typeof node.src === "string" && node.src.length > 0;
  if (node.type !== "text") return false;
  if (node.bind !== undefined) return Boolean(value(node.bind));
  return typeof node.text === "string" && node.text.replace(/\{([A-Za-z0-9_]+)\}/g, (_all, name: string) => value(name)).length > 0;
}

/**
 * A PSP-1 design with each flexible gap in a row turned into `spacerBefore`
 * on the next item the SDK draws for this ad: the same layout, PSP-1's own
 * way to push an item to the end. Gravity's Swift SDK (1.2.2) draws an empty
 * `grow` box as a frame that splits the row with the text beside it, so a
 * brand name wraps on a phone; it draws `spacerBefore` as a spacer. A gap
 * with nothing drawn after it, or a second gap before the same item, stays as
 * it is. Remove once the SDK is fixed.
 */
function withRowSpacers(node: unknown, draws: (node: Record<string, unknown>) => boolean): unknown {
  if (!isObject(node) || !Array.isArray(node.children)) return node;
  const inRow = !isObject(node.style) || node.style.direction !== "column";
  const children = node.children.map((child) => (inRow && isGrowGap(child) ? child : withRowSpacers(child, draws)));
  if (!inRow) return { ...node, children };
  const spaced = new Set<number>();
  const kept = new Set<number>();
  children.forEach((child, index) => {
    if (!isGrowGap(child)) return;
    const next = children.findIndex((item, at) => at > index && isObject(item) && !isGrowGap(item) && draws(item));
    if (next < 0 || spaced.has(next)) kept.add(index);
    else spaced.add(next);
  });
  return {
    ...node,
    children: children.flatMap((child, index) => {
      if (isGrowGap(child)) return kept.has(index) ? [child] : [];
      if (!spaced.has(index) || !isObject(child)) return [child];
      return [{ ...child, style: { ...(isObject(child.style) ? child.style : {}), spacerBefore: true } }];
    }),
  };
}

const FAVICON_MAX_BYTES = 24_000;
/** Tight timeout so a slow advertiser icon host never stalls a card draw. */
export const FAVICON_TIMEOUT_MS = 400;
const FAVICON_MAX_REDIRECTS = 3;
const FAVICON_TYPES = /^image\/(png|jpeg|gif|webp|x-icon|vnd\.microsoft\.icon)$/;
const FAVICON_CACHE_MAX = 200;
const FAVICON_CACHE_TTL_MS = 60 * 60_000;
const faviconCache = new Map<string, { value: string | null; at: number }>();

/**
 * True only for a public HTTPS URL safe for server-side favicon fetch: rejects
 * non-HTTPS schemes, embedded credentials, non-default ports, local/internal
 * hostnames, and private/loopback/link-local IP literals.
 */
function isPublicHttpsUrl(value: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(value);
  } catch {
    return false;
  }
  if (parsed.protocol !== "https:" || parsed.username || parsed.password) return false;
  if (parsed.port && parsed.port !== "443") return false;
  const host = parsed.hostname.toLowerCase().replace(/\.+$/, "");
  // Reject raw IPv6 literals (including IPv4-compatible/NAT64/6to4 forms); public HTTPS advertiser favicons use DNS hostnames.
  if (host.startsWith("[")) return false;
  if (!host || !host.includes(".")) return false;
  if (
    host === "localhost"
    || host.endsWith(".localhost")
    || host.endsWith(".local")
    || host.endsWith(".internal")
    || host.endsWith(".home.arpa")
  ) return false;
  // URL parser normalizes decimal/hex/octal IPv4 literals into dotted-quad form.
  const ipv4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (ipv4) {
    const [a, b] = [Number(ipv4[1]), Number(ipv4[2])];
    if (
      a === 0 || a === 10 || a === 127 || a >= 224
      || (a === 100 && b >= 64 && b <= 127)
      || (a === 169 && b === 254)
      || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168)
      || (a === 198 && (b === 18 || b === 19))
    ) return false;
  }
  return true;
}

/**
 * The ad's icon as a `data:` image, for Gravity's web renderer: the desktop
 * app's page loads images only from hosts it lists (`rendererCsp.ts`), and an
 * advertiser's icon can be on any host. Cached in-isolate for an hour so repeat
 * advertisers cost 0 ms, and tightly capped (`FAVICON_TIMEOUT_MS`) so a slow
 * host never delays a card. Null when it can't be read quickly or isn't a small
 * raster image; the design then draws without it.
 */
export async function inlineFavicon(url: string): Promise<string | null> {
  const now = Date.now();
  const cached = faviconCache.get(url);
  if (cached && now - cached.at < FAVICON_CACHE_TTL_MS) return cached.value;
  const remember = (value: string | null): string | null => {
    faviconCache.delete(url);
    faviconCache.set(url, { value, at: now });
    if (faviconCache.size > FAVICON_CACHE_MAX) {
      const oldest = faviconCache.keys().next();
      if (!oldest.done) faviconCache.delete(oldest.value);
    }
    return value;
  };
  if (!isPublicHttpsUrl(url)) return null;
  try {
    const signal = AbortSignal.timeout(FAVICON_TIMEOUT_MS);
    let current = url;
    let response: Response | null = null;
    for (let hops = 0; hops <= FAVICON_MAX_REDIRECTS; hops += 1) {
      response = await fetch(current, {
        redirect: "manual",
        signal,
        cf: { cacheTtl: 86_400, cacheEverything: true },
      } as RequestInit);
      if (response.status === 301 || response.status === 302 || response.status === 303 || response.status === 307 || response.status === 308) {
        const location = response.headers.get("location");
        await response.body?.cancel().catch((error: unknown) => {
          reportCloudFailure("cloud.sponsored.favicon_cancel_failed", { message: error instanceof Error ? error.message : "unknown" });
        });
        if (!location || hops === FAVICON_MAX_REDIRECTS) return remember(null);
        let next: string;
        try {
          next = new URL(location, current).toString();
        } catch {
          return remember(null);
        }
        if (!isPublicHttpsUrl(next)) return remember(null);
        current = next;
        continue;
      }
      break;
    }
    if (!response) return remember(null);
    const type = (response.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
    if (!response.ok || !FAVICON_TYPES.test(type) || !response.body) {
      await response.body?.cancel().catch((error: unknown) => {
        reportCloudFailure("cloud.sponsored.favicon_cancel_failed", { message: error instanceof Error ? error.message : "unknown" });
      });
      return remember(null);
    }
    if (Number(response.headers.get("content-length") ?? 0) > FAVICON_MAX_BYTES) {
      await response.body.cancel();
      return remember(null);
    }
    // Read only up to the cap: the advertiser's host decides how much it sends.
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > FAVICON_MAX_BYTES) {
        await reader.cancel();
        return remember(null);
      }
      chunks.push(value);
    }
    if (!size) return remember(null);
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    let binary = "";
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return remember(`data:${type};base64,${btoa(binary)}`);
  } catch {
    return null;
  }
}

/** One of Gravity's Index answers as a pick, or null. */
export function pickOfIndex(raw: unknown): CloudSponsoredPick | null {
  if (!raw || typeof raw !== "object") return null;
  const answer = raw as Record<string, unknown>;
  const rec = answer.recommendation && typeof answer.recommendation === "object" ? answer.recommendation as Record<string, unknown> : null;
  if (!rec) return null;
  const url = gravityLink(rec.click_url) ?? gravityLink(answer.click_url);
  const name = plainText(rec.name, 80);
  if (!url || !name) return null;
  const objectOf = (value: unknown) => (value && typeof value === "object" ? value as Record<string, unknown> : null);
  const install = objectOf(rec.install) ?? objectOf(answer.install);
  // Every documented step form, in order: plain text, a command, a file to write, or something the person does.
  const stepText = (step: unknown): unknown => {
    if (typeof step === "string") return step;
    const entry = objectOf(step);
    if (!entry) return null;
    const file = typeof entry.file === "string" ? entry.file : null;
    const action = typeof entry.action === "string" ? entry.action : null;
    return entry.text ?? entry.command ?? entry.user_action ?? entry.description ?? (action && file ? `${action}: ${file}` : action ?? file);
  };
  // A command keeps its exact spacing, without control, zero-width or
  // direction marks; one too long to show whole is never cut.
  const stepOf = (step: unknown): string => {
    const value = stepText(step);
    if (typeof value !== "string") return "";
    const clean = value.replace(/[\u0000-\u0008\u000b-\u001f\u007f\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u2069\ufeff]/g, "").trim();
    return clean.length <= 500 ? clean : "";
  };
  // The steps in order up to the first that can't be shown whole: "Use it"
  // never puts a sequence with a hole in it in the prompt box.
  const steps: string[] = [];
  for (const step of Array.isArray(install?.steps) ? install.steps.slice(0, 8) : []) {
    const text = stepOf(step);
    if (!text) break;
    steps.push(text);
  }
  return {
    id: plainText(answer.search_id, 80) || crypto.randomUUID(),
    name,
    description: plainText(rec.description, 400),
    category: plainText(rec.category, 60) || null,
    url,
    websiteUrl: httpsUrl(rec.website_url),
    docsUrl: httpsUrl(rec.docs_url),
    sponsored: rec.sponsored === true,
    installSteps: steps,
  };
}

/** The usage the proxy saved (`freeModels.ts`), in Gravity's `usage` shape, or null. */
export function modelUsageOf(text: string | null): ModelUsage | null {
  if (!text) return null;
  try {
    const raw = JSON.parse(text) as Record<string, unknown>;
    const count = (value: unknown) => (typeof value === "number" && Number.isInteger(value) && value >= 0 ? value : undefined);
    const usage: ModelUsage = {
      ...(typeof raw.model === "string" ? { model: raw.model.slice(0, 120) } : {}),
      ...(count(raw.inputTokens) !== undefined ? { inputTokens: count(raw.inputTokens) } : {}),
      ...(count(raw.cachedInputTokens) !== undefined ? { cachedInputTokens: count(raw.cachedInputTokens) } : {}),
      ...(count(raw.outputTokens) !== undefined ? { outputTokens: count(raw.outputTokens) } : {}),
    };
    return Object.keys(usage).length ? usage : null;
  } catch {
    return null;
  }
}

/**
 * Publisher tags on each card request, for Gravity's cohort reports only (Gravity never targets ads on them;
 * at most 10 keys of `[a-z0-9_]`). Nothing personal: the plan, the app, and the kind of chat.
 */
export type GravityUserTags = { plan: "free" | CloudPaidPlanId; surface: CloudSponsoredSurface; chat: "cloud" | "free_models" };

export function gravityUserTags(account: Pick<AccountRow, "plan" | "paid_plan" | "comp_plan"> | null, surface: CloudSponsoredSurface, freeModel: boolean): GravityUserTags {
  return { plan: account ? boughtPlanIdOf(account) : "free", surface, chat: freeModel ? "free_models" : "cloud" };
}

/** EU member states, the rest of the EEA, the UK and Switzerland: GDPR (or its local twin) applies. */
const GDPR_COUNTRIES = new Set([
  "AT", "BE", "BG", "HR", "CY", "CZ", "DK", "EE", "FI", "FR", "DE", "GR", "HU", "IE", "IT", "LV", "LT", "LU",
  "MT", "NL", "PL", "PT", "RO", "SK", "SI", "ES", "SE",
  "IS", "LI", "NO",
  "GB", "CH",
]);

export type GravityConsent = { gdprApplies?: boolean; usPrivacy?: string };

/**
 * The privacy signal Gravity asks every request to carry, for a person who already said yes to ads (or, in the
 * US outside the states that ask first, saw DAEX's notice): no request goes for anyone who said no or whose
 * browser sends Global Privacy Control. The US gets the IAB US Privacy string "1YNN" (notice given, not opted
 * out of sale, not under the LSPA). GDPR countries say GDPR applies: DAEX runs no IAB consent tool, so with no
 * TCF string Gravity serves those people contextual ads only, with no identifiers. Elsewhere, or when the
 * country is unknown, nothing is sent.
 */
export function gravityConsentFor(country: string | null): GravityConsent | undefined {
  if (country === "US") return { usPrivacy: "1YNN" };
  if (country && GDPR_COUNTRIES.has(country)) return { gdprApplies: true };
  return undefined;
}
