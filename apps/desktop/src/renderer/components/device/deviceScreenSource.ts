import type { ReactNode } from "react";

/**
 * Where a device view's picture comes from. Each kind reaches the screen with
 * as few copies as it can:
 *
 * - `canvas`: a decoder draws every frame into it (local simulator, emulator).
 * - `video`: an element the browser plays (WebRTC). Flat shows the element; 3D
 *   samples it as a texture.
 * - `frames`: GPU frames another process painted. 3D only.
 * - `native`: a view the main process lays over the flat screen; `surface`
 *   measures where. Flat only.
 */
export type DeviceScreenSource = { pixelSize: DevicePixelSize | null } & (
  | { kind: "canvas"; canvas: HTMLCanvasElement | null }
  | { kind: "video"; video: HTMLVideoElement }
  | { kind: "frames"; frames: DeviceGpuFrames }
  | { kind: "native"; surface: ReactNode }
);

export type DevicePixelSize = { width: number; height: number };

/** The part of a frame that is the screen, as 0..1 fractions from the top left. */
export type DeviceFrameCrop = { x: number; y: number; width: number; height: number };

export type DeviceGpuFrame = { frame: VideoFrame; crop: DeviceFrameCrop };

/** The newest GPU frame. Readers borrow it: it is closed once the next one has been announced. */
export type DeviceGpuFrames = {
  current: () => DeviceGpuFrame | null;
  /** Each new frame, before the last one closes. Returns the unsubscribe. */
  subscribe: (listener: (frame: DeviceGpuFrame) => void) => () => void;
};

/** Owns GPU frames for their readers: at most one is held, whatever a reader does. */
export function createDeviceGpuFrames(): DeviceGpuFrames & {
  push: (frame: DeviceGpuFrame) => void;
  /** Close the frame held. Later pushes start again. */
  clear: () => void;
} {
  const listeners = new Set<(frame: DeviceGpuFrame) => void>();
  let latest: DeviceGpuFrame | null = null;
  return {
    current: () => latest,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    push(next) {
      const previous = latest;
      latest = next;
      try {
        for (const listener of [...listeners]) listener(next);
      } finally {
        previous?.frame.close();
      }
    },
    clear() {
      latest?.frame.close();
      latest = null;
    },
  };
}
