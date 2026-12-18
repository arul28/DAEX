/**
 * Cloudflare Pages worker for the web client's hashed files, its analytics
 * path and `/_r` (below). `_routes.json` sends it `/assets/*`, `/_t/*` and
 * `/_r` only; every other path
 * stays static, with `_headers` and the SPA fallback in `_redirects`.
 *
 * A deploy removes the old build's chunks. Without this worker, the SPA
 * fallback answers a removed chunk with index.html, as 200 and with the
 * year-long immutable cache of `/assets/*`. Safari then fails on the MIME type
 * (ADE-WEB-6), and a browser can keep that HTML for the chunk's URL even after
 * a rollback brings the file back. This worker answers it with a 404 that is
 * never cached.
 *
 * Pages documents `_headers` for static responses, not for a worker's, so
 * the worker sets the headers that `/assets/*` needs itself.
 */

const ASSET_HEADERS = {
  "Cache-Control": "public, max-age=31536000, immutable",
  "X-Content-Type-Options": "nosniff",
};

/** The answer for one `/assets/*` request, from the static file Pages found. */
function assetResponse(response) {
  const type = response.headers.get("Content-Type") ?? "";
  // A 304 for a cached file is not a miss: only a 404 or the fallback page is.
  if (response.status === 404 || (response.ok && type.startsWith("text/html"))) {
    return new Response("Not found\n", {
      status: 404,
      headers: {
        "Cache-Control": "no-store",
        "Content-Type": "text/plain; charset=utf-8",
        "X-Content-Type-Options": "nosniff",
      },
    });
  }
  // A 304 or a redirect goes back as it came; only a file gets the cache.
  if (!response.ok) return response;
  const headers = new Headers(response.headers);
  for (const [name, value] of Object.entries(ASSET_HEADERS)) headers.set(name, value);
  return new Response(response.body, { status: response.status, statusText: response.statusText, headers });
}

/**
 * `/_t/*`: the web client's own analytics (`webclient/preConnectAnalytics.ts`)
 * and privacy-masked session replay (`renderer/lib/sessionReplay.ts`),
 * forwarded to PostHog's capture/flags/replay/remote-config endpoints so
 * content blockers that drop PostHog's host do not drop them, as the
 * marketing site's `/_t/` rewrite does. Only these exact paths and bounded
 * same-origin browser requests are accepted: this is not an open proxy.
 */
const POSTHOG_CAPTURE_ORIGIN = "https://us.i.posthog.com";
const POSTHOG_ASSETS_ORIGIN = "https://us-assets.i.posthog.com";
const ANALYTICS_MAX_BYTES = 64 * 1024;
const REPLAY_MAX_BYTES = 2 * 1024 * 1024;
const MAX_QUERY_LENGTH = 512;
const REPLAY_CONFIG_PATH = /^\/_t\/array\/phc_[A-Za-z0-9_-]{8,128}\/config$/;
const ALLOWED_FETCH_MODES = new Set(["cors", "same-origin"]);
const ALLOWED_REPLAY_FETCH_MODES = new Set(["cors", "same-origin", "no-cors"]);
const BOT_USER_AGENT_PATTERN =
  /(?:(?:bot|crawler|spider|slurp|headless|scraper|fetcher)\b|HeadlessChrome|Playwright|Puppeteer|Selenium|PhantomJS|Perplexity-User|Claude-User|ChatGPT-User|OAI-SearchBot|GPTBot|Anthropic-AI|facebookexternalhit|TelegramBot|Slackbot|Discordbot|LinkedInBot|Applebot|bingbot|Googlebot|YandexBot|Baiduspider|DuckDuckBot|Embedly|Pinterestbot|redditbot|curl\/|wget\/|python-requests|python-urllib|Go-http-client|Java\/|okhttp|axios\/|node-fetch|undici|libwww-perl|Scrapy|Apache-HttpClient)/i;
/** Legacy EdgeHTML (`Edge/12…18`) ended at Chrome/70; paired with Chrome/80+ it is a spoofed scraper UA. */
const IMPOSSIBLE_EDGEHTML_CHROME_UA = /\bChrome\/(?:[89]\d|[1-9]\d{2,})\b.*\bEdge\/1\d\./i;

function plain(status, text) {
  return new Response(`${text}\n`, {
    status,
    headers: {
      "Cache-Control": "no-store",
      "Content-Type": "text/plain; charset=utf-8",
      "X-Content-Type-Options": "nosniff",
    },
  });
}

function isBotOrScraperRequest(request) {
  const userAgent = (request.headers.get("User-Agent") ?? "").trim();
  if (!userAgent) return true;
  if (BOT_USER_AGENT_PATTERN.test(userAgent) || IMPOSSIBLE_EDGEHTML_CHROME_UA.test(userAgent)) {
    return true;
  }
  const cf = request.cf;
  if (cf && typeof cf === "object") {
    const bot = cf.botManagement;
    if (bot && typeof bot === "object") {
      if (bot.verifiedBot === true) return true;
      if (typeof bot.score === "number" && Number.isFinite(bot.score) && bot.score < 30) return true;
    }
    if (typeof cf.clientTrustScore === "number" && Number.isFinite(cf.clientTrustScore) && cf.clientTrustScore < 30) {
      return true;
    }
  }
  return false;
}

function classifyAnalyticsRoute(pathname) {
  if (pathname === "/_t/batch/") return { kind: "batch", upstreamOrigin: POSTHOG_CAPTURE_ORIGIN, method: "POST", maxBytes: ANALYTICS_MAX_BYTES };
  if (pathname === "/_t/flags/" || pathname === "/_t/flags") return { kind: "flags", upstreamOrigin: POSTHOG_CAPTURE_ORIGIN, method: "POST", maxBytes: ANALYTICS_MAX_BYTES };
  if (pathname === "/_t/s/" || pathname === "/_t/s") return { kind: "replay", upstreamOrigin: POSTHOG_CAPTURE_ORIGIN, method: "POST", maxBytes: REPLAY_MAX_BYTES };
  if (REPLAY_CONFIG_PATH.test(pathname)) return { kind: "config", upstreamOrigin: POSTHOG_ASSETS_ORIGIN, method: "GET", maxBytes: 0 };
  return null;
}

function isSameOriginBrowserAnalyticsRequest(request, url, route) {
  const origin = (request.headers.get("Origin") ?? "").trim();
  const fetchSite = (request.headers.get("Sec-Fetch-Site") ?? "").trim().toLowerCase();
  if (fetchSite !== "same-origin") return false;
  const fetchMode = (request.headers.get("Sec-Fetch-Mode") ?? "").trim().toLowerCase();
  if (route.kind === "config") {
    if (origin && origin !== url.origin) return false;
    return ALLOWED_FETCH_MODES.has(fetchMode);
  }
  if (!origin || origin !== url.origin) return false;
  if (route.kind === "batch") {
    if (!ALLOWED_FETCH_MODES.has(fetchMode)) return false;
    const contentType = (request.headers.get("Content-Type") ?? "").trim().toLowerCase();
    return contentType.startsWith("application/json");
  }
  if (!ALLOWED_REPLAY_FETCH_MODES.has(fetchMode)) return false;
  const contentType = (request.headers.get("Content-Type") ?? "").trim().toLowerCase();
  return !contentType
    || contentType.startsWith("application/json")
    || contentType.startsWith("text/plain")
    || contentType.startsWith("application/x-www-form-urlencoded");
}

async function analyticsResponse(request, url) {
  const route = classifyAnalyticsRoute(url.pathname);
  if (!route) return plain(404, "Not found");
  if (request.method !== route.method) return plain(405, "Method not allowed");
  if (!isSameOriginBrowserAnalyticsRequest(request, url, route)) return plain(403, "Forbidden");
  if (isBotOrScraperRequest(request)) return plain(403, "Forbidden");
  if (url.search.length > MAX_QUERY_LENGTH) return plain(400, "Query too long");
  const upstreamPath = url.pathname.slice("/_t".length);
  const upstreamUrl = `${route.upstreamOrigin}${upstreamPath}${route.kind === "batch" ? "" : url.search}`;
  if (route.method === "GET") {
    try {
      const upstream = await fetch(upstreamUrl, { method: "GET" });
      return new Response(upstream.body, {
        status: upstream.status,
        headers: {
          "Cache-Control": "no-store",
          "Content-Type": upstream.headers.get("Content-Type") ?? "application/json",
        },
      });
    } catch {
      return plain(502, "Capture unavailable");
    }
  }
  const declared = Number(request.headers.get("Content-Length") ?? "");
  if (Number.isFinite(declared) && declared > route.maxBytes) return plain(413, "Too large");
  const body = await request.arrayBuffer();
  if (body.byteLength > route.maxBytes) return plain(413, "Too large");
  const forwardHeaders = {
    "Content-Type": request.headers.get("Content-Type") || "application/json",
  };
  const encoding = (request.headers.get("Content-Encoding") ?? "").trim().toLowerCase();
  if (encoding === "gzip" || encoding === "deflate") {
    forwardHeaders["Content-Encoding"] = encoding;
  }
  try {
    const upstream = await fetch(upstreamUrl, {
      method: "POST",
      headers: forwardHeaders,
      body,
    });
    return new Response(upstream.body, {
      status: upstream.status,
      headers: { "Cache-Control": "no-store", "Content-Type": upstream.headers.get("Content-Type") ?? "application/json" },
    });
  } catch {
    return plain(502, "Capture unavailable");
  }
}

/**
 * `/_r`: whether a sign-up from this visitor may be reported to Gravity even
 * without an ad click, which DAEX does only in the US and Canada
 * (`webGravityMeasure` in preConnectAnalytics.ts). Answers only that one
 * boolean, from Cloudflare's own country for the request; never the country.
 */
const GRAVITY_MEASURE_COUNTRIES = new Set(["US", "CA"]);

function regionResponse(request) {
  const country = typeof request.cf?.country === "string" ? request.cf.country.toUpperCase() : "";
  return new Response(JSON.stringify({ gravityMeasure: GRAVITY_MEASURE_COUNTRIES.has(country) }), {
    status: 200,
    headers: { "Cache-Control": "private, no-store", "Content-Type": "application/json", "X-Content-Type-Options": "nosniff" },
  });
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/_t/")) return analyticsResponse(request, url);
    if (url.pathname === "/_r") return regionResponse(request);
    const response = await env.ASSETS.fetch(request);
    try {
      return assetResponse(response);
    } catch {
      // Fail open: the static answer, as Pages gave it before this worker.
      // (`passThroughOnException` is a Pages Functions call, not advanced mode.)
      return response;
    }
  },
};
