import type { ScenePreviewRequest, ScenePreviewResult } from "../../../../desktop/src/shared/scenePreview";
import { JsonRpcResponseError } from "../../lib/jsonRpcClient";
import { DesktopBridgeUnavailableError } from "./desktopBridgeClient";
import { createDesktopBridgeConnection } from "./desktopBridgeConnection";
import { BRAND } from "../../../../desktop/src/shared/brand";

/**
 * The desktop app's scene previewer as the runtime daemon reaches it.
 *
 * `ade scene preview` renders an agent's scene the way the chat will — the same
 * document, SDK, policy and sandbox — in a hidden desktop window, and answers
 * with a screenshot and what went wrong. That needs Chromium, so it lives in
 * the desktop and is reached over the desktop bridge socket with the bridge
 * token, like the demo engine.
 */

export const SCENE_PREVIEW_BRIDGE_PREFIX = "scene_preview.";
export const SCENE_PREVIEW_BRIDGE_METHODS = ["render"] as const;
export type ScenePreviewBridgeMethod = (typeof SCENE_PREVIEW_BRIDGE_METHODS)[number];

export function isScenePreviewBridgeMethod(name: string): name is ScenePreviewBridgeMethod {
  return (SCENE_PREVIEW_BRIDGE_METHODS as readonly string[]).includes(name);
}

/** Above the previewer's own deadline, so the desktop's clearer error arrives first. */
const RENDER_TIMEOUT_MS = 45_000;
export const SCENE_PREVIEW_NO_DESKTOP = `Previewing a scene needs the ${BRAND.NAME} desktop app on this machine, and none is attached.`;

const TRANSPORT_UNAVAILABLE_ERRNO = new Set([
  "ENOENT",
  "ECONNREFUSED",
  "ENOTSOCK",
  "EACCES",
  "EPERM",
  "EPIPE",
  "ECONNRESET",
  "ERR_STREAM_DESTROYED",
]);

/**
 * True only when the desktop scene-preview bridge could not be reached over
 * its socket/pipe. Application-level errors answered by Desktop (scene policy,
 * validation, render failures) arrive as `JsonRpcResponseError` and are NEVER
 * treated as transport unavailability.
 */
export function isScenePreviewTransportUnavailableError(error: unknown): boolean {
  if (error instanceof JsonRpcResponseError) return false;
  if (error instanceof DesktopBridgeUnavailableError) return true;
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === "string" && TRANSPORT_UNAVAILABLE_ERRNO.has(code)) return true;
  const message = error instanceof Error ? error.message : String(error ?? "");
  if (message === SCENE_PREVIEW_NO_DESKTOP) return true;
  return /(?:timed out connecting to the .* desktop app|socket (?:is )?closed|socket hang up|\b(?:ENOENT|ECONNREFUSED|ENOTSOCK|EACCES|EPERM|EPIPE|ECONNRESET|ERR_STREAM_DESTROYED)\b)/i.test(message);
}

export type ScenePreviewer = {
  render(request: ScenePreviewRequest): Promise<ScenePreviewResult>;
  dispose(): void;
};

/**
 * Prefer the desktop scene previewer when attached, falling back once to the
 * headless Chromium previewer on verified transport-unavailable errors.
 */
export function createScenePreviewerWithHeadlessFallback(args: {
  getDesktopPreviewer: () => ScenePreviewer | null;
  getHeadlessPreviewer: () => ScenePreviewer;
  onFallback?: (error: unknown) => void;
}): ScenePreviewer {
  return {
    async render(request) {
      const desktop = args.getDesktopPreviewer();
      if (!desktop) {
        return await args.getHeadlessPreviewer().render(request);
      }
      try {
        return await desktop.render(request);
      } catch (error) {
        if (!isScenePreviewTransportUnavailableError(error)) throw error;
        args.onFallback?.(error);
        return await args.getHeadlessPreviewer().render(request);
      }
    },
    dispose() {
      // Owned by bootstrap lifecycle.
    },
  };
}

export function createScenePreviewBridgeClient(args: {
  socketPath: string;
}): ScenePreviewer {
  const connection = createDesktopBridgeConnection({
    ...args,
    unavailableMessage: SCENE_PREVIEW_NO_DESKTOP,
    closedMessage: "The scene preview bridge was disposed.",
  });
  // One render in flight at a time, as the desktop runs them. Queued here, so
  // each request's timeout starts when it is sent: a preview waiting behind two
  // slow ones would otherwise time out in transit and drop the shared socket.
  let queue: Promise<unknown> = Promise.resolve();
  return {
    render: (request) => {
      const run = queue.then(() =>
        connection.request<ScenePreviewResult>(`${SCENE_PREVIEW_BRIDGE_PREFIX}render`, { request }, RENDER_TIMEOUT_MS));
      queue = run.catch(() => undefined);
      return run;
    },
    dispose: () => connection.close(),
  };
}
