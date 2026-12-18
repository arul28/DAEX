import device from "../api/device.ts";
import download from "../api/download.ts";
import install from "../api/install.ts";
import open from "../api/open.ts";
import region from "../api/region.ts";
import { FALLBACK_CACHE_CONTROL } from "../api/releaseAssets.ts";
import { staticFile, type Assets } from "./assets.ts";
import { gravityPixelProxy } from "./gravity.ts";

const PAGES = new Set([
  "/pricing", "/ios", "/desktop", "/web", "/cloud", "/ios-apps", "/models", "/scouts", "/testing", "/prs",
]);
const SHORTCUTS = new Set(["/welcome", "/quickstart", "/key-concepts", "/changelog", "/lanes/overview", "/sdk/overview"]);
const SITE = "https://daex.dev";
const DOCS = "https://ade-ac1c6011.mintlify.dev";

function downloadSegment(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    // Invalid escapes should miss the release allowlist like any unknown slug.
    return value;
  }
}

function redirect(location: string, status: number): Response {
  // Even a 301 on the old root depends on the browser's current sign-in state.
  return new Response(null, { status, headers: { Location: location, "Cache-Control": "no-store" } });
}

function redirectOldSite(url: URL, request: Request): boolean {
  if (url.hostname !== "ade-app.dev" && url.hostname !== "www.ade-app.dev") return false;
  const path = url.pathname;
  if (path === "/") {
    return url.searchParams.get("from") !== "daex.dev"
      && !/(?:^|;\s*)ade_signed_in=1(?:;|$)/.test(request.headers.get("cookie") ?? "");
  }
  if (/^\/docs\/changelog\/v[^/]+$/.test(path)) return true;
  return !path.includes(".") && !/^\/(open|pair|device|invite|link-status|download|api|_t|gr)(\/|$)/.test(path);
}

async function proxy(request: Request, url: URL, origin: string, path: string): Promise<Response> {
  const upstream = new URL(origin);
  upstream.pathname = path;
  upstream.search = url.search;
  // The browser owns analytics. Stream its request without forwarding site credentials.
  const headers = new Headers(request.headers);
  for (const name of ["host", "cookie", "authorization", "referer", "forwarded"]) headers.delete(name);
  headers.set("X-Forwarded-Host", url.host);
  headers.set("X-Forwarded-Proto", url.protocol.slice(0, -1));
  const response = await fetch(upstream, {
    method: request.method, headers, body: request.body, redirect: "manual",
  });
  const result = new Response(response.body, response);
  result.headers.delete("set-cookie");
  const location = result.headers.get("location");
  if (location) {
    const next = new URL(location, upstream);
    if (next.origin === origin) {
      const prefix = origin === DOCS ? "" : "/_t";
      result.headers.set("Location", url.origin + prefix + next.pathname + next.search + next.hash);
    }
  }
  return result;
}

async function route(request: Request, env: { ASSETS: Assets }, url: URL): Promise<Response> {
  const { pathname: path, search, searchParams } = url;
  if (url.hostname === "www.daex.dev") return redirect(SITE + path + search, 308);
  if (redirectOldSite(url, request)) return redirect(SITE + path + search, 301);

  if (path === "/docs/") return redirect("/docs/welcome" + search, 307);
  if (SHORTCUTS.has(path)) return redirect("/docs" + path + search, 307);
  if (path.startsWith("/_t/")) {
    const host = /^\/_t\/(static|array)\//.test(path) ? "https://us-assets.i.posthog.com" : "https://us.i.posthog.com";
    return proxy(request, url, host, path.slice(3));
  }
  if (path.startsWith("/gr/")) return gravityPixelProxy(request, url);
  if (path === "/docs" || path.startsWith("/docs/")) return proxy(request, url, DOCS, path);
  if (path.startsWith("/media/current/")) return proxy(request, url, DOCS, "/docs" + path);

  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response("Method Not Allowed", {
      status: 405, headers: { Allow: "GET, HEAD", "Cache-Control": FALLBACK_CACHE_CONTROL },
    });
  }

  if (path === "/open" || path === "/api/open") return open(request, env.ASSETS);
  if (path === "/device" || path === "/api/device") return device(url);
  if (path === "/api/region") return region(request);
  if (path === "/install.sh") return install("sh");
  if (path === "/install.ps1") return install("ps1");
  if (path === "/api/install") return install(searchParams.get("script") ?? undefined);
  const brain = path.match(/^\/download\/brain\/([^/]+)$/);
  if (brain) return download({ kind: "brain", target: downloadSegment(brain[1]) });
  const app = path.match(/^\/download\/([^/]+)$/);
  if (app) return download({ kind: "app", slug: downloadSegment(app[1]) });
  if (path === "/api/download") {
    return download({
      kind: searchParams.get("kind") ?? "",
      slug: searchParams.get("slug") ?? undefined,
      target: searchParams.get("target") ?? undefined,
    });
  }

  if (path.includes(".")) return staticFile(request, path, env.ASSETS);

  // html_handling=none keeps internal .html fetches from redirecting back here.
  const route = path.replace(/\/$/, "");
  if (path === "/demo") return redirect("/demo/" + search, 308);
  if (path === "/") url.pathname = "/index.html";
  else if (route === "/pair" || route === "/demo") url.pathname = route + "/index.html";
  else url.pathname = PAGES.has(route) ? route + ".html" : "/spa.html";
  return env.ASSETS.fetch(new Request(url, request));
}

// _headers covers files served directly. Apply the same policy to generated
// responses, with stricter isolation for links that may contain pairing data.
export default {
  async fetch(request: Request, env: { ASSETS: Assets }): Promise<Response> {
    const url = new URL(request.url);
    const isolated = /^\/(?:(?:api\/)?(?:open|device)|pair|invite)(?:\/|$)/.test(url.pathname);
    const upstream = await route(request, env, url);
    const response = new Response(upstream.body, upstream);
    const { headers } = response;
    headers.set("X-Content-Type-Options", "nosniff");
    headers.set("Strict-Transport-Security", "max-age=63072000; includeSubDomains");
    headers.set("Permissions-Policy", "camera=(), microphone=(), geolocation=()");
    if (isolated) headers.set("Referrer-Policy", "no-referrer");
    else if (!headers.has("Referrer-Policy")) headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
    headers.set("X-Frame-Options", isolated ? "DENY" : "SAMEORIGIN");
    if (isolated || !headers.has("Content-Security-Policy")) {
      headers.set("Content-Security-Policy", isolated ? "frame-ancestors 'none'" : "frame-ancestors 'self'");
    }
    return response;
  },
};
