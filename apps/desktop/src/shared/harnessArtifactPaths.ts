/**
 * Shared read-only allowlist metadata and syntactic matcher for AI harness
 * markdown/text artifacts stored outside the project workspace:
 * - Antigravity brain artifacts: `~/.gemini/antigravity-cli/brain/<conversation-id>/<file>.(md|txt)`
 * - Claude plans: `~/.claude/plans/<file>.(md|txt)`
 *
 * SECURITY: `isLikelyHarnessArtifactPath` is ONLY a fast renderer-side hint to
 * route clicks to the read-only preview endpoint instead of rejecting them as
 * out-of-project. All security enforcement (`realpath` canonicalization,
 * symlink-escape checks, home-directory scoping, dotfile/dir blocking) lives in
 * `main/services/files/harnessArtifactAccess.ts`.
 */

export const HARNESS_ARTIFACT_ALLOWED_EXTENSIONS = new Set<string>([".md", ".txt"]);

export const HARNESS_ARTIFACT_BLOCKED_SEGMENTS = new Set<string>([
  ".system_generated",
  ".user_uploaded",
]);

export type FilesReadHarnessArtifactArgs = {
  workspaceId: string;
  sessionId: string;
  path: string;
};

export type HarnessArtifactContent = {
  path: string;
  title: string;
  content: string;
  truncated: boolean;
  kind: "markdown" | "text";
};

function hasAllowedExtension(filename: string): boolean {
  const lower = filename.toLowerCase();
  for (const ext of HARNESS_ARTIFACT_ALLOWED_EXTENSIONS) {
    if (lower.endsWith(ext) && lower.length > ext.length) return true;
  }
  return false;
}

/** Rejects hidden dotfiles/dirs (including `.system_generated` and `.user_uploaded`) and traversal segments. */
export function isSafeHarnessArtifactSegment(segment: string): boolean {
  if (!segment || segment === "." || segment === "..") return false;
  if (segment.startsWith(".")) return false;
  if (HARNESS_ARTIFACT_BLOCKED_SEGMENTS.has(segment.toLowerCase())) return false;
  return true;
}

/**
 * Renderer-safe syntactic check for whether a clicked absolute or `~/` path
 * targets a read-only markdown/text file directly inside an allowlisted
 * Antigravity brain or Claude plans directory.
 *
 * Works identically on POSIX (`/Users/...`, `/home/...`) and Windows
 * (`C:\Users\...`, `C:/Users/...`) paths.
 */
export function isLikelyHarnessArtifactPath(rawPath: string): boolean {
  const trimmed = rawPath.trim();
  if (!trimmed || trimmed.includes("\0")) return false;

  const normalized = trimmed.replace(/\\/g, "/");
  // Must be `~/...`, POSIX absolute `/...`, or Windows drive absolute `C:/...`.
  const isTilde = normalized.startsWith("~/");
  const isPosixAbs = normalized.startsWith("/");
  const isWinAbs = /^[A-Za-z]:\//.test(normalized);
  if (!isTilde && !isPosixAbs && !isWinAbs) return false;

  const rawSegments = normalized.split("/").filter((part) => part.length > 0);
  // Reject any explicit traversal segments anywhere in the path.
  if (rawSegments.some((part) => part === "." || part === "..")) return false;

  const lowerSegments = rawSegments.map((part) => part.toLowerCase());

  // 1. `~/.gemini/antigravity-cli/brain/<conversation-id>/<filename>.(md|txt)`
  for (let i = 0; i <= lowerSegments.length - 5; i += 1) {
    if (
      lowerSegments[i] === ".gemini"
      && lowerSegments[i + 1] === "antigravity-cli"
      && lowerSegments[i + 2] === "brain"
      && i + 5 === lowerSegments.length
    ) {
      const conversationId = rawSegments[i + 3]!;
      const filename = rawSegments[i + 4]!;
      return (
        isSafeHarnessArtifactSegment(conversationId)
        && isSafeHarnessArtifactSegment(filename)
        && hasAllowedExtension(filename)
      );
    }
  }

  // 2. `~/.claude/plans/<filename>.(md|txt)`
  for (let i = 0; i <= lowerSegments.length - 3; i += 1) {
    if (
      lowerSegments[i] === ".claude"
      && lowerSegments[i + 1] === "plans"
      && i + 3 === lowerSegments.length
    ) {
      const filename = rawSegments[i + 2]!;
      return isSafeHarnessArtifactSegment(filename) && hasAllowedExtension(filename);
    }
  }

  return false;
}
