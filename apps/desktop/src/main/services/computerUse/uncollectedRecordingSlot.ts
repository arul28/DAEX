/**
 * Single-slot buffer for auto-stopped recordings (cap, idle, disk, close, crash)
 * waiting to be returned on the next explicit `stop` call.
 *
 * Each `begin(key, token)` advances the active generation/session token so an
 * older async stop can never overwrite or clear a newer recording's slot.
 */
export type UncollectedRecordingSlot<Key, Value, Token = number> = {
  /** Start a new recording for `key`, clearing any previous uncollected entry and returning its token. */
  begin(key: Key, token?: Token): Token;
  /** Current token for `key` (undefined before first `begin` or after `forget`). */
  current(key: Key): Token | undefined;
  /** Store `value` only if `token` is still the newest token for `key`. */
  store(key: Key, token: Token | undefined, value: Value): boolean;
  /** Clear any uncollected entry for `key` if it matches `value` (used when joining an in-flight stop). */
  clearIfValue(key: Key, value: Value): void;
  /** Read without consuming (e.g. to check ownership before taking). */
  peek(key: Key): Value | undefined;
  /** Consume and return any uncollected entry for `key`. */
  take(key: Key): Value | undefined;
  /** Drop all state for `key` (e.g. lane/tab removed). */
  forget(key: Key): void;
  /** Drop all state for all keys (e.g. service dispose). */
  reset(): void;
};

export function createUncollectedRecordingSlot<Key, Value, Token = number>(): UncollectedRecordingSlot<Key, Value, Token> {
  const entries = new Map<Key, Value>();
  const tokens = new Map<Key, Token>();
  const counters = new Map<Key, number>();

  return {
    begin(key, explicitToken) {
      const next = explicitToken !== undefined
        ? explicitToken
        : (((counters.get(key) ?? 0) + 1) as unknown as Token);
      if (explicitToken === undefined) {
        counters.set(key, next as unknown as number);
      }
      tokens.set(key, next);
      entries.delete(key);
      return next;
    },
    current(key) {
      return tokens.get(key);
    },
    store(key, token, value) {
      if (token === undefined || tokens.get(key) !== token) return false;
      entries.set(key, value);
      return true;
    },
    clearIfValue(key, value) {
      if (entries.get(key) === value) entries.delete(key);
    },
    peek(key) {
      return entries.get(key);
    },
    take(key) {
      const value = entries.get(key);
      if (value !== undefined) entries.delete(key);
      return value;
    },
    forget(key) {
      entries.delete(key);
      tokens.delete(key);
      counters.delete(key);
    },
    reset() {
      entries.clear();
      tokens.clear();
      counters.clear();
    },
  };
}
