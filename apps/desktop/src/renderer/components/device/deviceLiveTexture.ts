import type { Texture } from "three";
import type { ThreeNS } from "./deviceScene";
import type { DeviceFrameCrop, DeviceGpuFrame, DeviceScreenSource } from "./deviceScreenSource";

/** The sources the 3D view samples straight from the GPU, with no canvas between. */
export type LiveScreenSource = Extract<DeviceScreenSource, { kind: "video" | "frames" }>;

export type LiveScreenTexture = {
  /** Null until the source has a picture: an empty video uploads as black. */
  texture: () => Texture | null;
  dispose: () => void;
};

const MAX_ANISOTROPY = 4;
/** Two pixels in from the crop's edge, so filtering never mixes in the page around the screen. */
const CROP_INSET_PIXELS = 2;

/**
 * A texture that follows a playing video or a feed of GPU frames.
 *
 * `onFrame` is called for each new picture and never otherwise, so the view
 * draws only when there is something new. A video is followed by
 * `requestVideoFrameCallback`, which Chromium does not call for a page nobody
 * sees; without it, a clock check once a frame does.
 */
export function createLiveScreenTexture(
  THREE: ThreeNS,
  source: LiveScreenSource,
  on: {
    /** The texture exists now: hang it on the material. */
    texture: (texture: Texture) => void;
    frame: () => void;
  },
): LiveScreenTexture {
  let texture: Texture | null = null;
  let disposed = false;

  const adopt = <T extends Texture>(next: T): T => {
    next.colorSpace = THREE.SRGBColorSpace;
    // A phone's frame has two to three times the pixels the body shows it at:
    // without mipmaps its text shimmers as the body turns.
    next.generateMipmaps = true;
    next.minFilter = THREE.LinearMipmapLinearFilter;
    next.magFilter = THREE.LinearFilter;
    next.anisotropy = MAX_ANISOTROPY;
    texture = next;
    return next;
  };

  let stop: () => void;
  if (source.kind === "video") {
    const { video } = source;
    let handle = 0;
    let lastTime = -1;
    const byFrame = typeof video.requestVideoFrameCallback === "function";
    const step = () => {
      if (disposed) return;
      arm();
      if (video.videoWidth <= 0 || video.readyState < HTMLMediaElement.HAVE_CURRENT_DATA) return;
      if (!byFrame && texture && video.currentTime === lastTime) return;
      lastTime = video.currentTime;
      if (texture) texture.needsUpdate = true;
      else on.texture(adopt(new THREE.VideoTexture(video)));
      on.frame();
    };
    const arm = () => {
      handle = byFrame ? video.requestVideoFrameCallback(step) : requestAnimationFrame(step);
    };
    step();
    stop = () => {
      if (byFrame) video.cancelVideoFrameCallback(handle);
      else cancelAnimationFrame(handle);
    };
  } else {
    let shown: InstanceType<ThreeNS["VideoFrameTexture"]> | null = null;
    const show = ({ frame, crop }: DeviceGpuFrame) => {
      const first = shown === null;
      shown ??= adopt(new THREE.VideoFrameTexture());
      shown.setFrame(frame);
      applyCrop(shown, crop, frame);
      if (first) on.texture(shown);
      on.frame();
    };
    stop = source.frames.subscribe(show);
    const waiting = source.frames.current();
    if (waiting) show(waiting);
  }

  return {
    texture: () => texture,
    dispose() {
      if (disposed) return;
      disposed = true;
      stop();
      texture?.dispose();
      texture = null;
    },
  };
}

/** Show only `crop` (from the top left) of a texture whose v runs from the bottom. */
function applyCrop(texture: Texture, crop: DeviceFrameCrop, frame: VideoFrame): void {
  const insetX = Math.min(CROP_INSET_PIXELS / frame.displayWidth, crop.width / 4);
  const insetY = Math.min(CROP_INSET_PIXELS / frame.displayHeight, crop.height / 4);
  texture.repeat.set(crop.width - 2 * insetX, crop.height - 2 * insetY);
  texture.offset.set(crop.x + insetX, 1 - crop.y - crop.height + insetY);
}
