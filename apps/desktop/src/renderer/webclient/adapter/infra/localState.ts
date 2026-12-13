import { accountScope } from "../../../state/accountScopedStorage";

type StorageLike = Pick<Storage, "getItem" | "setItem" | "removeItem">;

export type LocalState = {
  get<T>(key: string, fallback: T): T;
  set<T>(key: string, value: T): void;
  remove(key: string): void;
};

const WEB_STATE_PREFIX = "ade-web:";

export function createLocalState(getProjectId: () => string | null): LocalState {
  // In-memory fallback when no account scope is known yet so hosted web never
  // persists project tabs or preferences under an unscoped shared localStorage key.
  const ephemeral = new Map<string, string>();
  let lastAccountScope: string | null | undefined = accountScope();

  function storage(): StorageLike | null {
    try {
      return typeof localStorage === "undefined" ? null : localStorage;
    } catch {
      return null;
    }
  }

  function currentAccountPrefix(): string | null {
    const scope = accountScope();
    if (scope !== lastAccountScope) {
      ephemeral.clear();
      lastAccountScope = scope;
    }
    if (typeof scope !== "string" || !scope) return null;
    return `${WEB_STATE_PREFIX}acct:${encodeURIComponent(scope)}:`;
  }

  function storageKey(key: string): { persistentKey: string | null; memoryKey: string } {
    const projectPart = `${getProjectId() ?? "global"}:${key}`;
    const accountPrefix = currentAccountPrefix();
    return {
      persistentKey: accountPrefix ? `${accountPrefix}${projectPart}` : null,
      memoryKey: `${WEB_STATE_PREFIX}${projectPart}`,
    };
  }

  return {
    get<T>(key: string, fallback: T): T {
      const { persistentKey, memoryKey } = storageKey(key);
      if (!persistentKey) {
        const memRaw = ephemeral.get(memoryKey);
        if (memRaw === undefined) return fallback;
        try {
          return JSON.parse(memRaw) as T;
        } catch {
          return fallback;
        }
      }
      const store = storage();
      if (!store) return fallback;
      try {
        const raw = store.getItem(persistentKey);
        return raw === null ? fallback : (JSON.parse(raw) as T);
      } catch {
        return fallback;
      }
    },
    set<T>(key: string, value: T): void {
      const { persistentKey, memoryKey } = storageKey(key);
      const serialized = JSON.stringify(value);
      if (!persistentKey) {
        ephemeral.set(memoryKey, serialized);
        return;
      }
      const store = storage();
      if (!store) return;
      try {
        store.setItem(persistentKey, serialized);
      } catch {
        // Browser storage can be unavailable or full. Local fallbacks should not
        // block the renderer from booting.
      }
    },
    remove(key: string): void {
      const { persistentKey, memoryKey } = storageKey(key);
      ephemeral.delete(memoryKey);
      if (!persistentKey) return;
      const store = storage();
      if (!store) return;
      try {
        store.removeItem(persistentKey);
      } catch {
        // See set(): storage failures are non-fatal for the web adapter.
      }
    },
  };
}
