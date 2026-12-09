import { Fragment, useCallback, useEffect, useMemo, useRef, type CSSProperties, type ReactNode } from "react";
import { useAppStore } from "../../../state/appStore";
import { useAppearanceStore } from "../../../state/appearanceStore";
import { usePrefersReducedMotion } from "../../../hooks/usePrefersReducedMotion";
import { useWindowInFront } from "../../../hooks/useWindowInFront";
import { ADE_TIPS, runTipAction, settingTipAction, tipActionAvailable } from "../../../onboarding/adeTips";
import { markTipTried } from "../../../onboarding/situationalSuggestions";
import { useGoTo } from "../../onboarding/spotlight/useGoTo";
import "./whatsNewFeature.css";

/** The size of a picture that does not give its own. */
const PICTURE_WIDTH = 1600;
const PICTURE_HEIGHT = 1120;

/**
 * One "What's new" feature, made like a frame of the launch ad: big words on
 * the sky, and the real app floating beside them. Where it lives, a headline
 * whose promise is lit (`*like this*`), one sentence, and a screen recording,
 * a picture or a drawn scene. Up to three callouts float over the picture's
 * edges, each one thing the feature does, and a scout can peek over the
 * window. An optional button runs an ADE Tips action, so it goes to the real
 * place and points at it.
 *
 * One entrance per page: the words rise, the window settles onto its tilt,
 * then the callouts land one after another. Reduce motion shows it all at once.
 */
/** A looping screen recording; `still` is its poster and what reduce motion shows. */
type Recording = { video: string; still: string; width: number; height: number; alt: string };
type Picture = { src: string; width?: number; height?: number; alt: string };

/** Where a callout sits on the window's edge. */
export type CalloutSpot = "top-left" | "top-right" | "left" | "right" | "bottom-left" | "bottom-right";
export type Callout = {
  spot: CalloutSpot;
  icon: ReactNode;
  title: string;
  detail?: string;
  /** The icon tile's colour (a brand's, or DAEX violet when none). */
  tint?: string;
};

export type WhatsNewFeatureProps = {
  close: () => void;
  /** Where the feature lives: its mark and name. */
  place: { icon: ReactNode; name: string };
  /** The headline; `*words*` are lit. */
  headline: string;
  sentence: string;
  /**
   * The button: an ADE Tips entry whose action it runs, or a settings card
   * (`settingsManifest` id) it goes to and rings, with `hint` on the ring.
   */
  action?: { tipId: string; label: string } | { setting: string; hint: string; label: string };
  callouts?: readonly Callout[];
  /** A scout's still (`assets/bots/stills-192`), peeking over the window's top edge. */
  scout?: string;
} & (
  | { picture: Picture; recording?: never; scene?: never }
  | { recording: Recording; picture?: never; scene?: never }
  /** A drawn scene in place of a picture; it fills the picture's half. */
  | { scene: ReactNode; picture?: never; recording?: never }
);

export function WhatsNewFeature({ close, place, headline, sentence, picture, recording, scene, action, callouts, scout }: WhatsNewFeatureProps) {
  const goTo = useGoTo();
  const hasProject = useAppStore((state) => state.project != null);
  const tip = action && "tipId" in action ? ADE_TIPS.find((entry) => entry.id === action.tipId) : undefined;
  const setting = action && "setting" in action ? action : null;
  const target = useMemo(
    () => tip?.action ?? (setting ? settingTipAction(setting.setting, setting.hint) : undefined),
    [setting, tip],
  );
  const canRun = tipActionAvailable(target);
  const run = useCallback(() => {
    if (!target) return;
    close();
    if (tip) markTipTried(tip.id);
    runTipAction(target, goTo, hasProject);
  }, [close, goTo, hasProject, target, tip]);

  const size = recording ?? picture;
  const ratio = size ? (size.width ?? PICTURE_WIDTH) / (size.height ?? PICTURE_HEIGHT) : null;

  return (
    <article className="ade-wnf">
      <div className="ade-wnf-text">
        <p className="ade-wnf-place">
          <span className="ade-wnf-place-mark" aria-hidden>{place.icon}</span>
          {place.name}
        </p>
        <h2 className="ade-wnf-headline">{litHeadline(headline)}</h2>
        <p className="ade-wnf-sentence">{sentence}</p>
        {action && canRun ? (
          <button type="button" className="ade-wnf-action" onClick={run}>
            {action.label}
          </button>
        ) : null}
      </div>
      <figure className="ade-wnf-media">
        {scene ? (
          <div className="ade-wnf-scene">{scene}</div>
        ) : (
          <div className="ade-wnf-stage" style={{ "--wnf-ratio": ratio } as CSSProperties}>
            {scout ? <img className="ade-wnf-scout" src={scout} alt="" aria-hidden draggable={false} /> : null}
            {recording ? <RecordingPlate recording={recording} /> : picture ? <PicturePlate {...picture} /> : null}
            {callouts?.map((callout, index) => (
              <CalloutCard key={callout.spot} callout={callout} order={index} />
            ))}
          </div>
        )}
      </figure>
    </article>
  );
}

/** `"Give your agents a *free Mac*."` → the starred words lit. */
function litHeadline(headline: string): ReactNode {
  return headline.split("*").map((part, index) =>
    index % 2 === 1 ? <span key={index} className="ade-wnf-lit">{part}</span> : <Fragment key={index}>{part}</Fragment>,
  );
}

function CalloutCard({ callout, order }: { callout: Callout; order: number }) {
  return (
    <div
      className="ade-wnf-callout"
      data-spot={callout.spot}
      style={{ "--wnf-order": order, "--wnf-tint": callout.tint ?? "#8b5cf6" } as CSSProperties}
    >
      <span className="ade-wnf-callout-icon" aria-hidden>{callout.icon}</span>
      <span className="ade-wnf-callout-words">
        <span className="ade-wnf-callout-title">{callout.title}</span>
        {callout.detail ? <span className="ade-wnf-callout-detail">{callout.detail}</span> : null}
      </span>
    </div>
  );
}

function PicturePlate({ src, alt, width = PICTURE_WIDTH, height = PICTURE_HEIGHT }: Picture) {
  return (
    <img
      className="ade-wnf-plate"
      src={src}
      width={width}
      height={height}
      alt={alt}
      decoding="async"
      draggable={false}
    />
  );
}

/** Plays while the window is in front; behind other windows it holds its frame. */
function RecordingPlate({ recording }: { recording: Recording }) {
  // DAEX's Reduce motion setting or the system's; either one, changed while the page is open, takes effect.
  const appReduceMotion = useAppearanceStore((state) => state.interfacePreferences.reduceMotion);
  const systemReduceMotion = usePrefersReducedMotion();
  const reduceMotion = appReduceMotion || systemReduceMotion;
  const inFront = useWindowInFront();
  const ref = useRef<HTMLVideoElement>(null);
  useEffect(() => {
    const video = ref.current;
    if (!video) return;
    if (inFront) void video.play().catch(() => undefined);
    else video.pause();
  }, [inFront, reduceMotion]);
  const { video, still, width, height, alt } = recording;
  if (reduceMotion) return <PicturePlate src={still} width={width} height={height} alt={alt} />;
  return (
    <video
      ref={ref}
      className="ade-wnf-plate"
      src={video}
      poster={still}
      width={width}
      height={height}
      aria-label={alt}
      loop
      muted
      playsInline
      preload="auto"
    />
  );
}
