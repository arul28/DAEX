import type { SyncChatEventPayload } from "../../../../shared/types/sync";

const FNV_OFFSET_BASIS = 2_166_136_261;
const FNV_PRIME_1 = 16_777_619;
const FNV_PRIME_2 = 1_597_334_677;
const CYCLE_GUARD_DEPTH = 64;

const dedupKeyCache = new WeakMap<SyncChatEventPayload, string>();

export function chatEventDedupKey(payload: SyncChatEventPayload): string {
  if (payload && typeof payload === "object") {
    const cached = dedupKeyCache.get(payload);
    if (cached !== undefined) return cached;
  }

  const fingerprint = eventFingerprint(payload);
  let key: string;
  if (typeof payload.seq === "number") {
    key = `${payload.sessionId}:sync-seq:${payload.seq}:${fingerprint}`;
  } else {
    const sourceSequence = typeof payload.sequence === "number"
      ? `:${payload.sequence}`
      : "";
    key = `${payload.sessionId}:source${sourceSequence}:${fingerprint}`;
  }

  if (payload && typeof payload === "object") {
    dedupKeyCache.set(payload, key);
  }
  return key;
}

/**
 * Streaming dual-lane FNV-1a fingerprint over `{ timestamp, event, provenance }`
 * with zero intermediate string concatenation. Key-order-independent for plain
 * objects and type-tagged/length-delimited so structurally distinct payloads
 * never collide across host restarts (where `seq` resets to 1).
 */
function eventFingerprint(payload: SyncChatEventPayload): string {
  let first = FNV_OFFSET_BASIS;
  let second = FNV_OFFSET_BASIS;
  let count = 0;
  let ancestors: Set<object> | null = null;

  const mixCode = (code: number): void => {
    first = Math.imul(first ^ code, FNV_PRIME_1);
    second = Math.imul(second ^ code, FNV_PRIME_2);
    count += 1;
  };

  const mixString = (value: string): void => {
    let f = first;
    let s = second;
    for (let index = 0; index < value.length; index += 1) {
      const code = value.charCodeAt(index);
      f = Math.imul(f ^ code, FNV_PRIME_1);
      s = Math.imul(s ^ code, FNV_PRIME_2);
    }
    first = f;
    second = s;
    count += value.length;
  };

  const mixUint = (value: number): void => {
    let f = first;
    let s = second;
    let remaining = value >>> 0;
    let steps = 0;
    do {
      const chunk = remaining & 0x7f;
      f = Math.imul(f ^ chunk, FNV_PRIME_1);
      s = Math.imul(s ^ chunk, FNV_PRIME_2);
      steps += 1;
      remaining >>>= 7;
    } while (remaining !== 0);
    first = f;
    second = s;
    count += steps;
  };

  const visit = (entry: unknown, depth: number): void => {
    if (entry === null) {
      mixCode(0x4e); // 'N'
      return;
    }
    if (entry === undefined) {
      mixCode(0x55); // 'U'
      return;
    }
    switch (typeof entry) {
      case "boolean":
        mixCode(entry ? 0x54 : 0x46); // 'T' / 'F'
        return;
      case "string":
        mixCode(0x53); // 'S'
        mixUint(entry.length);
        mixString(entry);
        mixCode(0x1e);
        return;
      case "number":
        mixCode(0x44); // 'D'
        if (Number.isNaN(entry)) {
          mixString("NaN");
        } else if (Object.is(entry, -0)) {
          mixString("-0");
        } else {
          mixString(String(entry));
        }
        mixCode(0x1e);
        return;
      case "bigint":
        mixCode(0x49); // 'I'
        mixString(entry.toString());
        mixCode(0x1e);
        return;
      case "object": {
        const obj = entry as object;
        const trackCycle = depth >= CYCLE_GUARD_DEPTH || ancestors !== null;
        if (trackCycle) {
          if (!ancestors) ancestors = new Set<object>();
          if (ancestors.has(obj)) {
            mixCode(0x43); // 'C' (cycle sentinel)
            return;
          }
          ancestors.add(obj);
        }
        try {
          if (Array.isArray(obj)) {
            mixCode(0x41); // 'A'
            mixUint(obj.length);
            for (let index = 0; index < obj.length; index += 1) {
              if (index in obj) {
                visit(obj[index], depth + 1);
              } else {
                mixCode(0x48); // 'H' (hole)
              }
            }
            mixCode(0x5d); // ']'
            return;
          }
          const record = obj as Record<string, unknown>;
          const keys = Object.keys(record);
          if (keys.length > 1) keys.sort();
          mixCode(0x4f); // 'O'
          mixUint(keys.length);
          for (let index = 0; index < keys.length; index += 1) {
            const key = keys[index]!;
            mixUint(key.length);
            mixString(key);
            mixCode(0x1f);
            visit(record[key], depth + 1);
          }
          mixCode(0x7d); // '}'
        } finally {
          if (trackCycle) ancestors?.delete(obj);
        }
        return;
      }
      default:
        mixCode(0x3f); // '?'
    }
  };

  // Walk the fixed top-level fields `{ timestamp, event, provenance }` directly
  // without allocating a wrapper object.
  mixCode(0x4f);
  mixUint(3);
  mixString("event");
  mixCode(0x1f);
  visit(payload.event, 1);
  mixString("provenance");
  mixCode(0x1f);
  visit(payload.provenance ?? null, 1);
  mixString("timestamp");
  mixCode(0x1f);
  visit(payload.timestamp, 1);
  mixCode(0x7d);

  return `${count}:${(first >>> 0).toString(36)}:${(second >>> 0).toString(36)}`;
}
