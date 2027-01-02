import { useCallback, useEffect, useRef, useState } from "react";
import { MousePointer2 } from "lucide-react";
import { cn } from "../../lib/cn";
import { BRAND } from "../../../../desktop/src/shared/brand";
import { watchMarketingFrameForHuman } from "../../lib/marketingAnalyticsBrowser";
import { watchMarketingDemo } from "../../lib/marketingEngagement";

/**
 * The real ADE app, running in the page. `/demo/` is the desktop renderer
 * built as a static site (apps/desktop: `npm run build:demo`). It runs on
 * its browser mock with a made-up project, so it needs no account, machine or
 * server, and every chip, card and menu is the app's own.
 *
 * The app is laid out at a fixed desktop size and scaled to the frame, so it
 * keeps its real layout at any page width.
 */
/** The logical screen of a 14-inch MacBook Pro, the size ADE's panels are designed for. */
export const DEMO_W = 1512;
export const DEMO_H = 820;
const DEMO_URL = "/demo/index.html#/work?sessionId=demo-chat-checkout";

const MAX_ATTEMPTS = 3;
const BOOT_TIMEOUT_MS = 20000;

export function LiveDemo({
  poster,
  className,
}: {
  poster?: string;
  className?: string;
}) {
  const frameRef = useRef<HTMLDivElement>(null);
  const iframeRef = useRef<HTMLIFrameElement>(null);
  const [scale, setScale] = useState(0);
  const [ready, setReady] = useState(false);
  const [touched, setTouched] = useState(false);
  const [pointer, setPointer] = useState<{ x: number; y: number; flipX: boolean; flipY: boolean } | null>(null);

  const [attempt, setAttempt] = useState(0);
  const stopWatching = useRef<() => void>();
  useEffect(() => () => stopWatching.current?.(), []);

  const triggerRecover = useCallback(() => {
    stopWatching.current?.();
    if (iframeRef.current) iframeRef.current.style.visibility = "hidden";
    setReady(false);
    setPointer(null);
    setAttempt((n) => (n < MAX_ATTEMPTS ? n + 1 : n));
  }, []);

  // Guard against stalled or never-firing iframe load events too.
  useEffect(() => {
    if (scale <= 0 || ready || attempt >= MAX_ATTEMPTS) return;
    const timer = window.setTimeout(triggerRecover, BOOT_TIMEOUT_MS);
    return () => window.clearTimeout(timer);
  }, [scale, ready, attempt, triggerRecover]);

  // A load event also fires for failed navigations. Never lift the real capture
  // until the app mounts, and keep watching for RendererErrorBoundary replacing
  // the root long after boot. Reload only the demo, with a bounded retry budget.
  const onFrameLoad = () => {
    stopWatching.current?.();
    const iframe = iframeRef.current;
    const app = iframe?.contentWindow;
    if (!iframe || !app) return;
    let doc: Document | null = null;
    try {
      doc = iframe.contentDocument;
    } catch {
      triggerRecover();
      return;
    }
    const root = doc?.getElementById("root");
    watchMarketingFrameForHuman(app);
    const stopTracking = watchMarketingDemo(app);
    setReady(false);
    setPointer(null);
    const events = new AbortController();
    let mounted = false;
    const recover = () => {
      if (iframe !== iframeRef.current) return;
      triggerRecover();
    };
    const check = () => {
      if (!root || (mounted && !root.firstElementChild) || root.querySelector("h1")?.textContent === `${BRAND.NAME} needs to reload this window`) {
        recover();
      } else if (!mounted && root.querySelector('[data-testid="project-sidebar"]')) {
        mounted = true;
        // Only a change to the root matters now, not each keystroke in a chat.
        observer.observe(root, { childList: true });
        setReady(true);
      }
    };
    const observer = new MutationObserver(check);
    stopWatching.current = () => {
      events.abort();
      stopTracking();
      observer.disconnect();
    };
    if (root) observer.observe(root, { childList: true, subtree: true });
    check();
    if (!doc || touched || events.signal.aborted) return;
    const { signal } = events;
    doc.addEventListener("pointerdown", () => {
      setTouched(true);
      events.abort();
    }, { capture: true, signal });
    doc.addEventListener("pointermove", (event) => {
      const frame = frameRef.current;
      if (!frame) return;
      const s = frame.clientWidth / DEMO_W;
      const x = event.clientX * s;
      const y = event.clientY * s;
      setPointer({ x, y, flipX: x > frame.clientWidth - 340, flipY: y > frame.clientHeight - 60 });
    }, { signal });
    doc.addEventListener("pointerleave", () => setPointer(null), { signal });
  };

  useEffect(() => {
    const el = frameRef.current;
    if (!el) return;
    // Slight 2px overscan eliminates subpixel seams along the right/bottom edges when scaling fractional widths.
    const fit = () => {
      // A hidden mobile layout has zero width. Keep a running session intact
      // across breakpoint changes, but never boot an invisible 2px demo.
      if (el.clientWidth) setScale((el.clientWidth + 2) / DEMO_W);
    };
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  return (
    <div
      ref={frameRef}
      className={cn(
        "relative w-full overflow-hidden rounded-[18px] bg-[#0e0d14] after:pointer-events-none after:absolute after:inset-0 after:z-20 after:rounded-[inherit] after:ring-1 after:ring-inset after:ring-white/[0.14]",
        className,
      )}
      style={{ aspectRatio: `${DEMO_W} / ${DEMO_H}` }}
    >
      {scale > 0 && attempt < MAX_ATTEMPTS ? (
        <iframe
          key={attempt}
          aria-hidden={!ready}
          title={`${BRAND.NAME}, running live in your browser`}
          src={DEMO_URL}
          ref={iframeRef}
          onLoad={onFrameLoad}
          tabIndex={ready ? undefined : -1}
          className={cn("absolute -left-px -top-px block origin-top-left border-0 bg-[#0e0d14]", !ready && "pointer-events-none")}
          style={{ width: DEMO_W, height: DEMO_H, opacity: ready ? 1 : 0, transform: `scale(${scale})` }}
        />
      ) : null}
      <div
        aria-hidden
        className={cn(
          "pointer-events-none absolute z-10 transition-opacity duration-500",
          touched || !ready ? "opacity-0" : "opacity-100",
        )}
        style={
          pointer
            ? {
                left: pointer.x + (pointer.flipX ? -14 : 18),
                top: pointer.y + (pointer.flipY ? -14 : 18),
                transform: `translate(${pointer.flipX ? "-100%" : "0"}, ${pointer.flipY ? "-100%" : "0"})`,
              }
            : { left: "50%", top: "46%", transform: "translate(-50%, -50%)" }
        }
      >
        <div className={cn("flex items-center gap-2 whitespace-nowrap rounded-full border border-white/15 bg-[#14121c]/90 py-1.5 pl-2 pr-3.5 text-[12.5px] text-white shadow-[0_12px_40px_rgba(0,0,0,0.55),0_0_30px_rgba(124,58,237,0.35)] backdrop-blur", !pointer && "ade-float")}>
          <span className="grid h-6 w-6 place-items-center rounded-full bg-[color:var(--color-violet-bright)] text-[#0a0a0f]">
            <MousePointer2 className="h-3.5 w-3.5" />
          </span>
          Interact with the app to see how it works
        </div>
      </div>
      {poster ? (
        <img
          src={poster}
          alt=""
          aria-hidden
          className={cn(
            "pointer-events-none absolute inset-0 h-full w-full object-cover object-top",
            ready && "transition-opacity duration-300",
            ready ? "opacity-0" : "opacity-100",
          )}
        />
      ) : null}
      {attempt >= MAX_ATTEMPTS && (
        <div className="absolute inset-x-0 bottom-[12%] z-20 flex justify-center">
          <button type="button" className="dx-btn dx-btn-violet" onClick={() => setAttempt(0)}>
            Retry live demo
          </button>
        </div>
      )}
    </div>
  );
}
