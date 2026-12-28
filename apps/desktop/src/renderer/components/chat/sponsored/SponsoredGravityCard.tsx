import { Component, Suspense, lazy, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { ThumbsDown, ThumbsUp, X } from "@phosphor-icons/react";
import type { GravityAdData } from "@gravity-ai/ui";
import type * as GravityUi from "@gravity-ai/ui";
import { isGravityUrl, type CloudSponsoredFeedback, type CloudSponsoredGravityAd } from "../../../../shared/adeCloud";
import { captureError } from "../../../../shared/sentry/capture";
import { logRendererDebugEvent } from "../../../lib/debugLog";
import { openExternalUrl } from "../../../lib/openExternal";
import { registerAccountOwnedCache } from "../../../state/accountOwnedCaches";
import { useOnScreen } from "./sponsoredOnScreen";
import { evictOldest, firedImpressionIds, sendSponsoredLink, SPONSORED_VIEWABLE_MS, sponsoredViewabilityUrl } from "./sponsoredView";
import { SponsoredWhyButton, type SponsoredWhyContext } from "./SponsoredWhyModal";
import { useDocumentVisible } from "./useSponsoredViewer";

/**
 * A sponsored card drawn by Gravity's own renderer (`@gravity-ai/ui`), as
 * Gravity recommends: the design comes from Gravity's server
 * (`renderer_spec`), and the renderer sends the view link and its
 * measured/viewable beacons itself. ADE keeps what is ADE's: where the card
 * sits, the hide button, the thumbs up and down, ADE's colors, and opening links in the browser
 * (Gravity's own links only). Loaded once a chat that can show a card opens
 * (`preloadGravityRenderer`), or when a card shows, so the renderer never
 * weighs on start-up and the first card doesn't wait for it.
 */

let gravityRenderer: Promise<typeof GravityUi> | null = null;

/** Loads Gravity's renderer once; a failed load (offline) is tried again by the next caller. */
function loadGravityRenderer(): Promise<typeof GravityUi> {
  gravityRenderer ??= import("@gravity-ai/ui").catch((error: unknown) => {
    gravityRenderer = null;
    throw error;
  });
  return gravityRenderer;
}

/** Starts loading the renderer's code ahead of the first card. Never throws. */
export function preloadGravityRenderer(): void {
  void loadGravityRenderer().catch(() => undefined);
}

const lazyGravityAd = () => lazy(() => loadGravityRenderer().then((module) => ({ default: module.GravityAd })));
let GravityAd = lazyGravityAd();

/** Gravity's placement type for each ADE format: the renderer only reads it for its own requests. */
export type SponsoredGravityPlace = "below_response" | "bottom_page";

type Props = {
  ad: CloudSponsoredGravityAd;
  adId?: string;
  place: SponsoredGravityPlace;
  brand: string;
  onHide: () => void;
  /** Release the slot locally. A renderer failure is not a person's dismissal. */
  onRenderFailure: () => void;
  whyContext?: SponsoredWhyContext;
  /** The card as a hide names it: with it, the thumbs up and down show (on hover, or always without a pointer that hovers). */
  feedback?: SponsoredFeedbackTarget;
};

export function SponsoredGravityCard({ ad, adId, place, brand, onHide, onRenderFailure, whyContext, feedback }: Props) {
  const ref = useRef<HTMLElement | null>(null);
  const theme = useGravityTheme(ref, place);
  const viewedBefore = useMemo(
    () => Boolean((ad.impUrl && viewedImpressions.has(ad.impUrl)) || (adId && (viewedAdIds.has(adId) || firedImpressionIds.has(adId)))),
    [ad.impUrl, adId],
  );
  // The design's links fall back to the landing page only when Gravity sent no tracked link; ADE always has one.
  // A card already seen in this window mounts without its view link, so the renderer doesn't send it again.
  const data = useMemo(() => {
    const { impUrl, ...rest } = ad;
    return { ...rest, ...(impUrl && !viewedBefore ? { impUrl } : {}), url: ad.url ?? ad.clickUrl } as GravityAdData;
  }, [ad, viewedBefore]);
  // Gravity's links are `target="_blank"` anchors, and the desktop window opens no
  // windows: a click (or a middle click) on the card opens Gravity's tracked link in the browser.
  const onClickCapture = (event: React.MouseEvent<HTMLElement>) => {
    const target = event.target as Element;
    if (event.button > 1 || target.closest(".ade-sponsored-gravity-corner")) return;
    event.preventDefault();
    event.stopPropagation();
    const href = target.closest("a[href]")?.getAttribute("href");
    const link = isGravityUrl(href) ? href : ad.clickUrl;
    if (isGravityUrl(link)) openExternalUrl(link);
  };
  const hide = (event: React.MouseEvent<HTMLButtonElement>, control: "close" | "thumbs_down") => {
    // A display claim alone doesn't say whether the creative ever made it onto the screen.
    const bounds = ref.current?.querySelector("[data-gravity-ad]")?.getBoundingClientRect();
    logRendererDebugEvent("renderer.sponsored.hide", {
      turnId: feedback?.turnId,
      place,
      control,
      trusted: event.isTrusted,
      clickCount: event.detail,
      documentVisible: document.visibilityState === "visible",
      hasLayout: Boolean(bounds?.width && bounds.height),
      observedHalfVisible: ad.impUrl ? viewedImpressions.has(ad.impUrl) : null,
    });
    onHide();
  };
  return (
    <section
      ref={ref}
      className={`ade-sponsored-gravity ade-sponsored-gravity--${place}`}
      aria-label={`Sponsored: ${brand}`}
      style={theme}
      onClickCapture={onClickCapture}
      onAuxClickCapture={onClickCapture}
    >
      <GravityAdBoundary onRenderFailure={onRenderFailure}>
        <Suspense fallback={null}>
          <GravityAdOnce ad={data} adId={adId} place={place} impUrl={ad.impUrl} viewedBefore={viewedBefore} />
          {/* Mount controls with the creative so a pending renderer leaves no floating hide button. */}
          <div className="ade-sponsored-gravity-corner">
            {feedback ? <SponsoredFeedbackButtons key={`${feedback.chatId}\0${feedback.turnId}`} target={feedback} onThumbsDown={(event) => hide(event, "thumbs_down")} /> : null}
            {whyContext ? <SponsoredWhyButton context={whyContext} className="ade-sponsored-gravity-why" /> : null}
            <button type="button" className="ade-sponsored-gravity-hide" aria-label="Hide this sponsored card" title="Hide" onClick={(event) => hide(event, "close")}>
              <X size={10} weight="bold" />
            </button>
          </div>
        </Suspense>
      </GravityAdBoundary>
    </section>
  );
}

/** A kept card, as its hide names it: the chat it is kept under and the reply's turn (or the server's card key). */
export type SponsoredFeedbackTarget = { chatId: string; turnId: string };

/** The reaction given to each card in this window, so a card that remounts keeps it (one per card). */
const reactions = new Map<string, CloudSponsoredFeedback>();
const REACTIONS_LIMIT = 500;

/**
 * Thumbs up and down, one tap, one per card. A thumbs down hides the card at
 * once (as the hide does, and counts as one); a thumbs up stays as a quiet
 * filled thumb. The account server reads the card from what it kept and
 * forwards the reaction to Gravity; a failure is never the person's.
 */
function SponsoredFeedbackButtons({ target, onThumbsDown }: {
  target: SponsoredFeedbackTarget;
  onThumbsDown: React.MouseEventHandler<HTMLButtonElement>;
}) {
  const key = `${target.chatId}\0${target.turnId}`;
  const [given, setGiven] = useState(() => reactions.get(key) ?? null);
  const react = (event: React.MouseEvent<HTMLButtonElement>, sentiment: CloudSponsoredFeedback) => {
    if (reactions.has(key)) return;
    reactions.set(key, sentiment);
    if (reactions.size > REACTIONS_LIMIT) reactions.delete(reactions.keys().next().value as string);
    setGiven(sentiment);
    void window.ade?.cloud?.sponsoredFeedback?.({ ...target, sentiment }).catch(() => undefined);
    if (sentiment === "thumbs_down") onThumbsDown(event);
  };
  if (given === "thumbs_up") {
    return (
      <span className="ade-sponsored-gravity-badge ade-sponsored-gravity-liked" role="img" aria-label="You liked this ad" title="Thanks">
        <ThumbsUp size={10} weight="fill" />
      </span>
    );
  }
  if (given) return null;
  return (
    <>
      <button type="button" className="ade-sponsored-gravity-badge ade-sponsored-gravity-react" aria-label="Good ad" title="Good ad" onClick={(event) => react(event, "thumbs_up")}>
        <ThumbsUp size={10} weight="bold" />
      </button>
      <button type="button" className="ade-sponsored-gravity-badge ade-sponsored-gravity-react" aria-label="Not for me: hide this ad" title="Not for me" onClick={(event) => react(event, "thumbs_down")}>
        <ThumbsDown size={10} weight="bold" />
      </button>
    </>
  );
}

/** A failed renderer gives the placement back without taking down the chat. */
class GravityAdBoundary extends Component<{ children: ReactNode; onRenderFailure: () => void }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError(): { failed: boolean } {
    return { failed: true };
  }

  componentDidCatch(error: unknown): void {
    // React.lazy remembers a rejected import even after the loader drops it.
    // The next card should be able to try the module again.
    if (!gravityRenderer) GravityAd = lazyGravityAd();
    this.props.onRenderFailure();
    captureError(error, { fingerprint: ["cloud", "sponsored_gravity_renderer"], handled: true });
  }

  render(): ReactNode {
    return this.state.failed ? null : this.props.children;
  }
}

/** View links and ad ids Gravity's renderer already sent in this window (one per card). */
const viewedImpressions = new Set<string>();
const viewedAdIds = new Set<string>();
/** Cards that completed a full 1 s of continuous >=50% visibility in a visible document. */
const gravityViewableIds = new Set<string>();
const VIEWED_LIMIT = 500;

registerAccountOwnedCache("sponsored: gravity viewed impressions", () => {
  viewedImpressions.clear();
  viewedAdIds.clear();
  gravityViewableIds.clear();
});

/**
 * Gravity's renderer, noting when it sends the card's view link (once half
 * the drawn card is on screen in a visible window). The renderer sends it again
 * on every new mount, and a card unmounts whenever its place scrolls away or
 * another card takes the window's one spot, so the next mount leaves the link
 * out. Viewability (1 s continuous visibility) is tracked independently so
 * scrolling away before 1 s and returning later still completes `ev=viewable`
 * without double-firing the impression beacon.
 */
function GravityAdOnce({
  ad,
  adId,
  place,
  impUrl,
  viewedBefore,
}: {
  ad: GravityAdData;
  adId?: string;
  place: SponsoredGravityPlace;
  impUrl: string | undefined;
  viewedBefore: boolean;
}) {
  const ref = useRef<HTMLDivElement | null>(null);
  const docVisible = useDocumentVisible();
  const halfOnScreen = useOnScreen(ref, 0.5, docVisible && Boolean(impUrl));
  const viewableKey = adId ?? impUrl ?? null;

  useEffect(() => {
    if (viewedBefore || !docVisible || !halfOnScreen || !impUrl) return;
    viewedImpressions.add(impUrl);
    evictOldest(viewedImpressions, VIEWED_LIMIT);
    if (adId) {
      viewedAdIds.add(adId);
      evictOldest(viewedAdIds, VIEWED_LIMIT);
    }
  }, [viewedBefore, docVisible, halfOnScreen, adId, impUrl]);

  useEffect(() => {
    if (!docVisible || !halfOnScreen || !impUrl || !viewableKey) return;
    if (gravityViewableIds.has(viewableKey)) return;
    const timer = window.setTimeout(() => {
      if (viewedBefore) {
        // Gravity mounted without `impUrl` to avoid double-firing the impression; complete `ev=viewable` directly.
        sendSponsoredLink(`${viewableKey} viewable`, sponsoredViewabilityUrl(impUrl, "viewable"), () => {
          gravityViewableIds.add(viewableKey);
          evictOldest(gravityViewableIds, VIEWED_LIMIT);
        });
      } else {
        // Gravity mounted with `impUrl` and stayed >=50% visible for 1 s, so it fired `ev=viewable` itself.
        gravityViewableIds.add(viewableKey);
        evictOldest(gravityViewableIds, VIEWED_LIMIT);
      }
    }, SPONSORED_VIEWABLE_MS);
    return () => window.clearTimeout(timer);
  }, [docVisible, halfOnScreen, impUrl, viewableKey, viewedBefore]);

  return (
    <div ref={ref}>
      <GravityAd placement={place} ad={ad} theme="auto" enableFrames={false} />
    </div>
  );
}

/**
 * ADE's colors as the shadcn tokens Gravity's designs read
 * (`hsl(var(--card))`, `var(--radius)`): each an HSL triplet, with its alpha.
 * Read from the page's own variables, so every ADE theme gets its own card,
 * and read again when the theme changes.
 */
const TOKENS: ReadonlyArray<[string, string]> = [
  ["--background", "var(--color-bg, transparent)"],
  ["--foreground", "var(--color-fg)"],
  ["--card", "color-mix(in srgb, var(--color-fg) 2%, transparent)"],
  ["--card-foreground", "var(--color-fg)"],
  ["--muted", "color-mix(in srgb, var(--color-fg) 6%, transparent)"],
  ["--muted-foreground", "var(--kit-text-3)"],
  ["--accent", "color-mix(in srgb, var(--color-fg) 8%, transparent)"],
  ["--accent-foreground", "var(--color-fg)"],
  // The call to action stays as quiet as ADE's own buttons: a light fill, never an accent color.
  ["--primary", "color-mix(in srgb, var(--color-fg) 10%, transparent)"],
  ["--primary-foreground", "var(--color-fg)"],
  ["--border", "var(--kit-rule)"],
  ["--ring", "var(--adec-400)"],
];

/** Docked cards (`bottom_page`) float over scrolled transcript text, so `--background` and `--card` must be 100% opaque. */
const DOCKED_TOKEN_OVERRIDES = new Map<string, string>([
  ["--background", "var(--chat-canvas-bg, var(--color-bg, #0f0f11))"],
  ["--card", "color-mix(in srgb, var(--color-fg) 3%, var(--chat-canvas-bg, var(--color-bg, #0f0f11)))"],
]);

function useGravityTheme(ref: React.RefObject<HTMLElement | null>, place: SponsoredGravityPlace): React.CSSProperties | undefined {
  const [theme, setTheme] = useState<React.CSSProperties>();
  useLayoutEffect(() => {
    const host = ref.current;
    if (!host) return;
    const read = () => setTheme(readTheme(host, place));
    read();
    const observer = new MutationObserver(read);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "class", "style"] });
    if (document.body) observer.observe(document.body, { attributes: true, attributeFilter: ["data-theme", "class"] });
    return () => observer.disconnect();
  }, [ref, place]);
  return theme;
}

let canvas: CanvasRenderingContext2D | null | undefined;

function readTheme(host: HTMLElement, place: SponsoredGravityPlace): React.CSSProperties {
  const probe = document.createElement("span");
  probe.style.display = "none";
  host.appendChild(probe);
  const vars: Record<string, string> = { "--radius": "var(--radius-lg, 12px)" };
  const overrides = place === "bottom_page" ? DOCKED_TOKEN_OVERRIDES : null;
  try {
    for (const [name, fallback] of TOKENS) {
      const value = overrides?.get(name) ?? fallback;
      probe.style.color = "";
      probe.style.color = value;
      const triplet = hslTriplet(getComputedStyle(probe).color);
      if (triplet) vars[name] = triplet;
    }
  } finally {
    probe.remove();
  }
  return vars as React.CSSProperties;
}

/**
 * A computed CSS color as `H S% L% / A`. `rgb()` and `color(srgb …)` (what
 * the browser computes `color-mix` to) are read exactly; any other syntax is
 * painted on a 1px canvas, which parses every color the browser knows.
 */
function hslTriplet(color: string): string | null {
  const rgb = /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/.exec(color);
  const srgb = rgb ? null : /^color\(srgb\s+([\d.e-]+)\s+([\d.e-]+)\s+([\d.e-]+)(?:\s*\/\s*([\d.]+%?))?\s*\)$/.exec(color);
  const match = rgb ?? srgb;
  if (match) {
    const scale = rgb ? 255 : 1;
    const alphaText = match[4];
    const alpha = alphaText === undefined ? 1 : alphaText.endsWith("%") ? Number.parseFloat(alphaText) / 100 : Number(alphaText);
    return tripletOf(Number(match[1]) / scale, Number(match[2]) / scale, Number(match[3]) / scale, alpha);
  }
  if (canvas === undefined) {
    const element = document.createElement("canvas");
    element.width = 1;
    element.height = 1;
    canvas = element.getContext("2d", { willReadFrequently: true });
  }
  if (!canvas || !color) return null;
  canvas.clearRect(0, 0, 1, 1);
  canvas.fillStyle = "#000";
  canvas.fillStyle = color;
  canvas.fillRect(0, 0, 1, 1);
  const [r = 0, g = 0, b = 0, a = 0] = canvas.getImageData(0, 0, 1, 1).data;
  return tripletOf(r / 255, g / 255, b / 255, a / 255);
}

function tripletOf(r: number, g: number, b: number, alpha: number): string | null {
  if (![r, g, b, alpha].every(Number.isFinite)) return null;
  const [h, s, l] = rgbToHsl(clamp01(r), clamp01(g), clamp01(b));
  return `${h} ${s}% ${l}% / ${Math.round(clamp01(alpha) * 1000) / 1000}`;
}

const clamp01 = (value: number) => Math.min(1, Math.max(0, value));

function rgbToHsl(r: number, g: number, b: number): [number, number, number] {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  if (max === min) return [0, 0, Math.round(l * 1000) / 10];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  const h = max === r ? (g - b) / d + (g < b ? 6 : 0) : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [Math.round(h * 60 * 10) / 10, Math.round(s * 1000) / 10, Math.round(l * 1000) / 10];
}
