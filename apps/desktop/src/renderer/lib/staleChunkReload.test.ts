import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createRouteChunkLoader } from "./routePreload";
import {
  cancelPendingStaleChunkReload,
  chunkFailureKey,
  getRecordedCssPreloadFailure,
  installStaleChunkReload,
  isChunkLoadFailure,
  isExpectedChunkReloadError,
  isExpectedWebChunkNoise,
  isStaleChunkReloading,
  reloadForStaleChunk,
  resetStaleChunkReloadForTest,
  STALE_CHUNK_DELAYED_RETRY_MS,
  subscribeStaleChunkReloading,
  triggerManualChunkReload,
  withOptionalChunkImport,
} from "./staleChunkReload";

let webClientMode = true;

vi.mock("./webClientMode", () => ({
  isWebClientMode: () => webClientMode,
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
  let listeners: Map<string, Set<(event: unknown) => void>>;
  let onLine = true;

  const dispatchWindowEvent = (type: string, event: unknown = {}) => {
    for (const listener of Array.from(listeners.get(type) ?? [])) {
      listener(event);
    }
  };

  beforeEach(() => {
    webClientMode = true;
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
        let set = listeners.get(type);
        if (!set) {
          set = new Set();
          listeners.set(type, set);
        }
        set.add(fn);
      },
      removeEventListener: (type: string, fn: (event: unknown) => void) => {
        listeners.get(type)?.delete(fn);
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

  it("reloads immediately once, allows one delayed retry only when opted in, and stops looping", () => {
    const chunkErr = new TypeError("Failed to fetch dynamically imported module: https://app.ade-app.dev/assets/Work-abc.js");

    // 1st failure: immediate reload.
    expect(reloadForStaleChunk(chunkErr)).toBe(true);
    expect(reloadMock).toHaveBeenCalledTimes(1);

    // 2nd failure 7s later without allowDelayed (e.g. vite:preloadError): does NOT schedule a surprise background reload.
    resetStaleChunkReloadForTest();
    vi.advanceTimersByTime(7_000);
    expect(reloadForStaleChunk(chunkErr)).toBe(false);
    expect(isStaleChunkReloading()).toBe(false);

    // Full-screen boundary opts in to one 25s delayed edge-propagation retry.
    expect(reloadForStaleChunk(chunkErr, { allowDelayed: true })).toBe(true);
    expect(isStaleChunkReloading()).toBe(true);
    expect(reloadMock).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(STALE_CHUNK_DELAYED_RETRY_MS);
    expect(reloadMock).toHaveBeenCalledTimes(2);

    // 3rd failure after delayed retry: guarded, never loops infinitely.
    resetStaleChunkReloadForTest();
    vi.advanceTimersByTime(5_000);
    expect(reloadForStaleChunk(chunkErr, { allowDelayed: true })).toBe(false);
    expect(reloadMock).toHaveBeenCalledTimes(2);
  });

  it("does not auto-reload on global vite:preloadError so background, hover, and fallback imports never reset an active workspace", async () => {
    installStaleChunkReload();
    const safariNoUrlErr = new TypeError("Importing a module script failed.");
    await expect(withOptionalChunkImport(async () => {
      dispatchWindowEvent("vite:preloadError", { payload: safariNoUrlErr });
      throw safariNoUrlErr;
    })).rejects.toThrow("Importing a module script failed.");
    expect(reloadMock).not.toHaveBeenCalled();

    // Outside optional import, vite:preloadError still does not reload directly:
    // foreground boundaries (`PageErrorBoundary`, `RendererErrorBoundary`, boot) own recovery.
    dispatchWindowEvent("vite:preloadError", { payload: safariNoUrlErr });
    expect(reloadMock).not.toHaveBeenCalled();
    expect(getRecordedCssPreloadFailure()).toBeNull();

    // CSS preload failures are recorded without reloading so boot (`loadAppRoot`)
    // can refuse to mount an unstyled workspace even after Vite marks the URL seen.
    const cssErr = new Error("Unable to preload CSS for /assets/index-oldhash.css");
    dispatchWindowEvent("vite:preloadError", { payload: cssErr });
    expect(reloadMock).not.toHaveBeenCalled();
    expect(getRecordedCssPreloadFailure()).toBe(cssErr);

    // Explicit foreground boundary recovery still reloads once immediately.
    expect(reloadForStaleChunk(safariNoUrlErr, { allowDelayed: true })).toBe(true);
    expect(reloadMock).toHaveBeenCalledTimes(1);
  });

  it.each(["transient", "persistent", "joined", "css"])(
    "protects drafts during route warmup and lets explicit route open retry or delegate to boundary recovery (%s)",
    async (failure) => {
      installStaleChunkReload();
      const error = failure === "css"
        ? new Error("Unable to preload CSS for /assets/route.css")
        : new TypeError("Importing a module script failed.");
      let attempts = 0;
      const route = createRouteChunkLoader(async () => {
        attempts++;
        if (attempts === 2 && failure === "transient") return "ready";
        dispatchWindowEvent("vite:preloadError", { payload: error });
        throw error;
      }, withOptionalChunkImport);

      const warmup = route.preload();
      if (failure === "joined") expect(route.load()).toBe(warmup);
      await expect(warmup).rejects.toBe(error);
      expect(route.preload()).toBe(warmup);
      expect(reloadMock).not.toHaveBeenCalled();

      const opened = route.load();
      if (failure === "transient") {
        await expect(opened).resolves.toBe("ready");
      } else {
        await expect(opened).rejects.toBe(error);
        // On persistent foreground route failure, PageErrorBoundary catches the rejected lazy import and triggers recovery.
        expect(reloadForStaleChunk(error, { allowDelayed: true })).toBe(true);
      }
      expect(route.load()).toBe(opened);
      expect(route.preload()).toBe(opened);
      expect(attempts).toBe(failure === "joined" || failure === "css" ? 1 : 2);
      expect(reloadMock).toHaveBeenCalledTimes(failure === "transient" ? 0 : 1);
    },
  );

  it("notifies boundaries on offline abort, resumes on reconnect, and cancels pending timer on manual reload", () => {
    const chunkErr = new TypeError("Failed to fetch dynamically imported module: https://app.ade-app.dev/assets/Lanes-xyz.js");
    expect(reloadForStaleChunk(chunkErr)).toBe(true);
    expect(reloadMock).toHaveBeenCalledTimes(1);

    resetStaleChunkReloadForTest();
    vi.advanceTimersByTime(5_000);
    const states: boolean[] = [];
    const unsubscribe = subscribeStaleChunkReloading((active) => states.push(active));
    expect(reloadForStaleChunk(chunkErr, { allowDelayed: true })).toBe(true);
    expect(states).toEqual([true]);

    // Going offline clears the pending timer and notifies boundaries so they leave "Updating…".
    onLine = false;
    dispatchWindowEvent("offline");
    expect(isStaleChunkReloading()).toBe(false);
    expect(states).toEqual([true, false]);

    // Coming back online automatically triggers the deferred reload.
    onLine = true;
    dispatchWindowEvent("online");
    expect(reloadMock).toHaveBeenCalledTimes(2);
    unsubscribe();

    // Manual "Reload now" cancels any pending delayed timer so a cancelled beforeunload never fires later.
    resetStaleChunkReloadForTest();
    vi.advanceTimersByTime(100_000);
    const chunk2 = new TypeError("Failed to fetch dynamically imported module: https://app.ade-app.dev/assets/Files-123.js");
    expect(reloadForStaleChunk(chunk2)).toBe(true);
    expect(reloadMock).toHaveBeenCalledTimes(3);
    resetStaleChunkReloadForTest();
    vi.advanceTimersByTime(3_000);
    expect(reloadForStaleChunk(chunk2, { allowDelayed: true })).toBe(true);
    triggerManualChunkReload();
    expect(reloadMock).toHaveBeenCalledTimes(4);
    vi.advanceTimersByTime(STALE_CHUNK_DELAYED_RETRY_MS);
    expect(reloadMock).toHaveBeenCalledTimes(4);
    cancelPendingStaleChunkReload();
    expect(isStaleChunkReloading()).toBe(false);
  });

  it("classifies extended chunk patterns, wrapped cause chains, and web-only chunk noise", () => {
    const failedScript = new TypeError("Failed to load module script: Expected a JavaScript module script");
    const cssChunk = new Error("Loading CSS chunk 42 failed.");
    const wrapped = new Error("Module load failed", {
      cause: new TypeError("Failed to fetch dynamically imported module: https://app.ade-app.dev/assets/Banner-abc.js"),
    });
    const circular: Error & { cause?: unknown } = new Error("Not a chunk error");
    circular.cause = circular;

    expect(isChunkLoadFailure(failedScript)).toBe(true);
    expect(isChunkLoadFailure(cssChunk)).toBe(true);
    expect(isChunkLoadFailure(wrapped)).toBe(true);
    expect(chunkFailureKey(wrapped)).toBe("https://app.ade-app.dev/assets/Banner-abc.js");
    expect(isChunkLoadFailure(circular)).toBe(false);

    // Web optional/degradable chunks suppress stale-deploy noise even when not reloading;
    // desktop mode keeps reporting because app.asar chunks are never swapped live.
    expect(isExpectedWebChunkNoise(wrapped)).toBe(true);
    expect(isExpectedWebChunkNoise(circular)).toBe(false);

    // Foreground Sentry beforeSend (`isExpectedChunkReloadError`) only drops chunk errors
    // while a reload is underway or the browser is offline, so post-guard exhausted errors still report.
    expect(isExpectedChunkReloadError(wrapped)).toBe(false);
    onLine = false;
    expect(isExpectedChunkReloadError(wrapped)).toBe(true);
    onLine = true;
    expect(reloadForStaleChunk(wrapped)).toBe(true);
    expect(isExpectedChunkReloadError(wrapped)).toBe(true);
    cancelPendingStaleChunkReload();
    expect(isExpectedChunkReloadError(wrapped)).toBe(false);

    webClientMode = false;
    expect(isExpectedWebChunkNoise(wrapped)).toBe(false);
    expect(isExpectedChunkReloadError(wrapped)).toBe(false);
  });
});
