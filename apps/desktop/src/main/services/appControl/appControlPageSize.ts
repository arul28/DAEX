import type { AppControlPageSize, AppControlResizeWindowResult } from "../../../shared/types";
import type { CdpClient } from "../shared/cdpClient";

/**
 * A page size a viewer picked for the controlled app, for `resizeWindow`.
 *
 * Electron does not implement `Browser.getWindowForTarget` or
 * `Browser.setWindowBounds`, so the app's real window cannot be sized over CDP.
 * This lays the page out at the size instead, with the device metrics override
 * that Chromium's own device mode uses. The real window keeps its size, place,
 * maximized state and focus.
 *
 * Chromium ties the override to the CDP session that set it. One socket is
 * therefore held open for exactly as long as the size is in effect: closing it
 * puts the page back, and an app that quits or a brain that dies takes the size
 * with it. No size is ever saved to be applied to a later app.
 */

/** The app page a size belongs to. A different value in any field is a different page. */
export type AppControlPageSizeTarget = {
  sessionId: string;
  targetId: string | null;
  endpoint: string;
};

type PageSizeClient = Pick<CdpClient, "send" | "close" | "isClosed" | "onClose">;

type ActiveSize = {
  target: AppControlPageSizeTarget;
  client: PageSizeClient;
  width: number;
  height: number;
};

const MIN_SIDE = 320;
const MAX_SIDE = 4_096;
const CLOSE_TIMEOUT_MS = 750;
const APPLY_TIMEOUT_MS = 1_500;
const APPLY_POLL_MS = 50;

const APP_CHANGED = "The app changed before its page size did. Try again.";

const sameTarget = (a: AppControlPageSizeTarget, b: AppControlPageSizeTarget | null): boolean =>
  b != null && a.sessionId === b.sessionId && a.targetId === b.targetId && a.endpoint === b.endpoint;

/** CDP's answer for a method the app's Chromium does not have. */
const isMissingMethod = (error: unknown): boolean =>
  error instanceof Error && /wasn't found/i.test(error.message);

const delay = (ms: number): Promise<void> => new Promise((resolve) => {
  setTimeout(resolve, ms).unref?.();
});

function requestedSide(value: number | null | undefined): number {
  const side = typeof value === "number" && Number.isFinite(value) ? Math.round(value) : 0;
  if (side < MIN_SIDE || side > MAX_SIDE) {
    throw new Error(`App Control resizeWindow needs a width and height from ${MIN_SIDE} to ${MAX_SIDE}.`);
  }
  return side;
}

export function createAppControlPageSize(deps: {
  /** The connected app page, or null with none. */
  currentTarget: () => AppControlPageSizeTarget | null;
  connect: (endpoint: string) => Promise<PageSizeClient>;
}) {
  let active: ActiveSize | null = null;
  /** What the app at `endpoint` answered about page sizes. */
  let support: { endpoint: string; supported: boolean } | null = null;
  /** Sizes run one at a time, so two viewers cannot each hold a socket. */
  let queue: Promise<unknown> = Promise.resolve();

  const current = (): ActiveSize | null =>
    active && !active.client.isClosed() && sameTarget(active.target, deps.currentTarget()) ? active : null;

  /** Puts the page back to its window's own size. Safe when nothing is sized. */
  const release = async (): Promise<void> => {
    const ending = active;
    active = null;
    if (!ending || ending.client.isClosed()) return;
    void ending.client.send("Emulation.clearDeviceMetricsOverride").catch(() => {});
    await Promise.race([ending.client.close(), delay(CLOSE_TIMEOUT_MS)]);
  };

  /** Drops the size once its page is no longer the attached one. */
  const releaseIfMoved = (): void => {
    if (active && !current()) void release().catch(() => {});
  };

  /** Asks the app, once per page. A dropped socket is no answer and is asked again. */
  const isSupported = async (target: AppControlPageSizeTarget): Promise<boolean> => {
    if (support?.endpoint === target.endpoint) return support.supported;
    let client: PageSizeClient | null = null;
    try {
      client = await deps.connect(target.endpoint);
      const answer = await client.send<{ result?: boolean }>("Emulation.canEmulate");
      support = { endpoint: target.endpoint, supported: answer?.result !== false };
    } catch (error) {
      if (!isMissingMethod(error)) return false;
      // The question is deprecated in CDP. The override itself is not, and a
      // page that refuses it is remembered as unsupported then.
      support = { endpoint: target.endpoint, supported: true };
    } finally {
      void client?.close().catch(() => {});
    }
    return support.supported;
  };

  /**
   * Whether the page laid out at the size. Compared as a shape, because
   * `innerWidth` is divided by the app's own zoom factor.
   */
  const tookSize = async (client: PageSizeClient, width: number, height: number): Promise<boolean> => {
    const deadline = Date.now() + APPLY_TIMEOUT_MS;
    for (;;) {
      const reply = await client.send<{ result?: { value?: { width?: number; height?: number } } }>("Runtime.evaluate", {
        expression: "({ width: window.innerWidth, height: window.innerHeight })",
        returnByValue: true,
      });
      const inner = reply?.result?.value;
      if (inner?.width && inner.height && Math.abs((inner.width / inner.height) / (width / height) - 1) < 0.02) return true;
      if (Date.now() >= deadline) return false;
      await delay(APPLY_POLL_MS);
    }
  };

  const apply = async (target: AppControlPageSizeTarget, width: number, height: number): Promise<void> => {
    let size = current();
    if (!size) {
      await release();
      const client = await deps.connect(target.endpoint);
      if (!sameTarget(target, deps.currentTarget())) {
        void client.close().catch(() => {});
        throw new Error(APP_CHANGED);
      }
      const opened: ActiveSize = { target, client, width, height };
      active = opened;
      client.onClose(() => {
        if (active === opened) active = null;
      });
      size = opened;
    }
    try {
      await size.client.send("Emulation.setDeviceMetricsOverride", {
        width,
        height,
        // 0 keeps the display's own pixel ratio.
        deviceScaleFactor: 0,
        mobile: false,
      });
      const took = await tookSize(size.client, width, height);
      if (active !== size || !current()) throw new Error(APP_CHANGED);
      if (!took) throw new Error("The app did not take that page size.");
      size.width = width;
      size.height = height;
    } catch (error) {
      if (isMissingMethod(error)) support = { endpoint: target.endpoint, supported: false };
      // Never leave a size in effect that the caller was told failed.
      if (active === size) await release();
      throw error;
    }
  };

  const resize = (input: {
    sessionId?: string | null;
    targetId?: string | null;
    width?: number | null;
    height?: number | null;
    restore?: boolean | null;
  }): Promise<AppControlResizeWindowResult> => {
    const run = queue.then(async (): Promise<AppControlResizeWindowResult> => {
      const target = deps.currentTarget();
      if (!target) throw new Error("The app is not connected to App Control.");
      // Read here, after the wait: the app or its window may have changed since the caller asked.
      if ((input.sessionId && input.sessionId !== target.sessionId) || (input.targetId && input.targetId !== target.targetId)) {
        throw new Error(APP_CHANGED);
      }
      if (input.restore === true) {
        await release();
        return { ok: true, width: null, height: null, resized: false };
      }
      const width = requestedSide(input.width);
      const height = requestedSide(input.height);
      await apply(target, width, height);
      return { ok: true, width, height, resized: true };
    });
    queue = run.catch(() => {});
    return run;
  };

  const state = async (): Promise<AppControlPageSize> => {
    const target = deps.currentTarget();
    const supported = target ? await isSupported(target) : false;
    const size = current();
    return { supported, resized: size != null, width: size?.width ?? null, height: size?.height ?? null };
  };

  return { state, resize, release, releaseIfMoved };
}
