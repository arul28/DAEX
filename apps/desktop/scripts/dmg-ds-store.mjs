// Finder's root window on the read-only DAEX volume. This is a fixed, one-leaf
// Bud1 store, not a general filesystem writer. All offsets and integers are BE.
// Format references: https://github.com/al45tair/ds_store (buddy, store)
// and https://github.com/al45tair/mac_alias (v2 Alias records).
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
  header.writeUInt16BE(5, 44); // removable disk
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
    tag(2, ascii(`${volumeName}:${folder}:\0${file}`)),
    tag(14, join(short(file.length), utf16(file))),
    tag(15, join(short(volumeName.length), utf16(volumeName))),
    tag(18, ascii(`/${backgroundPath}`)),
    tag(19, ascii(`/Volumes/${volumeName}`)),
    short(0xffff), short(0),
  );
  record.writeUInt16BE(record.length, 4);
  return record;
}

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
  const icons = plist({
    viewOptionsVersion: 1, arrangeBy: "none", iconSize: 116, textSize: 13,
    labelOnBottom: true, showItemInfo: false, showIconPreview: false,
    gridSpacing: 100, gridOffsetX: 0, gridOffsetY: 0, scrollPositionX: 0, scrollPositionY: 0,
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
  join(uint(1), ascii("Bud1"), uint(2048), uint(allocator.length), uint(2048),
    Buffer.from("0000100c000000870000200b00000000", "hex")).copy(file);
  // Tree root block, levels, records, nodes, page size.
  join(uint(2), uint(1), uint(rows.length), uint(1), uint(4096)).copy(file, 4 + 32);
  allocator.copy(file, 4 + 2048);
  page.copy(file, 4 + 4096);
  return file;
}
