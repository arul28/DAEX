function encodePrimitive(entry: unknown): string | null {
  if (entry === null) return "null";
  if (entry === undefined) return "undefined";
  switch (typeof entry) {
    case "boolean":
      return entry ? "boolean:true" : "boolean:false";
    case "string":
      return `string:${JSON.stringify(entry)}`;
    case "number":
      if (Number.isNaN(entry)) return "number:NaN";
      if (entry === Number.POSITIVE_INFINITY) return "number:+Infinity";
      if (entry === Number.NEGATIVE_INFINITY) return "number:-Infinity";
      if (Object.is(entry, -0)) return "number:-0";
      return `number:${String(entry)}`;
    case "bigint":
      return `bigint:${entry.toString()}`;
    default:
      return null;
  }
}

export function stableCacheKey(value: unknown): string {
  const topPrimitive = encodePrimitive(value);
  if (topPrimitive !== null) return topPrimitive;

  // Fast path for empty `{}` and flat primitive-only plain objects (the
  // vast majority of RPC command arguments): avoids allocating a cycle-guard
  // `Set` and intermediate arrays while producing bit-identical keys.
  if (
    typeof value === "object"
    && value !== null
    && !Array.isArray(value)
    && Object.getPrototypeOf(value) === Object.prototype
    && Object.getOwnPropertySymbols(value).length === 0
  ) {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record);
    if (keys.length === 0) return "object:{}";
    if (keys.length === 1) {
      const k = keys[0]!;
      const encodedVal = encodePrimitive(record[k]);
      if (encodedVal !== null) {
        return `object:{${JSON.stringify(k)}:${encodedVal}}`;
      }
    } else if (keys.length <= 8) {
      let allPrimitive = true;
      for (let i = 0; i < keys.length; i += 1) {
        const v = record[keys[i]!];
        if (v !== null && (typeof v === "object" || typeof v === "symbol" || typeof v === "function")) {
          allPrimitive = false;
          break;
        }
      }
      if (allPrimitive) {
        keys.sort();
        let out = "object:{";
        for (let i = 0; i < keys.length; i += 1) {
          const k = keys[i]!;
          if (i > 0) out += ",";
          out += `${JSON.stringify(k)}:${encodePrimitive(record[k])!}`;
        }
        return `${out}}`;
      }
    }
  }

  const ancestors = new Set<object>();

  const encode = (entry: unknown): string => {
    const primitive = encodePrimitive(entry);
    if (primitive !== null) return primitive;

    switch (typeof entry) {
      case "symbol":
      case "function":
        throw new TypeError(`Unsupported cache-key value: ${typeof entry}`);
      case "object": {
        const obj = entry as object;
        if (ancestors.has(obj)) {
          throw new TypeError("Cannot build a cache key from a circular value.");
        }
        ancestors.add(obj);
        try {
          if (Array.isArray(obj)) {
            const values = Array.from({ length: obj.length }, (_, index) =>
              Object.prototype.hasOwnProperty.call(obj, index) ? encode(obj[index]) : "hole"
            );
            return `array:[${values.join(",")}]`;
          }
          const symbolKeys = Object.getOwnPropertySymbols(obj)
            .filter((key) => Object.prototype.propertyIsEnumerable.call(obj, key));
          if (symbolKeys.length > 0) {
            throw new TypeError("Unsupported cache-key value: symbol-keyed object");
          }
          const prototype = Object.getPrototypeOf(obj);
          if (prototype !== Object.prototype && prototype !== null) {
            throw new TypeError("Unsupported cache-key value: non-plain object");
          }
          const record = obj as Record<string, unknown>;
          const values = Object.keys(record)
            .sort()
            .map((key) => `${JSON.stringify(key)}:${encode(record[key])}`);
          return `object:{${values.join(",")}}`;
        } finally {
          ancestors.delete(obj);
        }
      }
      default:
        throw new TypeError(`Unsupported cache-key value: ${typeof entry}`);
    }
  };

  return encode(value);
}
