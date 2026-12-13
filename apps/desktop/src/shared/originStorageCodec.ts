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
export const ORIGIN_MIGRATION_PENDING_ARGV = "--daex-origin-migration-pending=1";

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
    heartbeat: `${prefix}:heartbeat`,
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

export type OriginMigrateStorePlan = SerializedIdbStoreSchema & {
  chunkCount: number;
  recordCount: number;
};

export type OriginMigrateImportPlan = {
  localStorageEntries: Array<[string, string]>;
  databases: Array<{
    name: string;
    version: number;
    stores: OriginMigrateStorePlan[];
  }>;
};

const CODEC_TAG = "__daexCodecType";
const MAX_CODEC_DEPTH = 64;
const MAX_CODEC_OBJECTS = 250_000;

export type EncodedStructuredValue =
  | null
  | boolean
  | number
  | string
  | EncodedStructuredValue[]
  | { [key: string]: EncodedStructuredValue };

type TypedArrayCtor =
  | Int8ArrayConstructor
  | Uint8ArrayConstructor
  | Uint8ClampedArrayConstructor
  | Int16ArrayConstructor
  | Uint16ArrayConstructor
  | Int32ArrayConstructor
  | Uint32ArrayConstructor
  | Float32ArrayConstructor
  | Float64ArrayConstructor
  | BigInt64ArrayConstructor
  | BigUint64ArrayConstructor;

const TYPED_ARRAY_CONSTRUCTORS: Record<string, TypedArrayCtor> = {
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
  return typeof Blob !== "undefined" && value instanceof Blob;
}

function isFileLike(value: unknown): value is File {
  return typeof File !== "undefined" && value instanceof File;
}

function hasSparseHoles(arr: unknown[]): boolean {
  for (let i = 0; i < arr.length; i += 1) {
    if (!Object.prototype.hasOwnProperty.call(arr, i)) return true;
  }
  return false;
}

function defineOwnDataProperty(target: Record<string, unknown>, key: string, value: unknown): void {
  Object.defineProperty(target, key, {
    value,
    writable: true,
    enumerable: true,
    configurable: true,
  });
}

type EncodeContext = {
  seen: Map<object, number>;
  nextId: number;
};

async function encodeNode(
  value: unknown,
  depth: number,
  ctx: EncodeContext,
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

  if (typeof value !== "object") {
    return null;
  }

  const existingId = ctx.seen.get(value);
  if (existingId !== undefined) {
    return { [CODEC_TAG]: "Ref", id: existingId };
  }
  if (ctx.nextId >= MAX_CODEC_OBJECTS) {
    throw new Error("Origin storage codec exceeded maximum object graph size.");
  }
  const id = ctx.nextId++;
  ctx.seen.set(value, id);

  if (isFileLike(value)) {
    const bytes = new Uint8Array(await value.arrayBuffer());
    return {
      [CODEC_TAG]: "File",
      id,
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
      id,
      type: value.type,
      base64: bytesToBase64(bytes),
    };
  }
  if (value instanceof ArrayBuffer) {
    return {
      [CODEC_TAG]: "ArrayBuffer",
      id,
      base64: bytesToBase64(new Uint8Array(value)),
    };
  }
  if (ArrayBuffer.isView(value)) {
    const encodedBuffer = await encodeNode(value.buffer, depth + 1, ctx);
    if (value instanceof DataView) {
      return {
        [CODEC_TAG]: "DataView",
        id,
        buffer: encodedBuffer,
        byteOffset: value.byteOffset,
        byteLength: value.byteLength,
      };
    }
    const ctorName = value.constructor?.name || "Uint8Array";
    return {
      [CODEC_TAG]: "TypedArray",
      id,
      ctor: ctorName in TYPED_ARRAY_CONSTRUCTORS ? ctorName : "Uint8Array",
      buffer: encodedBuffer,
      byteOffset: value.byteOffset,
      byteLength: value.byteLength,
    };
  }
  if (value instanceof Date) {
    const time = value.getTime();
    return { [CODEC_TAG]: "Date", id, time: Number.isNaN(time) ? null : time };
  }
  if (value instanceof RegExp) {
    return { [CODEC_TAG]: "RegExp", id, source: value.source, flags: value.flags };
  }
  if (value instanceof Map) {
    const entries: EncodedStructuredValue[] = [];
    for (const [k, v] of value.entries()) {
      entries.push([
        await encodeNode(k, depth + 1, ctx),
        await encodeNode(v, depth + 1, ctx),
      ]);
    }
    return { [CODEC_TAG]: "Map", id, entries };
  }
  if (value instanceof Set) {
    const values: EncodedStructuredValue[] = [];
    for (const item of value.values()) {
      values.push(await encodeNode(item, depth + 1, ctx));
    }
    return { [CODEC_TAG]: "Set", id, values };
  }
  if (Array.isArray(value)) {
    if (hasSparseHoles(value)) {
      const entries: EncodedStructuredValue[] = [];
      for (let i = 0; i < value.length; i += 1) {
        if (Object.prototype.hasOwnProperty.call(value, i)) {
          entries.push([i, await encodeNode(value[i], depth + 1, ctx)]);
        }
      }
      return { [CODEC_TAG]: "SparseArray", id, length: value.length, entries };
    }
    const items: EncodedStructuredValue[] = [];
    for (let i = 0; i < value.length; i += 1) {
      items.push(await encodeNode(value[i], depth + 1, ctx));
    }
    return { [CODEC_TAG]: "Array", id, items };
  }

  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  const entries: EncodedStructuredValue[] = [];
  for (const key of keys) {
    entries.push([key, await encodeNode(record[key], depth + 1, ctx)]);
  }
  return { [CODEC_TAG]: "Object", id, entries };
}

/**
 * Recursively encodes a JS / IndexedDB value into a JSON- and IPC-safe tagged
 * tree. Preserves object identity and cyclic references, `Blob`, `File`,
 * `ArrayBuffer`, typed array / `DataView` backing buffers and bounds, sparse
 * array holes, own `__proto__` properties, `Date`, `RegExp`, `Map`, `Set`,
 * `BigInt`, `undefined`, and special numbers bit-for-bit.
 */
export async function encodeStructuredValue(
  value: unknown,
): Promise<EncodedStructuredValue> {
  return encodeNode(value, 0, { seen: new Map(), nextId: 1 });
}

type DecodeContext = {
  refs: Map<number, unknown>;
};

function registerRef(ctx: DecodeContext, rawId: EncodedStructuredValue | undefined, target: unknown): void {
  if (typeof rawId === "number" && Number.isInteger(rawId)) {
    ctx.refs.set(rawId, target);
  }
}

function decodeNode(
  encoded: EncodedStructuredValue,
  depth: number,
  ctx: DecodeContext,
): unknown {
  if (depth > MAX_CODEC_DEPTH) {
    throw new Error("Origin storage codec exceeded maximum nesting depth.");
  }
  if (encoded === null || typeof encoded !== "object") {
    return encoded;
  }
  if (Array.isArray(encoded)) {
    return encoded.map((item) => decodeNode(item, depth + 1, ctx));
  }

  const record = encoded as Record<string, EncodedStructuredValue>;
  const tag = record[CODEC_TAG];
  if (typeof tag === "string") {
    switch (tag) {
      case "Ref": {
        const refId = record.id;
        if (typeof refId === "number" && ctx.refs.has(refId)) {
          return ctx.refs.get(refId);
        }
        throw new Error("Origin storage codec encountered unresolved object reference.");
      }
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
        const file = typeof File !== "undefined"
          ? new File([arrayBuf], name, { type, lastModified })
          : new Blob([arrayBuf], { type });
        registerRef(ctx, record.id, file);
        return file;
      }
      case "Blob": {
        const bytes = base64ToBytes(String(record.base64 ?? ""));
        const arrayBuf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
        const type = typeof record.type === "string" ? record.type : "";
        const blob = new Blob([arrayBuf], { type });
        registerRef(ctx, record.id, blob);
        return blob;
      }
      case "ArrayBuffer": {
        const bytes = base64ToBytes(String(record.base64 ?? ""));
        const arrayBuf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
        registerRef(ctx, record.id, arrayBuf);
        return arrayBuf;
      }
      case "DataView": {
        const buf = decodeNode(record.buffer, depth + 1, ctx);
        if (!(buf instanceof ArrayBuffer)) {
          throw new Error("Origin storage codec expected ArrayBuffer for DataView.");
        }
        const byteOffset = typeof record.byteOffset === "number" ? record.byteOffset : 0;
        const byteLength = typeof record.byteLength === "number" ? record.byteLength : buf.byteLength - byteOffset;
        const view = new DataView(buf, byteOffset, byteLength);
        registerRef(ctx, record.id, view);
        return view;
      }
      case "TypedArray": {
        const ctorName = typeof record.ctor === "string" ? record.ctor : "Uint8Array";
        const Ctor = TYPED_ARRAY_CONSTRUCTORS[ctorName] ?? Uint8Array;
        if (record.buffer !== undefined) {
          const buf = decodeNode(record.buffer, depth + 1, ctx);
          if (!(buf instanceof ArrayBuffer)) {
            throw new Error("Origin storage codec expected ArrayBuffer for TypedArray.");
          }
          const byteOffset = typeof record.byteOffset === "number" ? record.byteOffset : 0;
          const byteLength = typeof record.byteLength === "number" ? record.byteLength : buf.byteLength - byteOffset;
          const length = Math.floor(byteLength / Ctor.BYTES_PER_ELEMENT);
          const typed = new Ctor(buf, byteOffset, length);
          registerRef(ctx, record.id, typed);
          return typed;
        }
        // Backwards-compatible decode for legacy base64-only TypedArray payloads.
        const bytes = base64ToBytes(String(record.base64 ?? ""));
        const arrayBuf = bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
        const typed = new Ctor(arrayBuf);
        registerRef(ctx, record.id, typed);
        return typed;
      }
      case "Date": {
        const date = new Date(record.time === null ? Number.NaN : typeof record.time === "number" ? record.time : 0);
        registerRef(ctx, record.id, date);
        return date;
      }
      case "RegExp": {
        const regex = new RegExp(
          typeof record.source === "string" ? record.source : "",
          typeof record.flags === "string" ? record.flags : "",
        );
        registerRef(ctx, record.id, regex);
        return regex;
      }
      case "Map": {
        const map = new Map<unknown, unknown>();
        registerRef(ctx, record.id, map);
        const entries = Array.isArray(record.entries) ? record.entries : [];
        for (const pair of entries) {
          if (Array.isArray(pair) && pair.length === 2) {
            map.set(
              decodeNode(pair[0], depth + 1, ctx),
              decodeNode(pair[1], depth + 1, ctx),
            );
          }
        }
        return map;
      }
      case "Set": {
        const set = new Set<unknown>();
        registerRef(ctx, record.id, set);
        const values = Array.isArray(record.values) ? record.values : [];
        for (const item of values) {
          set.add(decodeNode(item, depth + 1, ctx));
        }
        return set;
      }
      case "Array": {
        const rawItems = Array.isArray(record.items) ? record.items : [];
        const arr = new Array<unknown>(rawItems.length);
        registerRef(ctx, record.id, arr);
        for (let i = 0; i < rawItems.length; i += 1) {
          arr[i] = decodeNode(rawItems[i], depth + 1, ctx);
        }
        return arr;
      }
      case "SparseArray": {
        const len = typeof record.length === "number" && Number.isInteger(record.length) && record.length >= 0
          ? record.length
          : 0;
        const arr = new Array<unknown>(len);
        registerRef(ctx, record.id, arr);
        const entries = Array.isArray(record.entries) ? record.entries : [];
        for (const pair of entries) {
          if (Array.isArray(pair) && pair.length === 2 && typeof pair[0] === "number") {
            arr[pair[0]] = decodeNode(pair[1], depth + 1, ctx);
          }
        }
        return arr;
      }
      case "Object":
      case "escaped-object": {
        const out: Record<string, unknown> = {};
        registerRef(ctx, record.id, out);
        const entries = Array.isArray(record.entries) ? record.entries : [];
        for (const pair of entries) {
          if (Array.isArray(pair) && pair.length === 2 && typeof pair[0] === "string") {
            defineOwnDataProperty(out, pair[0], decodeNode(pair[1], depth + 1, ctx));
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
    defineOwnDataProperty(out, key, decodeNode(record[key], depth + 1, ctx));
  }
  return out;
}

/** Reconstructs the original JS / IndexedDB value from an encoded tree. */
export function decodeStructuredValue(
  encoded: EncodedStructuredValue,
): unknown {
  return decodeNode(encoded, 0, { refs: new Map() });
}
