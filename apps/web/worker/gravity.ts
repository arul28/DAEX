/**
 * The Gravity Pixel's first-party path: `/gr/<path>` on this site goes to
 * `https://api.trygravity.com/proxy/<path>`, as Gravity's docs show for a
 * Cloudflare Worker (advertisers/pixel, "Add a forwarding rule"). The Pixel
 * itself loads only where `src/lib/gravityPixel.ts` allows it.
 *
 * Differences from Gravity's example, on purpose: this site's own cookies and
 * credentials never go to Gravity, and Gravity can set none of them: only the
 * Pixel's own cookies (named `_gr…`) cross, either way. Redirects come back to
 * the browser instead of being followed, and nothing is cached. The
 * visitor's address goes as `X-Forwarded-For`, which Gravity uses to match
 * the visit to its ad click. Nothing is forwarded for a browser that sends
 * Global Privacy Control or carries the site's `daex_gr_off` cookie.
 */

const GRAVITY_PROXY = "https://api.trygravity.com/proxy/";
/** Request headers that describe this site's visitor session, not the Pixel's. */
const DROPPED_HEADERS = ["host", "cookie", "authorization", "referer", "forwarded", "x-forwarded-for", "x-real-ip"];

function gravityCookies(cookieHeader: string | null): string | null {
  if (!cookieHeader) return null;
  const kept = cookieHeader
    .split(";")
    .map((part) => part.trim())
    .filter((part) => /^_gr[A-Za-z0-9_-]*=/.test(part));
  return kept.length > 0 ? kept.join("; ") : null;
}

/** Set by the site when the person turns analytics off (`GRAVITY_OFF_COOKIE` in `src/lib/gravityPixel.ts`). */
const OFF_COOKIE = /(?:^|;\s*)daex_gr_off=1(?:;|$)/;

export async function gravityPixelProxy(request: Request, url: URL): Promise<Response> {
  // The person said no (analytics off on /privacy, or Global Privacy Control): a Pixel still
  // running on an open page sends nothing more to Gravity.
  if (request.headers.get("Sec-GPC") === "1" || OFF_COOKIE.test(request.headers.get("cookie") ?? "")) {
    return new Response(null, { status: 204, headers: { "Cache-Control": "no-store" } });
  }
  const rest = url.pathname.slice("/gr/".length);
  // No way back out of Gravity's proxy path (`/gr/../x` is already resolved by URL, encoded dots are not).
  if (/(^|\/)(\.|%2e){1,2}(\/|$)/i.test(rest)) return new Response("Not Found", { status: 404 });
  const target = new URL(GRAVITY_PROXY + rest + url.search);
  if (target.origin !== new URL(GRAVITY_PROXY).origin || !target.pathname.startsWith("/proxy/")) {
    return new Response("Not Found", { status: 404 });
  }
  const headers = new Headers(request.headers);
  for (const name of DROPPED_HEADERS) headers.delete(name);
  const cookies = gravityCookies(request.headers.get("cookie"));
  if (cookies) headers.set("Cookie", cookies);
  const ip = request.headers.get("CF-Connecting-IP");
  if (ip) headers.set("X-Forwarded-For", ip);
  headers.set("X-Forwarded-Host", url.host);
  headers.set("X-Forwarded-Proto", url.protocol.slice(0, -1));
  const bodyAllowed = request.method !== "GET" && request.method !== "HEAD";
  const upstream = await fetch(target, {
    method: request.method,
    headers,
    body: bodyAllowed ? request.body : undefined,
    redirect: "manual",
  });
  const response = new Response(upstream.body, upstream);
  response.headers.delete("set-cookie");
  for (const cookie of upstream.headers.getSetCookie()) {
    if (/^_gr[A-Za-z0-9_-]*=/.test(cookie.trim())) response.headers.append("Set-Cookie", cookie);
  }
  response.headers.set("Cache-Control", "no-store");
  return response;
}
