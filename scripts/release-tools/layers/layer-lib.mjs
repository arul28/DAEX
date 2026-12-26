// Shared building blocks for DAEX's signed JS layers (release-time only, Node
// built-ins only, so a CI runner and a client need no external zstd or tar):
//
// - A deterministic POSIX ustar writer and a strict reader. Entries are sorted
//   by path, every header has mtime 0, uid/gid 0, mode 0644 and no owner names.
//   A path longer than ustar's 100+155 split gets a PAX `x` record. The reader
//   accepts only regular files (and directory or PAX records), and refuses
//   links, absolute paths, `..` and duplicate paths.
// - zstd archives and `--patch-from` style dictionary patches with
//   `node:zlib`. A patch records its `windowLog`; the decoder must pass it as
//   `ZSTD_d_windowLogMax`. hashLog/chainLog grow with the window, or zstd
//   indexes only part of a 50 MiB dictionary and the patch is 9x larger.
// - Ed25519 detached signatures over raw bytes, as base64 text (the format
//   `layerVerifier.ts` decodes), with the baked public keys read from
//   `apps/desktop/src/main/services/shared/layers/layerSigningKeys.ts`.
// - `layerSeqForVersion`: the monotonic `seq` every signed layer carries.

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

export const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..", "..");
export const LAYER_SIGNING_KEYS_FILE = "apps/desktop/src/main/services/shared/layers/layerSigningKeys.ts";

const BLOCK = 512;
const ZERO_BLOCK = Buffer.alloc(BLOCK);

export function sha256Hex(bytes) {
  return crypto.createHash("sha256").update(bytes).digest("hex");
}

/** Forward-slash relative path with no empty, `.` or `..` segment; null when unsafe. */
export function safeRelativePath(relPath) {
  // No control characters: a newline would also break a PAX path record.
  if (typeof relPath !== "string" || !relPath || /[\u0000-\u001f\u007f]/.test(relPath) || relPath.includes("\\")) return null;
  if (relPath.startsWith("/") || /^[A-Za-z]:/.test(relPath)) return null;
  const parts = relPath.split("/");
  if (parts.some((part) => !part || part === "." || part === "..")) return null;
  return parts.join("/");
}

function writeOctal(header, offset, length, value) {
  const text = value.toString(8).padStart(length - 1, "0");
  if (text.length > length - 1) throw new Error(`tar field overflow (${value})`);
  header.write(`${text}\0`, offset, length, "ascii");
}

function splitUstarName(name) {
  const bytes = Buffer.byteLength(name);
  if (bytes <= 100) return { name, prefix: "" };
  for (let index = name.indexOf("/"); index !== -1; index = name.indexOf("/", index + 1)) {
    const prefix = name.slice(0, index);
    const rest = name.slice(index + 1);
    if (Buffer.byteLength(prefix) <= 155 && Buffer.byteLength(rest) <= 100 && rest) return { name: rest, prefix };
  }
  return null;
}

function tarHeader({ name, prefix = "", size, type = "0" }) {
  const header = Buffer.alloc(BLOCK);
  header.write(name, 0, 100, "utf8");
  writeOctal(header, 100, 8, 0o644);
  writeOctal(header, 108, 8, 0);
  writeOctal(header, 116, 8, 0);
  writeOctal(header, 124, 12, size);
  writeOctal(header, 136, 12, 0);
  header.fill(0x20, 148, 156);
  header.write(type, 156, 1, "ascii");
  header.write("ustar\0", 257, 6, "ascii");
  header.write("00", 263, 2, "ascii");
  header.write(prefix, 345, 155, "utf8");
  let sum = 0;
  for (const byte of header) sum += byte;
  header.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, 8, "ascii");
  return header;
}

function padding(size) {
  const rest = size % BLOCK;
  return rest === 0 ? Buffer.alloc(0) : Buffer.alloc(BLOCK - rest);
}

function paxRecord(key, value) {
  const body = ` ${key}=${value}\n`;
  let length = Buffer.byteLength(body) + 1;
  while (String(length).length + Buffer.byteLength(body) !== length) length = String(length).length + Buffer.byteLength(body);
  return `${length}${body}`;
}

/** Deterministic ustar bytes for `[{ path, bytes }]`, sorted by path. */
export function packTar(entries) {
  const sorted = [...entries].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  const chunks = [];
  const seen = new Set();
  for (const entry of sorted) {
    const relPath = safeRelativePath(entry.path);
    if (!relPath) throw new Error(`Unsafe tar path: ${entry.path}`);
    if (seen.has(relPath)) throw new Error(`Duplicate tar path: ${relPath}`);
    seen.add(relPath);
    const split = splitUstarName(relPath);
    if (split) {
      chunks.push(tarHeader({ ...split, size: entry.bytes.length }));
    } else {
      const pax = Buffer.from(paxRecord("path", relPath), "utf8");
      chunks.push(tarHeader({ name: "PaxHeader", size: pax.length, type: "x" }), pax, padding(pax.length));
      chunks.push(tarHeader({ name: relPath.slice(-99), size: entry.bytes.length }));
    }
    chunks.push(entry.bytes, padding(entry.bytes.length));
  }
  chunks.push(ZERO_BLOCK, ZERO_BLOCK);
  return Buffer.concat(chunks);
}

function readString(buffer, offset, length) {
  const slice = buffer.subarray(offset, offset + length);
  const end = slice.indexOf(0);
  return slice.subarray(0, end === -1 ? slice.length : end).toString("utf8");
}

function readOctal(buffer, offset, length) {
  const text = readString(buffer, offset, length).trim();
  if (!/^[0-7]*$/.test(text)) throw new Error("Invalid tar octal field");
  return text ? Number.parseInt(text, 8) : 0;
}

/** Regular-file entries of a ustar archive as `[{ path, bytes }]`; throws on anything unsafe. */
export function unpackTar(tar) {
  const files = [];
  const seen = new Set();
  let offset = 0;
  let paxPath = null;
  while (offset + BLOCK <= tar.length) {
    const header = tar.subarray(offset, offset + BLOCK);
    if (header.equals(ZERO_BLOCK)) break;
    let sum = 0;
    for (let index = 0; index < BLOCK; index += 1) sum += index >= 148 && index < 156 ? 0x20 : header[index];
    if (sum !== readOctal(header, 148, 8)) throw new Error(`Tar header checksum mismatch at ${offset}`);
    const size = readOctal(header, 124, 12);
    const type = String.fromCharCode(header[156] || 0x30);
    const dataStart = offset + BLOCK;
    const dataEnd = dataStart + size;
    if (dataEnd > tar.length) throw new Error("Tar entry runs past the end of the archive");
    const data = tar.subarray(dataStart, dataEnd);
    offset = dataStart + Math.ceil(size / BLOCK) * BLOCK;
    if (type === "x") {
      const match = /(?:^|\n)\d+ path=([^\n]*)\n/.exec(data.toString("utf8"));
      paxPath = match ? match[1] : null;
      continue;
    }
    const prefix = readString(header, 345, 155);
    const name = paxPath ?? (prefix ? `${prefix}/${readString(header, 0, 100)}` : readString(header, 0, 100));
    paxPath = null;
    if (type === "5") continue;
    if (type !== "0") throw new Error(`Refusing tar entry type '${type}' for ${name}`);
    const relPath = safeRelativePath(name);
    if (!relPath) throw new Error(`Refusing unsafe tar path: ${name}`);
    if (seen.has(relPath)) throw new Error(`Duplicate tar path: ${relPath}`);
    seen.add(relPath);
    files.push({ path: relPath, bytes: Buffer.from(data) });
  }
  return files;
}

/* ---------------------------------- zstd ---------------------------------- */

const Z = zlib.constants;
export const ARCHIVE_ZSTD_LEVEL = 19;

/** Smallest windowLog (20..30) whose window holds both the base and the new tar. */
export function patchWindowLog(baseBytes, nextBytes) {
  const needed = Math.ceil(Math.log2(Math.max(1, baseBytes + nextBytes)));
  return Math.min(30, Math.max(20, needed));
}

export function zstdArchive(bytes) {
  const windowLog = Math.min(30, Math.max(20, Math.ceil(Math.log2(Math.max(1, bytes.length)))));
  return zlib.zstdCompressSync(bytes, {
    params: {
      [Z.ZSTD_c_compressionLevel]: ARCHIVE_ZSTD_LEVEL,
      [Z.ZSTD_c_windowLog]: Math.min(windowLog, 27),
      [Z.ZSTD_c_checksumFlag]: 1,
    },
  });
}

export function zstdUnarchive(bytes) {
  return zlib.zstdDecompressSync(bytes, { params: { [Z.ZSTD_d_windowLogMax]: 27 } });
}

/** `zstd --patch-from=base` equivalent: the new tar compressed against the base tar as a raw-content dictionary. */
export function zstdPatch(baseTar, nextTar) {
  const windowLog = patchWindowLog(baseTar.length, nextTar.length);
  const bytes = zlib.zstdCompressSync(nextTar, {
    dictionary: baseTar,
    params: {
      [Z.ZSTD_c_compressionLevel]: ARCHIVE_ZSTD_LEVEL,
      [Z.ZSTD_c_windowLog]: windowLog,
      [Z.ZSTD_c_hashLog]: Math.min(30, windowLog - 1),
      [Z.ZSTD_c_chainLog]: Math.min(30, windowLog),
      [Z.ZSTD_c_enableLongDistanceMatching]: 1,
      [Z.ZSTD_c_checksumFlag]: 1,
    },
  });
  return { bytes, windowLog };
}

/** Same codec and framing on the release thread and its compression worker. */
export function compressLayer({ tar, base }) {
  return base ? zstdPatch(base, tar) : { bytes: zstdArchive(tar) };
}

export function zstdApplyPatch(baseTar, patch, windowLog) {
  return zlib.zstdDecompressSync(patch, {
    dictionary: baseTar,
    params: { [Z.ZSTD_d_windowLogMax]: windowLog },
  });
}

/* --------------------------------- signing -------------------------------- */

/** `{ activeKeyId, active, nextKeyId, next }` as baked into the shell. */
export function readBakedSigningKeys(root = repoRoot) {
  const source = fs.readFileSync(path.join(root, LAYER_SIGNING_KEYS_FILE), "utf8");
  const field = (name) => {
    const match = new RegExp(`\\b${name}:\\s*"([^"]+)"`).exec(source);
    if (!match) throw new Error(`${LAYER_SIGNING_KEYS_FILE}: cannot read ${name}.`);
    return match[1];
  };
  return { activeKeyId: field("activeKeyId"), active: field("active"), nextKeyId: field("nextKeyId"), next: field("next") };
}

/** The baked public key a `keyId` names (active or next), else null. */
export function publicKeyForKeyId(keys, keyId) {
  if (keyId === keys.activeKeyId) return keys.active;
  if (keyId === keys.nextKeyId) return keys.next;
  return null;
}

export function publicKeyFromBase64Spki(base64) {
  return crypto.createPublicKey({ key: Buffer.from(base64, "base64"), format: "der", type: "spki" });
}

function spkiBase64(keyObject) {
  return keyObject.export({ format: "der", type: "spki" }).toString("base64");
}

/**
 * The Ed25519 private key from a PKCS8 PEM, refused unless its public half is
 * the baked `expectedPublicKey`: a release must never sign with a key the
 * shipped shells cannot verify.
 */
export function loadSigningKey(pem, expectedPublicKey) {
  const privateKey = crypto.createPrivateKey({ key: pem, format: "pem" });
  if (privateKey.asymmetricKeyType !== "ed25519") throw new Error("Layer signing key must be Ed25519.");
  const derived = spkiBase64(crypto.createPublicKey(privateKey));
  if (derived !== expectedPublicKey) {
    throw new Error("Layer signing key does not match the baked public key; refusing to sign.");
  }
  return privateKey;
}

/** Base64 detached Ed25519 signature over the exact bytes. */
export function signBytes(bytes, privateKey) {
  return crypto.sign(null, bytes, privateKey).toString("base64");
}

export function verifySignature(bytes, signatureText, publicKeyBase64) {
  const text = String(signatureText).trim();
  const signature = /^[0-9a-fA-F]{128}$/.test(text) ? Buffer.from(text, "hex") : Buffer.from(text, "base64");
  if (signature.length !== 64) return false;
  try {
    return crypto.verify(null, bytes, publicKeyFromBase64Spki(publicKeyBase64), signature);
  } catch {
    return false;
  }
}

/* ----------------------------------- seq ---------------------------------- */

const SEQ_VERSION = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/;

/**
 * Monotonic layer `seq` from the release version, so it orders exactly like
 * the releases: `((major*1000 + minor)*1000 + patch)*1000 + n`, where n is the
 * beta number (`-beta.N`, previews `-beta.0.preview.R` count as 0) and 999 for
 * a stable release. 1.2.145-beta.1 is 1002145001; 1.2.145 is 1002145999, above
 * every 1.2.145 beta and below 1.2.146-beta.1. `build-signed-layers.mjs`
 * checks every published layer release against this rule (assertSeqHistory).
 */
// Mirrored by layerSeqForShellVersion in apps/desktop/src/main/services/shared/layers/layerStore.ts; keep in sync.
export function layerSeqForVersion(version) {
  const match = SEQ_VERSION.exec(String(version ?? "").trim().replace(/^v/, ""));
  if (!match) throw new Error(`Cannot derive a layer seq from version ${version}.`);
  const [major, minor, patch] = [match[1], match[2], match[3]].map(Number);
  if (minor > 999 || patch > 999) throw new Error(`Version ${version} is outside the layer seq range.`);
  let n = 999;
  if (match[4] !== undefined) {
    const beta = /^beta\.(\d+)(?:\.preview\.\d+)?$/.exec(match[4]);
    if (!beta) throw new Error(`Only -beta.N prerelease versions get a layer seq, not ${version}.`);
    n = Number(beta[1]);
    if (n >= 999) throw new Error(`Beta number in ${version} is outside the layer seq range.`);
  }
  const seq = ((major * 1000 + minor) * 1000 + patch) * 1000 + n;
  if (!Number.isSafeInteger(seq) || seq < 1) throw new Error(`Layer seq for ${version} is not a safe positive integer.`);
  return seq;
}

/* --------------------------------- asar ----------------------------------- */

/**
 * Reads files out of an Electron `app.asar` (header pickle + JSON index +
 * concatenated data). `unpacked` entries live in `<asar>.unpacked/`.
 */
export function openAsar(asarPath) {
  const readExactly = (fd, length, position) => {
    const out = Buffer.alloc(length);
    let done = 0;
    while (done < length) {
      const read = fs.readSync(fd, out, done, length - done, position + done);
      if (read === 0) throw new Error(`${asarPath} ends early (wanted ${length} bytes at ${position}).`);
      done += read;
    }
    return out;
  };
  const fd = fs.openSync(asarPath, "r");
  try {
    const sizeBuf = readExactly(fd, 8, 0);
    const headerPickleSize = sizeBuf.readUInt32LE(4);
    const headerBuf = readExactly(fd, headerPickleSize, 8);
    const jsonLength = headerBuf.readUInt32LE(4);
    const header = JSON.parse(headerBuf.subarray(8, 8 + jsonLength).toString("utf8"));
    const dataOffset = 8 + headerPickleSize;
    const lookup = (relPath) => {
      let node = header;
      for (const part of relPath.split("/")) {
        node = node?.files?.[part];
        if (!node) return null;
      }
      return node.files ? null : node;
    };
    return {
      readFile(relPath) {
        const node = lookup(relPath);
        if (!node) return null;
        if (node.unpacked) {
          const unpackedPath = path.join(`${asarPath}.unpacked`, ...relPath.split("/"));
          return fs.existsSync(unpackedPath) ? fs.readFileSync(unpackedPath) : null;
        }
        const handle = fs.openSync(asarPath, "r");
        try {
          return readExactly(handle, node.size, dataOffset + Number(node.offset));
        } finally {
          fs.closeSync(handle);
        }
      },
    };
  } finally {
    fs.closeSync(fd);
  }
}
