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
import { ANTIGRAVITY_TOKEN_FILE, ANTIGRAVITY_TOKEN_FILES, antigravityCliDir, inspectAntigravityCredentials, storedAntigravityGeminiKey } from "../ai/antigravityAuth";
import { writeFileAtomic } from "../state/durableFile";
import { pathsEqual } from "../shared/pathCompare";
import { splitGrokAuth } from "../shared/grokAuthFile";
import { isRecord } from "../shared/utils";
import {
  accessOnlyFile,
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
type OpenCodeAppliedRow = { dbPath: string; id: string; valueHash: string };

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
  qwen?: {
    path: string;
    partHash: string;
    /** An interrupted replacement owns exactly the before and after settings blocks. */
    pendingPartHash?: string;
    envKeys: string[];
    wroteProviders: boolean;
    keyModelsVersion?: number;
  };
  /** Old row identifiers only. Never open, update or remove the OpenCode store from sync. */
  openCode?: OpenCodeAppliedRow;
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
  // A failed replacement must leave the prior ownership record intact.
  const qwen = state.applied.qwen;
  writeFileAtomic(filePath, `${JSON.stringify(state)}\n`, {
    mode: 0o600,
    renameOnly: qwen?.source === "key:qwen",
    fsync: qwen?.qwen?.pendingPartHash != null,
  });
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

/** A Grok `auth.json` in its two parts (`splitGrokAuth`); null for any other content. */
function grokAuthParts(bytes: Buffer): ReturnType<typeof splitGrokAuth> | null {
  try {
    const parsed = JSON.parse(bytes.toString("utf8")) as unknown;
    return isRecord(parsed) ? splitGrokAuth(parsed) : null;
  } catch {
    return null;
  }
}

/** The hash of the Grok Build part, as capture reads it; null when the file holds none. */
function grokBuildHash(bytes: Buffer): string | null {
  const build = grokAuthParts(bytes)?.build;
  return build && Object.keys(build).length ? shortHash(encodeJson(build)) : null;
}

/** `bytes` (a Grok Build login) plus the other logins the file here holds; null when either can't be read. */
function withLocalGrokLogins(abs: string, bytes: Buffer): Buffer | null {
  const incoming = grokAuthParts(bytes);
  const current = readBytesChecked(abs);
  if (!incoming || current === "unreadable") return null;
  const rest = current === "missing" ? {} : grokAuthParts(current)?.rest;
  if (!rest) return null;
  // A copy an older DAEX made can hold the other computer's 1.x login: that part is never written.
  return Object.keys({ ...rest, ...incoming.rest }).length ? encodeJson({ ...rest, ...incoming.build }) : bytes;
}

/** What `current` is to an applied file: what DAEX wrote, something else, or (Grok) a file whose Grok Build part is gone. */
function compareApplied(provider: ProviderLoginProvider, file: AppliedFile, current: Buffer): "same" | "changed" | "missing" {
  if (shortHash(current) === file.hash) return "same";
  if (provider !== "grok") return "changed";
  const parts = grokAuthParts(current);
  if (parts && !Object.keys(parts.build).length) return "missing";
  return grokBuildHash(current) === file.hash ? "same" : "changed";
}

/** Remove a file only while it is still the one ADE wrote. From a Grok file, only the Grok Build part goes. */
function removeIfOurs(provider: ProviderLoginProvider, file: AppliedFile, current = readBytes(file.abs)): "removed" | "changed" | "gone" {
  if (!current) return "gone";
  const state = compareApplied(provider, file, current);
  if (state !== "same") return state === "missing" ? "gone" : "changed";
  const rest = provider === "grok" ? grokAuthParts(current)?.rest : null;
  if (rest && Object.keys(rest).length) writePrivateFileAtomic(file.abs, encodeJson(rest));
  else fs.rmSync(file.abs, { force: true });
  return "removed";
}

export type AppliedEntryState = "present" | "missing" | "changed" | "unreadable";

/** True when an applied entry wrote files or store entries on disk (not an own-login or memory-only marker). */
export function hasAppliedTargets(entry: AppliedEntry): boolean {
  return entry.files.length > 0 || Boolean(entry.pi || entry.qwen || entry.antigravity);
}

/**
 * Current on-disk state of what apply wrote for `entry`:
 * - "present": every written part still exists with the exact hash ADE wrote.
 * - "missing": at least one written part is gone and none changed (signed out / removed).
 * - "changed": at least one written part was replaced or modified locally.
 * - "unreadable": a file or store could not be read right now (lock, permissions).
 */
export function appliedEntryState(entry: AppliedEntry): AppliedEntryState {
  if (entry.provider === "opencode") return "changed";
  let missing = false;
  for (const file of entry.files) {
    const current = readBytesChecked(file.abs);
    if (current === "unreadable") return "unreadable";
    if (current === "missing") missing = true;
    else {
      const state = compareApplied(entry.provider, file, current);
      if (state === "changed") return "changed";
      if (state === "missing") missing = true;
    }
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
    else if (!ownsQwenPart(entry.qwen, qwenPartHash(qwenPartOf(current, entry.qwen.envKeys)))) return "changed";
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

function ownsQwenPart(qwen: NonNullable<AppliedEntry["qwen"]>, hash: string): boolean {
  return hash === qwen.partHash || hash === qwen.pendingPartHash;
}

// ── the readback that tells capture "this file is the account's" ──────

/** Hash what capture would read back from this provider's files now (one slot for Pi). */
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
      const bytes = readBytes(spec.abs);
      if (bytes) contents.set(spec.rel, bytes);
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
  if (provider === "proxy" || provider === "copilot" || provider === "opencode") return null;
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
    const abs = path.join(dir, ...file.rel.split("/"));
    entry.files.push({ abs, hash: shortHash(carriedFileBytes(file)) });
  }
  if (provider === "pi" && isRecord(login.parts?.piEntry)) {
    entry.pi = { authPath: path.join(carryRootDir("piAgent", ctx)!, "auth.json"), slot: login.slot, entryHash: shortHash(JSON.stringify(login.parts.piEntry)) };
  }
  return entry.files.length || entry.pi ? entry : null;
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
  | { ok: false; reason: "refused_path" | "unreadable_target" | "nothing_to_write" | "write_failed"; code?: string | null };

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
      let hash = shortHash(bytes);
      if (want.provider === "grok") {
        if (!grokBuildHash(bytes)) return { ok: false, reason: "nothing_to_write" };
        const merged = withLocalGrokLogins(abs, bytes);
        if (!merged) return { ok: false, reason: "unreadable_target" };
        bytes = merged;
        hash = grokBuildHash(bytes) ?? hash;
      }
      writePrivateFileAtomic(abs, bytes);
      if (!entry.qwen || entry.qwen.path !== abs) files.push({ abs, hash });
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
  } catch (error) {
    return { ok: false, reason: "write_failed", code: (error as NodeJS.ErrnoException)?.code ?? null };
  }

  // A file the previous copy wrote that this one does not (a Kimi slot that moved) goes, if still ADE's.
  for (const old of previous?.files ?? []) {
    if (!files.some((file) => file.abs === old.abs)) removeIfOurs(want.provider, old);
  }
  entry.renewalSafe = renewalSafe;
  entry.loginHashes = readBackLoginHashes(want.provider, want.provider === "pi" ? want.slot : null, ctx);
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
  | { ok: false; reason: "local_changed" | "refused_path" | "unreadable_target" | "unreadable_copy" | "nothing_to_write" | "write_failed"; code?: string | null };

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
      const bytes = back.provider === "grok" ? withLocalGrokLogins(target.abs, target.bytes) : target.bytes;
      if (!bytes) return { ok: false, reason: "unreadable_copy" };
      writePrivateFileAtomic(target.abs, bytes, modeOf(target.abs));
    }
  } catch (error) {
    return { ok: false, reason: "write_failed", code: (error as NodeJS.ErrnoException)?.code ?? null };
  }
  return { ok: true, loginHashes: readBackLoginHashes(back.provider, back.provider === "pi" ? back.slot : null, ctx) };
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

/** Select a per-chat Gemini route without changing the machine's agy login. */
export async function prepareAntigravityNewChat(explicit = false): Promise<boolean> {
  if (!storedAntigravityGeminiKey()) return false;
  const { getApiCredentialSummary } = await import("../ai/apiKeyStore");
  const key = getApiCredentialSummary("antigravity-gemini");
  if (key?.rejectedAt || (!explicit && key?.useWhenSignedOut === false)) return false;
  if (explicit) return true;
  const state = await inspectAntigravityCredentials();
  if (state.method !== null || state.effectiveMethod !== "gemini-api-key") return false;
  const dir = antigravityCliDir();
  const file = safeAntigravitySettings(dir);
  if (!file || ANTIGRAVITY_TOKEN_FILES.some(name => fs.lstatSync(path.join(dir, name), { throwIfNoEntry: false }))) return false;
  const current = readJsonObject(file);
  return current === "missing" || (current !== "unreadable" && !current.modelProvider
    && (current.auth === undefined || (isRecord(current.auth) && current.auth.type == null)));
}

/** Default for a DAEX-managed DashScope key. Keep it first on upgrades. */
export const QWEN_KEY_MODEL = {
  id: "qwen3.5-plus",
  name: "Qwen 3.5 Plus",
  baseUrl: "https://dashscope-intl.aliyuncs.com/compatible-mode/v1",
  envKey: "DASHSCOPE_API_KEY",
} as const;

export const QWEN_KEY_MODELS_VERSION = 2;
const QWEN_KEY_MODELS = [
  QWEN_KEY_MODEL,
  { ...QWEN_KEY_MODEL, id: "qwen4-max", name: "Qwen4 Max" },
  { ...QWEN_KEY_MODEL, id: "qwen4-35b-a3b", name: "Qwen4 35B-A3B" },
];

/**
 * A saved ADE Cloud Qwen key in Qwen's `settings.json`: the DashScope model
 * provider, the `openai` auth type, and the key in the file's `env` block.
 * The key never goes in the brain's env, so no other process reads it and
 * it never takes the place of the Codex `OPENAI_API_KEY`. Only the auth part
 * goes in, through the same hash tracking as a carried Qwen sign-in, so a
 * person's later edit stays and a removed key leaves only ADE's part. A
 * default model is set only where the file names none.
 */
export function applyQwenKey(
  source: string,
  token: string,
  ctx: CarryContext,
  previous: AppliedEntry | null,
  now: number,
  savePending: (entry: AppliedEntry) => boolean,
): ApplyResult {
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
  target.modelProviders = { openai: QWEN_KEY_MODELS };
  const model = isRecord(target.model) ? target.model : null;
  if (typeof model?.name !== "string" || !model.name.trim()) target.model = { ...(model ?? {}), name: QWEN_KEY_MODEL.id };
  const envKeys = [QWEN_KEY_MODEL.envKey];
  const partHash = qwenPartHash(qwenPartOf(target, envKeys));
  const prior = previous?.qwen;
  if (previous?.source === source && prior?.wroteProviders && current !== "missing") {
    // Persist both possibilities before replacing managed settings. On a retry the
    // actual file may already match the pending hash from an interrupted write.
    const currentHash = qwenPartHash(qwenPartOf(current, prior.envKeys));
    if (prior.path !== abs || !ownsQwenPart(prior, currentHash)) return { ok: false, reason: "refused_path" };
    if (currentHash !== partHash && !savePending({
      ...previous,
      qwen: { ...prior, partHash: currentHash, pendingPartHash: partHash },
    })) return { ok: false, reason: "write_failed" };
  }
  try {
    writePrivateFileAtomic(abs, encodeJson(target));
  } catch (error) {
    return { ok: false, reason: "write_failed", code: (error as NodeJS.ErrnoException)?.code ?? null };
  }
  for (const old of previous?.files ?? []) removeIfOurs("qwen", old);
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
      qwen: { path: abs, partHash, envKeys, wroteProviders: true, keyModelsVersion: QWEN_KEY_MODELS_VERSION },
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
  if (entry.provider === "opencode") return { kept: 1 };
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
        const result = removeIfOurs(entry.provider, { abs: target, hash: file.hash }, bytes);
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
    return { kept: bytes !== "missing" && removeIfOurs(entry.provider, file, bytes) === "changed" ? 1 : 0 };
  }
  let kept = 0;
  const taken: Array<{ abs: string; bytes: Buffer }> = [];
  try {
    for (const file of entry.files) {
      // A file can become locked after the whole-login check. Let the caller retry.
      const bytes = readBytesChecked(file.abs);
      if (bytes === "missing") continue;
      if (bytes === "unreadable") throw Object.assign(new Error("Login file is unreadable."), { code: "EBUSY" });
      const result = removeIfOurs(entry.provider, file, bytes);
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
      if (!ownsQwenPart(entry.qwen, qwenPartHash(qwenPartOf(current, entry.qwen.envKeys)))) {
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
export function adoptOldCodexKeyFile(bootKeyHash: string, ctx: CarryContext, now: number): AppliedEntry | null {
  const abs = path.join(carryRootDir("codexHome", ctx)!, "auth.json");
  const bytes = readBytes(abs);
  if (!bytes) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(bytes.toString("utf8"));
  } catch {
    return null;
  }
  if (!isRecord(parsed) || parsed.auth_mode !== "apikey" || typeof parsed.OPENAI_API_KEY !== "string"
    || Object.keys(parsed).length !== 2 || shortHash(parsed.OPENAI_API_KEY) !== bootKeyHash) return null;
  return {
    provider: "codex",
    source: "key:codex",
    contentHash: bootKeyHash,
    accessOnly: false,
    renewalSafe: true,
    files: [{ abs, hash: shortHash(bytes) }],
    loginHashes: [],
    appliedAt: now,
  };
}
