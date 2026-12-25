import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  installStaleChunkReload,
  isStaleChunkReloading,
  reloadForStaleChunk,
  resetStaleChunkReloadForTest,
  STALE_CHUNK_DELAYED_RETRY_MS,
  withOptionalChunkImport,
} from "./staleChunkReload";

vi.mock("./webClientMode", () => ({
  isWebClientMode: () => true,
}));

function makeMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear: () => map.clear(),
    getItem: (key: string) => map.get(key) ?? null,
    key: (index: number) => Array.from(map.keys())[index] ?? null,
    removeItem: (key: string) => { map.delete(key); },
    setItem: (key: string, value: string) => { map.set(key, value); },
  };
}

describe("staleChunkReload", () => {
  const originalWindow = globalThis.window;
  const originalNavigator = globalThis.navigator;
  let reloadMock: ReturnType<typeof vi.fn>;
  let listeners: Map<string, Array<(event: unknown) => void>>;
  let onLine = true;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-25T12:00:00.000Z"));
    resetStaleChunkReloadForTest();
    reloadMock = vi.fn();
    listeners = new Map();
    onLine = true;
    const storage = makeMemoryStorage();
    (globalThis as unknown as { window: unknown }).window = {
      name: "",
      sessionStorage: storage,
      location: { reload: reloadMock },
      addEventListener: (type: string, fn: (event: unknown) => void) => {
        const list = listeners.get(type) ?? [];
        list.push(fn);
        listeners.set(type, list);
      },
    };
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: {
        get onLine() {
          return onLine;
        },
      },
    });
  });

  afterEach(() => {
    resetStaleChunkReloadForTest();
    vi.useRealTimers();
    (globalThis as unknown as { window: unknown }).window = originalWindow;
    Object.defineProperty(globalThis, "navigator", {
      configurable: true,
      value: originalNavigator,
    });
  });

  it("reloads immediately once, schedules one delayed retry after guarded failure, and stops looping", () => {
    const chunkErr = new TypeError("Failed to fetch dynamically imported module: https://app.ade-app.dev/assets/Work-abc.js");

    // 1st failure: immediate reload.
    expect(reloadForStaleChunk(chunkErr)).toBe(true);
    expect(reloadMock).toHaveBeenCalledTimes(1);

    // Simulate freshly reloaded tab 7s later hitting the same stale chunk before edge propagated.
    resetStaleChunkReloadForTest();
    vi.advanceTimersByTime(7_000);
    expect(reloadForStaleChunk(chunkErr)).toBe(true);
    expect(isStaleChunkReloading()).toBe(true);
    expect(reloadMock).toHaveBeenCalledTimes(1);

    // Delayed retry fires after ~25s.
    vi.advanceTimersByTime(STALE_CHUNK_DELAYED_RETRY_MS);
    expect(reloadMock).toHaveBeenCalledTimes(2);

    // 3rd failure after delayed retry: guarded, never loops infinitely.
    resetStaleChunkReloadForTest();
    vi.advanceTimersByTime(5_000);
    expect(reloadForStaleChunk(chunkErr)).toBe(false);
    expect(reloadMock).toHaveBeenCalledTimes(2);
  });

  it("suppresses vite:preloadError reload during optional chunk imports even without a URL in the message", async () => {
    installStaleChunkReload();
    const preloadListeners = listeners.get("vite:preloadError") ?? [];
    expect(preloadListeners).toHaveLength(1);

    const safariNoUrlErr = new TypeError("Importing a module script failed.");
    await expect(withOptionalChunkImport(async () => {
      for (const listener of preloadListeners) listener({ payload: safariNoUrlErr });
      throw safariNoUrlErr;
    })).rejects.toThrow("Importing a module script failed.");
    expect(reloadMock).not.toHaveBeenCalled();

    // Outside optional import, vite:preloadError reloads normally.
    for (const listener of preloadListeners) listener({ payload: safariNoUrlErr });
    expect(reloadMock).toHaveBeenCalledTimes(1);
  });

  it("aborts a pending delayed retry if the browser goes offline before the timer fires", () => {
    const chunkErr = new TypeError("Failed to fetch dynamically imported module: https://app.ade-app.dev/assets/Lanes-xyz.js");
    expect(reloadForStaleChunk(chunkErr)).toBe(true);
    expect(reloadMock).toHaveBeenCalledTimes(1);

    resetStaleChunkReloadForTest();
    vi.advanceTimersByTime(5_000);
    expect(reloadForStaleChunk(chunkErr)).toBe(true);
    expect(isStaleChunkReloading()).toBe(true);

    onLine = false;
    vi.advanceTimersByTime(STALE_CHUNK_DELAYED_RETRY_MS);
    expect(reloadMock).toHaveBeenCalledTimes(1);
    expect(isStaleChunkReloading()).toBe(false);
  });
});
