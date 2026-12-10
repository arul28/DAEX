/**
 * Binary-safe structured value codec and wire types for one-time `file://` ->
 * `daex-ui://app/` storage migration.
 *
 * Electron's IPC structured clone cannot transfer DOM `Blob` or `File` objects
 * directly across processes (`Error: An object could not be cloned`). Encoding
 * every IndexedDB value into a tagged JSON-safe tree guarantees bit-for-bit
 * round-trip fidelity for `heldChatAttachments`, `ade-scenes` (`Blob` images),
 * `ade-scene-copies` (`Blob` resized copies), `daex-cloud-transcript-cache`,
 * and any other IndexedDB store without touching legacy storage on disk.
 */

export const KNOWN_LEGACY_INDEXEDDB_NAMES = [
  "daex-held-chat-attachments",
  "ade-scenes",
  "ade-scene-copies",
  "daex-cloud-transcript-cache",
] as const;

export const ORIGIN_MIGRATE_MODE_ARGV_PREFIX = "--daex-origin-migrate-mode=";
export const ORIGIN_MIGRATE_RUN_ARGV_PREFIX = "--daex-origin-migrate-run=";

export function originMigrateChannels(runId: string) {
  const prefix = `daex:origin-migrate:${runId}`;
  return {
    exportLocalStorage: `${prefix}:export-local-storage`,
    exportDbMeta: `${prefix}:export-db-meta`,
    exportStoreChunk: `${prefix}:export-store-chunk`,
    exportDone: `${prefix}:export-done`,
    importGetPlan: `${prefix}:import-get-plan`,
    importGetChunk: `${prefix}:import-get-chunk`,
    importDone: `${prefix}:import-done`,
    reportError: `${prefix}:report-error`,
  } as const;
}

export type SerializedIdbIndexSchema = {
  name: string;
  keyPath: string | string[];
  unique: boolean;
  multiEntry: boolean;
};

export type SerializedIdbStoreSchema = {
  name: string;
  keyPath: string | string[] | null;
  autoIncrement: boolean;
  indexes: SerializedIdbIndexSchema[];
};

export type SerializedIdbDatabaseMeta = {
  name: string;
  version: number;
  stores: SerializedIdbStoreSchema[];
};

export type SerializedIdbRecord = {
  key: EncodedStructuredValue;
  value: EncodedStructuredValue;
};

export type OriginMigrateImportPlan = {
  localStorageEntries: Array<[string, string]>;
  databases: Array<
    SerializedIdbDatabaseMeta & {
      storeChunkCounts: Record<string, number>;
      storeRecordCounts: Record<string, number>;
    }
  >;
};

const CODEC_TAG = "__daexCodecType";
const MAX_CODEC_DEPTH = 64;

export type EncodedStructuredValue =
  | null
  | boolean
  | number
  | string
  | EncodedStructuredValue[]
  | { [key: string]: EncodedStructuredValue };

const TYPED_ARRAY_CONSTRUCTORS: Record<
  string,
  new (buffer: ArrayBuffer, byteOffset?: number, length?: number) => ArrayBufferView
> = {
  Int8Array,
  Uint8Array,
  Uint8ClampedArray,
  Int16Array,
  Uint16Array,
  Int32Array,
  Uint32Array,
  Float32Array,
  Float64Array,
  ...(typeof BigInt64Array !== "undefined" ? { BigInt64Array } : {}),
  ...(typeof BigUint64Array !== "undefined" ? { BigUint64Array } : {}),
  DataView,
};

/** Encodes bytes to base64 in 32 KiB chunks so large Blobs never overflow the call stack. */
export function bytesToBase64(bytes: Uint8Array): string {
  if (typeof Buffer !== "undefined") {
    return Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString("base64");
  }
  const chunkSize = 0x8000;
  const parts: string[] = [];
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    const slice = bytes.subarray(offset, Math.min(offset + chunkSize, bytes.length));
    let binary = "";
    for (let i = 0; i < slice.length; i += 1) {
      binary += String.fromCharCode(slice[i]);
    }
    parts.push(binary);
  }
  return btoa(parts.join(""));
}

/** Decodes base64 to an exact-sized `Uint8Array` backed by a fresh `ArrayBuffer`. */
export function base64ToBytes(base64: string): Uint8Array {
  if (typeof Buffer !== "undefined") {
    const buf = Buffer.from(base64, "base64");
    const copy = new Uint8Array(buf.byteLength);
    copy.set(buf);
    return copy;
  }
  const binary = atob(base64);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function isBlobLike(value: unknown): value is Blob {
  return (
    typeof Blob !== "undefined"
    && value instanceof Blob
  );
}

function isFileLike(value: unknown): value is File {
  return (
    typeof File !== "undefined"
    && value instanceof File
  );
}

/**
 * Recursively encodes a JS / IndexedDB value into a JSON- and IPC-safe tagged
 * tree. Preserves `Blob`, `File`, `ArrayBuffer`, typed arrays, `DataView`,
 * `Date`, `RegExp`, `Map`, `Set`, `BigInt`, `undefined`, special numbers, and
 * plain objects/arrays bit-for-bit.
 */
export async function encodeStructuredValue(
  value: unknown,
  depth = 0,
): Promise<EncodedStructuredValue> {
  if (depth > MAX_CODEC_DEPTH) {
    throw new Error("Origin storage codec exceeded maximum nesting depth.");
  }
  if (value === null) return null;
  if (value === undefined) return { [CODEC_TAG]: "undefined" };

  const primitiveType = typeof value;
  if (primitiveType === "boolean" || primitiveType === "string") {
    return value as boolean | string;
  }
  if (primitiveType === "number") {
    const num = value as number;
    if (Number.isNaN(num)) return { [CODEC_TAG]: "number", special: "NaN" };
    if (num === Infinity) return { [CODEC_TAG]: "number", special: "Infinity" };
    if (num === -Infinity) return { [CODEC_TAG]: "number", special: "-Infinity" };
    if (Object.is(num, -0)) return { [CODEC_TAG]: "number", special: "-0" };
    return num;
  }
  if (primitiveType === "bigint") {
    return { [CODEC_TAG]: "bigint", value: (value as bigint).toString() };
  }

  if (isFileLike(value)) {
    const bytes = new Uint8Array(await value.arrayBuffer());
    return {
      [CODEC_TAG]: "File",
      name: value.name,
      type: value.type,
      lastModified: value.lastModified,
      base64: bytesToBase64(bytes),
    };
  }
  if (isBlobLike(value)) {
    const bytes = new Uint8Array(await value.arrayBuffer());
    return {
      [CODEC_TAG]: "Blob",
      type: value.type,
      base64: bytesToBase64(bytes),
    };
  }
  if (value instanceof ArrayBuffer) {
    return {
      [CODEC_TAG]: "ArrayBuffer",
      base64: bytesToBase64(new Uint8Array(value)),
    };
  }
  if (ArrayBuffer.isView(value)) {
    const ctorName = value.constructor?.name || "Uint8Array";
    const bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
    return {
      [CODEC_TAG]: "TypedArray",
      ctor: ctorName in TYPED_ARRAY_CONSTRUCTORS ? ctorName : "Uint8Array",
      base64: bytesToBase64(bytes),
    };
  }
  if (value instanceof Date) {
    const time = value.getTime();
    return { [CODEC_TAG]: "Date", time: Number.isNaN(time) ? null : time };
  }
  if (value instanceof RegExp) {
    return { [CODEC_TAG]: "RegExp", source: value.source, flags: value.flags };
  }
  if (value instanceof Map) {
    const entries: EncodedStructuredValue[] = [];
    for (const [k, v] of value.entries()) {
      entries.push([
        await encodeStructuredValue(k, depth + 1),
        await encodeStructuredValue(v, depth + 1),
      ]);
    }
    return { [CODEC_TAG]: "Map", entries };
  }
  if (value instanceof Set) {
    const values: EncodedStructuredValue[] = [];
    for (const item of value.values()) {
      values.push(await encodeStructuredValue(item, depth + 1));
    }
    return { [CODEC_TAG]: "Set", values };
  }
  if (Array.isArray(value)) {
    const encoded: EncodedStructuredValue[] = [];
    for (const item of value) {
      encoded.push(await encodeStructuredValue(item, depth + 1));
    }
    return encoded;
  }

  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record);
    if (Object.prototype.hasOwnProperty.call(record, CODEC_TAG)) {
      const entries: EncodedStructuredValue[] = [];
      for (const key of keys) {
        entries.push([key, await encodeStructuredValue(record[key], depth + 1)]);
      }
      return { [CODEC_TAG]: "escaped-object", entries };
    }
    const out: { [key: string]: EncodedStructuredValue } = {};
    for (const key of keys) {
      out[key] = await encodeStructuredValue(record[key], depth + 1);
    }
    return out;
  }

  return null;
}

/** Reconstructs the original JS / IndexedDB value from an encoded tree. */
export function decodeStructuredValue(
  encoded: EncodedStructuredValue,
  depth = 0,
): unknown {
  if (depth > MAX_CODEC_DEPTH) {
    throw new Error("Origin storage codec exceeded maximum nesting depth.");
  }
  if (encoded === null || typeof encoded !== "object") {
    return encoded;
  }
  if (Array.isArray(encoded)) {
    return encoded.map((item) => decodeStructuredValue(item, depth + 1));
  }

  const record = encoded as Record<string, EncodedStructuredValue>;
  const tag = record[CODEC_TAG];
  if (typeof tag === "string") {
    switch (tag) {
      case "undefined":
        return undefined;
      case "number": {
        const special = record.special;
        if (special === "NaN") return Number.NaN;
        if (special === "Infinity") return Number.POSITIVE_INFINITY;
        if (special === "-Infinity") return Number.NEGATIVE_INFINITY;
        if (special === "-0") return -0;
        return 0;
      }
      case "bigint":
        return BigInt(String(record.value ?? "0"));
      case "File": {
        const bytes = base64ToBytes(String(record.base64 ?? ""));
        const arrayBuf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
        const type = typeof record.type === "string" ? record.type : "";
        const name = typeof record.name === "string" ? record.name : "file";
        const lastModified = typeof record.lastModified === "number" ? record.lastModified : Date.now();
        if (typeof File !== "undefined") {
          return new File([arrayBuf], name, { type, lastModified });
        }
        return new Blob([arrayBuf], { type });
      }
      case "Blob": {
        const bytes = base64ToBytes(String(record.base64 ?? ""));
        const arrayBuf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
        const type = typeof record.type === "string" ? record.type : "";
        return new Blob([arrayBuf], { type });
      }
      case "ArrayBuffer": {
        const bytes = base64ToBytes(String(record.base64 ?? ""));
        return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
      }
      case "TypedArray": {
        const bytes = base64ToBytes(String(record.base64 ?? ""));
        const arrayBuf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
        const ctorName = typeof record.ctor === "string" ? record.ctor : "Uint8Array";
        const Ctor = TYPED_ARRAY_CONSTRUCTORS[ctorName] ?? Uint8Array;
        return new Ctor(arrayBuf);
      }
      case "Date":
        return new Date(record.time === null ? Number.NaN : typeof record.time === "number" ? record.time : 0);
      case "RegExp":
        return new RegExp(
          typeof record.source === "string" ? record.source : "",
          typeof record.flags === "string" ? record.flags : "",
        );
      case "Map": {
        const map = new Map<unknown, unknown>();
        const entries = Array.isArray(record.entries) ? record.entries : [];
        for (const pair of entries) {
          if (Array.isArray(pair) && pair.length === 2) {
            map.set(
              decodeStructuredValue(pair[0], depth + 1),
              decodeStructuredValue(pair[1], depth + 1),
            );
          }
        }
        return map;
      }
      case "Set": {
        const set = new Set<unknown>();
        const values = Array.isArray(record.values) ? record.values : [];
        for (const item of values) {
          set.add(decodeStructuredValue(item, depth + 1));
        }
        return set;
      }
      case "escaped-object": {
        const out: Record<string, unknown> = {};
        const entries = Array.isArray(record.entries) ? record.entries : [];
        for (const pair of entries) {
          if (Array.isArray(pair) && pair.length === 2 && typeof pair[0] === "string") {
            out[pair[0]] = decodeStructuredValue(pair[1], depth + 1);
          }
        }
        return out;
      }
      default:
        break;
    }
  }

  const out: Record<string, unknown> = {};
  for (const key of Object.keys(record)) {
    out[key] = decodeStructuredValue(record[key], depth + 1);
  }
  return out;
}
