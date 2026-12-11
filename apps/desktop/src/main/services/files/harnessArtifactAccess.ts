import { promises as fsp } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  HARNESS_ARTIFACT_ALLOWED_EXTENSIONS,
  isSafeHarnessArtifactSegment,
  type HarnessArtifactContent,
} from "../../../shared/harnessArtifactPaths";

/** Maximum bytes read into the read-only preview modal (2 MiB). */
export const HARNESS_ARTIFACT_MAX_BYTES = 2 * 1024 * 1024;

type AllowlistedRoot = {
  root: string;
  /** Exact relative segment depth required under `root` (2 for brain/<id>/<file>, 1 for plans/<file>). */
  expectedDepth: number;
};

function hasAllowedExtension(filename: string): boolean {
  const lower = filename.toLowerCase();
  for (const ext of HARNESS_ARTIFACT_ALLOWED_EXTENSIONS) {
    if (lower.endsWith(ext) && lower.length > ext.length) return true;
  }
  return false;
}

function relativeUnderCanonicalRoot(
  canonicalRoot: string,
  canonicalTarget: string,
  platform: NodeJS.Platform,
): string | null {
  const pathImpl = platform === "win32" ? path.win32 : path.posix;
  const rootNorm = pathImpl.resolve(canonicalRoot);
  const targetNorm = pathImpl.resolve(canonicalTarget);

  if (platform === "win32") {
    const rootLower = rootNorm.toLowerCase();
    const targetLower = targetNorm.toLowerCase();
    const prefix = rootLower.endsWith("\\") ? rootLower : `${rootLower}\\`;
    if (!targetLower.startsWith(prefix)) return null;
    return targetNorm.slice(prefix.length);
  }

  const rel = pathImpl.relative(rootNorm, targetNorm);
  if (!rel || rel === "." || rel.startsWith("..") || pathImpl.isAbsolute(rel)) return null;
  return rel;
}

/**
 * Canonicalizes and validates a candidate path against the strict read-only
 * harness artifact allowlist:
 * - `~/.gemini/antigravity-cli/brain/<conversation-id>/<file>.(md|txt)`
 * - `~/.claude/plans/<file>.(md|txt)`
 *
 * Defends against:
 * - `..` path traversal
 * - Symlink escapes (both root and target are resolved with `realpath`)
 * - Hidden dotfiles/directories (`.system_generated`, `.user_uploaded`, `.env`, etc.)
 * - Non-markdown/text extensions
 * - Non-regular files (directories, FIFOs, sockets)
 *
 * Returns the canonical `realpath` when allowed, or `null` when rejected/missing.
 */
export async function resolveAllowedHarnessArtifactPath(
  rawPath: string,
  options?: { homeDir?: string; platform?: NodeJS.Platform },
): Promise<string | null> {
  const trimmed = typeof rawPath === "string" ? rawPath.trim() : "";
  if (!trimmed || trimmed.includes("\0")) return null;

  // Reject Windows UNC and device namespace paths (`\\host\share`, `\\?\...`, `\\.\...`, `//host/share`)
  // BEFORE touching the filesystem so we never trigger SMB/device probes.
  if (trimmed.startsWith("\\\\") || trimmed.startsWith("//")) return null;

  // Reject any explicit `..` segment before touching the filesystem.
  const rawSegments = trimmed.replace(/\\/g, "/").split("/");
  if (rawSegments.some((segment) => segment === "..")) return null;

  const platform = options?.platform ?? process.platform;
  const pathImpl = platform === "win32" ? path.win32 : path;
  const homeDir = options?.homeDir ?? os.homedir();
  if (!homeDir) return null;

  const expanded = trimmed.startsWith("~/") || trimmed.startsWith("~\\")
    ? pathImpl.join(homeDir, trimmed.slice(2))
    : trimmed;

  if (!pathImpl.isAbsolute(expanded)) return null;

  const allowlistedRoots: AllowlistedRoot[] = [
    { root: pathImpl.join(homeDir, ".gemini", "antigravity-cli", "brain"), expectedDepth: 2 },
    { root: pathImpl.join(homeDir, ".claude", "plans"), expectedDepth: 1 },
  ];

  // Lexical pre-check BEFORE any `realpath`/`stat` call so paths outside the
  // allowlisted home subdirectories never touch the filesystem or network.
  const lexicalCandidate = pathImpl.resolve(expanded);
  const lexicallyAllowed = allowlistedRoots.some((entry) => {
    const rel = relativeUnderCanonicalRoot(entry.root, lexicalCandidate, platform);
    if (!rel) return false;
    const segments = rel.split(/[\\/]+/).filter((part) => part.length > 0);
    if (segments.length !== entry.expectedDepth) return false;
    if (!segments.every((segment) => isSafeHarnessArtifactSegment(segment))) return false;
    return hasAllowedExtension(segments[segments.length - 1]!);
  });
  if (!lexicallyAllowed) return null;

  let canonicalTarget: string;
  try {
    canonicalTarget = await fsp.realpath(expanded);
  } catch {
    return null;
  }

  let stat: Awaited<ReturnType<typeof fsp.stat>>;
  try {
    stat = await fsp.stat(canonicalTarget);
  } catch {
    return null;
  }
  if (!stat.isFile()) return null;

  for (const entry of allowlistedRoots) {
    let canonicalRoot: string;
    try {
      canonicalRoot = await fsp.realpath(entry.root);
    } catch {
      continue;
    }

    const rel = relativeUnderCanonicalRoot(canonicalRoot, canonicalTarget, platform);
    if (!rel) continue;

    const segments = rel.split(/[\\/]+/).filter((part) => part.length > 0);
    if (segments.length !== entry.expectedDepth) continue;
    if (!segments.every((segment) => isSafeHarnessArtifactSegment(segment))) continue;

    const filename = segments[segments.length - 1]!;
    if (!hasAllowedExtension(filename)) continue;

    return canonicalTarget;
  }

  return null;
}

/**
 * Reads an allowlisted harness markdown/text artifact in read-only mode,
 * capped at `maxBytes` (default 2 MiB). Throws if the path is missing or
 * outside the strict allowlist.
 */
export async function readAllowedHarnessArtifact(
  rawPath: string,
  options?: { homeDir?: string; platform?: NodeJS.Platform; maxBytes?: number },
): Promise<HarnessArtifactContent> {
  const canonicalPath = await resolveAllowedHarnessArtifactPath(rawPath, options);
  if (!canonicalPath) {
    throw new Error("That file is outside allowed harness artifact directories or does not exist.");
  }

  const maxBytes = Math.max(1024, options?.maxBytes ?? HARNESS_ARTIFACT_MAX_BYTES);
  const handle = await fsp.open(canonicalPath, "r");
  try {
    const buffer = Buffer.allocUnsafe(maxBytes + 1);
    let totalRead = 0;
    while (totalRead < buffer.length) {
      const { bytesRead } = await handle.read(buffer, totalRead, buffer.length - totalRead, totalRead);
      if (bytesRead <= 0) break;
      totalRead += bytesRead;
    }
    const truncated = totalRead > maxBytes;
    const content = buffer.subarray(0, truncated ? maxBytes : totalRead).toString("utf8");
    const title = path.basename(canonicalPath);
    const kind: HarnessArtifactContent["kind"] = title.toLowerCase().endsWith(".md") ? "markdown" : "text";
    return {
      path: canonicalPath,
      title,
      content,
      truncated,
      kind,
    };
  } finally {
    await handle.close();
  }
}
