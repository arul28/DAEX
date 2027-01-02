import { useEffect, useRef, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { ArrowRight, ChevronLeft, ChevronRight, Globe, Smartphone, Sparkles } from "lucide-react";
import { cn } from "../../lib/cn";
import { afterScrollRead, clamp01, onScrollFrame, reducedMotion } from "../../lib/scrollFrame";
import { LinuxMark, WindowsMark } from "../home/marks";
import { CloudMark } from "../cloud/CloudMark";
import { Container, Sheet } from "./Section";
import { Video } from "./Media";
import { TestFlightIcon } from "./TestFlightShot";
import { AppStoreConnectPipeline } from "./AppStoreConnectPipeline";
import { useInView } from "./useInView";

type Card = { title: string; line: string; tint: string; media: (active: boolean) => ReactNode; mark: ReactNode };

const markTile = "grid h-11 w-11 place-items-center rounded-[13px]";

/**
 * Build and ship iOS apps without a Mac, Cloud Mac, Xcode, or Expo account:
 * preview live on a Cloud iPhone, let DAEX's managed build infra compile & sign
 * underneath, and ship straight to TestFlight for $0 free.
 */
const CARDS: Card[] = [
  {
    title: "Preview live on a Cloud iPhone",
    line: "Instant Fast Refresh from Windows, Linux, or any browser, with no Mac or Xcode.",
    tint: "linear-gradient(160deg, #1d2457 0%, #141533 60%, #0f0f24 100%)",
    media: (active) => (
      <div className="h-full w-full overflow-hidden rounded-[clamp(10px,1.2vw,16px)] bg-[#0a1020] ring-1 ring-white/[0.12] shadow-[0_24px_60px_-24px_rgba(0,0,0,0.85)]">
        <Video
          src="/film/devices-iphone.mp4"
          poster="/images/redesign/art/devices-poster.webp"
          width={1440}
          height={864}
          start={0.5}
          end={9.8}
          active={active}
          label="Real DAEX agent tapping through an app on the live Cloud iPhone simulator"
          className="h-full w-full object-cover"
        />
      </div>
    ),
    mark: (
      <span className={cn(markTile, "bg-[linear-gradient(160deg,#5fd3ff,#1668f2)] text-white")}>
        <Smartphone className="h-[22px] w-[22px]" strokeWidth={2} />
      </span>
    ),
  },
  {
    title: "Compiled automatically underneath",
    line: "No Cloud Mac to manage, no Xcode setup, no EAS fees. DAEX builds and signs for free.",
    tint: "linear-gradient(160deg, #2c1f62 0%, #1a1238 60%, #120d26 100%)",
    media: (active) => (
      <div className="h-full w-full overflow-hidden rounded-[clamp(10px,1.2vw,16px)] bg-[#0b0919] ring-1 ring-white/[0.12] shadow-[0_24px_60px_-24px_rgba(0,0,0,0.85)]">
        <Video
          src="/film/cloud-mac-live.mp4"
          poster="/film/cloud-mac-live.webp"
          width={1440}
          height={900}
          start={0}
          active={active}
          label="Crisp 30fps automated iOS build succeeding and launching directly on the iPhone simulator"
          className="h-full w-full object-cover"
        />
      </div>
    ),
    mark: (
      <span className={cn(markTile, "bg-[color:var(--dx-violet)] text-white")}>
        <Sparkles className="h-[21px] w-[21px]" strokeWidth={2} />
      </span>
    ),
  },
  {
    title: "Ship straight to TestFlight",
    line: "Connect App Store Connect once; ask from chat and your build goes to testers for $0.",
    tint: "radial-gradient(120% 90% at 90% -10%, rgba(251,146,60,0.28), transparent 60%), linear-gradient(160deg, #2c1b4d 0%, #17112b 60%, #100d1f 100%)",
    media: () => <AppStoreConnectPipeline />,
    mark: <TestFlightIcon className="h-11 w-11 drop-shadow-[0_8px_14px_rgba(22,104,242,0.35)]" />,
  },
];

function Wire({ fill, flow }: { fill: string; flow: boolean }) {
  return (
    <span aria-hidden className="relative mx-1.5 mt-[19px] h-[2px] min-w-[14px] flex-1 rounded-full bg-[repeating-linear-gradient(90deg,#cfc8f3_0_6px,transparent_6px_11px)] sm:mx-2 sm:mt-[23px] sm:min-w-[28px]">
      <span className="absolute inset-0 origin-left rounded-full bg-[color:var(--dx-violet)] transition-transform duration-700" style={{ transform: `scaleX(${fill})` }} />
      {flow && (
        <span className="dx-ios-flow absolute inset-0">
          <span className="absolute -top-[3px] right-0 h-2 w-2 rounded-full bg-[color:var(--dx-violet)] shadow-[0_0_10px_rgba(109,74,255,0.8)]" />
        </span>
      )}
    </span>
  );
}

function Stop({ label, children, lit }: { label: string; children: ReactNode; lit?: boolean }) {
  return (
    <span className="flex shrink-0 flex-col items-center gap-2">
      <span className={cn("transition-transform duration-500", lit && "scale-[1.08]")}>{children}</span>
      <span className={cn("whitespace-nowrap text-[12px] font-semibold transition-colors sm:text-[13.5px]", lit ? "text-[color:var(--dx-ink)]" : "text-[color:var(--dx-ink-2)]")}>{label}</span>
    </span>
  );
}

function IosPath({ step }: { step: number }) {
  const { ref, inView } = useInView<HTMLDivElement>({ threshold: 0.4, live: true });
  const you = "grid h-9 w-9 place-items-center rounded-[11px] bg-white shadow-[var(--dx-shadow)] sm:h-11 sm:w-11 sm:rounded-[13px]";
  return (
    <div ref={ref} aria-label="Windows, Linux or web, then DAEX managed cloud build, then TestFlight" role="img" className="flex w-full max-w-[460px] items-start">
      <Stop label="Any computer" lit>
        <span className="flex items-center gap-1 py-[2px] sm:gap-1.5">
          <span className={you}>
            <WindowsMark className="h-4 w-4 text-[#0078d4] sm:h-[18px] sm:w-[18px]" />
          </span>
          <span className={you}>
            <LinuxMark className="h-[19px] w-[19px] text-[color:var(--dx-ink)] sm:h-[22px] sm:w-[22px]" />
          </span>
          <span className={you}>
            <Globe className="h-[18px] w-[18px] text-[color:var(--dx-violet-ink)] sm:h-5 sm:w-5" strokeWidth={2} />
          </span>
        </span>
      </Stop>
      <Wire fill={inView ? "1" : "0"} flow={inView} />
      <Stop label="DAEX Build · Free" lit={step > 0}>
        <span className="relative grid h-10 w-10 place-items-center rounded-[12px] bg-[color:var(--dx-violet)] text-white shadow-[0_12px_28px_-10px_rgba(109,74,255,0.9)] sm:h-12 sm:w-12 sm:rounded-[14px]">
          <CloudMark className="h-[22px]" />
        </span>
      </Stop>
      <Wire fill="clamp(0, calc((var(--ios-p, 0) - 0.3) * 2.5), 1)" flow={inView && step === CARDS.length - 1} />
      <Stop label="TestFlight" lit={step === CARDS.length - 1}>
        <TestFlightIcon className={cn("h-10 w-10 transition-[filter] duration-500 sm:h-12 sm:w-12", step !== CARDS.length - 1 && "saturate-[0.65]")} />
      </Stop>
    </div>
  );
}

function Counter({ step, className }: { step: number; className?: string }) {
  return (
    <div className={cn("flex items-center gap-2.5 sm:gap-4", className)} aria-hidden>
      <span className="dx-num whitespace-nowrap text-[15px] font-semibold text-[color:var(--dx-ink)]">
        0{step + 1} <span className="font-normal text-[color:var(--dx-ink-3)]">/ 0{CARDS.length}</span>
      </span>
      <span className="relative h-[2px] w-10 overflow-hidden rounded-full bg-[color:var(--dx-hair-2)] sm:w-28">
        <span className="absolute inset-0 origin-left bg-[color:var(--dx-violet)]" style={{ transform: "scaleX(calc(0.3333 + var(--ios-p, 0) * 0.6667))" }} />
      </span>
    </div>
  );
}

export function IosScroller({ bare, className }: { bare?: boolean; className?: string }) {
  const sectionRef = useRef<HTMLDivElement>(null);
  const headRef = useRef<HTMLDivElement>(null);
  const trackRef = useRef<HTMLUListElement>(null);
  const metaRef = useRef<HTMLDivElement>(null);
  const [pinned, setPinned] = useState(false);
  const [step, setStep] = useState(0);

  useEffect(() => {
    const query = window.matchMedia("(min-width: 768px) and (min-aspect-ratio: 4/5) and (min-height: 790px) and (prefers-reduced-motion: no-preference)");
    const sync = () => setPinned(query.matches);
    sync();
    query.addEventListener("change", sync);
    return () => query.removeEventListener("change", sync);
  }, []);

  useEffect(() => {
    const section = sectionRef.current;
    const track = trackRef.current;
    if (!section || !track || pinned) return;
    section.style.height = "";
    track.style.transform = "";
    if (typeof IntersectionObserver === "undefined") return;
    const io = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) if (entry.isIntersecting) setStep(Number((entry.target as HTMLElement).dataset.i ?? 0));
      },
      { root: track, threshold: 0.6 },
    );
    track.querySelectorAll(":scope > li").forEach((li) => io.observe(li));
    return () => io.disconnect();
  }, [pinned]);

  useEffect(() => {
    if (!pinned) sectionRef.current?.style.setProperty("--ios-p", String(step / (CARDS.length - 1)));
  }, [pinned, step]);

  useEffect(() => {
    const section = sectionRef.current;
    const track = trackRef.current;
    if (!section || !track || !pinned) return;
    let travel = 0;
    let stops: number[] = [0];
    const size = () => {
      const vh = window.innerHeight;
      const nav = parseFloat(getComputedStyle(section).getPropertyValue("--dx-nav-h")) || 72;
      const head = headRef.current?.offsetHeight ?? 0;
      const pad = parseFloat(getComputedStyle(track).paddingLeft) || 32;
      const meta = metaRef.current?.offsetHeight ?? 76;
      const room = Math.max(300, vh - nav - 24 - head - 24 - meta - 24);
      const maxCardW = Math.min(track.clientWidth - pad * 2 - 120, Math.round(track.clientWidth * 0.74), 900);
      const width = Math.max(460, Math.min(maxCardW, room * 1.6));
      const media = Math.round(Math.min(room, width / 1.6, 520));
      section.style.setProperty("--ios-w", `${Math.round(width)}px`);
      section.style.setProperty("--ios-mh", `${media}px`);
      const items = Array.from(track.children) as HTMLElement[];
      const vw = track.clientWidth;
      stops = items.map((item, idx) => {
        if (idx === 0) return 0;
        if (idx === items.length - 1) {
          return Math.max(0, item.offsetLeft + item.offsetWidth - (vw - pad));
        }
        return Math.max(0, item.offsetLeft - (vw - item.offsetWidth) / 2);
      });
      travel = stops[stops.length - 1] ?? 0;
      section.style.height = `${vh + travel * 1.35}px`;
    };
    size();
    const ro = new ResizeObserver(size);
    if (headRef.current) ro.observe(headRef.current);
    window.addEventListener("resize", size);
    const off = onScrollFrame(() => {
      const r = section.getBoundingClientRect();
      if (r.bottom < 0 || r.top > window.innerHeight) return;
      const span = section.offsetHeight - window.innerHeight;
      const raw = span > 0 ? clamp01(-r.top / span) : 0;
      const u = raw * (stops.length - 1);
      const k = Math.min(stops.length - 2, Math.floor(u));
      const f = clamp01((u - k - 0.08) / 0.84);
      const eased = f * f * (3 - 2 * f);
      const x = stops.length > 1 ? stops[k]! + (stops[k + 1]! - stops[k]!) * eased : 0;
      const p = travel > 0 ? x / travel : 0;
      afterScrollRead(() => {
        track.style.transform = `translate3d(${(-x).toFixed(2)}px, 0, 0)`;
        section.style.setProperty("--ios-p", p.toFixed(4));
      });
      const next = Math.min(CARDS.length - 1, Math.round(k + eased));
      setStep((current) => (current === next ? current : next));
    });
    return () => {
      off();
      ro.disconnect();
      window.removeEventListener("resize", size);
      section.style.height = "";
      track.style.transform = "";
    };
  }, [pinned]);

  const scrollToCard = (idx: number) => {
    const track = trackRef.current;
    if (!track || pinned) return;
    const clamped = Math.max(0, Math.min(CARDS.length - 1, idx));
    const item = track.children[clamped] as HTMLElement | undefined;
    if (item) {
      track.scrollTo({ left: item.offsetLeft - 20, behavior: reducedMotion() ? "instant" : "smooth" });
      setStep(clamped);
    }
  };

  const link = (
    <Link to="/ios-apps" className="dx-btn dx-btn-line dx-btn-sm group">
      How it works <ArrowRight className="h-4 w-4 transition-transform group-hover:translate-x-0.5" />
    </Link>
  );

  return (
    <Sheet tone="paper" id="ios" section="ios" className={className}>
      <div ref={sectionRef} className={cn("relative", pinned && "dx-ios-pin")}>
        <div className={cn("relative", pinned && "sticky top-0 flex h-[100svh] flex-col justify-start overflow-clip pb-5 pt-[calc(var(--dx-nav-h)+24px)]")}>
          <div aria-hidden className="pointer-events-none absolute inset-0 overflow-hidden rounded-[inherit]">
            <div className="absolute inset-0 [background-image:radial-gradient(rgba(109,74,255,0.15)_1px,transparent_1.4px)] [background-size:22px_22px] [mask-image:radial-gradient(55%_60%_at_88%_6%,black,transparent)]" />
            <div className="absolute -right-[12%] -top-[30%] h-[640px] w-[55%] rounded-full bg-[radial-gradient(closest-side,rgba(124,92,255,0.14),transparent)]" />
          </div>
          <Container className={cn("relative", !pinned && "pt-[clamp(56px,8vw,112px)]")}>
            <div ref={headRef} className="dx-glide">
              {bare ? (
                <div className="flex flex-col gap-6 md:flex-row md:items-end md:justify-between">
                  <IosPath step={step} />
                  <Counter step={step} />
                </div>
              ) : (
                <div className="flex flex-col gap-6 min-[1140px]:flex-row min-[1140px]:items-end min-[1140px]:justify-between min-[1140px]:gap-14">
                  <div className="min-[1140px]:shrink-0">
                    <h2 className="scroll-mt-28 text-[clamp(30px,3.4vw,48px)] font-semibold leading-[1.03] tracking-[-0.04em] text-[color:var(--dx-ink)] [text-wrap:balance]">
                      <span className="sm:block">Build and ship iOS apps</span>{" "}
                      <span className="dx-accent sm:block">without a Mac, free</span>
                    </h2>
                    <p className="dx-lead dx-balance mt-3.5 text-[color:var(--dx-ink-2)] md:hidden">No Mac, no Xcode, no Expo fees. Work from any computer and ship straight to TestFlight.</p>
                  </div>
                  <div className="flex min-w-0 flex-col gap-5 min-[1140px]:w-[460px] min-[1140px]:shrink-0 min-[1140px]:items-end">
                    <IosPath step={step} />
                    <div className="flex w-full max-w-[460px] flex-wrap items-center justify-between gap-x-2 gap-y-3 sm:gap-x-4">
                      <div className="flex items-center gap-2 sm:gap-3">
                        <Counter step={step} />
                        {!pinned && (
                          <div className="flex items-center gap-1.5">
                            <button
                              type="button"
                              aria-label="Previous step"
                              disabled={step === 0}
                              onClick={() => scrollToCard(step - 1)}
                              className="grid h-8 w-8 place-items-center rounded-full bg-white text-[color:var(--dx-ink)] ring-1 ring-[color:var(--dx-hair-2)] transition-opacity disabled:opacity-35 sm:h-9 sm:w-9"
                            >
                              <ChevronLeft className="h-4 w-4" />
                            </button>
                            <button
                              type="button"
                              aria-label="Next step"
                              disabled={step === CARDS.length - 1}
                              onClick={() => scrollToCard(step + 1)}
                              className="grid h-8 w-8 place-items-center rounded-full bg-white text-[color:var(--dx-ink)] ring-1 ring-[color:var(--dx-hair-2)] transition-opacity disabled:opacity-35 sm:h-9 sm:w-9"
                            >
                              <ChevronRight className="h-4 w-4" />
                            </button>
                          </div>
                        )}
                      </div>
                      {link}
                    </div>
                  </div>
                </div>
              )}
            </div>
          </Container>
          <ul
            ref={trackRef}
            className={cn(
              "relative flex items-start gap-4 md:gap-6",
              pinned
                ? "mt-6 pl-[max(32px,calc(50%-588px))] pr-[max(32px,calc(50%-588px))] will-change-transform"
                : "dx-noscroll mt-6 snap-x snap-mandatory scroll-px-5 overflow-x-auto px-5 pb-8 sm:scroll-px-[max(32px,calc(50%-588px))] sm:px-[max(32px,calc(50%-588px))] md:pb-16",
            )}
          >
            {CARDS.map((card, i) => (
              <li
                key={card.title}
                data-i={i}
                style={{ ["--i" as string]: i }}
                className={cn(
                  "shrink-0 snap-start",
                  pinned ? "w-[var(--ios-w,780px)] origin-center" : "w-[86vw] sm:w-[min(78vw,740px)]",
                )}
              >
                <article className="dx-ios-card overflow-hidden rounded-[clamp(20px,2vw,28px)] bg-white shadow-[0_1px_2px_rgba(20,17,31,0.06),0_40px_80px_-40px_rgba(43,27,98,0.45)]">
                  <div
                    className={cn("relative p-[2%] max-sm:p-2", pinned ? "h-[var(--ios-mh,460px)]" : i !== CARDS.length - 1 && "aspect-[16/10]")}
                    style={{ background: card.tint }}
                  >
                    {card.media(i === step)}
                  </div>
                  <div ref={i === 0 ? metaRef : undefined} className="flex items-center gap-4 px-5 py-3.5 sm:gap-5 sm:px-6 sm:py-4">
                    <span className="dx-num text-[clamp(26px,2.2vw,34px)] font-semibold leading-none tracking-[-0.04em] text-[color:var(--dx-violet)]">0{i + 1}</span>
                    <span className="min-w-0 flex-1">
                      <span className="block text-[clamp(19px,1.6vw,24px)] font-semibold leading-tight tracking-[-0.025em] text-[color:var(--dx-ink)]">{card.title}</span>
                      <span className="mt-0.5 block text-[15px] leading-snug text-[color:var(--dx-ink-2)]">{card.line}</span>
                    </span>
                    <span className="shrink-0">{card.mark}</span>
                  </div>
                </article>
              </li>
            ))}
          </ul>
        </div>
      </div>
    </Sheet>
  );
}
