import fs, { promises as fsp } from "node:fs";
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
  /** Relative directory segments inside canonical homeDir (no symlink redirection allowed). */
  relParts: readonly string[];
  /** Exact relative segment depth required under the root (2 for brain/<id>/<file>, 1 for plans/<file>). */
  expectedDepth: number;
};

const ALLOWLISTED_ROOTS: readonly AllowlistedRoot[] = [
  { relParts: [".gemini", "antigravity-cli", "brain"], expectedDepth: 2 },
  { relParts: [".claude", "plans"], expectedDepth: 1 },
];

function hasAllowedExtension(filename: string): boolean {
  const lower = filename.toLowerCase();
  for (const ext of HARNESS_ARTIFACT_ALLOWED_EXTENSIONS) {
    if (lower.endsWith(ext) && lower.length > ext.length) return true;
  }
  return false;
}

function sameCanonicalPath(left: string, right: string, platform: NodeJS.Platform): boolean {
  const pathImpl = platform === "win32" ? path.win32 : path.posix;
  const a = pathImpl.resolve(left);
  const b = pathImpl.resolve(right);
  return platform === "win32" ? a.toLowerCase() === b.toLowerCase() : a === b;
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

type LexicalArtifactCandidate = {
  expanded: string;
  homeDir: string;
  platform: NodeJS.Platform;
  pathImpl: typeof path.posix | typeof path.win32;
  lexicalRoots: Array<AllowlistedRoot & { root: string }>;
};

function precheckLexicalArtifactCandidate(
  rawPath: string,
  options?: { homeDir?: string; platform?: NodeJS.Platform },
): LexicalArtifactCandidate | null {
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

  const lexicalRoots = ALLOWLISTED_ROOTS.map((entry) => ({
    ...entry,
    root: pathImpl.join(homeDir, ...entry.relParts),
  }));

  // Lexical pre-check BEFORE any `realpath`/`open`/`stat` call so paths outside the
  // allowlisted home subdirectories never touch the filesystem or network.
  const lexicalCandidate = pathImpl.resolve(expanded);
  const lexicallyAllowed = lexicalRoots.some((entry) => {
    const rel = relativeUnderCanonicalRoot(entry.root, lexicalCandidate, platform);
    if (!rel) return false;
    const segments = rel.split(/[\\/]+/).filter((part) => part.length > 0);
    if (segments.length !== entry.expectedDepth) return false;
    if (!segments.every((segment) => isSafeHarnessArtifactSegment(segment))) return false;
    return hasAllowedExtension(segments[segments.length - 1]!);
  });
  if (!lexicallyAllowed) return null;

  return { expanded, homeDir, platform, pathImpl, lexicalRoots };
}

function validateCanonicalTargetSync(
  candidate: LexicalArtifactCandidate,
  canonicalTarget: string,
): string | null {
  let canonicalHome: string;
  try {
    canonicalHome = fs.realpathSync(candidate.homeDir);
  } catch {
    return null;
  }

  for (const entry of candidate.lexicalRoots) {
    let canonicalRoot: string;
    try {
      canonicalRoot = fs.realpathSync(entry.root);
    } catch {
      continue;
    }

    // Reject any symlink redirection of the allowlisted root (whether outside
    // `canonicalHome` or redirected to another directory inside `canonicalHome`).
    const expectedCanonicalRoot = candidate.pathImpl.join(canonicalHome, ...entry.relParts);
    if (!sameCanonicalPath(canonicalRoot, expectedCanonicalRoot, candidate.platform)) {
      continue;
    }

    const rel = relativeUnderCanonicalRoot(canonicalRoot, canonicalTarget, candidate.platform);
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

function openNoFollowReadOnly(targetPath: string): number {
  const noFollow = typeof fs.constants.O_NOFOLLOW === "number" ? fs.constants.O_NOFOLLOW : 0;
  const nonBlock = typeof fs.constants.O_NONBLOCK === "number" ? fs.constants.O_NONBLOCK : 0;
  return fs.openSync(targetPath, fs.constants.O_RDONLY | noFollow | nonBlock);
}

/**
 * Canonicalizes and validates a candidate path against the strict read-only
 * harness artifact allowlist:
 * - `~/.gemini/antigravity-cli/brain/<conversation-id>/<file>.(md|txt)`
 * - `~/.claude/plans/<file>.(md|txt)`
 *
 * Defends against:
 * - `..` path traversal
 * - Symlink escapes and root redirections (roots must remain at their exact canonical location inside canonical home)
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
  const candidate = precheckLexicalArtifactCandidate(rawPath, options);
  if (!candidate) return null;

  let canonicalTarget: string;
  try {
    canonicalTarget = await fsp.realpath(candidate.expanded);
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
  return validateCanonicalTargetSync(candidate, canonicalTarget);
}

/**
 * Reads an allowlisted harness markdown/text artifact in read-only mode,
 * capped at `maxBytes` (default 2 MiB), using single-open descriptor-anchored
 * validation so the exact opened inode (`fd`) is verified against the canonical
 * allowlisted root, depth, filename, and extension before reading a single byte
 * (zero TOCTOU window between validation and read).
 */
export async function readAllowedHarnessArtifact(
  rawPath: string,
  options?: { homeDir?: string; platform?: NodeJS.Platform; maxBytes?: number },
): Promise<HarnessArtifactContent> {
  const denied = () => new Error("That file is outside allowed harness artifact directories or does not exist.");
  const candidate = precheckLexicalArtifactCandidate(rawPath, options);
  if (!candidate) throw denied();

  let fd: number;
  try {
    // Open ONCE with O_NOFOLLOW | O_NONBLOCK before validating so the descriptor
    // pins the exact file identity for the entire validation + read sequence.
    fd = openNoFollowReadOnly(candidate.expanded);
  } catch {
    throw denied();
  }

  try {
    const openStat = fs.fstatSync(fd);
    if (!openStat.isFile()) throw denied();

    let canonicalTarget: string;
    let currentStat: fs.Stats;
    try {
      canonicalTarget = fs.realpathSync(candidate.expanded);
      currentStat = fs.statSync(canonicalTarget);
    } catch {
      throw denied();
    }

    // Verify the opened descriptor matches the exact canonical inode we are validating.
    // Node 22.13 on Windows reports `dev` as 0 from `statSync` and volume serial from `fstatSync`.
    const sameDevice = openStat.dev === currentStat.dev || openStat.dev === 0 || currentStat.dev === 0;
    if (!sameDevice || openStat.ino !== currentStat.ino) {
      throw denied();
    }

    const validatedPath = validateCanonicalTargetSync(candidate, canonicalTarget);
    if (!validatedPath) throw denied();

    const maxBytes = Math.max(1024, options?.maxBytes ?? HARNESS_ARTIFACT_MAX_BYTES);
    const readCap = maxBytes + 1;
    const chunks: Buffer[] = [];
    let totalRead = 0;
    const chunkBuf = Buffer.allocUnsafe(Math.min(64 * 1024, readCap));
    while (totalRead < readCap) {
      const toRead = Math.min(chunkBuf.length, readCap - totalRead);
      const n = fs.readSync(fd, chunkBuf, 0, toRead, totalRead);
      if (n <= 0) break;
      chunks.push(Buffer.from(chunkBuf.subarray(0, n)));
      totalRead += n;
    }

    const buffer = chunks.length === 1 ? chunks[0]! : Buffer.concat(chunks, totalRead);
    const truncated = buffer.length > maxBytes;
    const content = buffer.subarray(0, truncated ? maxBytes : buffer.length).toString("utf8");
    const title = path.basename(validatedPath);
    const kind: HarnessArtifactContent["kind"] = title.toLowerCase().endsWith(".md") ? "markdown" : "text";
    return {
      path: validatedPath,
      title,
      content,
      truncated,
      kind,
    };
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // Ignore close error on already-closed descriptor.
    }
  }
}
