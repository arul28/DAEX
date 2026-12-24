import fs from "node:fs/promises";

// Mach-O 64-bit little-endian constants (<mach-o/loader.h>, <mach/machine.h>).
const MH_MAGIC_64 = 0xfeedfacf;
const FAT_MAGICS = new Set([0xcafebabe, 0xbebafeca, 0xcafebabf, 0xbfbafeca]);
const CPU_TYPE_X86_64 = 0x01000007;
const MH_EXECUTE = 0x2;
const MACH_HEADER_64_SIZE = 32;

const LC_SEGMENT_64 = 0x19;
const LC_UUID = 0x1b;
const LC_CODE_SIGNATURE = 0x1d;
const LC_DATA_IN_CODE = 0x29;
const LC_SOURCE_VERSION = 0x2a;
const LC_BUILD_VERSION = 0x32;

const SEGMENT_COMMAND_64_SIZE = 72;
const SECTION_64_SIZE = 80;
const LINKEDIT_DATA_COMMAND_SIZE = 16;
const SOURCE_VERSION_COMMAND_SIZE = 16;
const BUILD_VERSION_BASE_SIZE = 24;
const BUILD_TOOL_VERSION_SIZE = 8;
const TOOL_LD = 3;

const UINT64_MAX = 0xffff_ffff_ffff_ffffn;
const MAX_LOAD_CMDS_BYTES = 16 * 1024 * 1024;

// postject injects one LC_SEGMENT_64 (72 B) + one section_64 (80 B) = 152 B for
// NODE_SEA/__NODE_SEA_BLOB; ad-hoc codesign then adds LC_CODE_SIGNATURE (16 B).
export const REQUIRED_DARWIN_X64_CODESIGN_SLACK = LINKEDIT_DATA_COMMAND_SIZE;
export const REQUIRED_DARWIN_X64_POSTJECT_SLACK =
  SEGMENT_COMMAND_64_SIZE + SECTION_64_SIZE + REQUIRED_DARWIN_X64_CODESIGN_SLACK;

function hex32(value) {
  return `0x${(value >>> 0).toString(16)}`;
}

function hex64(value) {
  return `0x${value.toString(16)}`;
}

function readFixedCString(buffer, offset, length) {
  let end = offset;
  const limit = offset + length;
  while (end < limit && buffer[end] !== 0) end += 1;
  return buffer.toString("ascii", offset, end);
}

function assertNoUint64Overflow(base, size, context) {
  if (base > UINT64_MAX - size) {
    throw new Error(`[macho-sea] 64-bit address overflow in ${context}.`);
  }
}

function validateThinX64MachOHeader(header, fileLength, label) {
  if (header.length < MACH_HEADER_64_SIZE || fileLength < MACH_HEADER_64_SIZE) {
    throw new Error(`[macho-sea] ${label} is too small to contain a 64-bit Mach-O header.`);
  }
  const magic = header.readUInt32LE(0);
  if (FAT_MAGICS.has(magic)) {
    throw new Error(`[macho-sea] ${label} is a fat/universal Mach-O; expected thin 64-bit x86_64 Mach-O.`);
  }
  if (magic !== MH_MAGIC_64) {
    throw new Error(`[macho-sea] ${label} is not a thin little-endian 64-bit Mach-O (magic=${hex32(magic)}).`);
  }
  const cputype = header.readUInt32LE(4);
  if (cputype !== CPU_TYPE_X86_64) {
    throw new Error(`[macho-sea] ${label} has Mach-O cputype ${hex32(cputype)}; expected x86_64 (${hex32(CPU_TYPE_X86_64)}).`);
  }
  const filetype = header.readUInt32LE(12);
  if (filetype !== MH_EXECUTE) {
    throw new Error(`[macho-sea] ${label} has Mach-O filetype ${filetype}; expected MH_EXECUTE (${MH_EXECUTE}).`);
  }
  const ncmds = header.readUInt32LE(16);
  const sizeofcmds = header.readUInt32LE(20);
  const cmdsEnd = MACH_HEADER_64_SIZE + sizeofcmds;
  if (ncmds === 0 || sizeofcmds === 0 || sizeofcmds > MAX_LOAD_CMDS_BYTES || cmdsEnd > fileLength) {
    throw new Error(
      `[macho-sea] ${label} has invalid Mach-O load commands range `
      + `(ncmds=${ncmds}, sizeofcmds=${sizeofcmds}, fileLength=${fileLength}).`,
    );
  }
  return { ncmds, sizeofcmds, cmdsEnd };
}

function parseThinX64MachOLayout(buffer, fileLength, label) {
  const { ncmds, sizeofcmds, cmdsEnd } = validateThinX64MachOHeader(buffer, fileLength, label);
  if (cmdsEnd > buffer.length) {
    throw new Error(`[macho-sea] ${label} header buffer (${buffer.length}) is smaller than load commands end (${cmdsEnd}).`);
  }

  const commands = [];
  const segments = [];
  const uuids = [];
  let hasCodeSignature = false;
  let minContentOffset = null;

  let offset = MACH_HEADER_64_SIZE;
  for (let index = 0; index < ncmds; index += 1) {
    if (offset + 8 > cmdsEnd) {
      throw new Error(`[macho-sea] ${label} has truncated load command #${index} at offset ${offset}.`);
    }
    const cmd = buffer.readUInt32LE(offset);
    const cmdsize = buffer.readUInt32LE(offset + 4);
    if (cmdsize < 8 || cmdsize % 4 !== 0 || offset + cmdsize > cmdsEnd) {
      throw new Error(`[macho-sea] ${label} has invalid load command #${index} size ${cmdsize} at offset ${offset}.`);
    }

    commands.push({ index, cmd, cmdsize, offset });

    if (cmd === LC_CODE_SIGNATURE) {
      hasCodeSignature = true;
    } else if (cmd === LC_UUID) {
      if (cmdsize !== 24) {
        throw new Error(`[macho-sea] ${label} has invalid LC_UUID cmdsize ${cmdsize} (expected 24).`);
      }
      uuids.push(buffer.subarray(offset + 8, offset + 24).toString("hex"));
    } else if (cmd === LC_SEGMENT_64) {
      if (cmdsize < SEGMENT_COMMAND_64_SIZE) {
        throw new Error(`[macho-sea] ${label} has truncated LC_SEGMENT_64 at offset ${offset}.`);
      }
      const segname = readFixedCString(buffer, offset + 8, 16);
      const vmaddr = buffer.readBigUInt64LE(offset + 24);
      const vmsize = buffer.readBigUInt64LE(offset + 32);
      const fileoff = buffer.readBigUInt64LE(offset + 40);
      const filesize = buffer.readBigUInt64LE(offset + 48);
      const nsects = buffer.readUInt32LE(offset + 64);

      const expectedCmdSize = BigInt(SEGMENT_COMMAND_64_SIZE) + BigInt(nsects) * BigInt(SECTION_64_SIZE);
      if (expectedCmdSize !== BigInt(cmdsize)) {
        throw new Error(`[macho-sea] ${label} segment '${segname}' cmdsize (${cmdsize}) does not match nsects (${nsects}).`);
      }
      assertNoUint64Overflow(vmaddr, vmsize, `${label} segment '${segname}' vm range`);
      assertNoUint64Overflow(fileoff, filesize, `${label} segment '${segname}' file range`);
      if (fileoff + filesize > BigInt(fileLength)) {
        throw new Error(`[macho-sea] ${label} segment '${segname}' file range exceeds file size (${fileLength}).`);
      }
      if (fileoff > 0n && filesize > 0n) {
        const segOff = Number(fileoff);
        if (segOff < cmdsEnd) {
          throw new Error(`[macho-sea] ${label} segment '${segname}' fileoff (${segOff}) overlaps load commands (${cmdsEnd}).`);
        }
        if (minContentOffset === null || segOff < minContentOffset) {
          minContentOffset = segOff;
        }
      }

      const sections = [];
      for (let sectIndex = 0; sectIndex < nsects; sectIndex += 1) {
        const sectOffset = offset + SEGMENT_COMMAND_64_SIZE + sectIndex * SECTION_64_SIZE;
        const sectname = readFixedCString(buffer, sectOffset, 16);
        const sectSegname = readFixedCString(buffer, sectOffset + 16, 16);
        const addr = buffer.readBigUInt64LE(sectOffset + 32);
        const size = buffer.readBigUInt64LE(sectOffset + 40);
        const fileOffset = buffer.readUInt32LE(sectOffset + 48);
        const flags = buffer.readUInt32LE(sectOffset + 64);

        assertNoUint64Overflow(addr, size, `${label} section '${segname},${sectname}'`);
        if (size > 0n && fileOffset > 0) {
          if (fileOffset < cmdsEnd) {
            throw new Error(
              `[macho-sea] ${label} section '${segname},${sectname}' file offset (${fileOffset}) `
              + `overlaps load commands (${cmdsEnd}).`,
            );
          }
          if (BigInt(fileOffset) + size > BigInt(fileLength)) {
            throw new Error(
              `[macho-sea] ${label} section '${segname},${sectname}' file range exceeds file size (${fileLength}).`,
            );
          }
          if (minContentOffset === null || fileOffset < minContentOffset) {
            minContentOffset = fileOffset;
          }
        }

        sections.push({
          segname,
          sectSegname,
          sectname,
          addr,
          size,
          fileOffset,
          flags,
        });
      }

      segments.push({ segname, vmaddr, vmsize, fileoff, filesize, sections });
    }

    offset += cmdsize;
  }

  if (offset !== cmdsEnd) {
    throw new Error(`[macho-sea] ${label} load commands ended at ${offset}, expected ${cmdsEnd}.`);
  }
  if (minContentOffset === null) {
    throw new Error(`[macho-sea] ${label} has no file-backed section or segment to bound load-command slack.`);
  }

  return {
    buffer,
    fileLength,
    ncmds,
    sizeofcmds,
    cmdsEnd,
    minContentOffset,
    slack: minContentOffset - cmdsEnd,
    hasCodeSignature,
    uuids,
    commands,
    segments,
  };
}

async function readThinX64MachOLayoutFromFile(filePath, label) {
  const handle = await fs.open(filePath, "r");
  try {
    const stat = await handle.stat();
    const fileLength = stat.size;
    if (fileLength < MACH_HEADER_64_SIZE) {
      throw new Error(`[macho-sea] ${label} (${filePath}) is too small to contain a 64-bit Mach-O header.`);
    }
    const header = Buffer.alloc(MACH_HEADER_64_SIZE);
    const headerRead = await handle.read(header, 0, MACH_HEADER_64_SIZE, 0);
    if (headerRead.bytesRead < MACH_HEADER_64_SIZE) {
      throw new Error(`[macho-sea] ${label} (${filePath}) short read on Mach-O header.`);
    }
    const { sizeofcmds, cmdsEnd } = validateThinX64MachOHeader(header, fileLength, `${label} (${filePath})`);
    const fullHeaderAndCmds = Buffer.alloc(cmdsEnd);
    header.copy(fullHeaderAndCmds, 0, 0, MACH_HEADER_64_SIZE);
    const cmdsRead = await handle.read(fullHeaderAndCmds, MACH_HEADER_64_SIZE, sizeofcmds, MACH_HEADER_64_SIZE);
    if (cmdsRead.bytesRead < sizeofcmds) {
      throw new Error(`[macho-sea] ${label} (${filePath}) short read on Mach-O load commands.`);
    }
    return parseThinX64MachOLayout(fullHeaderAndCmds, fileLength, `${label} (${filePath})`);
  } finally {
    await handle.close();
  }
}

/**
 * Preflight for thin 64-bit Intel (`darwin-x64`) Mach-O Node executables after
 * `codesign --remove-signature` and before `postject`.
 *
 * When existing load-command slack before the first file-backed section is
 * already `>= 168` bytes (152 B for `NODE_SEA`/`__NODE_SEA_BLOB` + 16 B for
 * `LC_CODE_SIGNATURE`), this is a zero-write no-op.
 *
 * When slack is `< 168` bytes (e.g., official Node 24.24.0 `darwin-x64` has
 * 128 B), omits only empty/optional metadata records so `postject` injects
 * `NODE_SEA` without shifting `__TEXT`, `__DATA`, TLS, or chained fixups:
 *   1. `LC_SOURCE_VERSION` (0x2a, cmdsize 16, version === 0) — frees 16 B
 *   2. `LC_DATA_IN_CODE`   (0x29, cmdsize 16, datasize === 0) — frees 16 B
 *   3. `LC_BUILD_VERSION`  (0x32, cmdsize 32, ntools === 1, tool === 3/ld)
 *      -> retains `platform`/`minos`/`sdk`, sets `ntools = 0`, `cmdsize = 24`
 *      — frees 8 B
 *
 * Preserves `LC_UUID` and all other commands byte-for-byte, compacts in place,
 * updates `ncmds`/`sizeofcmds`, and zeroes vacated bytes. Fails closed without
 * mutating the binary if the layout is invalid or freed slack is still `< 168`.
 */
export async function prepareDarwinX64MachOForPostject(binaryPath) {
  const layout = await readThinX64MachOLayoutFromFile(binaryPath, "preflight binary");
  if (layout.slack >= REQUIRED_DARWIN_X64_POSTJECT_SLACK) {
    return {
      compacted: false,
      slackBefore: layout.slack,
      slackAfter: layout.slack,
      bytesFreed: 0,
      changes: [],
    };
  }
  if (layout.hasCodeSignature) {
    throw new Error(
      `[macho-sea] Refusing to compact load commands on signed Mach-O (${binaryPath}); `
      + "strip LC_CODE_SIGNATURE first.",
    );
  }

  const keptChunks = [];
  const changes = [];
  let newNcmds = 0;

  for (const command of layout.commands) {
    const raw = layout.buffer.subarray(command.offset, command.offset + command.cmdsize);

    if (
      command.cmd === LC_SOURCE_VERSION
      && command.cmdsize === SOURCE_VERSION_COMMAND_SIZE
      && raw.readBigUInt64LE(8) === 0n
    ) {
      changes.push("omitted empty LC_SOURCE_VERSION (16 B)");
      continue;
    }

    if (
      command.cmd === LC_DATA_IN_CODE
      && command.cmdsize === LINKEDIT_DATA_COMMAND_SIZE
      && raw.readUInt32LE(12) === 0
    ) {
      changes.push("omitted empty LC_DATA_IN_CODE (16 B)");
      continue;
    }

    if (
      command.cmd === LC_BUILD_VERSION
      && command.cmdsize === BUILD_VERSION_BASE_SIZE + BUILD_TOOL_VERSION_SIZE
      && raw.readUInt32LE(20) === 1
      && raw.readUInt32LE(24) === TOOL_LD
    ) {
      const trimmed = Buffer.from(raw.subarray(0, BUILD_VERSION_BASE_SIZE));
      trimmed.writeUInt32LE(BUILD_VERSION_BASE_SIZE, 4); // cmdsize = 24
      trimmed.writeUInt32LE(0, 20); // ntools = 0
      keptChunks.push(trimmed);
      newNcmds += 1;
      changes.push("trimmed LC_BUILD_VERSION TOOL_LD record (8 B)");
      continue;
    }

    keptChunks.push(Buffer.from(raw));
    newNcmds += 1;
  }

  const compactedCmds = Buffer.concat(keptChunks);
  const newSizeofcmds = compactedCmds.length;
  const bytesFreed = layout.sizeofcmds - newSizeofcmds;
  const slackAfter = layout.minContentOffset - (MACH_HEADER_64_SIZE + newSizeofcmds);

  if (bytesFreed <= 0 || slackAfter < REQUIRED_DARWIN_X64_POSTJECT_SLACK) {
    throw new Error(
      `[macho-sea] Insufficient darwin-x64 Mach-O load-command slack (${binaryPath}): `
      + `before=${layout.slack} B, freed=${bytesFreed} B, after=${slackAfter} B, `
      + `required=${REQUIRED_DARWIN_X64_POSTJECT_SLACK} B.`,
    );
  }

  // Build exact replacement for [0, cmdsEnd): updated header, compacted commands,
  // and zeroed vacated bytes. Nothing at or beyond cmdsEnd is touched.
  const outHeaderAndCmds = Buffer.alloc(layout.cmdsEnd, 0);
  layout.buffer.copy(outHeaderAndCmds, 0, 0, MACH_HEADER_64_SIZE);
  outHeaderAndCmds.writeUInt32LE(newNcmds, 16);
  outHeaderAndCmds.writeUInt32LE(newSizeofcmds, 20);
  compactedCmds.copy(outHeaderAndCmds, MACH_HEADER_64_SIZE);

  const handle = await fs.open(binaryPath, "r+");
  try {
    const { bytesWritten } = await handle.write(outHeaderAndCmds, 0, outHeaderAndCmds.length, 0);
    if (bytesWritten !== outHeaderAndCmds.length) {
      throw new Error(
        `[macho-sea] Short write (${bytesWritten}/${outHeaderAndCmds.length}) compacting Mach-O load commands.`,
      );
    }
  } finally {
    await handle.close();
  }

  const verified = await readThinX64MachOLayoutFromFile(binaryPath, "compacted binary");
  if (verified.slack < REQUIRED_DARWIN_X64_POSTJECT_SLACK) {
    throw new Error(
      `[macho-sea] Post-compaction verification failed: slack=${verified.slack} B `
      + `(required ${REQUIRED_DARWIN_X64_POSTJECT_SLACK} B).`,
    );
  }
  if (verified.uuids.join(",") !== layout.uuids.join(",")) {
    throw new Error("[macho-sea] Post-compaction verification failed: LC_UUID changed.");
  }

  return {
    compacted: true,
    slackBefore: layout.slack,
    slackAfter: verified.slack,
    bytesFreed,
    changes,
  };
}

/**
 * Post-postject verification for `darwin-x64`: fails closed if `postject`
 * relocated any original non-`__LINKEDIT` segment or any original section's
 * virtual address, size, file offset, or flags, if `LC_UUID` changed, if
 * `NODE_SEA/__NODE_SEA_BLOB` is missing, or if `< 16` bytes of load-command
 * slack remain for `codesign`.
 */
export async function verifyDarwinX64MachONoRelocation(sourceBinaryPath, postjectBinaryPath) {
  const source = await readThinX64MachOLayoutFromFile(sourceBinaryPath, "source binary");
  const patched = await readThinX64MachOLayoutFromFile(postjectBinaryPath, "postject binary");

  if (patched.uuids.join(",") !== source.uuids.join(",")) {
    throw new Error("[macho-sea] LC_UUID changed after postject.");
  }

  const seaSegments = patched.segments.filter((segment) => segment.segname === "NODE_SEA");
  if (
    seaSegments.length !== 1
    || !seaSegments[0].sections.some(
      (section) => (section.sectname === "__NODE_SEA_BLOB" || section.sectname === "NODE_SEA_BLOB") && section.size > 0n,
    )
  ) {
    throw new Error("[macho-sea] Postject binary is missing NODE_SEA/__NODE_SEA_BLOB.");
  }

  let verifiedSectionCount = 0;
  for (const srcSeg of source.segments) {
    const matches = patched.segments.filter((segment) => segment.segname === srcSeg.segname);
    if (matches.length !== 1) {
      throw new Error(
        `[macho-sea] Expected exactly 1 '${srcSeg.segname}' segment after postject, found ${matches.length}.`,
      );
    }
    const postSeg = matches[0];

    // postject inserts NODE_SEA right before __LINKEDIT, so __LINKEDIT moves;
    // every other original segment must stay at its exact original vmaddr.
    if (srcSeg.segname !== "__LINKEDIT" && postSeg.vmaddr !== srcSeg.vmaddr) {
      throw new Error(
        `[macho-sea] Segment '${srcSeg.segname}' relocated after postject: `
        + `${hex64(srcSeg.vmaddr)} -> ${hex64(postSeg.vmaddr)}.`,
      );
    }

    if (postSeg.sections.length !== srcSeg.sections.length) {
      throw new Error(
        `[macho-sea] Segment '${srcSeg.segname}' section count changed after postject `
        + `(${srcSeg.sections.length} -> ${postSeg.sections.length}).`,
      );
    }

    for (let i = 0; i < srcSeg.sections.length; i += 1) {
      const s = srcSeg.sections[i];
      const p = postSeg.sections[i];
      if (p.sectname !== s.sectname || p.sectSegname !== s.sectSegname) {
        throw new Error(
          `[macho-sea] Section mismatch in '${srcSeg.segname}' at index ${i}: `
          + `${s.sectSegname},${s.sectname} -> ${p.sectSegname},${p.sectname}.`,
        );
      }
      if (p.addr !== s.addr) {
        throw new Error(
          `[macho-sea] Section '${s.segname},${s.sectname}' relocated after postject: `
          + `${hex64(s.addr)} -> ${hex64(p.addr)}.`,
        );
      }
      if (p.size !== s.size) {
        throw new Error(
          `[macho-sea] Section '${s.segname},${s.sectname}' size changed after postject: `
          + `${hex64(s.size)} -> ${hex64(p.size)}.`,
        );
      }
      if (p.fileOffset !== s.fileOffset) {
        throw new Error(
          `[macho-sea] Section '${s.segname},${s.sectname}' file offset changed after postject: `
          + `${s.fileOffset} -> ${p.fileOffset}.`,
        );
      }
      if (p.flags !== s.flags) {
        throw new Error(
          `[macho-sea] Section '${s.segname},${s.sectname}' flags changed after postject: `
          + `${hex32(s.flags)} -> ${hex32(p.flags)}.`,
        );
      }
      verifiedSectionCount += 1;
    }
  }

  if (patched.slack < REQUIRED_DARWIN_X64_CODESIGN_SLACK) {
    throw new Error(
      `[macho-sea] Insufficient load-command slack remaining for codesign after postject: `
      + `${patched.slack} B (required ${REQUIRED_DARWIN_X64_CODESIGN_SLACK} B).`,
    );
  }

  return {
    verifiedSectionCount,
    remainingSlack: patched.slack,
  };
}
