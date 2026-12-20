import type {
  AndroidElementActionResult,
  AndroidElementQuery,
  AndroidElementQueryArgs,
  AndroidSdkStatus,
  AndroidUiSnapshot,
  AndroidUiTreeSource,
} from "../../../shared/types/androidEmulator";
import { recordCuaFallback } from "../analytics/cuaProductAnalytics";
import type { Logger } from "../logging/logger";
import { getErrorMessage, sleep } from "../shared/utils";
import { createAndroidUiReaders } from "./androidUiReader";
import { dumpWithAndroidCli, locateAndroidCli } from "./androidCli";
import { readAndroidForeground } from "./androidDeviceSettings";
import { runDeviceScript, type BootedDevice } from "./androidDeviceShell";
import { AndroidEmulatorFailure } from "./androidEmulatorErrors";
import {
  describeElementQuery,
  detectAndroidWebDiagnostics,
  hasElementQuery,
  parseUiautomatorXml,
  pickElement,
  type AndroidWebDiagnostics,
  type ParsedUiTree,
} from "./androidUiTree";
import { BRAND } from "../../../shared/brand";

/*
 * Read the active window directly over a resident UiAutomation pipe.
 * Keep the CLI and uiautomator dump for images without a working reader.
 *
 * Node built-ins and relative imports only, so it runs under `tsx`.
 */

/** A cached UI tree serves this long, while no input came and the focused window is the same. */
const UI_CACHE_TTL_MS = 5_000;
const UI_DUMP_TIMEOUT_MS = 6_000;
// A cold CLI may have just finished unpacking or installing instrumentation.
// Let the next uncached read retry instead of pinning a busy UI to idle dumps.
const ANDROID_CLI_RETRY_MS = 3_000;
const ANDROID_CLI_BACKOFF_MS = 60_000;
/** The package of the server `android layout` installs and leaves running on the device. */
const ANDROID_CLI_LAYOUT_PACKAGE = "com.android.cli.interact.instrumentation";

/** `uiautomator dump` prints a bare "Killed" when it cannot get UI automation. */
function isKilled(text: string): boolean {
  return /^\s*Killed\s*$/mu.test(text);
}

/** Extract the XML independently of tool messages on the same stream. */
function extractUiXml(text: string): string | null {
  const start = text.indexOf("<?xml");
  const end = text.lastIndexOf("</hierarchy>");
  if (start < 0 || end < start) return null;
  return text.slice(start, end + "</hierarchy>".length);
}

type UiCacheEntry = {
  at: number;
  window: string | null;
  frameSeq: number | null;
  snapshot: AndroidUiSnapshot & { frameSeq?: number | null };
};

export type AndroidUiSnapshotDeps = {
  isTesting: (laneId: string) => boolean;
  requireBooted: (laneId: string) => Promise<BootedDevice>;
  /** The live scrcpy frame sequence when streaming, used to reuse unchanged trees in <1 ms. */
  readFrameSeq?: (laneId: string) => number | null;
  /** The SDK root, or a throw when there is none. */
  sdkRoot: () => Promise<string>;
  platform: NodeJS.Platform;
  env: NodeJS.ProcessEnv;
  signal: AbortSignal;
  logger: Logger | null;
  now: () => Date;
};

type AndroidElementFound = {
  snapshot: AndroidUiSnapshot;
  picked: ReturnType<typeof pickElement>;
  element: NonNullable<ReturnType<typeof pickElement>["match"]>["element"];
};

function hasEmptyWebView(elements: readonly { path: string; className?: string | null }[]): boolean {
  for (const el of elements) {
    if (!el.className || !/webkit\.WebView$/iu.test(el.className)) continue;
    const prefix = `${el.path}.`;
    if (!elements.some((other) => other.path.startsWith(prefix))) return true;
  }
  return false;
}

export function createAndroidUiSnapshots(deps: AndroidUiSnapshotDeps) {
  const { signal, logger, now } = deps;
  const cache = new Map<string, UiCacheEntry>();
  const readers = createAndroidUiReaders(signal);
  // A read begun before a release or input cannot repopulate its old cache.
  const generations = new Map<string, symbol>();
  const invalidate = (laneId: string) => {
    generations.delete(laneId);
    cache.delete(laneId);
  };
  const assertAvailable = (laneId: string) => {
    if (deps.isTesting(laneId)) throw new AndroidEmulatorFailure("ANDROID_TESTS_RUNNING", "Instrumentation tests are using UI automation on this emulator.");
  };
  const retryCliAfter = new Map<string, number>();

  /**
   * Stops the Android CLI's layout server (`android layout` leaves it running
   * on the device). It holds the device's one UiAutomation connection, so
   * `uiautomator dump` cannot run next to it ("Killed"). The next
   * `android layout` starts it again.
   */
  const stopAndroidCliServer = async (booted: BootedDevice) => {
    await runDeviceScript(booted, `am force-stop ${ANDROID_CLI_LAYOUT_PACKAGE}`, { timeoutMs: 1_000, signal }).catch(() => null);
  };

  const dumpWithUiautomator = async (booted: BootedDevice): Promise<ParsedUiTree> => {
    // Share one deadline across the dump and any instrumentation reconnect.
    const deadline = Date.now() + UI_DUMP_TIMEOUT_MS;
    const remaining = () => Math.max(1, deadline - Date.now());
    let lastText = "";
    let freedCliServer = false;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      if (attempt > 0) await sleep(150);
      // A headless device has no controlling tty. Dump once to a private
      // file and read it in the same shell, even with concurrent observers.
      const dump = await runDeviceScript(booted, [
        'file=$(mktemp /data/local/tmp/ade-ui.XXXXXX) || exit 1',
        `trap 'rm -f "$file"' EXIT`,
        'uiautomator dump "$file" >/dev/null && cat "$file"',
      ].join("; "), { timeoutMs: remaining(), signal });
      lastText = dump.text;
      const xml = extractUiXml(dump.stdout);
      if (xml) return parseUiautomatorXml(xml);
      if (/idle state/iu.test(lastText)) break;
      if (isKilled(lastText) && !freedCliServer) {
        // Another UiAutomation client holds the device: most often the CLI's layout server.
        freedCliServer = true;
        await stopAndroidCliServer(booted);
      }
    }
    const busy = /idle state/iu.test(lastText);
    throw new AndroidEmulatorFailure(
      "ANDROID_UI_TREE_FAILED",
      busy
        ? "The screen kept changing (an animation or a video), so uiautomator could not read it. Wait for the screen to settle and try again, or use a screenshot."
        : isKilled(lastText)
          ? "uiautomator could not connect to the device's UI automation (\"Killed\"): another client holds it. "
            + `${BRAND.NAME} stopped the Android CLI's layout server and tried again, and the connection was still taken: `
            + "an instrumentation test (`am instrument`, a Gradle connectedCheck) or another tool can hold it. "
            + "Stop that run and try again, or use a screenshot."
          : `uiautomator could not read the screen: ${lastText.slice(0, 300) || "no output"}.`,
    );
  };

  const geometry = (tree: ParsedUiTree) => ({
    screenshotScale: 1,
    coordinateSpace: "device pixels",
    truncated: tree.truncated === true,
    ...(tree.truncatedReason ? { truncatedReason: tree.truncatedReason } : {}),
    ...(tree.keyboardBounds ? { keyboardBounds: tree.keyboardBounds } : {}),
    totalCount: tree.elements.length,
  });

  const snapshot = async (laneId: string, options: { fresh: boolean }): Promise<AndroidUiSnapshot & { frameSeq?: number | null }> => {
    const seqBefore = deps.readFrameSeq?.(laneId) ?? null;
    if (!options.fresh && seqBefore !== null) {
      const cached = cache.get(laneId);
      if (cached && Date.now() - cached.at < UI_CACHE_TTL_MS && cached.frameSeq !== null && cached.frameSeq === seqBefore) {
        assertAvailable(laneId);
        return { ...cached.snapshot, cached: true, durationMs: 0, frameSeq: seqBefore };
      }
    }
    const generation = generations.get(laneId) ?? Symbol();
    generations.set(laneId, generation);
    const booted = await deps.requireBooted(laneId);
    const startedAt = Date.now();
    assertAvailable(laneId);
    let live = await readers.read(laneId, booted);
    assertAvailable(laneId);
    signal.throwIfAborted();
    // Android Chromium WebViews lazily build their AccessibilityNodeProvider
    // tree on the first UiAutomation query, so the very first read after a
    // WebView mounts often returns the WebView node with zero descendants.
    if (live && hasEmptyWebView(live.elements)) {
      await sleep(250);
      assertAvailable(laneId);
      signal.throwIfAborted();
      const retried = await readers.read(laneId, booted).catch(() => null);
      assertAvailable(laneId);
      signal.throwIfAborted();
      if (retried && retried.elements.length > live.elements.length) {
        live = retried;
      }
    }
    if (live) {
      const seqAfter = deps.readFrameSeq?.(laneId) ?? seqBefore;
      const foregroundPackage = live.elements[0]?.packageName ?? null;
      const webDiagnostics = detectAndroidWebDiagnostics(live.elements, foregroundPackage);
      const result = Object.assign(
        {
          laneId, source: "ui-automation" as const, capturedAt: now().toISOString(),
          durationMs: Date.now() - startedAt, cached: false,
          foregroundPackage, ...geometry(live), ...live,
          ...(seqAfter !== null ? { frameSeq: seqAfter } : {}),
        },
        webDiagnostics ? { webDiagnostics } : {},
      ) as AndroidUiSnapshot & { frameSeq?: number | null; webDiagnostics?: AndroidWebDiagnostics };
      // Cache only when the live scrcpy frameSeq stayed constant across the
      // tree read so an in-flight animation frame is never cached under the
      // post-change frameSeq.
      const stableSeq = seqBefore !== null && seqAfter !== null && seqBefore === seqAfter ? seqAfter : null;
      if (generation === generations.get(laneId) && stableSeq !== null) {
        cache.set(laneId, { at: Date.now(), window: null, frameSeq: stableSeq, snapshot: result });
      } else {
        cache.delete(laneId);
      }
      return result;
    }
    const foreground = await readAndroidForeground(booted, signal, 4_000);
    assertAvailable(laneId);
    const cached = cache.get(laneId);
    if (!options.fresh && foreground.window && foreground.window !== "null" && cached && Date.now() - cached.at < UI_CACHE_TTL_MS && cached.window === foreground.window) {
      return { ...cached.snapshot, cached: true, durationMs: 0 };
    }
    let tree: ParsedUiTree | null = null;
    let source: AndroidUiTreeSource = "uiautomator";
    if (Date.now() >= (retryCliAfter.get(booted.serial) ?? 0)) {
      const root = await deps.sdkRoot().catch(() => null);
      const cli = root ? await locateAndroidCli({ sdkRoot: root, env: deps.env, platform: deps.platform, forLayout: true, wait: false }) : null;
      if (cli && root) {
        try {
          try {
            tree = await dumpWithAndroidCli(booted, cli.path, root, { env: deps.env, signal });
          } catch (error) {
            // A stale instrumentation connection can survive an emulator
            // restart. Reconnect once for this read, never replay input.
            if (signal.aborted || !/communicating with instrumentation server|reading response from server/iu.test(getErrorMessage(error))) {
              throw error;
            }
            await stopAndroidCliServer(booted);
            tree = await dumpWithAndroidCli(booted, cli.path, root, { env: deps.env, signal, timeoutMs: 2_500 });
          }
          retryCliAfter.delete(booted.serial);
          source = "android-cli";
        } catch (error) {
          if (signal.aborted) throw error;
          const backoff = retryCliAfter.has(booted.serial) ? ANDROID_CLI_BACKOFF_MS : ANDROID_CLI_RETRY_MS;
          retryCliAfter.set(booted.serial, Date.now() + backoff);
          recordCuaFallback({ surface: "android", backend: "android_cli", kind: "tree", reason: "cua_layout_failed" });
          logger?.warn("android.ui_tree_cli_failed", { elapsedMs: Date.now() - startedAt });
          // Its server can still hold UI automation; free it for uiautomator.
          await stopAndroidCliServer(booted);
        }
      }
    }
    tree ??= await dumpWithUiautomator(booted);
    const webDiagnostics = detectAndroidWebDiagnostics(tree.elements, foreground.foregroundPackage);
    const seqAfter = deps.readFrameSeq?.(laneId) ?? seqBefore;
    const result: AndroidUiSnapshot & { frameSeq?: number | null; webDiagnostics?: AndroidWebDiagnostics } = Object.assign(
      {
        laneId,
        source,
        capturedAt: now().toISOString(),
        durationMs: Date.now() - startedAt,
        cached: false,
        width: tree.width,
        height: tree.height,
        foregroundPackage: foreground.foregroundPackage,
        ...geometry(tree),
        elements: tree.elements,
        ...(seqAfter !== null ? { frameSeq: seqAfter } : {}),
      },
      webDiagnostics ? { webDiagnostics } : {},
    );
    assertAvailable(laneId);
    const stableSeq = seqBefore !== null && seqAfter !== null && seqBefore === seqAfter ? seqAfter : null;
    if (generation === generations.get(laneId)) {
      cache.set(laneId, { at: Date.now(), window: foreground.window, frameSeq: stableSeq, snapshot: result });
    }
    return result;
  };

  /** A refusal that lists a few elements that are on screen, so the next try can aim better. */
  const notFound = (query: AndroidElementQuery, found: AndroidUiSnapshot, matchCount: number): AndroidEmulatorFailure => {
    const named = found.elements
      .filter((element) => element.label || element.text || element.identifier)
      .slice(0, 12)
      .map((element) => element.ref);
    const detail = matchCount > 0 && typeof query.index === "number"
      ? `${matchCount} element(s) match ${describeElementQuery({ ...query, index: null })}, so there is no --index ${query.index}.`
      : `No element on screen matches ${describeElementQuery(query)}.`;
    return new AndroidEmulatorFailure(
      "ANDROID_ELEMENT_NOT_FOUND",
      `${detail}${named.length ? ` On screen: ${named.join(", ")}.` : " The screen has no named elements."} Run ade android snapshot to see every element.`,
    );
  };

  const find = async (laneId: string, query: AndroidElementQuery, fresh: boolean): Promise<AndroidElementFound> => {
    const found = await snapshot(laneId, { fresh });
    const picked = pickElement(found.elements, query);
    if (!picked.match) {
      // A cached tree may be older than the screen: read it again before refusing.
      if (found.cached) return find(laneId, query, true);
      throw notFound(query, found, picked.matches.length);
    }
    return { snapshot: found, picked, element: picked.match.element };
  };

  return {
    snapshot,
    find,
    warm(laneId: string, device: BootedDevice) {
      if (!deps.isTesting(laneId)) void readers.read(laneId, device).catch(() => null);
    },
    async release(laneId: string) {
      invalidate(laneId);
      await readers.release(laneId);
    },

    /** Anything that changes the screen ends the lane's cached tree. */
    invalidate,

    /** Machine capability. Per-device fallback is reported on each snapshot. */
    async source(sdk: AndroidSdkStatus, adb: boolean): Promise<{
      uiTree: AndroidUiTreeSource | null;
      androidCli: { path: string; version: string | null } | null;
    }> {
      const cli = sdk.root
        ? await locateAndroidCli({ sdkRoot: sdk.root, env: deps.env, platform: deps.platform, wait: false }).catch(() => null)
        : null;
      return {
        uiTree: adb ? "ui-automation" : null,
        androidCli: cli ? { path: cli.path, version: cli.version } : null,
      };
    },

    async clear() {
      await readers.clear();
      generations.clear();
      cache.clear();
      retryCliAfter.clear();
    },
  };
}

/** The element query of an element verb, checked. */
export function readElementQuery(args: AndroidElementQueryArgs): AndroidElementQuery {
  const query = args.query ?? {};
  if (!hasElementQuery(query)) throw new Error("Name the element: --ref, --identifier, --label, --text or --role.");
  if (query.index != null && (!Number.isInteger(query.index) || query.index < 0)) throw new Error("index must be a whole number, 0 or more.");
  return query;
}

/** The answer of an element verb: the match, how many matched, and up to five others. */
export function elementActionResult(
  action: AndroidElementActionResult["action"],
  picked: ReturnType<typeof pickElement>,
  extra: Partial<AndroidElementActionResult> = {},
): AndroidElementActionResult {
  return {
    ok: true,
    action,
    match: picked.match,
    matchCount: picked.matches.length,
    others: picked.matches
      .map((element, index) => ({ index, ref: element.ref, center: element.center }))
      .filter((entry) => entry.ref !== picked.match?.ref)
      .slice(0, 5),
    message: picked.match?.note ?? null,
    waitedMs: null,
    ...extra,
  };
}
