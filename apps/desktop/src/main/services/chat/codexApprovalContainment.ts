import path from "node:path";

import { stripExtendedLengthPrefix } from "../../../shared/pathContainment";
import { resolvePathWithinRoot } from "../shared/utils";
import type { AgentChatSession } from "../../../shared/types/chat";

/**
 * Which Codex approvals ADE answers itself, and what directory it checks them
 * against.
 *
 * Codex's `thread/start` takes a `SandboxMode` literal, not a sandbox policy
 * object, so ADE cannot hand the app-server a writable root to enforce. The
 * containment check ADE runs on every approval request is therefore the ONLY
 * place a host's `sandboxRoot` can take effect on this provider. That makes
 * these predicates a security surface rather than a convenience, which is why
 * they are here rather than inside the chat service's fifty-thousand-line
 * factory: they are pure, they close over nothing, and they can be read and
 * tested as one unit.
 *
 * Every predicate takes the containment ROOT as a plain string, never a
 * session. The root a request is judged against is not always the session's
 * own directory — a host policy can name another one — so the caller decides
 * which root applies and the predicate only answers about it.
 */

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

/** The session fields the two policy questions read. */
export type CodexApprovalSession = Pick<AgentChatSession, "permissionPolicy">;

/**
 * The directory the host policy named, trimmed, or null when it named none.
 *
 * One place decides what counts as "a root the host named", because two
 * questions read it — which root a request is judged against, and whether the
 * policy answers the request at all — and they must not disagree.
 */
function policySandboxRoot(session: CodexApprovalSession): string | null {
  const sandboxRoot = session.permissionPolicy?.sandboxRoot;
  if (typeof sandboxRoot !== "string") return null;
  const trimmed = sandboxRoot.trim();
  return trimmed.length ? trimmed : null;
}

/**
 * The directory a Codex approval is checked against.
 *
 * The host policy's `sandboxRoot` when it named one, and the session's own
 * worktree otherwise. Callers pass the session's `laneWorktreePath` as the
 * fallback, which for a personal chat with a host `requestedCwd` is that
 * directory rather than the synthetic lane root.
 */
export function resolveCodexContainmentRoot(
  session: CodexApprovalSession,
  laneWorktreePath: string,
): string {
  return policySandboxRoot(session) ?? laneWorktreePath;
}

/**
 * Whether ADE answers this Codex approval itself instead of asking the user.
 *
 * Two ways in. Full auto is the legacy one and unchanged. A structured
 * permission policy is the new one, and ONLY when it named a `sandboxRoot`:
 * the root is the thing the host approved in writing, so a request that stays
 * inside it is already answered. A policy with no root approved no directory,
 * and the presence of a policy object cannot stand in for one — a host that
 * sends `{ fallback: "ask" }` is asking to be asked, and auto-accepting every
 * command in the session's own working directory is the opposite of that.
 * A rootless policy therefore falls through to `fallback`: "ask" parks the
 * request on an `approval_request`, "deny" declines it.
 *
 * `codexIsFullAuto` is passed rather than computed, because full auto is
 * derived from the session's approval policy, sandbox, and config source, and
 * that derivation belongs to the chat service's own legacy-mode ladder.
 */
export function codexApprovalAutoAccepts(
  session: CodexApprovalSession,
  codexIsFullAuto: boolean,
): boolean {
  if (codexIsFullAuto) return true;
  return policySandboxRoot(session) !== null;
}

/**
 * Whether the policy refuses an approval outright rather than raising it.
 *
 * The counterpart of {@link codexApprovalAutoAccepts}, and the reason it is a
 * named function rather than an inline `fallback === "deny"` test at each of
 * each approval handler: "what does the policy say about this request"
 * now has exactly two spellings, both here, instead of one here and three
 * pasted into the handlers. Not Codex-specific: Claude's MCP elicitation
 * handler reads it too.
 */
export function permissionPolicyDeniesByFallback(session: Pick<AgentChatSession, "permissionPolicy">): boolean {
  return session.permissionPolicy?.fallback === "deny";
}

/** A single path, resolved against the root and required to stay inside it. */
export function codexApprovalPathStaysWithinRoot(
  root: string,
  candidate: string | null | undefined,
): boolean {
  const trimmed = typeof candidate === "string" ? candidate.trim() : "";
  if (!trimmed.length) return false;
  // Codex records cwd and grant roots as `\\?\C:\...`. Node treats that as a
  // UNC path, so `path.relative("C:\\lane", "\\\\?\\C:\\lane\\src")` is
  // absolute and every contained escape looks outside the sandbox. Strip
  // both sides before the canonical walk; on non-win32 this is a no-op.
  try {
    resolvePathWithinRoot(
      stripExtendedLengthPrefix(root),
      stripExtendedLengthPrefix(trimmed),
      { allowMissing: true },
    );
    return true;
  } catch {
    return false;
  }
}

/** A permission path, which may be relative to the request's own `cwd`. */
export function codexPermissionPathStaysWithinRoot(
  root: string,
  cwd: string,
  candidate: string | null | undefined,
): boolean {
  const trimmed = typeof candidate === "string" ? candidate.trim() : "";
  if (!trimmed.length) return false;
  const resolvedCandidate = path.isAbsolute(trimmed)
    ? trimmed
    : path.join(cwd, trimmed);
  return codexApprovalPathStaysWithinRoot(root, resolvedCandidate);
}

/**
 * Every path a filesystem permission grant would open, checked.
 *
 * Unknown shapes refuse. A `deny` entry is skipped because it grants nothing,
 * and a `project_roots` special resolves its subpath against the root itself.
 */
export function codexFileSystemPermissionsStayWithinRoot(
  root: string,
  cwd: string,
  fileSystemPermissions: Record<string, unknown>,
): boolean {
  const legacyPaths = [
    ...(Array.isArray(fileSystemPermissions.read) ? fileSystemPermissions.read : []),
    ...(Array.isArray(fileSystemPermissions.write) ? fileSystemPermissions.write : []),
  ];
  for (const candidate of legacyPaths) {
    if (typeof candidate !== "string" || !codexPermissionPathStaysWithinRoot(root, cwd, candidate)) {
      return false;
    }
  }

  const entries = fileSystemPermissions.entries;
  if (entries == null) return true;
  if (!Array.isArray(entries)) return false;
  for (const entryValue of entries) {
    const entry = asRecord(entryValue);
    if (!entry) return false;
    if (entry.access === "deny") continue;
    const entryPath = asRecord(entry.path);
    if (!entryPath) return false;
    if (entryPath.type === "path") {
      if (!codexPermissionPathStaysWithinRoot(root, cwd, typeof entryPath.path === "string" ? entryPath.path : null)) {
        return false;
      }
      continue;
    }
    if (entryPath.type === "special") {
      const value = asRecord(entryPath.value);
      if (value?.kind !== "project_roots") return false;
      const subpath = value.subpath;
      if (subpath == null) return false;
      if (typeof subpath !== "string" || !codexPermissionPathStaysWithinRoot(root, root, subpath)) {
        return false;
      }
      continue;
    }
    return false;
  }
  return true;
}

/** A whole permissions payload: its `cwd` plus every filesystem grant in it. */
export function codexPermissionsStayWithinRoot(
  root: string,
  cwd: string | null | undefined,
  permissions: unknown,
  options?: { allowNonFileSystem?: boolean },
): boolean {
  const permissionCwd = typeof cwd === "string" && cwd.trim().length ? cwd.trim() : root;
  if (!codexApprovalPathStaysWithinRoot(root, permissionCwd)) return false;
  const permissionRecord = asRecord(permissions);
  if (!permissionRecord) return permissions == null;
  // Fail closed on any non-filesystem escalation key (e.g. `network`, macOS
  // entitlements) when enforcing a host `permissionPolicy.sandboxRoot`. Legacy
  // user Full-Auto chats opt in via `allowNonFileSystem: true`.
  if (options?.allowNonFileSystem !== true) {
    for (const [key, value] of Object.entries(permissionRecord)) {
      if (key !== "fileSystem" && value != null) return false;
    }
  }
  if (permissionRecord.fileSystem == null) return true;
  const fileSystemPermissions = asRecord(permissionRecord.fileSystem);
  return fileSystemPermissions
    ? codexFileSystemPermissionsStayWithinRoot(root, permissionCwd, fileSystemPermissions)
    : false;
}

const TRUSTED_SYSTEM_BIN_PREFIX = /^(\/(?:usr\/)?(?:local\/)?bin\/|\/opt\/homebrew\/bin\/|[a-z]:[\\/](?:windows|program files(?: \(x86\))?)[\\/])/i;
const SHELL_WRAPPERS = new Set(["sh", "bash", "zsh", "dash", "pwsh", "powershell", "powershell.exe", "cmd", "cmd.exe"]);
const COMMAND_PREFIX_KEYWORDS = new Set([
  "if", "then", "elif", "else", "do", "while", "until", "!", "time", "command", "builtin", "exec", "nohup", "{", "}",
]);
const SEGMENT_SEPARATORS = new Set([";", "|", "&", ")"]);

/** Split a shell command string into rough words while preserving quote concatenation. */
function tokenizeCommandWords(command: string): { words: string[]; hasUnsafeExpansion: boolean } {
  const words: string[] = [];
  let current = "";
  let inWord = false;
  let quote: "'" | '"' | null = null;
  let hasUnsafeExpansion = false;
  const flush = () => {
    if (!inWord) return;
    words.push(current);
    current = "";
    inWord = false;
  };
  for (let i = 0; i < command.length; i += 1) {
    const ch = command[i]!;
    if (quote === "'") {
      if (ch === "'") quote = null;
      else current += ch;
      continue;
    }
    // A POSIX shell escape. On Windows (PowerShell, cmd) `\` separates path
    // segments: eating it turned `C:\outside\x` into a relative word and let
    // an escape through.
    if (ch === "\\" && i + 1 < command.length && process.platform !== "win32") {
      inWord = true;
      current += command[i + 1]!;
      i += 1;
      continue;
    }
    if (ch === "`" || (ch === "$" && command[i + 1] === "(")) {
      hasUnsafeExpansion = true;
    }
    if (ch === "$" && i + 1 < command.length && /[A-Za-z_{]/.test(command[i + 1]!)) {
      hasUnsafeExpansion = true;
    }
    if (quote === '"') {
      if (ch === '"') quote = null;
      else current += ch;
      continue;
    }
    if (ch === "'" || ch === '"') {
      quote = ch;
      inWord = true;
      continue;
    }
    if (ch === "\n" || ch === "\r") {
      flush();
      words.push(";");
      continue;
    }
    if (/\s/.test(ch)) {
      flush();
      continue;
    }
    if (ch === ";" || ch === "|" || ch === "&" || ch === ">" || ch === "<" || ch === "(" || ch === ")") {
      flush();
      words.push(ch);
      continue;
    }
    inWord = true;
    current += ch;
  }
  flush();
  return { words, hasUnsafeExpansion };
}

function resolveContainedDirectory(root: string, currentCwd: string, target: string): string | null {
  const trimmed = target.trim();
  if (!trimmed.length) return null;
  if (trimmed === "~" || /^~[^/\\]*([/\\]|$)/.test(trimmed)) return null;
  const candidate = path.isAbsolute(trimmed) ? trimmed : path.join(currentCwd, trimmed);
  try {
    return resolvePathWithinRoot(
      stripExtendedLengthPrefix(root),
      stripExtendedLengthPrefix(candidate),
      { allowMissing: true },
    );
  } catch {
    return null;
  }
}

function inspectCandidatePath(
  root: string,
  currentCwd: string,
  candidate: string,
  isHead: boolean,
): boolean {
  if (!candidate) return true;
  if (/^https?:\/\//i.test(candidate)) return true;
  if (/^file:\/\//i.test(candidate)) {
    const rawPath = candidate.slice("file://".length);
    let decoded = rawPath;
    try {
      decoded = decodeURIComponent(rawPath);
    } catch {
      // Fall through with raw path.
    }
    const normalizedFilePath = /^\/[A-Za-z]:[/\\]/.test(decoded) ? decoded.slice(1) : decoded;
    return codexApprovalPathStaysWithinRoot(root, normalizedFilePath);
  }
  // Home directory shorthand (`~`, `~/...`, `~user/...`) always escapes a sandbox root.
  if (candidate === "~" || /^~[^/\\]*([/\\]|$)/.test(candidate)) return false;
  // Relative parent traversal (`..`, `../...`, `a/../../...`).
  if (candidate === ".." || /(^|[/\\])\.\.([/\\]|$)/.test(candidate)) {
    return codexPermissionPathStaysWithinRoot(root, currentCwd, candidate);
  }
  // Absolute POSIX or Windows paths.
  const isAbsolutePath = candidate.startsWith("/") || /^[A-Za-z]:[/\\]/.test(candidate) || candidate.startsWith("\\\\");
  if (isAbsolutePath) {
    if (candidate === "/dev/null") return true;
    if (isHead && TRUSTED_SYSTEM_BIN_PREFIX.test(candidate)) return true;
    return codexApprovalPathStaysWithinRoot(root, candidate);
  }
  // Bare command names (e.g. `cat`, `git`, `npm`) resolve via PATH rather than cwd.
  if (isHead && !candidate.includes("/") && !candidate.includes("\\")) return true;
  // Relative operands (including symlinks such as `link/secret.txt` or `link/*.txt`).
  const globIndex = candidate.search(/[*?[]/);
  const relativeTarget = globIndex >= 0
    ? candidate.slice(0, globIndex).replace(/[/\\]+$/, "")
    : candidate;
  if (!relativeTarget) return true;
  if (process.platform === "win32" && /[<>:"|?*]/.test(relativeTarget)) return true;
  return codexPermissionPathStaysWithinRoot(root, currentCwd, relativeTarget);
}

/**
 * Inspect a shell command string for obvious escapes outside `root`:
 * home-directory expansion (`~`), dynamic `$VAR`/`$(...)`/backtick expansion,
 * parent-traversal (`..`) climbing outside `root`, symlinks pointing outside
 * `root`, or absolute paths outside `root`.
 */
function codexCommandTextStaysWithinRoot(root: string, cwd: string, command: string): boolean {
  const trimmed = command.trim();
  if (!trimmed.length) return true;
  const { words, hasUnsafeExpansion } = tokenizeCommandWords(trimmed);
  if (hasUnsafeExpansion) return false;
  let atCommandHead = true;
  let afterDoubleDash = false;
  let currentCwd = cwd;
  const cwdStack: string[] = [];
  for (let i = 0; i < words.length; i += 1) {
    const word = words[i]!;
    if (word === "(") {
      cwdStack.push(currentCwd);
      atCommandHead = true;
      afterDoubleDash = false;
      continue;
    }
    if (word === ")") {
      currentCwd = cwdStack.pop() ?? cwd;
      atCommandHead = true;
      afterDoubleDash = false;
      continue;
    }
    if (word === ";" || word === "|" || word === "&") {
      atCommandHead = true;
      afterDoubleDash = false;
      continue;
    }
    if (word === ">" || word === "<") continue;
    if (atCommandHead && COMMAND_PREFIX_KEYWORDS.has(word)) {
      continue;
    }
    // Inline env assignment (`FOO=bar cd ..`) keeps the next word as command head.
    if (atCommandHead && /^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) {
      const assignedValue = word.slice(word.indexOf("=") + 1);
      if (!inspectCandidatePath(root, currentCwd, assignedValue, false)) return false;
      continue;
    }
    // Unwrap `bash -lc "<inner>"` / `/bin/zsh -lc "<inner>"` and inspect the inner script.
    if (atCommandHead) {
      const base = path.basename(word).toLowerCase();
      if (SHELL_WRAPPERS.has(base)) {
        const nextFlag = words[i + 1] ?? "";
        const script = words[i + 2];
        const trailing = words[i + 3];
        if (
          /^-[a-z]*c$/i.test(nextFlag)
          && typeof script === "string"
          && (trailing === undefined || SEGMENT_SEPARATORS.has(trailing))
        ) {
          if (!codexCommandTextStaysWithinRoot(root, currentCwd, script)) return false;
          atCommandHead = false;
          i += 2;
          continue;
        }
      }
      if (base === "popd") return false;
      if (base === "cd" || base === "pushd") {
        let j = i + 1;
        let stopOptions = false;
        while (j < words.length) {
          const arg = words[j]!;
          if (SEGMENT_SEPARATORS.has(arg)) break;
          if (!stopOptions && arg === "--") {
            stopOptions = true;
            j += 1;
            continue;
          }
          if (!stopOptions && arg.startsWith("-")) {
            const validFlag = base === "cd" ? /^-[LPe@]+$/.test(arg) : /^-n$/.test(arg);
            if (!validFlag) return false;
            j += 1;
            continue;
          }
          break;
        }
        const target = words[j];
        // Bare `cd`/`pushd` (or `cd -`, or multi-arg `cd old new`) cannot be proven safe.
        if (!target || SEGMENT_SEPARATORS.has(target)) return false;
        const afterTarget = words[j + 1];
        if (afterTarget !== undefined && !SEGMENT_SEPARATORS.has(afterTarget)) return false;
        const resolvedNext = resolveContainedDirectory(root, currentCwd, target);
        if (!resolvedNext) return false;
        currentCwd = resolvedNext;
        atCommandHead = false;
        i = j;
        continue;
      }
    }
    const isHead = atCommandHead;
    atCommandHead = false;
    if (!isHead && !afterDoubleDash && word === "--") {
      afterDoubleDash = true;
      continue;
    }
    // Strip leading `KEY=` or `--flag=` so paths in option values are inspected too.
    const eqIndex = word.indexOf("=");
    if (!isHead && !afterDoubleDash && word.startsWith("-") && eqIndex < 0) {
      // Short flags with attached path values (e.g. `-C../outside`, `-f/etc/passwd`).
      const attached = word.replace(/^-[A-Za-z]+/, "");
      if (attached.length > 0 && (attached.includes("/") || attached.includes("\\") || attached.startsWith("~") || attached.includes(".."))) {
        if (!inspectCandidatePath(root, currentCwd, attached, false)) return false;
      }
      continue;
    }
    const candidate = eqIndex > 0 && !word.startsWith("/") && !word.startsWith(".")
      ? word.slice(eqIndex + 1)
      : word;
    if (!inspectCandidatePath(root, currentCwd, candidate, isHead)) return false;
  }
  return true;
}

/** A command execution: its working directory, optional command text, and any escalation it asks for. */
export function codexCommandApprovalStaysWithinRoot(
  root: string,
  cwd: string | null | undefined,
  additionalPermissions: unknown,
  command?: string | null,
  options?: { allowNonFileSystem?: boolean },
): boolean {
  if (!codexApprovalPathStaysWithinRoot(root, cwd)) return false;
  if (typeof command === "string" && command.trim().length > 0) {
    const resolvedCwd = typeof cwd === "string" && cwd.trim().length ? cwd.trim() : root;
    if (!codexCommandTextStaysWithinRoot(root, resolvedCwd, command)) return false;
  }
  return additionalPermissions == null
    || codexPermissionsStayWithinRoot(root, cwd, additionalPermissions, options);
}
