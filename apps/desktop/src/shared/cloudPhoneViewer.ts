/**
 * The DAEX Cloud iPhone's view link, read the same way by the main process,
 * the desktop page's policy (`rendererCsp.ts`) and the tools pane.
 *
 * Two kinds of page show a phone: NoMac's own control page, and DAEX's viewer
 * page (`phoneViewerPage.ts`) for a phone streamed over WebRTC, whose `#` part
 * names the stream (`whep`), the input socket (`ws`), the screen's size in
 * points (`w`, `h`) and the ICE servers (`ice`). The desktop plays that second
 * kind itself. Every part of a link is a credential: nothing here logs, throws
 * with, or returns an error that carries one.
 */

import { CLOUD_PATHS } from "../../../account-directory/src/cloud/contract";
import { DEFAULT_ADE_ACCOUNT_DIRECTORY_URL, DEVELOPMENT_ADE_ACCOUNT_DIRECTORY_URL } from "./accountDirectory";
import { isLoopbackHost } from "./passwordFillTarget";

/** NoMac's control pages. Everything else on its site is refused. */
const NOMAC_VIEW_PREFIX = "https://nomac.app/simulator-use/view/";
const NOMAC_HOST = "nomac.app";

const DAEX_VIEWER_ORIGINS = new Set(
  [DEFAULT_ADE_ACCOUNT_DIRECTORY_URL, DEVELOPMENT_ADE_ACCOUNT_DIRECTORY_URL].map((raw) => new URL(raw).origin),
);

/**
 * Where a directly played phone may connect. Taken from the policy the
 * provider serves its own player with (`app.revyl.ai`, read 2026-12-28): the
 * video is Cloudflare Stream's WHEP, which answers any origin
 * (`Access-Control-Allow-Origin: *`), and the input socket is one of the
 * provider's workers, a host that differs per phone. A link that names any
 * other host is never opened from the desktop's own page: it plays in the
 * isolated viewer page instead (`cloudPhoneViewHost.ts`).
 */
const STREAM_HOST_SUFFIXES = [".revyl.ai", ".cloudflarestream.com"] as const;
/** Revyl's static Cloudflare Workers WHEP bridge (exact host only — never wildcard `*.workers.dev`). */
const STREAM_EXACT_HOSTS = ["revyl-realtime-bridge.revyl.workers.dev"] as const;
const CONTROL_HOST_SUFFIXES = [".revyl.ai"] as const;

/** The same hosts as `connect-src` sources for the desktop's page policy. */
export const CLOUD_PHONE_CONNECT_SOURCES: readonly string[] = [
  ...STREAM_HOST_SUFFIXES.map((suffix) => `https://*${suffix}`),
  ...STREAM_EXACT_HOSTS.map((host) => `https://${host}`),
  ...CONTROL_HOST_SUFFIXES.map((suffix) => `wss://*${suffix}`),
];

export type CloudPhonePoints = { width: number; height: number };

/** A phone the desktop plays itself. Every field but `points` is a credential. */
export type CloudPhoneDirectLink = {
  whep: string;
  /** Null: the link only watches. */
  control: string | null;
  /** The phone's screen in points, when the link says it. Input is in these. */
  points: CloudPhonePoints | null;
  iceServers: RTCIceServer[];
};

function parseUrl(raw: string | null | undefined): URL | null {
  if (typeof raw !== "string" || !raw.trim()) return null;
  try {
    return new URL(raw.trim());
  } catch {
    return null;
  }
}

/** DAEX's viewer page on DAEX's account server (`allowLoopback`: or a local one, in a development build). */
export function isDaexPhoneViewerPage(url: URL, options: { allowLoopback: boolean }): boolean {
  if (url.pathname !== CLOUD_PATHS.phoneViewer || url.username || url.password) return false;
  if (url.protocol === "https:" && DAEX_VIEWER_ORIGINS.has(url.origin)) return true;
  return options.allowLoopback && url.protocol === "http:" && isLoopbackHost(url.hostname);
}

/** The view link, normalized, or null when it is anything but a phone's page. Never log the result. */
export function readCloudPhoneViewUrl(raw: unknown, options: { allowLoopback: boolean }): string | null {
  const url = typeof raw === "string" ? parseUrl(raw) : null;
  if (!url) return null;
  if (isDaexPhoneViewerPage(url, options)) return url.toString();
  if (url.username || url.password || url.port) return null;
  return url.toString().startsWith(NOMAC_VIEW_PREFIX) ? url.toString() : null;
}

/** A page a phone's view may navigate to: NoMac's site, or DAEX's viewer page. */
export function isCloudPhonePage(raw: string, options: { allowLoopback: boolean }): boolean {
  const url = parseUrl(raw);
  if (!url) return false;
  return (url.protocol === "https:" && url.hostname === NOMAC_HOST && !url.port && !url.username && !url.password)
    || isDaexPhoneViewerPage(url, options);
}

function connectUrl(
  raw: string | null,
  secure: "https:" | "wss:",
  suffixes: readonly string[],
  allowLoopback: boolean,
  exactHosts: readonly string[] = [],
): string | null {
  const url = parseUrl(raw);
  if (!url || url.username || url.password) return null;
  if (url.protocol === secure) {
    const allowed = exactHosts.includes(url.hostname) || suffixes.some((suffix) => url.hostname.endsWith(suffix));
    return !url.port && allowed ? url.toString() : null;
  }
  const plain = secure === "https:" ? "http:" : "ws:";
  return allowLoopback && url.protocol === plain && isLoopbackHost(url.hostname) ? url.toString() : null;
}

function readPoints(params: URLSearchParams): CloudPhonePoints | null {
  const width = Number(params.get("w"));
  const height = Number(params.get("h"));
  return width >= 100 && width <= 4_000 && height >= 100 && height <= 4_000 ? { width, height } : null;
}

const MAX_ICE_SERVERS = 16;

/** The link's ICE servers. One the browser would refuse is left out: a bad entry makes `RTCPeerConnection` throw. */
function readIceServers(raw: string | null): RTCIceServer[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw ?? "[]");
  } catch {
    return [];
  }
  if (!Array.isArray(parsed)) return [];
  const servers: RTCIceServer[] = [];
  for (const entry of parsed.slice(0, MAX_ICE_SERVERS)) {
    if (!entry || typeof entry !== "object") continue;
    const { urls, username, credential } = entry as Record<string, unknown>;
    const valid = (Array.isArray(urls) ? urls : [urls])
      .filter((url): url is string => typeof url === "string" && /^(?:stun|turn)s?:/i.test(url));
    if (valid.length === 0) continue;
    const signedIn = typeof username === "string" && typeof credential === "string";
    if (!signedIn && valid.some((url) => /^turns?:/i.test(url))) continue;
    servers.push({ urls: valid, ...(signedIn ? { username, credential } : {}) });
  }
  return servers;
}

/**
 * The link as a phone the desktop's own page can play, or null when it is not
 * one: NoMac's page, no stream in it, or a host outside
 * `CLOUD_PHONE_CONNECT_SOURCES`. An input socket on another host also makes it
 * null, not watch only: the viewer page can still drive that phone.
 */
export function readCloudPhoneDirectLink(raw: string, options: { allowLoopback: boolean }): CloudPhoneDirectLink | null {
  const url = parseUrl(raw);
  if (!url || !isDaexPhoneViewerPage(url, options)) return null;
  const params = new URLSearchParams(url.hash.slice(1));
  const whep = connectUrl(params.get("whep"), "https:", STREAM_HOST_SUFFIXES, options.allowLoopback, STREAM_EXACT_HOSTS);
  if (!whep) return null;
  const rawControl = params.get("ws");
  const control = connectUrl(rawControl, "wss:", CONTROL_HOST_SUFFIXES, options.allowLoopback);
  if (rawControl && !control) return null;
  return { whep, control, points: readPoints(params), iceServers: readIceServers(params.get("ice")) };
}
