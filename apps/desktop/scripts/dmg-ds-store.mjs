// Finder's root window on the read-only DAEX volume. This is a fixed, one-leaf
// Bud1 store, not a general filesystem writer. All offsets and integers are BE.
// Format references: https://github.com/dmgbuild/ds_store (buddy, store),
// https://github.com/dmgbuild/mac_alias (v2 Alias records) and the stores
// Finder itself writes (a one-leaf tree there has levels 0, the header's size
// is the allocator block's size, and the free list names blocks past the end
// of the file: the buddy allocator's address space is 2^31).
// `verifyDmgDSStore` re-reads the result the way Finder does; the DMG build
// runs it on every store it writes.
const ascii = (text) => Buffer.from(text, "ascii");
const utf16 = (text) => Buffer.from(text, "utf16le").swap16();
function uint(n, width = 4) {
  const bytes = Buffer.alloc(width);
  bytes.writeUIntBE(n, 0, width);
  return bytes;
}
const short = (n) => uint(n, 2);
const join = (...parts) => Buffer.concat(parts);

export const volumeName = "DAEX";
export const backgroundPath = ".background/dusk.tiff";

/** The alias's Carbon path (tag 2), exactly as mac_alias builds it: `vol:part:\0part`. */
function carbonPath() {
  return `${volumeName}:${backgroundPath.split("/").join(":\0")}`;
}

// Finder expects an Alias Manager record inside icvp, not a URL or path.
// Use the volume and its relative path. Inodes, timestamps and temporary
// mount directories from the build machine must never enter the alias.
function backgroundAlias() {
  const [folder, file] = backgroundPath.split("/");
  const header = Buffer.alloc(150);
  header.writeUInt16BE(2, 6); // version 2, kind 0 (file)
  header[10] = volumeName.length;
  header.write(volumeName, 11);
  header.write("H+", 42);
  header.writeUInt16BE(0, 44); // disk type: fixed, as mac_alias (dmgbuild) writes it
  header.writeUInt32BE(0xffffffff, 46); // parent CNID unknown
  header[50] = file.length;
  header.write(file, 51);
  header.writeUInt32BE(0xffffffff, 114); // file CNID unknown
  header.writeInt16BE(-1, 130); // no relative traversal from a source file
  header.writeInt16BE(-1, 132);

  const tag = (id, data) => join(short(id), short(data.length), data, Buffer.alloc(data.length % 2));
  const record = join(
    header,
    tag(0, ascii(folder)),
    // Carbon path: mac_alias joins path parts with ":\0", as Finder does.
    tag(2, ascii(carbonPath())),
    tag(14, join(short(file.length), utf16(file))),
    tag(15, join(short(volumeName.length), utf16(volumeName))),
    tag(18, ascii(`/${backgroundPath}`)),
    tag(19, ascii(`/Volumes/${volumeName}`)),
    short(0xffff), short(0),
  );
  record.writeUInt16BE(record.length, 4);
  return record;
}

/** A property list real (Finder and dmgbuild store sizes and offsets as doubles). */
const real = (value) => ({ real: value });

// Both Finder property lists are flat dictionaries. One-byte object references,
// two-byte offsets and counts are ample inside a single 4096-byte page.
function plist(fields) {
  const keys = Object.keys(fields);
  const values = Object.values(fields);
  const marker = (kind, length) => length < 15
    ? Buffer.of(kind + length)
    : join(Buffer.of(kind + 15, 0x11), short(length));
  const encode = (value) => {
    if (typeof value === "boolean") return Buffer.of(value ? 9 : 8);
    if (typeof value === "string") return join(marker(0x50, value.length), ascii(value));
    if (Buffer.isBuffer(value)) return join(marker(0x40, value.length), value);
    if (Number.isInteger(value)) return join(Buffer.of(0x12), uint(value));
    if (value && typeof value.real === "number") {
      const bytes = Buffer.alloc(8);
      bytes.writeDoubleBE(value.real);
      return join(Buffer.of(0x23), bytes);
    }
    throw new Error("Unsupported Finder property");
  };
  const refs = Buffer.from(keys.concat(values).map((_, index) => index + 1));
  const objects = [join(marker(0xd0, keys.length), refs), ...keys.map(encode), ...values.map(encode)];
  const magic = ascii("bplist00");
  let offset = magic.length;
  const offsets = objects.map((object) => {
    const start = offset;
    offset += object.length;
    return short(start);
  });
  const trailer = Buffer.alloc(32);
  trailer[6] = 2;
  trailer[7] = 1;
  trailer.writeBigUInt64BE(BigInt(objects.length), 8);
  // Root is object 0 at trailer offset 16.
  trailer.writeBigUInt64BE(BigInt(offset), 24);
  return join(magic, ...objects, ...offsets, trailer);
}

function entry(name, code, type, data) {
  const payload = type === "blob" ? join(uint(data.length), data) : data;
  return join(uint(name.length), utf16(name), ascii(code + type), payload);
}

export function dmgDSStore() {
  const window = plist({
    WindowBounds: "{{160, 120}, {720, 456}}",
    ShowStatusBar: false, ShowTabView: false, ShowToolbar: false, ShowPathbar: false,
    ShowSidebar: false, ContainerShowSidebar: false, PreviewPaneVisibility: false,
  });
  // Same keys and types as dmgbuild's icvp.
  const icons = plist({
    viewOptionsVersion: 1, arrangeBy: "none", iconSize: real(116), textSize: real(13),
    labelOnBottom: true, showItemInfo: false, showIconPreview: false,
    gridSpacing: real(100), gridOffsetX: real(0), gridOffsetY: real(0),
    scrollPositionX: real(0), scrollPositionY: real(0),
    backgroundColorRed: real(1), backgroundColorGreen: real(1), backgroundColorBlue: real(1),
    backgroundType: 2, backgroundImageAlias: backgroundAlias(),
  });
  const location = (x) => join(uint(x), uint(196), uint(0xffffffff), uint(0xffff0000));
  // Case-insensitive filename order, then FourCC order within each name.
  const rows = [
    entry(".", "bwsp", "blob", window),
    entry(".", "icvl", "type", ascii("icnv")),
    entry(".", "icvp", "blob", icons),
    entry(".", "vSrn", "long", uint(1)),
    entry("ADE.app", "Iloc", "blob", location(176)),
    entry("Applications", "Iloc", "blob", location(544)),
  ];
  const page = join(uint(0), uint(rows.length), ...rows);
  if (page.length > 4096) throw new Error("DMG Finder settings exceed one page");

  // Bud1 addresses are relative to byte 4. The header and DSDB use 32
  // bytes each, the allocator occupies 2048..4095 and the leaf 4096..8191.
  const file = Buffer.alloc(8196);
  const free = Array.from({ length: 32 }, (_, power) =>
    (power >= 6 && power <= 10) || (power >= 13 && power <= 30)
      ? join(uint(1), uint(2 ** power))
      : uint(0));
  const allocator = join(
    uint(3), uint(0),
    // Three block addresses, low five bits encode log2(block size).
    uint(2048 | 11), uint(32 | 5), uint(4096 | 12), Buffer.alloc(253 * 4),
    uint(1), Buffer.of(4), ascii("DSDB"), uint(1),
    ...free,
  );
  if (allocator.length > 2048) throw new Error("DMG Finder allocator exceeds its block");
  // The size is the allocator block's (2048), as Finder and ds_store's flush write it.
  join(uint(1), ascii("Bud1"), uint(2048), uint(2048), uint(2048),
    Buffer.from("0000100c000000870000200b00000000", "hex")).copy(file);
  // Tree root block, levels, records, nodes, page size. One leaf and no
  // internal node is levels 0 (Finder's own one-leaf stores say 0).
  join(uint(2), uint(0), uint(rows.length), uint(1), uint(4096)).copy(file, 4 + 32);
  allocator.copy(file, 4 + 2048);
  page.copy(file, 4 + 4096);
  return file;
}

// ---------------------------------------------------------------------------
// Self-check: re-read a store the way Finder does and refuse anything it would
// reject (the blank white window with the icons in the wrong places). Pure
// Node, no Finder; throws with the first problem found.

function readBplist(data, fail) {
  if (data.length < 40 || data.toString("ascii", 0, 8) !== "bplist00") fail("a Finder property list has no bplist00 header");
  const trailer = data.subarray(data.length - 32);
  const offsetSize = trailer[6];
  const refSize = trailer[7];
  const count = Number(trailer.readBigUInt64BE(8));
  const top = Number(trailer.readBigUInt64BE(16));
  const tableAt = Number(trailer.readBigUInt64BE(24));
  if (!offsetSize || !refSize || top >= count || tableAt + count * offsetSize > data.length - 32) fail("a Finder property list has a broken trailer");
  const offsetOf = (index) => data.readUIntBE(tableAt + index * offsetSize, offsetSize);
  const lengthAt = (at, low) => {
    if (low !== 15) return { length: low, start: at + 1 };
    const marker = data[at + 1];
    if ((marker & 0xf0) !== 0x10) fail("a Finder property list has a bad length");
    const width = 2 ** (marker & 0x0f);
    return { length: data.readUIntBE(at + 2, width), start: at + 2 + width };
  };
  const object = (index, depth = 0) => {
    if (index >= count || depth > 2) fail("a Finder property list has a bad reference");
    const at = offsetOf(index);
    if (at >= tableAt) fail("a Finder property list object is out of bounds");
    const marker = data[at];
    const kind = marker & 0xf0;
    const low = marker & 0x0f;
    if (marker === 0x08 || marker === 0x09) return marker === 0x09;
    if (kind === 0x10) return data.readUIntBE(at + 1, 2 ** low);
    if (marker === 0x23) return { real: data.readDoubleBE(at + 1) };
    if (kind === 0x40 || kind === 0x50) {
      const { length, start } = lengthAt(at, low);
      if (start + length > tableAt) fail("a Finder property list string runs past its objects");
      const bytes = data.subarray(start, start + length);
      return kind === 0x40 ? Buffer.from(bytes) : bytes.toString("ascii");
    }
    if (kind === 0xd0) {
      const { length, start } = lengthAt(at, low);
      const result = {};
      for (let i = 0; i < length; i += 1) {
        const key = object(data.readUIntBE(start + i * refSize, refSize), depth + 1);
        if (typeof key !== "string") fail("a Finder property list key is not a string");
        result[key] = object(data.readUIntBE(start + (length + i) * refSize, refSize), depth + 1);
      }
      return result;
    }
    return fail(`a Finder property list has an unsupported object (0x${marker.toString(16)})`);
  };
  const root = object(top);
  if (!root || typeof root !== "object" || Buffer.isBuffer(root)) fail("a Finder property list root is not a dictionary");
  return root;
}

function verifyAlias(alias, fail) {
  if (alias.length < 150 + 4 || alias.readUInt16BE(4) !== alias.length) fail("the background alias length is wrong");
  if (alias.readUInt16BE(6) !== 2 || alias.readUInt16BE(8) !== 0) fail("the background alias is not a version 2 file alias");
  const [folder, file] = backgroundPath.split("/");
  if (alias.toString("ascii", 11, 11 + alias[10]) !== volumeName) fail("the background alias names the wrong volume");
  if (alias.toString("ascii", 51, 51 + alias[50]) !== file) fail("the background alias names the wrong file");
  if (alias.toString("ascii", 42, 44) !== "H+") fail("the background alias names the wrong file system");
  const tags = new Map();
  let p = 150;
  for (;;) {
    if (p + 4 > alias.length) fail("the background alias tags have no end marker");
    const id = alias.readInt16BE(p);
    const length = alias.readUInt16BE(p + 2);
    if (id === -1) {
      if (length !== 0 || p + 4 !== alias.length) fail("the background alias has bytes after its end marker");
      break;
    }
    const end = p + 4 + length;
    if (end > alias.length) fail(`the background alias tag ${id} runs past the record`);
    tags.set(id, alias.subarray(p + 4, end));
    p = end + (length % 2);
  }
  const text = (id) => tags.get(id)?.toString("ascii");
  if (text(0) !== folder) fail("the background alias folder name is wrong");
  if (text(2) !== carbonPath()) fail("the background alias Carbon path is not mac_alias's form");
  if (text(18) !== `/${backgroundPath}`) fail("the background alias path is wrong");
  if (text(19) !== `/Volumes/${volumeName}`) fail("the background alias mount point is wrong");
  const unicodeName = tags.get(14);
  if (!unicodeName || unicodeName.readUInt16BE(0) !== file.length || !unicodeName.subarray(2).equals(utf16(file))) fail("the background alias Unicode file name is wrong");
}

export function verifyDmgDSStore(buf) {
  const fail = (why) => { throw new Error(`[release:mac] DMG .DS_Store is invalid: ${why}`); };
  if (!Buffer.isBuffer(buf) || buf.length < 36) fail("too short");
  if (buf.readUInt32BE(0) !== 1 || buf.toString("ascii", 4, 8) !== "Bud1") fail("no Bud1 header");
  // Bud1 addresses count from byte 4.
  const at = (offset) => 4 + offset;
  const rootOffset = buf.readUInt32BE(8);
  const rootSize = buf.readUInt32BE(12);
  if (buf.readUInt32BE(16) !== rootOffset) fail("the header's two allocator offsets differ");
  if (at(rootOffset) + rootSize > buf.length) fail("the allocator block runs past the file");

  let p = at(rootOffset);
  const u32 = () => {
    if (p + 4 > at(rootOffset) + rootSize) fail("the allocator block is truncated");
    const value = buf.readUInt32BE(p);
    p += 4;
    return value;
  };
  const blockCount = u32();
  u32();
  if (blockCount === 0 || blockCount > 256) fail("the allocator lists no blocks");
  const blocks = [];
  for (let i = 0; i < 256; i += 1) {
    const address = u32();
    if (i < blockCount) blocks.push({ offset: address & ~0x1f, size: 2 ** (address & 0x1f) });
  }
  const used = [{ offset: 0, size: 32 }, ...blocks]; // the header holds the first 32 bytes
  for (const [index, block] of blocks.entries()) {
    if (block.size < 32 || block.offset % block.size !== 0) fail(`block ${index} is not buddy-aligned`);
    if (at(block.offset) + block.size > buf.length) fail(`block ${index} runs past the file`);
  }
  for (let i = 0; i < used.length; i += 1) {
    for (let j = i + 1; j < used.length; j += 1) {
      const a = used[i];
      const b = used[j];
      if (a.offset < b.offset + b.size && b.offset < a.offset + a.size) fail("two allocated blocks overlap");
    }
  }
  if (blocks[0].offset !== rootOffset || rootSize > blocks[0].size) fail("block 0 is not the allocator the header names");

  const tocCount = u32();
  const toc = {};
  for (let i = 0; i < tocCount; i += 1) {
    const length = buf[p];
    p += 1;
    toc[buf.toString("ascii", p, p + length)] = (p += length, u32());
  }
  if (!(toc.DSDB >= 1 && toc.DSDB < blockCount)) fail("no DSDB entry");
  for (let power = 0; power < 32; power += 1) {
    const count = u32();
    for (let i = 0; i < count; i += 1) {
      const offset = u32();
      const size = 2 ** power;
      if (offset % size !== 0) fail(`free block ${offset} is not buddy-aligned`);
      if (used.some((block) => offset < block.offset + block.size && block.offset < offset + size)) {
        fail(`free block ${offset} overlaps an allocated block`);
      }
    }
  }

  const dsdb = blocks[toc.DSDB];
  const [rootNode, levels, records, nodes, pageSize] = [0, 4, 8, 12, 16].map((k) => buf.readUInt32BE(at(dsdb.offset) + k));
  if (levels !== 0) fail(`DSDB levels is ${levels}; a one-leaf tree has 0`);
  if (nodes !== 1) fail(`DSDB counts ${nodes} nodes; this store is one leaf`);
  if (!(rootNode >= 1 && rootNode < blockCount) || rootNode === toc.DSDB) fail("DSDB names a bad root node");
  const leaf = blocks[rootNode];
  if (leaf.size !== pageSize) fail("the leaf block is not one page");

  p = at(leaf.offset);
  const leafEnd = p + leaf.size;
  const take = (length) => {
    if (p + length > leafEnd) fail("a record runs past the leaf");
    const bytes = buf.subarray(p, p + length);
    p += length;
    return bytes;
  };
  if (take(4).readUInt32BE(0) !== 0) fail("the root node is not a leaf");
  const rowCount = take(4).readUInt32BE(0);
  if (rowCount !== records) fail("DSDB's record count differs from the leaf's");
  const fixed = { long: 4, shor: 4, bool: 1, type: 4, comp: 8, dutc: 8 };
  const rows = [];
  for (let i = 0; i < rowCount; i += 1) {
    const nameLength = take(4).readUInt32BE(0);
    const name = Buffer.from(take(nameLength * 2)).swap16().toString("utf16le");
    const code = take(4).toString("ascii");
    const type = take(4).toString("ascii");
    let value;
    if (type === "blob") value = take(take(4).readUInt32BE(0));
    else if (type === "ustr") value = take(take(4).readUInt32BE(0) * 2);
    else if (fixed[type]) value = take(fixed[type]);
    else fail(`record ${name} ${code} has unknown type ${type}`);
    rows.push({ name, code, type, value });
  }
  for (let i = 1; i < rows.length; i += 1) {
    const a = rows[i - 1];
    const b = rows[i];
    const order = a.name.toLowerCase().localeCompare(b.name.toLowerCase(), "en") || (a.code < b.code ? -1 : a.code > b.code ? 1 : 0);
    if (order >= 0) fail(`records are out of order at ${b.name} ${b.code}`);
  }
  const row = (name, code, type) => {
    const found = rows.find((r) => r.name === name && r.code === code);
    if (!found || found.type !== type) fail(`missing ${name} ${code} (${type})`);
    return found.value;
  };

  const window = readBplist(row(".", "bwsp", "blob"), fail);
  if (!/^\{\{-?\d+, -?\d+\}, \{\d+, \d+\}\}$/.test(window.WindowBounds ?? "")) fail("bwsp has no WindowBounds");
  const icons = readBplist(row(".", "icvp", "blob"), fail);
  if (icons.backgroundType !== 2) fail("icvp does not use a background picture");
  if (!Buffer.isBuffer(icons.backgroundImageAlias)) fail("icvp has no background alias");
  for (const key of ["iconSize", "textSize", "gridSpacing"]) {
    if (!(icons[key]?.real > 0)) fail(`icvp ${key} is not a positive real`);
  }
  verifyAlias(icons.backgroundImageAlias, fail);
  if (row(".", "icvl", "type").toString("ascii") !== "icnv") fail("the window does not open in icon view");
  if (row(".", "vSrn", "long").readUInt32BE(0) !== 1) fail("vSrn is not 1");
  const place = (name) => {
    const value = row(name, "Iloc", "blob");
    if (value.length !== 16) fail(`${name}'s Iloc is not 16 bytes`);
    return { x: value.readUInt32BE(0), y: value.readUInt32BE(4) };
  };
  const app = place("ADE.app");
  const applications = place("Applications");
  if (!(app.x < applications.x) || app.y !== applications.y) fail("ADE.app must sit left of Applications on one row");
  return { records: rows.length, levels, bytes: buf.length };
}
