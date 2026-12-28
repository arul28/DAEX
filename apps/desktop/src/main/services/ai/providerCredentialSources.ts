import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createHash } from "node:crypto";
import { isRecord, safeJsonParse } from "../shared/utils";
import { runReapedCommand } from "../shared/runReapedCommand";

const CODEX_TOKEN_REFRESH_DAYS = 8;

export type LocalAuthSource =
  | "claude-credentials-file"
  | "codex-auth-file"
  | "cursor-env";

export type CodexLocalAuthCredentials = {
  accessToken: string;
  lastRefresh?: number;
  source?: Extract<LocalAuthSource, "codex-auth-file">;
};

function extractStringField(obj: Record<string, unknown>, ...keys: string[]): string | undefined {
  for (const key of keys) {
    if (typeof obj[key] === "string") return obj[key] as string;
  }
  return undefined;
}

function extractTimestampField(obj: Record<string, unknown>, ...keys: string[]): number | undefined {
  for (const key of keys) {
    const value = obj[key];
    if (typeof value === "number" && Number.isFinite(value)) return value;
    if (typeof value === "string" && value.trim()) {
      const parsed = Date.parse(value);
      if (Number.isFinite(parsed)) return parsed;
    }
  }
  return undefined;
}

function hasClaudeLogin(parsed: Record<string, unknown>): boolean {
  const oauth = isRecord(parsed.claudeAiOauth) ? parsed.claudeAiOauth : parsed;
  return Boolean(extractStringField(oauth, "accessToken", "access_token"));
}

function parseCodexCredentials(parsed: Record<string, unknown>): CodexLocalAuthCredentials | null {
  const tokens = isRecord(parsed.tokens) ? parsed.tokens : parsed;
  const token = extractStringField(tokens, "access_token", "accessToken");
  if (!token) return null;
  return {
    accessToken: token,
    lastRefresh: extractTimestampField(parsed, "last_refresh", "lastRefresh"),
    source: "codex-auth-file",
  };
}

/**
 * The macOS Keychain item Claude Code files one account's OAuth credentials in.
 *
 * The Keychain has no notion of a config directory, so Claude Code namespaces
 * the item itself: the default login is the bare `Claude Code-credentials`, and
 * a `CLAUDE_CONFIG_DIR` login appends the first 8 hex characters of the SHA-256
 * of that directory (`Claude Code-credentials-ceba6810` for
 * `/Users/…/provider-homes/claude/1028`). A scoped account on macOS commonly
 * has no `<configHome>/.credentials.json`. Check only the attributes of its
 * own item. A missing scoped item must never fall back to the default login.
 */
export function claudeKeychainServiceName(configHome?: string): string {
  const scoped = configHome?.trim();
  if (!scoped) return "Claude Code-credentials";
  const digest = createHash("sha256").update(path.resolve(scoped)).digest("hex").slice(0, 8);
  return `Claude Code-credentials-${digest}`;
}

/** The account name Claude Code uses when the user name has other characters. */
const CLAUDE_KEYCHAIN_FALLBACK_ACCOUNT = "claude-code-user";

/**
 * The Keychain account Claude Code files its login under: `$USER`, else the
 * OS user name, and `claude-code-user` when that has characters outside
 * `[A-Za-z0-9._-]`. Match both attributes so a stale item under another
 * account cannot determine sign-in status.
 */
export function claudeKeychainAccountName(env: NodeJS.ProcessEnv = process.env): string {
  let name: string;
  try {
    name = env.USER || os.userInfo().username;
  } catch {
    return CLAUDE_KEYCHAIN_FALLBACK_ACCOUNT;
  }
  return /^[a-zA-Z0-9._-]+$/.test(name) ? name : CLAUDE_KEYCHAIN_FALLBACK_ACCOUNT;
}

/**
 * Where one account's OAuth credentials live.
 *
 * Deliberately NOT `claudeConfigHome()` for the default account: that helper
 * honours `CLAUDE_CONFIG_DIR`, and adopting it here would silently move the
 * default account's credential file on every install that sets the variable.
 * The default account keeps today's fixed path; a scoped account names its own.
 */
function claudeCredentialsFile(configHome?: string): string {
  const scoped = configHome?.trim();
  return scoped
    ? path.join(path.resolve(scoped), ".credentials.json")
    : path.join(os.homedir(), ".claude", ".credentials.json");
}

/** `security find-generic-password` exit code for "no such item". */
const KEYCHAIN_ITEM_NOT_FOUND_EXIT = 44;

/**
 * Keychain answers that only a keychain write can change, kept while the
 * login keychain file is unchanged.
 *
 * The provider status checks only item attributes. Adding, changing or deleting an
 * item writes `login.keychain-db`, which moves its `ino`/`mtime`/`size`, so
 * while that stat holds a "no such item" (and an attribute probe's "present")
 * is still the answer. A secret is never kept here, failures (a locked
 * keychain, a timeout) are never kept, and an answer older than
 * {@link KEYCHAIN_ANSWER_MAX_AGE_MS} is asked again in any case.
 */
const KEYCHAIN_ANSWER_MAX_AGE_MS = 10 * 60_000;
type KeychainAnswer = { stamp: string; exitCode: number; atMs: number };
let keychainGeneration = 0;
const keychainAnswers = new Map<string, KeychainAnswer>();
const inFlightKeychainProbes = new Map<string, Promise<"present" | "absent" | "unreadable">>();
let inFlightUnlockCheck: Promise<"unlocked" | "locked" | "unreadable"> | null = null;

async function coalesceInFlight<T>(
  map: Map<string, Promise<T>>,
  key: string,
  run: () => Promise<T>,
): Promise<T> {
  const existing = map.get(key);
  if (existing) return existing;
  const promise = run();
  map.set(key, promise);
  try {
    return await promise;
  } finally {
    if (map.get(key) === promise) map.delete(key);
  }
}

/**
 * Checks `kSecUnlockStateStatus` (bit 0) on the user's default macOS keychain
 * via `SecKeychainGetStatus`. Never prompts `SecurityAgent`, never reads any
 * secret, and distinguishes a locked or unresponsive `securityd` (where
 * attribute-only `security find-generic-password` still returns exit 0 because
 * metadata is unencrypted) from an unlocked keychain.
 */
const MACOS_KEYCHAIN_UNLOCK_CHECK_JXA = [
  'ObjC.import("Security");',
  "const ref = Ref();",
  "const st = Ref();",
  "const r1 = $.SecKeychainCopyDefault(ref);",
  "if (r1 !== 0) { 'unreadable'; } else {",
  "  const r2 = $.SecKeychainGetStatus(ref[0], st);",
  "  if (r2 !== 0) { 'unreadable'; } else { (st[0] & 1) !== 0 ? 'unlocked' : 'locked'; }",
  "}",
].join(" ");

export async function probeMacosLoginKeychainUnlockState(): Promise<"unlocked" | "locked" | "unreadable"> {
  if (process.platform !== "darwin") return "unlocked";
  if (inFlightUnlockCheck) return inFlightUnlockCheck;
  const run = (async (): Promise<"unlocked" | "locked" | "unreadable"> => {
    const result = await runReapedCommand(
      "/usr/bin/osascript",
      ["-l", "JavaScript", "-e", MACOS_KEYCHAIN_UNLOCK_CHECK_JXA],
      { timeoutMs: 3_000, maxBuffer: 16 * 1024 },
    );
    if (result.exitCode !== 0) return "unreadable";
    const verdict = result.stdout.trim();
    if (verdict === "unlocked" || verdict === "locked" || verdict === "unreadable") return verdict;
    return "unreadable";
  })();
  inFlightUnlockCheck = run;
  try {
    return await run;
  } finally {
    if (inFlightUnlockCheck === run) inFlightUnlockCheck = null;
  }
}

function loginKeychainStamp(): string | null {
  try {
    const stat = fs.statSync(path.join(os.homedir(), "Library", "Keychains", "login.keychain-db"));
    return `${stat.ino}:${stat.mtimeMs}:${stat.size}`;
  } catch {
    return null;
  }
}

function keptKeychainAnswer(key: string): number | null {
  const kept = keychainAnswers.get(key);
  if (!kept) return null;
  if (Date.now() - kept.atMs >= KEYCHAIN_ANSWER_MAX_AGE_MS || loginKeychainStamp() !== kept.stamp) {
    keychainAnswers.delete(key);
    return null;
  }
  return kept.exitCode;
}

function keepKeychainAnswer(key: string, stampBefore: string | null, exitCode: number): void {
  // The stamp is read before `security` runs: a write that lands while it
  // runs moves the stamp, and the next read asks again.
  if (stampBefore === null) return;
  keychainAnswers.set(key, { stamp: stampBefore, exitCode, atMs: Date.now() });
}

/** Drops every kept keychain answer (tests, and a sign-in ADE itself started). */
export function clearKeptKeychainAnswers(): void {
  keychainGeneration++;
  inFlightKeychainProbes.clear();
  inFlightUnlockCheck = null;
  keychainAnswers.clear();
}

export type ProbeClaudeKeychainOptions = {
  /** Skip the file-stat cache so a freshly locked keychain is never masked by a prior "present" read. */
  bypassCache?: boolean;
  /** Verify the default login keychain is currently unlocked (non-prompting `SecKeychainGetStatus`). */
  checkUnlocked?: boolean;
};

/**
 * Whether Claude's login item can be read from the macOS keychain right now:
 * `present`, `absent` (really signed out), or `unreadable` (the keychain is
 * locked or did not answer, as when `securityd` crashed or waits on an
 * unanswered password dialog). Reads the item's attributes only, never the
 * secret. Not macOS: `present`.
 */
export async function probeClaudeKeychainLogin(
  configHome?: string,
  options?: ProbeClaudeKeychainOptions,
): Promise<"present" | "absent" | "unreadable"> {
  if (process.platform !== "darwin") return "present";
  const args = ["find-generic-password", "-a", claudeKeychainAccountName(), "-s", claudeKeychainServiceName(configHome)];
  const answerKey = `attributes\0${args.join("\0")}`;
  const bypassCache = options?.bypassCache === true;
  const checkUnlocked = options?.checkUnlocked === true;

  let itemStatus: "present" | "absent" | "unreadable";
  const kept = !bypassCache ? keptKeychainAnswer(answerKey) : null;
  if (kept !== null) {
    itemStatus = kept === 0 ? "present" : "absent";
  } else {
    if (bypassCache) {
      keychainGeneration++;
      inFlightKeychainProbes.delete(answerKey);
      keychainAnswers.delete(answerKey);
    }
    const generation = keychainGeneration;
    itemStatus = await coalesceInFlight(inFlightKeychainProbes, answerKey, async () => {
      const stampBefore = loginKeychainStamp();
      const result = await runReapedCommand("/usr/bin/security", args, { timeoutMs: 3_000, maxBuffer: 64 * 1024 });
      if (result.exitCode === 0 || result.exitCode === KEYCHAIN_ITEM_NOT_FOUND_EXIT) {
        if (generation === keychainGeneration) keepKeychainAnswer(answerKey, stampBefore, result.exitCode);
      }
      if (result.exitCode === 0) return "present";
      if (result.exitCode === KEYCHAIN_ITEM_NOT_FOUND_EXIT) return "absent";
      return "unreadable";
    });
  }
  // Check unlock state ONLY after confirming a Claude keychain item exists:
  // metadata reads return exit 44 ("absent") even while locked, so signed-out
  // or API-key users on a locked/headless Mac must stay "absent", not "unreadable".
  if (itemStatus === "present" && checkUnlocked) {
    const unlockState = await probeMacosLoginKeychainUnlockState();
    if (unlockState !== "unlocked") return "unreadable";
  }
  return itemStatus;
}

/**
 * True when this `.credentials.json` holds a Claude login. The file alone is
 * no proof: Claude Code also keeps MCP server sign-ins in it (`mcpOAuth`), and
 * writes it for those while nobody is signed in to Claude. A file that can't
 * be read or parsed counts as a login, so a real one is never replaced.
 */
export function claudeCredentialsFileHasLogin(credentialsPath: string): boolean {
  let raw: string;
  try {
    raw = fs.readFileSync(credentialsPath, "utf8");
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    return code !== "ENOENT" && code !== "ENOTDIR" && code !== "EISDIR";
  }
  if (!raw.trim()) return false;
  const parsed = safeJsonParse<unknown>(raw, null);
  return !isRecord(parsed) || hasClaudeLogin(parsed);
}

/** Report only sign-in evidence from this account's file. Claude Code owns its tokens. */
export async function readClaudeFileLogin(configHome?: string): Promise<{ source: "claude-credentials-file" } | null> {
  try {
    const raw = await fs.promises.readFile(claudeCredentialsFile(configHome), "utf8");
    const parsed = safeJsonParse<unknown>(raw, null);
    return isRecord(parsed) && hasClaudeLogin(parsed) ? { source: "claude-credentials-file" } : null;
  } catch {
    return null;
  }
}

/**
 * `configHome` names ONE account's `CODEX_HOME`. It outranks the environment
 * variable, which describes this process's own default account — a machine with
 * several logins reads each one by passing its home, never by mutating
 * `process.env`.
 */
export async function readCodexCredentials(
  configHome?: string,
): Promise<CodexLocalAuthCredentials | null> {
  const scoped = configHome?.trim();
  const codexHome = scoped
    ? path.resolve(scoped)
    : process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
  const authPath = path.join(codexHome, "auth.json");
  try {
    const raw = await fs.promises.readFile(authPath, "utf8");
    return parseCodexCredentials(safeJsonParse<Record<string, unknown>>(raw, {}));
  } catch {
    return null;
  }
}

export function isCodexTokenStale(creds: CodexLocalAuthCredentials): boolean {
  if (!creds.lastRefresh) return false;
  const ageMs = Date.now() - creds.lastRefresh;
  return ageMs > CODEX_TOKEN_REFRESH_DAYS * 24 * 60 * 60 * 1000;
}

/** Whether a saved OAuth login can still work: the one rule, shared with the sign-in sync and Settings. */
export { savedLoginUsability, type SavedLoginUsability } from "../../../shared/savedLoginUsability";

export const _testing = {
  parseCodexCredentials,
};
