/** R2 in memory: only what the saved-chat and capsule routes call. */
export function memoryBucket(): R2Bucket {
  const objects = new Map<string, { bytes: Uint8Array; customMetadata?: Record<string, string> }>();
  const objectOf = (key: string) => {
    const stored = objects.get(key);
    return stored ? { key, size: stored.bytes.byteLength, customMetadata: stored.customMetadata, arrayBuffer: async () => stored.bytes.slice().buffer } : null;
  };
  return {
    put: async (key: string, value: ArrayBuffer | Uint8Array | string, options?: { customMetadata?: Record<string, string> }) => {
      const bytes = typeof value === "string" ? new TextEncoder().encode(value) : new Uint8Array(value instanceof Uint8Array ? value : new Uint8Array(value));
      objects.set(key, { bytes: bytes.slice(), customMetadata: options?.customMetadata });
      return objectOf(key);
    },
    get: async (key: string) => objectOf(key),
    head: async (key: string) => objectOf(key),
    delete: async (keys: string | string[]) => {
      for (const key of Array.isArray(keys) ? keys : [keys]) objects.delete(key);
    },
    list: async ({ prefix = "" }: { prefix?: string } = {}) => ({
      objects: [...objects.keys()].filter((key) => key.startsWith(prefix)).sort().map((key) => objectOf(key)!),
      truncated: false,
    }),
  } as unknown as R2Bucket;
}
