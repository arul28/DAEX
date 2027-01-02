/**
 * Visual proof spec parsing, secret/path scrubbing, file validation, and hosted proof upload
 * for DAEX Verify. Kept separate from the browser/simulator capture drivers (`verifyProof.ts`)
 * so each module stays compact and focused.
 */
import { createHash } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { isAtOwnPlace, isRealDirectory, lstatOrNull } from "../../../shared/adeDirNames";
import {
  VERIFY_LIMITS,
  sanitizeVerifyProofMedia,
  type VerifyProofMedia,
} from "../../../shared/verify/verifyTypes";
import { redactSecrets } from "../../utils/redaction";
import { redactBuiltInBrowserConsoleMessage } from "../builtInBrowser/builtInBrowserCapabilities";
import {
  HOSTED_PR_PROOF_MAX_BYTES,
  hostedPrProofMimeForFile,
  type HostedPrProofUploader,
} from "../prs/prBodyProofStaging";
import { isPathInside } from "../shared/pathCompare";
import { withoutSecrets } from "./verifyWorkspace";

/* ---- Constants & Bounds ---- */

export const MAX_VISUAL_STEPS = 12;
export const MAX_IMAGE_PROOF_BYTES = 5 * 1024 * 1024;
export const MAX_VIDEO_PROOF_BYTES = HOSTED_PR_PROOF_MAX_BYTES;
export const VERIFY_PROOF_UPLOAD_TIMEOUT_MS = 30_000;
/**
 * Total proof files uploaded across all findings of a single review run.
 * Kept well below the 50/day shared account R2 limit (`PR_PROOF_DAILY_MAX_FILES`) so automated
 * reviews never starve the user's own `daex prs create` / `daex proof publish` uploads.
 */
export const VERIFY_MAX_RUN_PROOF_UPLOADS = 8;

/** Non-trivial configured project secret values that must never appear in published screenshots/recordings. */
export function sensitiveVerifySecretValues(secrets: Readonly<Record<string, string>> | undefined): string[] {
  return Object.values(secrets ?? {}).filter(
    (value) => value.length >= 8 && !/^(?:localhost|development|production|staging|testing)$/i.test(value),
  );
}

const SAFE_RELATIVE_PATH_RE = /^\/(?!\/)[^\s\\]{0,499}$/;
const SIMULATOR_UDID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const VIEWPORT_DEFAULTS = { width: 1280, height: 800 } as const;
const VIEWPORT_BOUNDS = { minWidth: 320, maxWidth: 1920, minHeight: 480, maxHeight: 1440 } as const;

/* ---- Types ---- */

export type VerifyVisualAction =
  | { kind: "goto"; path: string }
  | { kind: "click"; selector: string }
  | { kind: "fill"; selector: string; value: string }
  | { kind: "press"; key: string }
  | { kind: "wait"; ms?: number; selector?: string; text?: string }
  | { kind: "scroll"; x?: number; y?: number };

export type VerifyVisualProofSpec = {
  surface: "browser" | "ios_simulator";
  path: string;
  viewport: { width: number; height: number };
  steps: VerifyVisualAction[];
  captureBefore: boolean;
  recordVideo: boolean;
  caption: string;
};

export type CapturedProofArtifact = {
  kind: "image" | "video";
  filePath: string;
  contentType: string;
  caption: string;
  side?: "head" | "base";
  stage?: "before" | "after" | "recording" | "script";
};

export type VerifyVisualCaptureResult = {
  artifacts: CapturedProofArtifact[];
  pageText: string;
  consoleErrors: string[];
  networkErrors: string[];
  note: string | null;
};

/* ---- Scrubbing ---- */

/** A folder as any tool writes it: either slash, escaped or not, and on Windows in any case or as Git Bash's `/c/...`. */
function anySpellingOf(folder: string): RegExp {
  const drive = /^([a-z]):(?=[\\/])/i.exec(folder);
  const rest = folder
    .slice(drive?.[0].length ?? 0)
    .split(/[\\/]+/)
    .map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("[\\\\/]{1,4}");
  return new RegExp(
    `${drive ? `(?:${drive[1]}(?::|%3A)|/${drive[1]}(?=/))` : ""}${rest}`,
    process.platform === "win32" ? "gi" : "g",
  );
}

/**
 * Text from an agent or a script, fit for a pull request anyone may read: no key shapes, and no
 * folder or account name of this computer.
 */
export function publicText(text: string, folders: readonly string[]): string {
  const places: Array<readonly [string, string]> = [
    ...[...folders].sort((a, b) => b.length - a.length).map((folder) => [folder, "<repo>"] as const),
    [os.homedir(), "~"] as const,
  ];
  return redactSecrets(
    places.reduce((shown, [folder, name]) => (folder.length > 3 ? shown.replace(anySpellingOf(folder), () => name) : shown), text),
  );
}

/**
 * Scrubs local paths, account homedir, project secrets, and token/credential patterns from text
 * that may appear on GitHub comments or proof captions/traces.
 */
export function scrubVerifyProofText(
  text: string,
  options: { folders?: readonly string[]; secrets?: Readonly<Record<string, string>> } = {},
): string {
  const withoutAppSecrets = withoutSecrets(text, options.secrets ?? {});
  return redactBuiltInBrowserConsoleMessage(publicText(withoutAppSecrets, options.folders ?? []));
}

/** Scrubs and normalizes a proof media caption for Markdown alt/link text. */
export function scrubVerifyProofCaption(
  caption: string,
  options: { folders?: readonly string[]; secrets?: Readonly<Record<string, string>> } = {},
): string {
  return scrubVerifyProofText(caption, options)
    // eslint-disable-next-line no-control-regex -- strip control characters from captions
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/[[\]`\\]+/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, 180);
}

/* ---- Spec Parsing & URL Validation ---- */

const isRecord = (value: unknown): value is Record<string, unknown> =>
  Boolean(value) && typeof value === "object" && !Array.isArray(value);

export const clampInt = (value: unknown, fallback: number, min: number, max: number): number => {
  if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, Math.round(value)));
};

export function safeRelativePath(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed) return "/";
  let candidate = trimmed;
  // If a model passes a full URL (e.g. `http://localhost:5173/cart`), only accept loopback HTTP/HTTPS
  // URLs by reducing them to their relative path; reject all other schemes instead of prefixing `/`.
  if (/^[a-z][a-z0-9+.-]*:/i.test(trimmed)) {
    try {
      const parsed = new URL(trimmed);
      const isLoopback = parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1" || parsed.hostname === "[::1]" || parsed.hostname === "::1";
      if ((parsed.protocol !== "http:" && parsed.protocol !== "https:") || !isLoopback || parsed.username || parsed.password) {
        return null;
      }
      candidate = `${parsed.pathname || "/"}${parsed.search}${parsed.hash}`;
    } catch {
      return null;
    }
  }
  const normalized = candidate.startsWith("/") ? candidate : `/${candidate}`;
  // eslint-disable-next-line no-control-regex -- control characters are invalid in URL paths
  if (/[\u0000-\u001f\u007f]/.test(normalized) || !SAFE_RELATIVE_PATH_RE.test(normalized)) return null;
  return normalized;
}

export function isValidSimulatorUdid(value: string | null | undefined): value is string {
  return typeof value === "string" && SIMULATOR_UDID_RE.test(value.trim());
}

function parseVisualAction(raw: unknown): VerifyVisualAction | null {
  if (!isRecord(raw) || typeof raw.kind !== "string") return null;
  const selectorOf = (value: unknown): string | null => {
    if (typeof value !== "string") return null;
    // eslint-disable-next-line no-control-regex -- control chars have no place in CSS selectors
    const clean = value.replace(/[\u0000-\u001f\u007f]/g, "").trim();
    return clean && clean.length <= 300 ? clean : null;
  };
  switch (raw.kind) {
    case "goto": {
      const target = safeRelativePath(raw.path);
      return target ? { kind: "goto", path: target } : null;
    }
    case "click": {
      const selector = selectorOf(raw.selector);
      return selector ? { kind: "click", selector } : null;
    }
    case "fill": {
      const selector = selectorOf(raw.selector);
      if (!selector || typeof raw.value !== "string" || raw.value.length > 1_000) return null;
      return { kind: "fill", selector, value: raw.value };
    }
    case "press": {
      if (typeof raw.key !== "string") return null;
      // Preserve single space (" ") — standard DOM KeyboardEvent.key for spacebar.
      if (raw.key === " ") return { kind: "press", key: " " };
      // eslint-disable-next-line no-control-regex -- control chars are not key names
      const key = raw.key.replace(/[\u0000-\u001f\u007f]/g, "").trim();
      return key && key.length <= 40 ? { kind: "press", key } : null;
    }
    case "wait": {
      const ms = raw.ms !== undefined ? clampInt(raw.ms, 500, 50, 5_000) : undefined;
      const selector = raw.selector !== undefined ? selectorOf(raw.selector) ?? undefined : undefined;
      const text = typeof raw.text === "string" && raw.text.trim() ? raw.text.trim().slice(0, 200) : undefined;
      return ms === undefined && !selector && !text
        ? { kind: "wait", ms: 400 }
        : { kind: "wait", ...(ms !== undefined ? { ms } : {}), ...(selector ? { selector } : {}), ...(text ? { text } : {}) };
    }
    case "scroll": {
      const x = raw.x !== undefined ? clampInt(raw.x, 0, -20_000, 20_000) : 0;
      const y = raw.y !== undefined ? clampInt(raw.y, 0, -20_000, 20_000) : 0;
      return { kind: "scroll", x, y };
    }
    default:
      return null;
  }
}

/** Parses an agent-supplied `visualProof` object into a strictly bounded, loopback-only spec, or null. */
export function parseVerifyVisualProofSpec(raw: unknown): VerifyVisualProofSpec | null {
  if (!isRecord(raw)) return null;
  const surface: VerifyVisualProofSpec["surface"] = raw.surface === "ios_simulator" ? "ios_simulator" : "browser";
  const targetPath = raw.path === undefined ? "/" : safeRelativePath(raw.path);
  if (!targetPath) return null;
  const vp = isRecord(raw.viewport) ? raw.viewport : {};
  const viewport = {
    width: clampInt(vp.width, VIEWPORT_DEFAULTS.width, VIEWPORT_BOUNDS.minWidth, VIEWPORT_BOUNDS.maxWidth),
    height: clampInt(vp.height, VIEWPORT_DEFAULTS.height, VIEWPORT_BOUNDS.minHeight, VIEWPORT_BOUNDS.maxHeight),
  };
  const steps: VerifyVisualAction[] = [];
  if (raw.steps !== undefined) {
    // Reject specs with non-array steps, >MAX_VISUAL_STEPS, or unparseable steps rather than silently
    // dropping steps and posting an incomplete or wrong-state screenshot as proof.
    if (!Array.isArray(raw.steps) || raw.steps.length > MAX_VISUAL_STEPS) return null;
    for (const rawStep of raw.steps) {
      const parsed = parseVisualAction(rawStep);
      if (!parsed) return null;
      steps.push(parsed);
    }
  }
  const captureBefore = typeof raw.captureBefore === "boolean" ? raw.captureBefore : steps.length > 0;
  const recordVideo = raw.recordVideo === true;
  const caption = typeof raw.caption === "string"
    // eslint-disable-next-line no-control-regex -- strip control chars from caption
    ? raw.caption.replace(/[\u0000-\u001f\u007f]+/g, " ").replace(/[[\]`\\]+/g, " ").replace(/\s+/g, " ").trim().slice(0, 180)
    : "";
  return { surface, path: targetPath, viewport, steps, captureBefore, recordVideo, caption };
}

/** True only for loopback HTTP/HTTPS/WS URLs (no credentials) or browser-internal `data:`/`blob:`/`about:` URLs. */
export function isAllowedVerifyBrowserUrl(rawUrl: string): boolean {
  if (rawUrl.startsWith("data:") || rawUrl.startsWith("blob:") || rawUrl.startsWith("about:")) return true;
  try {
    const parsed = new URL(rawUrl);
    if (parsed.username || parsed.password) return false;
    const protocolOk = parsed.protocol === "http:" || parsed.protocol === "https:" || parsed.protocol === "ws:" || parsed.protocol === "wss:";
    const hostOk = parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1" || parsed.hostname === "[::1]" || parsed.hostname === "::1";
    return protocolOk && hostOk;
  } catch {
    return false;
  }
}

/* ---- Magic-Byte & Containment Validation ---- */

/** Verifies file header magic bytes match the claimed media MIME type so spoofed/empty files are never uploaded. */
export async function hasValidMediaMagicBytes(filePath: string, contentType: string): Promise<boolean> {
  let handle: fs.promises.FileHandle | null = null;
  try {
    handle = await fs.promises.open(filePath, "r");
    const header = Buffer.alloc(16);
    const { bytesRead } = await handle.read(header, 0, 16, 0);
    if (bytesRead < 8) return false;
    switch (contentType) {
      case "image/png":
        return header[0] === 0x89 && header[1] === 0x50 && header[2] === 0x4e && header[3] === 0x47
          && header[4] === 0x0d && header[5] === 0x0a && header[6] === 0x1a && header[7] === 0x0a;
      case "image/jpeg":
        return header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff;
      case "image/gif":
        return header.subarray(0, 4).toString("ascii") === "GIF8";
      case "image/webp":
        return bytesRead >= 12 && header.subarray(0, 4).toString("ascii") === "RIFF" && header.subarray(8, 12).toString("ascii") === "WEBP";
      case "video/mp4":
      case "video/quicktime":
        return header.subarray(4, 8).toString("ascii") === "ftyp";
      case "video/webm":
        return header[0] === 0x1a && header[1] === 0x45 && header[2] === 0xdf && header[3] === 0xa3;
      default:
        return false;
    }
  } catch {
    return false;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

/** Whether `candidate` sits lexically below `root` (never equal, never `..`). */
function isLexicallyBelow(root: string, candidate: string): boolean {
  const rel = path.relative(path.resolve(root), path.resolve(candidate));
  return Boolean(rel && rel !== "." && !rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * Verifies `proofDir` is a real directory strictly at its own place below `trustedRoot` (no symlink
 * or Windows junction on `proofDir` or any ancestor between `trustedRoot` and `proofDir`). When
 * `trustedRoot` itself lives below `projectRoot`, also enforces `isAtOwnPlace(projectRoot, proofDir)`
 * while preserving the separate OS temp-workspace fallback when `trustedRoot` is outside `projectRoot`.
 */
export function isSafeProofDir(trustedRoot: string, proofDir: string, projectRoot?: string): boolean {
  if (!isRealDirectory(proofDir)) return false;
  if (!isAtOwnPlace(trustedRoot, proofDir)) return false;
  if (projectRoot && isLexicallyBelow(projectRoot, trustedRoot)) {
    if (!isAtOwnPlace(projectRoot, proofDir)) return false;
  }
  return true;
}

/**
 * Safely resets and recreates a proof directory below `trustedRoot`. Refuses to delete or reuse
 * `targetDir` if `targetDir` or any existing ancestor between `trustedRoot` and `targetDir` is a
 * symlink/junction leading elsewhere.
 */
export async function prepareSafeProofDir(
  trustedRoot: string,
  targetDir: string,
  projectRoot?: string,
): Promise<string | null> {
  const resolvedRoot = path.resolve(trustedRoot);
  const resolvedTarget = path.resolve(targetDir);
  if (!isLexicallyBelow(resolvedRoot, resolvedTarget)) return null;
  if (!isRealDirectory(resolvedRoot)) return null;
  if (projectRoot && isLexicallyBelow(projectRoot, resolvedRoot) && !isAtOwnPlace(projectRoot, resolvedRoot)) {
    return null;
  }

  // Check the deepest existing component from `resolvedTarget` up to `resolvedRoot`.
  let existing = resolvedTarget;
  while (existing !== resolvedRoot && lstatOrNull(existing) === null) {
    const parent = path.dirname(existing);
    if (parent === existing) return null;
    existing = parent;
  }
  if (existing !== resolvedRoot) {
    if (!isSafeProofDir(resolvedRoot, existing, projectRoot)) return null;
  }

  if (existing === resolvedTarget) {
    // Re-verify `isAtOwnPlace` right before recursive removal (`deletes-stay-in-own-folder`).
    if (!isSafeProofDir(resolvedRoot, resolvedTarget, projectRoot)) return null;
    await fs.promises.rm(resolvedTarget, { recursive: true, force: true }).catch(() => undefined);
  }
  await fs.promises.mkdir(resolvedTarget, { recursive: true });
  return isSafeProofDir(resolvedRoot, resolvedTarget, projectRoot) ? resolvedTarget : null;
}

/**
 * Collects valid image/video files written by a repro script into `proofDir` (`DAEX_VERIFY_PROOF_DIR`).
 * Anchors collection to `trustedRoot` (when provided) to reject redirected proof directories or
 * symlinked/junctioned ancestors, and refuses symlinks, hardlinks, path escapes, invalid magic bytes,
 * and files above size/count limits.
 */
export async function collectVerifyProofFiles(
  proofDir: string,
  options: {
    side: "head" | "base";
    trustedRoot?: string;
    projectRoot?: string;
    folders?: readonly string[];
    secrets?: Readonly<Record<string, string>>;
    maxFiles?: number;
    log?: (event: string, meta: Record<string, unknown>) => void;
  },
): Promise<CapturedProofArtifact[]> {
  if (!isRealDirectory(proofDir)) return [];
  // Withhold unchecked script-written images/videos when the booted app received project secrets,
  // matching the DOM secret-leak guard on engine-captured browser screenshots/recordings.
  if (sensitiveVerifySecretValues(options.secrets).length > 0) {
    options.log?.("verify.script_proof_withheld_secrets", { side: options.side });
    return [];
  }
  if (options.trustedRoot && !isSafeProofDir(options.trustedRoot, proofDir, options.projectRoot)) {
    return [];
  }
  let rootReal: string;
  try {
    rootReal = await fs.promises.realpath(proofDir);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code !== "ENOENT" && code !== "ENOTDIR") {
      options.log?.("verify.proof_dir_read_failed", { side: options.side, error: error instanceof Error ? error.message : String(error) });
    }
    return [];
  }
  let entries: string[];
  try {
    entries = await fs.promises.readdir(rootReal);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code !== "ENOENT" && code !== "ENOTDIR") {
      options.log?.("verify.proof_dir_read_failed", { side: options.side, error: error instanceof Error ? error.message : String(error) });
    }
    return [];
  }
  const limit = Math.min(options.maxFiles ?? VERIFY_LIMITS.proofMedia, VERIFY_LIMITS.proofMedia);
  const collected: CapturedProofArtifact[] = [];
  const sideLabel = options.side === "head" ? "HEAD" : "BASE";

  for (const name of [...entries].sort()) {
    if (collected.length >= limit) break;
    const candidate = path.join(rootReal, name);
    const lstat = await fs.promises.lstat(candidate).catch(() => null);
    if (!lstat || lstat.isSymbolicLink() || !lstat.isFile() || lstat.nlink !== 1) continue;
    const real = await fs.promises.realpath(candidate).catch(() => null);
    if (!real || real === rootReal || !isPathInside(real, rootReal)) continue;
    const contentType = hostedPrProofMimeForFile(real);
    if (!contentType) continue;
    const kind: "image" | "video" = contentType.startsWith("video/") ? "video" : "image";
    const maxBytes = kind === "video" ? MAX_VIDEO_PROOF_BYTES : MAX_IMAGE_PROOF_BYTES;
    if (lstat.size === 0 || lstat.size > maxBytes) continue;
    if (!(await hasValidMediaMagicBytes(real, contentType))) continue;
    const stem = path.basename(name, path.extname(name)).replace(/[_-]+/g, " ").trim();
    const caption = scrubVerifyProofCaption(stem ? `${sideLabel}: ${stem}` : `${sideLabel} proof`, options);
    collected.push({ kind, filePath: real, contentType, caption, side: options.side, stage: "script" });
  }
  return collected;
}

/* ---- Proof Upload with Bounds & Safe Fallback ---- */

async function sha256File(filePath: string): Promise<string | null> {
  try {
    const bytes = await fs.promises.readFile(filePath);
    return createHash("sha256").update(bytes).digest("hex");
  } catch {
    return null;
  }
}

/**
 * Uploads captured local proof files through DAEX's hosted PR proof uploader, enforcing magic-byte,
 * symlink/hardlink, size, per-finding, per-run attempt, and overall deadline bounds, deduplicating
 * identical captures, failing fast on repeated upstream errors, and falling back safely on any error.
 */
export async function uploadVerifyProofMedia(options: {
  artifacts: readonly CapturedProofArtifact[];
  uploader: HostedPrProofUploader | null | undefined;
  /** Shared mutable per-run attempt budget so stalled/failing uploads cannot overwhelm a review. */
  runBudget?: { remaining: number; consecutiveFailures?: number };
  /** Absolute epoch ms deadline for the upload phase so slow/stalled uploads never blow past the review cap. */
  deadlineMs?: number;
  folders?: readonly string[];
  secrets?: Readonly<Record<string, string>>;
  signal?: AbortSignal;
  timeoutMs?: number;
  log?: (event: string, meta: Record<string, unknown>) => void;
}): Promise<VerifyProofMedia[]> {
  if (!options.uploader || !options.artifacts.length || options.signal?.aborted) return [];
  const uploaded: VerifyProofMedia[] = [];
  // Deduplicate identical captures within the same side (e.g. unchanged before/after on HEAD), while
  // preserving paired HEAD + BASE entries even when both sides produce identical bytes — reusing the
  // already-uploaded URL so we never waste R2 quota on duplicate uploads.
  const seenSideDigests = new Set<string>();
  const uploadedUrlByDigest = new Map<string, string>();
  const budget = options.runBudget ?? { remaining: VERIFY_MAX_RUN_PROOF_UPLOADS, consecutiveFailures: 0 };
  const perUploadTimeoutMs = options.timeoutMs ?? VERIFY_PROOF_UPLOAD_TIMEOUT_MS;

  for (const artifact of options.artifacts) {
    if (options.signal?.aborted) break;
    if (uploaded.length >= VERIFY_LIMITS.proofMedia || (budget.consecutiveFailures ?? 0) >= 2) break;
    const lstat = await fs.promises.lstat(artifact.filePath).catch(() => null);
    if (!lstat || lstat.isSymbolicLink() || !lstat.isFile() || lstat.nlink !== 1) continue;
    const maxBytes = artifact.kind === "video" ? MAX_VIDEO_PROOF_BYTES : MAX_IMAGE_PROOF_BYTES;
    if (lstat.size === 0 || lstat.size > maxBytes) continue;
    if (!(await hasValidMediaMagicBytes(artifact.filePath, artifact.contentType))) continue;
    const digest = await sha256File(artifact.filePath);
    if (!digest) continue;
    const sideKey = `${artifact.side ?? "any"}:${digest}`;
    if (seenSideDigests.has(sideKey)) continue;
    seenSideDigests.add(sideKey);

    const caption = scrubVerifyProofCaption(artifact.caption, { folders: options.folders, secrets: options.secrets });
    const cachedUrl = uploadedUrlByDigest.get(digest);
    if (cachedUrl) {
      const [safe] = sanitizeVerifyProofMedia([{ kind: artifact.kind, url: cachedUrl, ...(caption ? { caption } : {}) }]);
      if (safe) uploaded.push(safe);
      continue;
    }

    if (budget.remaining <= 0) break;
    const remainingWindowMs = options.deadlineMs !== undefined ? options.deadlineMs - Date.now() : perUploadTimeoutMs;
    if (remainingWindowMs < 1_000) break;

    budget.remaining -= 1;
    try {
      const url = await options.uploader(artifact.filePath, artifact.contentType, {
        ...(options.signal ? { signal: options.signal } : {}),
        timeoutMs: Math.min(perUploadTimeoutMs, remainingWindowMs),
      });
      budget.consecutiveFailures = 0;
      const [safe] = sanitizeVerifyProofMedia([{ kind: artifact.kind, url, ...(caption ? { caption } : {}) }]);
      if (safe) {
        uploadedUrlByDigest.set(digest, safe.url);
        uploaded.push(safe);
      }
    } catch (error) {
      if (options.signal?.aborted) break;
      budget.consecutiveFailures = (budget.consecutiveFailures ?? 0) + 1;
      options.log?.("verify.proof_upload_failed", {
        kind: artifact.kind,
        contentType: artifact.contentType,
        error: error instanceof Error ? error.message : String(error),
      });
      if (budget.consecutiveFailures >= 2) break;
    }
  }
  return uploaded;
}

/** Formats scrubbed console/network errors from browser proof capture into a compact diagnostic block. */
export function formatVerifyBrowserTrace(capture: Pick<VerifyVisualCaptureResult, "consoleErrors" | "networkErrors">): string {
  const lines: string[] = [];
  if (capture.consoleErrors.length) {
    lines.push("Browser console errors:", ...capture.consoleErrors.slice(0, 8).map((line) => `- ${line}`));
  }
  if (capture.networkErrors.length) {
    lines.push("Browser network errors:", ...capture.networkErrors.slice(0, 8).map((line) => `- ${line}`));
  }
  return lines.join("\n");
}
