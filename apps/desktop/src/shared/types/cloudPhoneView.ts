/**
 * The DAEX Cloud iPhone's page view, as it crosses the three processes.
 *
 * A phone streamed over WebRTC never comes here: the tools pane plays it
 * itself (`cloudPhoneRevylStream.ts`). A phone that only has a page (NoMac's
 * control page) is shown by the main process, one of two ways:
 *
 * - `native`: the page itself, a view placed over the pane's flat screen. The
 *   person touches it directly.
 * - `texture`: the page painted offscreen on the GPU. Each painted frame is
 *   handed to the pane as a `VideoFrame` on the same GPU texture (never copied
 *   to memory, never encoded), for the 3D body's screen. Touches come back in
 *   the phone's points.
 *
 * No pin anywhere: the view belongs to this desktop and to the renderer that
 * opened it, not to a lane on another machine.
 */

/** Which device the control page is showing, for input mapping and window size. */
export type CloudPhoneViewDeviceFamily = "iphone" | "ipad";

export type CloudPhoneViewSurface = "native" | "texture";

export type CloudPhoneViewOpenArgs = {
  /** The control-view link (NoMac's page or DAEX's viewer page). It carries a viewer token, so never log it. */
  url: string;
  surface: CloudPhoneViewSurface;
  deviceFamily: CloudPhoneViewDeviceFamily;
  /** The phone's screen in points (`CLOUD_PHONE_MODELS[device].points`): what input coordinates are in. Left out: the family's default. */
  pointSize?: { width: number; height: number };
};

/** `viewId` null: this computer has no GPU frames to give, so only `native` can show the phone. */
export type CloudPhoneViewOpenResult = { viewId: string | null };

export type CloudPhoneViewCloseArgs = { viewId: string };

/** Pointer phases the 3D view produces; x and y are device points. */
export type CloudPhoneViewInputPhase = "begin" | "move" | "end";

export type CloudPhoneViewInputArgs = {
  viewId: string;
  phase: CloudPhoneViewInputPhase;
  x: number;
  y: number;
};

export type CloudPhoneViewScrollArgs = {
  viewId: string;
  /** Device points, the same space as input. */
  x: number;
  y: number;
  deltaX: number;
  deltaY: number;
};

export type CloudPhoneViewKeyArgs = {
  viewId: string;
  /** A printable single character, or one of the named keys the host maps. */
  key: string;
};

export type CloudPhoneViewHomeArgs = { viewId: string };

export type CloudPhoneViewSetHiddenArgs = {
  viewId: string;
  hidden: boolean;
};

/** Where a `native` view goes, in the window's own pixels (the page zoom already applied). */
export type CloudPhoneViewBounds = {
  x: number;
  y: number;
  width: number;
  height: number;
  /** False: something must paint over the screen, or it is off screen. */
  visible: boolean;
};

export type CloudPhoneViewSetBoundsArgs = { viewId: string; bounds: CloudPhoneViewBounds };

/** The part of a frame that is the phone's screen, as 0..1 fractions from the top left. */
export type CloudPhoneFrameCrop = { x: number; y: number; width: number; height: number };

/**
 * One painted frame of a `texture` view. The receiver owns `frame` and must
 * close it: the GPU has only a few textures to paint into.
 */
export type CloudPhoneViewFrame = {
  viewId: string;
  frame: VideoFrame;
  crop: CloudPhoneFrameCrop;
};

/** `no_gpu_frames`: a `texture` view lost its GPU frames for good; only `native` can show the phone. */
export type CloudPhoneViewState = "loading" | "live" | "ended" | "error" | "no_gpu_frames";

export type CloudPhoneViewStateEvent = {
  viewId: string;
  state: CloudPhoneViewState;
  /** Present for `error`: a sentence for the strip, never the link. */
  message?: string;
};

/** `window.ade.cloudPhoneView`: desktop-only, so a browser has none of it. */
export type CloudPhoneViewPreloadApi = {
  open: (args: CloudPhoneViewOpenArgs) => Promise<CloudPhoneViewOpenResult>;
  close: (args: CloudPhoneViewCloseArgs) => Promise<void>;
  /** High-frequency input is fire-and-forget: no round trip, no await. */
  input: (args: CloudPhoneViewInputArgs) => void;
  scroll: (args: CloudPhoneViewScrollArgs) => void;
  key: (args: CloudPhoneViewKeyArgs) => void;
  home: (args: CloudPhoneViewHomeArgs) => Promise<void>;
  setHidden: (args: CloudPhoneViewSetHiddenArgs) => Promise<void>;
  setBounds: (args: CloudPhoneViewSetBoundsArgs) => Promise<void>;
  /**
   * One still of a `native` view as a PNG data URL, for the moment a menu
   * covers the screen or the pane turns to 3D. Null when the page has none.
   */
  still: (args: { viewId: string }) => Promise<string | null>;
  /** Each frame of every `texture` view of this window. Returns its unsubscribe. */
  onFrame: (listener: (frame: CloudPhoneViewFrame) => void) => () => void;
  /** Each view's lifecycle; returns the unsubscribe. */
  onState: (listener: (event: CloudPhoneViewStateEvent) => void) => () => void;
  /** The person touched or typed in a `native` view (at most once a second). */
  onActivity: (listener: (event: { viewId: string }) => void) => () => void;
};
