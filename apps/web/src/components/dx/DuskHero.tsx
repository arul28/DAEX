import { useEffect, useRef } from "react";
import { Link } from "react-router-dom";
import { LINKS } from "../../lib/links";
import { MARKETING_CTA_LABELS, MARKETING_CTA_POSITIONS, MARKETING_FEATURES } from "../../lib/marketingAnalytics";
import { AppleMark } from "../home/marks";
import { useHeroHeadline } from "../../lib/heroHeadline";
import { usePhone } from "../../lib/usePlatform";
import { afterScrollRead, clamp01, onScrollFrame, useReducedMotion } from "../../lib/scrollFrame";
import { HeroAtmosphere } from "./HeroAtmosphere";
import { DEMO_W, DEMO_H, LiveDemo } from "../home/LiveDemo";
import { BRAND } from "../../../../desktop/src/shared/brand";
import { CloudSignupButton, DownloadButton, OpenWebButton, PhoneActions } from "./ctas";
import { ArrowRight } from "lucide-react";

/**
 * Layer one: the dusk sky, and a rise through it. On wide screens the stage
 * stays pinned while the page scrolls (`--p` from 0 to 1): the sky deepens,
 * the cloud bank rushes past, the words fall away, and the real app
 * (`/demo/`, live) rises out of the clouds until it fills the screen. Then the
 * first sheet slides up over it. Phones use an unpinned, single-column layout.
 */
/** Where the app sits once it has risen, below the header. */
const APP_TOP = 92;

export function DuskHero() {
  const ref = useRef<HTMLElement>(null);
  const { variant, lines } = useHeroHeadline();
  const phone = usePhone();
  const still = useReducedMotion();
  const position = MARKETING_CTA_POSITIONS.HERO;

  useEffect(() => {
    const node = ref.current;
    if (!node || still) return;
    const wide = window.matchMedia("(min-width: 768px)");
    // The app starts just under the buttons, however tall the words wrap.
    const copy = node.querySelector<HTMLElement>("[data-layer=copy]");
    const app = node.querySelector<HTMLElement>("[data-layer=app]");
    const phone = node.querySelector<HTMLElement>("[data-layer=phone]");
    const place = () => {
      if (!copy || !app || !wide.matches) return;
      const vh = window.innerHeight;
      const vw = window.innerWidth;
      const availH = Math.max(420, vh - APP_TOP - 28);
      const ratio = DEMO_W / DEMO_H;
      const appW = Math.min(1320, vw * 0.93, availH * ratio);
      const appH = appW / ratio;
      const top = APP_TOP + Math.min(140, Math.max(0, Math.round((availH - appH) * 0.44)));
      const bottom = copy.offsetTop + copy.offsetHeight;
      app.style.setProperty("--dx-app-w", `${Math.round(appW)}px`);
      app.style.setProperty("--dx-app-top", `${top}px`);
      const distance = Math.max(96, bottom + 36 - top);
      app.style.setProperty("--dx-rise-from", `${distance}px`);
      copy.style.setProperty("--dx-copy-travel", `${-distance * 1.35}px`);
      if (phone) {
        const room = vh - top - 16;
        phone.style.bottom = appH > room ? `${Math.round(appH - room)}px` : "";
      }
    };
    place();
    const ro = new ResizeObserver(place);
    if (copy) ro.observe(copy);
    window.addEventListener("resize", place);
    let last = -1;
    const off = onScrollFrame(() => {
      if (!wide.matches) {
        last = -1;
        if (copy?.inert) copy.inert = false;
        return;
      }
      const r = node.getBoundingClientRect();
      const total = node.offsetHeight - window.innerHeight;
      const p = total > 0 ? clamp01(-r.top / total) : 0;
      if (Math.abs(p - last) < 0.0005) return;
      last = p;
      afterScrollRead(() => {
        if (copy && copy.inert !== (p >= 0.34)) copy.inert = p >= 0.34;
        node.style.setProperty("--p", p.toFixed(4));
      });
    });
    return () => {
      off();
      if (copy) copy.inert = false;
      ro.disconnect();
      window.removeEventListener("resize", place);
    };
  }, [still]);

  return (
    <section id="top" ref={ref} className="dx-rise dx-dark relative bg-[#07061a] text-white md:h-[215vh]">
      <div className="relative overflow-clip md:sticky md:top-0 md:h-[100svh]">
        <div data-layer="sky" aria-hidden className="absolute inset-0 will-change-transform">
          <HeroAtmosphere />
        </div>

        <div
          data-layer="copy"
          className="relative z-[3] mx-auto flex max-w-[1120px] flex-col items-center px-5 pt-[calc(var(--dx-nav-h)+14px)] text-center will-change-transform sm:px-8 md:absolute md:inset-x-0 md:pt-[calc(var(--dx-nav-h)+clamp(22px,3.6vh,54px))]"
        >
          <h1 className="font-semibold leading-[0.98] tracking-[-0.045em] [font-size:clamp(34px,9.2vw,46px)] [text-wrap:balance] md:[font-size:clamp(46px,min(6.45vw,9.8vh),100px)]" data-hero-variant={variant}>
            <span className="block">{lines[0]}</span>
            {lines[1] && <span className="block text-[color:var(--dx-lilac)]">{lines[1]}</span>}
          </h1>

          {/* One unmistakable bold callout — zero scattered pills */}
          <a
            href="#cloud"
            className="dx-free-banner group mt-4 inline-flex max-w-full flex-wrap items-center justify-center gap-x-3 gap-y-1.5 rounded-2xl px-4 py-2.5 text-center sm:flex-nowrap sm:rounded-full sm:py-2 sm:pl-2.5 sm:pr-4 md:mt-5"
          >
            <span className="inline-flex shrink-0 items-center rounded-full bg-[linear-gradient(135deg,#7c5cff,#34d399)] px-2.5 py-0.5 text-[11.5px] font-extrabold uppercase tracking-[0.06em] text-white shadow-[0_0_20px_rgba(124,92,255,0.65)]">
              Free
            </span>
            <span className="text-[14.5px] font-semibold tracking-[-0.015em] text-white sm:text-[16px]">
              Cloud Linux, Cloud Mac, iOS Simulators &amp; AI Models
            </span>
            <span className="hidden text-[14px] text-white/60 lg:inline">— plus your own machines</span>
            <ArrowRight className="hidden h-4 w-4 shrink-0 text-[color:var(--dx-lilac)] transition-transform duration-200 group-hover:translate-x-0.5 sm:block" />
          </a>

          <div className="mt-5 hidden flex-wrap items-center justify-center gap-3 sm:flex md:mt-6">
            <span className="group/dl relative inline-flex">
              <img
                src="/images/redesign/scouts/fox.webp"
                alt=""
                aria-hidden
                width={192}
                height={192}
                decoding="async"
                className="pointer-events-none absolute -top-[21px] left-3.5 z-10 h-7 w-7 drop-shadow-[0_6px_10px_rgba(6,3,20,0.6)] transition-transform duration-200 group-hover/dl:-translate-y-0.5"
              />
              <DownloadButton position={position} />
            </span>
            <CloudSignupButton position={position} label="Get a free cloud computer" className="!bg-white/[0.1] !text-white !shadow-none ring-1 ring-white/25 backdrop-blur-md hover:!bg-white/[0.18]" />
            <OpenWebButton position={position} tone="glass" />
          </div>
          <div className="mt-5 w-full max-w-[380px] sm:hidden">
            {phone ? (
              <PhoneActions position={position} dark />
            ) : (
              <div className="flex w-full flex-col gap-2">
                <DownloadButton position={position} className="w-full" />
                <CloudSignupButton position={position} tone="glass" label="Get a free cloud computer" className="w-full" />
                <OpenWebButton position={position} tone="glass" className="w-full" />
              </div>
            )}
          </div>
        </div>

        <div
          data-layer="app"
          className="relative z-[2] mx-auto mt-6 w-[94%] will-change-transform md:absolute md:left-0 md:right-0 md:top-[var(--dx-app-top,92px)] md:mt-0 md:w-[var(--dx-app-w,min(1320px,93vw))] [--dx-rise-from:calc(52svh-92px)]"
        >
          <div className="relative hidden md:block">
            <LiveDemo poster="/images/home/demo-poster.jpg" className="border-0 shadow-[0_0_0_1px_rgba(201,184,255,0.22),0_-1px_0_rgba(255,255,255,0.3),0_60px_120px_-40px_rgba(4,2,14,0.95),0_0_120px_-20px_rgba(124,92,255,0.7)]" />
          </div>
          <img src="/images/hero-v2/phone.webp" width={588} height={1270} alt={`Your lanes and chats in the ${BRAND.NAME} iPhone app`} className="mx-auto block w-[68%] max-w-[300px] rounded-[34px] shadow-[0_0_0_1px_rgba(201,184,255,0.2),0_40px_80px_rgba(4,2,14,0.8),0_0_80px_-10px_rgba(124,92,255,0.6)] md:hidden" />
          <div data-layer="phone" className="absolute bottom-[3%] right-[1.2%] hidden w-[16.2%] max-w-[232px] will-change-transform md:block">
            <Link
              to={LINKS.ios}
              data-ade-analytics-feature={MARKETING_FEATURES.DOWNLOAD_IOS}
              data-ade-analytics-cta={MARKETING_CTA_LABELS.DOWNLOAD_IOS}
              data-ade-analytics-position={position}
              className="group block"
            >
              <span className="absolute bottom-full right-2 mb-2 inline-flex items-center gap-1.5 rounded-full bg-[#100e20]/90 px-3 py-1.5 text-[13px] font-medium text-white/90 ring-1 ring-white/15 group-hover:text-white group-hover:ring-white/40">
                <AppleMark className="h-3.5 w-3.5" /> iPhone app
              </span>
              <img
                src="/images/hero-v2/phone.webp"
                alt=""
                width={588}
                height={1270}
                loading="eager"
                className="block h-auto w-full rounded-[clamp(14px,2vw,32px)] shadow-[0_0_0_1px_rgba(255,255,255,0.14),0_26px_70px_rgba(4,2,14,0.9)]"
              />
            </Link>
          </div>
        </div>
        <div data-layer="fade" aria-hidden className="pointer-events-none absolute inset-x-0 bottom-0 z-[4] hidden h-[88px] bg-[linear-gradient(180deg,transparent_0%,rgba(7,6,26,0.88)_100%)] md:block" />
        <div className="h-8 md:hidden" />
      </div>
    </section>
  );
}
