import { useCallback, useEffect, useRef } from "react";
import { noteCloudPhoneInput } from "../../state/cloudPhoneLive";
import { useNativeBrowserViewBounds, type BrowserBounds } from "../chat/browser/useNativeBrowserViewBounds";
import { noteDeviceInput } from "../device/deviceInputSignal";

const NOTHING_TO_STOP = async () => {};
/** A still is kept ready for the next menu this long after the phone shows. */
const FIRST_STILL_MS = 600;

/**
 * Where the main process lays a phone's page over the flat screen
 * (`cloudPhoneNomacSurface.ts`). It fills the screen box and keeps the view on
 * it with the built-in browser's machinery: while a menu, a dialog or a
 * splitter drag needs the space, the view steps aside and its last picture
 * stays in its place.
 */
export function CloudPhoneNativeSurface({ viewId, poster }: { viewId: string | null; poster: HTMLCanvasElement | null }) {
  const surfaceRef = useRef<HTMLDivElement | null>(null);
  const viewportRef = useRef<HTMLDivElement | null>(null);
  // A taller card shrinks the flat stage and re-centres the screen, even
  // when the screen's own size and the memoized surface stay unchanged.
  const stageRef = useRef<HTMLDivElement | null>(null);
  /** The view is cut to the pane: the main process only knows the window's edges. */
  const paneRef = useRef<HTMLDivElement | null>(null);
  const attach = useCallback((node: HTMLDivElement | null) => {
    surfaceRef.current = node;
    stageRef.current = node?.closest<HTMLDivElement>("[data-device-flat-view]") ?? null;
    paneRef.current = node?.closest<HTMLDivElement>("[data-apple-pane]") ?? null;
  }, []);
  const viewScaleRef = useRef(1);
  const neverRef = useRef(false);

  const setBounds = useCallback(async (bounds: BrowserBounds) => {
    if (!viewId) return;
    const { x, y, width, height, visible } = bounds;
    await window.ade.cloudPhoneView.setBounds({ viewId, bounds: { x, y, width, height, visible } });
  }, [viewId]);
  const captureFrame = useCallback(async () => viewId ? await window.ade.cloudPhoneView.still({ viewId }) : null, [viewId]);
  const onError = useCallback((message: string) => {
    console.warn("cloud_phone.view_bounds_failed", message);
  }, []);

  const { refreshUnderlaySnapshot, underlay } = useNativeBrowserViewBounds({
    surfaceRef,
    stageRef,
    viewportRef,
    panelRef: paneRef,
    viewScaleRef,
    captureModeRef: neverRef,
    launchpadVisibleRef: neverRef,
    enabled: viewId !== null,
    setBounds,
    stopInspect: NOTHING_TO_STOP,
    captureFrame,
    onError,
    tooltipsCover: true,
  });

  useEffect(() => {
    if (!viewId) return undefined;
    const timer = window.setTimeout(() => void refreshUnderlaySnapshot(), FIRST_STILL_MS);
    const off = window.ade.cloudPhoneView.onActivity((event) => {
      if (event.viewId !== viewId) return;
      noteCloudPhoneInput();
      noteDeviceInput(surfaceRef.current);
    });
    return () => {
      window.clearTimeout(timer);
      off();
    };
  }, [refreshUnderlaySnapshot, viewId]);

  // The kept still may be seconds old, and a phone moves on: replace it while it shows.
  const covered = underlay?.visible === true;
  useEffect(() => {
    if (covered) void refreshUnderlaySnapshot();
  }, [covered, refreshUnderlaySnapshot]);

  useEffect(() => {
    const node = surfaceRef.current;
    if (!node || !poster) return undefined;
    Object.assign(poster.style, { position: "absolute", inset: "0", width: "100%", height: "100%" });
    node.prepend(poster);
    return () => {
      if (poster.parentElement === node) node.removeChild(poster);
    };
  }, [poster]);

  return (
    <div ref={attach} data-testid="cloud-iphone-native" className="absolute inset-0 overflow-hidden rounded-[10px] bg-black">
      {underlay ? (
        <img src={underlay.dataUrl} alt="" draggable={false} className="absolute inset-0 h-full w-full object-fill" />
      ) : null}
    </div>
  );
}
