import { createHash } from "node:crypto";
import { CONDITIONAL_ACTION_RESULT_MIN_CHARS } from "../../desktop/src/shared/conditionalActionResult";
import { PRE_SERIALIZED_JSON_SYMBOL } from "./jsonrpc";

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

const frozenResultEtagCache = new WeakMap<object, { etag: string | null; chars: number; body: string }>();

/**
 * The host side of a conditional `run_ade_action` read (see
 * `shared/conditionalActionResult.ts`): an `etag` on a large successful result,
 * or the result left out when it matches the etag the caller already holds.
 *
 * Frozen immutable payloads (such as cached `AppControlScreencastFrame` objects)
 * memoize their ETag and serialized JSON body by identity so 100 ms–1 s remote
 * frame polls avoid re-stringifying and SHA-1 hashing 200–300 KB base64 buffers
 * on every tick. For all modified replies, the already-serialized payload JSON
 * is attached via `PRE_SERIALIZED_JSON_SYMBOL` so `jsonrpc.ts` writes it once
 * without a second `JSON.stringify(result.result)`.
 */
export function conditionalActionResult(result: unknown, ifNoneMatch: unknown): unknown {
  if (!isRecord(result) || result.ok === false || !("result" in result)) return result;
  const inner = result.result ?? null;
  const frozenObj = inner && typeof inner === "object" && Object.isFrozen(inner) ? inner : null;
  let entry = frozenObj ? frozenResultEtagCache.get(frozenObj) : undefined;
  if (!entry) {
    const body = JSON.stringify(inner);
    if (typeof body !== "string") return result;
    const chars = body.length;
    const etag = chars < CONDITIONAL_ACTION_RESULT_MIN_CHARS
      ? null
      : createHash("sha1").update(body).digest("base64url");
    entry = { etag, chars, body };
    if (frozenObj) frozenResultEtagCache.set(frozenObj, entry);
  }
  if (entry.etag === null) return result;
  const { result: _innerValue, ...rest } = result;
  if (ifNoneMatch === entry.etag) {
    return { ...rest, notModified: true, etag: entry.etag };
  }
  // The size lets the caller budget the copies it keeps without measuring them.
  const out = { ...result, etag: entry.etag, etagChars: entry.chars };
  // Splice the already-serialized `result` body into the outer envelope JSON so
  // `jsonrpc.ts` does not stringify the large inner payload a second time.
  const wrapperJson = JSON.stringify({ ...rest, etag: entry.etag, etagChars: entry.chars });
  const rawResultJson = `{"result":${entry.body},${wrapperJson.slice(1)}`;
  Object.defineProperty(out, PRE_SERIALIZED_JSON_SYMBOL, {
    value: rawResultJson,
    enumerable: false,
  });
  return out;
}
