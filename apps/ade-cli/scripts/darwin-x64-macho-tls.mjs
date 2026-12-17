import fs from "node:fs/promises";

// Mach-O 64-bit little-endian constants (<mach-o/loader.h>, <mach/machine.h>).
const MH_MAGIC_64 = 0xfeedfacf;
const FAT_MAGICS = new Set([0xcafebabe, 0xbebafeca, 0xcafebabf, 0xbfbafeca]);
const CPU_TYPE_X86_64 = 0x01000007;
const MH_EXECUTE = 0x2;
const MACH_HEADER_64_SIZE = 32;
const LC_SEGMENT_64 = 0x19;
const SEGMENT_COMMAND_64_SIZE = 72;
const SECTION_64_SIZE = 80;

const SECTION_TYPE_MASK = 0x000000ff;
const S_THREAD_LOCAL_REGULAR = 0x11;
const S_THREAD_LOCAL_ZEROFILL = 0x12;
const S_THREAD_LOCAL_VARIABLES = 0x13;
const S_THREAD_LOCAL_VARIABLE_POINTERS = 0x14;
const S_THREAD_LOCAL_INIT_FUNCTION_POINTERS = 0x15;

const OTHER_TLS_SECTION_TYPES = new Set([
  S_THREAD_LOCAL_REGULAR,
  S_THREAD_LOCAL_VARIABLES,
  S_THREAD_LOCAL_VARIABLE_POINTERS,
  S_THREAD_LOCAL_INIT_FUNCTION_POINTERS,
]);

const UINT64_MAX = 0xffff_ffff_ffff_ffffn;
// Apple dyld rejects any TLS template spanning >= 4 GiB.
const MAX_DYLD_TLS_SPAN = 0x1_0000_0000n;
const MAX_SECTION_ALIGN_LOG2 = 30;
const MAX_LOAD_CMDS_BYTES = 16 * 1024 * 1024;

function hex64(value) {
  return `0x${value.toString(16)}`;
}

function hex32(value) {
  return `0x${(value >>> 0).toString(16)}`;
}

export function formatSignedHex(delta) {
  return delta < 0n ? `-0x${(-delta).toString(16)}` : `+0x${delta.toString(16)}`;
}

function readFixedCString(buffer, offset, length) {
  let end = offset;
  const limit = offset + length;
  while (end < limit && buffer[end] !== 0) end += 1;
  return buffer.toString("ascii", offset, end);
}

function assertNoUint64Overflow(base, size, context) {
  if (base > UINT64_MAX - size) {
    throw new Error(`[macho-tls] 64-bit address overflow in ${context}.`);
  }
}

function isAligned(addr, alignLog2) {
  if (alignLog2 === 0) return true;
  const mask = (1n << BigInt(alignLog2)) - 1n;
  return (addr & mask) === 0n;
}

function sectionsOverlap(addrA, sizeA, addrB, sizeB) {
  if (sizeA > 0n && sizeB > 0n) {
    return addrA < addrB + sizeB && addrB < addrA + sizeA;
  }
  if (sizeA === 0n && sizeB > 0n) {
    return addrB < addrA && addrA < addrB + sizeB;
  }
  if (sizeB === 0n && sizeA > 0n) {
    return addrA < addrB && addrB < addrA + sizeA;
  }
  return false;
}

function parseThinX64MachOHeaderAndCommands(buffer, fileLength, label) {
  if (buffer.length < MACH_HEADER_64_SIZE || fileLength < MACH_HEADER_64_SIZE) {
    throw new Error(`[macho-tls] ${label} is too small to contain a 64-bit Mach-O header.`);
  }
  const magic = buffer.readUInt32LE(0);
  if (FAT_MAGICS.has(magic)) {
    throw new Error(`[macho-tls] ${label} is a fat/universal Mach-O; expected thin 64-bit x86_64 Mach-O.`);
  }
  if (magic !== MH_MAGIC_64) {
    throw new Error(`[macho-tls] ${label} is not a thin little-endian 64-bit Mach-O (magic=${hex32(magic)}).`);
  }
  const cputype = buffer.readUInt32LE(4);
  if (cputype !== CPU_TYPE_X86_64) {
    throw new Error(`[macho-tls] ${label} has Mach-O cputype ${hex32(cputype)}; expected x86_64 (${hex32(CPU_TYPE_X86_64)}).`);
  }
  const filetype = buffer.readUInt32LE(12);
  if (filetype !== MH_EXECUTE) {
    throw new Error(`[macho-tls] ${label} has Mach-O filetype ${filetype}; expected MH_EXECUTE (${MH_EXECUTE}).`);
  }
  const ncmds = buffer.readUInt32LE(16);
  const sizeofcmds = buffer.readUInt32LE(20);
  const cmdsEnd = MACH_HEADER_64_SIZE + sizeofcmds;
  if (sizeofcmds === 0 || cmdsEnd > buffer.length || cmdsEnd > fileLength) {
    throw new Error(`[macho-tls] ${label} has invalid Mach-O load commands range (sizeofcmds=${sizeofcmds}, fileLength=${fileLength}).`);
  }

  const segments = [];
  let offset = MACH_HEADER_64_SIZE;
  for (let index = 0; index < ncmds; index += 1) {
    if (offset + 8 > cmdsEnd) {
      throw new Error(`[macho-tls] ${label} has truncated load command #${index} at offset ${offset}.`);
    }
    const cmd = buffer.readUInt32LE(offset);
    const cmdsize = buffer.readUInt32LE(offset + 4);
    if (cmdsize < 8 || cmdsize % 4 !== 0 || offset + cmdsize > cmdsEnd) {
      throw new Error(`[macho-tls] ${label} has invalid load command #${index} size ${cmdsize} at offset ${offset}.`);
    }

    if (cmd === LC_SEGMENT_64) {
      if (cmdsize < SEGMENT_COMMAND_64_SIZE) {
        throw new Error(`[macho-tls] ${label} has truncated LC_SEGMENT_64 at offset ${offset}.`);
      }
      const segname = readFixedCString(buffer, offset + 8, 16);
      const vmaddr = buffer.readBigUInt64LE(offset + 24);
      const vmsize = buffer.readBigUInt64LE(offset + 32);
      const fileoff = buffer.readBigUInt64LE(offset + 40);
      const filesize = buffer.readBigUInt64LE(offset + 48);
      const nsects = buffer.readUInt32LE(offset + 64);

      const expectedCmdSize = BigInt(SEGMENT_COMMAND_64_SIZE) + BigInt(nsects) * BigInt(SECTION_64_SIZE);
      if (expectedCmdSize !== BigInt(cmdsize)) {
        throw new Error(`[macho-tls] ${label} segment '${segname}' cmdsize (${cmdsize}) does not match nsects (${nsects}).`);
      }
      assertNoUint64Overflow(vmaddr, vmsize, `${label} segment '${segname}' vm range`);
      assertNoUint64Overflow(fileoff, filesize, `${label} segment '${segname}' file range`);
      if (fileoff + filesize > BigInt(fileLength)) {
        throw new Error(`[macho-tls] ${label} segment '${segname}' file range exceeds file size (${fileLength}).`);
      }

      const sections = [];
      for (let sectIndex = 0; sectIndex < nsects; sectIndex += 1) {
        const sectOffset = offset + SEGMENT_COMMAND_64_SIZE + sectIndex * SECTION_64_SIZE;
        const sectname = readFixedCString(buffer, sectOffset, 16);
        const sectSegname = readFixedCString(buffer, sectOffset + 16, 16);
        const addr = buffer.readBigUInt64LE(sectOffset + 32);
        const size = buffer.readBigUInt64LE(sectOffset + 40);
        const fileOffset = buffer.readUInt32LE(sectOffset + 48);
        const align = buffer.readUInt32LE(sectOffset + 52);
        const flags = buffer.readUInt32LE(sectOffset + 64);
        const type = flags & SECTION_TYPE_MASK;

        assertNoUint64Overflow(addr, size, `${label} section '${segname},${sectname}'`);
        if (align > MAX_SECTION_ALIGN_LOG2) {
          throw new Error(`[macho-tls] ${label} section '${segname},${sectname}' has invalid log2 align ${align}.`);
        }

        sections.push({
          segname,
          sectSegname,
          sectname,
          addr,
          size,
          fileOffset,
          align,
          flags,
          type,
          addrFieldOffset: sectOffset + 32,
        });
      }

      segments.push({ segname, vmaddr, vmsize, fileoff, filesize, sections });
    }

    offset += cmdsize;
  }

  if (offset !== cmdsEnd) {
    throw new Error(`[macho-tls] ${label} load commands ended at ${offset}, expected ${cmdsEnd}.`);
  }

  return { segments };
}

async function readThinX64MachOLayoutFromFile(filePath, label) {
  const handle = await fs.open(filePath, "r");
  try {
    const stat = await handle.stat();
    const fileLength = stat.size;
    if (fileLength < MACH_HEADER_64_SIZE) {
      throw new Error(`[macho-tls] ${label} (${filePath}) is too small to contain a 64-bit Mach-O header.`);
    }
    const header = Buffer.alloc(MACH_HEADER_64_SIZE);
    const headerRead = await handle.read(header, 0, MACH_HEADER_64_SIZE, 0);
    if (headerRead.bytesRead < MACH_HEADER_64_SIZE) {
      throw new Error(`[macho-tls] ${label} (${filePath}) short read on Mach-O header.`);
    }
    const magic = header.readUInt32LE(0);
    if (FAT_MAGICS.has(magic)) {
      throw new Error(`[macho-tls] ${label} (${filePath}) is a fat/universal Mach-O; expected thin 64-bit x86_64 Mach-O.`);
    }
    if (magic !== MH_MAGIC_64) {
      throw new Error(`[macho-tls] ${label} (${filePath}) is not a thin little-endian 64-bit Mach-O (magic=${hex32(magic)}).`);
    }
    const cputype = header.readUInt32LE(4);
    if (cputype !== CPU_TYPE_X86_64) {
      throw new Error(`[macho-tls] ${label} (${filePath}) has Mach-O cputype ${hex32(cputype)}; expected x86_64 (${hex32(CPU_TYPE_X86_64)}).`);
    }
    const sizeofcmds = header.readUInt32LE(20);
    const totalLength = MACH_HEADER_64_SIZE + sizeofcmds;
    if (sizeofcmds === 0 || sizeofcmds > MAX_LOAD_CMDS_BYTES || totalLength > fileLength) {
      throw new Error(`[macho-tls] ${label} (${filePath}) has invalid sizeofcmds=${sizeofcmds} for file size ${fileLength}.`);
    }
    const fullHeaderAndCmds = Buffer.alloc(totalLength);
    header.copy(fullHeaderAndCmds, 0, 0, MACH_HEADER_64_SIZE);
    const cmdsRead = await handle.read(fullHeaderAndCmds, MACH_HEADER_64_SIZE, sizeofcmds, MACH_HEADER_64_SIZE);
    if (cmdsRead.bytesRead < sizeofcmds) {
      throw new Error(`[macho-tls] ${label} (${filePath}) short read on Mach-O load commands.`);
    }
    return parseThinX64MachOHeaderAndCommands(fullHeaderAndCmds, fileLength, `${label} (${filePath})`);
  } finally {
    await handle.close();
  }
}

function findUniqueSegment(layout, segname, label) {
  const matches = layout.segments.filter((segment) => segment.segname === segname);
  if (matches.length !== 1) {
    throw new Error(`[macho-tls] Expected exactly 1 '${segname}' segment in ${label}, found ${matches.length}.`);
  }
  return matches[0];
}

function collectTlsZerofillSections(layout) {
  const list = [];
  for (const segment of layout.segments) {
    for (const section of segment.sections) {
      if (section.type === S_THREAD_LOCAL_ZEROFILL) {
        list.push({ segment, section });
      }
    }
  }
  return list;
}

function assertSectionInSegmentBounds(section, addr, segment, label) {
  const segEnd = segment.vmaddr + segment.vmsize;
  assertNoUint64Overflow(addr, section.size, `${label} ${section.segname},${section.sectname}`);
  const sectEnd = addr + section.size;
  if (addr < segment.vmaddr || sectEnd > segEnd) {
    throw new Error(
      `[macho-tls] ${label} ${section.segname},${section.sectname} `
      + `[${hex64(addr)}, ${hex64(sectEnd)}) is outside ${segment.segname} `
      + `[${hex64(segment.vmaddr)}, ${hex64(segEnd)}).`,
    );
  }
}

function planDarwinX64ThreadBssRepairs(beforeLayout, afterLayout) {
  const beforeZerofills = collectTlsZerofillSections(beforeLayout);
  const afterZerofills = collectTlsZerofillSections(afterLayout);

  if (beforeZerofills.length !== afterZerofills.length) {
    throw new Error(
      `[macho-tls] S_THREAD_LOCAL_ZEROFILL section count changed after postject `
      + `(${beforeZerofills.length} -> ${afterZerofills.length}).`,
    );
  }
  if (beforeZerofills.length === 0) {
    return [];
  }

  // Group matched S_THREAD_LOCAL_ZEROFILL sections by parent segment so we
  // verify sibling TLS sections and the combined < 4 GiB template span once per segment.
  const segmentsToVerify = new Map();
  const edits = [];

  for (let index = 0; index < beforeZerofills.length; index += 1) {
    const { segment: beforeSeg, section: beforeSect } = beforeZerofills[index];
    const { segment: afterSeg, section: afterSect } = afterZerofills[index];

    if (beforeSect.segname !== afterSect.segname || beforeSect.sectname !== afterSect.sectname) {
      throw new Error(
        `[macho-tls] S_THREAD_LOCAL_ZEROFILL mismatch at index ${index}: `
        + `${beforeSect.segname},${beforeSect.sectname} vs ${afterSect.segname},${afterSect.sectname}.`,
      );
    }

    // Ensure the enclosing segment name is unambiguous in both binaries.
    const uniqueBeforeSeg = findUniqueSegment(beforeLayout, beforeSeg.segname, "source binary");
    const uniqueAfterSeg = findUniqueSegment(afterLayout, afterSeg.segname, "patched binary");
    if (uniqueBeforeSeg !== beforeSeg || uniqueAfterSeg !== afterSeg) {
      throw new Error(`[macho-tls] Ambiguous parent segment '${beforeSeg.segname}' for ${beforeSect.sectname}.`);
    }

    if (beforeSect.sectSegname !== beforeSeg.segname || afterSect.sectSegname !== afterSeg.segname) {
      throw new Error(
        `[macho-tls] Section ${beforeSect.sectname} segname mismatch `
        + `('${beforeSect.sectSegname}' / '${afterSect.sectSegname}' vs '${beforeSeg.segname}').`,
      );
    }
    if (beforeSect.flags !== afterSect.flags) {
      throw new Error(
        `[macho-tls] ${beforeSect.segname},${beforeSect.sectname} flags changed `
        + `(${hex32(beforeSect.flags)} -> ${hex32(afterSect.flags)}).`,
      );
    }
    if (beforeSect.size !== afterSect.size) {
      throw new Error(
        `[macho-tls] ${beforeSect.segname},${beforeSect.sectname} size changed `
        + `(${hex64(beforeSect.size)} -> ${hex64(afterSect.size)}).`,
      );
    }
    if (beforeSect.align !== afterSect.align) {
      throw new Error(
        `[macho-tls] ${beforeSect.segname},${beforeSect.sectname} align changed `
        + `(${beforeSect.align} -> ${afterSect.align}).`,
      );
    }
    if (beforeSect.fileOffset !== 0 || afterSect.fileOffset !== 0) {
      throw new Error(
        `[macho-tls] ${beforeSect.segname},${beforeSect.sectname} must have file offset 0 `
        + `(got ${beforeSect.fileOffset} -> ${afterSect.fileOffset}).`,
      );
    }
    if (afterSeg.vmsize < beforeSeg.vmsize) {
      throw new Error(
        `[macho-tls] Segment ${afterSeg.segname} shrank after postject `
        + `(${hex64(beforeSeg.vmsize)} -> ${hex64(afterSeg.vmsize)}).`,
      );
    }

    assertSectionInSegmentBounds(beforeSect, beforeSect.addr, beforeSeg, "source");

    const relativeOffset = beforeSect.addr - beforeSeg.vmaddr;
    const segmentDelta = afterSeg.vmaddr - beforeSeg.vmaddr;
    assertNoUint64Overflow(afterSeg.vmaddr, relativeOffset, `repaired ${afterSect.segname},${afterSect.sectname}`);
    const expectedAddr = afterSeg.vmaddr + relativeOffset;
    assertSectionInSegmentBounds(afterSect, expectedAddr, afterSeg, "repaired");

    if (isAligned(beforeSect.addr, beforeSect.align) && !isAligned(expectedAddr, afterSect.align)) {
      throw new Error(
        `[macho-tls] Repaired ${afterSect.segname},${afterSect.sectname} addr ${hex64(expectedAddr)} `
        + `breaks 2^${afterSect.align} alignment.`,
      );
    }

    let entry = segmentsToVerify.get(beforeSeg.segname);
    if (!entry) {
      entry = { beforeSeg, afterSeg, segmentDelta, finalZerofills: new Map() };
      segmentsToVerify.set(beforeSeg.segname, entry);
    }
    entry.finalZerofills.set(afterSect, expectedAddr);

    if (afterSect.addr === expectedAddr) {
      // Already relocated properly (e.g., Node 24.23.0 or a future fixed injector): no-op.
      continue;
    }

    if (segmentDelta !== 0n && afterSect.addr === beforeSect.addr) {
      edits.push({
        segname: afterSect.segname,
        sectname: afterSect.sectname,
        addrFieldOffset: afterSect.addrFieldOffset,
        previousAddr: afterSect.addr,
        repairedAddr: expectedAddr,
        segmentDelta,
      });
      continue;
    }

    throw new Error(
      `[macho-tls] Unexpected ${afterSect.segname},${afterSect.sectname} address after postject: `
      + `before=${hex64(beforeSect.addr)}, after=${hex64(afterSect.addr)}, `
      + `expected=${hex64(expectedAddr)} (segment delta ${formatSignedHex(segmentDelta)}).`,
    );
  }

  for (const { beforeSeg, afterSeg, segmentDelta, finalZerofills } of segmentsToVerify.values()) {
    // Verify all section segnames inside the TLS segment match the parent segment.
    for (const section of beforeSeg.sections) {
      if (section.sectSegname !== beforeSeg.segname) {
        throw new Error(`[macho-tls] Source section ${section.sectname} segname '${section.sectSegname}' does not match '${beforeSeg.segname}'.`);
      }
    }
    for (const section of afterSeg.sections) {
      if (section.sectSegname !== afterSeg.segname) {
        throw new Error(`[macho-tls] Patched section ${section.sectname} segname '${section.sectSegname}' does not match '${afterSeg.segname}'.`);
      }
    }

    // Cross-check sibling TLS sections (__thread_data, __thread_vars, etc.) shifted by the exact same delta.
    const beforeOtherTls = beforeSeg.sections.filter((section) => OTHER_TLS_SECTION_TYPES.has(section.type));
    const afterOtherTls = afterSeg.sections.filter((section) => OTHER_TLS_SECTION_TYPES.has(section.type));
    if (beforeOtherTls.length !== afterOtherTls.length) {
      throw new Error(
        `[macho-tls] Sibling TLS section count in ${beforeSeg.segname} changed `
        + `(${beforeOtherTls.length} -> ${afterOtherTls.length}).`,
      );
    }

    const regularTlsSections = [];
    const templateSections = [];
    for (let i = 0; i < beforeOtherTls.length; i += 1) {
      const b = beforeOtherTls[i];
      const a = afterOtherTls[i];
      if (b.sectname !== a.sectname || b.flags !== a.flags || b.size !== a.size) {
        throw new Error(
          `[macho-tls] Sibling TLS section ${b.segname},${b.sectname} changed unexpectedly after postject.`,
        );
      }
      assertSectionInSegmentBounds(b, b.addr, beforeSeg, "source");
      const expectedSiblingAddr = afterSeg.vmaddr + (b.addr - beforeSeg.vmaddr);
      if (a.addr !== expectedSiblingAddr) {
        throw new Error(
          `[macho-tls] Sibling TLS section ${a.segname},${a.sectname} relocated unexpectedly: `
          + `after=${hex64(a.addr)}, expected=${hex64(expectedSiblingAddr)} `
          + `(segment delta ${formatSignedHex(segmentDelta)}).`,
        );
      }
      assertSectionInSegmentBounds(a, a.addr, afterSeg, "patched");
      if (a.type === S_THREAD_LOCAL_REGULAR) {
        regularTlsSections.push(a);
        templateSections.push({ addr: a.addr, size: a.size, name: a.sectname });
      }
    }

    // Ensure every repaired/verified S_THREAD_LOCAL_ZEROFILL section stays after
    // S_THREAD_LOCAL_REGULAR, does not overlap any other section in the segment,
    // and keeps the combined TLS template strictly below dyld's 4 GiB limit.
    for (const [zfSect, finalAddr] of finalZerofills.entries()) {
      for (const td of regularTlsSections) {
        if (finalAddr < td.addr + td.size) {
          throw new Error(
            `[macho-tls] Repaired ${zfSect.segname},${zfSect.sectname} (${hex64(finalAddr)}) `
            + `lies before end of ${td.segname},${td.sectname} (${hex64(td.addr + td.size)}).`,
          );
        }
      }
      for (const other of afterSeg.sections) {
        if (other === zfSect) continue;
        const otherAddr = finalZerofills.get(other) ?? other.addr;
        if (sectionsOverlap(finalAddr, zfSect.size, otherAddr, other.size)) {
          throw new Error(
            `[macho-tls] Repaired ${zfSect.segname},${zfSect.sectname} `
            + `[${hex64(finalAddr)}, ${hex64(finalAddr + zfSect.size)}) overlaps `
            + `${other.segname},${other.sectname} [${hex64(otherAddr)}, ${hex64(otherAddr + other.size)}).`,
          );
        }
      }
      templateSections.push({ addr: finalAddr, size: zfSect.size, name: zfSect.sectname });
    }

    let minAddr = templateSections[0].addr;
    let maxEnd = templateSections[0].addr + templateSections[0].size;
    for (const section of templateSections) {
      if (section.addr < minAddr) minAddr = section.addr;
      const end = section.addr + section.size;
      if (end > maxEnd) maxEnd = end;
    }
    if (maxEnd - minAddr >= MAX_DYLD_TLS_SPAN) {
      throw new Error(
        `[macho-tls] Resulting TLS template in ${afterSeg.segname} spans ${hex64(maxEnd - minAddr)} `
        + `(>= 4 GiB dyld limit).`,
      );
    }
  }

  return edits;
}

/**
 * Repairs stale x86_64 Mach-O S_THREAD_LOCAL_ZEROFILL (`__thread_bss`) section
 * virtual addresses in `patchedBinaryPath` after postject, using the pre-postject
 * `sourceBinaryPath` to derive the exact segment relocation delta.
 *
 * Call after postject and before codesign. Reads only Mach-O headers/load
 * commands and patches only the 8-byte `section_64.addr` fields when required.
 */
export async function repairDarwinX64MachOThreadBss(sourceBinaryPath, patchedBinaryPath) {
  const beforeLayout = await readThinX64MachOLayoutFromFile(sourceBinaryPath, "source binary");
  const afterLayout = await readThinX64MachOLayoutFromFile(patchedBinaryPath, "patched binary");
  const edits = planDarwinX64ThreadBssRepairs(beforeLayout, afterLayout);
  if (edits.length === 0) {
    return { repaired: false, edits: [] };
  }

  const handle = await fs.open(patchedBinaryPath, "r+");
  try {
    const patchBytes = Buffer.alloc(8);
    for (const edit of edits) {
      patchBytes.writeBigUInt64LE(edit.repairedAddr, 0);
      const { bytesWritten } = await handle.write(patchBytes, 0, 8, edit.addrFieldOffset);
      if (bytesWritten !== 8) {
        throw new Error(`[macho-tls] Short write (${bytesWritten}/8) patching ${edit.segname},${edit.sectname} at offset ${edit.addrFieldOffset}.`);
      }
    }
  } finally {
    await handle.close();
  }

  // Re-read headers from disk to prove the repaired file satisfies all invariants.
  const verifiedLayout = await readThinX64MachOLayoutFromFile(patchedBinaryPath, "repaired binary");
  const remaining = planDarwinX64ThreadBssRepairs(beforeLayout, verifiedLayout);
  if (remaining.length !== 0) {
    throw new Error("[macho-tls] Post-repair Mach-O TLS verification still found unrepaired sections.");
  }

  return { repaired: true, edits };
}
