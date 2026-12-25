import { createHash, randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";

/**
 * Pure TypeScript/Node.js strict binary Git index (v2 / v3 / v4) stat patcher.
 *
 * When a clean worktree is CoW-cloned (APFS/Btrfs), every cloned file gets a
 * fresh inode and ctime while retaining its content and mtime. Git's copied
 * `.git/index` still holds the source worktree's inode/ctime, forcing every
 * `GIT_OPTIONAL_LOCKS=0 git status` to re-hash all tracked files (~5-6 s on
 * this monorepo). Patching the 40-byte stat block per entry, stripping stale
 * `UNTR`/`FSMN`/`EOIE`/`IEOT` extensions, preserving `TREE`, and recomputing
 * the trailing SHA-1 drops `git status` to ~75 ms.
 *
 * Strict mode (`strictBaseRoot`) guarantees the patcher can NEVER hide
 * uncommitted edits in the base checkout — including same-size edits with
 * preserved mtime (caught by ctime mismatch or, for same-second racy entries,
 * by verifying the entry's Git blob SHA-1 directly against the index OID).
 */

export type GitIndexRejectReason =
  | "index-missing"
  | "invalid-header"
  | "unsupported-version"
  | "corrupt-checksum"
  | "truncated"
  | "unmerged-entry"
  | "submodule-gitlink"
  | "sparse-or-intent-entry"
  | "split-index"
  | "sparse-index"
  | "unsupported-extension"
  | "unsafe-entry-path"
  | "base-index-missing"
  | "base-entry-missing"
  | "base-entry-drifted"
  | "base-entry-content-mismatch"
  | "target-entry-missing"
  | "target-entry-mismatch";

export type GitIndexInspectResult =
  | {
      ok: true;
      version: 2 | 3 | 4;
      entryCount: number;
      extensions: string[];
    }
  | {
      ok: false;
      reason: GitIndexRejectReason;
      detail: string;
      entryPath?: string;
    };

export type PatchGitIndexStatsOptions = {
  sourceIndexPath: string;
  targetIndexPath: string;
  targetWorktreeRoot: string;
  /**
   * When provided, every entry is strictly validated against `strictBaseRoot`
   * before patching. Any drifted, dirty, or mismatched base file aborts the
   * patch and leaves `targetIndexPath` untouched.
   */
  strictBaseRoot?: string;
};

export type PatchGitIndexStatsResult =
  | {
      ok: true;
      version: 2 | 3 | 4;
      entryCount: number;
      strippedExtensions: string[];
      preservedExtensions: string[];
      racyEntriesVerified: number;
      durationMs: number;
    }
  | {
      ok: false;
      reason: GitIndexRejectReason;
      detail: string;
      entryPath?: string;
      durationMs: number;
    };

const INDEX_MAGIC = 0x44495243; // "DIRC"
const HEADER_SIZE = 12;
const TRAILER_SIZE = 20; // SHA-1
const STAT_BLOCK_SIZE = 40;
const OID_SIZE = 20;
const FIXED_ENTRY_SIZE = STAT_BLOCK_SIZE + OID_SIZE + 2; // 62 bytes

const FLAG_ASSUME_VALID = 0x8000;
const FLAG_EXTENDED = 0x4000;
const FLAG_STAGE_MASK = 0x3000;

const EXT_FLAG_INTENT_TO_ADD = 0x2000;
const EXT_FLAG_SKIP_WORKTREE = 0x4000;

const MODE_TYPE_MASK = 0o170000;
const MODE_REGULAR = 0o100000;
const MODE_SYMLINK = 0o120000;
const MODE_GITLINK = 0o160000;

const STRIPPED_EXTENSIONS = new Set(["UNTR", "FSMN", "EOIE", "IEOT", "REUC"]);
const PRESERVED_EXTENSIONS = new Set(["TREE"]);

const NS_PER_SEC = 1_000_000_000n;
const U32_MASK = 0xffffffffn;

type ParsedEntryRef = {
  offset: number;
  entryPath: string;
  ctimeSec: number;
  ctimeNsec: number;
  mtimeSec: number;
  mtimeNsec: number;
  dev: number;
  ino: number;
  mode: number;
  size: number;
  oidOffset: number;
  assumeValid: boolean;
};

type ParsedExtensionRef = {
  sig: string;
  offset: number;
  totalLength: number;
};

type ParsedIndex =
  | {
      ok: true;
      version: 2 | 3 | 4;
      entryCount: number;
      entriesEndOffset: number;
      entries: ParsedEntryRef[];
      extensions: ParsedExtensionRef[];
    }
  | {
      ok: false;
      reason: GitIndexRejectReason;
      detail: string;
      entryPath?: string;
    };

function toU32(value: bigint): number {
  return Number(value & U32_MASK);
}

function splitNs(ns: bigint): { sec: number; nsec: number } {
  const sec = ns / NS_PER_SEC;
  let rem = ns % NS_PER_SEC;
  if (rem < 0n) {
    return { sec: toU32(sec - 1n), nsec: toU32(rem + NS_PER_SEC) };
  }
  return { sec: toU32(sec), nsec: toU32(rem) };
}

/** Git's varint decoding (`varint.c`): 7 bits per byte, +1 bias on continuation. */
export function decodeGitVarint(buf: Buffer, offset: number, limit: number): { value: number; nextOffset: number } | null {
  if (offset >= limit) return null;
  let pos = offset;
  let c = buf[pos++]!;
  let value = c & 0x7f;
  while ((c & 0x80) !== 0) {
    if (pos >= limit) return null;
    value += 1;
    if (value > 0x01ffffff) return null;
    c = buf[pos++]!;
    value = (value << 7) | (c & 0x7f);
  }
  return { value, nextOffset: pos };
}

function isSafeRelativeIndexPath(entryPath: string): boolean {
  if (!entryPath || entryPath.startsWith("/") || entryPath.startsWith("\\") || entryPath.includes("\0")) {
    return false;
  }
  const segments = entryPath.split("/");
  for (const seg of segments) {
    if (!seg || seg === "." || seg === ".." || seg.includes("\\")) {
      return false;
    }
  }
  return true;
}

function parseGitIndexBuffer(buf: Buffer): ParsedIndex {
  if (buf.length < HEADER_SIZE + TRAILER_SIZE) {
    return { ok: false, reason: "truncated", detail: `Index file too small (${buf.length} bytes).` };
  }
  if (buf.readUInt32BE(0) !== INDEX_MAGIC) {
    return { ok: false, reason: "invalid-header", detail: "Missing DIRC header." };
  }
  const version = buf.readUInt32BE(4);
  if (version !== 2 && version !== 3 && version !== 4) {
    return { ok: false, reason: "unsupported-version", detail: `Unsupported index version ${version}.` };
  }

  const contentEnd = buf.length - TRAILER_SIZE;
  const expectedDigest = buf.subarray(contentEnd);
  const actualDigest = createHash("sha1").update(buf.subarray(0, contentEnd)).digest();
  if (!actualDigest.equals(expectedDigest)) {
    return { ok: false, reason: "corrupt-checksum", detail: "Index trailing SHA-1 checksum mismatch." };
  }

  const entryCount = buf.readUInt32BE(8);
  const entries: ParsedEntryRef[] = [];
  let pos = HEADER_SIZE;
  let prevPathBuf: Buffer = Buffer.alloc(0);
  let sawEmptyPath = false;

  for (let i = 0; i < entryCount; i += 1) {
    const entryStart = pos;
    if (entryStart + FIXED_ENTRY_SIZE > contentEnd) {
      return { ok: false, reason: "truncated", detail: `Truncated index entry at #${i}.` };
    }

    const ctimeSec = buf.readUInt32BE(entryStart);
    const ctimeNsec = buf.readUInt32BE(entryStart + 4);
    const mtimeSec = buf.readUInt32BE(entryStart + 8);
    const mtimeNsec = buf.readUInt32BE(entryStart + 12);
    const dev = buf.readUInt32BE(entryStart + 16);
    const ino = buf.readUInt32BE(entryStart + 20);
    const mode = buf.readUInt32BE(entryStart + 24);
    const size = buf.readUInt32BE(entryStart + 36);
    const oidOffset = entryStart + STAT_BLOCK_SIZE;
    const flags = buf.readUInt16BE(entryStart + STAT_BLOCK_SIZE + OID_SIZE);

    const stage = (flags & FLAG_STAGE_MASK) >>> 12;
    const assumeValid = (flags & FLAG_ASSUME_VALID) !== 0;
    const hasExtended = (flags & FLAG_EXTENDED) !== 0;
    let cursor = entryStart + FIXED_ENTRY_SIZE;

    if (hasExtended) {
      if (version < 3 || cursor + 2 > contentEnd) {
        return { ok: false, reason: "truncated", detail: `Invalid extended flags at entry #${i}.` };
      }
      const extFlags = buf.readUInt16BE(cursor);
      cursor += 2;
      if ((extFlags & (EXT_FLAG_SKIP_WORKTREE | EXT_FLAG_INTENT_TO_ADD)) !== 0) {
        return {
          ok: false,
          reason: "sparse-or-intent-entry",
          detail: `Entry #${i} has SKIP_WORKTREE or INTENT_TO_ADD set.`,
        };
      }
    }

    let pathBuf: Buffer;
    if (version === 4) {
      const strip = decodeGitVarint(buf, cursor, contentEnd);
      if (!strip || strip.value > prevPathBuf.length) {
        return { ok: false, reason: "truncated", detail: `Invalid v4 prefix strip length at entry #${i}.` };
      }
      cursor = strip.nextOffset;
      const nulPos = buf.indexOf(0, cursor);
      if (nulPos === -1 || nulPos >= contentEnd) {
        return { ok: false, reason: "truncated", detail: `Unterminated v4 entry pathname at #${i}.` };
      }
      const suffix = buf.subarray(cursor, nulPos);
      pathBuf = Buffer.concat([prevPathBuf.subarray(0, prevPathBuf.length - strip.value), suffix]);
      prevPathBuf = pathBuf;
      pos = nulPos + 1;
    } else {
      const nulPos = buf.indexOf(0, cursor);
      if (nulPos === -1 || nulPos >= contentEnd) {
        return { ok: false, reason: "truncated", detail: `Unterminated entry pathname at #${i}.` };
      }
      pathBuf = buf.subarray(cursor, nulPos);
      const lenWithoutNul = nulPos - entryStart;
      // v2/v3 pad to 8-byte boundary with 1..8 NUL bytes.
      const paddedLen = Math.floor(lenWithoutNul / 8) * 8 + 8;
      pos = entryStart + paddedLen;
      if (pos > contentEnd) {
        return { ok: false, reason: "truncated", detail: `Entry #${i} padding exceeds index content.` };
      }
    }

    const entryPath = pathBuf.toString("utf8");
    if (entryPath === "") {
      // Git split-index delta files use empty pathnames to reference shared
      // index entries; defer rejection until extensions are scanned so `link`
      // is reported accurately as `split-index`.
      sawEmptyPath = true;
    } else if (!isSafeRelativeIndexPath(entryPath)) {
      return { ok: false, reason: "unsafe-entry-path", detail: `Unsafe index entry path: ${entryPath}`, entryPath };
    }
    if (stage !== 0) {
      return { ok: false, reason: "unmerged-entry", detail: `Unmerged entry (stage ${stage}): ${entryPath}`, entryPath };
    }
    const modeType = mode & MODE_TYPE_MASK;
    if (modeType === MODE_GITLINK) {
      return { ok: false, reason: "submodule-gitlink", detail: `Submodule gitlink entry: ${entryPath}`, entryPath };
    }
    if (modeType !== MODE_REGULAR && modeType !== MODE_SYMLINK) {
      return {
        ok: false,
        reason: "unsupported-extension",
        detail: `Unsupported entry mode 0o${mode.toString(8)} at ${entryPath}`,
        entryPath,
      };
    }

    entries.push({
      offset: entryStart,
      entryPath,
      ctimeSec,
      ctimeNsec,
      mtimeSec,
      mtimeNsec,
      dev,
      ino,
      mode,
      size,
      oidOffset,
      assumeValid,
    });
  }

  const entriesEndOffset = pos;
  const extensions: ParsedExtensionRef[] = [];

  while (pos < contentEnd) {
    if (pos + 8 > contentEnd) {
      return { ok: false, reason: "truncated", detail: "Truncated extension header." };
    }
    const sig = buf.subarray(pos, pos + 4).toString("ascii");
    const extLen = buf.readUInt32BE(pos + 4);
    const totalLength = 8 + extLen;
    if (pos + totalLength > contentEnd) {
      return { ok: false, reason: "truncated", detail: `Truncated extension ${sig}.` };
    }
    if (sig === "link") {
      return { ok: false, reason: "split-index", detail: "Split-index extension (`link`) is present." };
    }
    if (sig === "sdir") {
      return { ok: false, reason: "sparse-index", detail: "Sparse-index extension (`sdir`) is present." };
    }
    const firstCharCode = sig.charCodeAt(0);
    const isOptional = firstCharCode >= 0x41 && firstCharCode <= 0x5a; // A-Z
    if (!isOptional) {
      return {
        ok: false,
        reason: "unsupported-extension",
        detail: `Unsupported mandatory index extension: ${sig}`,
      };
    }
    extensions.push({ sig, offset: pos, totalLength });
    pos += totalLength;
  }

  if (sawEmptyPath) {
    return { ok: false, reason: "unsafe-entry-path", detail: "Index contains an empty entry path." };
  }

  return {
    ok: true,
    version,
    entryCount,
    entriesEndOffset,
    entries,
    extensions,
  };
}

function computeGitBlobSha1(filePath: string, isSymlink: boolean): Buffer {
  const payload = isSymlink
    ? Buffer.from(fs.readlinkSync(filePath), "utf8")
    : fs.readFileSync(filePath);
  const header = Buffer.from(`blob ${payload.length}\0`, "ascii");
  return createHash("sha1").update(header).update(payload).digest();
}

function expectedEntryTypeMatches(mode: number, stat: fs.BigIntStats, isWindows: boolean): boolean {
  const modeType = mode & MODE_TYPE_MASK;
  if (modeType === MODE_SYMLINK) {
    return stat.isSymbolicLink();
  }
  if (modeType === MODE_REGULAR) {
    if (!stat.isFile()) return false;
    if (!isWindows) {
      const wantExec = (mode & 0o111) !== 0;
      const haveExec = (Number(stat.mode) & 0o111) !== 0;
      if (wantExec !== haveExec) return false;
    }
    return true;
  }
  return false;
}

function entrySizeForStat(filePath: string, stat: fs.BigIntStats, isSymlink: boolean, isWindows: boolean): number {
  if (isSymlink && isWindows) {
    return Buffer.byteLength(fs.readlinkSync(filePath), "utf8") >>> 0;
  }
  return toU32(stat.size);
}

function baseStatMatchesIndexEntry(
  entry: ParsedEntryRef,
  stat: fs.BigIntStats,
  filePath: string,
  isWindows: boolean,
): boolean {
  if (!expectedEntryTypeMatches(entry.mode, stat, isWindows)) return false;

  const isSymlink = (entry.mode & MODE_TYPE_MASK) === MODE_SYMLINK;
  const actualSize = entrySizeForStat(filePath, stat, isSymlink, isWindows);
  if (actualSize !== entry.size) return false;

  const ctime = splitNs(stat.ctimeNs);
  const mtime = splitNs(stat.mtimeNs);

  if (mtime.sec !== entry.mtimeSec) return false;
  if (entry.mtimeNsec !== 0 && mtime.nsec !== entry.mtimeNsec) return false;

  // On POSIX, ctime catches same-size + preserved-mtime edits and chmods.
  // On Windows, Git stores ctime from NTFS CreationTime or ChangeTime depending
  // on git config; compare when populated in index.
  if (entry.ctimeSec !== 0 && ctime.sec !== entry.ctimeSec) return false;
  if (entry.ctimeNsec !== 0 && ctime.nsec !== entry.ctimeNsec) return false;

  if (!isWindows) {
    if (entry.ino !== 0 && toU32(stat.ino) !== entry.ino) return false;
    if (entry.dev !== 0 && toU32(stat.dev) !== entry.dev) return false;
  }
  return true;
}

/**
 * Lightweight read-only inspection of a `.git/index` file.
 * Verifies header, checksum, version (2|3|4), and rejects submodules,
 * split/sparse indexes, unmerged entries, or unsupported mandatory extensions.
 */
export function inspectGitIndex(indexPath: string): GitIndexInspectResult {
  let buf: Buffer;
  try {
    buf = fs.readFileSync(indexPath);
  } catch (error) {
    return {
      ok: false,
      reason: "index-missing",
      detail: `Could not read index at ${indexPath}: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
  const parsed = parseGitIndexBuffer(buf);
  if (!parsed.ok) return parsed;
  return {
    ok: true,
    version: parsed.version,
    entryCount: parsed.entryCount,
    extensions: parsed.extensions.map((ext) => ext.sig),
  };
}

/**
 * Patch `.git/index` stat fields (v2 / v3 / v4) to match `targetWorktreeRoot`.
 *
 * - Strips `UNTR`, `FSMN`, `EOIE`, `IEOT`, `REUC`; preserves one valid `TREE`.
 * - Recomputes and writes the trailing 20-byte SHA-1 checksum atomically.
 * - When `strictBaseRoot` is set, verifies every entry in `strictBaseRoot`
 *   against the source index (plus blob SHA-1 verification for any racy or
 *   assume-valid entry) and aborts without writing if ANY drift is detected.
 */
export function patchGitIndexStats(options: PatchGitIndexStatsOptions): PatchGitIndexStatsResult {
  const startedAt = performance.now();
  const isWindows = process.platform === "win32";
  const fail = (
    reason: GitIndexRejectReason,
    detail: string,
    entryPath?: string,
  ): PatchGitIndexStatsResult => ({
    ok: false,
    reason,
    detail,
    ...(entryPath ? { entryPath } : {}),
    durationMs: Math.round((performance.now() - startedAt) * 100) / 100,
  });

  let sourceBuf: Buffer;
  let sourceIndexStat: fs.BigIntStats;
  try {
    sourceIndexStat = fs.lstatSync(options.sourceIndexPath, { bigint: true });
    sourceBuf = fs.readFileSync(options.sourceIndexPath);
  } catch (error) {
    return fail(
      "base-index-missing",
      `Could not read source index ${options.sourceIndexPath}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  const parsed = parseGitIndexBuffer(sourceBuf);
  if (!parsed.ok) {
    return fail(parsed.reason, parsed.detail, parsed.entryPath);
  }

  const baseIndexMtimeSec = splitNs(sourceIndexStat.mtimeNs).sec;
  // Copy header + entries into a mutable buffer; we patch stat blocks in-place
  // so entry byte offsets (and v4 prefix compression) remain untouched.
  const patchedHeadAndEntries = Buffer.from(sourceBuf.subarray(0, parsed.entriesEndOffset));

  let racyEntriesVerified = 0;

  for (const entry of parsed.entries) {
    const isSymlink = (entry.mode & MODE_TYPE_MASK) === MODE_SYMLINK;

    if (options.strictBaseRoot) {
      const baseFilePath = path.join(options.strictBaseRoot, entry.entryPath);
      let baseStat: fs.BigIntStats;
      try {
        baseStat = fs.lstatSync(baseFilePath, { bigint: true });
      } catch {
        return fail("base-entry-missing", `Base entry missing: ${entry.entryPath}`, entry.entryPath);
      }

      if (!baseStatMatchesIndexEntry(entry, baseStat, baseFilePath, isWindows)) {
        return fail("base-entry-drifted", `Base entry drifted from index: ${entry.entryPath}`, entry.entryPath);
      }

      // Racily-clean, zero-ctime, or assume-valid entries cannot rely on stat
      // equality alone: verify exact Git blob SHA-1 against the 20-byte OID.
      const isRacy = entry.mtimeSec >= baseIndexMtimeSec || entry.ctimeSec === 0;
      if (isRacy || entry.assumeValid) {
        const expectedOid = sourceBuf.subarray(entry.oidOffset, entry.oidOffset + OID_SIZE);
        let actualOid: Buffer;
        try {
          actualOid = computeGitBlobSha1(baseFilePath, isSymlink);
        } catch {
          return fail(
            "base-entry-content-mismatch",
            `Could not hash racy base entry: ${entry.entryPath}`,
            entry.entryPath,
          );
        }
        if (!actualOid.equals(expectedOid)) {
          return fail(
            "base-entry-content-mismatch",
            `Base entry content mismatch (racy/assume-valid): ${entry.entryPath}`,
            entry.entryPath,
          );
        }
        racyEntriesVerified += 1;
      }
    }

    const targetFilePath = path.join(options.targetWorktreeRoot, entry.entryPath);
    let targetStat: fs.BigIntStats;
    try {
      targetStat = fs.lstatSync(targetFilePath, { bigint: true });
    } catch {
      return fail("target-entry-missing", `Target entry missing: ${entry.entryPath}`, entry.entryPath);
    }

    if (!expectedEntryTypeMatches(entry.mode, targetStat, isWindows)) {
      return fail("target-entry-mismatch", `Target entry type/mode mismatch: ${entry.entryPath}`, entry.entryPath);
    }

    const targetSize = entrySizeForStat(targetFilePath, targetStat, isSymlink, isWindows);
    if (targetSize !== entry.size) {
      return fail(
        "target-entry-mismatch",
        `Target entry size mismatch (${targetSize} vs ${entry.size}): ${entry.entryPath}`,
        entry.entryPath,
      );
    }

    const ctime = splitNs(targetStat.ctimeNs);
    const mtime = splitNs(targetStat.mtimeNs);
    const canonicalMode = isSymlink
      ? MODE_SYMLINK
      : isWindows
        ? entry.mode
        : (Number(targetStat.mode) & 0o111) !== 0
          ? MODE_REGULAR | 0o755
          : MODE_REGULAR | 0o644;

    const off = entry.offset;
    patchedHeadAndEntries.writeUInt32BE(ctime.sec, off);
    patchedHeadAndEntries.writeUInt32BE(ctime.nsec, off + 4);
    patchedHeadAndEntries.writeUInt32BE(mtime.sec, off + 8);
    patchedHeadAndEntries.writeUInt32BE(mtime.nsec, off + 12);
    patchedHeadAndEntries.writeUInt32BE(isWindows ? 0 : toU32(targetStat.dev), off + 16);
    patchedHeadAndEntries.writeUInt32BE(isWindows ? 0 : toU32(targetStat.ino), off + 20);
    patchedHeadAndEntries.writeUInt32BE(canonicalMode, off + 24);
    patchedHeadAndEntries.writeUInt32BE(isWindows ? 0 : toU32(targetStat.uid), off + 28);
    patchedHeadAndEntries.writeUInt32BE(isWindows ? 0 : toU32(targetStat.gid), off + 32);
    patchedHeadAndEntries.writeUInt32BE(targetSize, off + 36);
    if (entry.assumeValid) {
      // Clear ASSUME_VALID so lanes built from a patched spare never ignore
      // subsequent edits to files that were marked assume-unchanged in the base.
      const flagsOffset = off + STAT_BLOCK_SIZE + OID_SIZE;
      const origFlags = patchedHeadAndEntries.readUInt16BE(flagsOffset);
      patchedHeadAndEntries.writeUInt16BE(origFlags & ~FLAG_ASSUME_VALID, flagsOffset);
    }
  }

  // Filter extensions: strip UNTR/FSMN/EOIE/IEOT/REUC, preserve one TREE.
  const strippedExtensions: string[] = [];
  const preservedExtensions: string[] = [];
  const keptExtChunks: Buffer[] = [];
  const seenPreserved = new Set<string>();

  for (const ext of parsed.extensions) {
    if (STRIPPED_EXTENSIONS.has(ext.sig)) {
      strippedExtensions.push(ext.sig);
      continue;
    }
    if (PRESERVED_EXTENSIONS.has(ext.sig)) {
      if (seenPreserved.has(ext.sig)) {
        strippedExtensions.push(ext.sig);
        continue;
      }
      seenPreserved.add(ext.sig);
      preservedExtensions.push(ext.sig);
      keptExtChunks.push(sourceBuf.subarray(ext.offset, ext.offset + ext.totalLength));
      continue;
    }
    // Any other optional uppercase extension is dropped cleanly so its internal
    // offsets/hashes cannot go stale.
    strippedExtensions.push(ext.sig);
  }

  const hash = createHash("sha1");
  hash.update(patchedHeadAndEntries);
  for (const chunk of keptExtChunks) hash.update(chunk);
  const trailer = hash.digest();

  const outBuf = Buffer.concat([patchedHeadAndEntries, ...keptExtChunks, trailer]);

  const targetDir = path.dirname(options.targetIndexPath);
  const tmpPath = path.join(targetDir, `.ade-index-patch-${process.pid}-${randomBytes(6).toString("hex")}`);
  try {
    fs.writeFileSync(tmpPath, outBuf);
    fs.renameSync(tmpPath, options.targetIndexPath);
  } catch (error) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // ignore temp cleanup failure
    }
    throw error;
  }

  return {
    ok: true,
    version: parsed.version,
    entryCount: parsed.entryCount,
    strippedExtensions,
    preservedExtensions,
    racyEntriesVerified,
    durationMs: Math.round((performance.now() - startedAt) * 100) / 100,
  };
}
