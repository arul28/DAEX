import { randomBytes } from "node:crypto";
import http from "node:http";
import { StringDecoder } from "node:string_decoder";

/**
 * Brain-side ephemeral HTTPS/WSS Metro preview proxy + lane AppDrop share state.
 *
 * Key invariants (verified by adversarial audit):
 * - Rewrites loopback addresses (`http://127.0.0.1:<port>`, `127.0.0.1:<port>`)
 *   in Expo manifest responses to the public ephemeral tunnel URL so physical
 *   iPhones running Expo Go fetch bundles, assets, and HMR over HTTPS/WSS
 *   instead of their own loopback interface.
 * - Forces `accept-encoding: identity` upstream so Metro never returns gzipped
 *   bytes without a matching `content-encoding` header.
 * - Tracks every in-flight upstream HTTP `ClientRequest` by `rid` and `token`,
 *   aborting immediately on `expo_http_cancel` or token revocation.
 * - Applies backpressure (`res.pause()`/`res.resume()`) when the control socket
 *   write buffer exceeds `EXPO_CONTROL_HIGH_WATER_BYTES`.
 * - Separates printable non-secret lane availability metadata (`getLaneStatus`)
 *   from controller-only secret preview URLs (`getLanePreviewLinks`).
 */

export const EXPO_METRO_PIPE_KIND = "expo-metro" as const;
const EXPO_TUNNEL_TOKEN_RE = /^[a-f0-9]{32,64}$/i;
const EXPO_HTTP_CHUNK_BYTES = 192 * 1024;
const EXPO_HTTP_MAX_RESPONSE_BYTES = 32 * 1024 * 1024;
const EXPO_HTTP_REQUEST_TIMEOUT_MS = 90_000;
const EXPO_MANIFEST_MAX_REWRITE_BYTES = 2 * 1024 * 1024;
const EXPO_CONTROL_HIGH_WATER_BYTES = 4 * 1024 * 1024;

export type ExpoPreviewTunnelInfo = {
  token: string;
  laneId: string;
  port: number;
  /** Exact Metro server PID bound to this tunnel so stale/replaced servers never leak. */
  metroPid: number | null;
  url: string;
  expUrl: string;
  sdkMajor: number | null;
  projectName: string | null;
  compatibleWithAppStoreExpoGo: boolean | null;
  mismatchReason: string | null;
  openedAt: string;
};

/** Printable, secret-free availability metadata safe for `apple.status`. */
export type LaneExpoPreviewStatus = {
  active: boolean;
  sdkMajor: number | null;
  projectName: string | null;
  compatibleWithAppStoreExpoGo: boolean | null;
  mismatchReason: string | null;
};

export type LaneAppDropShareInfo = {
  shareUrl: string;
  dropId: string;
  appName: string | null;
  version: string | null;
  updatedAt: string;
};

/** Printable, secret-free AppDrop availability metadata safe for `apple.status`. */
export type LaneAppDropShareStatus = {
  available: boolean;
  appName: string | null;
  version: string | null;
  updatedAt: string;
};

export type ExpoHttpControlRequest = {
  t: "expo_http";
  rid: string;
  token: string;
  method: string;
  path: string;
  headers: Record<string, string>;
  body: string | null;
};

export type ExpoHttpCancelRequest = {
  t: "expo_http_cancel";
  rid: string;
};

export type ExpoTunnelChangeEvent = {
  action: "open" | "close";
  token: string;
};

/** How long a public Metro link lives before the host closes it (a new preview or tunnel start opens a fresh one). */
export const EXPO_METRO_TUNNEL_MAX_AGE_MS = 4 * 60 * 60_000;

export type ExpoMetroTunnelHostOptions = {
  /** Returns `{ relayHttpUrl, machineKey }` ONLY when relay is enabled & connected. */
  getRelayEndpoint?: () => { relayHttpUrl: string; machineKey: string } | null;
  now?: () => number;
  /** Override {@link EXPO_METRO_TUNNEL_MAX_AGE_MS} (tests). */
  maxAgeMs?: number;
  logger?: {
    info?: (event: string, meta?: Record<string, unknown>) => void;
    warn?: (event: string, meta?: Record<string, unknown>) => void;
  };
};

export type SendControlFrameFn = (frame: Record<string, unknown>) => { ok: boolean; bufferedAmount: number };

export type TunnelExpoMetroHost = {
  activeTokens(): string[];
  onTokenChange(listener: (event: ExpoTunnelChangeEvent) => void): () => void;
  handleHttp(request: ExpoHttpControlRequest, sendFrame: SendControlFrameFn): Promise<void>;
  cancelHttp(rid: string): void;
  resolveWsTarget(pipePath: string | undefined): { token: string; wsUrl: string } | null;
  clearAllForDisconnect(): void;
};

const ALLOWED_PROXY_HEADERS = new Set([
  "accept",
  "content-type",
  "expo-platform",
  "expo-runtime-version",
  "expo-protocol-version",
  "expo-api-version",
  "expo-sfv-version",
  "expo-expect-signature",
  "if-none-match",
  "if-modified-since",
  "range",
  "user-agent",
]);

function safeSubPath(rawPath: string): string | null {
  if (!rawPath || !rawPath.startsWith("/") || rawPath.startsWith("//") || rawPath.includes("\r") || rawPath.includes("\n")) {
    return null;
  }
  return rawPath;
}

/**
 * Rewrites Metro's loopback URLs (`http://127.0.0.1:<port>`, `127.0.0.1:<port>`,
 * `http://localhost:<port>`, `localhost:<port>`) inside manifest responses so
 * physical iPhones running Expo Go load bundles/assets/HMR through the relay.
 */
export function rewriteExpoManifestLoopback(bodyText: string, port: number, publicBaseUrl: string): string {
  const cleanBase = publicBaseUrl.replace(/\/+$/, "");
  const authority = cleanBase.replace(/^https?:\/\//i, "");
  const wsBase = cleanBase.replace(/^https:\/\//i, "wss://").replace(/^http:\/\//i, "ws://");
  const expBase = cleanBase.replace(/^https:\/\//i, "exps://").replace(/^http:\/\//i, "exp://");
  const mountPath = previewMountPathOf(cleanBase);
  const escapedPort = String(port);
  const rewritten = bodyText
    .replace(new RegExp(`https?://(?:127\\.0\\.0\\.1|localhost):${escapedPort}(?=[/"'\\\\\\s,}]|$)`, "gi"), cleanBase)
    .replace(new RegExp(`wss?://(?:127\\.0\\.0\\.1|localhost):${escapedPort}(?=[/"'\\\\\\s,}]|$)`, "gi"), wsBase)
    .replace(new RegExp(`exps?://(?:127\\.0\\.0\\.1|localhost):${escapedPort}(?=[/"'\\\\\\s,}]|$)`, "gi"), expBase)
    .replace(new RegExp(`(?:127\\.0\\.0\\.1|localhost):${escapedPort}(?=[/"'\\\\\\s,}]|$)`, "gi"), authority);
  return mountPath ? rewriteExpoBundleAssetPaths(rewritten, mountPath) : rewritten;
}

function previewMountPathOf(publicBaseUrl: string): string {
  try {
    return new URL(publicBaseUrl).pathname.replace(/\/+$/, "");
  } catch {
    return "";
  }
}

/**
 * Rewrites Metro's `httpServerLocation:"/assets..."` strings so React Native's
 * `AssetSourceResolver` (which extracts only the origin from `bundleUrl`) keeps
 * bundled development asset requests under the preview mount path `/e/<mk>/<token>`.
 * Idempotent: once prefixed with `mountPath` (`/e/...`), it no longer starts with `/assets`.
 */
export function rewriteExpoBundleAssetPaths(chunkText: string, mountPath: string): string {
  if (!mountPath || !mountPath.startsWith("/")) return chunkText;
  return chunkText.replace(
    /((?:"httpServerLocation"|'httpServerLocation'|httpServerLocation)\s*:\s*["'])\/assets(?=[/"'])/g,
    `$1${mountPath}/assets`,
  );
}

function shouldRewriteBundleResponse(reqPath: string, contentType: string): boolean {
  const pathOnly = (reqPath.split("?")[0] ?? "/").toLowerCase();
  const lowerCt = contentType.toLowerCase();
  return (pathOnly.endsWith(".bundle") || pathOnly.endsWith(".js")) && lowerCt.includes("javascript");
}

function shouldRewriteManifestResponse(reqPath: string, contentType: string): boolean {
  const pathOnly = reqPath.split("?")[0] ?? "/";
  const lowerCt = contentType.toLowerCase();
  const isManifestRoute = pathOnly === "/" || pathOnly === "/manifest" || pathOnly.startsWith("/_expo/");
  return isManifestRoute && (lowerCt.includes("json") || lowerCt.includes("multipart/mixed"));
}

export function createExpoMetroTunnelHost(options: ExpoMetroTunnelHostOptions = {}) {
  const byToken = new Map<string, ExpoPreviewTunnelInfo>();
  const tokenByLane = new Map<string, string>();
  const appDropByLane = new Map<string, LaneAppDropShareInfo>();
  const listeners = new Set<(event: ExpoTunnelChangeEvent) => void>();
  const inFlightHttp = new Map<string, { token: string; abort: () => void }>();
  const now = options.now ?? Date.now;
  const maxAgeMs = options.maxAgeMs ?? EXPO_METRO_TUNNEL_MAX_AGE_MS;
  /** When each token stops working, and the timer that closes it then (unref'd: it never keeps the process up). */
  const expiryByToken = new Map<string, { at: number; timer: ReturnType<typeof setTimeout> }>();
  let relayEndpointProvider = options.getRelayEndpoint ?? null;

  /** Closes every tunnel past its expiry; the timers do this too, this covers a late or skipped timer. */
  function sweepExpired(): void {
    const at = now();
    for (const [token, expiry] of [...expiryByToken]) {
      if (expiry.at <= at) closeToken(token);
    }
  }

  const emit = (event: ExpoTunnelChangeEvent): void => {
    for (const listener of listeners) {
      try {
        listener(event);
      } catch {
        // Isolate listener failures.
      }
    }
  };

  function abortHttpForToken(token: string): void {
    const normalized = token.toLowerCase();
    for (const [rid, active] of [...inFlightHttp.entries()]) {
      if (active.token === normalized) {
        inFlightHttp.delete(rid);
        active.abort();
      }
    }
  }

  function closeToken(token: string): boolean {
    const normalized = token.trim().toLowerCase();
    const existing = byToken.get(normalized);
    if (!existing) return false;
    byToken.delete(normalized);
    const expiry = expiryByToken.get(normalized);
    if (expiry) {
      clearTimeout(expiry.timer);
      expiryByToken.delete(normalized);
    }
    if (tokenByLane.get(existing.laneId) === normalized) {
      tokenByLane.delete(existing.laneId);
    }
    abortHttpForToken(normalized);
    emit({ action: "close", token: normalized });
    return true;
  }

  function closeLane(laneId: string): boolean {
    const token = tokenByLane.get(laneId);
    return token ? closeToken(token) : false;
  }

  function closeLaneIfPid(laneId: string, pid: number): boolean {
    const token = tokenByLane.get(laneId);
    if (!token) return false;
    const entry = byToken.get(token);
    if (!entry) return false;
    if (entry.metroPid !== null && entry.metroPid !== pid) return false;
    return closeToken(token);
  }

  function closeAll(): void {
    for (const token of [...byToken.keys()]) closeToken(token);
  }

  function clearAllForDisconnect(): void {
    closeAll();
    appDropByLane.clear();
  }

  function clearLaneAppDropShare(laneId: string): void {
    appDropByLane.delete(laneId);
  }

  function openTunnel(args: {
    laneId: string;
    port: number;
    metroPid?: number | null;
    sdkMajor?: number | null;
    projectName?: string | null;
    compatibleWithAppStoreExpoGo?: boolean | null;
    mismatchReason?: string | null;
    relayHttpUrl?: string | null;
    machineKey?: string | null;
  }): ExpoPreviewTunnelInfo | null {
    if (!Number.isInteger(args.port) || args.port < 1 || args.port > 65535) return null;
    const endpoint = args.relayHttpUrl && args.machineKey
      ? { relayHttpUrl: args.relayHttpUrl, machineKey: args.machineKey }
      : relayEndpointProvider?.() ?? null;
    if (!endpoint?.relayHttpUrl || !endpoint.machineKey) return null;

    closeLane(args.laneId);

    const token = randomBytes(16).toString("hex");
    const baseOrigin = endpoint.relayHttpUrl.replace(/\/+$/, "");
    const httpsUrl = `${baseOrigin}/e/${encodeURIComponent(endpoint.machineKey)}/${token}`;
    const expUrl = httpsUrl.replace(/^https:\/\//i, "exps://").replace(/^http:\/\//i, "exp://");

    const info: ExpoPreviewTunnelInfo = {
      token,
      laneId: args.laneId,
      port: args.port,
      metroPid: args.metroPid ?? null,
      url: httpsUrl,
      expUrl,
      sdkMajor: args.sdkMajor ?? null,
      projectName: args.projectName ?? null,
      compatibleWithAppStoreExpoGo: args.compatibleWithAppStoreExpoGo ?? null,
      mismatchReason: args.mismatchReason ?? null,
      openedAt: new Date(now()).toISOString(),
    };
    byToken.set(token, info);
    tokenByLane.set(args.laneId, token);
    const timer = setTimeout(() => {
      if (closeToken(token)) options.logger?.info?.("expo_metro_tunnel.expired", { laneId: args.laneId });
    }, maxAgeMs);
    timer.unref?.();
    expiryByToken.set(token, { at: now() + maxAgeMs, timer });
    emit({ action: "open", token });
    options.logger?.info?.("expo_metro_tunnel.opened", { laneId: args.laneId, port: args.port });
    return info;
  }

  /** Printable, secret-free availability metadata for `apple.status`. */
  function getLanePreviewStatus(laneId: string): LaneExpoPreviewStatus | null {
    sweepExpired();
    const token = tokenByLane.get(laneId);
    if (!token) return null;
    const info = byToken.get(token);
    if (!info) return null;
    return {
      active: true,
      sdkMajor: info.sdkMajor,
      projectName: info.projectName,
      compatibleWithAppStoreExpoGo: info.compatibleWithAppStoreExpoGo,
      mismatchReason: info.mismatchReason,
    };
  }

  /** Which Metro the lane's live link serves (no URL, no token), so a repeat request keeps the same link. */
  function getLaneTunnelTarget(laneId: string): { port: number; metroPid: number | null } | null {
    sweepExpired();
    const token = tokenByLane.get(laneId);
    const info = token ? byToken.get(token) : undefined;
    return info ? { port: info.port, metroPid: info.metroPid } : null;
  }

  /** Controller-only helper returning actual preview / AppDrop URLs when the user taps Open. */
  function getLanePreviewLinks(laneId: string): {
    expUrl: string | null;
    tunnelUrl: string | null;
    shareUrl: string | null;
  } {
    sweepExpired();
    const token = tokenByLane.get(laneId);
    const info = token ? byToken.get(token) : undefined;
    const share = appDropByLane.get(laneId);
    return {
      expUrl: info?.expUrl ?? null,
      tunnelUrl: info?.url ?? null,
      shareUrl: share?.shareUrl ?? null,
    };
  }

  function setLaneAppDropShare(laneId: string, share: LaneAppDropShareInfo): void {
    appDropByLane.set(laneId, share);
  }

  /** Printable, secret-free AppDrop availability metadata for `apple.status`. */
  function getLaneAppDropShareStatus(laneId: string): LaneAppDropShareStatus | null {
    const share = appDropByLane.get(laneId);
    if (!share) return null;
    return {
      available: true,
      appName: share.appName,
      version: share.version,
      updatedAt: share.updatedAt,
    };
  }

  function resolveWsTarget(pipePath: string | undefined): { token: string; wsUrl: string } | null {
    sweepExpired();
    if (typeof pipePath !== "string" || !pipePath.startsWith("/")) return null;
    const secondSlash = pipePath.indexOf("/", 1);
    const token = (secondSlash < 0 ? pipePath.slice(1) : pipePath.slice(1, secondSlash)).toLowerCase();
    if (!EXPO_TUNNEL_TOKEN_RE.test(token)) return null;
    const entry = byToken.get(token);
    if (!entry) return null;
    const rawSub = secondSlash < 0 ? "/" : pipePath.slice(secondSlash);
    const sub = safeSubPath(rawSub);
    if (!sub) return null;
    return { token, wsUrl: `ws://127.0.0.1:${entry.port}${sub}` };
  }

  function cancelHttp(rid: string): void {
    const active = inFlightHttp.get(rid);
    if (!active) return;
    inFlightHttp.delete(rid);
    active.abort();
  }

  async function handleHttp(
    request: ExpoHttpControlRequest,
    sendFrame: SendControlFrameFn,
  ): Promise<void> {
    sweepExpired();
    const normalizedToken = request.token.toLowerCase();
    const entry = byToken.get(normalizedToken);
    if (!entry) {
      sendFrame({ t: "expo_http_err", rid: request.rid, status: 404, message: "Expo preview tunnel not active." });
      return;
    }
    const subPath = safeSubPath(request.path);
    if (!subPath) {
      sendFrame({ t: "expo_http_err", rid: request.rid, status: 400, message: "Invalid request path." });
      return;
    }

    const proxyHeaders: Record<string, string> = {};
    for (const [k, v] of Object.entries(request.headers)) {
      const lower = k.toLowerCase();
      if (ALLOWED_PROXY_HEADERS.has(lower)) proxyHeaders[lower] = v;
    }
    proxyHeaders.host = `127.0.0.1:${entry.port}`;
    // Force identity encoding so Metro never returns gzipped bytes that lose content-encoding.
    proxyHeaders["accept-encoding"] = "identity";

    await new Promise<void>((resolve) => {
      let settled = false;
      let activeRes: http.IncomingMessage | null = null;
      let clearResumeTimer: (() => void) | null = null;
      const done = (): void => {
        if (!settled) {
          settled = true;
          clearResumeTimer?.();
          clearResumeTimer = null;
          inFlightHttp.delete(request.rid);
          resolve();
        }
      };

      const req = http.request(
        {
          hostname: "127.0.0.1",
          port: entry.port,
          method: request.method,
          path: subPath,
          headers: proxyHeaders,
          timeout: EXPO_HTTP_REQUEST_TIMEOUT_MS,
        },
        (res) => {
          activeRes = res;
          const outHeaders: Record<string, string> = {};
          for (const [k, v] of Object.entries(res.headers)) {
            if (typeof v === "string") outHeaders[k.toLowerCase()] = v;
            else if (Array.isArray(v) && v.length > 0) outHeaders[k.toLowerCase()] = v.join(", ");
          }
          const status = res.statusCode ?? 502;
          const contentType = outHeaders["content-type"] ?? "";
          const isHead = request.method === "HEAD" || status === 204 || status === 304;

          // Manifest routes buffer up to 2 MiB so we can rewrite loopback host URLs to the public tunnel URL.
          if (!isHead && shouldRewriteManifestResponse(subPath, contentType)) {
            const chunks: Buffer[] = [];
            let manifestBytes = 0;
            res.on("data", (chunk: Buffer) => {
              manifestBytes += chunk.length;
              if (manifestBytes > EXPO_MANIFEST_MAX_REWRITE_BYTES) {
                res.destroy();
                sendFrame({ t: "expo_http_err", rid: request.rid, status: 502, message: "Expo manifest exceeded 2 MiB limit." });
                done();
                return;
              }
              chunks.push(chunk);
            });
            res.on("end", () => {
              if (settled) return;
              const rewritten = Buffer.from(
                rewriteExpoManifestLoopback(Buffer.concat(chunks).toString("utf8"), entry.port, entry.url),
                "utf8",
              );
              outHeaders["content-length"] = String(rewritten.length);
              if (!sendFrame({ t: "expo_http_head", rid: request.rid, status, headers: outHeaders }).ok) {
                done();
                return;
              }
              for (let offset = 0; offset < rewritten.length; offset += EXPO_HTTP_CHUNK_BYTES) {
                const part = rewritten.subarray(offset, Math.min(rewritten.length, offset + EXPO_HTTP_CHUNK_BYTES));
                if (!sendFrame({ t: "expo_http_chunk", rid: request.rid, data: part.toString("base64") }).ok) {
                  done();
                  return;
                }
              }
              sendFrame({ t: "expo_http_end", rid: request.rid });
              done();
            });
            res.on("error", (err) => {
              sendFrame({ t: "expo_http_err", rid: request.rid, status: 502, message: err.message });
              done();
            });
            return;
          }

          const mountPath = previewMountPathOf(entry.url);
          const rewriteBundleAssets = !isHead && Boolean(mountPath) && shouldRewriteBundleResponse(subPath, contentType);
          if (rewriteBundleAssets) {
            // Byte length grows when prefixing `httpServerLocation` with the preview mount path.
            delete outHeaders["content-length"];
          }

          if (!sendFrame({ t: "expo_http_head", rid: request.rid, status, headers: outHeaders, ...(isHead ? { empty: true } : {}) }).ok) {
            res.destroy();
            done();
            return;
          }
          if (isHead) {
            res.resume();
            done();
            return;
          }

          let totalBytes = 0;
          let resumeTimer: ReturnType<typeof setTimeout> | null = null;
          const clearResume = (): void => {
            if (resumeTimer) {
              clearTimeout(resumeTimer);
              resumeTimer = null;
            }
          };
          clearResumeTimer = clearResume;

          const sendBufferChunks = (buf: Buffer): boolean => {
            for (let offset = 0; offset < buf.length; offset += EXPO_HTTP_CHUNK_BYTES) {
              const part = buf.subarray(offset, Math.min(buf.length, offset + EXPO_HTTP_CHUNK_BYTES));
              const sent = sendFrame({ t: "expo_http_chunk", rid: request.rid, data: part.toString("base64") });
              if (!sent.ok) {
                clearResume();
                res.destroy();
                done();
                return false;
              }
              // Backpressure: pause Metro stream briefly when control socket buffer builds up.
              if (sent.bufferedAmount > EXPO_CONTROL_HIGH_WATER_BYTES && !res.isPaused()) {
                res.pause();
                clearResume();
                resumeTimer = setTimeout(() => {
                  resumeTimer = null;
                  if (!settled) res.resume();
                }, 40);
                resumeTimer.unref?.();
              }
            }
            return true;
          };

          const bundleDecoder = rewriteBundleAssets ? new StringDecoder("utf8") : null;
          let bundleCarry = "";
          const BUNDLE_CARRY_CHARS = 48;

          res.on("data", (chunk: Buffer) => {
            if (settled) return;
            totalBytes += chunk.length;
            if (totalBytes > EXPO_HTTP_MAX_RESPONSE_BYTES) {
              clearResume();
              res.destroy();
              sendFrame({ t: "expo_http_err", rid: request.rid, status: 502, message: "Metro response exceeded 32 MiB limit." });
              done();
              return;
            }
            if (bundleDecoder) {
              const rewritten = rewriteExpoBundleAssetPaths(bundleCarry + bundleDecoder.write(chunk), mountPath);
              if (rewritten.length <= BUNDLE_CARRY_CHARS) {
                bundleCarry = rewritten;
                return;
              }
              let cut = rewritten.length - BUNDLE_CARRY_CHARS;
              // Never split a UTF-16 surrogate pair (emoji / supplementary char) across chunks.
              if (cut > 0) {
                const prevCode = rewritten.charCodeAt(cut - 1);
                if (prevCode >= 0xd800 && prevCode <= 0xdbff) cut -= 1;
              }
              if (cut <= 0) {
                bundleCarry = rewritten;
                return;
              }
              const emitText = rewritten.slice(0, cut);
              bundleCarry = rewritten.slice(cut);
              sendBufferChunks(Buffer.from(emitText, "utf8"));
              return;
            }
            sendBufferChunks(chunk);
          });
          res.on("end", () => {
            clearResume();
            if (!settled) {
              if (bundleDecoder) {
                const tail = rewriteExpoBundleAssetPaths(bundleCarry + bundleDecoder.end(), mountPath);
                bundleCarry = "";
                if (tail.length > 0 && !sendBufferChunks(Buffer.from(tail, "utf8"))) return;
              }
              sendFrame({ t: "expo_http_end", rid: request.rid });
            }
            done();
          });
          res.on("error", (err) => {
            clearResume();
            if (!settled) sendFrame({ t: "expo_http_err", rid: request.rid, status: 502, message: err.message });
            done();
          });
        },
      );

      inFlightHttp.set(request.rid, {
        token: normalizedToken,
        abort: () => {
          req.destroy();
          activeRes?.destroy();
          done();
        },
      });

      req.on("timeout", () => {
        req.destroy(new Error("Metro request timed out"));
      });
      req.on("error", (err) => {
        if (!settled) sendFrame({ t: "expo_http_err", rid: request.rid, status: 502, message: err.message });
        done();
      });

      if (request.body && request.method === "POST") {
        req.write(request.body);
      }
      req.end();
    });
  }

  const tunnelHost: TunnelExpoMetroHost = {
    activeTokens: () => {
      sweepExpired();
      return [...byToken.keys()];
    },
    onTokenChange: (listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    handleHttp,
    cancelHttp,
    resolveWsTarget,
    clearAllForDisconnect,
  };

  return {
    tunnelHost,
    attachRelayEndpoint: (provider: (() => { relayHttpUrl: string; machineKey: string } | null) | null): void => {
      relayEndpointProvider = provider;
    },
    openTunnel,
    closeToken,
    closeLane,
    closeLaneIfPid,
    closeAll,
    getLanePreviewStatus,
    getLaneTunnelTarget,
    getLanePreviewLinks,
    setLaneAppDropShare,
    clearLaneAppDropShare,
    getLaneAppDropShareStatus,
    dispose: clearAllForDisconnect,
  };
}

export type ExpoMetroTunnelHost = ReturnType<typeof createExpoMetroTunnelHost>;

let sharedExpoMetroTunnelHost: ExpoMetroTunnelHost | null = null;

/** Machine-wide shared Expo Metro preview tunnel & AppDrop lane state singleton. */
export function getSharedExpoMetroTunnelHost(): ExpoMetroTunnelHost {
  sharedExpoMetroTunnelHost ??= createExpoMetroTunnelHost();
  return sharedExpoMetroTunnelHost;
}
