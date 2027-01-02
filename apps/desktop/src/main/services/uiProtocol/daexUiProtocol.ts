import fs from "node:fs";
import { promises as fsp } from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import type { Protocol } from "electron";

import { captureError, captureProblem } from "../../../shared/sentry/capture";
import { scrubFreeTextThenCut } from "../../../shared/sentry/scrub";
import { parseRangeHeader, resolveByteRange } from "../computerUse/artifactStreamProtocol";
import type { Logger } from "../logging/logger";
import { resolveLayerEntryRelativePath } from "../shared/layers/layerVerifier";
import { isPathInside } from "../shared/pathCompare";

export const DAEX_UI_SCHEME = "daex-ui";
export const DAEX_UI_HOST = "app";
export const DAEX_UI_ORIGIN = `${DAEX_UI_SCHEME}://${DAEX_UI_HOST}`;
export const DAEX_UI_INDEX_URL = `${DAEX_UI_ORIGIN}/index.html`;
export const DAEX_UI_ORIGIN_MIGRATE_URL = `${DAEX_UI_ORIGIN}/origin-migrate.html`;

const MAX_BUFFERED_ASAR_ASSET_BYTES = 8 * 1024 * 1024;

export const DAEX_UI_SCHEME_PRIVILEGES = {
  standard: true,
  secure: true,
  supportFetchAPI: true,
  corsEnabled: true,
  stream: true,
} as const;

export type DaexVerifiedAssetReader =
  | ((relativePath: string) => Promise<Buffer | Uint8Array | null | undefined> | Buffer | Uint8Array | null | undefined)
  | {
      readFile?: (
        relativePath: string,
      ) => Promise<Buffer | Uint8Array | null | undefined> | Buffer | Uint8Array | null | undefined;
      readAsset?: (
        relativePath: string,
      ) => Promise<Buffer | Uint8Array | null | undefined> | Buffer | Uint8Array | null | undefined;
      read?: (
        relativePath: string,
      ) => Promise<Buffer | Uint8Array | null | undefined> | Buffer | Uint8Array | null | undefined;
    };

/**
 * Minimal interop contract exposed by the boot shim (`electron.cjs` / Wave 2A)
 * on `globalThis.__daexBoot`. Zero compile-time coupling between shell and UI
 * protocol layers.
 */
export interface DaexBootGlobal {
  getVerifiedReader?: (layerName: string) => DaexVerifiedAssetReader | null | undefined;
  /** Renderer reader, swapped at runtime by a renderer-only fast layer update. */
  getRendererReader?: () => DaexVerifiedAssetReader | null | undefined;
  markHealthy?: () => void;
}

export function getDaexBootGlobal(): DaexBootGlobal | null {
  const candidate = (globalThis as { __daexBoot?: unknown }).__daexBoot;
  if (!candidate || typeof candidate !== "object") return null;
  return candidate as DaexBootGlobal;
}

/**
 * Marks the current boot healthy across both the boot shim (`__daexBoot`) and
 * the desktop pre-window crash referee. Returns `true` only when every active
 * health hook succeeded, so a failed marker write can be retried.
 */
export function markDaexBootHealthy(args: {
  desktopCrashReferee?: { markBootHealthy: (pid: number) => boolean | void } | null;
  pid: number;
  logger?: Pick<Logger, "info" | "warn">;
  bootGlobal?: DaexBootGlobal | null;
}): boolean {
  let allHealthy = true;
  const boot = args.bootGlobal !== undefined ? args.bootGlobal : getDaexBootGlobal();
  if (boot && typeof boot.markHealthy === "function") {
    try {
      boot.markHealthy();
    } catch (error) {
      allHealthy = false;
      args.logger?.warn("ui_protocol.boot_mark_healthy_failed", {
        error: scrubFreeTextThenCut(error instanceof Error ? error.message : String(error), 200),
      });
      captureError(error, {
        handled: true,
        level: "warning",
        tags: { area: "ui_protocol", step: "boot_mark_healthy" },
        fingerprint: ["ui_protocol", "boot_mark_healthy_failed"],
      });
    }
  }
  if (args.desktopCrashReferee) {
    const refereeResult = args.desktopCrashReferee.markBootHealthy(args.pid);
    if (refereeResult === false) {
      allHealthy = false;
    }
  }
  return allHealthy;
}

const MIME_BY_EXTENSION: Record<string, string> = {
  html: "text/html; charset=utf-8",
  htm: "text/html; charset=utf-8",
  js: "text/javascript; charset=utf-8",
  mjs: "text/javascript; charset=utf-8",
  cjs: "text/javascript; charset=utf-8",
  css: "text/css; charset=utf-8",
  json: "application/json; charset=utf-8",
  map: "application/json; charset=utf-8",
  svg: "image/svg+xml",
  png: "image/png",
  webp: "image/webp",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  ico: "image/x-icon",
  avif: "image/avif",
  mp4: "video/mp4",
  m4v: "video/mp4",
  webm: "video/webm",
  ogg: "video/ogg",
  ogv: "video/ogg",
  mp3: "audio/mpeg",
  wav: "audio/wav",
  glb: "model/gltf-binary",
  gltf: "model/gltf+json",
  wasm: "application/wasm",
  woff2: "font/woff2",
  woff: "font/woff",
  ttf: "font/ttf",
  otf: "font/otf",
  txt: "text/plain; charset=utf-8",
};

const NO_STORE_EXTENSIONS = new Set(["html", "htm", "js", "mjs", "cjs", "css"]);

export function daexUiMimeType(relativePath: string): string {
  const ext = path.posix.extname(relativePath).replace(/^\./, "").toLowerCase();
  return MIME_BY_EXTENSION[ext] ?? "application/octet-stream";
}

export function isNoStoreUiAsset(relativePath: string): boolean {
  const ext = path.posix.extname(relativePath).replace(/^\./, "").toLowerCase();
  return NO_STORE_EXTENSIONS.has(ext);
}

export type DaexUiRejectReason =
  | "invalid_url"
  | "wrong_scheme"
  | "wrong_host"
  | "null_byte"
  | "backslash_escape"
  | "path_traversal"
  | "invalid_encoding"
  | "drive_prefix"
  | "symlink_escape";

export type ResolvedDaexUiPath =
  | { ok: true; relativePath: string; segments: string[] }
  | { ok: false; reason: DaexUiRejectReason };

/**
 * Strictly validates and normalizes a `daex-ui://app/...` URL into a clean
 * POSIX relative path with no traversal, backslashes, null bytes, or drive
 * prefixes. Inspects the raw URL text BEFORE `new URL()` collapses `..`
 * segments, and again after percent-decoding each segment.
 */
export function resolveDaexUiRelativePath(rawUrl: string): ResolvedDaexUiPath {
  if (!rawUrl || typeof rawUrl !== "string") {
    return { ok: false, reason: "invalid_url" };
  }
  if (rawUrl.includes("\0") || /%00/i.test(rawUrl)) {
    return { ok: false, reason: "null_byte" };
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { ok: false, reason: "invalid_url" };
  }

  if (parsed.protocol !== `${DAEX_UI_SCHEME}:`) {
    return { ok: false, reason: "wrong_scheme" };
  }
  if (
    parsed.host !== DAEX_UI_HOST
    || parsed.port !== ""
    || parsed.username !== ""
    || parsed.password !== ""
  ) {
    return { ok: false, reason: "wrong_host" };
  }

  // Extract raw path before WHATWG URL normalization collapses `/../` or turns
  // `\` into `/`.
  const withoutHashOrQuery = rawUrl.split(/[?#]/, 1)[0] ?? "";
  const schemePrefix = `${DAEX_UI_SCHEME}://`;
  if (!withoutHashOrQuery.toLowerCase().startsWith(schemePrefix)) {
    return { ok: false, reason: "wrong_scheme" };
  }
  const afterScheme = withoutHashOrQuery.slice(schemePrefix.length);
  const slashIdx = afterScheme.search(/[/\\]/);
  const rawHost = slashIdx === -1 ? afterScheme : afterScheme.slice(0, slashIdx);
  if (rawHost.toLowerCase() !== DAEX_UI_HOST) {
    return { ok: false, reason: "wrong_host" };
  }
  const rawPath = slashIdx === -1 ? "/" : afterScheme.slice(slashIdx);
  if (rawPath.includes("\\") || /%5c/i.test(rawPath)) {
    return { ok: false, reason: "backslash_escape" };
  }

  const rawSegments = rawPath.split("/");
  const cleanSegments: string[] = [];
  for (const rawSegment of rawSegments) {
    if (!rawSegment) continue;
    let decoded: string;
    try {
      decoded = decodeURIComponent(rawSegment);
    } catch {
      return { ok: false, reason: "invalid_encoding" };
    }
    if (decoded.includes("\0")) {
      return { ok: false, reason: "null_byte" };
    }
    if (decoded.includes("\\")) {
      return { ok: false, reason: "backslash_escape" };
    }
    if (decoded.includes("/")) {
      return { ok: false, reason: "path_traversal" };
    }
    if (decoded === "." || decoded === "..") {
      return { ok: false, reason: "path_traversal" };
    }
    if (/^[a-zA-Z]:/.test(decoded)) {
      return { ok: false, reason: "drive_prefix" };
    }
    cleanSegments.push(decoded);
  }

  if (cleanSegments.length === 0) {
    return { ok: true, relativePath: "index.html", segments: ["index.html"] };
  }

  return {
    ok: true,
    relativePath: cleanSegments.join("/"),
    segments: cleanSegments,
  };
}

type SignedLayerAssetReader = {
  manifest: { entry?: string };
  hasFile: (relativePath: string) => boolean;
};

function isSignedLayerAssetReader(reader: DaexVerifiedAssetReader): reader is DaexVerifiedAssetReader & SignedLayerAssetReader {
  if (typeof reader !== "object" || reader === null) return false;
  const candidate = reader as Partial<SignedLayerAssetReader>;
  return typeof candidate.hasFile === "function"
    && typeof candidate.manifest === "object"
    && candidate.manifest !== null;
}

/**
 * The manifest path of a renderer asset in a signed desktop layer, or null
 * when the layer does not declare it. `main.ts` serves
 * `path.join(__dirname, "../renderer")`, so the asset sits at
 * `../renderer/<asset>` from the layer entry: `dist/renderer/<asset>` for the
 * entry `dist/main/main.cjs`. Only a layer with a root entry keeps it at the
 * root, so the renderer origin never reads `dist/main` or `dist/preload`.
 */
function signedLayerRendererPath(reader: SignedLayerAssetReader, relativePath: string): string | null {
  const entryAtRoot = !reader.manifest.entry?.includes("/");
  return resolveLayerEntryRelativePath(reader, entryAtRoot ? relativePath : `../renderer/${relativePath}`);
}

async function readFromVerifiedReader(
  reader: DaexVerifiedAssetReader,
  requestedPath: string,
): Promise<Uint8Array | null> {
  let relativePath = requestedPath;
  if (isSignedLayerAssetReader(reader)) {
    const layerPath = signedLayerRendererPath(reader, requestedPath);
    if (!layerPath) return null;
    relativePath = layerPath;
  }
  const raw = typeof reader === "function"
    ? await reader(relativePath)
    : typeof reader.readFile === "function"
      ? await reader.readFile(relativePath)
      : typeof reader.readAsset === "function"
        ? await reader.readAsset(relativePath)
        : typeof reader.read === "function"
          ? await reader.read(relativePath)
          : null;
  if (!raw) return null;
  if (raw instanceof Uint8Array) return raw;
  return null;
}

function isNormalStreamCancelError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const code = (error as NodeJS.ErrnoException).code;
  const name = (error as Error).name;
  return code === "ERR_STREAM_PREMATURE_CLOSE" || code === "ABORT_ERR" || name === "AbortError";
}

function fileRangeWebStream(
  filePath: string,
  options: { start?: number; end?: number; onReadError?: (error: unknown) => void } = {},
): ReadableStream<Uint8Array> {
  const fileStream = fs.createReadStream(
    filePath,
    options.start === undefined ? {} : { start: options.start, end: options.end },
  );
  if (options.onReadError) {
    const report = options.onReadError;
    fileStream.on("error", (error) => {
      if (!isNormalStreamCancelError(error)) {
        report(error);
      }
    });
  }
  return Readable.toWeb(fileStream) as unknown as ReadableStream<Uint8Array>;
}

function buildAssetHeaders(relativePath: string, contentLength: number): Record<string, string> {
  const headers: Record<string, string> = {
    "Content-Type": daexUiMimeType(relativePath),
    "Content-Length": String(contentLength),
    "Accept-Ranges": "bytes",
    "X-Content-Type-Options": "nosniff",
  };
  if (isNoStoreUiAsset(relativePath)) {
    headers["Cache-Control"] = "no-store";
  }
  return headers;
}

function respondWithBytes(
  bytes: Uint8Array,
  relativePath: string,
  rangeHeader: string | null,
  method: string,
): Response {
  const size = bytes.byteLength;
  const range = parseRangeHeader(rangeHeader);
  const resolvedRange = resolveByteRange(range, size);
  if (!resolvedRange) {
    if (range) {
      return new Response(null, {
        status: 416,
        headers: { "Content-Range": `bytes */${size}` },
      });
    }
    return new Response(null, {
      status: 200,
      headers: buildAssetHeaders(relativePath, 0),
    });
  }

  const length = resolvedRange.end - resolvedRange.start + 1;
  const headers = buildAssetHeaders(relativePath, length);
  if (!range) {
    const body = method === "HEAD" ? null : new Uint8Array(bytes);
    return new Response(body, { status: 200, headers });
  }
  headers["Content-Range"] = `bytes ${resolvedRange.start}-${resolvedRange.end}/${size}`;
  const slice = method === "HEAD"
    ? null
    : new Uint8Array(bytes.subarray(resolvedRange.start, resolvedRange.end + 1));
  return new Response(slice, { status: 206, headers });
}

export type CreateDaexUiProtocolHandlerOptions = {
  /** Root directory containing packaged renderer assets (`dist/renderer`). */
  rendererRoot: string;
  /** Optional hook returning a verified in-memory layer reader (Wave 2A/Wave 3). */
  getVerifiedReader?: () => DaexVerifiedAssetReader | null | undefined;
  logger?: Pick<Logger, "warn">;
  platform?: NodeJS.Platform;
  /** Optional anomaly callback (for tests/observability). */
  onAnomaly?: (reason: DaexUiRejectReason) => void;
};

/**
 * Builds the `protocol.handle("daex-ui", ...)` request handler.
 *
 * When `getVerifiedReader()` returns an active verified layer reader, every
 * asset is served exclusively from verified memory buffers (never falling back
 * to unverified disk files). Otherwise, assets are served strictly from within
 * `rendererRoot` with realpath symlink containment and byte-range support.
 */
export function createDaexUiProtocolHandler(
  options: CreateDaexUiProtocolHandlerOptions,
): (request: Request) => Promise<Response> {
  const platform = options.platform ?? process.platform;
  const resolvedRootFallback = path.resolve(options.rendererRoot);
  let cachedRealRoot: string | null = null;
  const reportedAnomalies = new Set<string>();

  const getRealRoot = (): string => {
    if (cachedRealRoot) return cachedRealRoot;
    try {
      // Use `realpathSync.native` so Windows 8.3 short paths (e.g. `RUNNER~1`)
      // expand identically to `fsp.realpath(candidatePath)` below.
      cachedRealRoot = (fs.realpathSync.native ?? fs.realpathSync)(resolvedRootFallback);
      return cachedRealRoot;
    } catch {
      return resolvedRootFallback;
    }
  };

  const reportAnomaly = (reason: DaexUiRejectReason): void => {
    options.onAnomaly?.(reason);
    if (reportedAnomalies.has(reason)) return;
    reportedAnomalies.add(reason);
    options.logger?.warn("ui_protocol.request_rejected", { reason });
    captureProblem(`daex-ui protocol rejected request (${reason})`, {
      level: "warning",
      tags: { area: "ui_protocol", reason },
      fingerprint: ["ui_protocol", "request_rejected", reason],
    });
  };

  return async (request: Request): Promise<Response> => {
    const method = (request.method || "GET").toUpperCase();
    if (method !== "GET" && method !== "HEAD") {
      return new Response("Method Not Allowed", {
        status: 405,
        headers: { Allow: "GET, HEAD" },
      });
    }

    const resolved = resolveDaexUiRelativePath(request.url);
    if (!resolved.ok) {
      reportAnomaly(resolved.reason);
      return new Response("Not Found", { status: 404 });
    }

    const rangeHeader = request.headers.get("Range");

    // 1. Prefer verified in-memory layer reader when installed by the boot shim.
    const bootGlobal = options.getVerifiedReader ? null : getDaexBootGlobal();
    const verifiedReader = options.getVerifiedReader
      ? options.getVerifiedReader()
      : bootGlobal?.getRendererReader
        ? bootGlobal.getRendererReader()
        : bootGlobal?.getVerifiedReader?.("desktop");

    if (verifiedReader) {
      try {
        const bytes = await readFromVerifiedReader(verifiedReader, resolved.relativePath);
        if (!bytes) {
          return new Response("Not Found", { status: 404 });
        }
        return respondWithBytes(bytes, resolved.relativePath, rangeHeader, method);
      } catch (error) {
        options.logger?.warn("ui_protocol.verified_reader_failed", {
          error: scrubFreeTextThenCut(error instanceof Error ? error.message : String(error), 200),
        });
        captureError(error, {
          handled: true,
          level: "warning",
          tags: { area: "ui_protocol", step: "verified_reader" },
          fingerprint: ["ui_protocol", "verified_reader_failed"],
        });
        return new Response("Internal Server Error", { status: 500 });
      }
    }

    // 2. Fall back to packaged `dist/renderer/` on disk with strict containment.
    const realRoot = getRealRoot();
    const candidatePath = path.resolve(realRoot, ...resolved.segments);
    if (!isPathInside(candidatePath, realRoot, platform)) {
      reportAnomaly("path_traversal");
      return new Response("Not Found", { status: 404 });
    }

    let realFilePath: string;
    try {
      realFilePath = await fsp.realpath(candidatePath);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT" || code === "ENOTDIR") {
        return new Response("Not Found", { status: 404 });
      }
      options.logger?.warn("ui_protocol.realpath_failed", {
        code: code ?? "unknown",
        error: scrubFreeTextThenCut(error instanceof Error ? error.message : String(error), 200),
      });
      captureError(error, {
        handled: true,
        level: "warning",
        tags: { area: "ui_protocol", step: "realpath" },
        fingerprint: ["ui_protocol", "read_failed"],
      });
      return new Response("Not Found", { status: 404 });
    }

    if (!isPathInside(realFilePath, realRoot, platform)) {
      reportAnomaly("symlink_escape");
      return new Response("Not Found", { status: 404 });
    }

    let stat: fs.Stats;
    try {
      stat = await fsp.stat(realFilePath);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        options.logger?.warn("ui_protocol.stat_failed", {
          code: code ?? "unknown",
          error: scrubFreeTextThenCut(error instanceof Error ? error.message : String(error), 200),
        });
        captureError(error, {
          handled: true,
          level: "warning",
          tags: { area: "ui_protocol", step: "stat" },
          fingerprint: ["ui_protocol", "read_failed"],
        });
      }
      return new Response("Not Found", { status: 404 });
    }

    if (!stat.isFile()) {
      return new Response("Not Found", { status: 404 });
    }

    const range = parseRangeHeader(rangeHeader);
    const resolvedRange = resolveByteRange(range, stat.size);
    if (!resolvedRange) {
      if (range) {
        return new Response(null, {
          status: 416,
          headers: { "Content-Range": `bytes */${stat.size}` },
        });
      }
      return new Response(null, {
        status: 200,
        headers: buildAssetHeaders(resolved.relativePath, 0),
      });
    }

    const length = resolvedRange.end - resolvedRange.start + 1;
    const headers = buildAssetHeaders(resolved.relativePath, length);
    const reportStreamReadError = (error: unknown): void => {
      options.logger?.warn("ui_protocol.stream_read_failed", {
        code: (error as NodeJS.ErrnoException)?.code ?? "unknown",
        error: scrubFreeTextThenCut(error instanceof Error ? error.message : String(error), 200),
      });
      captureError(error, {
        handled: true,
        level: "warning",
        tags: { area: "ui_protocol", step: "stream_read" },
        fingerprint: ["ui_protocol", "read_failed"],
      });
    };

    // Electron extracts packed files to a temporary path for stream opens.
    // On Windows that copy can fail at startup or disappear later. readFile
    // reads the archive directly. Keep large assets and range requests streamed.
    const isShell = resolved.relativePath === "index.html";
    const readArchive = platform === "win32" && method === "GET" && !range
      && length <= MAX_BUFFERED_ASAR_ASSET_BYTES
      && /\.asar[\\/]/i.test(realFilePath) && (isShell || /\.(?:[cm]?js|css)$/i.test(realFilePath));
    try {
      if (readArchive) {
        if (request.signal.aborted) return Response.error();
        const bytes = await fsp.readFile(realFilePath);
        if (request.signal.aborted) return Response.error();
        return respondWithBytes(bytes, resolved.relativePath, rangeHeader, method);
      }
      if (!range) {
        return new Response(
          method === "HEAD" ? null : fileRangeWebStream(realFilePath, { onReadError: reportStreamReadError }),
          {
            status: 200,
            headers,
          },
        );
      }
      headers["Content-Range"] = `bytes ${resolvedRange.start}-${resolvedRange.end}/${stat.size}`;
      return new Response(
        method === "HEAD"
          ? null
          : fileRangeWebStream(realFilePath, {
              start: resolvedRange.start,
              end: resolvedRange.end,
              onReadError: reportStreamReadError,
            }),
        { status: 206, headers },
      );
    } catch (error) {
      if (readArchive && isNormalStreamCancelError(error)) return Response.error();
      options.logger?.warn(readArchive ? "ui_protocol.asar_read_failed" : "ui_protocol.stream_failed", {
        error: scrubFreeTextThenCut(error instanceof Error ? error.message : String(error), 200),
      });
      captureError(error, {
        handled: true,
        level: "warning",
        tags: { area: "ui_protocol", step: readArchive ? "asar_read" : "stream" },
        fingerprint: ["ui_protocol", "read_failed"],
      });
      // A 500 page can commit as the main document and skip loadURL's startup recovery.
      if (readArchive && isShell) return Response.error();
      return new Response("Internal Server Error", { status: 500 });
    }
  };
}

export function registerDaexUiProtocol(
  options: CreateDaexUiProtocolHandlerOptions & { protocol: Pick<Protocol, "handle"> },
): void {
  const handler = createDaexUiProtocolHandler(options);
  options.protocol.handle(DAEX_UI_SCHEME, handler);
}
