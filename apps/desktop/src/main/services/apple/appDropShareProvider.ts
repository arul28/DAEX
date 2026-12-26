import { createHash, randomUUID } from "node:crypto";
import { execFile } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { captureError } from "../../../shared/sentry/capture";
import { markExpected } from "../../../shared/expectedError";
import { isPathInside } from "../shared/pathCompare";
import {
  latestBundleKeyOf,
  newerRecord,
  persistManageKey,
  readEveryScoped,
  readScopedEnvelope,
  rewriteWithout,
  scopeKeysOf,
  type ManageKeyStorage,
  type VaultReadResult,
} from "./appDropVault";

export { buildAppDropScopeKeys, buildAppDropVaultKey, resolveAppDropProjectIdentity } from "./appDropVault";

/**
 * Native AppDrop (`github.com/expo/appdrop`, `appdrop@0.12.0` protocol) share
 * provider + pluggable `ShareProvider` interface + entitlement/IAP scanner.
 *
 * Design guarantees:
 * - Zero `npx` overhead: speaks AppDrop's HTTP API directly with `fetch`.
 * - 100% cross-platform (Windows, Linux, macOS): pure Node ZIP central-directory
 *   parsing, `__MACOSX/` & `._*` stripping, XML/binary `Info.plist` parsing,
 *   and CgBI PNG uncrushing.
 * - Single PUT <= 90 MB; sequential 50 MB chunks up to 500 MB hard limit.
 * - `manageKey` is persisted in DAEX's encrypted account vault per project/lane
 *   so every re-share updates the SAME share link via `POST /api/drops/<id>/versions`.
 * - Always returns transparent user-facing notice, first-time iPhone setup
 *   steps, and free-Apple-ID entitlement/IAP warnings.
 */

export const APPDROP_DEFAULT_ORIGIN = "https://appdrop.app";
export const APPDROP_SINGLE_PUT_MAX_BYTES = 90 * 1024 * 1024;
export const APPDROP_CHUNK_BYTES = 50 * 1024 * 1024;
export const APPDROP_HARD_MAX_BYTES = 500 * 1024 * 1024;
export const APPDROP_MAX_ICON_BYTES = 512 * 1024;
export const APPDROP_VAULT_KIND = "integration" as const;

export const APPDROP_TRANSPARENT_NOTICE =
  "Using Expo's AppDrop to create your share link. First time on an iPhone requires turning on Developer Mode, installing AppDrop's local VPN profile, and signing in with a free Apple ID (refreshes every 7 days).";

export const APPDROP_IPHONE_SETUP_STEPS: readonly string[] = [
  "Open the AppDrop link on your iPhone in Safari.",
  "If prompted on first install, turn on Developer Mode in Settings › Privacy & Security › Developer Mode (requires a quick reboot).",
  "Follow AppDrop's guided pairing to install its local VPN profile (used only on-device for wireless signing).",
  "Sign in with any free Apple ID when AppDrop signs the app for your iPhone (free Apple ID builds refresh every 7 days).",
];

export type EntitlementWarningKind = "push" | "iap" | "signInWithApple" | "associatedDomains" | "appGroups" | "widgets" | "icloud";

export type EntitlementWarning = {
  kind: EntitlementWarningKind;
  title: string;
  detail: string;
  evidence: string[];
};

export type ShareIpaInput = {
  /** Path to the `.ipa` file on disk. */
  ipaPath: string;
  /** Optional project root for scanning `.entitlements` & `package.json` warnings. */
  projectRoot?: string | null;
  /** Optional canonical containment root re-verified right before reading `ipaPath`. */
  allowedRoot?: string | null;
  /** Logical vault scope key (e.g. `<projectHash>:<laneOrBranch>`) for link reuse. */
  vaultScopeKey?: string | null;
  /** Older keys for the same scope, read when `vaultScopeKey` has nothing; a save moves them to `vaultScopeKey`. */
  legacyVaultScopeKeys?: readonly string[] | null;
  /**
   * Called right before anything is sent to AppDrop; throwing stops the share
   * with nothing uploaded (the lane was archived or the account switched
   * while the build ran).
   */
  beforeUpload?: () => void;
  /** Optional build label (typically git branch name, truncated to 60 chars). */
  label?: string | null;
  /** Force creating a brand-new share link instead of updating the saved one. */
  forceNewLink?: boolean;
  /** Allow reusing a previously published build number when updating. */
  force?: boolean;
  /** Explicit drop id or share URL to update (overrides vault lookup). */
  updateLink?: string | null;
  /** Explicit manage key (only when caller supplies one outside the vault). */
  manageKey?: string | null;
};

export type ShareIpaResult = {
  provider: string;
  dropId: string;
  shareUrl: string;
  updatedExisting: boolean;
  revision: number;
  appName: string;
  bundleId: string;
  version: string;
  shortVersion: string | null;
  sizeBytes: number;
  hasIcon: boolean;
  strippedMacMetadataCount: number;
  transparentNotice: string;
  iphoneSetupSteps: string[];
  entitlementWarnings: EntitlementWarning[];
  vaultSaveWarning?: string | null;
  /** Where the link's management key was saved; null when it could not be saved. The key itself is never returned. */
  manageKeySavedIn?: "account-vault" | "this-computer" | null;
};

export type FetchCrashLogsInput = {
  /** Share URL (`https://appdrop.app/d/<id>`), manage URL, or bare 10-char drop id. */
  linkOrId?: string | null;
  /** Vault scope key to resolve saved `{ dropId, manageKey }` when `linkOrId` is omitted. */
  vaultScopeKey?: string | null;
  legacyVaultScopeKeys?: readonly string[] | null;
  manageKey?: string | null;
  /** Optional directory to save raw `.ips` files into. */
  outDir?: string | null;
  /** Optional canonical containment root re-verified right before writing each crash report. */
  allowedRoot?: string | null;
};

export type ShareCrashReport = {
  id: string;
  name: string;
  date: string | null;
  tester: string | null;
  appVersion: string | null;
  buildVersion: string | null;
  deviceModel: string | null;
  osVersion: string | null;
  savedPath?: string | null;
};

export type ShareCrashLogsResult = {
  provider: string;
  dropId: string;
  shareUrl: string;
  crashes: ShareCrashReport[];
  syncHint: string;
};

export type ShareDryRunInput = {
  /** A prebuilt `.ipa` to inspect; without one only the project and the saved link are checked. */
  ipaPath?: string | null;
  manageKey?: string | null;
  allowedRoot?: string | null;
  projectRoot?: string | null;
  vaultScopeKey?: string | null;
  legacyVaultScopeKeys?: readonly string[] | null;
  updateLink?: string | null;
  forceNewLink?: boolean;
};

export type ShareDryRunResult = {
  provider: string;
  dryRun: true;
  /**
   * What a real share would do with the link: update the saved one (or
   * `--update`'s), make a new one, or `unknown` when only the build can say
   * (no `.ipa` yet, and links for apps are saved).
   */
  linkAction: "create" | "update" | "unknown";
  /** Problems a real share would stop on, found without a build. */
  blockers: string[];
  existingShareUrl: string | null;
  /** Saved links could not be read (a real share would stop and ask for --new). */
  savedLinksUnreadable: boolean;
  ipa: {
    appName: string;
    bundleId: string;
    version: string;
    shortVersion: string | null;
    sizeBytes: number;
    hasIcon: boolean;
    strippedMacMetadataCount: number;
  } | null;
  entitlementWarnings: EntitlementWarning[];
  transparentNotice: string;
  iphoneSetupSteps: string[];
};

export type RevokeShareInput = {
  /** Recheck the account after asynchronous discovery, before any deletion. */
  beforeRevoke?: () => void;
  linkOrId?: string | null;
  vaultScopeKey?: string | null;
  legacyVaultScopeKeys?: readonly string[] | null;
  /** Every saved link of this scope, not only the latest. */
  all?: boolean;
  /** Drop DAEX's saved key even when AppDrop would not delete the link. */
  forget?: boolean;
  dryRun?: boolean;
};

export type RevokedShare = {
  dropId: string;
  shareUrl: string;
  appName: string | null;
  /** `deleted`: AppDrop removed it. `already-gone`: AppDrop no longer has it. `kept`: AppDrop refused, the link still works. */
  remote: "deleted" | "already-gone" | "kept" | "would-delete" | "no-key";
  httpStatus: number | null;
  /** Why AppDrop was not reached (a network error), when it was not. */
  reason?: string;
  /** DAEX no longer holds this link's management key. */
  forgotten: boolean;
};

export type RevokeShareResult = {
  provider: string;
  dryRun: boolean;
  revoked: RevokedShare[];
  note: string;
};

/** Pluggable share provider contract (AppDrop is the default `$0` provider). */
export interface ShareProvider {
  readonly id: string;
  readonly name: string;
  share(input: ShareIpaInput): Promise<ShareIpaResult>;
  /** `share --dry-run`: reads the `.ipa` and the saved link, sends nothing. */
  dryRun?(input: ShareDryRunInput): Promise<ShareDryRunResult>;
  /** `share revoke`: asks AppDrop to delete a link and drops DAEX's saved key for it. */
  revoke?(input: RevokeShareInput): Promise<RevokeShareResult>;
  fetchCrashLogs?(input: FetchCrashLogsInput): Promise<ShareCrashLogsResult>;
}

/** Narrow encrypted vault storage adapter (wired to DAEX's `accountVaultStore`). */
export type AppDropVaultStore = {
  /** Only the signed-in account's AppDrop store exposes discovery. */
  listKeys?(): { keys: string[]; incomplete: boolean };
  get(key: string): Promise<string | null> | string | null;
  set(key: string, value: string): Promise<unknown> | unknown;
};

export type SavedAppDropVaultRecord = {
  dropId: string;
  manageKey: string;
  shareUrl: string;
  bundleId: string;
  appName: string;
  revision: number;
  updatedAt: string;
};

export type AppDropProviderOptions = {
  origin?: string;
  fetchImpl?: typeof fetch;
  vault?: AppDropVaultStore | null;
  /**
   * This computer's encrypted credential store: where a manage key goes when
   * the account vault is missing or refuses it, instead of handing the key
   * back in the result (where it would land in an agent's transcript).
   */
  deviceVault?: AppDropVaultStore | null;
  now?: () => number;
  /** Override chunking thresholds for fast contract tests. */
  singlePutMaxBytes?: number;
  chunkBytes?: number;
  hardMaxBytes?: number;
  maxIconBytes?: number;
};

export class AppDropShareError extends Error {
  constructor(
    message: string,
    readonly code:
      | "file_not_found"
      | "ipa_too_large"
      | "invalid_ipa"
      | "missing_manage_key"
      | "upload_failed"
      | "api_error",
  ) {
    super(`${code}: ${message}`);
    this.name = "AppDropShareError";
    markExpected(this, code === "upload_failed" || code === "api_error" ? "network" : "user");
  }
}

// ---- Pure Node ZIP reader & macOS metadata stripper ----

type ZipEntry = {
  centralOffset: number;
  name: string;
  method: number;
  compressedSize: number;
  size: number;
  localOffset: number;
};

function findZipSignature(buffer: Buffer, signature: number, stop: number): number {
  for (let at = buffer.length - 22; at >= stop; at -= 1) {
    if (buffer.readUInt32LE(at) === signature) return at;
  }
  return -1;
}

function readZip64Extra(buffer: Buffer, start: number, length: number, entry: ZipEntry): void {
  for (let at = start; at + 4 <= start + length; ) {
    const id = buffer.readUInt16LE(at);
    const size = buffer.readUInt16LE(at + 2);
    if (id === 0x0001) {
      let field = at + 4;
      for (const key of ["size", "compressedSize", "localOffset"] as const) {
        if (entry[key] === 0xffffffff && field + 8 <= start + length) {
          entry[key] = Number(buffer.readBigUInt64LE(field));
          field += 8;
        }
      }
    }
    at += 4 + size;
  }
}

const MAX_ZIP_ENTRIES = 65_535;
const MAX_PLIST_UNCOMPRESSED_BYTES = 2 * 1024 * 1024;
const MAX_ICON_UNCOMPRESSED_BYTES = 16 * 1024 * 1024;
const MAX_PNG_DIMENSION = 4096;
const MAX_PNG_PIXELS = 4_000_000;
const MAX_BPLIST_OBJECTS = 10_000;
const MAX_BPLIST_COLLECTION = 4_096;
const MAX_CRASH_REPORT_BYTES = 10 * 1024 * 1024;
const MAX_TOTAL_CRASH_BYTES = 50 * 1024 * 1024;
const APPDROP_API_TIMEOUT_MS = 30_000;
const APPDROP_UPLOAD_TIMEOUT_MS = 5 * 60_000;
const APPDROP_CRASH_DOWNLOAD_TIMEOUT_MS = 60_000;

/** Serializes concurrent shares per vault scope across all provider instances. */
// Revocation by link can rewrite another scope or a legacy key. Serialize
// the short vault read-modify-writes separately, never overlapping network I/O
// under this lock or acquiring a second lane lock in the opposite order.
const vaultMutation = Symbol("AppDrop vault mutation");
const shareLocksByScope = new Map<string | symbol, Promise<unknown>>();

async function withScopeLock<T>(scopeKey: string | symbol | null | undefined, work: () => Promise<T>): Promise<T> {
  if (!scopeKey) return work();
  const previous = shareLocksByScope.get(scopeKey) ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const tail = previous.catch(() => undefined).then(() => gate);
  shareLocksByScope.set(scopeKey, tail);
  await previous.catch(() => undefined);
  try {
    return await work();
  } finally {
    release();
    if (shareLocksByScope.get(scopeKey) === tail) {
      shareLocksByScope.delete(scopeKey);
    }
  }
}

export function listZipEntries(buffer: Buffer): ZipEntry[] {
  if (buffer.length < 22) {
    throw new AppDropShareError("This file is too small to be a valid .ipa archive.", "invalid_ipa");
  }
  const eocd = findZipSignature(buffer, 0x06054b50, Math.max(0, buffer.length - 0xffff - 22));
  if (eocd < 0) {
    throw new AppDropShareError("This file isn't a valid zip/.ipa archive.", "invalid_ipa");
  }
  let count = buffer.readUInt16LE(eocd + 10);
  let offset = buffer.readUInt32LE(eocd + 16);
  if (offset === 0xffffffff || count === 0xffff) {
    const locator = eocd - 20;
    if (locator < 0 || buffer.readUInt32LE(locator) !== 0x07064b50) {
      throw new AppDropShareError("Unsupported Zip64 layout in .ipa archive.", "invalid_ipa");
    }
    const zip64 = Number(buffer.readBigUInt64LE(locator + 8));
    if (zip64 < 0 || zip64 + 56 > buffer.length) {
      throw new AppDropShareError("Corrupt Zip64 header in .ipa archive.", "invalid_ipa");
    }
    count = Number(buffer.readBigUInt64LE(zip64 + 32));
    offset = Number(buffer.readBigUInt64LE(zip64 + 48));
  }
  if (!Number.isSafeInteger(count) || count < 0 || count > MAX_ZIP_ENTRIES) {
    throw new AppDropShareError("Archive contains too many zip entries.", "invalid_ipa");
  }
  const entries: ZipEntry[] = [];
  for (let i = 0; i < count; i += 1) {
    if (offset < 0 || offset + 46 > buffer.length || buffer.readUInt32LE(offset) !== 0x02014b50) {
      throw new AppDropShareError("Corrupt zip central directory in .ipa archive.", "invalid_ipa");
    }
    const nameLength = buffer.readUInt16LE(offset + 28);
    const extraLength = buffer.readUInt16LE(offset + 30);
    const commentLength = buffer.readUInt16LE(offset + 32);
    const nextOffset = offset + 46 + nameLength + extraLength + commentLength;
    if (nextOffset > buffer.length) {
      throw new AppDropShareError("Truncated zip central directory entry in .ipa archive.", "invalid_ipa");
    }
    const entry: ZipEntry = {
      centralOffset: offset,
      name: buffer.toString("utf8", offset + 46, offset + 46 + nameLength),
      method: buffer.readUInt16LE(offset + 10),
      compressedSize: buffer.readUInt32LE(offset + 20),
      size: buffer.readUInt32LE(offset + 24),
      localOffset: buffer.readUInt32LE(offset + 42),
    };
    readZip64Extra(buffer, offset + 46 + nameLength, extraLength, entry);
    if (
      !Number.isSafeInteger(entry.compressedSize)
      || entry.compressedSize < 0
      || !Number.isSafeInteger(entry.localOffset)
      || entry.localOffset < 0
      || entry.localOffset + 30 > buffer.length
    ) {
      throw new AppDropShareError(`Invalid zip entry bounds for ${entry.name}.`, "invalid_ipa");
    }
    entries.push(entry);
    offset = nextOffset;
  }
  return entries;
}

export function readZipEntryBytes(buffer: Buffer, entry: ZipEntry, maxOutputBytes = MAX_PLIST_UNCOMPRESSED_BYTES): Buffer {
  const local = entry.localOffset;
  if (local < 0 || local + 30 > buffer.length || buffer.readUInt32LE(local) !== 0x04034b50) {
    throw new AppDropShareError(`Corrupt zip entry ${entry.name}.`, "invalid_ipa");
  }
  const start = local + 30 + buffer.readUInt16LE(local + 26) + buffer.readUInt16LE(local + 28);
  const end = start + entry.compressedSize;
  if (start < 0 || end > buffer.length) {
    throw new AppDropShareError(`Zip entry ${entry.name} extends past archive bounds.`, "invalid_ipa");
  }
  const data = buffer.subarray(start, end);
  if (entry.method === 0) {
    if (data.length > maxOutputBytes) {
      throw new AppDropShareError(`Zip entry ${entry.name} exceeds allowed uncompressed size.`, "invalid_ipa");
    }
    return data;
  }
  if (entry.method === 8) {
    try {
      return zlib.inflateRawSync(data, { maxOutputLength: maxOutputBytes });
    } catch {
      throw new AppDropShareError(`Failed to inflate ${entry.name} within size limit.`, "invalid_ipa");
    }
  }
  throw new AppDropShareError(`Unsupported zip compression method ${entry.method} in ${entry.name}.`, "invalid_ipa");
}

/** Finder's `._*` and `__MACOSX/` entries: iOS refuses an `.ipa` that contains them. */
export function isMacMetadataEntry(name: string): boolean {
  return name.startsWith("__MACOSX/") || name === "__MACOSX" || /(^|\/)__MACOSX(\/|$)/.test(name) || /(^|\/)\._[^/]*$/.test(name);
}

/**
 * Strips `__MACOSX/` and `._*` entries from an `.ipa` zip buffer without
 * recompressing kept entries (fast pass-through when already clean).
 * Rejects overlapping data ranges and enforces `maxOutputBytes` BEFORE
 * allocating the reconstructed archive.
 */
export function stripMacMetadataFromZip(
  buffer: Buffer,
  maxOutputBytes = APPDROP_HARD_MAX_BYTES,
): { buffer: Buffer; removed: string[] } {
  const plan = planMacMetadataStrip(buffer, maxOutputBytes);
  return { buffer: plan.parts ? Buffer.concat(plan.parts) : buffer, removed: plan.removed };
}

/**
 * The sanitized archive as zero-copy pieces: kept entry data stays a view of
 * `buffer`, only the rewritten headers and central directory are new. `parts`
 * is null when nothing needs stripping (the archive is `buffer` itself), so a
 * 500 MB `.ipa` is never copied a second time. `kept` are `buffer`'s own
 * entries minus the Mac metadata, for reading the plist and entitlements
 * without parsing the directory again.
 */
export function planMacMetadataStrip(
  buffer: Buffer,
  maxOutputBytes = APPDROP_HARD_MAX_BYTES,
  parsedEntries?: ZipEntry[],
): { parts: Buffer[] | null; length: number; removed: string[]; kept: ZipEntry[] } {
  const entries = parsedEntries ?? listZipEntries(buffer);
  const removed = entries.filter((e) => isMacMetadataEntry(e.name)).map((e) => e.name);
  const kept = entries.filter((e) => !isMacMetadataEntry(e.name));

  // Always validate local header bounds and reject overlapping entry data ranges
  // even when no Mac metadata needs stripping (prevents zip-bomb aliasing during scans).
  const ranges: Array<{ start: number; end: number; name: string }> = [];
  let projectedPayloadBytes = 0;
  let projectedCentralBytes = 0;

  for (const e of kept) {
    const local = e.localOffset;
    if (local < 0 || local + 30 > buffer.length || buffer.readUInt32LE(local) !== 0x04034b50) {
      throw new AppDropShareError(`Corrupt zip entry ${e.name}.`, "invalid_ipa");
    }
    const localNameLen = buffer.readUInt16LE(local + 26);
    const localExtraLen = buffer.readUInt16LE(local + 28);
    const dataStart = local + 30 + localNameLen + localExtraLen;
    const dataEnd = dataStart + e.compressedSize;
    if (dataStart < 0 || dataEnd > buffer.length) {
      throw new AppDropShareError(`Zip entry ${e.name} extends past archive bounds.`, "invalid_ipa");
    }
    if (e.compressedSize > 0) {
      ranges.push({ start: dataStart, end: dataEnd, name: e.name });
    }
    const nameBytesLen = Buffer.byteLength(e.name, "utf8");
    const centralExtraLen = buffer.readUInt16LE(e.centralOffset + 30);
    projectedPayloadBytes += 30 + nameBytesLen + e.compressedSize;
    projectedCentralBytes += 46 + nameBytesLen + centralExtraLen;
    if (projectedPayloadBytes + projectedCentralBytes + 22 > maxOutputBytes) {
      throw new AppDropShareError("The sanitized .ipa exceeds AppDrop's size limit.", "ipa_too_large");
    }
  }

  ranges.sort((a, b) => a.start - b.start);
  for (let i = 1; i < ranges.length; i += 1) {
    if (ranges[i - 1]!.end > ranges[i]!.start) {
      throw new AppDropShareError(
        `Archive contains overlapping zip entries (${ranges[i - 1]!.name} and ${ranges[i]!.name}).`,
        "invalid_ipa",
      );
    }
  }

  if (removed.length === 0) return { parts: null, length: buffer.length, removed, kept };

  const parts: Buffer[] = [];
  const centrals: Buffer[] = [];
  let offset = 0;

  for (const e of kept) {
    const local = e.localOffset;
    const dataStart = local + 30 + buffer.readUInt16LE(local + 26) + buffer.readUInt16LE(local + 28);
    const nameBytes = Buffer.from(e.name, "utf8");
    const central = buffer.subarray(e.centralOffset, e.centralOffset + 46);
    const flags = central.readUInt16LE(8) & ~0x0008;

    const header = Buffer.alloc(30 + nameBytes.length);
    header.writeUInt32LE(0x04034b50, 0);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(flags, 6);
    header.writeUInt16LE(e.method, 8);
    header.writeUInt16LE(central.readUInt16LE(12), 10);
    header.writeUInt16LE(central.readUInt16LE(14), 12);
    header.writeUInt32LE(central.readUInt32LE(16), 14);
    header.writeUInt32LE(e.compressedSize, 18);
    header.writeUInt32LE(e.size, 22);
    header.writeUInt16LE(nameBytes.length, 26);
    header.writeUInt16LE(0, 28);
    nameBytes.copy(header, 30);

    const centralNameLen = central.readUInt16LE(28);
    const centralExtraLen = central.readUInt16LE(30);
    const extra = buffer.subarray(e.centralOffset + 46 + centralNameLen, e.centralOffset + 46 + centralNameLen + centralExtraLen);

    const dir = Buffer.alloc(46 + nameBytes.length + extra.length);
    central.copy(dir, 0);
    dir.writeUInt16LE(flags, 8);
    dir.writeUInt16LE(nameBytes.length, 28);
    dir.writeUInt16LE(extra.length, 30);
    dir.writeUInt16LE(0, 32);
    dir.writeUInt32LE(offset, 42);
    nameBytes.copy(dir, 46);
    extra.copy(dir, 46 + nameBytes.length);

    parts.push(header, buffer.subarray(dataStart, dataStart + e.compressedSize));
    centrals.push(dir);
    offset += header.length + e.compressedSize;
  }

  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(kept.length, 8);
  end.writeUInt16LE(kept.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  parts.push(directory, end);
  return { parts, length: offset + directory.length + end.length, removed, kept };
}

/** Random access over an archive held as pieces; a range inside one piece is a view, never a copy. */
type ArchiveBytes = { length: number; slice(start: number, end: number): Buffer };

function archiveFromParts(parts: Buffer[]): ArchiveBytes {
  const starts: number[] = [];
  let length = 0;
  for (const part of parts) {
    starts.push(length);
    length += part.length;
  }
  return {
    length,
    slice(start, end) {
      const from = Math.max(0, start);
      const to = Math.min(length, end);
      if (to <= from) return Buffer.alloc(0);
      const pieces: Buffer[] = [];
      for (let index = 0; index < parts.length; index += 1) {
        const partStart = starts[index]!;
        const part = parts[index]!;
        const partEnd = partStart + part.length;
        if (partEnd <= from) continue;
        if (partStart >= to) break;
        pieces.push(part.subarray(Math.max(0, from - partStart), Math.min(part.length, to - partStart)));
      }
      return pieces.length === 1 ? pieces[0]! : Buffer.concat(pieces, to - from);
    },
  };
}

// ---- Pure Node binary & XML plist parser ----

function parsePlistBytes(bytes: Buffer): Record<string, unknown> {
  const parsed = bytes.subarray(0, 8).toString("latin1") === "bplist00"
    ? parseBinaryPlist(bytes)
    : parseXmlPlist(bytes.toString("utf8"));
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    throw new AppDropShareError("Could not read Info.plist dictionary from .ipa.", "invalid_ipa");
  }
  return parsed as Record<string, unknown>;
}

function parseBinaryPlist(buffer: Buffer): unknown {
  if (buffer.length < 40) throw new AppDropShareError("Truncated binary Info.plist.", "invalid_ipa");
  const trailer = buffer.length - 32;
  const offsetSize = buffer[trailer + 6]!;
  const refSize = buffer[trailer + 7]!;
  const objectCount = Number(buffer.readBigUInt64BE(trailer + 8));
  const top = Number(buffer.readBigUInt64BE(trailer + 16));
  const table = Number(buffer.readBigUInt64BE(trailer + 24));
  const validWidth = (size: number): boolean => size === 1 || size === 2 || size === 4 || size === 8;
  if (
    !validWidth(offsetSize)
    || !validWidth(refSize)
    || !Number.isSafeInteger(objectCount)
    || objectCount < 1
    || objectCount > MAX_BPLIST_OBJECTS
    || !Number.isSafeInteger(top)
    || top < 0
    || top >= objectCount
    || !Number.isSafeInteger(table)
    || table < 8
    || table + objectCount * offsetSize > trailer
  ) {
    throw new AppDropShareError("Invalid binary Info.plist trailer.", "invalid_ipa");
  }

  const readUInt = (at: number, size: number): number => {
    if (at < 0 || size <= 0 || size > 8 || at + size > buffer.length) {
      throw new AppDropShareError("Out-of-bounds integer read in binary Info.plist.", "invalid_ipa");
    }
    let value = 0;
    for (let i = 0; i < size; i += 1) value = value * 256 + buffer[at + i]!;
    if (!Number.isSafeInteger(value)) {
      throw new AppDropShareError("Integer overflow in binary Info.plist.", "invalid_ipa");
    }
    return value;
  };
  const objectAt = (ref: number): number => {
    if (!Number.isInteger(ref) || ref < 0 || ref >= objectCount) {
      throw new AppDropShareError("Out-of-bounds object reference in binary Info.plist.", "invalid_ipa");
    }
    const at = readUInt(table + ref * offsetSize, offsetSize);
    if (at < 8 || at >= table) {
      throw new AppDropShareError("Out-of-bounds object offset in binary Info.plist.", "invalid_ipa");
    }
    return at;
  };

  const memo = new Map<number, unknown>();
  const visiting = new Set<number>();
  let visitedNodes = 0;

  const parse = (ref: number, depth = 0): unknown => {
    if (depth > 64) throw new AppDropShareError("Info.plist is nested too deeply.", "invalid_ipa");
    if (memo.has(ref)) return memo.get(ref);
    if (visiting.has(ref)) {
      throw new AppDropShareError("Cyclic object reference in binary Info.plist.", "invalid_ipa");
    }
    visitedNodes += 1;
    if (visitedNodes > MAX_BPLIST_OBJECTS) {
      throw new AppDropShareError("Binary Info.plist exceeds node budget.", "invalid_ipa");
    }
    visiting.add(ref);
    try {
      const at = objectAt(ref);
      const marker = buffer[at]!;
      const kind = marker >> 4;
      let info = marker & 0x0f;
      let body = at + 1;
      if (kind !== 0 && kind !== 1 && kind !== 2 && kind !== 3 && info === 0x0f) {
        if (body >= table) throw new AppDropShareError("Truncated length header in binary Info.plist.", "invalid_ipa");
        const sizeMarker = buffer[body]!;
        if ((sizeMarker >> 4) !== 0x1) {
          throw new AppDropShareError("Invalid length marker in binary Info.plist.", "invalid_ipa");
        }
        const exponent = sizeMarker & 0x0f;
        if (exponent > 3) throw new AppDropShareError("Unsupported length width in binary Info.plist.", "invalid_ipa");
        const bytes = 1 << exponent;
        if (body + 1 + bytes > table) throw new AppDropShareError("Truncated length value in binary Info.plist.", "invalid_ipa");
        info = readUInt(body + 1, bytes);
        body += 1 + bytes;
      }
      let decoded: unknown;
      switch (kind) {
        case 0x0:
          decoded = info === 0x09 ? true : info === 0x08 ? false : null;
          break;
        case 0x1: {
          if (info > 3) throw new AppDropShareError("Unsupported integer width in binary Info.plist.", "invalid_ipa");
          const bytes = 1 << info;
          if (body + bytes > table) throw new AppDropShareError("Truncated integer in binary Info.plist.", "invalid_ipa");
          decoded = bytes === 8 ? Number(buffer.readBigInt64BE(body)) : readUInt(body, bytes);
          break;
        }
        case 0x2: {
          if (info !== 2 && info !== 3) throw new AppDropShareError("Unsupported real width in binary Info.plist.", "invalid_ipa");
          const bytes = 1 << info;
          if (body + bytes > table) throw new AppDropShareError("Truncated real in binary Info.plist.", "invalid_ipa");
          decoded = info === 2 ? buffer.readFloatBE(body) : buffer.readDoubleBE(body);
          break;
        }
        case 0x3:
          if (body + 8 > table) throw new AppDropShareError("Truncated date in binary Info.plist.", "invalid_ipa");
          decoded = new Date(Date.UTC(2001, 0, 1) + buffer.readDoubleBE(body) * 1000);
          break;
        case 0x4:
          if (info > MAX_PLIST_UNCOMPRESSED_BYTES || body + info > table) {
            throw new AppDropShareError("Truncated data blob in binary Info.plist.", "invalid_ipa");
          }
          decoded = buffer.subarray(body, body + info);
          break;
        case 0x5:
          if (info > MAX_PLIST_UNCOMPRESSED_BYTES || body + info > table) {
            throw new AppDropShareError("Truncated ASCII string in binary Info.plist.", "invalid_ipa");
          }
          decoded = buffer.toString("latin1", body, body + info);
          break;
        case 0x6:
          if (info > MAX_PLIST_UNCOMPRESSED_BYTES / 2 || body + info * 2 > table) {
            throw new AppDropShareError("Truncated UTF-16 string in binary Info.plist.", "invalid_ipa");
          }
          decoded = Buffer.from(buffer.subarray(body, body + info * 2)).swap16().toString("utf16le");
          break;
        case 0xa: {
          if (info > MAX_BPLIST_COLLECTION || body + info * refSize > table) {
            throw new AppDropShareError("Invalid array size in binary Info.plist.", "invalid_ipa");
          }
          const arr: unknown[] = [];
          for (let i = 0; i < info; i += 1) {
            arr.push(parse(readUInt(body + i * refSize, refSize), depth + 1));
          }
          decoded = arr;
          break;
        }
        case 0xd: {
          if (info > MAX_BPLIST_COLLECTION || body + info * 2 * refSize > table) {
            throw new AppDropShareError("Invalid dictionary size in binary Info.plist.", "invalid_ipa");
          }
          const result: Record<string, unknown> = {};
          for (let i = 0; i < info; i += 1) {
            const key = String(parse(readUInt(body + i * refSize, refSize), depth + 1));
            result[key] = parse(readUInt(body + (info + i) * refSize, refSize), depth + 1);
          }
          decoded = result;
          break;
        }
        default:
          decoded = null;
      }
      memo.set(ref, decoded);
      return decoded;
    } finally {
      visiting.delete(ref);
    }
  };
  return parse(top);
}

/** Linear-time XML prolog/DOCTYPE/comment stripper immune to catastrophic regex backtracking. */
function stripXmlPrologAndComments(text: string): string {
  const parts: string[] = [];
  let pos = 0;
  while (pos < text.length) {
    const lt = text.indexOf("<", pos);
    if (lt < 0) {
      parts.push(text.slice(pos));
      break;
    }
    if (lt > pos) parts.push(text.slice(pos, lt));
    if (text.startsWith("<!--", lt)) {
      const end = text.indexOf("-->", lt + 4);
      if (end < 0) throw new AppDropShareError("Unterminated XML comment in Info.plist.", "invalid_ipa");
      pos = end + 3;
    } else if (text.startsWith("<?", lt)) {
      const end = text.indexOf("?>", lt + 2);
      if (end < 0) throw new AppDropShareError("Unterminated XML declaration in Info.plist.", "invalid_ipa");
      pos = end + 2;
    } else if (text.startsWith("<!DOCTYPE", lt)) {
      const end = text.indexOf(">", lt + 9);
      if (end < 0) throw new AppDropShareError("Unterminated XML DOCTYPE in Info.plist.", "invalid_ipa");
      pos = end + 1;
    } else {
      parts.push("<");
      pos = lt + 1;
    }
  }
  return parts.join("");
}

function parseXmlPlist(text: string): unknown {
  const cleaned = stripXmlPrologAndComments(text);
  const tokens = [
    ...cleaned.matchAll(/<(\/?)([A-Za-z]+)[^>]*?(\/?)>|([^<]+)/g),
  ];
  let at = 0;
  const unescape = (value: string): string =>
    value
      .replace(/&lt;/g, "<")
      .replace(/&gt;/g, ">")
      .replace(/&quot;/g, '"')
      .replace(/&apos;/g, "'")
      .replace(/&amp;/g, "&");
  const skipSpace = (): void => {
    while (at < tokens.length && tokens[at]?.[4] !== undefined && !tokens[at]![4]!.trim()) at += 1;
  };
  const textUntil = (tag: string): string => {
    let value = "";
    while (at < tokens.length && !(tokens[at]?.[1] === "/" && tokens[at]?.[2] === tag)) {
      value += tokens[at]?.[4] ?? "";
      at += 1;
    }
    at += 1;
    return unescape(value);
  };
  const parseValue = (): unknown => {
    skipSpace();
    const token = tokens[at++];
    const tag = token?.[2];
    const selfClosing = token?.[3];
    switch (tag) {
      case "plist": {
        const inner = parseValue();
        skipSpace();
        at += 1;
        return inner;
      }
      case "dict": {
        const result: Record<string, unknown> = {};
        if (selfClosing) return result;
        for (skipSpace(); tokens[at] && !(tokens[at]?.[1] === "/" && tokens[at]?.[2] === "dict"); skipSpace()) {
          at += 1;
          const key = textUntil("key");
          result[key] = parseValue();
        }
        at += 1;
        return result;
      }
      case "array": {
        const result: unknown[] = [];
        if (selfClosing) return result;
        for (skipSpace(); tokens[at] && !(tokens[at]?.[1] === "/" && tokens[at]?.[2] === "array"); skipSpace()) {
          result.push(parseValue());
        }
        at += 1;
        return result;
      }
      case "string":
        return selfClosing ? "" : textUntil("string");
      case "integer":
        return Number(textUntil("integer"));
      case "real":
        return Number(textUntil("real"));
      case "true":
        return true;
      case "false":
        return false;
      case "date":
        return new Date(textUntil("date"));
      case "data":
        return selfClosing ? Buffer.alloc(0) : Buffer.from(textUntil("data").replace(/\s+/g, ""), "base64");
      default:
        throw new AppDropShareError("Could not parse XML Info.plist.", "invalid_ipa");
    }
  };
  return parseValue();
}

// ---- Icon extraction (with CgBI uncrush) ----

let crcTable: Uint32Array | null = null;
function crc32(bytes: Buffer): number {
  if (!crcTable) {
    crcTable = Uint32Array.from({ length: 256 }, (_, n) => {
      let c = n;
      for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      return c >>> 0;
    });
  }
  let crc = 0xffffffff;
  for (const byte of bytes) crc = crcTable[(crc ^ byte) & 0xff]! ^ (crc >>> 8);
  return (crc ^ 0xffffffff) >>> 0;
}

function pngChunk(type: string, data: Buffer): Buffer {
  const typed = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  typed.copy(out, 4);
  out.writeUInt32BE(crc32(typed), 8 + data.length);
  return out;
}

function uncrushPng(png: Buffer): Buffer {
  if (png.length < 24) return png;
  let offset = 8;
  let crushed = false;
  let width = 0;
  let height = 0;
  const idat: Buffer[] = [];
  let idatTotal = 0;
  while (offset + 12 <= png.length) {
    const length = png.readUInt32BE(offset);
    if (offset + 12 + length > png.length) break;
    const type = png.toString("latin1", offset + 4, offset + 8);
    const data = png.subarray(offset + 8, offset + 8 + length);
    if (type === "CgBI") crushed = true;
    if (type === "IHDR" && data.length >= 13) {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      if (crushed && (data[8] !== 8 || data[9] !== 6 || data[12] !== 0)) return png;
    }
    if (type === "IDAT") {
      idatTotal += data.length;
      if (idatTotal > MAX_ICON_UNCOMPRESSED_BYTES) return png;
      idat.push(data);
    }
    if (type === "IEND") break;
    offset += 12 + length;
  }
  if (
    !crushed
    || width <= 0
    || height <= 0
    || width > MAX_PNG_DIMENSION
    || height > MAX_PNG_DIMENSION
    || width * height > MAX_PNG_PIXELS
  ) {
    return png;
  }

  const stride = width * 4;
  const expectedFilteredBytes = height * (stride + 1);
  let filtered: Buffer;
  try {
    filtered = zlib.inflateRawSync(Buffer.concat(idat, idatTotal), { maxOutputLength: expectedFilteredBytes });
  } catch {
    return png;
  }
  if (filtered.length !== expectedFilteredBytes) return png;
  const out = Buffer.alloc(expectedFilteredBytes);
  const previous = new Uint8Array(stride);
  const row = new Uint8Array(stride);
  for (let y = 0; y < height; y += 1) {
    const start = y * (stride + 1);
    const filter = filtered[start] ?? 0;
    for (let x = 0; x < stride; x += 1) {
      const raw = filtered[start + 1 + x] ?? 0;
      const left = x >= 4 ? row[x - 4]! : 0;
      const up = previous[x]!;
      const upLeft = x >= 4 ? previous[x - 4]! : 0;
      let val = raw;
      if (filter === 1) val = raw + left;
      else if (filter === 2) val = raw + up;
      else if (filter === 3) val = raw + ((left + up) >> 1);
      else if (filter === 4) {
        const p = left + up - upLeft;
        const pa = Math.abs(p - left);
        const pb = Math.abs(p - up);
        const pc = Math.abs(p - upLeft);
        val = raw + (pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft);
      }
      row[x] = val & 0xff;
    }
    previous.set(row);
    for (let x = 0; x < stride; x += 4) {
      const alpha = row[x + 3]!;
      const unpremultiply = (c: number): number => (alpha ? Math.min(255, Math.round((c * 255) / alpha)) : 0);
      out[start + 1 + x] = unpremultiply(row[x + 2]!);
      out[start + 2 + x] = unpremultiply(row[x + 1]!);
      out[start + 3 + x] = unpremultiply(row[x]!);
      out[start + 4 + x] = alpha;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr.set([8, 6, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    pngChunk("IHDR", ihdr),
    pngChunk("IDAT", zlib.deflateSync(out)),
    pngChunk("IEND", Buffer.alloc(0)),
  ]);
}

const APP_ROOT_FILE = /^Payload\/[^/]+\.app\/([^/]+)$/;

export type IpaSummary = {
  name: string;
  bundleId: string;
  version: string;
  shortVersion: string | null;
  icon: Buffer | null;
  infoPlist: Record<string, unknown>;
  entries: ZipEntry[];
};

export function summarizeIpaBuffer(
  buffer: Buffer,
  maxIconBytes = APPDROP_MAX_ICON_BYTES,
  parsedEntries?: ZipEntry[],
): IpaSummary {
  const entries = parsedEntries ?? listZipEntries(buffer);
  const plistEntry = entries.find((entry) => /^Payload\/[^/]+\.app\/Info\.plist$/.test(entry.name));
  if (!plistEntry) {
    throw new AppDropShareError("This doesn't look like an iOS .ipa: no Payload/<App>.app/Info.plist found.", "invalid_ipa");
  }
  const info = parsePlistBytes(readZipEntryBytes(buffer, plistEntry, MAX_PLIST_UNCOMPRESSED_BYTES));
  const bundleId = typeof info.CFBundleIdentifier === "string" && info.CFBundleIdentifier.trim()
    ? info.CFBundleIdentifier.trim()
    : null;
  if (!bundleId) {
    throw new AppDropShareError("The app's Info.plist has no CFBundleIdentifier.", "invalid_ipa");
  }

  // Pick largest readable PNG icon under maxIconBytes (512 KB).
  const iconsObj = info.CFBundleIcons as { CFBundlePrimaryIcon?: { CFBundleIconFiles?: unknown[]; CFBundleIconName?: unknown } } | undefined;
  const primary = iconsObj?.CFBundlePrimaryIcon;
  const iconNames = [
    ...(Array.isArray(primary?.CFBundleIconFiles) ? primary.CFBundleIconFiles : []),
    ...(typeof primary?.CFBundleIconName === "string" ? [primary.CFBundleIconName] : []),
    ...(Array.isArray(info.CFBundleIconFiles) ? info.CFBundleIconFiles : []),
    "AppIcon",
  ].map((name) => String(name).replace(/\.png$/i, ""));

  let icon: Buffer | null = null;
  const candidates = entries
    .map((entry) => ({ entry, file: APP_ROOT_FILE.exec(entry.name)?.[1] ?? null }))
    .filter(({ file }) => file !== null && file.endsWith(".png") && iconNames.some((name) => file.startsWith(name)))
    .sort((a, b) => b.entry.size - a.entry.size);

  for (const { entry } of candidates) {
    try {
      const png = uncrushPng(readZipEntryBytes(buffer, entry, MAX_ICON_UNCOMPRESSED_BYTES));
      if (png.length <= maxIconBytes) {
        icon = png;
        break;
      }
    } catch {
      // Try next icon size.
    }
  }

  return {
    name: String(info.CFBundleDisplayName ?? info.CFBundleName ?? "App"),
    bundleId,
    version: String(info.CFBundleVersion ?? "1"),
    shortVersion: typeof info.CFBundleShortVersionString === "string" ? info.CFBundleShortVersionString : null,
    icon,
    infoPlist: info,
    entries,
  };
}

// ---- Entitlement & IAP dependency scanner (free Apple ID warnings) ----

export const ENTITLEMENT_WARNING_TEMPLATES: Record<EntitlementWarningKind, { title: string; detail: string }> = {
  push: {
    title: "Push notifications",
    detail: "Apple Push Notification Service (aps-environment) is not available on free Apple ID signing — push notifications will not register or arrive on AppDrop installs.",
  },
  iap: {
    title: "In-App Purchases (StoreKit / RevenueCat)",
    detail: "In-App Purchases require a paid Apple Developer account capability and won't complete real purchases when signed with a free Apple ID.",
  },
  appGroups: {
    title: "App Groups",
    detail: "Shared App Groups containers are restricted on free Apple ID signing and may fail to share state across extensions.",
  },
  widgets: {
    title: "Widgets / App Extensions",
    detail: "App extensions (.appex / WidgetKit) count toward the 3-app free Apple ID limit and often require App Groups; they may not load under free Apple ID signing.",
  },
  icloud: {
    title: "iCloud / CloudKit",
    detail: "iCloud and CloudKit containers are unavailable on free Apple ID signing and will fail at runtime.",
  },
  associatedDomains: {
    title: "Associated Domains (universal links, passkeys)",
    detail: "Associated Domains needs a paid Apple Developer account — universal links open in Safari and passkeys or shared web logins for the domain fail on AppDrop installs signed with a free Apple ID.",
  },
  signInWithApple: {
    title: "Sign in with Apple",
    detail: "Sign in with Apple needs a paid Apple Developer account — the sign-in sheet fails on AppDrop installs signed with a free Apple ID, so give testers another way to sign in.",
  },
};

function addEvidence(map: Map<EntitlementWarningKind, Set<string>>, kind: EntitlementWarningKind, source: string): void {
  let set = map.get(kind);
  if (!set) {
    set = new Set<string>();
    map.set(kind, set);
  }
  set.add(source);
}

function scanEntitlementText(map: Map<EntitlementWarningKind, Set<string>>, text: string, source: string): void {
  if (/aps-environment/i.test(text)) addEvidence(map, "push", source);
  if (/com\.apple\.security\.application-groups/i.test(text)) addEvidence(map, "appGroups", source);
  if (/com\.apple\.developer\.icloud|com\.apple\.developer\.ubiquity/i.test(text)) addEvidence(map, "icloud", source);
  if (/com\.apple\.developer\.in-app-payments/i.test(text)) addEvidence(map, "iap", source);
  if (/com\.apple\.developer\.associated-domains/i.test(text)) addEvidence(map, "associatedDomains", source);
  if (/com\.apple\.developer\.applesignin/i.test(text)) addEvidence(map, "signInWithApple", source);
}

async function readRegularFileUtf8Bounded(filePath: string, maxBytes: number): Promise<string | null> {
  const openFlags = fs.constants.O_RDONLY
    | (typeof fs.constants.O_NOFOLLOW === "number" ? fs.constants.O_NOFOLLOW : 0)
    | (typeof fs.constants.O_NONBLOCK === "number" ? fs.constants.O_NONBLOCK : 0);
  let handle: fs.promises.FileHandle | null = null;
  try {
    handle = await fs.promises.open(filePath, openFlags);
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > maxBytes) return null;
    return await handle.readFile({ encoding: "utf8" });
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function collectProjectEntitlementFiles(projectRoot: string, maxDepth = 4): Promise<string[]> {
  const results: string[] = [];
  const skip = new Set(["node_modules", ".git", "Pods", "DerivedData", "build", "dist", ".ade"]);
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > maxDepth) return;
    let entries: fs.Dirent[];
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    const subdirs: string[] = [];
    for (const entry of entries) {
      if (skip.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        subdirs.push(full);
      } else if (entry.isFile() && entry.name.endsWith(".entitlements")) {
        results.push(full);
      }
    }
    await Promise.all(subdirs.map((sub) => walk(sub, depth + 1)));
  };
  await walk(projectRoot, 0);
  return results.sort();
}

/**
 * Scans both the `.ipa` archive AND optional `projectRoot` for capabilities
 * (each `EntitlementWarningKind`) that won't work on a free Apple ID install.
 */
export async function scanEntitlementWarnings(args: {
  ipaBuffer?: Buffer | null;
  ipaEntries?: ZipEntry[] | null;
  projectRoot?: string | null;
}): Promise<EntitlementWarning[]> {
  const evidence = new Map<EntitlementWarningKind, Set<string>>();

  // 1. Scan IPA contents (PlugIns/*.appex, embedded entitlements, Frameworks)
  if (args.ipaBuffer) {
    const entries = args.ipaEntries ?? listZipEntries(args.ipaBuffer);
    for (const entry of entries) {
      if (/^Payload\/[^/]+\.app\/PlugIns\/[^/]+\.appex\/?/.test(entry.name)) {
        const extName = /PlugIns\/([^/]+\.appex)/.exec(entry.name)?.[1] ?? "PlugIns/*.appex";
        addEvidence(evidence, "widgets", extName);
      }
      if (/\.entitlements$|\.xcent$/i.test(entry.name) && entry.size <= 256 * 1024) {
        try {
          const text = readZipEntryBytes(args.ipaBuffer, entry).toString("utf8");
          scanEntitlementText(evidence, text, entry.name);
        } catch {
          // Ignore unreadable entry.
        }
      }
      if (/Frameworks\/(RevenueCat|PurchasesHybridCommon|StoreKit)/i.test(entry.name)) {
        addEvidence(evidence, "iap", path.basename(entry.name));
      }
    }
  }

  // 2. Scan project files (`.entitlements`, `package.json`, `app.json`)
  if (args.projectRoot) {
    const root = path.resolve(args.projectRoot);
    // The walk and the two manifest reads are independent: run them together,
    // then read every entitlements file at once.
    const [entitlementFiles, pkgRaw, appJsonRaw] = await Promise.all([
      collectProjectEntitlementFiles(root),
      readRegularFileUtf8Bounded(path.join(root, "package.json"), 1024 * 1024),
      readRegularFileUtf8Bounded(path.join(root, "app.json"), 512 * 1024),
    ]);
    const entitlementTexts = await Promise.all(entitlementFiles.map((file) => readRegularFileUtf8Bounded(file, 256 * 1024)));
    entitlementFiles.forEach((file, index) => {
      const text = entitlementTexts[index];
      if (text) scanEntitlementText(evidence, text, path.relative(root, file));
    });

    if (pkgRaw) {
      try {
        const pkg = JSON.parse(pkgRaw) as { dependencies?: Record<string, unknown>; devDependencies?: Record<string, unknown> };
        const deps = Object.keys({ ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) });
        for (const dep of deps) {
          if (["expo-notifications", "react-native-onesignal", "@react-native-firebase/messaging"].includes(dep)) {
            addEvidence(evidence, "push", `package.json (${dep})`);
          }
          if (["react-native-iap", "react-native-purchases", "expo-in-app-purchases", "react-native-adapty", "expo-iap"].includes(dep)) {
            addEvidence(evidence, "iap", `package.json (${dep})`);
          }
          if (dep.includes("widget") || dep === "react-native-widget-extension") {
            addEvidence(evidence, "widgets", `package.json (${dep})`);
          }
          if (dep.includes("icloud") || dep.includes("cloudkit")) {
            addEvidence(evidence, "icloud", `package.json (${dep})`);
          }
          if (["expo-apple-authentication", "@invertase/react-native-apple-authentication"].includes(dep)) {
            addEvidence(evidence, "signInWithApple", `package.json (${dep})`);
          }
        }
      } catch {
        // Ignore invalid package.json.
      }
    }

    if (appJsonRaw) {
      scanEntitlementText(evidence, appJsonRaw, "app.json");
      if (/"usesIcloudStorage"\s*:\s*true/i.test(appJsonRaw)) {
        addEvidence(evidence, "icloud", "app.json (usesIcloudStorage)");
      }
      if (/"associatedDomains"\s*:\s*\[\s*"/i.test(appJsonRaw)) {
        addEvidence(evidence, "associatedDomains", "app.json (associatedDomains)");
      }
      if (/"usesAppleSignIn"\s*:\s*true/i.test(appJsonRaw)) {
        addEvidence(evidence, "signInWithApple", "app.json (usesAppleSignIn)");
      }
    }
  }

  const orderedKinds: EntitlementWarningKind[] = ["push", "iap", "signInWithApple", "associatedDomains", "appGroups", "widgets", "icloud"];
  const warnings: EntitlementWarning[] = [];
  for (const kind of orderedKinds) {
    const sources = evidence.get(kind);
    if (!sources || sources.size === 0) continue;
    const template = ENTITLEMENT_WARNING_TEMPLATES[kind];
    warnings.push({
      kind,
      title: template.title,
      detail: template.detail,
      evidence: [...sources].sort(),
    });
  }
  return warnings;
}

// ---- Link & Vault helpers ----

export function parseAppDropLink(linkOrId: string): { id: string; key: string | null } {
  const match = /(?:^|\/d\/)([a-z0-9]{6,32})(?:\/manage)?\/?(?:#([A-Za-z0-9_-]+))?$/i.exec(linkOrId.trim());
  if (!match) {
    // The text after `#` is a manage key: never echoed.
    const shown = linkOrId.trim().replace(/#.*$/s, "#…").slice(0, 120);
    throw new AppDropShareError(`"${shown}" is not a valid AppDrop share link or drop ID.`, "api_error");
  }
  return { id: match[1]!, key: match[2] ?? null };
}

async function assertCanonicalWithinAllowedRoot(
  targetPath: string,
  allowedRoot: string | null | undefined,
  label: string,
): Promise<string> {
  const realpathFn = fs.promises.realpath;
  const canonicalTarget = await realpathFn(targetPath);
  if (!allowedRoot) return canonicalTarget;
  const canonicalRoot = await realpathFn(allowedRoot);
  if (canonicalTarget !== canonicalRoot && !isPathInside(canonicalTarget, canonicalRoot)) {
    throw new AppDropShareError(`${label} escapes the allowed project directory.`, "invalid_ipa");
  }
  return canonicalTarget;
}

/** Validates the nearest existing ancestor of a not-yet-created directory BEFORE calling `mkdir`. */
async function assertNearestAncestorWithinAllowedRoot(
  dirPath: string,
  allowedRoot: string | null | undefined,
  label: string,
): Promise<void> {
  if (!allowedRoot) return;
  const canonicalRoot = await fs.promises.realpath(allowedRoot);
  let cursor = path.resolve(dirPath);
  while (true) {
    try {
      const canonical = await fs.promises.realpath(cursor);
      if (canonical !== canonicalRoot && !isPathInside(canonical, canonicalRoot)) {
        throw new AppDropShareError(`${label} escapes the allowed project directory.`, "invalid_ipa");
      }
      return;
    } catch (error) {
      if (error instanceof AppDropShareError) throw error;
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      const parent = path.dirname(cursor);
      if (parent === cursor) {
        throw new AppDropShareError(`${label} escapes the allowed project directory.`, "invalid_ipa");
      }
      cursor = parent;
    }
  }
}

async function readResponseBytesCapped(
  response: Response,
  maxBytes: number,
  remainingTotalBytes: number,
): Promise<Buffer> {
  const cap = Math.min(maxBytes, remainingTotalBytes);
  const declared = Number(response.headers.get("content-length") ?? "0");
  if (Number.isFinite(declared) && declared > cap) {
    throw new AppDropShareError("Crash report download exceeds allowed size budget.", "api_error");
  }
  if (response.body && typeof response.body.getReader === "function") {
    const reader = response.body.getReader();
    const chunks: Buffer[] = [];
    let total = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value) {
          total += value.byteLength;
          if (total > cap) {
            await reader.cancel().catch(() => undefined);
            throw new AppDropShareError("Crash report download exceeds allowed size budget.", "api_error");
          }
          chunks.push(Buffer.from(value));
        }
      }
    } finally {
      reader.releaseLock();
    }
    return Buffer.concat(chunks, total);
  }
  const bytes = Buffer.from(await response.arrayBuffer());
  if (bytes.byteLength > cap) {
    throw new AppDropShareError("Crash report download exceeds allowed size budget.", "api_error");
  }
  return bytes;
}

async function writeCrashReportAtomically(
  outDir: string,
  filename: string,
  bytes: Buffer,
  allowedRoot: string | null | undefined,
): Promise<string> {
  const canonicalOutDir = await assertCanonicalWithinAllowedRoot(outDir, allowedRoot, "Crash output directory");
  const target = path.join(canonicalOutDir, filename);
  const existing = await fs.promises.lstat(target).catch((err: NodeJS.ErrnoException) => {
    if (err.code === "ENOENT") return null;
    throw err;
  });
  if (existing && (existing.isSymbolicLink() || !existing.isFile())) {
    throw new AppDropShareError(`Refusing to overwrite non-regular crash file ${filename}.`, "api_error");
  }
  const tmpPath = path.join(canonicalOutDir, `.${filename}.${randomUUID()}.tmp`);
  await fs.promises.writeFile(tmpPath, bytes, { flag: "wx", mode: 0o600 });
  try {
    const checkBeforeRename = await fs.promises.lstat(target).catch((err: NodeJS.ErrnoException) => {
      if (err.code === "ENOENT") return null;
      throw err;
    });
    if (checkBeforeRename && (checkBeforeRename.isSymbolicLink() || !checkBeforeRename.isFile())) {
      throw new AppDropShareError(`Refusing to overwrite non-regular crash file ${filename}.`, "api_error");
    }
    try {
      await fs.promises.rename(tmpPath, target);
    } catch (renameErr) {
      const code = (renameErr as NodeJS.ErrnoException).code;
      if (process.platform === "win32" && (code === "EEXIST" || code === "EPERM")) {
        // Preserve the existing file safely on Windows by moving it to a backup
        // before replacing, restoring it if the replacement rename fails.
        const backupPath = path.join(canonicalOutDir, `.${filename}.${randomUUID()}.bak`);
        await fs.promises.rename(target, backupPath);
        try {
          await fs.promises.rename(tmpPath, target);
          await fs.promises.rm(backupPath, { force: true }).catch(() => undefined);
        } catch (replaceErr) {
          await fs.promises.rename(backupPath, target).catch(() => undefined);
          throw replaceErr;
        }
      } else {
        throw renameErr;
      }
    }
    return target;
  } catch (error) {
    await fs.promises.rm(tmpPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

/** Each bundle's Info.plist under `app`: the app, its extensions, watch app and App Clip, and their extensions. */
async function bundleInfoPlists(bundle: string, depth = 0): Promise<string[]> {
  const found = [path.join(bundle, "Info.plist")];
  if (depth >= 2) return found;
  for (const container of ["PlugIns", "Extensions", "Watch", "AppClips"]) {
    const dir = path.join(bundle, container);
    for (const child of await fs.promises.readdir(dir).catch(() => [] as string[])) {
      if (child.endsWith(".appex") || child.endsWith(".app")) found.push(...(await bundleInfoPlists(path.join(dir, child), depth + 1)));
    }
  }
  return found;
}

/** Largest unzipped app the build-number restamp will write to disk. */
const RESTAMP_MAX_EXPANDED_BYTES = 8 * 1024 ** 3;

/**
 * A copy of an unsigned `.ipa` with `CFBundleVersion` set to `buildNumber` in
 * every bundle (AppDrop re-signs on the phone, so nothing is broken). macOS's
 * own `unzip`, `plutil` and `zip`; null elsewhere or when it can't be made,
 * and the caller re-sends the same build number instead.
 */
async function restampIpaBuildNumber(ipaPath: string, buildNumber: string): Promise<{ ipaPath: string; dir: string } | null> {
  if (process.platform !== "darwin" || !/^\d{1,9}$/.test(buildNumber)) return null;
  const run = (cmd: string, args: string[], cwd?: string) => new Promise<void>((resolve, reject) => {
    execFile(cmd, args, { cwd, timeout: 180_000, windowsHide: true, env: { ...process.env, COPYFILE_DISABLE: "1" } }, (error) => (error ? reject(error) : resolve()));
  });
  let dir: string | null = null;
  try {
    dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), "daex-restamp-ipa-"));
    await fs.promises.chmod(dir, 0o700).catch(() => undefined);
    const stage = path.join(dir, "stage");
    await fs.promises.mkdir(stage);
    // The archive's own total (unzip checks each entry against it while it
    // extracts), capped so a small, highly compressed file can't fill the disk.
    const listing = await new Promise<string>((resolve, reject) => {
      execFile("/usr/bin/unzip", ["-Zt", ipaPath], { timeout: 60_000, windowsHide: true }, (error, stdout) => (error ? reject(error) : resolve(String(stdout))));
    });
    const expanded = Number(/([\d]+) bytes uncompressed/.exec(listing)?.[1] ?? NaN);
    if (!Number.isFinite(expanded) || expanded > RESTAMP_MAX_EXPANDED_BYTES) throw new Error("archive too large to restamp");
    await run("/usr/bin/unzip", ["-q", ipaPath, "-d", stage]);
    const payload = path.join(stage, "Payload");
    const apps = (await fs.promises.readdir(payload)).filter((name) => name.endsWith(".app"));
    if (apps.length !== 1) throw new Error("expected one app");
    for (const plist of await bundleInfoPlists(path.join(payload, apps[0]!))) {
      if (fs.existsSync(plist)) await run("/usr/bin/plutil", ["-replace", "CFBundleVersion", "-string", buildNumber, plist]);
    }
    const out = path.join(dir, "App.ipa");
    await run("/usr/bin/zip", ["-r", "-y", "-q", out, "Payload", "-x", "__MACOSX/*", "*/__MACOSX/*", "._*", "*/._*", ".DS_Store", "*/.DS_Store"], stage);
    return { ipaPath: out, dir };
  } catch (error) {
    // The caller re-sends the same build number, so the share still works.
    captureError(error, { level: "warning", handled: true, fingerprint: ["apple", "appdrop_restamp_failed"], tags: { area: "apple" } });
    if (dir) await fs.promises.rm(dir, { recursive: true, force: true }).catch(() => undefined);
    return null;
  }
}

async function readHttpFailure(response: Response, action: string): Promise<AppDropShareError> {
  let detail = "";
  try {
    const body = await response.text();
    try {
      const parsed = JSON.parse(body) as { error?: unknown; message?: unknown };
      detail = String(parsed.error ?? parsed.message ?? body).trim();
    } catch {
      detail = body.trim();
    }
  } catch {
    detail = "";
  }
  return new AppDropShareError(
    `${action} failed (HTTP ${response.status})${detail ? `: ${detail}` : ""}`,
    action.toLowerCase().includes("upload") ? "upload_failed" : "api_error",
  );
}

/**
 * Uploads an `.ipa` buffer to AppDrop: single PUT when `<= singlePutMaxBytes`
 * (90 MB), or sequential 50 MB chunks (`?part=1&parts=N&size=TOTAL`) up to the
 * 500 MB hard limit.
 */
async function uploadIpaBytes(args: {
  origin: string;
  dropId: string;
  uploadToken: string;
  archive: ArchiveBytes;
  /** Throws to stop before the next PUT (lane archived, account switched). */
  beforeEachRequest?: () => void;
  fetchImpl: typeof fetch;
  singlePutMaxBytes: number;
  chunkBytes: number;
}): Promise<{ name?: string; size?: number; hasIcon?: boolean }> {
  const { origin, dropId, uploadToken, archive, fetchImpl, singlePutMaxBytes, chunkBytes } = args;
  const baseUrl = `${origin}/api/drops/${encodeURIComponent(dropId)}/ipa`;
  const headers: Record<string, string> = {
    authorization: `Bearer ${uploadToken}`,
    "content-type": "application/octet-stream",
  };

  if (archive.length <= singlePutMaxBytes) {
    args.beforeEachRequest?.();
    const buffer = archive.slice(0, archive.length);
    const response = await fetchImpl(baseUrl, {
      method: "PUT",
      headers,
      body: new Uint8Array(buffer.buffer, buffer.byteOffset, buffer.byteLength) as unknown as BodyInit,
      signal: AbortSignal.timeout(APPDROP_UPLOAD_TIMEOUT_MS),
    });
    if (!response.ok) throw await readHttpFailure(response, "Uploading .ipa to AppDrop");
    return (await response.json().catch(() => ({}))) as { name?: string; size?: number; hasIcon?: boolean };
  }

  const parts = Math.ceil(archive.length / chunkBytes);
  for (let part = 1; part <= parts; part += 1) {
    args.beforeEachRequest?.();
    const slice = archive.slice((part - 1) * chunkBytes, Math.min(archive.length, part * chunkBytes));
    const response = await fetchImpl(`${baseUrl}?part=${part}&parts=${parts}&size=${archive.length}`, {
      method: "PUT",
      headers,
      body: new Uint8Array(slice.buffer, slice.byteOffset, slice.byteLength) as unknown as BodyInit,
      signal: AbortSignal.timeout(APPDROP_UPLOAD_TIMEOUT_MS),
    });
    if (!response.ok) {
      throw await readHttpFailure(response, `Uploading .ipa to AppDrop (chunk ${part} of ${parts})`);
    }
    if (part === parts) {
      return (await response.json().catch(() => ({}))) as { name?: string; size?: number; hasIcon?: boolean };
    }
  }
  return {};
}


type ReadIpaResult = {
  archive: ArchiveBytes;
  summary: IpaSummary;
  entitlementWarnings: EntitlementWarning[];
  strippedMacMetadataCount: number;
};

/**
 * Reads, sanitizes and summarizes an `.ipa` once: one read, one central
 * directory parse, and the sanitized archive as views over the read bytes
 * (no second 500 MB copy). Shared by a real share and `share --dry-run`.
 */
async function readIpaForShare(
  canonicalIpaPath: string,
  displayPath: string,
  projectRoot: string | null | undefined,
  limits: { hardMaxBytes: number; maxIconBytes: number },
): Promise<ReadIpaResult> {
  const { hardMaxBytes, maxIconBytes } = limits;
  const ipaPath = displayPath; // Named in errors; the canonical path is what is opened.
  const openFlags = fs.constants.O_RDONLY
    | (typeof fs.constants.O_NOFOLLOW === "number" ? fs.constants.O_NOFOLLOW : 0)
    | (typeof fs.constants.O_NONBLOCK === "number" ? fs.constants.O_NONBLOCK : 0);
  let rawBuffer: Buffer;
  const handle = await fs.promises.open(canonicalIpaPath, openFlags).catch((error: NodeJS.ErrnoException) => {
    if (error.code === "ENOENT") {
      throw new AppDropShareError(`Cannot find .ipa file at ${ipaPath}.`, "file_not_found");
    }
    if (error.code === "ELOOP") {
      throw new AppDropShareError("Refusing to follow symlink while reading .ipa archive.", "invalid_ipa");
    }
    if (error.code === "ENXIO" || error.code === "EAGAIN" || error.code === "EWOULDBLOCK") {
      throw new AppDropShareError(`${ipaPath} is not a regular file.`, "invalid_ipa");
    }
    throw error;
  });
  try {
    const fileStat = await handle.stat();
    if (!fileStat.isFile()) {
      throw new AppDropShareError(`${ipaPath} is not a file.`, "invalid_ipa");
    }
    if (fileStat.size > hardMaxBytes) {
      const mb = (fileStat.size / (1024 * 1024)).toFixed(1);
      const limitMb = Math.round(hardMaxBytes / (1024 * 1024));
      throw new AppDropShareError(
        `${path.basename(ipaPath)} is ${mb} MB, which exceeds AppDrop's ${limitMb} MB hard limit.`,
        "ipa_too_large",
      );
    }
    rawBuffer = await handle.readFile();
  } finally {
    await handle.close().catch(() => undefined);
  }
  const plan = planMacMetadataStrip(rawBuffer, hardMaxBytes);
  const archive = plan.parts ? archiveFromParts(plan.parts) : archiveFromParts([rawBuffer]);
  if (archive.length > hardMaxBytes) {
    throw new AppDropShareError("The sanitized .ipa exceeds AppDrop's 500 MB hard limit.", "ipa_too_large");
  }
  // The kept entries index the read bytes directly: the plist, icon and
  // entitlements are read from there, with no re-parse of the rebuilt archive.
  const summary = summarizeIpaBuffer(rawBuffer, maxIconBytes, plan.kept);
  const entitlementWarnings = await scanEntitlementWarnings({
    ipaBuffer: rawBuffer,
    ipaEntries: plan.kept,
    projectRoot,
  });
  return { archive, summary, entitlementWarnings, strippedMacMetadataCount: plan.removed.length };
}

/** Which link a share would update, decided the same way for a real share and `--dry-run`. */
type ExistingLink = {
  dropId: string | null;
  manageKey: string | null;
  shareUrl: string | null;
  /** `unknown`: no bundle id yet (no `.ipa`) and links are saved, so only the build can say. */
  linkAction: "create" | "update" | "unknown";
  /** What would stop a real share before anything is sent. */
  blocker: { message: string; code: "api_error" | "missing_manage_key" } | null;
};

function resolveExistingLink(input: {
  vaultRead: VaultReadResult;
  updateLink?: string | null;
  manageKey?: string | null;
  forceNewLink?: boolean;
  /** The app's bundle id; null before a build. */
  bundleId: string | null;
  origin: string;
}): ExistingLink {
  const result: ExistingLink = { dropId: null, manageKey: input.manageKey?.trim() || null, shareUrl: null, linkAction: "create", blocker: null };
  if (input.forceNewLink) return result;
  const explicit = Boolean(input.updateLink?.trim());
  // An explicit link is parsed BEFORE the vault matters, so a self-contained
  // manage URL (`…/d/<id>/manage#<key>`) still works during a vault outage.
  if (explicit) {
    const parsed = parseAppDropLink(input.updateLink!);
    result.dropId = parsed.id;
    result.manageKey = result.manageKey ?? parsed.key;
    result.shareUrl = `${input.origin}/d/${parsed.id}`;
  }
  if (input.vaultRead.status === "error" && !(explicit && result.manageKey)) {
    result.linkAction = explicit ? "update" : "create";
    result.blocker = {
      code: "api_error",
      message: `Could not read saved AppDrop links from the vault (${input.vaultRead.detail}). Retry once the vault is available, or pass --new-link to create a fresh share link.`,
    };
    return result;
  }
  const records = input.vaultRead.status === "ok" ? input.vaultRead.envelope.records : {};
  if (!explicit) {
    if (input.bundleId === null) {
      if (Object.keys(records).length > 0) {
        result.linkAction = "unknown";
        result.shareUrl = records[latestBundleKeyOf(records)]?.shareUrl ?? null;
      }
      return result;
    }
    const match = records[input.bundleId]
      ?? Object.values(records).find((rec) => !rec.bundleId || rec.bundleId === input.bundleId)
      ?? null;
    if (match) {
      result.dropId = match.dropId;
      result.manageKey = result.manageKey ?? match.manageKey;
      result.shareUrl = match.shareUrl;
    }
  } else if (!result.manageKey) {
    const match = Object.values(records).find((rec) => rec.dropId === result.dropId) ?? null;
    if (match) {
      result.manageKey = match.manageKey;
      result.shareUrl = match.shareUrl;
    }
  }
  if (explicit && (!result.dropId || !result.manageKey)) {
    result.blocker = {
      code: "missing_manage_key",
      message: "Updating an explicit AppDrop link requires its manage key (--key or #manageKey in the manage URL). Pass --new-link to create a fresh share link instead.",
    };
  }
  result.linkAction = result.dropId ? "update" : "create";
  return result;
}

/**
 * Creates a native AppDrop `ShareProvider` speaking `appdrop@0.12.0` directly.
 */
export function createAppDropShareProvider(options: AppDropProviderOptions = {}): Required<ShareProvider> {
  const origin = (options.origin ?? APPDROP_DEFAULT_ORIGIN).replace(/\/+$/, "");
  const fetchImpl = options.fetchImpl ?? fetch;
  const vault = options.vault ?? null;
  const deviceVault = options.deviceVault ?? null;
  const stores = { vault, deviceVault };
  const now = options.now ?? Date.now;
  const singlePutMaxBytes = options.singlePutMaxBytes ?? APPDROP_SINGLE_PUT_MAX_BYTES;
  const chunkBytes = options.chunkBytes ?? APPDROP_CHUNK_BYTES;
  const hardMaxBytes = options.hardMaxBytes ?? APPDROP_HARD_MAX_BYTES;
  const maxIconBytes = options.maxIconBytes ?? APPDROP_MAX_ICON_BYTES;

  return {
    id: "appdrop",
    name: "AppDrop",

    async share(input: ShareIpaInput): Promise<ShareIpaResult> {
      return withScopeLock(input.vaultScopeKey, async () => {
        const ipaPath = path.resolve(input.ipaPath);
        const canonicalIpaPath = await assertCanonicalWithinAllowedRoot(
          ipaPath,
          input.allowedRoot,
          "The .ipa file path",
        ).catch((error: NodeJS.ErrnoException) => {
          if (error instanceof AppDropShareError) throw error;
          if (error.code === "ENOENT") {
            throw new AppDropShareError(`Cannot find .ipa file at ${ipaPath}.`, "file_not_found");
          }
          throw error;
        });

        let read = await readIpaForShare(canonicalIpaPath, ipaPath, input.projectRoot, { hardMaxBytes, maxIconBytes });
        let { archive, summary } = read;
        const { entitlementWarnings } = read;

        const label = input.label?.trim() ? input.label.trim().slice(0, 60) : null;
        // Set when a restamp can't be made: the update re-sends the published build number.
        let reuseBuildNumber = false;
        const metadataFor = () => JSON.stringify({
          ...(label ? { label } : {}),
          name: summary.name,
          bundleId: summary.bundleId,
          version: summary.version,
          shortVersion: summary.shortVersion,
          icon: summary.icon ? summary.icon.toString("base64") : null,
          ...(input.force || reuseBuildNumber ? { force: true } : {}),
        });
        let metadataPayload = metadataFor();

        // Resolve existing drop + manageKey from explicit link or DAEX encrypted vault
        // (keyed per bundleId inside the lane scope so multi-app lanes never clobber keys).
        const explicitUpdateLink = !input.forceNewLink && Boolean(input.updateLink?.trim());
        const vaultRead = await readScopedEnvelope(stores, input.vaultScopeKey, input.legacyVaultScopeKeys ?? []);
        const link = resolveExistingLink({
          vaultRead,
          updateLink: input.updateLink,
          manageKey: input.manageKey,
          forceNewLink: input.forceNewLink,
          bundleId: summary.bundleId,
          origin,
        });
        if (link.blocker) throw new AppDropShareError(link.blocker.message, link.blocker.code);
        let existingDropId = link.dropId;
        const existingManageKey = link.manageKey;
        const existingShareUrl = link.dropId ? link.shareUrl : null;

        let dropId: string;
        let shareUrl: string;
        let manageKey: string | null = existingManageKey;
        let uploadToken: string;
        let revision = 1;
        let updatedExisting = false;

        // Last check before anything leaves this computer.
        input.beforeUpload?.();

        if (existingDropId && existingManageKey) {
          const startVersion = () => fetchImpl(`${origin}/api/drops/${encodeURIComponent(existingDropId!)}/versions`, {
            method: "POST",
            headers: {
              "content-type": "application/json",
              authorization: `Bearer ${existingManageKey}`,
            },
            body: metadataPayload,
            signal: AbortSignal.timeout(APPDROP_API_TIMEOUT_MS),
          });
          let started = await startVersion();
          // An update with the published build number is refused. The person
          // never chose a build number: stamp the next one into this upload's
          // copy (the project is untouched) and try once more. Where that copy
          // can't be made (Windows, Linux), send the same number again.
          if (started.status === 409 && !input.force) {
            const failure = await readHttpFailure(started, "Starting AppDrop version update");
            const published = /Build number (\d+) matches/i.exec(failure.message)?.[1];
            if (!published) throw failure;
            const restamped = await restampIpaBuildNumber(canonicalIpaPath, String(Number(published) + 1));
            if (restamped) {
              // The archive is read into memory, so the stamped copy goes at once.
              read = await readIpaForShare(restamped.ipaPath, ipaPath, input.projectRoot, { hardMaxBytes, maxIconBytes })
                .finally(() => fs.promises.rm(restamped.dir, { recursive: true, force: true }).catch(() => undefined));
              ({ archive, summary } = read);
            } else {
              reuseBuildNumber = true;
            }
            metadataPayload = metadataFor();
            input.beforeUpload?.();
            started = await startVersion();
          }
          if (started.ok) {
            const body = (await started.json()) as {
              uploadToken?: unknown;
              revision?: unknown;
              url?: unknown;
            };
            if (typeof body.uploadToken !== "string" || !body.uploadToken) {
              throw new AppDropShareError("AppDrop version update returned no uploadToken.", "api_error");
            }
            dropId = existingDropId;
            uploadToken = body.uploadToken;
            revision = typeof body.revision === "number" && Number.isFinite(body.revision) ? body.revision : 2;
            shareUrl = typeof body.url === "string" && body.url ? body.url : (existingShareUrl ?? `${origin}/d/${dropId}`);
            updatedExisting = true;
          } else if ((started.status === 404 || started.status === 410) && !explicitUpdateLink) {
            // Saved vault link expired or was removed — fall back cleanly to creating a new drop.
            existingDropId = null;
            dropId = "";
            uploadToken = "";
            shareUrl = "";
          } else if (started.status === 404 || started.status === 410) {
            throw new AppDropShareError(
              "The specified AppDrop link has expired or was removed. Pass --new-link to create a fresh share link.",
              "api_error",
            );
          } else {
            throw await readHttpFailure(started, "Starting AppDrop version update");
          }
        } else {
          dropId = "";
          uploadToken = "";
          shareUrl = "";
        }

        if (!updatedExisting) {
          // Checked again before each request that publishes: the first request may have waited.
          input.beforeUpload?.();
          const created = await fetchImpl(`${origin}/api/drops`, {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: metadataPayload,
            signal: AbortSignal.timeout(APPDROP_API_TIMEOUT_MS),
          });
          if (!created.ok) throw await readHttpFailure(created, "Creating AppDrop share");
          const body = (await created.json()) as {
            id?: unknown;
            uploadToken?: unknown;
            manageKey?: unknown;
            url?: unknown;
          };
          if (typeof body.id !== "string" || typeof body.uploadToken !== "string" || typeof body.url !== "string") {
            throw new AppDropShareError("AppDrop returned an incomplete create response.", "api_error");
          }
          dropId = body.id;
          uploadToken = body.uploadToken;
          manageKey = typeof body.manageKey === "string" ? body.manageKey : manageKey;
          shareUrl = body.url;
          revision = 1;
        }

        let uploaded: Awaited<ReturnType<typeof uploadIpaBytes>>;
        try {
          uploaded = await uploadIpaBytes({
            origin,
            dropId,
            uploadToken,
            archive,
            beforeEachRequest: input.beforeUpload,
            fetchImpl,
            singlePutMaxBytes,
            chunkBytes,
          });
        } catch (error) {
          // A link this call just made, stopped before its build was uploaded
          // (lane archived, account switched, upload failed): delete it rather
          // than leave a stranded drop whose key could not be saved.
          if (!updatedExisting && manageKey) {
            await fetchImpl(`${origin}/api/drops/${encodeURIComponent(dropId)}`, {
              method: "DELETE",
              headers: { authorization: `Bearer ${manageKey}` },
              signal: AbortSignal.timeout(APPDROP_API_TIMEOUT_MS),
            }).catch(() => undefined);
          }
          throw error;
        }

        // Persist manageKey safely in DAEX's encrypted vault so future shares update the same link.
        // The key is never put in the result: an agent's output is kept in its transcript.
        let storage: ManageKeyStorage = { savedIn: null, warning: null };
        if (input.vaultScopeKey && manageKey) {
          const scopeKey = input.vaultScopeKey;
          const record = {
            dropId,
            manageKey,
            shareUrl,
            bundleId: summary.bundleId,
            appName: uploaded.name ?? summary.name,
            revision,
            updatedAt: new Date(now()).toISOString(),
          };
          storage = await withScopeLock(vaultMutation, () =>
            persistManageKey(stores, scopeKey, input.legacyVaultScopeKeys ?? [], record));
        }

        return {
          provider: "appdrop",
          dropId,
          shareUrl,
          updatedExisting,
          revision,
          appName: uploaded.name ?? summary.name,
          bundleId: summary.bundleId,
          version: summary.version,
          shortVersion: summary.shortVersion,
          sizeBytes: uploaded.size ?? archive.length,
          hasIcon: uploaded.hasIcon ?? Boolean(summary.icon),
          strippedMacMetadataCount: read.strippedMacMetadataCount,
          transparentNotice: APPDROP_TRANSPARENT_NOTICE,
          iphoneSetupSteps: [...APPDROP_IPHONE_SETUP_STEPS],
          entitlementWarnings,
          ...(storage.warning ? { vaultSaveWarning: storage.warning } : {}),
          ...(input.vaultScopeKey && manageKey ? { manageKeySavedIn: storage.savedIn } : {}),
        };
      });
    },

    async dryRun(input: ShareDryRunInput): Promise<ShareDryRunResult> {
      let read: ReadIpaResult | null = null;
      if (input.ipaPath?.trim()) {
        const ipaPath = path.resolve(input.ipaPath);
        const canonical = await assertCanonicalWithinAllowedRoot(ipaPath, input.allowedRoot, "The .ipa file path")
          .catch((error: NodeJS.ErrnoException) => {
            if (error instanceof AppDropShareError) throw error;
            if (error.code === "ENOENT") throw new AppDropShareError(`Cannot find .ipa file at ${ipaPath}.`, "file_not_found");
            throw error;
          });
        read = await readIpaForShare(canonical, ipaPath, input.projectRoot, { hardMaxBytes, maxIconBytes });
      }
      const entitlementWarnings = read
        ? read.entitlementWarnings
        : await scanEntitlementWarnings({ projectRoot: input.projectRoot ?? null });
      const vaultRead = input.forceNewLink
        ? ({ status: "empty" } as const)
        : await readScopedEnvelope(stores, input.vaultScopeKey, input.legacyVaultScopeKeys ?? []);
      const link = resolveExistingLink({
        vaultRead,
        updateLink: input.updateLink,
        manageKey: input.manageKey,
        forceNewLink: input.forceNewLink,
        bundleId: read ? read.summary.bundleId : null,
        origin,
      });
      const savedLinksUnreadable = vaultRead.status === "error";
      const linkAction = link.linkAction;
      const blockers = link.blocker ? [link.blocker.message] : [];
      return {
        provider: "appdrop",
        dryRun: true,
        linkAction,
        blockers,
        existingShareUrl: link.shareUrl,
        savedLinksUnreadable,
        ipa: read
          ? {
            appName: read.summary.name,
            bundleId: read.summary.bundleId,
            version: read.summary.version,
            shortVersion: read.summary.shortVersion,
            sizeBytes: read.archive.length,
            hasIcon: Boolean(read.summary.icon),
            strippedMacMetadataCount: read.strippedMacMetadataCount,
          }
          : null,
        entitlementWarnings,
        transparentNotice: APPDROP_TRANSPARENT_NOTICE,
        iphoneSetupSteps: [...APPDROP_IPHONE_SETUP_STEPS],
      };
    },

    async revoke(input: RevokeShareInput): Promise<RevokeShareResult> {
      return withScopeLock(input.vaultScopeKey, async () => {
        const read = input.vaultScopeKey
          ? await readEveryScoped(stores, scopeKeysOf(input.vaultScopeKey, input.legacyVaultScopeKeys ?? []))
          : { status: "ok" as const, found: [] };
        if (read.status === "error") {
          throw new AppDropShareError(`Could not read saved AppDrop links (${read.detail}); nothing was revoked.`, "api_error");
        }
        const saved = read.found;
        // Only an explicit id can reach another scope. Never enumerate device keys.
        const parsed = input.linkOrId?.trim() ? parseAppDropLink(input.linkOrId) : null;
        let incomplete = false;
        if (parsed && stores.vault?.listKeys) {
          const listing = stores.vault.listKeys();
          incomplete = listing.incomplete;
          const localKeys = new Set(saved.filter((entry) => entry.store === stores.vault).map((entry) => entry.key));
          for (const key of listing.keys) {
            if (localKeys.has(key)) continue;
            const other = await readEveryScoped({ vault: stores.vault, deviceVault: null }, [key]);
            if (other.status === "error") incomplete = true;
            else {
              saved.push(...other.found.filter((entry) =>
                Object.values(entry.envelope.records).some((record) => record.dropId === parsed.id)));
            }
          }
        }
        const allRecords = saved.flatMap((entry) => Object.values(entry.envelope.records));
        const targets = new Map<string, { record: SavedAppDropVaultRecord | null; manageKey: string | null; shareUrl: string }>();
        if (typeof input.linkOrId === "string" && !input.linkOrId.trim()) {
          // A blank link is a mistake (an unset variable), never "the latest one".
          throw new AppDropShareError("The AppDrop link to revoke is empty; nothing was revoked.", "api_error");
        }
        if (parsed) {
          const match = allRecords.filter((rec) => rec.dropId === parsed.id)
            .reduce<SavedAppDropVaultRecord | undefined>((best, rec) => newerRecord(best, rec), undefined) ?? null;
          if (incomplete && !parsed.key && !match?.manageKey) {
            throw new AppDropShareError("Some account links are unavailable. Retry from the original device.", "api_error");
          }
          targets.set(parsed.id, { record: match, manageKey: parsed.key ?? match?.manageKey ?? null, shareUrl: match?.shareUrl ?? `${origin}/d/${parsed.id}` });
        } else {
          // The latest is the most recently shared app across every store and key.
          const newest = allRecords.reduce<SavedAppDropVaultRecord | undefined>((best, rec) => newerRecord(best, rec), undefined);
          const chosen = input.all ? allRecords : newest ? [newest] : [];
          for (const rec of chosen) targets.set(rec.dropId, { record: rec, manageKey: rec.manageKey, shareUrl: rec.shareUrl });
        }
        if (targets.size === 0) {
          return {
            provider: "appdrop",
            dryRun: input.dryRun === true,
            revoked: [],
            note: "DAEX has no saved AppDrop link for this project and lane. Pass the link to revoke one shared from elsewhere.",
          };
        }
        const revoked: RevokedShare[] = [];
        for (const [dropId, target] of targets) {
          const appName = target.record?.appName ?? null;
          if (input.dryRun) {
            revoked.push({ dropId, shareUrl: target.shareUrl, appName, remote: target.manageKey ? "would-delete" : "no-key", httpStatus: null, forgotten: false });
            continue;
          }
          let remote: RevokedShare["remote"] = "no-key";
          let httpStatus: number | null = null;
          let reason: string | undefined;
          input.beforeRevoke?.();
          if (target.manageKey) {
            try {
              const response = await fetchImpl(`${origin}/api/drops/${encodeURIComponent(dropId)}`, {
                method: "DELETE",
                headers: { authorization: `Bearer ${target.manageKey}` },
                signal: AbortSignal.timeout(APPDROP_API_TIMEOUT_MS),
              });
              httpStatus = response.status;
              remote = response.ok ? "deleted" : response.status === 404 || response.status === 410 ? "already-gone" : "kept";
            } catch (error) {
              remote = "kept";
              reason = error instanceof Error ? error.message : String(error);
            }
          }
          revoked.push({ dropId, shareUrl: target.shareUrl, appName, remote, httpStatus, ...(reason ? { reason } : {}), forgotten: false });
        }
        // Keys are dropped only for links AppDrop no longer serves (or with --forget),
        // re-reading each place right before writing so a record saved meanwhile is kept,
        // and reported forgotten only once every write was accepted.
        // A dry run removes nothing, so it never reports a refused removal either.
        const forgetIds = new Set(input.dryRun ? [] : revoked
          .filter((item) => item.remote === "deleted" || item.remote === "already-gone" || input.forget === true)
          .map((item) => item.dropId));
        const failedIds = new Set<string>();
        if (forgetIds.size > 0) {
          for (const entry of saved) {
            const dropping = Object.values(entry.envelope.records).filter((rec) => forgetIds.has(rec.dropId)).map((rec) => rec.dropId);
            if (dropping.length === 0) continue;
            const written = await withScopeLock(vaultMutation, () =>
              rewriteWithout(entry.store, entry.key, (rec) => forgetIds.has(rec.dropId)));
            if (written === false) for (const id of dropping) failedIds.add(id);
          }
        }
        for (const item of revoked) {
          item.forgotten = forgetIds.has(item.dropId) && !failedIds.has(item.dropId) && allRecords.some((rec) => rec.dropId === item.dropId);
        }
        const kept = revoked.filter((item) => item.remote === "kept" || item.remote === "no-key");
        const unsaved = failedIds.size > 0
          ? " DAEX could not remove some saved keys (the store refused the write); run revoke again to finish."
          : "";
        const live = kept.length === 1 ? "this link; it still works for anyone who has it" : `${kept.length} links; they still work for anyone who has them`;
        let note: string;
        if (input.dryRun) note = "Dry run: nothing was sent to AppDrop and no saved key was removed.";
        else if (kept.length === 0) note = "AppDrop no longer serves these links.";
        else if (kept.every((item) => item.remote === "no-key")) note = "Use the original device or delete the link on appdrop.app/account.";
        else if (input.forget) note = `AppDrop did not delete ${live}. DAEX dropped its saved keys anyway; delete the link on appdrop.app/account.`;
        else note = `AppDrop did not delete ${live}. DAEX kept the saved keys so you can retry; pass --forget to drop them, or delete the link on appdrop.app/account.`;
        if (incomplete) note += " Some account keys were unavailable and could not be checked.";
        note += unsaved;
        return { provider: "appdrop", dryRun: input.dryRun === true, revoked, note };
      });
    },

    async fetchCrashLogs(input: FetchCrashLogsInput): Promise<ShareCrashLogsResult> {
      let dropId: string | null = null;
      let manageKey: string | null = input.manageKey?.trim() || null;
      let shareUrl: string | null = null;

      if (input.linkOrId?.trim()) {
        const parsed = parseAppDropLink(input.linkOrId);
        dropId = parsed.id;
        manageKey = manageKey ?? parsed.key;
      }
      const vaultRead = await readScopedEnvelope(stores, input.vaultScopeKey, input.legacyVaultScopeKeys ?? []);
      if (vaultRead.status === "error" && (!dropId || !manageKey)) {
        throw new AppDropShareError(
          `Could not read saved AppDrop management keys from the vault (${vaultRead.detail}).`,
          "api_error",
        );
      }
      const vaultEnvelope = vaultRead.status === "ok" ? vaultRead.envelope : null;
      if (!dropId && vaultEnvelope) {
        const latest = vaultEnvelope.records[vaultEnvelope.latestBundleId] ?? Object.values(vaultEnvelope.records)[0] ?? null;
        if (latest) {
          dropId = latest.dropId;
          manageKey = manageKey ?? latest.manageKey;
          shareUrl = latest.shareUrl;
        }
      } else if (dropId && !manageKey && vaultEnvelope) {
        const matched = Object.values(vaultEnvelope.records).find((rec) => rec.dropId === dropId) ?? null;
        if (matched) {
          manageKey = matched.manageKey;
          shareUrl = matched.shareUrl;
        }
      }

      if (!dropId || !manageKey) {
        throw new AppDropShareError(
          "No AppDrop manage key found for this project/lane. Share the app first with `daex apple share`, or pass the AppDrop manage link.",
          "missing_manage_key",
        );
      }

      const listRes = await fetchImpl(`${origin}/api/drops/${encodeURIComponent(dropId)}/crashes`, {
        headers: { authorization: `Bearer ${manageKey}` },
        signal: AbortSignal.timeout(APPDROP_API_TIMEOUT_MS),
      });
      if (!listRes.ok) throw await readHttpFailure(listRes, "Fetching AppDrop crash reports");
      const body = (await listRes.json()) as { crashes?: Array<Record<string, unknown>> };
      const rawCrashes = Array.isArray(body.crashes) ? body.crashes : [];

      const crashes: ShareCrashReport[] = [];
      const resolvedOutDir = input.outDir ? path.resolve(input.outDir) : null;
      if (resolvedOutDir) {
        await assertNearestAncestorWithinAllowedRoot(resolvedOutDir, input.allowedRoot, "Crash output directory");
        await fs.promises.mkdir(resolvedOutDir, { recursive: true });
        await assertCanonicalWithinAllowedRoot(resolvedOutDir, input.allowedRoot, "Crash output directory");
      }
      let downloadedBytesTotal = 0;

      for (const item of rawCrashes) {
        const id = typeof item.id === "string" ? item.id : null;
        const name = typeof item.name === "string" ? item.name : null;
        if (!id || !name) continue;
        const tester = typeof item.tester === "string" ? item.tester : null;
        let savedPath: string | null = null;
        if (resolvedOutDir) {
          const dlRes = await fetchImpl(`${origin}/api/drops/${encodeURIComponent(dropId)}/crashes/${encodeURIComponent(id)}`, {
            headers: { authorization: `Bearer ${manageKey}` },
            signal: AbortSignal.timeout(APPDROP_CRASH_DOWNLOAD_TIMEOUT_MS),
          });
          if (dlRes.ok) {
            const bytes = await readResponseBytesCapped(
              dlRes,
              MAX_CRASH_REPORT_BYTES,
              MAX_TOTAL_CRASH_BYTES - downloadedBytesTotal,
            );
            downloadedBytesTotal += bytes.byteLength;
            const idToken = /^[A-Za-z0-9_-]{1,64}$/.test(id)
              ? id
              : createHash("sha256").update(id).digest("hex").slice(0, 24);
            savedPath = await writeCrashReportAtomically(
              resolvedOutDir,
              `crash-${idToken}.ips`,
              bytes,
              input.allowedRoot,
            );
          }
        }
        crashes.push({
          id,
          name,
          date: typeof item.date === "string" ? item.date : null,
          tester,
          appVersion: typeof item.appVersion === "string" ? item.appVersion : null,
          buildVersion: typeof item.buildVersion === "string" ? item.buildVersion : null,
          deviceModel: typeof item.deviceModel === "string" ? item.deviceModel : null,
          osVersion: typeof item.osVersion === "string" ? item.osVersion : null,
          ...(savedPath ? { savedPath } : {}),
        });
      }

      return {
        provider: "appdrop",
        dropId,
        shareUrl: shareUrl ?? `${origin}/d/${dropId}`,
        crashes,
        syncHint: "Testers who opt in sync crash logs every 15 minutes on Wi-Fi with AppDrop VPN, or immediately by tapping Sync crash reports at appdrop.app/account.",
      };
    },
  };
}
