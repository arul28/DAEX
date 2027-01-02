/**
 * Workspace index and watchers for two-way workspace sync.
 *
 * Each peer keeps an indexed inventory of the files it may exchange. The source
 * and the runner both use this same module: a healthy no-op returns the same
 * cursor without touching the tree, a changed tree is reconciled from the
 * watcher and a bounded journal, and an uncertain or expired cursor falls back
 * to a full reset snapshot. Hash and stat caches live in the caller's state
 * directory, outside the synced inventory (and are excluded if a caller puts
 * that directory inside the workspace).
 */

import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { ADE_DIR_NAMES } from "../../../shared/adeDirNames";
import type { WorkspaceChange, WorkspaceDelta, WorkspaceEntry, WorkspacePolicy, WorkspaceScanOptions } from "../../../shared/types/workspaceSync";
import { runGit } from "../git/git";
import { isPathInside, pathKey, pathsEqual } from "../shared/pathCompare";
import { watchTree, type TreeWatcher } from "../shared/treeWatcher";
import { writeTextAtomic } from "../shared/utils";

const STATE_VERSION = 1;
const CURSOR_PREFIX = "ws1";
const MAX_JOURNAL_REVISIONS = 256;
const MAX_JOURNAL_ITEMS = 8192;
/** Files modified inside this margin of the scan are hashed instead of trusting their stat. */
const RACY_WINDOW_NS = 2_000_000_000n;
const HASH_RETRY_LIMIT = 3;
const LSTAT_CONCURRENCY = 24;
const GIT_ATTR_CHUNK = 500;
const GIT_LIST_CHUNK = 200;
const WATCH_DEBOUNCE_MS = 25;
const WATCH_MAX_WAIT_MS = 120;
const MAX_PENDING_DIRTY_PATHS = 256;
const MAX_BURST_EVENTS = 1024;

const PROTECTED_SEGMENTS = new Set([".git", ".hg", ".svn", ...ADE_DIR_NAMES].map((name) => name.toLowerCase()));
const BULK_DIRS = new Set([
  "node_modules",
  "bower_components",
  ".pnpm-store",
  ".yarn",
  ".venv",
  "venv",
  "virtualenv",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  ".tox",
  ".nox",
  ".gradle",
  ".m2",
  ".next",
  ".nuxt",
  ".turbo",
  ".parcel-cache",
  ".svelte-kit",
  ".angular",
  ".cache",
  ".expo",
  ".expo-shared",
  ".dart_tool",
  ".pub-cache",
  ".nyc_output",
  "deriveddata",
  ".build",
  ".swiftpm",
  "pods",
  "xcuserdata",
  "build",
  "dist",
  "out",
  "target",
  "coverage",
  "cmakefiles",
]);
const SENSITIVE_DIRS = new Set([".ssh", ".aws", ".gnupg", ".kube", ".azure", ".gcloud"]);
const GIT_META_FILES = new Set([
  "HEAD",
  "index",
  "packed-refs",
  "ORIG_HEAD",
  "FETCH_HEAD",
  "MERGE_HEAD",
  "CHERRY_PICK_HEAD",
  "REVERT_HEAD",
  "REBASE_HEAD",
  "BISECT_HEAD",
  "AUTO_MERGE",
]);

type ParsedRelative = { normalized: string; segments: string[] };
type NormalizedPolicy = { privateFiles: string[]; artifacts: string[] };
type TextPolicy = "none" | "text";
export type WorkspaceTextEol = "lf" | "crlf";
export type WorkspaceTextMode = { text: boolean; eol: WorkspaceTextEol | null };
export type WorkspaceHostIntent =
  | { kind: "file" }
  | { kind: "executable"; sha256?: string }
  | { kind: "symlink"; target: string };
type HostIntents = { known: boolean; entries: Record<string, WorkspaceHostIntent> };
type CacheRecord = {
  kind: WorkspaceEntry["kind"];
  sha256: string;
  textHash?: string;
  textPolicy: TextPolicy;
  gitMode: string | null;
  size: string;
  mtimeNs: string;
  ctimeNs: string;
  ino: string;
  dev: string;
  mode: string;
  ambiguous: boolean;
};
type JournalRecord = { revision: number; entries: WorkspaceEntry[]; deleted: string[]; excluded?: string[] };
type PersistedState = {
  version: number;
  rootFingerprint: string;
  policyKey: string;
  generation: string;
  revision: number;
  gitRepo: boolean;
  entries: Record<string, WorkspaceEntry>;
  cache: Record<string, CacheRecord>;
  journal: JournalRecord[];
};
type Options = { root: string; stateDir: string; policy?: WorkspacePolicy; onDirty?: () => void };
type PathInspection =
  | { status: "absent" }
  | { status: "skip" }
  | { status: "present"; entry: WorkspaceEntry; cache: CacheRecord | null };
type GitIgnoreRule = { baseRel: string; regex: RegExp; dirOnly: boolean; negated: boolean };
type AttrRule = {
  baseRel: string;
  regex: RegExp;
  text?: "set" | "unset" | "auto" | "unspecified";
  eol?: "lf" | "crlf" | "unspecified";
};

const warnedKeys = new Set<string>();
function warnOnce(key: string, message: string): void {
  if (warnedKeys.has(key)) return;
  warnedKeys.add(key);
  console.warn(`[workspace_index] ${message}`);
}

function parseWorkspaceRelative(raw: string): ParsedRelative | null {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > 4096 || raw.includes("\0")) return null;
  if (raw.includes("\\") || raw.startsWith("/") || raw.endsWith("/") || /^[A-Za-z]:/.test(raw)) return null;
  if (/[\u0000-\u001f\u007f]/.test(raw)) return null;
  const segments = raw.split("/");
  for (const segment of segments) {
    if (segment === "" || segment === "." || segment === "..") return null;
    if (/[:<>"|?*]/.test(segment) || /[. ]$/.test(segment)) return null;
    if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(segment)) return null;
  }
  return { normalized: segments.join("/"), segments };
}

function isBulkIgnoredFileName(lower: string): boolean {
  if (
    lower === ".ds_store"
    || lower === "thumbs.db"
    || lower === "desktop.ini"
    || lower === ".eslintcache"
    || lower === ".coverage"
  ) {
    return true;
  }
  return [
    ".xcuserstate",
    ".tsbuildinfo",
    ".pyc",
    ".pyo",
    ".o",
    ".obj",
    ".a",
    ".so",
    ".dylib",
    ".dll",
    ".exe",
    ".class",
    ".log",
    ".swp",
    ".swo",
    ".tmp",
    "~",
  ].some((suffix) => lower.endsWith(suffix));
}

function isSensitiveFileName(lower: string): boolean {
  if (/^\.env(\..+)?$/.test(lower)) return !/\.(example|sample|template)$/.test(lower);
  if (/\.(p8|p12|pfx|pem|key|mobileprovision|provisionprofile|keystore|jks|ppk|kdbx)$/.test(lower)) return true;
  if (/^id_(rsa|dsa|ecdsa|ed25519)(\.pub)?$/.test(lower)) return true;
  if (
    lower === ".netrc"
    || lower === "_netrc"
    || lower === ".npmrc"
    || lower === ".pypirc"
    || lower === ".git-credentials"
    || lower === ".htpasswd"
    || lower === ".pgpass"
    || lower === ".dockercfg"
    || lower === "credentials.json"
  ) {
    return true;
  }
  if (/^(service-account|serviceaccount|client-secret|client_secret).*\.json$/.test(lower)) return true;
  return lower.endsWith(".secret");
}

function normalizePolicy(policy?: WorkspacePolicy): NormalizedPolicy {
  const normalizeList = (list?: readonly string[]): string[] => {
    const seen = new Set<string>();
    for (const raw of list ?? []) {
      if (typeof raw !== "string") continue;
      const trimmed = raw.trim().replace(/\\/g, "/").replace(/^\.\/+/, "").replace(/\/+$/, "");
      const parsed = parseWorkspaceRelative(trimmed);
      if (parsed) seen.add(parsed.normalized);
    }
    return [...seen].sort();
  };
  return {
    privateFiles: normalizeList(policy?.privateFiles),
    artifacts: normalizeList(policy?.artifacts),
  };
}

function grantMatches(relative: string, grants: readonly string[]): boolean {
  const fold = process.platform === "win32" || process.platform === "darwin";
  const rel = fold ? relative.normalize("NFC").toLowerCase() : relative;
  for (const rawGrant of grants) {
    const grant = fold ? rawGrant.normalize("NFC").toLowerCase() : rawGrant;
    if (rel === grant || rel.startsWith(`${grant}/`)) return true;
  }
  return false;
}

function grantUnder(relative: string, grants: readonly string[]): boolean {
  for (const grant of grants) {
    if (grant === relative || grant.startsWith(`${relative}/`)) return true;
  }
  return false;
}

function isAllowedParsed(parsed: ParsedRelative, policy: NormalizedPolicy): boolean {
  const lowerSegments = parsed.segments.map((segment) => segment.toLowerCase());
  if (lowerSegments.some((segment) => PROTECTED_SEGMENTS.has(segment) || segment.startsWith(".ade-workspace-sync-"))) return false;
  const privateGranted = grantMatches(parsed.normalized, policy.privateFiles);
  if (lowerSegments.some((segment) => SENSITIVE_DIRS.has(segment) || isSensitiveFileName(segment))) {
    return privateGranted;
  }
  const last = lowerSegments[lowerSegments.length - 1] ?? "";
  const bulkIgnored = lowerSegments.some((segment) => BULK_DIRS.has(segment)) || isBulkIgnoredFileName(last);
  if (bulkIgnored) return privateGranted || grantMatches(parsed.normalized, policy.artifacts);
  return true;
}

/**
 * Whether a receiver (or sender) may exchange this relative workspace path.
 * Protected metadata is never allowed; explicit private-file and artifact
 * grants bypass private-file and bulk-ignore defaults for that path, but never
 * metadata. Paths use `/` separators (Windows-style input is normalized).
 */
export function isWorkspacePathAllowed(relative: string, policy?: WorkspacePolicy): boolean {
  const parsed = parseWorkspaceRelative(relative);
  if (!parsed) return false;
  return isAllowedParsed(parsed, normalizePolicy(policy));
}

/**
 * Whether a workspace path is covered by an explicit local private-file grant.
 * A directory grant covers every path beneath it, exactly as the index policy
 * does, so callers that must keep private bytes out of conflicts and away from
 * runner overwrites share one definition.
 */
export function isPrivateFilePath(relative: string, policy?: WorkspacePolicy): boolean {
  const parsed = parseWorkspaceRelative(relative);
  if (!parsed) return false;
  return grantMatches(parsed.normalized, normalizePolicy(policy).privateFiles);
}

const HOST_INTENTS_VERSION = 1;

function canonicalHostRoot(root: string): string {
  let resolved = path.resolve(root);
  try {
    const realpath = fs.realpathSync.native ?? fs.realpathSync;
    resolved = realpath(resolved);
  } catch {
    // A missing root still gets a stable key from its resolved spelling.
  }
  return pathKey(resolved);
}

/** Path of the per-root host intent sidecar shared by the index and receiver. */
export function workspaceHostIntentsFile(stateDir: string, root: string): string {
  const key = hashText(canonicalHostRoot(root));
  return path.join(path.resolve(stateDir), `workspace-host-intents-${key.slice(0, 16)}.json`);
}

function hostIntentKey(relative: string): string {
  return process.platform === "win32" ? relative.normalize("NFC").toLowerCase() : relative;
}

function isWorkspaceHostIntent(value: unknown, relative: string): value is WorkspaceHostIntent {
  if (!value || typeof value !== "object" || Array.isArray(value)) return false;
  const intent = value as Record<string, unknown>;
  if (intent.kind === "file") return true;
  if (intent.kind === "executable") {
    return intent.sha256 === undefined || (typeof intent.sha256 === "string" && /^[0-9a-f]{64}$/i.test(intent.sha256));
  }
  if (intent.kind === "symlink") {
    if (typeof intent.target !== "string") return false;
    return normalizeSymlinkTarget(relative, intent.target) === intent.target;
  }
  return false;
}

/**
 * Read the receiver's recorded host intents (Windows executable intent and
 * symlink placeholders). `known` distinguishes an explicit empty record from a
 * missing or damaged sidecar so legacy executable entries can still be kept.
 */
export function readWorkspaceHostIntents(stateDir: string, root: string): HostIntents {
  let text: string;
  try {
    text = fs.readFileSync(workspaceHostIntentsFile(stateDir, root), "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code !== "ENOENT") warnOnce(`host-intents-read:${code ?? "unknown"}`, "host file intents could not be read");
    return { known: false, entries: {} };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    warnOnce("host-intents-parse", "host file intents are damaged; ignoring them");
    return { known: false, entries: {} };
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return { known: false, entries: {} };
  const candidate = parsed as { version?: unknown; entries?: unknown };
  if (candidate.version !== HOST_INTENTS_VERSION || !candidate.entries || typeof candidate.entries !== "object" || Array.isArray(candidate.entries)) {
    return { known: false, entries: {} };
  }
  const entries: Record<string, WorkspaceHostIntent> = {};
  for (const [rawPath, rawIntent] of Object.entries(candidate.entries as Record<string, unknown>)) {
    const parsedPath = parseWorkspaceRelative(rawPath);
    if (!parsedPath || !isWorkspaceHostIntent(rawIntent, parsedPath.normalized)) continue;
    entries[hostIntentKey(parsedPath.normalized)] = rawIntent;
  }
  return { known: true, entries };
}

export function writeWorkspaceHostIntents(
  stateDir: string,
  root: string,
  entries: Readonly<Record<string, WorkspaceHostIntent>>,
): void {
  const sorted = Object.fromEntries(
    Object.entries(entries).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0)),
  );
  writeTextAtomic(
    workspaceHostIntentsFile(stateDir, root),
    `${JSON.stringify({ version: HOST_INTENTS_VERSION, entries: sorted })}\n`,
    { mode: 0o600 },
  );
}

export function workspaceHostIntentKey(relative: string): string {
  return hostIntentKey(relative);
}

function directoryTraversable(relative: string, policy: NormalizedPolicy): boolean {
  const parsed = parseWorkspaceRelative(relative);
  if (!parsed) return false;
  if (isAllowedParsed(parsed, policy)) return true;
  const lowerSegments = parsed.segments.map((segment) => segment.toLowerCase());
  if (lowerSegments.some((segment) => PROTECTED_SEGMENTS.has(segment) || segment.startsWith(".ade-workspace-sync-"))) return false;
  return grantUnder(parsed.normalized, policy.privateFiles) || grantUnder(parsed.normalized, policy.artifacts);
}

function toRelativeSlash(rootAbs: string, absolute: string): string | null {
  const rel = path.relative(rootAbs, absolute);
  if (path.isAbsolute(rel)) return null;
  if (rel === "" || rel === ".") return "";
  const slash = rel.split(path.sep).join("/");
  if (slash === ".." || slash.startsWith("../")) return null;
  return slash;
}

function absoluteFromRelative(rootAbs: string, relative: string): string {
  return path.join(rootAbs, ...relative.split("/"));
}

function hashText(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function entriesEqual(left: WorkspaceEntry | null | undefined, right: WorkspaceEntry | null | undefined): boolean {
  if (!left || !right) return left === right;
  return left.path === right.path
    && left.kind === right.kind
    && left.size === right.size
    && left.sha256 === right.sha256
    && left.textHash === right.textHash
    && left.target === right.target;
}

function isWorkspaceEntry(value: unknown): value is WorkspaceEntry {
  if (!value || typeof value !== "object") return false;
  const entry = value as Record<string, unknown>;
  if (typeof entry.path !== "string" || !parseWorkspaceRelative(entry.path)) return false;
  if (entry.kind !== "file" && entry.kind !== "executable" && entry.kind !== "symlink") return false;
  if (typeof entry.size !== "number" || !Number.isSafeInteger(entry.size) || entry.size < 0) return false;
  if (typeof entry.sha256 !== "string" || !/^[0-9a-f]{64}$/i.test(entry.sha256)) return false;
  if (entry.textHash !== undefined && (typeof entry.textHash !== "string" || !/^[0-9a-f]{64}$/i.test(entry.textHash))) return false;
  if (entry.target !== undefined && typeof entry.target !== "string") return false;
  return true;
}

function parseCursor(raw: string): { generation: string; revision: number } | null {
  if (!raw.startsWith(`${CURSOR_PREFIX}:`)) return null;
  const parts = raw.split(":");
  if (parts.length !== 3) return null;
  const generation = parts[1] ?? "";
  const revisionText = parts[2] ?? "";
  if (!generation || !/^\d+$/.test(revisionText)) return null;
  const revision = Number(revisionText);
  if (!Number.isSafeInteger(revision) || revision < 0) return null;
  return { generation, revision };
}

function makeCursor(generation: string, revision: number): string {
  return `${CURSOR_PREFIX}:${generation}:${revision}`;
}

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function globToRegexSource(pattern: string): string {
  let out = "";
  for (let index = 0; index < pattern.length;) {
    const char = pattern[index]!;
    if (char === "*") {
      if (pattern[index + 1] === "*") {
        if (pattern[index + 2] === "/") {
          out += "(?:.*/)?";
          index += 3;
        } else {
          out += ".*";
          index += 2;
        }
      } else {
        out += "[^/]*";
        index += 1;
      }
      continue;
    }
    if (char === "?") {
      out += "[^/]";
      index += 1;
      continue;
    }
    if (char === "[") {
      let cursor = index + 1;
      if (pattern[cursor] === "!" || pattern[cursor] === "^") cursor += 1;
      let closed = false;
      while (cursor < pattern.length) {
        if (pattern[cursor] === "]" && cursor > index + 1) {
          closed = true;
          break;
        }
        cursor += 1;
      }
      if (closed) {
        let body = pattern.slice(index + 1, cursor);
        if (body.startsWith("!")) body = `^${body.slice(1)}`;
        out += `[${body}]`;
        index = cursor + 1;
        continue;
      }
    }
    if (char === "\\" && index + 1 < pattern.length) {
      out += escapeRegex(pattern[index + 1]!);
      index += 2;
      continue;
    }
    out += escapeRegex(char);
    index += 1;
  }
  return out;
}

function compileGitignoreLine(rawLine: string, baseRel: string): GitIgnoreRule | null {
  let line = rawLine.replace(/\r$/, "");
  line = line.replace(/(?<!\\)\s+$/, "");
  if (!line || line.startsWith("#")) return null;
  let negated = false;
  if (line.startsWith("!") && !line.startsWith("\\!")) {
    negated = true;
    line = line.slice(1);
  } else if (line.startsWith("\\!")) {
    line = line.slice(1);
  }
  let dirOnly = false;
  if (line.endsWith("/") && !line.endsWith("\\/")) {
    dirOnly = true;
    line = line.slice(0, -1);
  }
  let anchored = false;
  if (line.startsWith("/")) {
    anchored = true;
    line = line.slice(1);
  }
  if (!line) return null;
  if (line.includes("/")) anchored = true;
  const source = globToRegexSource(line);
  const regex = anchored ? new RegExp(`^${source}$`) : new RegExp(`(?:^|/)${source}$`);
  return { baseRel, regex, dirOnly, negated };
}

function parseGitignore(content: string, baseRel: string): GitIgnoreRule[] {
  const rules: GitIgnoreRule[] = [];
  for (const line of content.split("\n")) {
    const rule = compileGitignoreLine(line, baseRel);
    if (rule) rules.push(rule);
  }
  return rules;
}

function isIgnoredByRules(rules: readonly GitIgnoreRule[], relative: string, isDir: boolean): boolean {
  let ignored = false;
  for (const rule of rules) {
    if (rule.baseRel) {
      if (!relative.startsWith(`${rule.baseRel}/`)) continue;
    }
    const sub = rule.baseRel ? relative.slice(rule.baseRel.length + 1) : relative;
    if (!sub) continue;
    if (rule.dirOnly && !isDir) continue;
    if (rule.regex.test(sub)) ignored = !rule.negated;
  }
  return ignored;
}

function splitAttributeTokens(line: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quoted = false;
  for (let index = 0; index < line.length; index += 1) {
    const char = line[index]!;
    if (char === "\\" && index + 1 < line.length) {
      current += line[++index]!;
      continue;
    }
    if (char === '"') {
      quoted = !quoted;
      continue;
    }
    if (!quoted && /\s/.test(char)) {
      if (current) {
        tokens.push(current);
        current = "";
      }
      continue;
    }
    current += char;
  }
  if (current) tokens.push(current);
  return tokens;
}

function parseAttributeFile(content: string, baseRel: string): AttrRule[] {
  const rules: AttrRule[] = [];
  for (const rawLine of content.split("\n")) {
    const line = rawLine.replace(/\r$/, "").trim();
    if (!line || line.startsWith("#")) continue;
    const tokens = splitAttributeTokens(line);
    if (tokens.length < 2) continue;
    let pattern = tokens[0]!;
    if (pattern.startsWith("!")) continue;
    let anchored = false;
    if (pattern.startsWith("/")) {
      anchored = true;
      pattern = pattern.slice(1);
    }
    if (!pattern) continue;
    if (pattern.includes("/")) anchored = true;
    const source = globToRegexSource(pattern);
    const regex = anchored ? new RegExp(`^${source}$`) : new RegExp(`(?:^|/)${source}$`);
    const rule: AttrRule = { baseRel, regex };
    for (const token of tokens.slice(1)) {
      if (token === "text") rule.text = "set";
      else if (token === "-text") rule.text = "unset";
      else if (token === "text=auto") rule.text = "auto";
      else if (token === "!text") rule.text = "unspecified";
      else if (token === "binary") rule.text = "unset";
      else if (token === "eol=lf") rule.eol = "lf";
      else if (token === "eol=crlf") rule.eol = "crlf";
      else if (token === "-eol" || token === "!eol") rule.eol = "unspecified";
    }
    rules.push(rule);
  }
  return rules;
}

function textPolicyFromAttributes(text: string | undefined, eol: string | undefined): TextPolicy {
  if (text === "unset") return "none";
  if (text === "set" || text === "auto") return "text";
  if (eol === "lf" || eol === "crlf") return "text";
  return "none";
}

function textModeFromAttributes(text: string | undefined, eol: string | undefined): WorkspaceTextMode {
  if (textPolicyFromAttributes(text, eol) !== "text") return { text: false, eol: null };
  return { text: true, eol: eol === "lf" || eol === "crlf" ? eol : null };
}

async function readOptionalTextFile(absPath: string): Promise<string | null> {
  try {
    return await fs.promises.readFile(absPath, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT" || code === "ENOTDIR" || code === "EISDIR") return null;
    warnOnce(`read:${code ?? "unknown"}`, `could not read a metadata file (${code ?? "error"}); continuing without it`);
    return null;
  }
}

async function resolveTextModesNonGit(rootAbs: string, relativePaths: readonly string[]): Promise<Map<string, WorkspaceTextMode>> {
  const cachedFiles = new Map<string, AttrRule[]>();
  const result = new Map<string, WorkspaceTextMode>();
  for (const relative of relativePaths) {
    const parts = relative.split("/");
    const directories: string[] = [""];
    let directory = "";
    for (let index = 0; index < parts.length - 1; index += 1) {
      directory = directory ? `${directory}/${parts[index]}` : parts[index]!;
      directories.push(directory);
    }
    let text: string | undefined;
    let eol: string | undefined;
    for (const dir of directories) {
      const absDir = dir ? absoluteFromRelative(rootAbs, dir) : rootAbs;
      const attrPath = path.join(absDir, ".gitattributes");
      let rules = cachedFiles.get(attrPath);
      if (rules === undefined) {
        const content = await readOptionalTextFile(attrPath);
        rules = content === null ? [] : parseAttributeFile(content, dir);
        cachedFiles.set(attrPath, rules);
      }
      const sub = dir ? (relative.startsWith(`${dir}/`) ? relative.slice(dir.length + 1) : "") : relative;
      if (!sub) continue;
      for (const rule of rules) {
        if (rule.regex.test(sub)) {
          if (rule.text !== undefined) text = rule.text;
          if (rule.eol !== undefined) eol = rule.eol;
        }
      }
    }
    result.set(relative, textModeFromAttributes(text, eol));
  }
  return result;
}

async function isIgnoredNonGit(rootAbs: string, relative: string): Promise<boolean> {
  const parts = relative.split("/");
  const rules: GitIgnoreRule[] = [];
  let directory = "";
  const directories: string[] = [""];
  for (let index = 0; index < parts.length - 1; index += 1) {
    directory = directory ? `${directory}/${parts[index]}` : parts[index]!;
    directories.push(directory);
  }
  for (const dir of directories) {
    const absDir = dir ? absoluteFromRelative(rootAbs, dir) : rootAbs;
    const content = await readOptionalTextFile(path.join(absDir, ".gitignore"));
    if (content !== null) rules.push(...parseGitignore(content, dir));
  }
  let prefix = "";
  for (let index = 0; index < parts.length - 1; index += 1) {
    prefix = prefix ? `${prefix}/${parts[index]}` : parts[index]!;
    if (isIgnoredByRules(rules, prefix, true)) return true;
  }
  return isIgnoredByRules(rules, relative, false);
}

async function isGitRepo(rootAbs: string): Promise<boolean> {
  try {
    await fs.promises.lstat(path.join(rootAbs, ".git"));
    return true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return false;
    throw error;
  }
}

function parseStageModes(stdout: string): Map<string, string> {
  const modes = new Map<string, string>();
  for (const line of stdout.split("\0")) {
    if (!line) continue;
    const match = /^(\d{6}) [0-9a-fA-F]+ (\d)\t(.*)$/s.exec(line);
    if (!match) continue;
    const [, mode = "", stage = "", file = ""] = match;
    if (stage !== "0" || !file) continue;
    if (mode === "100755" || mode === "120000") modes.set(file, mode);
  }
  return modes;
}

async function gitListAll(rootAbs: string): Promise<{ ok: boolean; paths: string[]; modes: Map<string, string> }> {
  try {
    const env = { GIT_OPTIONAL_LOCKS: "0" };
    const [listed, staged] = await Promise.all([
      runGit(["ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
        cwd: rootAbs,
        timeoutMs: 60_000,
        maxOutputBytes: 128 * 1024 * 1024,
        rawStdout: true,
        env,
      }),
      runGit(["ls-files", "-z", "--stage"], {
        cwd: rootAbs,
        timeoutMs: 60_000,
        maxOutputBytes: 128 * 1024 * 1024,
        rawStdout: true,
        env,
      }),
    ]);
    if (listed.exitCode !== 0 || listed.timedOut || listed.stdoutTruncated) return { ok: false, paths: [], modes: new Map() };
    const listedText = (listed.stdoutBuffer ?? Buffer.from(listed.stdout)).toString("utf8");
    const paths = listedText.split("\0").filter(Boolean);
    const modes = staged.exitCode === 0 && !staged.timedOut && !staged.stdoutTruncated
      ? parseStageModes((staged.stdoutBuffer ?? Buffer.from(staged.stdout)).toString("utf8"))
      : new Map<string, string>();
    return { ok: true, paths, modes };
  } catch {
    return { ok: false, paths: [], modes: new Map() };
  }
}

async function gitListSubset(
  rootAbs: string,
  relativePaths: readonly string[],
): Promise<{ ok: boolean; listed: Set<string>; modes: Map<string, string> }> {
  const listed = new Set<string>();
  const modes = new Map<string, string>();
  const env = { GIT_OPTIONAL_LOCKS: "0", GIT_LITERAL_PATHSPECS: "1" };
  for (let offset = 0; offset < relativePaths.length; offset += GIT_LIST_CHUNK) {
    const chunk = relativePaths.slice(offset, offset + GIT_LIST_CHUNK);
    try {
      const [listResult, stageResult] = await Promise.all([
        runGit(["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ...chunk], {
          cwd: rootAbs,
          timeoutMs: 30_000,
          maxOutputBytes: 32 * 1024 * 1024,
          rawStdout: true,
          env,
        }),
        runGit(["ls-files", "-z", "--stage", "--", ...chunk], {
          cwd: rootAbs,
          timeoutMs: 30_000,
          maxOutputBytes: 32 * 1024 * 1024,
          rawStdout: true,
          env,
        }),
      ]);
      if (listResult.exitCode !== 0 || listResult.timedOut || listResult.stdoutTruncated) {
        return { ok: false, listed: new Set(), modes: new Map() };
      }
      const listText = (listResult.stdoutBuffer ?? Buffer.from(listResult.stdout)).toString("utf8");
      for (const file of listText.split("\0")) if (file) listed.add(file);
      if (stageResult.exitCode === 0 && !stageResult.timedOut && !stageResult.stdoutTruncated) {
        const stageText = (stageResult.stdoutBuffer ?? Buffer.from(stageResult.stdout)).toString("utf8");
        for (const [file, mode] of parseStageModes(stageText)) modes.set(file, mode);
      }
    } catch {
      return { ok: false, listed: new Set(), modes: new Map() };
    }
  }
  return { ok: true, listed, modes };
}

async function getGitTextModes(rootAbs: string, relativePaths: readonly string[]): Promise<Map<string, WorkspaceTextMode>> {
  const result = new Map<string, WorkspaceTextMode>();
  for (let offset = 0; offset < relativePaths.length; offset += GIT_ATTR_CHUNK) {
    const chunk = relativePaths.slice(offset, offset + GIT_ATTR_CHUNK);
    let parsedChunk = true;
    try {
      const response = await runGit(["check-attr", "-z", "--stdin", "text", "eol"], {
        cwd: rootAbs,
        timeoutMs: 15_000,
        maxOutputBytes: 32 * 1024 * 1024,
        rawStdout: true,
        stdin: `${chunk.join("\0")}\0`,
        env: { GIT_OPTIONAL_LOCKS: "0" },
      });
      if (response.exitCode !== 0 || response.timedOut || response.stdoutTruncated) {
        parsedChunk = false;
      } else {
        const tokens = (response.stdoutBuffer ?? Buffer.from(response.stdout)).toString("utf8").split("\0");
        const attrs = new Map<string, { text?: string; eol?: string }>();
        for (let index = 0; index + 2 < tokens.length; index += 3) {
          const file = tokens[index]!;
          const attr = tokens[index + 1]!;
          const value = tokens[index + 2]!;
          if (!file) continue;
          let record = attrs.get(file);
          if (!record) {
            record = {};
            attrs.set(file, record);
          }
          if (value === "unspecified") continue;
          if (attr === "text") record.text = value;
          else if (attr === "eol") record.eol = value;
        }
        for (const file of chunk) {
          const record = attrs.get(file);
          result.set(file, textModeFromAttributes(record?.text, record?.eol));
        }
      }
    } catch {
      parsedChunk = false;
    }
    if (!parsedChunk) {
      warnOnce("git-attrs", "git attributes could not be read; using the checked-out attribute files");
      return await resolveTextModesNonGit(rootAbs, relativePaths);
    }
  }
  return result;
}

/**
 * Resolve the receiver's Git text attribute and requested line ending for each
 * path, used by the apply side to keep `.gitattributes` line endings.
 */
export async function resolveWorkspaceTextModes(
  root: string,
  relativePaths: readonly string[],
): Promise<Map<string, WorkspaceTextMode>> {
  const rootAbs = path.resolve(root);
  const unique = [...new Set(relativePaths.filter((relative): relative is string => typeof relative === "string"))];
  if (unique.length === 0) return new Map();
  if (await isGitRepo(rootAbs)) return await getGitTextModes(rootAbs, unique);
  return await resolveTextModesNonGit(rootAbs, unique);
}

function normalizeSymlinkTarget(relative: string, rawTarget: string): string | null {
  if (!rawTarget || rawTarget.length > 4096 || rawTarget.includes("\0")) return null;
  if (rawTarget.includes("\\") || /[\u0000-\u001f\u007f]/.test(rawTarget)) return null;
  if (rawTarget.startsWith("/") || rawTarget.endsWith("/") || /^[A-Za-z]:/.test(rawTarget)) return null;
  const targetSegments = rawTarget.split("/");
  if (targetSegments.some((segment) => segment === "")) return null;
  const baseParts = path.posix.dirname(relative).split("/").filter((part) => part && part !== ".");
  const resolved = [...baseParts];
  for (const segment of targetSegments) {
    if (segment === ".") continue;
    if (segment === "..") {
      if (resolved.length === 0) return null;
      resolved.pop();
      continue;
    }
    if (/[:<>"|?*]/.test(segment) || /[. ]$/.test(segment)) return null;
    if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\..*)?$/i.test(segment)) return null;
    resolved.push(segment);
  }
  if (resolved.length === 0) return null;
  if (resolved.some((segment) => PROTECTED_SEGMENTS.has(segment.toLowerCase()))) return null;
  return rawTarget;
}

async function lstatBigint(absPath: string): Promise<fs.BigIntStats | null> {
  try {
    return await fs.promises.lstat(absPath, { bigint: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") return null;
    throw error;
  }
}

function isRacyStat(stat: fs.BigIntStats, nowNs: bigint): boolean {
  return stat.mtimeNs >= nowNs - RACY_WINDOW_NS || stat.ctimeNs >= nowNs - RACY_WINDOW_NS;
}

function cacheStatFields(stat: fs.BigIntStats): Pick<CacheRecord, "size" | "mtimeNs" | "ctimeNs" | "ino" | "dev" | "mode"> {
  return {
    size: stat.size.toString(),
    mtimeNs: stat.mtimeNs.toString(),
    ctimeNs: stat.ctimeNs.toString(),
    ino: stat.ino.toString(),
    dev: stat.dev.toString(),
    mode: stat.mode.toString(),
  };
}

type HashResult = { sha256: string; textHash?: string; stat: fs.BigIntStats; ambiguous: boolean };

type HashOutcome =
  | { kind: "absent" }
  | { kind: "changed"; sha256?: string; textHash?: string; stat?: fs.BigIntStats }
  | { kind: "done"; sha256: string; textHash?: string; stat: fs.BigIntStats };

async function hashOnce(absPath: string, textPolicy: TextPolicy): Promise<HashOutcome> {
  const noFollow = typeof fs.constants.O_NOFOLLOW === "number" ? fs.constants.O_NOFOLLOW : 0;
  let handle: fs.promises.FileHandle;
  try {
    handle = await fs.promises.open(absPath, fs.constants.O_RDONLY | noFollow);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code === "ENOENT" || code === "ENOTDIR" || code === "ELOOP") return { kind: "absent" };
    throw error;
  }
  try {
    const before = await handle.stat({ bigint: true });
    if (!before.isFile()) return { kind: "absent" };
    const rawHash = createHash("sha256");
    const textHash = textPolicy === "text" ? createHash("sha256") : null;
    let binary = false;
    let prefixChecked = 0;
    let pendingCr = false;
    const stream = handle.createReadStream({ autoClose: false });
    for await (const chunk of stream) {
      const buffer = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      rawHash.update(buffer);
      if (!textHash || binary) continue;
      const checkLength = Math.min(buffer.length, 8192 - prefixChecked);
      if (checkLength > 0) {
        if (buffer.subarray(0, checkLength).includes(0)) binary = true;
        prefixChecked += checkLength;
      }
      if (binary) continue;
      let data = buffer;
      if (pendingCr) data = Buffer.concat([Buffer.from([13]), data]);
      pendingCr = data.length > 0 && data[data.length - 1] === 13;
      if (pendingCr) data = data.subarray(0, data.length - 1);
      if (data.length > 0) {
        textHash.update(Buffer.from(data.toString("latin1").replace(/\r\n/g, "\n"), "latin1"));
      }
    }
    if (textHash && !binary && pendingCr) textHash.update(Buffer.from([13]));
    const sha256 = rawHash.digest("hex");
    const normalized = textHash && !binary ? textHash.digest("hex") : undefined;
    const after = await handle.stat({ bigint: true });
    if (
      after.ino !== before.ino
      || after.dev !== before.dev
      || after.size !== before.size
      || after.mtimeNs !== before.mtimeNs
      || after.ctimeNs !== before.ctimeNs
    ) {
      return { kind: "changed", sha256, ...(normalized ? { textHash: normalized } : {}), stat: after };
    }
    return {
      kind: "done",
      sha256,
      ...(normalized ? { textHash: normalized } : {}),
      stat: after,
    };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

async function hashRegularFile(absPath: string, textPolicy: TextPolicy): Promise<HashResult | null> {
  let last: { sha256: string; textHash?: string; stat: fs.BigIntStats } | null = null;
  for (let attempt = 0; attempt < HASH_RETRY_LIMIT; attempt += 1) {
    const outcome = await hashOnce(absPath, textPolicy);
    if (outcome.kind === "absent") return null;
    if (outcome.kind === "changed") {
      if (outcome.sha256 && outcome.stat) {
        last = {
          sha256: outcome.sha256,
          ...(outcome.textHash ? { textHash: outcome.textHash } : {}),
          stat: outcome.stat,
        };
      }
      continue;
    }
    last = { sha256: outcome.sha256, ...(outcome.textHash ? { textHash: outcome.textHash } : {}), stat: outcome.stat };
    return { ...last, ambiguous: false };
  }
  if (!last) return null;
  return { ...last, ambiguous: true };
}

function resolveFileKind(
  mode: bigint,
  gitMode: string | null,
  hostIntent: WorkspaceHostIntent | undefined,
  oldEntry: WorkspaceEntry | undefined,
  oldCache: CacheRecord | undefined,
  sha256: string | undefined,
): "file" | "executable" {
  if (process.platform !== "win32") {
    return (mode & 0o111n) !== 0n ? "executable" : "file";
  }
  if (hostIntent) return hostIntent.kind === "executable" ? "executable" : "file";
  if (gitMode === "100755") return "executable";
  if (gitMode !== null) return "file";
  // Windows has no execute bit. Preserve a previously indexed executable when
  // the exact bytes are unchanged (legacy state without a host intent record).
  if (oldEntry?.kind === "executable" && (sha256 === undefined || oldEntry.sha256 === sha256)) return "executable";
  if (oldCache?.kind === "executable" && (sha256 === undefined || oldCache.sha256 === sha256)) return "executable";
  return "file";
}

function symlinkEntryOf(relative: string, target: string): WorkspaceEntry {
  return {
    path: relative,
    kind: "symlink",
    size: Buffer.byteLength(target, "utf8"),
    sha256: hashText(target),
    target,
  };
}

async function inspectPath(
  relative: string,
  absPath: string,
  options: {
    gitMode: string | null;
    textPolicy: TextPolicy;
    hostIntent?: WorkspaceHostIntent;
    dirty: boolean;
    nowNs: bigint;
    oldEntry: WorkspaceEntry | undefined;
    oldCache: CacheRecord | undefined;
  },
): Promise<PathInspection> {
  const stat = await lstatBigint(absPath);
  if (!stat) return { status: "absent" };
  if (stat.isSymbolicLink() || (process.platform === "win32" && options.gitMode === "120000")) {
    let rawTarget: string;
    if (stat.isSymbolicLink()) {
      try {
        rawTarget = await fs.promises.readlink(absPath);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException)?.code;
        if (code === "ENOENT" || code === "ENOTDIR") return { status: "absent" };
        throw error;
      }
    } else if (stat.isFile() && stat.size <= 4096n) {
      // Git on Windows can check out a symlink as a regular file holding its target.
      const content = await fs.promises.readFile(absPath);
      rawTarget = content.toString("utf8").replace(/\r?\n$/, "");
    } else {
      return { status: "skip" };
    }
    if (process.platform === "win32") rawTarget = rawTarget.replace(/\\/g, "/");
    const target = normalizeSymlinkTarget(relative, rawTarget);
    if (!target) return { status: "skip" };
    return { status: "present", entry: symlinkEntryOf(relative, target), cache: null };
  }
  if (process.platform === "win32" && options.hostIntent?.kind === "symlink" && stat.isFile() && stat.size <= 4096n) {
    // Without symlink privilege Windows receives a regular file holding the
    // link target, like Git's core.symlinks=false checkout. The recorded host
    // intent identifies it as the link it represents.
    try {
      const content = await fs.promises.readFile(absPath);
      const target = normalizeSymlinkTarget(relative, content.toString("utf8").replace(/\r?\n$/, ""));
      if (target && target === options.hostIntent.target) {
        return { status: "present", entry: symlinkEntryOf(relative, target), cache: null };
      }
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (code === "ENOENT" || code === "ENOTDIR") return { status: "absent" };
      throw error;
    }
  }
  if (!stat.isFile()) return { status: "skip" };

  const kind = resolveFileKind(stat.mode, options.gitMode, options.hostIntent, options.oldEntry, options.oldCache, undefined);
  const cached = options.oldCache;
  const racy = isRacyStat(stat, options.nowNs);
  const cacheHit = !options.dirty
    && !racy
    && cached !== undefined
    && options.oldEntry !== undefined
    && options.oldEntry.path === relative
    && options.oldEntry.kind === kind
    && cached.kind === kind
    && cached.gitMode === options.gitMode
    && cached.textPolicy === options.textPolicy
    && !cached.ambiguous
    && cached.size === stat.size.toString()
    && cached.mtimeNs === stat.mtimeNs.toString()
    && cached.ctimeNs === stat.ctimeNs.toString()
    && cached.ino === stat.ino.toString()
    && cached.dev === stat.dev.toString()
    && cached.mode === stat.mode.toString();
  if (cacheHit && cached) {
    const entry: WorkspaceEntry = {
      path: relative,
      kind,
      size: Number(stat.size),
      sha256: cached.sha256,
      ...(cached.textHash ? { textHash: cached.textHash } : {}),
    };
    return { status: "present", entry, cache: cached };
  }

  const hashed = await hashRegularFile(absPath, options.textPolicy);
  if (!hashed) return { status: "absent" };
  const latestKind = resolveFileKind(
    hashed.stat.mode,
    options.gitMode,
    options.hostIntent,
    options.oldEntry,
    options.oldCache,
    hashed.sha256,
  );
  const entry: WorkspaceEntry = {
    path: relative,
    kind: latestKind,
    size: Number(hashed.stat.size),
    sha256: hashed.sha256,
    ...(hashed.textHash ? { textHash: hashed.textHash } : {}),
  };
  const cache: CacheRecord = {
    kind: latestKind,
    sha256: hashed.sha256,
    ...(hashed.textHash ? { textHash: hashed.textHash } : {}),
    textPolicy: options.textPolicy,
    gitMode: options.gitMode,
    ...cacheStatFields(hashed.stat),
    ambiguous: hashed.ambiguous,
  };
  return { status: "present", entry, cache };
}

async function mapConcurrent<T, R>(items: readonly T[], limit: number, worker: (item: T, index: number) => Promise<R>): Promise<R[]> {
  const results: R[] = new Array(items.length);
  let nextIndex = 0;
  const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const index = nextIndex;
      nextIndex += 1;
      if (index >= items.length) return;
      results[index] = await worker(items[index]!, index);
    }
  });
  await Promise.all(runners);
  return results;
}

async function listNonGit(
  rootAbs: string,
  policy: NormalizedPolicy,
  isExcludedPath: (relative: string) => boolean,
): Promise<string[]> {
  const files: string[] = [];
  const walk = async (absDir: string, relDir: string, inheritedRules: readonly GitIgnoreRule[]): Promise<void> => {
    let dirents: fs.Dirent[];
    try {
      dirents = await fs.promises.readdir(absDir, { withFileTypes: true });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (relDir !== "" && (code === "ENOENT" || code === "ENOTDIR")) return;
      if (relDir === "" && (code === "ENOENT" || code === "ENOTDIR")) {
        throw new Error(`Workspace root is unavailable: ${absDir}`);
      }
      throw error;
    }
    let rules = inheritedRules;
    if (dirents.some((entry) => entry.name === ".gitignore")) {
      const content = await readOptionalTextFile(path.join(absDir, ".gitignore"));
      if (content !== null) rules = [...inheritedRules, ...parseGitignore(content, relDir)];
    }
    const subdirectories: Array<{ abs: string; rel: string }> = [];
    for (const dirent of dirents) {
      const name = dirent.name;
      const childRel = relDir ? `${relDir}/${name}` : name;
      const childAbs = path.join(absDir, name);
      const parsed = parseWorkspaceRelative(childRel);
      if (!parsed) continue;
      if (isExcludedPath(parsed.normalized)) continue;
      if (dirent.isDirectory()) {
        if (isIgnoredByRules(rules, parsed.normalized, true)) continue;
        if (!directoryTraversable(parsed.normalized, policy)) continue;
        // Another repository inside a non-Git folder is someone else's tree.
        try {
          await fs.promises.lstat(path.join(childAbs, ".git"));
          continue;
        } catch (error) {
          const code = (error as NodeJS.ErrnoException)?.code;
          if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
        }
        subdirectories.push({ abs: childAbs, rel: parsed.normalized });
        continue;
      }
      if (!isAllowedParsed(parsed, policy)) continue;
      if (dirent.isSymbolicLink() || dirent.isFile()) {
        if (isIgnoredByRules(rules, parsed.normalized, false)) continue;
        files.push(parsed.normalized);
        continue;
      }
      // Unknown dirent type (some filesystems): inspect it without following links.
      const stat = await lstatBigint(childAbs);
      if (!stat) continue;
      if (stat.isDirectory()) {
        if (isIgnoredByRules(rules, parsed.normalized, true)) continue;
        if (!directoryTraversable(parsed.normalized, policy)) continue;
        try {
          await fs.promises.lstat(path.join(childAbs, ".git"));
          continue;
        } catch (error) {
          const code = (error as NodeJS.ErrnoException)?.code;
          if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
        }
        subdirectories.push({ abs: childAbs, rel: parsed.normalized });
      } else if (stat.isSymbolicLink() || stat.isFile()) {
        if (!isIgnoredByRules(rules, parsed.normalized, false)) files.push(parsed.normalized);
      }
    }
    for (const child of subdirectories) await walk(child.abs, child.rel, rules);
  };
  await walk(rootAbs, "", []);
  return files;
}

async function collectGrantedPaths(
  rootAbs: string,
  policy: NormalizedPolicy,
  isExcludedPath: (relative: string) => boolean,
): Promise<string[]> {
  const grants = new Set([...policy.privateFiles, ...policy.artifacts]);
  if (grants.size === 0) return [];
  const found: string[] = [];
  const visitDirectory = async (absDir: string, relDir: string): Promise<void> => {
    let dirents: fs.Dirent[];
    try {
      dirents = await fs.promises.readdir(absDir, { withFileTypes: true });
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code;
      if (relDir !== "" && (code === "ENOENT" || code === "ENOTDIR")) return;
      if (relDir === "" && (code === "ENOENT" || code === "ENOTDIR")) {
        throw new Error(`Workspace root is unavailable: ${absDir}`);
      }
      throw error;
    }
    for (const dirent of dirents) {
      const relative = relDir ? `${relDir}/${dirent.name}` : dirent.name;
      const parsed = parseWorkspaceRelative(relative);
      if (!parsed) continue;
      if (isExcludedPath(parsed.normalized)) continue;
      if (parsed.segments.some((segment) => PROTECTED_SEGMENTS.has(segment.toLowerCase()))) continue;
      if (!isAllowedParsed(parsed, policy)) continue;
      const abs = path.join(absDir, dirent.name);
      if (dirent.isDirectory()) {
        try {
          await fs.promises.lstat(path.join(abs, ".git"));
          continue;
        } catch (error) {
          const code = (error as NodeJS.ErrnoException)?.code;
          if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
        }
        await visitDirectory(abs, parsed.normalized);
      } else if (dirent.isSymbolicLink() || dirent.isFile()) {
        found.push(parsed.normalized);
      } else {
        const stat = await lstatBigint(abs);
        if (stat?.isDirectory()) {
          try {
            await fs.promises.lstat(path.join(abs, ".git"));
            continue;
          } catch (error) {
            const code = (error as NodeJS.ErrnoException)?.code;
            if (code !== "ENOENT" && code !== "ENOTDIR") throw error;
          }
          await visitDirectory(abs, parsed.normalized);
        } else if (stat && (stat.isSymbolicLink() || stat.isFile())) found.push(parsed.normalized);
      }
    }
  };
  const ancestorCache = new Map<string, "dir" | "bad">();
  for (const grant of grants) {
    const parsed = parseWorkspaceRelative(grant);
    if (!parsed || isExcludedPath(parsed.normalized)) continue;
    if (parsed.segments.some((segment) => PROTECTED_SEGMENTS.has(segment.toLowerCase()))) continue;
    if (await pathHasSymlinkAncestor(rootAbs, parsed.normalized, ancestorCache)) continue;
    const abs = absoluteFromRelative(rootAbs, parsed.normalized);
    const stat = await lstatBigint(abs);
    if (!stat) continue;
    if (!isAllowedParsed(parsed, policy)) continue;
    if (stat.isDirectory() && !stat.isSymbolicLink()) {
      await visitDirectory(abs, parsed.normalized);
    } else if (stat.isSymbolicLink() || stat.isFile()) {
      found.push(parsed.normalized);
    }
  }
  return found;
}

async function pathHasSymlinkAncestor(rootAbs: string, relative: string, ancestorCache: Map<string, "dir" | "bad">): Promise<boolean> {
  const parts = relative.split("/");
  let prefix = "";
  for (let index = 0; index < parts.length - 1; index += 1) {
    prefix = prefix ? `${prefix}/${parts[index]}` : parts[index]!;
    let state = ancestorCache.get(prefix);
    if (state === undefined) {
      const stat = await lstatBigint(absoluteFromRelative(rootAbs, prefix));
      state = stat && stat.isDirectory() && !stat.isSymbolicLink() ? "dir" : "bad";
      ancestorCache.set(prefix, state);
    }
    if (state !== "dir") return true;
  }
  return false;
}

function resolveGitDir(rootAbs: string): string | null {
  const dotGit = path.join(rootAbs, ".git");
  try {
    const stat = fs.lstatSync(dotGit);
    if (stat.isDirectory()) return dotGit;
    if (stat.isFile()) {
      const text = fs.readFileSync(dotGit, "utf8");
      const match = /^gitdir:\s*(.+)$/im.exec(text);
      if (match?.[1]) {
        const resolved = path.resolve(rootAbs, match[1].trim());
        if (fs.existsSync(resolved)) return resolved;
      }
    }
  } catch {
    // Not a Git checkout (or the metadata is unreadable): the main watcher still sees working files.
  }
  return null;
}

function resolveCommonGitDir(gitDir: string): string {
  try {
    const text = fs.readFileSync(path.join(gitDir, "commondir"), "utf8").trim();
    if (text) return path.resolve(gitDir, text);
  } catch {
    // Ordinary .git directory has no commondir.
  }
  return gitDir;
}

function watchGitMetadata(rootAbs: string, onMetaChange: () => void): () => void {
  if (!resolveGitDir(rootAbs)) return () => undefined;
  let closed = false;
  let retryTimer: NodeJS.Timeout | null = null;
  const closers: Array<() => void> = [];
  const closeAll = (): void => {
    for (const close of closers.splice(0)) close();
  };
  const scheduleAttach = (): void => {
    if (closed || retryTimer) return;
    retryTimer = setTimeout(() => {
      retryTimer = null;
      if (!closed) attach();
    }, 1000);
    retryTimer.unref?.();
  };
  const attachDirWatch = (dir: string, filter?: (name: string) => boolean): void => {
    try {
      const watcher = fs.watch(dir, (_eventType, filename) => {
        const name = filename ? String(filename) : "";
        if (name && filter && !filter(name)) return;
        onMetaChange();
      });
      watcher.on("error", () => {
        if (closed) return;
        // Losing metadata events only loses early notice; rescan and reattach
        // so later branch and index changes are still observed.
        onMetaChange();
        closeAll();
        scheduleAttach();
      });
      closers.push(() => {
        try {
          watcher.close();
        } catch {
          // already closed
        }
      });
    } catch {
      // Metadata watching is best-effort (missing directory or OS refusal).
    }
  };
  const isGitMetaName = (name: string): boolean => {
    if (GIT_META_FILES.has(name)) return true;
    return name.endsWith(".lock");
  };
  function attach(): void {
    if (closed) return;
    closeAll();
    const gitDir = resolveGitDir(rootAbs);
    if (!gitDir) {
      scheduleAttach();
      return;
    }
    const commonDir = resolveCommonGitDir(gitDir);
    attachDirWatch(gitDir, isGitMetaName);
    if (!pathsEqual(commonDir, gitDir)) attachDirWatch(commonDir, isGitMetaName);
    attachDirWatch(path.join(commonDir, "refs", "heads"));
  }
  attach();
  return () => {
    closed = true;
    if (retryTimer) {
      clearTimeout(retryTimer);
      retryTimer = null;
    }
    closeAll();
  };
}

function loadPersistedState(
  stateFile: string,
  rootFingerprint: string,
  policyKey: string,
  policy: NormalizedPolicy,
  isExcludedPath: (relative: string) => boolean,
): { state: PersistedState; reused: boolean } {
  const fresh = (): PersistedState => ({
    version: STATE_VERSION,
    rootFingerprint,
    policyKey,
    generation: randomUUID(),
    revision: 0,
    gitRepo: false,
    entries: {},
    cache: {},
    journal: [],
  });
  let text: string;
  try {
    text = fs.readFileSync(stateFile, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code !== "ENOENT") warnOnce(`state-read:${code ?? "unknown"}`, "state file could not be read; rebuilding the index");
    return { state: fresh(), reused: false };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    warnOnce("state-parse", "state file is damaged; rebuilding the index");
    return { state: fresh(), reused: false };
  }
  if (!parsed || typeof parsed !== "object") {
    warnOnce("state-parse", "state file is damaged; rebuilding the index");
    return { state: fresh(), reused: false };
  }
  const candidate = parsed as Partial<PersistedState>;
  if (
    candidate.version !== STATE_VERSION
    || typeof candidate.generation !== "string"
    || !candidate.generation
    || typeof candidate.revision !== "number"
    || !Number.isSafeInteger(candidate.revision)
    || candidate.revision < 0
    || typeof candidate.gitRepo !== "boolean"
    || !candidate.entries
    || typeof candidate.entries !== "object"
    || Array.isArray(candidate.entries)
    || !candidate.cache
    || typeof candidate.cache !== "object"
    || Array.isArray(candidate.cache)
    || !Array.isArray(candidate.journal)
  ) {
    warnOnce("state-shape", "state file has an unexpected shape; rebuilding the index");
    return { state: fresh(), reused: false };
  }
  if (candidate.rootFingerprint !== rootFingerprint || candidate.policyKey !== policyKey) {
    return { state: fresh(), reused: false };
  }
  const entries: Record<string, WorkspaceEntry> = {};
  for (const [file, entry] of Object.entries(candidate.entries as Record<string, unknown>)) {
    if (!isWorkspaceEntry(entry)) {
      warnOnce("state-entry", "state file has an invalid entry; rebuilding the index");
      return { state: fresh(), reused: false };
    }
    const parsedPath = parseWorkspaceRelative(file);
    if (
      !parsedPath
      || parsedPath.normalized !== entry.path
      || isExcludedPath(parsedPath.normalized)
      || !isAllowedParsed(parsedPath, policy)
    ) {
      warnOnce("state-entry", "state file has an invalid entry; rebuilding the index");
      return { state: fresh(), reused: false };
    }
    entries[parsedPath.normalized] = entry;
  }
  const cache: Record<string, CacheRecord> = {};
  for (const [file, record] of Object.entries(candidate.cache as Record<string, unknown>)) {
    if (!entries[file] || !record || typeof record !== "object") continue;
    const candidateRecord = record as Partial<CacheRecord>;
    if (
      candidateRecord.kind !== "file"
      && candidateRecord.kind !== "executable"
      && candidateRecord.kind !== "symlink"
    ) {
      continue;
    }
    if (
      typeof candidateRecord.sha256 !== "string"
      || typeof candidateRecord.textPolicy !== "string"
      || (candidateRecord.textPolicy !== "none" && candidateRecord.textPolicy !== "text")
      || (candidateRecord.gitMode !== null && typeof candidateRecord.gitMode !== "string")
      || typeof candidateRecord.size !== "string"
      || typeof candidateRecord.mtimeNs !== "string"
      || typeof candidateRecord.ctimeNs !== "string"
      || typeof candidateRecord.ino !== "string"
      || typeof candidateRecord.dev !== "string"
      || typeof candidateRecord.mode !== "string"
      || typeof candidateRecord.ambiguous !== "boolean"
      || (candidateRecord.textHash !== undefined && typeof candidateRecord.textHash !== "string")
    ) {
      continue;
    }
    cache[file] = candidateRecord as CacheRecord;
  }
  const journal: JournalRecord[] = [];
  let previousRevision = 0;
  for (const rawRecord of candidate.journal as unknown[]) {
    if (!rawRecord || typeof rawRecord !== "object") {
      warnOnce("state-journal", "state file has an invalid journal; rebuilding the index");
      return { state: fresh(), reused: false };
    }
    const record = rawRecord as Partial<JournalRecord>;
    if (
      typeof record.revision !== "number"
      || !Number.isSafeInteger(record.revision)
      || record.revision <= previousRevision
      || record.revision > candidate.revision!
      || !Array.isArray(record.entries)
      || !Array.isArray(record.deleted)
    ) {
      warnOnce("state-journal", "state file has an invalid journal; rebuilding the index");
      return { state: fresh(), reused: false };
    }
    previousRevision = record.revision;
    if (record.entries.some((entry) => !isWorkspaceEntry(entry) || typeof entry.path !== "string")) {
      warnOnce("state-journal", "state file has an invalid journal; rebuilding the index");
      return { state: fresh(), reused: false };
    }
    if (record.deleted.some((file) => typeof file !== "string")) {
      warnOnce("state-journal", "state file has an invalid journal; rebuilding the index");
      return { state: fresh(), reused: false };
    }
    journal.push({
      revision: record.revision,
      entries: record.entries.map((entry) => ({ ...entry })),
      deleted: [...record.deleted],
    });
  }
  return {
    state: {
      version: STATE_VERSION,
      rootFingerprint,
      policyKey,
      generation: candidate.generation,
      revision: candidate.revision,
      gitRepo: candidate.gitRepo,
      entries,
      cache,
      journal,
    },
    reused: true,
  };
}

export function createWorkspaceIndex(options: Options): {
  scan(since?: string, options?: WorkspaceScanOptions): Promise<WorkspaceDelta>;
  invalidate(paths?: readonly string[], options?: { notify?: boolean }): void;
  recordApplied(applied: readonly WorkspaceChange[]): Promise<void>;
  close(): void;
} {
  const rootAbs = path.resolve(options.root);
  const stateDirAbs = path.resolve(options.stateDir);
  if (pathsEqual(stateDirAbs, rootAbs)) {
    throw new Error("workspace index stateDir must not be the workspace root");
  }
  let stateRelative: string | null = null;
  if (isPathInside(stateDirAbs, rootAbs)) {
    const relative = path.relative(rootAbs, stateDirAbs).split(path.sep).join("/");
    const parsed = parseWorkspaceRelative(relative);
    if (!parsed) throw new Error("workspace index stateDir is not a valid relative workspace path");
    stateRelative = parsed.normalized;
  }
  const isExcludedPath = (relative: string): boolean => {
    const base = path.posix.basename(relative).toLowerCase();
    if (base.startsWith(".ade-workspace-sync-")) return true;
    return stateRelative !== null && (relative === stateRelative || relative.startsWith(`${stateRelative}/`));
  };
  const policy = normalizePolicy(options.policy);
  const rootFingerprint = hashText(pathKey(rootAbs));
  const policyKey = hashText(JSON.stringify(policy));
  const stateFile = path.join(stateDirAbs, `workspace-index-${rootFingerprint.slice(0, 16)}.json`);

  const loaded = loadPersistedState(stateFile, rootFingerprint, policyKey, policy, isExcludedPath);
  const state = loaded.state;
  let entries = new Map<string, WorkspaceEntry>(Object.entries(state.entries));
  let cache = new Map<string, CacheRecord>(Object.entries(state.cache));
  let journal = state.journal;
  let generation = state.generation;
  let revision = state.revision;
  let gitRepoListing = state.gitRepo;
  let initialized = false;
  let closed = false;
  let dirtyPaths = new Set<string>();
  let rescanNeeded = false;
  let burstWindowStartedAt = 0;
  let burstEventCount = 0;
  let stateDirty = false;
  let notifyDebounce: NodeJS.Timeout | null = null;
  let notifyMax: NodeJS.Timeout | null = null;
  let treeWatcher: TreeWatcher | null = null;
  let closeGitWatch: (() => void) | null = null;
  let scanChain: Promise<void> = Promise.resolve();
  let watcherReady = false;
  let treeWatcherGeneration = 0;
  let watcherRestartTimer: NodeJS.Timeout | null = null;
  let watcherRestartAttempts = 0;

  const currentCursor = (): string => makeCursor(generation, revision);

  const trimJournal = (): void => {
    let total = journal.reduce((sum, record) => sum + record.entries.length + record.deleted.length, 0);
    while (journal.length > MAX_JOURNAL_REVISIONS || (total > MAX_JOURNAL_ITEMS && journal.length > 1)) {
      const removed = journal.shift();
      if (!removed) break;
      total -= removed.entries.length + removed.deleted.length;
    }
  };

  const persistState = (): void => {
    const sortedEntries = [...entries.entries()].sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
    const sortedCache = [...cache.entries()].sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
    const persisted: PersistedState = {
      version: STATE_VERSION,
      rootFingerprint,
      policyKey,
      generation,
      revision,
      gitRepo: gitRepoListing,
      entries: Object.fromEntries(sortedEntries),
      cache: Object.fromEntries(sortedCache),
      journal,
    };
    try {
      writeTextAtomic(stateFile, `${JSON.stringify(persisted)}\n`, { mode: 0o600 });
      stateDirty = false;
    } catch (error) {
      warnOnce("state-write", `state file could not be saved (${error instanceof Error ? error.message : "error"})`);
    }
  };

  const clearNotifyTimers = (): void => {
    if (notifyDebounce) clearTimeout(notifyDebounce);
    if (notifyMax) clearTimeout(notifyMax);
    notifyDebounce = null;
    notifyMax = null;
  };

  const flushNotify = (): void => {
    clearNotifyTimers();
    burstEventCount = 0;
    if (closed) return;
    if (!rescanNeeded && dirtyPaths.size === 0) return;
    try {
      options.onDirty?.();
    } catch (error) {
      warnOnce("on-dirty", `onDirty callback failed (${error instanceof Error ? error.message : "error"})`);
    }
  };

  const scheduleNotify = (): void => {
    if (closed || !options.onDirty) return;
    if (notifyDebounce) clearTimeout(notifyDebounce);
    notifyDebounce = setTimeout(flushNotify, WATCH_DEBOUNCE_MS);
    if (!notifyMax) notifyMax = setTimeout(flushNotify, WATCH_MAX_WAIT_MS);
  };

  let watchIgnoreRootRules: GitIgnoreRule[] | null = null;
  let watchIgnoreCache = new Map<string, GitIgnoreRule[]>();

  const clearWatchIgnoreCache = (): void => {
    watchIgnoreRootRules = null;
    watchIgnoreCache = new Map();
  };

  const readIgnoreFileSync = (absPath: string): string | null => {
    try {
      return fs.readFileSync(absPath, "utf8");
    } catch {
      return null;
    }
  };

  const rootIgnoreRules = (): GitIgnoreRule[] => {
    if (watchIgnoreRootRules) return watchIgnoreRootRules;
    const rules: GitIgnoreRule[] = [];
    const ignore = readIgnoreFileSync(path.join(rootAbs, ".gitignore"));
    if (ignore !== null) rules.push(...parseGitignore(ignore, ""));
    const gitDir = resolveGitDir(rootAbs);
    if (gitDir) {
      const commonDir = resolveCommonGitDir(gitDir);
      const exclude = readIgnoreFileSync(path.join(commonDir, "info", "exclude"))
        ?? readIgnoreFileSync(path.join(gitDir, "info", "exclude"));
      if (exclude !== null) rules.push(...parseGitignore(exclude, ""));
    }
    watchIgnoreRootRules = rules;
    watchIgnoreCache.set("", rules);
    return rules;
  };

  const ignoreRulesForDir = (relDir: string): GitIgnoreRule[] => {
    let rules = rootIgnoreRules();
    if (!relDir) return rules;
    const parts = relDir.split("/");
    let current = "";
    for (const part of parts) {
      current = current ? `${current}/${part}` : part;
      let cached = watchIgnoreCache.get(current);
      if (!cached) {
        cached = [...rules];
        const content = readIgnoreFileSync(path.join(absoluteFromRelative(rootAbs, current), ".gitignore"));
        if (content !== null) cached.push(...parseGitignore(content, current));
        watchIgnoreCache.set(current, cached);
      }
      rules = cached;
    }
    return rules;
  };

  const isExplicitlyGrantedPath = (relative: string, isDirectory: boolean): boolean => {
    if (grantMatches(relative, policy.privateFiles) || grantMatches(relative, policy.artifacts)) return true;
    return isDirectory && (grantUnder(relative, policy.privateFiles) || grantUnder(relative, policy.artifacts));
  };

  const isGitIgnoredRelative = (relative: string, isDirectory: boolean): boolean => {
    const parsed = parseWorkspaceRelative(relative);
    if (!parsed) return false;
    const base = parsed.segments[parsed.segments.length - 1] ?? "";
    if (base === ".gitignore" || base === ".gitattributes") return false;
    if (isExplicitlyGrantedPath(parsed.normalized, isDirectory)) return false;
    const parent = parsed.segments.length > 1 ? parsed.segments.slice(0, -1).join("/") : "";
    for (let depth = 1; depth < parsed.segments.length; depth += 1) {
      const ancestor = parsed.segments.slice(0, depth).join("/");
      const ancestorParent = depth > 1 ? parsed.segments.slice(0, depth - 1).join("/") : "";
      if (isIgnoredByRules(ignoreRulesForDir(ancestorParent), ancestor, true)) return true;
    }
    return isIgnoredByRules(ignoreRulesForDir(parent), parsed.normalized, isDirectory);
  };

  const markRescan = (notify = true): void => {
    if (closed) return;
    clearWatchIgnoreCache();
    rescanNeeded = true;
    dirtyPaths = new Set();
    if (notify) scheduleNotify();
  };

  const isMetaAffectingPath = (relative: string): boolean => {
    if (relative === ".git/info/attributes" || relative === ".git/info/exclude") return true;
    if (relative === ".git" || relative.startsWith(".git/")) return true;
    const base = path.posix.basename(relative);
    return base === ".gitignore" || base === ".gitattributes";
  };

  const addDirtyPath = (relative: string): void => {
    if (closed) return;
    if (rescanNeeded) {
      scheduleNotify();
      return;
    }
    if (isMetaAffectingPath(relative)) {
      markRescan();
      return;
    }
    const now = Date.now();
    if (now - burstWindowStartedAt > WATCH_MAX_WAIT_MS) {
      burstWindowStartedAt = now;
      burstEventCount = 0;
    }
    dirtyPaths.add(relative);
    burstEventCount += 1;
    if (dirtyPaths.size > MAX_PENDING_DIRTY_PATHS || burstEventCount > MAX_BURST_EVENTS) {
      markRescan();
      return;
    }
    scheduleNotify();
  };

  const hasSymlinkAncestorSync = (relative: string): boolean => {
    const parts = relative.split("/");
    let prefix = "";
    for (let index = 0; index < parts.length - 1; index += 1) {
      prefix = prefix ? `${prefix}/${parts[index]}` : parts[index]!;
      try {
        const stat = fs.lstatSync(absoluteFromRelative(rootAbs, prefix));
        if (stat.isSymbolicLink() || !stat.isDirectory()) return true;
      } catch {
        // A missing ancestor is a deletion, not a link: let the deletion event
        // reach the index so it removes the stale entry.
      }
    }
    return false;
  };

  const handleWatchEvent = (event: "add" | "change" | "unlink" | "addDir" | "unlinkDir", absPath: string): void => {
    if (closed) return;
    const relative = toRelativeSlash(rootAbs, absPath);
    if (!relative) return;
    const parsed = parseWorkspaceRelative(relative);
    if (!parsed) return;
    if (isExcludedPath(parsed.normalized)) return;
    if (hasSymlinkAncestorSync(parsed.normalized)) return;
    if (event === "addDir" || event === "unlinkDir") {
      if (!isAllowedParsed(parsed, policy) && !directoryTraversable(parsed.normalized, policy)) return;
      if (isGitIgnoredRelative(parsed.normalized, true)) return;
      markRescan();
      return;
    }
    if (!isAllowedParsed(parsed, policy)) return;
    if (isGitIgnoredRelative(parsed.normalized, false) && !entries.has(parsed.normalized)) return;
    addDirtyPath(parsed.normalized);
  };

  const shouldIgnoreForWatch = (absPath: string): boolean => {
    if (closed) return false;
    const relative = toRelativeSlash(rootAbs, absPath);
    if (relative === null) return true;
    if (relative === "") return false;
    const parsed = parseWorkspaceRelative(relative);
    if (!parsed) return true;
    if (isExcludedPath(parsed.normalized)) return true;
    if (!isAllowedParsed(parsed, policy) && !directoryTraversable(parsed.normalized, policy)) return true;
    let stat: fs.Stats | null = null;
    try {
      stat = fs.lstatSync(absPath);
    } catch {
      stat = null;
    }
    // A link is indexed as its own entry and never followed by the watcher:
    // following it would walk and watch folders outside the workspace.
    if (stat?.isSymbolicLink()) return true;
    const isDirectory = stat?.isDirectory() ?? false;
    return isDirectory && isGitIgnoredRelative(parsed.normalized, true);
  };

  const scheduleWatcherRestart = (): void => {
    if (closed || watcherRestartTimer) return;
    watcherRestartAttempts += 1;
    const delay = Math.min(10_000, 250 * 2 ** Math.min(6, watcherRestartAttempts - 1));
    watcherRestartTimer = setTimeout(() => {
      watcherRestartTimer = null;
      if (closed) return;
      attachTreeWatcher();
    }, delay);
    watcherRestartTimer.unref?.();
  };

  const stopTreeWatcher = (): void => {
    treeWatcherGeneration += 1;
    watcherReady = false;
    const old = treeWatcher;
    treeWatcher = null;
    if (old) void old.close().catch(() => undefined);
  };

  const attachTreeWatcher = (): void => {
    if (closed) return;
    treeWatcherGeneration += 1;
    const generation = treeWatcherGeneration;
    watcherReady = false;
    try {
      const watcher = watchTree(rootAbs, {
        ignored: shouldIgnoreForWatch,
        strictStatChanges: true,
        ignoreSymlinks: true,
      });
      treeWatcher = watcher;
      const current = (): boolean => !closed && generation === treeWatcherGeneration;
      const onEvent = (event: "add" | "change" | "unlink" | "addDir" | "unlinkDir") => (absPath: string): void => {
        if (current()) handleWatchEvent(event, absPath);
      };
      watcher.once("ready", () => {
        if (!current()) return;
        watcherRestartAttempts = 0;
        watcherReady = true;
      });
      watcher.on("add", onEvent("add"));
      watcher.on("change", onEvent("change"));
      watcher.on("unlink", onEvent("unlink"));
      watcher.on("addDir", onEvent("addDir"));
      watcher.on("unlinkDir", onEvent("unlinkDir"));
      watcher.on("error", (error) => {
        if (!current()) return;
        const code = (error as NodeJS.ErrnoException)?.code;
        if (code === "ENOSPC" || code === "EMFILE" || code === "ENFILE") {
          warnOnce(`watcher:${code}`, "workspace watcher hit an OS limit; falling back to full rescans");
        }
        markRescan();
        stopTreeWatcher();
        scheduleWatcherRestart();
      });
    } catch (error) {
      warnOnce("watcher-start", `workspace watcher could not start (${error instanceof Error ? error.message : "error"})`);
      stopTreeWatcher();
      markRescan();
      scheduleWatcherRestart();
    }
  };
  attachTreeWatcher();
  closeGitWatch = watchGitMetadata(rootAbs, markRescan);

  const scanFull = async (
    forcedDirty: ReadonlySet<string>,
    nowNs: bigint,
  ): Promise<{ entries: Map<string, WorkspaceEntry>; cache: Map<string, CacheRecord>; gitRepoUsed: boolean }> => {
    clearWatchIgnoreCache();
    const rootStat = await lstatBigint(rootAbs);
    if (!rootStat || !rootStat.isDirectory()) {
      throw new Error(`Workspace root is unavailable: ${rootAbs}`);
    }
    const gitRepo = await isGitRepo(rootAbs);
    let paths: string[] = [];
    let modes = new Map<string, string>();
    if (gitRepo) {
      const listing = await gitListAll(rootAbs);
      if (!listing.ok) {
        // Fail closed inside a Git repository: a plain walk lacks `.git/info/exclude`
        // and global excludes, which could expose ignored local files.
        throw new Error("Git could not enumerate the workspace; refusing to scan without Git ignore rules.");
      }
      paths = listing.paths;
      modes = listing.modes;
    } else {
      paths = await listNonGit(rootAbs, policy, isExcludedPath);
    }
    const grantedPaths = await collectGrantedPaths(rootAbs, policy, isExcludedPath);
    const allowedPaths: string[] = [];
    const seen = new Set<string>();
    for (const raw of [...paths, ...grantedPaths]) {
      const parsed = parseWorkspaceRelative(raw);
      if (!parsed) continue;
      if (isExcludedPath(parsed.normalized)) continue;
      if (!isAllowedParsed(parsed, policy)) continue;
      if (seen.has(parsed.normalized)) continue;
      seen.add(parsed.normalized);
      allowedPaths.push(parsed.normalized);
    }
    allowedPaths.sort();
    const textModes = gitRepo
      ? await getGitTextModes(rootAbs, allowedPaths)
      : await resolveTextModesNonGit(rootAbs, allowedPaths);
    const hostIntents: HostIntents = process.platform === "win32"
      ? readWorkspaceHostIntents(stateDirAbs, rootAbs)
      : { known: false, entries: {} };
    const ancestorCache = new Map<string, "dir" | "bad">();
    const results = await mapConcurrent(allowedPaths, LSTAT_CONCURRENCY, async (relative) => {
      if (await pathHasSymlinkAncestor(rootAbs, relative, ancestorCache)) {
        return { relative, inspection: { status: "missing" as const } };
      }
      const inspection = await inspectPath(relative, absoluteFromRelative(rootAbs, relative), {
        gitMode: modes.get(relative) ?? null,
        textPolicy: (textModes.get(relative)?.text ?? false) ? "text" : "none",
        hostIntent: hostIntents.entries[hostIntentKey(relative)],
        dirty: forcedDirty.has(relative),
        nowNs,
        oldEntry: entries.get(relative),
        oldCache: cache.get(relative),
      });
      return { relative, inspection };
    });
    const nextEntries = new Map<string, WorkspaceEntry>();
    const nextCache = new Map<string, CacheRecord>();
    for (const { relative, inspection } of results) {
      if (inspection.status !== "present") continue;
      nextEntries.set(relative, inspection.entry);
      if (inspection.cache) nextCache.set(relative, inspection.cache);
    }
    return { entries: nextEntries, cache: nextCache, gitRepoUsed: gitRepo };
  };

  const scanIncremental = async (
    pendingPaths: ReadonlySet<string>,
    nowNs: bigint,
  ): Promise<
    | { full: true }
    | { full: false; entries: Map<string, WorkspaceEntry>; cache: Map<string, CacheRecord>; touched: Set<string>; gitRepoUsed: boolean }
  > => {
    const gitRepo = await isGitRepo(rootAbs);
    if (gitRepo !== gitRepoListing) return { full: true };
    const ancestorCache = new Map<string, "dir" | "bad">();
    const classified = await mapConcurrent([...pendingPaths], LSTAT_CONCURRENCY, async (rawPath) => {
      if (isMetaAffectingPath(rawPath)) return { state: "full" as const, relative: rawPath };
      const parsed = parseWorkspaceRelative(rawPath);
      if (!parsed) return { state: "ignore" as const, relative: rawPath };
      if (isExcludedPath(parsed.normalized)) return { state: "ignore" as const, relative: parsed.normalized };
      if (parsed.segments.some((segment) => PROTECTED_SEGMENTS.has(segment.toLowerCase()))) {
        return { state: "full" as const, relative: parsed.normalized };
      }
      const relative = parsed.normalized;
      if (await pathHasSymlinkAncestor(rootAbs, relative, ancestorCache)) {
        return { state: "missing" as const, relative };
      }
      const stat = await lstatBigint(absoluteFromRelative(rootAbs, relative));
      if (!stat) return { state: "missing" as const, relative };
      if (stat.isDirectory()) return { state: "full" as const, relative };
      if (stat.isSymbolicLink() || stat.isFile()) {
        if (!isAllowedParsed(parsed, policy)) return { state: "disallowed" as const, relative };
        return { state: "present" as const, relative };
      }
      return { state: "missing" as const, relative };
    });
    if (classified.some((item) => item.state === "full")) return { full: true };

    const nextEntries = new Map(entries);
    const nextCache = new Map(cache);
    const touched = new Set<string>();
    const removePathAndChildren = (relative: string): void => {
      const prefix = `${relative}/`;
      for (const key of [...nextEntries.keys()]) {
        if (key === relative || key.startsWith(prefix)) {
          nextEntries.delete(key);
          nextCache.delete(key);
          touched.add(key);
        }
      }
      nextCache.delete(relative);
    };
    const presentAllowed: string[] = [];
    for (const item of classified) {
      if (item.state === "ignore") continue;
      if (item.state === "missing" || item.state === "disallowed") {
        removePathAndChildren(item.relative);
        continue;
      }
      if (item.state === "present") presentAllowed.push(item.relative);
    }

    let modes = new Map<string, string>();
    let processPaths: string[] = [];
    const isExplicitlyGranted = (relative: string): boolean =>
      grantMatches(relative, policy.privateFiles) || grantMatches(relative, policy.artifacts);
    if (gitRepo) {
      if (presentAllowed.length > 0) {
        const subset = await gitListSubset(rootAbs, presentAllowed);
        if (!subset.ok) return { full: true };
        modes = subset.modes;
        for (const relative of presentAllowed) {
          if (isExplicitlyGranted(relative) || subset.listed.has(relative)) {
            processPaths.push(relative);
          } else {
            removePathAndChildren(relative);
          }
        }
      }
    } else {
      for (const relative of presentAllowed) {
        if (!isExplicitlyGranted(relative) && await isIgnoredNonGit(rootAbs, relative)) {
          removePathAndChildren(relative);
        } else {
          processPaths.push(relative);
        }
      }
    }
    if (processPaths.length === 0) {
      return { full: false, entries: nextEntries, cache: nextCache, touched, gitRepoUsed: gitRepo };
    }
    processPaths = [...new Set(processPaths)].sort();
    const textModes = gitRepo
      ? await getGitTextModes(rootAbs, processPaths)
      : await resolveTextModesNonGit(rootAbs, processPaths);
    const hostIntents: HostIntents = process.platform === "win32"
      ? readWorkspaceHostIntents(stateDirAbs, rootAbs)
      : { known: false, entries: {} };
    const results = await mapConcurrent(processPaths, LSTAT_CONCURRENCY, async (relative) => {
      const inspection = await inspectPath(relative, absoluteFromRelative(rootAbs, relative), {
        gitMode: modes.get(relative) ?? null,
        textPolicy: (textModes.get(relative)?.text ?? false) ? "text" : "none",
        hostIntent: hostIntents.entries[hostIntentKey(relative)],
        dirty: true,
        nowNs,
        oldEntry: entries.get(relative),
        oldCache: cache.get(relative),
      });
      return { relative, inspection };
    });
    for (const { relative, inspection } of results) {
      touched.add(relative);
      if (inspection.status === "present") {
        nextEntries.set(relative, inspection.entry);
        if (inspection.cache) nextCache.set(relative, inspection.cache);
        else nextCache.delete(relative);
      } else {
        removePathAndChildren(relative);
      }
    }
    return { full: false, entries: nextEntries, cache: nextCache, touched, gitRepoUsed: gitRepo };
  };

  const excludedOnDisk = new Set<string>();

  const applyScanResult = async (
    nextEntries: Map<string, WorkspaceEntry>,
    nextCache: Map<string, CacheRecord>,
    touched: Set<string> | null,
    usedGit: boolean,
  ): Promise<void> => {
    const previousEntries = entries;
    const changedEntries: WorkspaceEntry[] = [];
    const removedCandidates: string[] = [];
    if (touched === null) {
      for (const [file, entry] of nextEntries) {
        excludedOnDisk.delete(file);
        const before = previousEntries.get(file);
        if (!before || !entriesEqual(before, entry)) changedEntries.push(entry);
      }
      for (const file of previousEntries.keys()) {
        if (!nextEntries.has(file)) removedCandidates.push(file);
      }
    } else {
      for (const file of touched) {
        const before = previousEntries.get(file);
        const after = nextEntries.get(file);
        if (after) excludedOnDisk.delete(file);
        if (entriesEqual(before, after)) continue;
        if (after) changedEntries.push(after);
        else removedCandidates.push(file);
      }
    }
    const deleted: string[] = [];
    const excluded: string[] = [];
    if (removedCandidates.length > 0) {
      const checks = await mapConcurrent(removedCandidates, LSTAT_CONCURRENCY, async (file) => ({
        file,
        stillOnDisk: (await lstatBigint(absoluteFromRelative(rootAbs, file))) !== null,
      }));
      for (const { file, stillOnDisk } of checks) {
        if (stillOnDisk) {
          excluded.push(file);
          excludedOnDisk.add(file);
        } else {
          deleted.push(file);
          excludedOnDisk.delete(file);
        }
      }
    }
    changedEntries.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
    deleted.sort();
    excluded.sort();
    entries = nextEntries;
    cache = nextCache;
    gitRepoListing = usedGit;
    if (changedEntries.length > 0 || deleted.length > 0 || excluded.length > 0) {
      revision += 1;
      const record: JournalRecord = {
        revision,
        entries: changedEntries,
        deleted,
        ...(excluded.length > 0 ? { excluded } : {}),
      };
      if (changedEntries.length + deleted.length + excluded.length > MAX_JOURNAL_ITEMS) {
        // A huge change cannot be replayed cheaply; older cursors reset from the full snapshot instead.
        journal = [];
      } else {
        journal = [...journal, record];
        trimJournal();
      }
    }
    stateDirty = true;
  };

  const snapshotDelta = (): WorkspaceDelta => {
    const sorted = [...entries.values()].sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
    const excluded = excludedOnDisk.size > 0 ? [...excludedOnDisk].sort() : [];
    return { cursor: currentCursor(), reset: true, entries: sorted, deleted: [], ...(excluded.length > 0 ? { excluded } : {}) };
  };

  const deltaSince = (sinceRaw: string): WorkspaceDelta => {
    const cursor = currentCursor();
    if (!sinceRaw) return snapshotDelta();
    if (sinceRaw === cursor) return { cursor, reset: false, entries: [], deleted: [] };
    const parsed = parseCursor(sinceRaw);
    if (!parsed || parsed.generation !== generation || parsed.revision > revision) return snapshotDelta();
    if (parsed.revision === revision) return { cursor, reset: false, entries: [], deleted: [] };
    const oldestReplayable = journal.length > 0 ? journal[0]!.revision - 1 : revision;
    if (parsed.revision < oldestReplayable) return snapshotDelta();
    const changes = new Map<string, { kind: "entry"; entry: WorkspaceEntry } | { kind: "deleted" } | { kind: "excluded" }>();
    for (const record of journal) {
      if (record.revision <= parsed.revision) continue;
      for (const entry of record.entries) changes.set(entry.path, { kind: "entry", entry });
      for (const file of record.deleted) changes.set(file, { kind: "deleted" });
      for (const file of record.excluded ?? []) changes.set(file, { kind: "excluded" });
    }
    const changedEntries: WorkspaceEntry[] = [];
    const deleted: string[] = [];
    const excluded: string[] = [];
    for (const [file, state] of changes) {
      if (state.kind === "entry") changedEntries.push(state.entry);
      else if (state.kind === "deleted") deleted.push(file);
      else excluded.push(file);
    }
    changedEntries.sort((left, right) => (left.path < right.path ? -1 : left.path > right.path ? 1 : 0));
    deleted.sort();
    excluded.sort();
    return {
      cursor,
      reset: false,
      entries: changedEntries,
      deleted,
      ...(excluded.length > 0 ? { excluded } : {}),
    };
  };

  const scanInner = async (sinceRaw?: string, scanOptions?: WorkspaceScanOptions): Promise<WorkspaceDelta> => {
    const since = typeof sinceRaw === "string" ? sinceRaw : "";
    const fullRequested = since === "";
    const currentBefore = currentCursor();
    let resetRequested = fullRequested;
    if (!resetRequested && since !== currentBefore) {
      const parsed = parseCursor(since);
      const oldestReplayable = journal.length > 0 ? journal[0]!.revision - 1 : revision;
      if (
        !parsed
        || parsed.generation !== generation
        || parsed.revision > revision
        || (parsed.revision < revision && parsed.revision < oldestReplayable)
      ) {
        // An unknown or expired cursor asks for a fresh snapshot, not a stale
        // in-memory one that could miss changes since the watcher went quiet.
        resetRequested = true;
      }
    }
    let mode: "none" | "full" | "incremental" = "none";
    let forcedDirty = new Set<string>();
    let pendingPaths = new Set<string>();
    if (!initialized || rescanNeeded || resetRequested || scanOptions?.fresh === true) {
      mode = "full";
      forcedDirty = new Set(dirtyPaths);
      dirtyPaths = new Set();
      rescanNeeded = false;
    } else if (dirtyPaths.size > 0) {
      mode = "incremental";
      pendingPaths = new Set(dirtyPaths);
      dirtyPaths = new Set();
    }
    if (mode === "none") {
      return deltaSince(since);
    }
    const watcherWasReady = watcherReady;
    const nowNs = BigInt(Date.now()) * 1_000_000n;
    let result: { full: boolean; entries: Map<string, WorkspaceEntry>; cache: Map<string, CacheRecord>; touched: Set<string> | null; gitRepoUsed: boolean };
    try {
      if (mode === "full") {
        const full = await scanFull(forcedDirty, nowNs);
        result = { full: true, ...full, touched: null };
      } else {
        const incremental = await scanIncremental(pendingPaths, nowNs);
        if (incremental.full) {
          // Restore the paths for this full rescan and include them as forced dirty.
          mode = "full";
          for (const path of pendingPaths) dirtyPaths.add(path);
          forcedDirty = new Set(dirtyPaths);
          dirtyPaths = new Set();
          const full = await scanFull(forcedDirty, nowNs);
          result = { full: true, ...full, touched: null };
        } else {
          result = incremental;
        }
      }
    } catch (error) {
      // Put unprocessed paths back so a later scan retries them instead of losing a change.
      if (mode === "full") {
        for (const path of forcedDirty) dirtyPaths.add(path);
        rescanNeeded = true;
        initialized = false;
      } else {
        for (const path of pendingPaths) dirtyPaths.add(path);
      }
      throw error;
    }
    await applyScanResult(result.entries, result.cache, result.touched, result.gitRepoUsed);
    initialized = true;
    if (stateDirty) persistState();
    if (!watcherWasReady) {
      // The initial watcher walk ran alongside this scan, so an edit it passed
      // before its watches were live may have no event. The next scan (or a
      // later watcher event) reconciles from a full inventory without blocking
      // this scan on the walk.
      rescanNeeded = true;
    }
    if (resetRequested) return snapshotDelta();
    return deltaSince(since);
  };

  const scan = (since?: string, scanOptions?: WorkspaceScanOptions): Promise<WorkspaceDelta> => {
    const run = scanChain.then(() => scanInner(since, scanOptions));
    scanChain = run.then(() => undefined, () => undefined);
    return run;
  };

  const invalidate = (paths?: readonly string[], options?: { notify?: boolean }): void => {
    if (closed) return;
    const notify = options?.notify !== false;
    if (paths === undefined) {
      markRescan(notify);
      return;
    }
    let changed = false;
    for (const raw of paths) {
      if (typeof raw !== "string") continue;
      const trimmed = raw.trim();
      if (!trimmed) continue;
      let relative: string | null;
      if (path.isAbsolute(trimmed)) {
        relative = toRelativeSlash(rootAbs, trimmed);
        if (relative === null) continue;
      } else {
        relative = trimmed.replace(/^\.\/+/, "");
      }
      if (relative === "" || relative === ".") {
        markRescan(notify);
        changed = true;
        continue;
      }
      const parsed = parseWorkspaceRelative(relative);
      if (!parsed) continue;
      if (isExcludedPath(parsed.normalized)) continue;
      if (isMetaAffectingPath(parsed.normalized) || parsed.segments.some((segment) => PROTECTED_SEGMENTS.has(segment.toLowerCase()))) {
        markRescan(notify);
        changed = true;
        continue;
      }
      if (rescanNeeded) {
        changed = true;
        continue;
      }
      dirtyPaths.add(parsed.normalized);
      if (dirtyPaths.size > MAX_PENDING_DIRTY_PATHS) {
        markRescan(notify);
        changed = true;
        break;
      }
      changed = true;
    }
    if (changed && notify) scheduleNotify();
  };

  const recordApplied = (applied: readonly WorkspaceChange[]): Promise<void> => {
    const run = scanChain.then(() => {
      if (closed || applied.length === 0) return;
      for (const change of applied) {
        const parsed = parseWorkspaceRelative(change.path);
        const key = parsed ? parsed.normalized : change.path;
        if (change.next) entries.set(key, change.next);
        else entries.delete(key);
        cache.delete(key);
      }
      stateDirty = true;
      persistState();
    });
    scanChain = run.then(() => undefined, () => undefined);
    return run;
  };

  const close = (): void => {
    if (closed) return;
    closed = true;
    clearNotifyTimers();
    if (watcherRestartTimer) {
      clearTimeout(watcherRestartTimer);
      watcherRestartTimer = null;
    }
    stopTreeWatcher();
    if (closeGitWatch) {
      const closeMeta = closeGitWatch;
      closeGitWatch = null;
      closeMeta();
    }
    if (stateDirty) persistState();
  };

  return { scan, invalidate, recordApplied, close };
}
