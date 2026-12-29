/**
 * Apply on an ADE Cloud computer (P5 step 2a): write the sign-in the account
 * picked for each provider into the file its CLI reads, and take it away again
 * when the person removes it or switches it off.
 *
 * Rules every write keeps:
 * - A draft in the same folder, opened `wx` with mode 600, written, synced,
 *   then renamed over the target. The folder is made with mode 700. A failed
 *   write removes the draft. No reader ever sees half a file.
 * - Only the files `isApplyFileAllowed` names. A vault item can come from any
 *   computer of the account, so a path is never taken from it as it is.
 * - Pi's `auth.json` is merged one entry at a time under Pi's own lock (the
 *   `<file>.lock` folder of proper-lockfile). Kimi's config gets one section,
 *   only when it has none. Qwen's settings get only their auth part.
 * - OpenCode's sign-in is a row of ADE's own OpenCode store, written through
 *   OpenCode's own API (`setOpenCodeCredentialWriter`), never by SQL: OpenCode
 *   makes and migrates its store, checks the value, and a running server has
 *   the row at once. The row is removed only while it is still the one ADE
 *   wrote; a sign-in the person made there is another row and stays.
 * - A cloud computer that does not own a renewing sign-in gets it
 *   access-only: its refresh token is taken out (`accessOnlyFile`). Only a
 *   cloud computer that took the renewal over (step 3b, `full`) gets the full
 *   copy.
 *
 * The write-back (step 3b, `writeBackSignIn`) is the one write on the
 * person's own computer: the newer copy of a sign-in that computer made,
 * after a cloud computer renewed it, into the same login file.
 *
 * `applied.json` records what this computer wrote (paths and 16-hex hashes,
 * never a value), so removal deletes only a file that is still the one ADE
 * wrote. A file the person made on the computer is never deleted.
 *
 * Windows (Part 3): a rename over a file another process holds open fails
 * there (EPERM, EBUSY). Cloud computers are Linux; a Windows target needs the
 * write-in-place fallback of `writeBorrowedFile` with `writePrivateFile`'s
 * owner-only ACL.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import type { ProviderLoginProvider } from "../../../shared/types/providerLogins";
import { isAtOwnPlace } from "../../../shared/adeDirNames";
import { ANTIGRAVITY_TOKEN_FILE, ANTIGRAVITY_TOKEN_FILES, antigravityCliDir, inspectAntigravityCredentials, probeAntigravityKeyringStatus, storedAntigravityGeminiKey } from "../ai/antigravityAuth";
import { writeFileAtomic } from "../state/durableFile";
import { captureError } from "../../../shared/sentry/capture";
import { pathsEqual } from "../shared/pathCompare";
import { isRecord } from "../shared/utils";
import { isDetachedOpenCodeCredential, readOpenCodeCarryMark, readOpenCodeCredentialValue, type OpenCodeCarryCredential } from "../opencode/openCodeCredentials";
import {
  OPENCODE_DB_REL,
  accessOnlyFile,
  accessOnlyOpenCodeValue,
  accessOnlyPiEntry,
  carryRootDir,
  carryRow,
  isApplyFileAllowed,
  type CarriedFile,
  type CarryContext,
  type ParsedLogin,
} from "./providerLoginCarry";
import { carriedFileBytes, loginContentHash, shortHash } from "./providerLoginPayload";

export type AppliedFile = { abs: string; hash: string };

export type AppliedEntry = {
  provider: ProviderLoginProvider;
  /** The vault key of the sign-in, or `key:<id>` for a saved ADE Cloud key. */
  source: string;
  /** The payload's `contentHash`, or the short hash of the saved key: what "the same copy" means. */
  contentHash: string;
  accessOnly: boolean;
  /** False when no refresh field could be taken out (Droid, an unknown Grok shape). */
  renewalSafe: boolean;
  files: AppliedFile[];
  /** `loginContentHash` of what capture reads back from the written files: capture skips these. */
  loginHashes: string[];
  pi?: { authPath: string; slot: string; entryHash: string };
  kimiConfig?: { path: string };
  /** Only auth.type is ours. Restore the prior OAuth selector on removal. */
  antigravity?: { path: string; previousType?: "oauth-personal" | "oauth-business"; createdAuth: boolean };
  qwen?: { path: string; partHash: string; envKeys: string[]; wroteProviders: boolean };
  /** The OpenCode credential row apply wrote: its id, and the short hash of its value as OpenCode stored it. */
  openCode?: OpenCodeAppliedRow;
  /** Earlier OpenCode rows apply wrote whose removal failed (a busy store): each later apply and the sign-out try again. */
  openCodeLeft?: OpenCodeAppliedRow[];
  /** The copy's expiry (epoch ms), for the short wait before a turn (step 3a); null when it has none. */
  expiresAt?: number | null;
  /** This cloud computer took the renewal over: the full copy is here, and it renews and pushes it (step 3b). */
  owned?: boolean;
  /** For an owned copy: the short hash of the sign-in's account identity, so a renewed file here is known as the same sign-in. */
  accountHash?: string;
  appliedAt: number;
};

export type AppliedStateFile = {
  v: 1;
  accountUserId: string | null;
  /** By ADE Cloud place: the provider, or `pi:<sub>`. */
  applied: Record<string, AppliedEntry>;
  /** Env names this brain set from a saved key, with the short hash of the value it set. */
  env: Record<string, string>;
  /** When a chat on this cloud computer showed the first cloud chat line (step 3d); one time per account. */
  firstChatAt?: string;
  /**
   * An own computer's places the person signed out of after the sync down
   * wrote them (epoch ms): never written down again, until this computer
   * signs in there on its own (B14-9). Absent on a cloud computer.
   */
  declined?: Record<string, number>;
  /** An own computer's places where the person just turned an account on: its vault key, until that copy is here. */
  chosen?: Record<string, string>;
};

export function emptyAppliedState(accountUserId: string | null): AppliedStateFile {
  return { v: 1, accountUserId, applied: {}, env: {} };
}

function appliedStatePath(adeDir: string): string {
  return path.join(adeDir, "provider-logins", "applied.json");
}

/** What is on disk, whatever account wrote it: an account switch must undo the old account's files first. */
export function readAppliedState(adeDir: string): AppliedStateFile | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(fs.readFileSync(appliedStatePath(adeDir), "utf8"));
  } catch {
    return null;
  }
  if (!isRecord(parsed) || parsed.v !== 1) return null;
  return {
    v: 1,
    accountUserId: typeof parsed.accountUserId === "string" ? parsed.accountUserId : null,
    applied: isRecord(parsed.applied) ? parsed.applied as Record<string, AppliedEntry> : {},
    env: isRecord(parsed.env) ? parsed.env as Record<string, string> : {},
    ...(typeof parsed.firstChatAt === "string" ? { firstChatAt: parsed.firstChatAt } : {}),
    ...(isRecord(parsed.declined) ? { declined: parsed.declined as Record<string, number> } : {}),
    ...(isRecord(parsed.chosen) ? { chosen: parsed.chosen as Record<string, string> } : {}),
  };
}

export function writeAppliedState(adeDir: string, state: AppliedStateFile): void {
  const filePath = appliedStatePath(adeDir);
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  writeFileAtomic(filePath, `${JSON.stringify(state)}\n`, { mode: 0o600 });
}

// ── writing ───────────────────────────────────────────────────────────

/** Windows refuses a rename over a file another process holds open for a moment (a CLI reading its login). */
const WINDOWS_RENAME_BUSY = new Set(["EPERM", "EBUSY", "EACCES"]);
const WINDOWS_RENAME_TRIES = 3;
const WINDOWS_RENAME_WAIT_MS = 50;

/** `renameSync`, with up to 3 tries 50 ms apart on Windows when the target is busy. */
function renameOverTarget(draft: string, target: string): void {
  for (let attempt = 1; ; attempt += 1) {
    try {
      fs.renameSync(draft, target);
      return;
    } catch (error) {
      const code = (error as NodeJS.ErrnoException)?.code ?? "";
      if (process.platform !== "win32" || attempt >= WINDOWS_RENAME_TRIES || !WINDOWS_RENAME_BUSY.has(code)) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, WINDOWS_RENAME_WAIT_MS);
    }
  }
}

/** Draft, sync, rename: mode 600 (or `mode`) in a mode-700 folder. */
function writePrivateFileAtomic(target: string, data: Buffer, mode = 0o600): void {
  const dir = path.dirname(target);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  const draft = path.join(dir, `.${path.basename(target)}.ade-${process.pid}-${crypto.randomBytes(4).toString("hex")}.tmp`);
  let fd: number | null = null;
  try {
    fd = fs.openSync(draft, "wx", mode);
    // The umask can take bits away from the open's mode; the file gets exactly this mode.
    if (mode !== 0o600) fs.fchmodSync(fd, mode);
    fs.writeSync(fd, data);
    fs.fsyncSync(fd);
    fs.closeSync(fd);
    fd = null;
    renameOverTarget(draft, target);
  } catch (error) {
    if (fd != null) {
      try {
        fs.closeSync(fd);
      } catch {
        // The draft goes below either way.
      }
    }
    fs.rmSync(draft, { force: true });
    throw error;
  }
}

function readBytesChecked(file: string): Buffer | "missing" | "unreadable" {
  try {
    return fs.readFileSync(file);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    return code === "ENOENT" || code === "ENOTDIR" ? "missing" : "unreadable";
  }
}

function readBytes(file: string): Buffer | null {
  const result = readBytesChecked(file);
  return Buffer.isBuffer(result) ? result : null;
}

/** Remove a file only while it is still the one ADE wrote. */
function removeIfOurs(file: AppliedFile, current = readBytes(file.abs)): "removed" | "changed" | "gone" {
  if (!current) return "gone";
  if (shortHash(current) !== file.hash) return "changed";
  fs.rmSync(file.abs, { force: true });
  return "removed";
}

export type AppliedEntryState = "present" | "missing" | "changed" | "unreadable";

/** True when an applied entry wrote files or store entries on disk (not an own-login or memory-only marker). */
export function hasAppliedTargets(entry: AppliedEntry): boolean {
  return entry.files.length > 0 || Boolean(entry.pi || entry.qwen || entry.antigravity || entry.openCode);
}

/**
 * Current on-disk state of what apply wrote for `entry`:
 * - "present": every written part still exists with the exact hash ADE wrote.
 * - "missing": at least one written part is gone and none changed (signed out / removed).
 * - "changed": at least one written part was replaced or modified locally.
 * - "unreadable": a file or store could not be read right now (lock, permissions).
 */
export function appliedEntryState(entry: AppliedEntry): AppliedEntryState {
  let missing = false;
  for (const file of entry.files) {
    const current = readBytesChecked(file.abs);
    if (current === "unreadable") return "unreadable";
    if (current === "missing") missing = true;
    else if (shortHash(current) !== file.hash) return "changed";
  }
  if (entry.pi) {
    const current = readJsonObject(entry.pi.authPath);
    if (current === "unreadable") return "unreadable";
    if (current === "missing" || !(entry.pi.slot in current)) missing = true;
    else if (shortHash(JSON.stringify(current[entry.pi.slot])) !== entry.pi.entryHash) return "changed";
  }
  if (entry.antigravity && entry.source === "key:antigravity") {
    const current = readJsonObject(entry.antigravity.path);
    if (current === "unreadable") return "unreadable";
    if (current === "missing" || !isRecord(current.auth) || !("type" in current.auth)) missing = true;
    else if (current.auth.type !== "gemini-api-key") return "changed";
  }
  if (entry.qwen) {
    const current = readJsonObject(entry.qwen.path);
    if (current === "unreadable") return "unreadable";
    if (current === "missing") missing = true;
    else if (qwenPartHash(qwenPartOf(current, entry.qwen.envKeys)) !== entry.qwen.partHash) return "changed";
  }
  if (entry.openCode) {
    const current = readOpenCodeCredentialValue(entry.openCode.dbPath, entry.openCode.id);
    if (current === "unreadable") return "unreadable";
    if (current && !openCodeRowIsDaexs(current, entry.openCode)) return "changed";
    // A sign-in made here after apply is another row, and OpenCode uses it: the copy is no longer the one in use.
    const inUse = readOpenCodeCarryMark(entry.openCode.dbPath);
    if (inUse === "unreadable") return "unreadable";
    if (inUse && inUse.id !== entry.openCode.id) return "changed";
    if (!current || isDetachedOpenCodeCredential(current) || !inUse) missing = true;
  }
  return missing ? "missing" : "present";
}

/**
 * Every part of an applied entry is still what ADE wrote, or gone: its files,
 * and the parts kept outside them, Pi's entry in its shared auth file and
 * Qwen's auth fields in its settings (an entry for them has no files). A
 * changed part is someone's own sign-in now.
 */
export function appliedEntryUnchanged(entry: AppliedEntry): boolean {
  const state = appliedEntryState(entry);
  return state === "present" || state === "missing";
}

// ── OpenCode's store (written through OpenCode's own server) ─────────

/**
 * Writes the carried opencode.ai row into ADE's OpenCode store through
 * OpenCode's `credential` API. The brain sets the real one
 * (`openCodeCarryWriter.ts`); without it an OpenCode sign-in is not applied.
 */
export type OpenCodeCredentialWriter = {
  /** Add the row (a new id) to the store at `dbPath` and make it the one in use. "not_installed": no OpenCode here yet. */
  put(dbPath: string, row: OpenCodeCarryCredential): Promise<"ok" | "not_installed">;
  /** Take the row out of the store at `dbPath`, with OpenCode not installed too. */
  remove(dbPath: string, id: string): Promise<void>;
};

let openCodeWriter: OpenCodeCredentialWriter | null = null;

export function setOpenCodeCredentialWriter(writer: OpenCodeCredentialWriter | null): void {
  openCodeWriter = writer;
}

// ── Pi's lock (proper-lockfile 4.1.2, as Pi takes it) ─────────────────

/** proper-lockfile: a lock folder older than this is stale (the longer of Pi's sync and async limits). */
const PI_LOCK_STALE_MS = 30_000;
const PI_LOCK_TRIES = 50;
const PI_LOCK_WAIT_MS = 20;

/**
 * Run `fn` while holding Pi's lock on `authPath`: the folder `<authPath>.lock`,
 * made with `mkdir` (atomic), as proper-lockfile makes it with `realpath:
 * false`. Pi's own writes wait for it, and it waits for Pi's. A lock folder
 * older than 30 s is a dead process's and is taken over, as proper-lockfile
 * does. No new dependency.
 */
async function withPiAuthLock<T>(authPath: string, fn: () => T): Promise<T> {
  const lockDir = `${authPath}.lock`;
  fs.mkdirSync(path.dirname(authPath), { recursive: true, mode: 0o700 });
  for (let attempt = 0; ; attempt += 1) {
    try {
      fs.mkdirSync(lockDir);
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code !== "EEXIST") throw error;
      try {
        if (Date.now() - fs.statSync(lockDir).mtimeMs > PI_LOCK_STALE_MS) {
          fs.rmSync(lockDir, { recursive: true, force: true });
          continue;
        }
      } catch {
        // Released between the mkdir and the stat: try again at once.
        continue;
      }
      if (attempt >= PI_LOCK_TRIES) throw Object.assign(new Error("Pi's auth.json is locked."), { code: "ELOCKED" });
      await new Promise((resolve) => setTimeout(resolve, PI_LOCK_WAIT_MS));
    }
  }
  try {
    return fn();
  } finally {
    fs.rmSync(lockDir, { recursive: true, force: true });
  }
}

function readJsonObject(file: string): Record<string, unknown> | "missing" | "unreadable" {
  const raw = readBytesChecked(file);
  if (raw === "missing" || raw === "unreadable") return raw;
  try {
    const parsed = JSON.parse(raw.toString("utf8")) as unknown;
    return isRecord(parsed) ? parsed : "unreadable";
  } catch {
    return "unreadable";
  }
}

const encodeJson = (value: unknown): Buffer => Buffer.from(`${JSON.stringify(value, null, 2)}\n`, "utf8");

// ── Kimi's config section ─────────────────────────────────────────────

const KIMI_SECTION = "[providers.\"managed:kimi-code\"]";
const KIMI_SECTION_PATTERN = /^\s*\[providers\."managed:kimi-code"\]\s*$/m;

function tomlString(value: string): string {
  return JSON.stringify(value);
}

function kimiSectionText(part: Record<string, unknown>): string | null {
  const oauth = isRecord(part.oauth) ? part.oauth : null;
  if (!oauth || oauth.storage !== "file" || typeof oauth.key !== "string") return null;
  const lines = ["", KIMI_SECTION];
  if (typeof part.type === "string") lines.push(`type = ${tomlString(part.type)}`);
  if (typeof part.baseUrl === "string") lines.push(`base_url = ${tomlString(part.baseUrl)}`);
  lines.push("", "[providers.\"managed:kimi-code\".oauth]", `storage = "file"`, `key = ${tomlString(oauth.key)}`);
  if (typeof oauth.oauthHost === "string") lines.push(`oauth_host = ${tomlString(oauth.oauthHost)}`);
  return `${lines.join("\n")}\n`;
}

/** Remove the section ADE appended: from its header to the next table that is not its own. */
function withoutKimiSection(text: string): string {
  const lines = text.split("\n");
  const out: string[] = [];
  let inside = false;
  for (const line of lines) {
    const header = /^\s*\[([^\]]+)\]\s*$/.exec(line)?.[1]?.trim() ?? null;
    if (header) inside = header === "providers.\"managed:kimi-code\"" || header.startsWith("providers.\"managed:kimi-code\".");
    if (!inside) out.push(line);
  }
  return out.join("\n").replace(/\n{3,}$/, "\n\n");
}

// ── Qwen's auth part ──────────────────────────────────────────────────

type QwenPart = { auth: unknown; env: Record<string, unknown>; modelProviders: unknown };

function qwenPartOf(settings: Record<string, unknown>, envKeys?: readonly string[]): QwenPart {
  const security = isRecord(settings.security) ? settings.security : {};
  const env = isRecord(settings.env) ? settings.env : {};
  const keys = envKeys ?? Object.keys(env);
  return {
    auth: security.auth ?? null,
    env: Object.fromEntries(keys.filter((key) => key in env).map((key) => [key, env[key]])),
    modelProviders: settings.modelProviders ?? null,
  };
}

const qwenPartHash = (part: QwenPart): string => shortHash(JSON.stringify(part));

// ── the readback that tells capture "this file is the account's" ──────

/** Hash what capture would read back from this provider's files now (one slot for Pi). */
/** The login hashes capture will read for an OpenCode row, from the row itself. */
function openCodeLoginHashes(row: OpenCodeCarryCredential, ctx: CarryContext): string[] {
  const carry = carryRow("opencode");
  const bundle = carry.locate?.(ctx)[0];
  if (!bundle || !carry.parse) return [];
  const parsed = carry.parse(bundle, new Map([[OPENCODE_DB_REL, Buffer.from(JSON.stringify(row))]]), ctx);
  return "unreadable" in parsed ? [] : parsed.logins.map((login) => loginContentHash(login));
}

type OpenCodeAppliedRow = { dbPath: string; id: string; valueHash: string };

/** Still what apply wrote, or a removal of DAEX's own that stopped halfway. Anything else is the person's. */
function openCodeRowIsDaexs(value: Record<string, unknown>, row: OpenCodeAppliedRow): boolean {
  return isDetachedOpenCodeCredential(value) || shortHash(JSON.stringify(value)) === row.valueHash;
}

/**
 * Take ADE's own earlier OpenCode rows out: a row that is gone or that
 * someone changed is left alone. Answers the rows a failure kept, to try again.
 */
async function removeOpenCodeRows(rows: readonly OpenCodeAppliedRow[]): Promise<OpenCodeAppliedRow[]> {
  const left: OpenCodeAppliedRow[] = [];
  for (const row of rows) {
    const current = readOpenCodeCredentialValue(row.dbPath, row.id);
    if (current === null || (current !== "unreadable" && !openCodeRowIsDaexs(current, row))) continue;
    try {
      if (current === "unreadable") throw Object.assign(new Error("OpenCode's store is busy."), { code: "EBUSY" });
      if (!openCodeWriter) throw Object.assign(new Error("OpenCode is not available here."), { code: "ENOWRITER" });
      await openCodeWriter.remove(row.dbPath, row.id);
    } catch (error) {
      captureError(error, { level: "warning", handled: true, tags: { area: "provider_logins", seam: "opencode_previous_copy" } });
      left.push(row);
    }
  }
  return left;
}

export function readBackLoginHashes(provider: ProviderLoginProvider, slot: string | null, ctx: CarryContext): string[] {
  return readBackLogins(provider, slot, ctx).map(loginContentHash);
}

export function readBackLogins(provider: ProviderLoginProvider, slot: string | null, ctx: CarryContext): ParsedLogin[] {
  const row = carryRow(provider);
  if (!row.locate || !row.parse) return [];
  const logins: ParsedLogin[] = [];
  for (const bundle of row.locate(ctx)) {
    const contents = new Map<string, Buffer>();
    for (const spec of bundle.files) {
      const bytes = spec.store ? spec.store.read(spec.abs) : readBytes(spec.abs);
      if (bytes && bytes !== "unreadable") contents.set(spec.rel, bytes);
    }
    if (!contents.size) continue;
    const parsed = row.parse(bundle, contents, ctx);
    if ("unreadable" in parsed) continue;
    for (const login of parsed.logins) {
      if (slot == null || login.slot === slot) logins.push(login);
    }
  }
  return logins;
}

// ── apply one sign-in ─────────────────────────────────────────────────

/**
 * The login this computer made itself, as an entry `removeApplied` takes away:
 * exactly the bytes capture read, so a file its CLI changes meanwhile stays.
 * Null for a login DAEX can't take out (a Qwen key in its `.env`, or in
 * settings with comments). What goes with a login but is not one stays: Kimi's device id.
 */
export function entryOfLocalLogin(provider: ProviderLoginProvider, key: string, login: ParsedLogin, ctx: CarryContext, now: number): AppliedEntry | null {
  if (provider === "proxy" || provider === "copilot") return null;
  const entry: AppliedEntry = {
    provider, source: key, contentHash: loginContentHash(login), accessOnly: false, renewalSafe: true, files: [], loginHashes: [], appliedAt: now,
  };
  if (provider === "qwen") {
    // The key sits in the person's own settings: only the sign-in part leaves. A `.env` there can hold anything.
    const settingsPath = path.join(carryRootDir("qwenHome", ctx)!, "settings.json");
    const settings = readJsonObject(settingsPath);
    if (!isRecord(settings) || login.files.some((file) => file.rel === ".env" && carriedFileBytes(file).toString("utf8").trim())) return null;
    const providers = isRecord(settings.modelProviders) ? Object.values(settings.modelProviders).flat() : [];
    const env = isRecord(settings.env) ? settings.env : {};
    const envKeys = providers.flatMap((entry) => (isRecord(entry) && typeof entry.envKey === "string" && entry.envKey in env ? [entry.envKey] : []));
    entry.qwen = { path: settingsPath, partHash: qwenPartHash(qwenPartOf(settings, envKeys)), envKeys, wroteProviders: false };
    return entry;
  }
  for (const file of login.files) {
    if (file.rel === "device_id") continue;
    const dir = carryRootDir(file.root, ctx);
    if (!dir) return null;
    entry.files.push({ abs: path.join(dir, ...file.rel.split("/")), hash: shortHash(carriedFileBytes(file)) });
  }
  if (provider === "pi" && isRecord(login.parts?.piEntry)) {
    entry.pi = { authPath: path.join(carryRootDir("piAgent", ctx)!, "auth.json"), slot: login.slot, entryHash: shortHash(JSON.stringify(login.parts.piEntry)) };
  }
  const row = provider === "opencode" && isRecord(login.parts?.openCodeCredential) ? login.parts.openCodeCredential : null;
  if (row && typeof row.id === "string") {
    entry.openCode = { dbPath: path.join(carryRootDir("openCodeData", ctx)!, OPENCODE_DB_REL), id: row.id, valueHash: shortHash(JSON.stringify(row.value)) };
  }
  return entry.files.length || entry.pi || entry.openCode ? entry : null;
}

export type LocalLoginFileBackup = ReadonlyArray<
  | { kind: "file"; path: string; bytes: Buffer; mode: number }
  | { kind: "piSlot"; authPath: string; slot: string; value: unknown }
>;

/** Snapshot local login files (or one Pi slot) that `removeLocalLogins` would edit/remove so a failed replace can restore them without clobbering sibling slots. */
export function snapshotLocalLoginFiles(provider: ProviderLoginProvider, slot: string | null, ctx: CarryContext, now: number): LocalLoginFileBackup {
  if (provider === "pi") {
    const dir = carryRootDir("piAgent", ctx);
    if (!dir || !slot) return [];
    const authPath = path.join(dir, "auth.json");
    const current = readJsonObject(authPath);
    if (!isRecord(current) || !(slot in current)) return [];
    return [{ kind: "piSlot", authPath, slot, value: structuredClone(current[slot]) }];
  }
  const paths = new Set<string>();
  for (const login of readBackLogins(provider, null, ctx)) {
    const entry = entryOfLocalLogin(provider, "", login, ctx, now);
    if (!entry) continue;
    for (const file of entry.files) paths.add(file.abs);
    if (entry.qwen) paths.add(entry.qwen.path);
  }
  const backup: Array<{ kind: "file"; path: string; bytes: Buffer; mode: number }> = [];
  for (const filePath of paths) {
    try {
      const stat = fs.statSync(filePath);
      if (!stat.isFile()) continue;
      backup.push({ kind: "file", path: filePath, bytes: fs.readFileSync(filePath), mode: stat.mode & 0o777 });
    } catch {
      // File absent or unreadable; nothing to back up.
    }
  }
  return backup;
}

/** Restore files or a Pi slot captured by `snapshotLocalLoginFiles`. Returns true when every item was restored. */
export async function restoreLocalLoginFiles(backup: LocalLoginFileBackup): Promise<boolean> {
  let ok = true;
  for (const item of backup) {
    try {
      if (item.kind === "piSlot") {
        const merged = await withPiAuthLock(item.authPath, () => {
          const current = readJsonObject(item.authPath);
          if (current === "unreadable") return false;
          const next = { ...(current === "missing" ? {} : current), [item.slot]: item.value };
          writePrivateFileAtomic(item.authPath, encodeJson(next), modeOf(item.authPath));
          return true;
        });
        if (!merged) ok = false;
      } else {
        writePrivateFileAtomic(item.path, item.bytes, item.mode || 0o600);
      }
    } catch {
      ok = false;
    }
  }
  return ok;
}

/**
 * Take this computer's logins of a provider out of its login files, with no
 * account involved. `slot`: one model provider inside Pi, whatever its sign-in is.
 */
export async function removeLocalLogins(provider: ProviderLoginProvider, slot: string | null, ctx: CarryContext, now: number): Promise<"removed" | "kept" | "none"> {
  let entries: Array<AppliedEntry | null>;
  if (provider === "pi") {
    const authPath = path.join(carryRootDir("piAgent", ctx)!, "auth.json");
    const current = readJsonObject(authPath);
    if (!slot || !isRecord(current) || !(slot in current)) return "none";
    entries = [{
      provider, source: "", contentHash: "", accessOnly: false, renewalSafe: true, files: [], loginHashes: [], appliedAt: now,
      pi: { authPath, slot, entryHash: shortHash(JSON.stringify(current[slot])) },
    }];
  } else {
    entries = readBackLogins(provider, null, ctx).map((login) => entryOfLocalLogin(provider, "", login, ctx, now));
  }
  if (!entries.length) return "none";
  for (const entry of entries) if (!entry || (await removeWholeLogin(entry)).kept) return "kept";
  return provider !== "pi" && readBackLogins(provider, null, ctx).length ? "kept" : "removed";
}

export type ApplySignIn = {
  place: string;
  provider: ProviderLoginProvider;
  source: string;
  contentHash: string;
  slot: string;
  class: "fixed" | "renewing";
  files: CarriedFile[];
  parts: Record<string, unknown> | null;
  /** The copy's expiry from the vault item, kept for the short wait before a turn. */
  expiresAt?: number | null;
  /** This cloud computer owns the renewal (it took it over): the full copy, refresh token kept. */
  full?: boolean;
};

export type ApplyResult =
  | { ok: true; entry: AppliedEntry }
  | { ok: false; reason: "refused_path" | "unreadable_target" | "nothing_to_write" | "write_failed" | "not_installed"; code?: string | null };

/**
 * Write one sign-in. A renewing copy is access-only unless this cloud
 * computer owns its renewal (`full`, step 3b). The previous entry of the same place
 * (another sign-in of the provider) is replaced file by file: a file it wrote
 * that this one does not write is removed when it is still ADE's.
 */
export async function applySignIn(want: ApplySignIn, previous: AppliedEntry | null, ctx: CarryContext, now: number): Promise<ApplyResult> {
  if (carryRow(want.provider).carry !== "carried") return { ok: false, reason: "refused_path" };
  const accessOnly = want.class === "renewing" && !want.full;
  let renewalSafe = true;
  let openCodeSentHashes: string[] | null = null;
  const files: AppliedFile[] = [];
  const entry: AppliedEntry = {
    provider: want.provider,
    source: want.source,
    contentHash: want.contentHash,
    accessOnly,
    renewalSafe,
    files,
    loginHashes: [],
    expiresAt: want.expiresAt ?? null,
    ...(want.full && want.class === "renewing" ? { owned: true } : {}),
    appliedAt: now,
  };
  try {
    for (const file of want.files) {
      if (!isApplyFileAllowed(want.provider, file.root, file.rel)) return { ok: false, reason: "refused_path" };
      const dir = carryRootDir(file.root, ctx);
      if (!dir) return { ok: false, reason: "refused_path" };
      const abs = path.join(dir, ...file.rel.split("/"));
      let bytes = carriedFileBytes(file);
      if (want.provider === "qwen" && file.rel === "settings.json") {
        // Only the auth part goes in; the rest of the person's settings here stay.
        const source = readJsonObject(abs);
        if (source === "unreadable") return { ok: false, reason: "unreadable_target" };
        let incoming: unknown;
        try {
          incoming = JSON.parse(bytes.toString("utf8"));
        } catch {
          return { ok: false, reason: "unreadable_target" };
        }
        if (!isRecord(incoming)) return { ok: false, reason: "unreadable_target" };
        const part = qwenPartOf(incoming);
        const target = source === "missing" ? {} : { ...source };
        const security = isRecord(target.security) ? { ...target.security } : {};
        if (part.auth != null) security.auth = part.auth;
        target.security = security;
        target.env = { ...(isRecord(target.env) ? target.env : {}), ...part.env };
        const wroteProviders = part.modelProviders != null;
        if (wroteProviders) target.modelProviders = part.modelProviders;
        bytes = encodeJson(target);
        const envKeys = Object.keys(part.env);
        entry.qwen = { path: abs, partHash: qwenPartHash(qwenPartOf(target, envKeys)), envKeys, wroteProviders };
      } else if (accessOnly) {
        const cut = accessOnlyFile(want.provider, file.rel, bytes);
        bytes = cut.data;
        renewalSafe &&= cut.renewalSafe;
      }
      writePrivateFileAtomic(abs, bytes);
      if (!entry.qwen || entry.qwen.path !== abs) files.push({ abs, hash: shortHash(bytes) });
    }

    const piEntry = want.provider === "pi" && isRecord(want.parts?.piEntry) ? want.parts!.piEntry as Record<string, unknown> : null;
    if (want.provider === "pi") {
      if (!piEntry) return { ok: false, reason: "nothing_to_write" };
      const dir = carryRootDir("piAgent", ctx)!;
      const authPath = path.join(dir, "auth.json");
      const written = accessOnly ? accessOnlyPiEntry(piEntry) : piEntry;
      const merged = await withPiAuthLock(authPath, () => {
        const current = readJsonObject(authPath);
        if (current === "unreadable") return false;
        const next = { ...(current === "missing" ? {} : current), [want.slot]: written };
        writePrivateFileAtomic(authPath, encodeJson(next));
        return true;
      });
      if (!merged) return { ok: false, reason: "unreadable_target" };
      entry.pi = { authPath, slot: want.slot, entryHash: shortHash(JSON.stringify(written)) };
    }

    if (want.provider === "kimi" && isRecord(want.parts?.kimiProvider)) {
      const section = kimiSectionText(want.parts!.kimiProvider as Record<string, unknown>);
      const configPath = path.join(carryRootDir("kimiHome", ctx)!, "config.toml");
      const current = readBytes(configPath)?.toString("utf8") ?? null;
      // Written only where there is no such section: the person's own config is never changed.
      if (section && (current == null || !KIMI_SECTION_PATTERN.test(current))) {
        writePrivateFileAtomic(configPath, Buffer.from(`${current ?? ""}${section}`, "utf8"));
        entry.kimiConfig = { path: configPath };
      } else if (previous?.kimiConfig) {
        entry.kimiConfig = previous.kimiConfig;
      }
    }

    if (want.provider === "opencode") {
      const row = isRecord(want.parts?.openCodeCredential) ? want.parts!.openCodeCredential as Record<string, unknown> : null;
      const value = row && isRecord(row.value) ? row.value as Record<string, unknown> : null;
      if (!row || !value || typeof row.id !== "string" || !row.id) return { ok: false, reason: "nothing_to_write" };
      if (!openCodeWriter) return { ok: false, reason: "not_installed" };
      const written = accessOnly ? accessOnlyOpenCodeValue(value) : value;
      const label = typeof row.label === "string" && row.label ? row.label : "default";
      const dbPath = path.join(carryRootDir("openCodeData", ctx)!, OPENCODE_DB_REL);
      // Each copy is a new row: the copy before stays in use until this one is in, so a failed write loses nothing.
      const id = `cred_ade${crypto.randomBytes(10).toString("hex")}`;
      const previousUnchanged = previous?.openCode ? appliedEntryUnchanged({ ...previous, files: [] }) : false;
      if (await openCodeWriter.put(dbPath, { id, label, value: written }) === "not_installed") return { ok: false, reason: "not_installed" };
      const stored = readOpenCodeCredentialValue(dbPath, id);
      if (!stored) return { ok: false, reason: "write_failed" };
      // OpenCode took the row but the store is busy now: it is tracked with what was sent, so capture never
      // reads ADE's copy as this computer's own sign-in and sign-out still removes it.
      entry.openCode = { dbPath, id, valueHash: shortHash(JSON.stringify(stored === "unreadable" ? written : stored)) };
      if (stored === "unreadable") openCodeSentHashes = openCodeLoginHashes({ id, label, value: written }, ctx);
      // Then the copy before goes, while it is still ADE's; a row the person changed stays. The new copy is
      // in use already, so a failed removal is never a failed apply: the row is kept on the entry to try again.
      const earlier = [...(previous?.openCodeLeft ?? []), ...(previous?.openCode && previousUnchanged ? [previous.openCode] : [])];
      const left = earlier.length ? await removeOpenCodeRows(earlier) : [];
      if (left.length) entry.openCodeLeft = left;
    }
  } catch (error) {
    return { ok: false, reason: "write_failed", code: (error as NodeJS.ErrnoException)?.code ?? null };
  }

  // A file the previous copy wrote that this one does not (a Kimi slot that moved) goes, if still ADE's.
  for (const old of previous?.files ?? []) {
    if (!files.some((file) => file.abs === old.abs)) removeIfOurs(old);
  }
  entry.renewalSafe = renewalSafe;
  entry.loginHashes = openCodeSentHashes ?? readBackLoginHashes(want.provider, want.provider === "pi" ? want.slot : null, ctx);
  return { ok: true, entry };
}

// ── the write-back on the origin (step 3b) ────────────────────────────

/** The providers whose sign-in a cloud computer can take over and so may come back renewed. */
const WRITE_BACK_FILES: Partial<Record<ProviderLoginProvider, RegExp>> = {
  grok: /^auth\.json$/,
  // Only the token file: the person's `device_id` and config here stay as they are.
  kimi: /^credentials\/[A-Za-z0-9][A-Za-z0-9._-]{0,127}\.json$/,
};

export type WriteBack = {
  provider: ProviderLoginProvider;
  slot: string;
  files: CarriedFile[];
  parts: Record<string, unknown> | null;
  /** `loginContentHash` of the copy capture last read here and put in the account: the file must still be it. */
  expectHash: string;
};

export type WriteBackResult =
  | { ok: true; loginHashes: string[] }
  | { ok: false; reason: "local_changed" | "refused_path" | "unreadable_target" | "nothing_to_write" | "write_failed"; code?: string | null };

function modeOf(abs: string): number {
  try {
    return fs.statSync(abs).mode & 0o777;
  } catch {
    return 0o600;
  }
}

/**
 * Write the newer copy of this computer's own sign-in into its login file
 * (step 3b). The caller checked the account side (the origin, the family,
 * the account, the renewal facts); this checks the file side, again, just
 * before the write: the file must still hold the copy capture last put in
 * the account (`expectHash`). A file the person changed (a new sign-in) or
 * removed (a sign-out) is never written: the local state wins.
 *
 * The full copy, never access-only. A draft and a rename, with the mode the
 * file had. Pi's `auth.json` under Pi's own lock, one entry only. Paths come
 * from the allowlist and this computer's own locators, never from the item.
 */
export async function writeBackSignIn(back: WriteBack, ctx: CarryContext): Promise<WriteBackResult> {
  const stillOurs = (): boolean => {
    const hashes = readBackLoginHashes(back.provider, back.provider === "pi" ? back.slot : null, ctx);
    return hashes.length === 1 && hashes[0] === back.expectHash;
  };
  try {
    if (back.provider === "pi") {
      const piEntry = isRecord(back.parts?.piEntry) ? back.parts!.piEntry as Record<string, unknown> : null;
      if (!piEntry || back.slot === "anthropic") return { ok: false, reason: "nothing_to_write" };
      const authPath = path.join(carryRootDir("piAgent", ctx)!, "auth.json");
      if (!fs.existsSync(authPath)) return { ok: false, reason: "local_changed" };
      const result = await withPiAuthLock(authPath, (): true | "local_changed" | "unreadable_target" => {
        // Checked inside the lock: Pi cannot write between the check and the rename.
        if (!stillOurs()) return "local_changed";
        const current = readJsonObject(authPath);
        if (current === "unreadable" || current === "missing") return "unreadable_target";
        writePrivateFileAtomic(authPath, encodeJson({ ...current, [back.slot]: piEntry }), modeOf(authPath));
        return true;
      });
      if (result !== true) return { ok: false, reason: result };
    } else {
      const pattern = WRITE_BACK_FILES[back.provider];
      if (!pattern) return { ok: false, reason: "refused_path" };
      const targets: Array<{ abs: string; bytes: Buffer }> = [];
      for (const file of back.files) {
        if (!pattern.test(file.rel)) continue;
        if (!isApplyFileAllowed(back.provider, file.root, file.rel)) return { ok: false, reason: "refused_path" };
        const dir = carryRootDir(file.root, ctx);
        if (!dir) return { ok: false, reason: "refused_path" };
        targets.push({ abs: path.join(dir, ...file.rel.split("/")), bytes: carriedFileBytes(file) });
      }
      if (targets.length !== 1) return { ok: false, reason: "nothing_to_write" };
      const [target] = targets as [{ abs: string; bytes: Buffer }];
      // Only over the login file that is there: a sign-out here is never undone.
      if (!fs.existsSync(target.abs)) return { ok: false, reason: "local_changed" };
      if (!stillOurs()) return { ok: false, reason: "local_changed" };
      writePrivateFileAtomic(target.abs, target.bytes, modeOf(target.abs));
    }
  } catch (error) {
    return { ok: false, reason: "write_failed", code: (error as NodeJS.ErrnoException)?.code ?? null };
  }
  return { ok: true, loginHashes: readBackLoginHashes(back.provider, back.provider === "pi" ? back.slot : null, ctx) };
}

/** The Codex `auth.json` a saved OpenAI key becomes, in the shape `codex login --with-api-key` writes. */
function codexKeyFileBytes(token: string): Buffer {
  return encodeJson({ auth_mode: "apikey", OPENAI_API_KEY: token });
}

/** Refuse redirected settings paths, including a symlinked .gemini directory. */
function safeAntigravitySettings(dir: string): string | null {
  const file = path.join(dir, "settings.json");
  for (const part of [path.dirname(dir), dir, file]) {
    const stat = fs.lstatSync(part, { throwIfNoEntry: false });
    if (stat && !(part === file ? stat.isFile() : stat.isDirectory())) return null;
  }
  return file;
}

/**
 * On an own computer agy needs a selector as well as GEMINI_API_KEY. Only
 * install a missing selector at actual chat creation, after ruling out a
 * Google login. Passive status and draft prewarming never modify settings.
 */
export async function prepareAntigravityNewChat(explicit = false): Promise<void> {
  if (!storedAntigravityGeminiKey()) return;
  const { getApiCredentialSummary } = await import("../ai/apiKeyStore");
  const key = getApiCredentialSummary("antigravity-gemini");
  if (key?.rejectedAt || (!explicit && key?.useWhenSignedOut === false)) return;
  const state = await inspectAntigravityCredentials();
  if (state.method !== null || state.effectiveMethod !== "gemini-api-key") return;
  const dir = antigravityCliDir();
  const file = safeAntigravitySettings(dir);
  if (!file || ANTIGRAVITY_TOKEN_FILES.some(name => fs.lstatSync(path.join(dir, name), { throwIfNoEntry: false }))) return;
  const current = readJsonObject(file);
  if (current === "unreadable") return;
  const settings = current === "missing" ? {} : current;
  if (settings.modelProvider || (settings.auth !== undefined && !isRecord(settings.auth))) return;
  const auth = settings.auth ?? {};
  const { type, ...rest } = auth;
  if (type != null) return;
  writePrivateFileAtomic(file, encodeJson({ ...settings, auth: { type: "gemini-api-key", ...rest } }));
}

/**
 * A Cloud Gemini key stays in the environment. Select it only in the absence
 * of a native Google login, even when the last pass already selected the key.
 * null means the computer's own sign-in wins.
 */
export async function applyAntigravityKey(
  source: string, token: string, ctx: CarryContext, previous: AppliedEntry | null, now: number,
): Promise<ApplyResult | null> {
  if (!ctx.cloudComputer || source !== "key:antigravity") return { ok: false, reason: "refused_path" };
  const dir = antigravityCliDir(ctx.homeDir);
  const status = await probeAntigravityKeyringStatus(ctx.env, ctx.platform, { freshAbsence: true });
  if (status === "present") return null;
  try {
    const file = safeAntigravitySettings(dir);
    if (!file) return { ok: false, reason: "refused_path" };
    if (ANTIGRAVITY_TOKEN_FILES.some(name => fs.lstatSync(path.join(dir, name), { throwIfNoEntry: false }))) return null;
    const current = readJsonObject(file);
    if (current === "unreadable") return { ok: false, reason: "unreadable_target" };
    const settings = current === "missing" ? {} : current;
    if (settings.auth !== undefined && !isRecord(settings.auth)) return { ok: false, reason: "unreadable_target" };
    const auth = settings.auth ?? {};
    const type = auth.type;
    // A timed-out probe proves neither presence nor absence. Keep an existing
    // selection, but never install a new one over an unknown Google sign-in.
    if (status === "unreadable" && (previous?.source !== source || type !== "gemini-api-key")) return null;
    const contentHash = shortHash(token);
    let mark = previous?.source === source && previous.antigravity?.path === file ? previous.antigravity : undefined;
    if (type === "gemini-api-key") {
      // A pre-existing selector belongs to the user. Never claim it on removal.
      if (previous?.source === source && previous.contentHash === contentHash) return { ok: true, entry: previous };
    } else {
      if (type !== undefined && type !== "oauth-personal" && type !== "oauth-business") return null;
      mark = { path: file, previousType: type, createdAuth: !settings.auth };
      // Keep type before nested settings for agy's in-place switch back to Google.
      const { type: _previous, ...rest } = auth;
      writePrivateFileAtomic(file, encodeJson({ ...settings, auth: { type: "gemini-api-key", ...rest } }));
    }
    return { ok: true, entry: {
      provider: "antigravity", source, contentHash, accessOnly: false, renewalSafe: true,
      files: [], loginHashes: [], appliedAt: now, ...(mark ? { antigravity: mark } : {}),
    } };
  } catch (error) {
    return { ok: false, reason: "write_failed", code: (error as NodeJS.ErrnoException)?.code ?? null };
  }
}

export function applyCodexKey(source: string, token: string, ctx: CarryContext, previous: AppliedEntry | null, now: number): ApplyResult {
  const abs = path.join(carryRootDir("codexHome", ctx)!, "auth.json");
  // Codex no longer has a capture probe. A native sign-in or a file changed
  // since the last key write belongs to the user and must survive key sync.
  const current = readBytesChecked(abs);
  if (current === "unreadable" || (current !== "missing"
    && !previous?.files.some((file) => file.abs === abs && file.hash === shortHash(current)))) {
    return { ok: false, reason: "unreadable_target" };
  }
  const bytes = codexKeyFileBytes(token);
  try {
    writePrivateFileAtomic(abs, bytes);
  } catch (error) {
    return { ok: false, reason: "write_failed", code: (error as NodeJS.ErrnoException)?.code ?? null };
  }
  for (const old of previous?.files ?? []) if (old.abs !== abs) removeIfOurs(old);
  return {
    ok: true,
    entry: {
      provider: "codex",
      source,
      contentHash: shortHash(token),
      accessOnly: false,
      renewalSafe: true,
      files: [{ abs, hash: shortHash(bytes) }],
      loginHashes: [],
      appliedAt: now,
    },
  };
}

/** The model a saved Qwen key (a DashScope key) signs in to, as Qwen's own docs set it up. */
export const QWEN_KEY_MODEL = {
  id: "qwen3.5-plus",
  name: "Qwen 3.5 Plus",
  baseUrl: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1",
  envKey: "DASHSCOPE_API_KEY",
} as const;

/**
 * A saved ADE Cloud Qwen key in Qwen's `settings.json`: the DashScope model
 * provider, the `openai` auth type, and the key in the file's `env` block.
 * The key never goes in the brain's env, so no other process reads it and
 * it never takes the place of the Codex `OPENAI_API_KEY`. Only the auth part
 * goes in, through the same hash tracking as a carried Qwen sign-in, so a
 * person's later edit stays and a removed key leaves only ADE's part. A
 * default model is set only where the file names none.
 */
export function applyQwenKey(source: string, token: string, ctx: CarryContext, previous: AppliedEntry | null, now: number): ApplyResult {
  const dir = carryRootDir("qwenHome", ctx);
  if (!dir) return { ok: false, reason: "refused_path" };
  const abs = path.join(dir, "settings.json");
  const current = readJsonObject(abs);
  if (current === "unreadable") return { ok: false, reason: "unreadable_target" };
  const target: Record<string, unknown> = current === "missing" ? {} : { ...current };
  const security = isRecord(target.security) ? { ...target.security } : {};
  security.auth = { selectedType: "openai" };
  target.security = security;
  target.env = { ...(isRecord(target.env) ? target.env : {}), [QWEN_KEY_MODEL.envKey]: token };
  target.modelProviders = { openai: [{ ...QWEN_KEY_MODEL }] };
  const model = isRecord(target.model) ? target.model : null;
  if (typeof model?.name !== "string" || !model.name.trim()) target.model = { ...(model ?? {}), name: QWEN_KEY_MODEL.id };
  const envKeys = [QWEN_KEY_MODEL.envKey];
  try {
    writePrivateFileAtomic(abs, encodeJson(target));
  } catch (error) {
    return { ok: false, reason: "write_failed", code: (error as NodeJS.ErrnoException)?.code ?? null };
  }
  for (const old of previous?.files ?? []) removeIfOurs(old);
  return {
    ok: true,
    entry: {
      provider: "qwen",
      source,
      contentHash: shortHash(token),
      accessOnly: false,
      renewalSafe: true,
      files: [],
      loginHashes: readBackLoginHashes("qwen", null, ctx),
      qwen: { path: abs, partHash: qwenPartHash(qwenPartOf(target, envKeys)), envKeys, wroteProviders: true },
      appliedAt: now,
    },
  };
}

const PROXY_RETIRED_AUTH_FILE = /^[A-Za-z0-9._-]+\.json$/;
const PROXY_RETIRED_BORROWED_PREFIX = "ade-borrow-";

function directRetiredProxyFileName(resolvedDir: string, realDir: string, fileAbs: string): string | null {
  const resolvedFile = path.resolve(fileAbs);
  const dir = path.dirname(resolvedFile);
  const name = path.basename(resolvedFile);
  if (
    !name
    || !PROXY_RETIRED_AUTH_FILE.test(name)
    || name.toLowerCase().startsWith(PROXY_RETIRED_BORROWED_PREFIX)
  ) {
    return null;
  }
  if (pathsEqual(dir, resolvedDir) || pathsEqual(dir, realDir)) return name;
  // Legacy entries recorded before the ~/.ade -> ~/.daex home rename point
  // through the .ade link to the same verified proxy/auth folder.
  try {
    if (pathsEqual(fs.realpathSync.native(dir), realDir)) return name;
  } catch {
    return null;
  }
  return null;
}

/**
 * Take one applied sign-in away: each file only while it is still the one
 * ADE wrote; Pi's entry only while it is unchanged; Kimi's section only when
 * ADE wrote it; Qwen's auth part only while it is unchanged.
 */
export async function removeApplied(entry: AppliedEntry, homeDir?: string, adeDir?: string): Promise<{ kept: number }> {
  if (entry.provider === "proxy") {
    if (!adeDir || !entry.source.startsWith("proxy/") || !entry.files.length) return { kept: 0 };
    const proxyDir = path.join(adeDir, "proxy");
    const proxyAuthDir = path.join(proxyDir, "auth");
    for (const part of [proxyDir, proxyAuthDir]) {
      const stat = fs.lstatSync(part, { throwIfNoEntry: false });
      if (!stat) return { kept: 0 };
      if (!stat.isDirectory()) return { kept: entry.files.length };
    }
    if (!isAtOwnPlace(adeDir, proxyAuthDir)) return { kept: entry.files.length };
    const resolvedDir = path.resolve(proxyAuthDir);
    const realDir = fs.realpathSync.native(proxyAuthDir);
    let kept = 0;
    const taken: Array<{ abs: string; bytes: Buffer }> = [];
    try {
      for (const file of entry.files) {
        const name = directRetiredProxyFileName(resolvedDir, realDir, file.abs);
        if (!name) {
          kept += 1;
          continue;
        }
        const target = path.join(realDir, name);
        const stat = fs.lstatSync(target, { throwIfNoEntry: false });
        if (!stat) continue;
        if (!stat.isFile()) {
          kept += 1;
          continue;
        }
        const bytes = readBytesChecked(target);
        if (bytes === "missing") continue;
        if (bytes === "unreadable") throw Object.assign(new Error("Login file is unreadable."), { code: "EBUSY" });
        const result = removeIfOurs({ abs: target, hash: file.hash }, bytes);
        if (result === "changed") kept += 1;
        if (result === "removed") taken.push({ abs: target, bytes });
      }
    } catch (error) {
      for (const { abs, bytes } of taken) writePrivateFileAtomic(abs, bytes);
      throw error;
    }
    return { kept };
  }
  if (entry.provider === "antigravity") {
    if (entry.source === "key:antigravity") {
      const mark = entry.antigravity;
      if (!mark) return { kept: 0 };
      const file = safeAntigravitySettings(antigravityCliDir(homeDir));
      if (!file || file !== mark.path) return { kept: 1 };
      const current = readJsonObject(file);
      if (current === "unreadable") throw Object.assign(new Error("Antigravity settings are unreadable."), { code: "EBUSY" });
      if (current === "missing") return { kept: 0 };
      if (!isRecord(current.auth) || current.auth.type !== "gemini-api-key") return { kept: 1 };
      if (mark.previousType) current.auth.type = mark.previousType;
      else delete current.auth.type;
      if (mark.createdAuth && !Object.keys(current.auth).length) delete current.auth;
      writePrivateFileAtomic(file, encodeJson(current));
      return { kept: 0 };
    }
    // Only this file was carried. Never follow a redirected directory, touch
    // legacy settings fields, or sign out the native keyring or unified store.
    const dir = antigravityCliDir(homeDir);
    const token = path.join(dir, ANTIGRAVITY_TOKEN_FILE);
    const file = entry.files.find((candidate) => candidate.abs === token);
    if (!file || !entry.source.startsWith("antigravity/")) return { kept: 0 };
    for (const part of [path.dirname(dir), dir, token]) {
      const stat = fs.lstatSync(part, { throwIfNoEntry: false });
      if (!stat) return { kept: 0 };
      if (part === token ? !stat.isFile() : !stat.isDirectory()) return { kept: 1 };
    }
    const bytes = readBytesChecked(token);
    if (bytes === "unreadable") throw Object.assign(new Error("Login file is unreadable."), { code: "EBUSY" });
    return { kept: bytes !== "missing" && removeIfOurs(file, bytes) === "changed" ? 1 : 0 };
  }
  let kept = 0;
  const taken: Array<{ abs: string; bytes: Buffer }> = [];
  try {
    for (const file of entry.files) {
      // A file can become locked after the whole-login check. Let the caller retry.
      const bytes = readBytesChecked(file.abs);
      if (bytes === "missing") continue;
      if (bytes === "unreadable") throw Object.assign(new Error("Login file is unreadable."), { code: "EBUSY" });
      const result = removeIfOurs(file, bytes);
      if (result === "changed") kept += 1;
      if (result === "removed") taken.push({ abs: file.abs, bytes });
    }
  } catch (error) {
    // A login is never left with half its files.
    for (const { abs, bytes } of taken) writePrivateFileAtomic(abs, bytes);
    throw error;
  }
  /** A login file someone changed since apply wrote it stays, and so does what goes with it. */
  const filesKept = kept > 0;
  if (entry.pi) {
    const { authPath, slot, entryHash } = entry.pi;
    await withPiAuthLock(authPath, () => {
      const current = readJsonObject(authPath);
      if (!isRecord(current) || !(slot in current)) return;
      if (shortHash(JSON.stringify(current[slot])) !== entryHash) {
        kept += 1;
        return;
      }
      const { [slot]: _removed, ...rest } = current;
      writePrivateFileAtomic(authPath, encodeJson(rest));
    });
  }
  // Kimi's provider section points at its credential files: it leaves only with them, so a
  // sign-in the person made over ADE's files keeps working.
  if (entry.kimiConfig && !filesKept) {
    const text = readBytes(entry.kimiConfig.path)?.toString("utf8");
    if (text != null && KIMI_SECTION_PATTERN.test(text)) writePrivateFileAtomic(entry.kimiConfig.path, Buffer.from(withoutKimiSection(text), "utf8"));
  }
  if (entry.qwen) {
    const current = readJsonObject(entry.qwen.path);
    if (isRecord(current)) {
      if (qwenPartHash(qwenPartOf(current, entry.qwen.envKeys)) !== entry.qwen.partHash) {
        kept += 1;
      } else {
        const next = { ...current };
        const security = isRecord(next.security) ? { ...next.security } : {};
        delete security.auth;
        if (Object.keys(security).length) next.security = security;
        else delete next.security;
        if (isRecord(next.env)) {
          const env = { ...next.env };
          for (const key of entry.qwen.envKeys) delete env[key];
          if (Object.keys(env).length) next.env = env;
          else delete next.env;
        }
        if (entry.qwen.wroteProviders) delete next.modelProviders;
        writePrivateFileAtomic(entry.qwen.path, encodeJson(next));
      }
    }
  }
  if (entry.openCode) {
    const current = readOpenCodeCredentialValue(entry.openCode.dbPath, entry.openCode.id);
    if (current === "unreadable") throw Object.assign(new Error("OpenCode's store is busy."), { code: "EBUSY" });
    if (current && !openCodeRowIsDaexs(current, entry.openCode)) {
      // Changed since apply wrote it (the person renewed or replaced it there): it stays.
      kept += 1;
    } else if (current) {
      if (!openCodeWriter) throw Object.assign(new Error("OpenCode is not available here."), { code: "ENOWRITER" });
      await openCodeWriter.remove(entry.openCode.dbPath, entry.openCode.id);
    }
  }
  if (entry.openCodeLeft?.length && (await removeOpenCodeRows(entry.openCodeLeft)).length) {
    // The entry stays (the caller keeps it on a throw), so the next pass tries again.
    throw Object.assign(new Error("An earlier OpenCode copy is still there."), { code: "EBUSY" });
  }
  return { kept };
}

/** `removeApplied` for a login that leaves whole: one that changed since it was read stays whole. */
export async function removeWholeLogin(entry: AppliedEntry): Promise<{ kept: number; unreadable: number }> {
  const state = appliedEntryState(entry);
  if (state === "unreadable") return { kept: 1, unreadable: 1 };
  if (state === "changed") return { kept: 1, unreadable: 0 };
  return { ...(await removeApplied(entry)), unreadable: 0 };
}

/**
 * The Codex `auth.json` the old cloud boot wrote (`cloudSignInBoot.ts`) from
 * the key the computer was made with: an applied entry for it, so the normal
 * rules manage it from now on (a key removed from the account leaves). Null
 * when the file is not that file.
 */
export function adoptOldCodexKeyFile(bootKey: string, ctx: CarryContext, now: number): AppliedEntry | null {
  const abs = path.join(carryRootDir("codexHome", ctx)!, "auth.json");
  const bytes = readBytes(abs);
  if (!bytes) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString("utf8"));
  } catch {
    return null;
  }
  if (!isRecord(parsed) || parsed.auth_mode !== "apikey" || parsed.OPENAI_API_KEY !== bootKey) return null;
  return {
    provider: "codex",
    source: "key:codex",
    contentHash: shortHash(bootKey),
    accessOnly: false,
    renewalSafe: true,
    files: [{ abs, hash: shortHash(bytes) }],
    loginHashes: [],
    appliedAt: now,
  };
}
