/**
 * Cloudflare Pages worker for the web client's hashed files and its analytics
 * path. `_routes.json` sends it `/assets/*` and `/_t/*` only; every other path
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
 * `/_t/batch/`: the web client's own analytics before a computer is connected
 * (`webclient/preConnectAnalytics.ts`), forwarded to PostHog's capture
 * endpoint so content blockers that drop PostHog's host do not drop it, as the
 * marketing site's `/_t/` rewrite does. Only that one path and only a POST of
 * a bounded JSON body: this is not an open proxy. No cookie or client address
 * goes on; the events ask PostHog not to look up a location.
 */
const POSTHOG_CAPTURE_ORIGIN = "https://us.i.posthog.com";
const ANALYTICS_PATHS = new Set(["/_t/batch/"]);
const ANALYTICS_MAX_BYTES = 64 * 1024;
const ALLOWED_FETCH_MODES = new Set(["cors", "same-origin"]);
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

function isSameOriginBrowserAnalyticsRequest(request, url) {
  const origin = (request.headers.get("Origin") ?? "").trim();
  if (!origin || origin !== url.origin) return false;
  const fetchSite = (request.headers.get("Sec-Fetch-Site") ?? "").trim().toLowerCase();
  if (fetchSite !== "same-origin") return false;
  const fetchMode = (request.headers.get("Sec-Fetch-Mode") ?? "").trim().toLowerCase();
  if (!ALLOWED_FETCH_MODES.has(fetchMode)) return false;
  const contentType = (request.headers.get("Content-Type") ?? "").trim().toLowerCase();
  if (!contentType.startsWith("application/json")) return false;
  return true;
}

async function analyticsResponse(request, url) {
  if (!ANALYTICS_PATHS.has(url.pathname)) return plain(404, "Not found");
  if (request.method !== "POST") return plain(405, "Method not allowed");
  if (!isSameOriginBrowserAnalyticsRequest(request, url)) return plain(403, "Forbidden");
  if (isBotOrScraperRequest(request)) return plain(403, "Forbidden");
  const declared = Number(request.headers.get("Content-Length") ?? "");
  if (Number.isFinite(declared) && declared > ANALYTICS_MAX_BYTES) return plain(413, "Too large");
  const body = await request.arrayBuffer();
  if (body.byteLength > ANALYTICS_MAX_BYTES) return plain(413, "Too large");
  try {
    const upstream = await fetch(`${POSTHOG_CAPTURE_ORIGIN}${url.pathname.slice("/_t".length)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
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

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    if (url.pathname.startsWith("/_t/")) return analyticsResponse(request, url);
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
