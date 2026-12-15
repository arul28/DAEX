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

/**
 * A file request's paths, checked against the worktree.
 *
 * `paths` is the item's own list: an array once the item was read (empty when
 * the list could not be read whole), `null` when no item was read at all. A
 * requested grant root is binding and a host policy still requires it. With no
 * item to read, the request's grant root is the only evidence ADE has; with an
 * item, every path is checked and an incomplete list always asks. A grant root
 * never stands in for a list this build could not read: that is how an
 * unreadable outside path would slip through.
 */
export function codexFileApprovalStaysWithinRoot(
  root: string,
  grantRoot: unknown,
  paths: unknown,
  allowItemPaths: boolean,
): boolean {
  if (grantRoot != null && (typeof grantRoot !== "string" || !codexApprovalPathStaysWithinRoot(root, grantRoot))) return false;
  if (paths == null) return grantRoot != null;
  if (!Array.isArray(paths) || !paths.length) return false;
  if (grantRoot == null && !allowItemPaths) return false;
  return paths.every((file) => {
    if (typeof file !== "string" || !file || file !== file.trim()) return false;
    const stripped = stripExtendedLengthPrefix(file);
    if (process.platform === "win32" && /^[a-z]:(?![/\\])/i.test(stripped)) return false;
    return codexApprovalPathStaysWithinRoot(root, file);
  });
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
const POSIX_SHELL_WRAPPERS = new Set(["sh", "bash", "zsh", "dash", "sh.exe", "bash.exe", "zsh.exe", "dash.exe"]);
const POWERSHELL_WRAPPERS = new Set(["pwsh", "powershell", "pwsh.exe", "powershell.exe"]);
const COMMAND_PREFIX_KEYWORDS = new Set([
  "if", "then", "elif", "else", "do", "while", "until", "!", "time", "command", "builtin", "exec", "nohup", "{", "}",
]);
const SEGMENT_SEPARATORS = new Set([";", "|", "&", ")"]);
/** Directories one command may be in before the check stops tracking and asks instead. */
const MAX_TRACKED_CWDS = 16;
/** Letters in a short-flag cluster (`-xvf`) past which an attached path value is refused, not split. */
const MAX_FLAG_CLUSTER_LETTERS = 32;
/** PowerShell and cmd spellings of `cd`/`pushd`/`popd`. Not in bash, where `sl` is Sapling's CLI. */
const WINDOWS_CHANGE_DIRECTORY_COMMANDS = new Set(["chdir", "set-location", "sl"]);
const WINDOWS_PUSH_DIRECTORY_COMMANDS = new Set(["push-location"]);
const WINDOWS_POP_DIRECTORY_COMMANDS = new Set(["pop-location"]);

/**
 * How a shell splits a command line.
 *
 * The approval carries the command as text and does not say which shell runs
 * it. On Windows that may be PowerShell, cmd, or a POSIX shell (Git Bash), and
 * they disagree about the one character Windows paths are made of: bash eats
 * `\` as an escape, so `C:\Users\x` reads as `C:Usersx`, a relative name that
 * looks contained, while PowerShell and cmd run it as the absolute path. A
 * command must therefore stay inside the root under every dialect the host can
 * run it in, never only under the one that reads it most kindly.
 *
 *  - `posix`: `\` escapes (inside double quotes only before `$`, `` ` ``, `"`,
 *    `\`); `'` and `"` quote.
 *  - `powershell`: `\` is literal; `'` and `"` quote; `` ` `` escapes (refused).
 *  - `cmd`: `\` is literal; only `"` quotes; `^` escapes (dropped, so `C^:\x`
 *    reads as `C:\x`); `%NAME%` and `!NAME!` expand (refused).
 */
type ShellDialect = "posix" | "powershell" | "cmd";

/** Split a shell command string into rough words while preserving quote concatenation. */
function tokenizeCommandWords(
  command: string,
  dialect: ShellDialect,
): { words: string[]; hasUnsafeExpansion: boolean } {
  // PowerShell on macOS and Linux accepts `\` as a path separator too.
  const source = dialect === "cmd"
    ? command.replace(/\^/g, "")
    : dialect === "powershell" && process.platform !== "win32" ? command.replace(/\\/g, "/") : command;
  const words: string[] = [];
  let current = "";
  let inWord = false;
  let quote: "'" | '"' | null = null;
  let hasUnsafeExpansion = dialect === "cmd" && /%[^%\s]+%|![^!\s]+!/.test(source);
  const flush = () => {
    if (!inWord) return;
    words.push(current);
    current = "";
    inWord = false;
  };
  for (let i = 0; i < source.length; i += 1) {
    const ch = source[i]!;
    if (quote === "'") {
      if (ch === "'") quote = null;
      else current += ch;
      continue;
    }
    if (ch === "\\" && dialect === "posix" && i + 1 < source.length) {
      const next = source[i + 1]!;
      inWord = true;
      // Inside bash double quotes a backslash escapes only `$`, a backtick, `"`, `\` and a newline.
      if (quote === '"' && !/[$`"\\\n]/.test(next)) {
        current += ch;
        continue;
      }
      current += next;
      i += 1;
      continue;
    }
    // cmd expands neither `$` nor a backtick; its `%NAME%` is caught above.
    if (dialect !== "cmd" && (ch === "`" || (ch === "$" && source[i + 1] === "("))) {
      hasUnsafeExpansion = true;
    }
    if (dialect !== "cmd" && ch === "$" && i + 1 < source.length && /[A-Za-z_{]/.test(source[i + 1]!)) {
      hasUnsafeExpansion = true;
    }
    if (quote === '"') {
      if (ch === '"') quote = null;
      else current += ch;
      continue;
    }
    if (ch === '"' || (ch === "'" && dialect !== "cmd")) {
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
    // A PowerShell script block (`& {Set-Location ..}`, `if (x) {...}`) runs its
    // body as commands, so its braces end one command and start the next.
    if (dialect === "powershell" && (ch === "{" || ch === "}")) {
      flush();
      words.push(";");
      continue;
    }
    inWord = true;
    current += ch;
  }
  flush();
  return { words, hasUnsafeExpansion };
}

/** Rooted on POSIX or on Windows: `/x`, `\x`, `C:\x`, `C:/x`, `\\server\share`, `\\?\C:\x`. */
function isRootedCommandPath(candidate: string): boolean {
  return candidate.startsWith("/") || path.win32.isAbsolute(candidate);
}

/** A drive letter that does not start the word: drive-relative `C:x`, or `-Path:C:\x`, `'a C:\x'`. */
const WINDOWS_DRIVE_IN_WORD = /(^|[^A-Za-z0-9])[A-Za-z]:/;
/** PowerShell provider paths: `HKCU:\`, `Temp:\x`, `Env:X`, `FileSystem::C:\x`. */
const POWERSHELL_PROVIDER_PATH = new RegExp([
  String.raw`^[A-Za-z][\w.-]*:[\\/]`,
  String.raw`^(?:temp|env|hkcu|hklm|cert|wsman|function|alias|variable):`,
  // `FileSystem::C:\x`, `Registry::HKEY_CURRENT_USER`, `x::..\y`; `std::string` is left alone.
  String.raw`(?:^|[\\/])(?:filesystem|registry|environment|certificate|variable|function|alias|wsman)::`,
  String.raw`::(?:[A-Za-z]:|[\\/.~])`,
  // A .NET static call (`[IO.File]::WriteAllText(...)`) reaches the disk without a path word.
  String.raw`\]::`,
].join("|"), "i");

/**
 * Whether a word that is not itself rooted still names a place the root
 * cannot vouch for on Windows. Drive-relative `C:x` resolves against that
 * drive's own working directory, not the request's; a drive or provider path
 * inside a longer word (an option value, a quoted script) is re-read by
 * whatever receives it. Neither can be resolved here, so both are refused.
 */
function windowsWordNamesUnresolvablePlace(candidate: string): boolean {
  return WINDOWS_DRIVE_IN_WORD.test(candidate) || POWERSHELL_PROVIDER_PATH.test(candidate);
}

/**
 * A POSIX shell on Windows (Git Bash, MSYS, Cygwin) maps `/` to its own
 * install root and `/c/...` to a drive, not to the current drive's root that
 * Node resolves `/x` to, so a `/`-rooted word there cannot be placed.
 */
function posixShellRootIsUnknown(candidate: string, dialect: ShellDialect): boolean {
  return process.platform === "win32" && dialect === "posix" && candidate.startsWith("/");
}

function resolveContainedDirectory(
  root: string,
  currentCwd: string,
  target: string,
  dialect: ShellDialect,
): string | null {
  const trimmed = target.trim();
  if (!trimmed.length) return null;
  if (posixShellRootIsUnknown(trimmed, dialect)) return null;
  if (trimmed === "~" || /^~[^/\\]*([/\\]|$)/.test(trimmed)) return null;
  if (process.platform === "win32" && !isRootedCommandPath(trimmed) && windowsWordNamesUnresolvablePlace(trimmed)) {
    return null;
  }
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
  dialect: ShellDialect,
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
  const isRooted = isRootedCommandPath(candidate);
  const trustedHead = isHead && TRUSTED_SYSTEM_BIN_PREFIX.test(candidate);
  if (isRooted && candidate !== "/dev/null" && !trustedHead && posixShellRootIsUnknown(candidate, dialect)) return false;
  if (process.platform === "win32") {
    if (!isRooted && windowsWordNamesUnresolvablePlace(candidate)) return false;
    if (isRooted) {
      // A rooted word with a second drive or provider path after its root
      // (`C:\lane\a C:\Users\b` as one quoted word) is two paths to whatever re-reads it.
      const stripped = stripExtendedLengthPrefix(candidate);
      const rest = stripped.slice(path.win32.parse(stripped).root.length);
      if (windowsWordNamesUnresolvablePlace(rest)) return false;
    }
  }
  // Relative parent traversal (`..`, `../...`, `a/../../...`).
  if (candidate === ".." || /(^|[/\\])\.\.([/\\]|$)/.test(candidate)) {
    return codexPermissionPathStaysWithinRoot(root, currentCwd, candidate);
  }
  // Absolute POSIX or Windows paths.
  if (isRooted) {
    if (candidate === "/dev/null") return true;
    if (trustedHead) return true;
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

/** Whether an attached flag value looks enough like a path to inspect. */
function flagValueMayNamePath(value: string): boolean {
  return value.length > 0
    && (value.includes("/") || value.includes("\\") || value.startsWith("~") || value.includes("..")
      || /[A-Za-z]:/.test(value));
}

/**
 * The script a shell wrapper at `words[i]` runs, and the dialect it runs it in,
 * when the wrapper's whole invocation is `<shell> <flags> <script>`:
 * `bash -lc "<script>"`, `powershell.exe -NoProfile -Command "<script>"`.
 * `next` is the index of the script word.
 */
function shellWrapperScript(
  words: string[],
  i: number,
): { script: string; dialect: ShellDialect; next: number } | null {
  const base = path.win32.basename(words[i]!).toLowerCase();
  let j = i + 1;
  let dialect: ShellDialect;
  if (POSIX_SHELL_WRAPPERS.has(base)) {
    if (!/^-[a-z]*c$/i.test(words[j] ?? "")) return null;
    dialect = "posix";
  } else if (POWERSHELL_WRAPPERS.has(base)) {
    while (j < words.length) {
      const option = words[j]!;
      if (/^-(noprofile|nop|nologo|noninteractive|noni)$/i.test(option)) {
        j += 1;
        continue;
      }
      if (/^-(executionpolicy|ep)$/i.test(option) && /^(bypass|remotesigned|unrestricted)$/i.test(words[j + 1] ?? "")) {
        j += 2;
        continue;
      }
      break;
    }
    if (!/^-(command|c)$/i.test(words[j] ?? "")) return null;
    dialect = "powershell";
  } else {
    return null;
  }
  const script = words[j + 1];
  const trailing = words[j + 2];
  if (typeof script !== "string" || (trailing !== undefined && !SEGMENT_SEPARATORS.has(trailing))) return null;
  return { script, dialect, next: j + 1 };
}

/**
 * Whether a PowerShell invocation runs a script this check cannot read:
 * `-EncodedCommand` and its abbreviations (`-e`, `-ec`, `-enc`, ...). Only the
 * shell's own switches are read; a `-Command` script's `-Encoding` is not one.
 */
function powerShellRunsOpaqueScript(words: string[], i: number): boolean {
  if (!POWERSHELL_WRAPPERS.has(path.win32.basename(words[i]!).toLowerCase())) return false;
  for (let j = i + 1; j < words.length && !SEGMENT_SEPARATORS.has(words[j]!); j += 1) {
    const option = words[j]!;
    if (/^-(c|command|f|file)$/i.test(option)) return false;
    if (/^-(e|ec|en|enc|enco|encod|encode|encoded\w*)$/i.test(option)) return true;
  }
  return false;
}

/**
 * Inspect a shell command string for obvious escapes outside `root`:
 * home-directory expansion (`~`), dynamic `$VAR`/`$(...)`/backtick/`%VAR%`
 * expansion, parent-traversal (`..`) climbing outside `root`, symlinks
 * pointing outside `root`, or absolute paths outside `root`. On Windows the
 * command must pass under the POSIX, PowerShell and cmd readings alike; a
 * recognized shell wrapper's script is read only in that shell's dialect.
 */
function codexCommandTextStaysWithinRoot(root: string, cwd: string, command: string): boolean {
  const dialects: ShellDialect[] = process.platform === "win32" ? ["posix", "powershell", "cmd"] : ["posix"];
  return dialects.every((dialect) => commandTextStaysWithinRootInDialect(root, cwd, command, dialect));
}

function commandTextStaysWithinRootInDialect(
  root: string,
  cwd: string,
  command: string,
  dialect: ShellDialect,
): boolean {
  const trimmed = command.trim();
  if (!trimmed.length) return true;
  const { words, hasUnsafeExpansion } = tokenizeCommandWords(trimmed, dialect);
  if (hasUnsafeExpansion) return false;
  let atCommandHead = true;
  let afterDoubleDash = false;
  let redirectTarget = false;
  // Every directory the shell may be in at this word. A `cd` adds its target
  // rather than replacing the old one, because the `cd` may not run (`false &&
  // cd a/b`) or may fail (a missing directory); a relative path must stay
  // inside the root from all of them.
  let cwds = [cwd];
  const cwdStack: string[][] = [];
  const fromEveryCwd = (candidate: string, isHead: boolean) =>
    cwds.every((dir) => inspectCandidatePath(root, dir, candidate, isHead, dialect));
  for (let i = 0; i < words.length; i += 1) {
    const word = words[i]!;
    if (word === "(") {
      cwdStack.push(cwds);
      atCommandHead = true;
      afterDoubleDash = false;
      redirectTarget = false;
      continue;
    }
    if (word === ")") {
      // Only a POSIX `( ... )` is a subshell. PowerShell and cmd groups run in
      // the same shell, so a `Set-Location` inside one outlives the `)`.
      const saved = cwdStack.pop() ?? [cwd];
      if (dialect === "posix") cwds = saved;
      atCommandHead = true;
      afterDoubleDash = false;
      redirectTarget = false;
      continue;
    }
    if (word === ">" || word === "<") {
      redirectTarget = true;
      continue;
    }
    // `>&file` / `>&2`: the `&` belongs to the redirection, not a new command.
    if (word === "&" && redirectTarget) continue;
    if (word === ";" || word === "|" || word === "&") {
      atCommandHead = true;
      afterDoubleDash = false;
      redirectTarget = false;
      continue;
    }
    // A redirection target (`>/usr/local/bin/x`, `2>C:\x`) is a file written or
    // read, never the command, so it can neither take the head nor pass as a
    // trusted system binary.
    if (redirectTarget) {
      redirectTarget = false;
      if (!fromEveryCwd(word, false)) return false;
      continue;
    }
    if (atCommandHead && COMMAND_PREFIX_KEYWORDS.has(word)) {
      continue;
    }
    // Inline env assignment (`FOO=bar cd ..`) keeps the next word as command head.
    if (atCommandHead && /^[A-Za-z_][A-Za-z0-9_]*=/.test(word)) {
      const assignedValue = word.slice(word.indexOf("=") + 1);
      if (!fromEveryCwd(assignedValue, false)) return false;
      continue;
    }
    // Unwrap `bash -lc "<inner>"` / `powershell -Command "<inner>"` and inspect the inner script.
    if (atCommandHead) {
      if (powerShellRunsOpaqueScript(words, i)) return false;
      const wrapped = shellWrapperScript(words, i);
      if (wrapped) {
        // The wrapper is itself the program that runs: `/tmp/pwsh` is not PowerShell.
        if (!fromEveryCwd(word, true)) return false;
        if (!cwds.every((dir) => commandTextStaysWithinRootInDialect(root, dir, wrapped.script, wrapped.dialect))) {
          return false;
        }
        atCommandHead = false;
        i = wrapped.next;
        continue;
      }
      const base = path.win32.basename(word).toLowerCase();
      const windowsSpelling = dialect !== "posix";
      if (base === "popd" || (windowsSpelling && WINDOWS_POP_DIRECTORY_COMMANDS.has(base))) return false;
      const isChangeDirectory = base === "cd" || (windowsSpelling && WINDOWS_CHANGE_DIRECTORY_COMMANDS.has(base));
      const isPushDirectory = base === "pushd" || (windowsSpelling && WINDOWS_PUSH_DIRECTORY_COMMANDS.has(base));
      if (isChangeDirectory || isPushDirectory) {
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
            // PowerShell's `Set-Location -Path src` / `-LiteralPath src` name the target next.
            const validFlag = (windowsSpelling && /^-(path|literalpath|lp)$/i.test(arg))
              || (isChangeDirectory ? /^-[LPe@]+$/.test(arg) : /^-n$/.test(arg));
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
        const nextCwds = [...cwds];
        for (const dir of cwds) {
          const resolvedNext = resolveContainedDirectory(root, dir, target, dialect);
          if (!resolvedNext) return false;
          if (!nextCwds.includes(resolvedNext)) nextCwds.push(resolvedNext);
        }
        if (nextCwds.length > MAX_TRACKED_CWDS) return false;
        cwds = nextCwds;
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
      // Short flags with attached path values (`-C../outside`, `-f/etc/passwd`,
      // PowerShell's `-Path:..\..\x`). Where the flag ends is not knowable
      // (`-fC:\x` is `-f` + `C:\x`), so every split after the first letter is read.
      // Only a word with a path character can yield a path value (see flagValueMayNamePath).
      if (!/[/\\~:]|\.\./.test(word)) continue;
      const flagLetters = /^-([A-Za-z]+)/.exec(word)?.[1].length ?? 0;
      // No real flag cluster is this long; reading every split of one costs O(n²).
      if (flagLetters > MAX_FLAG_CLUSTER_LETTERS) return false;
      for (let k = 1; k <= Math.max(flagLetters, 1); k += 1) {
        const value = word.slice(1 + k).replace(/^:/, "");
        if (!flagValueMayNamePath(value)) continue;
        if (!fromEveryCwd(value, false)) return false;
      }
      continue;
    }
    // A rooted word keeps its `=` (`C:\a=b`, `/a=b`): the whole word is the path.
    const candidate = eqIndex > 0 && !isRootedCommandPath(word) && !word.startsWith(".")
      ? word.slice(eqIndex + 1)
      : word;
    if (!fromEveryCwd(candidate, isHead)) return false;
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
