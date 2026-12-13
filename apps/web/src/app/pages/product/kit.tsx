import { useEffect, useRef, useState, type ComponentType, type CSSProperties, type ReactNode, type RefObject } from "react";
import { cn } from "../../../lib/cn";
import { afterScrollRead, clamp01, onScrollFrame, reducedMotion, useScrollFrame } from "../../../lib/scrollFrame";
import { HeroAtmosphere } from "../../../components/dx/HeroAtmosphere";
import { Container } from "../../../components/dx/Section";

/**
 * The scroll kit for the product pages. Every part reads the page's one
 * scroll scheduler (`onScrollFrame`), writes a CSS variable, and lets
 * styles/product.css turn it into a transform. Reduced motion and phones get
 * the same parts, still and in order. Pick parts per page; do not stack them
 * all on one page.
 *
 *   RiseHero    dusk header; the product is on screen at once and rises from tilted to flat
 *   TabStage    pinned stage; a row of tabs advances left to right as the page scrolls
 *   PinnedRail  pinned horizontal carousel of large cards
 *   StackCards  large cards that stack over each other as the page scrolls
 *   PhoneStage  one large pinned phone; its screen changes as the points beside it advance
 *   ScrollTilt  a large capture tilts up to flat as it comes on screen
 *   Parallax    a layer that drifts at its own speed
 *   CountUp     a number that counts up once in view
 *   Marquee     a row of logos or chips that slides forever
 *   Title       a two-tone title (ink or white, then violet or lilac)
 *   Shot, Crop, PhoneScreen, Phone, BrowserFrame   real media, shown large; Shot and Crop take a phone crop
 *   useScrollFrame, useScrollVar, useMounted   for a page's own scroll motion and browser-only logos
 */

/* ───────────────────────── shared ───────────────────────── */

export type Tint = "dusk" | "blue" | "rose" | "violet" | "lilac" | "dusk-violet";
export const TINT: Record<Tint, string> = {
  dusk: "dxp-tint-dusk",
  blue: "dxp-tint-blue",
  rose: "dxp-tint-rose",
  violet: "dxp-tint-violet",
  lilac: "dxp-tint-lilac",
  "dusk-violet": "dxp-tint-dusk-violet",
};

/** Media for a tab or card: a node, or a function of whether it is the one on show (a `Video` takes that as `active`). */
export type Slot = ReactNode | ((active: boolean) => ReactNode);
const render = (slot: Slot, active: boolean) => (typeof slot === "function" ? slot(active) : slot);

/** True from the first effect on, so logo grids render only in the browser (inline marks bloat the prerendered page). */
export function useMounted() {
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  return mounted;
}

export { useScrollFrame, useScrollVar } from "../../../lib/scrollFrame";

/** Whether a stage should pin: wide enough, and motion allowed. False in the prerendered page. */
function usePinned(minWidth = 768) {
  const [pinned, setPinned] = useState(false);
  useEffect(() => {
    const wide = window.matchMedia(`(min-width: ${minWidth}px) and (prefers-reduced-motion: no-preference)`);
    const sync = () => setPinned(wide.matches);
    sync();
    wide.addEventListener("change", sync);
    return () => wide.removeEventListener("change", sync);
  }, [minWidth]);
  return pinned;
}

/**
 * For a swipe track (phones): the index of the item most in view, so a counter
 * can follow it. Items are the track's children; `on` turns it off (a pinned stage counts by scroll).
 */
export function useTrackStep(trackRef: RefObject<HTMLElement>, on = true) {
  const [step, setStep] = useState(0);
  useEffect(() => {
    const track = trackRef.current;
    if (!track || !on || typeof IntersectionObserver === "undefined") return;
    const items = Array.from(track.children) as HTMLElement[];
    const io = new IntersectionObserver(
      (entries) => {
        for (const entry of entries) if (entry.isIntersecting) setStep(items.indexOf(entry.target as HTMLElement));
      },
      { root: track, threshold: 0.6 },
    );
    items.forEach((item) => io.observe(item));
    return () => io.disconnect();
  }, [trackRef, on]);
  return [step, setStep] as const;
}

/** "01 / 04" with a line that fills: where a track or stage is. */
export function StepCounter({ step, n, dark, className }: { step: number; n: number; dark?: boolean; className?: string }) {
  return (
    <div className={cn("flex shrink-0 items-center gap-4", className)} aria-hidden>
      <span className={cn("relative h-[2px] w-24 overflow-hidden rounded-full md:w-28", dark ? "bg-white/15" : "bg-[color:var(--dx-hair-2)]")}>
        <span className="absolute inset-0 origin-left bg-[color:var(--dx-violet-2)] transition-transform duration-500" style={{ transform: `scaleX(${(step + 1) / n})` }} />
      </span>
      <span className={cn("dx-num text-[14px] font-medium", dark ? "text-white/70" : "text-[color:var(--dx-ink-2)]")}>
        {String(step + 1).padStart(2, "0")} / {String(n).padStart(2, "0")}
      </span>
    </div>
  );
}

/* ───────────────────────── Title ───────────────────────── */

/**
 * A two-tone title: the first part ink (white on dark), the second `dx-accent`.
 * `inline` sets both parts on one line; otherwise each is its own line.
 * `line` is the one short sentence under it.
 */
export function Title({
  lines,
  line,
  as: Tag = "h2",
  size = "section",
  inline,
  center,
  dark,
  className,
  id,
}: {
  lines: [string, string];
  line?: ReactNode;
  as?: "h1" | "h2" | "h3";
  size?: "page" | "section" | "small";
  inline?: boolean;
  center?: boolean;
  dark?: boolean;
  className?: string;
  id?: string;
}) {
  const sizes = {
    page: "text-[clamp(42px,5.4vw,80px)] leading-[0.98] tracking-[-0.048em]",
    section: "text-[clamp(32px,3.9vw,56px)] leading-[1.02] tracking-[-0.04em]",
    small: "text-[clamp(26px,2.6vw,38px)] leading-[1.06] tracking-[-0.035em]",
  }[size];
  return (
    <div className={cn("dx-glide", center && "text-center", className)}>
      <Tag id={id} className={cn("scroll-mt-28 font-semibold [text-wrap:balance]", sizes)}>
        {inline ? (
          <>
            {lines[0]} <span className="dx-accent">{lines[1]}</span>
          </>
        ) : (
          <>
            <span className="block">{lines[0]}</span>
            <span className="dx-accent block">{lines[1]}</span>
          </>
        )}
      </Tag>
      {line && <p className={cn("dx-lead dx-lines mt-4", dark ? "text-white/70" : "text-[color:var(--dx-ink-2)]", center && "mx-auto")}>{line}</p>}
    </div>
  );
}

/* ───────────────────────── RiseHero ───────────────────────── */

/**
 * The dusk header of a product page. The title is short so the product sits
 * on screen at once (1440x900 and 1212x1122); as the page scrolls the media
 * rises from tilted to flat, the sky drifts slower than the page, and the
 * words fall back. After the home hero (`DuskHero`), without its pin.
 *
 * - `layout="stack"`: words centred, the media under them, full width (`mediaClass` sets its width).
 * - `layout="split"`: words on the left, the media on the right; the media brings its own motion (no tilt).
 * - `extra`: anything under the buttons in the words column (store cards on /ios).
 * - `below`: anything on the sky after the media (download cards on /desktop).
 * - `tilt={false}`: the media stays flat (a row with buttons in it); the sky and clouds still move.
 * - `bank={false}`: no cloud bank behind the media (a wall of logos reads better on clear sky).
 */
export function RiseHero({
  title,
  lead,
  ctas,
  note,
  extra,
  media,
  below,
  layout = "stack",
  mediaClass = "w-[min(1240px,calc(100vw-40px))]",
  tilt = true,
  bank = true,
  id,
}: {
  title: [string, string];
  lead?: ReactNode;
  ctas?: ReactNode;
  note?: ReactNode;
  extra?: ReactNode;
  media: ReactNode;
  below?: ReactNode;
  layout?: "stack" | "split";
  mediaClass?: string;
  tilt?: boolean;
  bank?: boolean;
  id?: string;
}) {
  const ref = useRef<HTMLElement>(null);
  const anchor = useRef<HTMLDivElement>(null);
  const last = useRef(-1);
  const travel = useRef(0);

  useScrollFrame(() => {
    const node = ref.current;
    const mark = anchor.current;
    if (!node || !mark) return;
    // Past the rise: nothing to read or write until the page comes back up.
    if (last.current === 1 && travel.current && window.scrollY >= travel.current) return;
    // The media is flat once its (untilted) top reaches the header.
    const nav = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--dx-nav-h")) || 72;
    const start = mark.getBoundingClientRect().top + window.scrollY;
    travel.current = Math.max(200, start - nav - 24);
    const p = clamp01(window.scrollY / travel.current);
    if (Math.abs(p - last.current) < 0.001) return;
    last.current = p;
    afterScrollRead(() => node.style.setProperty("--p", p.toFixed(4)));
  });

  const split = layout === "split";
  const words = (
    <div className={cn("dxp-copy will-change-transform", !split && "flex flex-col items-center text-center")}>
      <h1 className="text-[clamp(42px,5.4vw,80px)] font-semibold leading-[0.98] tracking-[-0.048em] [text-wrap:balance]">
        <span className="block">{title[0]}</span>
        <span className="dx-accent block">{title[1]}</span>
      </h1>
      {lead && <p className="dx-lead dx-lines mt-5 text-white/72 [text-wrap:balance]">{lead}</p>}
      {/* Phones: the buttons stack, each the full width, so a pair never has two sizes. */}
      {ctas && <div className={cn("mt-7 flex flex-wrap items-center gap-3 max-sm:w-full max-sm:flex-col max-sm:items-stretch max-sm:[&>*]:w-full", !split && "justify-center")}>{ctas}</div>}
      {note && <div className="mt-4 text-[14px] text-white/65">{note}</div>}
      {extra && <div className="mt-8 w-full">{extra}</div>}
    </div>
  );

  return (
    <section id={id} ref={ref} className="dxp-rise dx-dark relative overflow-clip bg-[#07061a] text-white">
      <div aria-hidden className="dxp-sky absolute inset-0 will-change-transform">
        <HeroAtmosphere />
      </div>
      {split ? (
        <Container className="relative z-[4] grid grid-cols-1 items-center gap-10 pb-[clamp(44px,6vw,88px)] pt-[calc(var(--dx-nav-h)+clamp(20px,3.6vh,52px))] lg:grid-cols-[minmax(0,1fr)_minmax(0,1.05fr)] lg:gap-8">
          {words}
          <div ref={anchor}><div className="dxp-split">{media}</div></div>
        </Container>
      ) : (
        <>
          {/* Above the media, so nothing covers a button. */}
          <Container className="relative z-[4] pt-[calc(var(--dx-nav-h)+clamp(18px,3.2vh,46px))]">{words}</Container>
          <div ref={anchor} className={cn("relative z-[3] mx-auto mt-[clamp(20px,3vh,42px)]", mediaClass)}>
            <div aria-hidden className="dxp-glow pointer-events-none absolute inset-x-[8%] top-[8%] h-[70%] rounded-[50%] bg-[radial-gradient(closest-side,rgba(124,92,255,0.48),transparent)] blur-2xl" />
            <div className={cn("relative", tilt && "dxp-tilt will-change-transform")}>{media}</div>
          </div>
          {below ? <div className="relative z-[3] pb-[clamp(36px,4.5vw,60px)] pt-[clamp(22px,3vw,40px)]">{below}</div> : <div className="h-[clamp(36px,4.5vw,72px)]" />}
        </>
      )}
    </section>
  );
}

/* ───────────────────────── TabStage ───────────────────────── */

export type StageTab = {
  id: string;
  /** The tab's word ("Lanes"). */
  label: string;
  icon?: ComponentType<{ className?: string }>;
  /** The caption's bold start ("Every task in its own lane.") and the rest. */
  title: string;
  line?: string;
  /** One large full window or recording. */
  media: Slot;
};

/**
 * A pinned stage: tabs in a row advance left to right with a filling line as
 * the page scrolls, and one large window shows per tab (Devin's "From problem
 * to merged PR", tessel's step rail). Clicking a tab scrolls to it. Phones and
 * reduced motion get every tab in order, unpinned.
 *
 * `step`: page scroll per tab, in vh. `aspect`: the media's width / height.
 * `line` shows when the stage is unpinned; pinned, the active tab's caption takes its place.
 */
export function TabStage({ tabs, title, line, tone = "char", step = 55, aspect = 1.6, id, className }: { tabs: StageTab[]; title: [string, string]; line?: string; tone?: "char" | "paper"; step?: number; aspect?: number; id?: string; className?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const pinned = usePinned();
  const [index, setIndex] = useState(0);
  const dark = tone === "char";
  const n = tabs.length;

  useScrollFrame(() => {
    const root = ref.current;
    if (!root || !pinned) return;
    const r = root.getBoundingClientRect();
    const travel = root.offsetHeight - window.innerHeight;
    if (travel <= 0 || r.bottom < 0 || r.top > window.innerHeight) return;
    const t = clamp01(-r.top / travel);
    afterScrollRead(() => root.style.setProperty("--t", t.toFixed(4)));
    const next = Math.min(n - 1, Math.floor(t * n));
    setIndex((current) => (current === next ? current : next));
  });

  const jump = (i: number) => {
    const root = ref.current;
    if (!root || !pinned) return setIndex(i);
    const travel = root.offsetHeight - window.innerHeight;
    const top = root.getBoundingClientRect().top + window.scrollY;
    window.scrollTo({ top: top + ((i + 0.55) / n) * travel, behavior: "smooth" });
  };

  const active = tabs[index] ?? tabs[0];
  const muted = dark ? "text-white/70" : "text-[color:var(--dx-ink-2)]";
  const strong = dark ? "text-white" : "text-[color:var(--dx-ink)]";

  if (!pinned) {
    return (
      <section id={id} className={cn("dx-sheet scroll-mt-24", dark ? "dx-sheet-char dx-dark" : "dxp-tint-lilac text-[color:var(--dx-ink)]", className)}>
        <Container className="py-[clamp(48px,6vw,84px)]">
          <Title lines={title} line={line} dark={dark} />
          <ol className="mt-10 flex flex-col gap-12">
            {tabs.map((tab) => (
              <li key={tab.id} className="dx-glide">
                <p className={cn("flex items-center gap-2.5 text-[13px] font-semibold uppercase tracking-[0.08em]", dark ? "text-[color:var(--dx-lilac)]" : "text-[color:var(--dx-violet-ink)]")}>
                  {tab.icon && <tab.icon className="h-4 w-4" />}
                  {tab.label}
                </p>
                <p className={cn("mt-2 text-[17px] leading-snug", muted)}>
                  <span className={cn("font-semibold", strong)}>{tab.title}</span> {tab.line}
                </p>
                <div className="mt-4 overflow-hidden rounded-[14px] shadow-[0_30px_60px_-30px_rgba(6,3,20,0.7)]">{render(tab.media, true)}</div>
              </li>
            ))}
          </ol>
        </Container>
      </section>
    );
  }

  return (
    <section id={id} className={cn("dx-sheet scroll-mt-24", dark ? "dx-sheet-char dx-dark" : "dxp-tint-lilac text-[color:var(--dx-ink)]", className)}>
      {/* One background for the whole pinned height: the dusk mist rising from the floor (dark), or the lilac stage (light). Never half a sheet. */}
      {dark && (
        <div aria-hidden className="dx-sheet-bg">
          <img src="/images/redesign/mist-dark.webp" alt="" loading="lazy" decoding="async" className="absolute inset-0 h-full w-full object-cover object-[50%_85%] opacity-70" />
          <div className="absolute inset-0 bg-[linear-gradient(180deg,#110f1a_0%,rgba(17,15,26,0.7)_40%,rgba(17,15,26,0.25)_100%)]" />
        </div>
      )}
      <div ref={ref} className="relative" style={{ height: `calc(100svh + ${n * step}vh)`, ["--n" as string]: n } as CSSProperties}>
        <div className="sticky top-0 flex h-[100svh] flex-col justify-start pb-[clamp(16px,2.4vh,28px)] pt-[calc(var(--dx-nav-h)+clamp(14px,2.2vh,26px))]">
          <Container className="flex shrink-0 flex-col gap-3.5">
            {/* The title, and right after it the caption of the tab on show: one line to read, not two ends of the page. */}
            <div className="flex items-baseline gap-x-6 gap-y-1">
              <Title lines={title} size="small" inline dark={dark} className="shrink-0" />
              <span aria-hidden className={cn("hidden h-6 w-px shrink-0 self-center lg:block", dark ? "bg-white/20" : "bg-[color:var(--dx-hair-2)]")} />
              <p key={active.id} className={cn("dx-swap hidden min-w-0 text-[17px] leading-snug lg:block", muted)}>
                <span className={cn("font-semibold", strong)}>{active.title}</span> {active.line}
              </p>
            </div>
            <div role="tablist" aria-label={`${title[0]} ${title[1]}`} className="flex gap-1.5">
              {tabs.map((tab, i) => {
                const on = i === index;
                return (
                  <button
                    key={tab.id}
                    type="button"
                    role="tab"
                    aria-selected={on}
                    onClick={() => jump(i)}
                    className={cn(
                      "group relative flex min-w-0 flex-1 items-center justify-center gap-2 rounded-[12px] px-2 pb-3 pt-2.5 text-[14.5px] font-semibold tracking-[-0.01em] transition-colors",
                      on ? strong : dark ? "text-white/65 hover:text-white" : "text-[color:var(--dx-ink-2)] hover:text-[color:var(--dx-ink)]",
                      on && (dark ? "bg-white/[0.08]" : "bg-white shadow-[var(--dx-shadow)]"),
                    )}
                  >
                    {tab.icon && <tab.icon className={cn("h-4 w-4 shrink-0", tabs.length <= 5 ? "hidden md:block" : "hidden xl:block", on && (dark ? "text-[color:var(--dx-lilac)]" : "text-[color:var(--dx-violet)]"))} />}
                    <span className="truncate">{tab.label}</span>
                    <span aria-hidden className={cn("absolute inset-x-2 bottom-1 h-[3px] overflow-hidden rounded-full", dark ? "bg-white/12" : "bg-[rgba(75,47,214,0.14)]")}>
                      {on && <span className="dxp-tab-fill block h-full w-full rounded-full bg-[color:var(--dx-violet)] shadow-[0_0_10px_rgba(109,74,255,0.7)]" style={{ ["--i" as string]: i } as CSSProperties} />}
                    </span>
                  </button>
                );
              })}
            </div>
            <p key={`${active.id}-m`} className={cn("dx-swap text-[15px] leading-snug lg:hidden", muted)}>
              <span className={cn("font-semibold", strong)}>{active.title}</span> {active.line}
            </p>
          </Container>
          {/* Full crisp window sized to the viewport height so bottom controls and charts stay razor-sharp (no white fade washout). */}
          <Container className="relative mt-[clamp(14px,2vh,22px)] flex min-h-0 flex-1 items-center justify-center">
            <div
              className="relative w-full shrink-0 overflow-hidden rounded-[16px] bg-[#0b0919] shadow-[0_0_0_1px_rgba(255,255,255,0.1),0_40px_90px_-36px_rgba(20,10,60,0.65)]"
              style={{ aspectRatio: String(aspect), maxWidth: `min(100%, calc((100svh - var(--dx-nav-h) - 188px) * ${aspect}))` }}
            >
              {tabs.map((tab, i) => (
                <div key={tab.id} aria-hidden={i !== index} className="dxp-slide absolute inset-0" style={{ ["--i" as string]: i }}>
                  {render(tab.media, i === index)}
                </div>
              ))}
            </div>
          </Container>
        </div>
      </div>
    </section>
  );
}

/* ───────────────────────── PinnedRail ───────────────────────── */

export type RailCard = { id: string; title: string; line: string; media: Slot; tint?: Tint };

/** 0 to 1 with a rest at each end: a card holds still for a while before the next slides in. */
const settle = (f: number) => {
  const x = clamp01((f - 0.34) / 0.32);
  return x * x * (3 - 2 * x);
};

/**
 * A pinned horizontal carousel (Overstory's "Products we helped grow"): the
 * stage holds while the page scrolls and large cards slide sideways, one at a
 * time. The card on show sits whole in the middle with its caption; it rests
 * there before the next slides in, so at rest no card or caption is cut. The
 * cards beside it are dimmed peeks without captions. A counter fills as it
 * goes. Phones swipe through the cards (they snap, with a counter and a peek
 * of the next card); `phoneAspect` is the card's shape there.
 */
export function PinnedRail({ cards, title, line, tone = "paper", aspect = 1.6, phoneAspect = 0.92, id, className }: { cards: RailCard[]; title: [string, string]; line?: string; tone?: "paper" | "char"; aspect?: number; phoneAspect?: number; id?: string; className?: string }) {
  const sectionRef = useRef<HTMLDivElement>(null);
  const trackRef = useRef<HTMLUListElement>(null);
  const pinned = usePinned();
  const [step, setStep] = useTrackStep(trackRef, !pinned);
  const dark = tone === "char";
  const n = cards.length;

  useEffect(() => {
    const section = sectionRef.current;
    const track = trackRef.current;
    if (!section || !track) return;
    if (!pinned) {
      section.style.height = "";
      track.style.transform = "";
      return;
    }
    // Scroll per card: most of a screen, so each card can rest before the next.
    const size = () => {
      section.style.height = `${Math.round(window.innerHeight * (1 + (n - 1) * 0.75))}px`;
    };
    size();
    window.addEventListener("resize", size);
    // The cards beside the one on show sit off to the side, where a lazy picture never loads: load them now, so a peek is a real picture.
    track.querySelectorAll("img[loading=lazy]").forEach((img) => img.setAttribute("loading", "eager"));
    const off = onScrollFrame(() => {
      const r = section.getBoundingClientRect();
      if (r.bottom < 0 || r.top > window.innerHeight) return;
      const travel = section.offsetHeight - window.innerHeight;
      const seg = (travel > 0 ? clamp01(-r.top / travel) : 0) * (n - 1);
      const i = Math.min(n - 2, Math.floor(seg));
      const at = n > 1 ? i + settle(seg - i) : 0;
      const items = track.children;
      const pitch = items.length > 1 ? (items[1] as HTMLElement).offsetLeft - (items[0] as HTMLElement).offsetLeft : 0;
      afterScrollRead(() => {
        track.style.transform = `translate3d(${(-at * pitch).toFixed(1)}px, 0, 0)`;
        track.style.setProperty("--at", at.toFixed(4));
      });
      const next = Math.round(at);
      setStep((current) => (current === next ? current : next));
    });
    return () => {
      off();
      window.removeEventListener("resize", size);
      section.style.height = "";
      track.style.transform = "";
    };
  }, [n, pinned, setStep]);

  const counter = <StepCounter step={step} n={n} dark={dark} />;

  return (
    <section id={id} className={cn("dx-sheet scroll-mt-24", dark ? "dx-sheet-char dx-dark" : "dx-sheet-paper", className)}>
      <div ref={sectionRef} className="relative" style={{ ["--a" as string]: aspect, ["--pa" as string]: phoneAspect } as CSSProperties}>
        <div className={cn("[--cw:min(84vw,1080px,calc((100svh-var(--dx-nav-h)-220px)*var(--a)))]", pinned && "md:sticky md:top-0 md:flex md:h-[100svh] md:flex-col md:justify-center md:overflow-hidden md:pb-6 md:pt-[calc(var(--dx-nav-h)+12px)]")}>
          <Container className="pb-5 pt-[clamp(48px,6vw,80px)] md:pb-[clamp(14px,2vh,22px)] md:pt-0">
            <div className="flex flex-col gap-5 md:flex-row md:items-end md:justify-between">
              <Title lines={title} line={line} dark={dark} size="section" />
              {counter}
            </div>
          </Container>
          <ul
            ref={trackRef}
            className={cn(
              "dx-noscroll flex snap-x snap-mandatory items-start gap-3 overflow-x-auto scroll-px-5 px-5 pb-[clamp(44px,7vw,64px)] sm:scroll-px-8 sm:px-8 md:gap-6",
              pinned && "will-change-transform md:overflow-visible md:px-[calc((100vw-var(--cw))/2)] md:pb-0",
            )}
          >
            {cards.map((card, i) => {
              const on = i === step;
              return (
                <li key={card.id} className="w-[84vw] shrink-0 snap-start md:w-[var(--cw)]">
                  <div className={pinned ? "dxp-rail-card" : undefined} style={{ ["--i" as string]: i }}>
                    <div className={cn("flex aspect-[var(--pa)] items-center justify-center overflow-hidden rounded-[22px] p-[4%] [container-type:size] md:aspect-[var(--a)] md:rounded-[26px] md:p-[3%]", TINT[card.tint ?? "dusk"])}>
                      {render(card.media, pinned ? on : true)}
                    </div>
                  </div>
                  <p data-cap className={cn("mt-3.5 flex items-start gap-3 px-1 text-[16px] leading-snug transition-opacity duration-300 md:items-center", dark ? "text-white/72" : "text-[color:var(--dx-ink-2)]", !on && "opacity-0")}>
                    <span className="dx-num grid h-7 w-7 shrink-0 place-items-center rounded-full bg-[color:var(--dx-violet)] text-[12.5px] font-semibold text-white">{i + 1}</span>
                    <span>
                      <span className={cn("font-semibold", dark ? "text-white" : "text-[color:var(--dx-ink)]")}>{card.title}</span> {card.line}
                    </span>
                  </p>
                </li>
              );
            })}
          </ul>
        </div>
      </div>
    </section>
  );
}

/* ───────────────────────── StackCards ───────────────────────── */

/**
 * `media` sits in the room the card has left under (or beside) its words; wrap it in `Fit` so it
 * takes that room whole, as large as it can be without being cut.
 */
export type StackCard = { id: string; title: [string, string]; line: string; media: ReactNode; tint?: Tint; /** Where the media sits: under the words, or beside them. */ layout?: "under" | "beside" };

/** "One sentence. Another." as one line per sentence, so neither breaks mid-way on a wide screen. */
const sentences = (line: string) =>
  line
    .split(/(?<=\.)\s+/)
    .filter(Boolean)
    .map((part, i) => <span key={i}>{part}</span>);

/**
 * Large cards that pin one after another; each new card slides over the last,
 * which sinks back and dims. Each card fills the screen under the header (so
 * no empty sheet shows below it): a tinted stage with a short title and one
 * large piece of media. Phones get the cards in order, each as tall as it needs.
 */
export function StackCards({ cards, className }: { cards: StackCard[]; className?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  useScrollFrame(() => {
    const root = ref.current;
    if (!root) return;
    const items = Array.from(root.querySelectorAll<HTMLElement>("[data-stack]"));
    const vh = window.innerHeight;
    items.forEach((item, i) => {
      const next = items[i + 1];
      if (!next) return;
      const top = next.getBoundingClientRect().top;
      const pin = parseFloat(getComputedStyle(next).top) || 0;
      const k = clamp01((vh - top) / Math.max(1, vh - pin));
      afterScrollRead(() => item.style.setProperty("--k", k.toFixed(3)));
    });
  });
  return (
    <div ref={ref} className={cn("flex flex-col gap-6 md:gap-[14vh]", className)}>
      {cards.map((card, i) => (
        <article
          key={card.id}
          data-stack
          className={cn("dxp-stack-card dx-dark relative overflow-hidden rounded-[clamp(22px,2.4vw,34px)] text-white md:sticky md:top-[var(--stack-top)] md:h-[min(740px,calc(100svh-var(--dx-nav-h)-36px-var(--stack-off)))]", TINT[card.tint ?? "dusk"])}
          style={{ ["--stack-top" as string]: `calc(var(--dx-nav-h) + 12px + ${i * 10}px)`, ["--stack-off" as string]: `${(cards.length - 1) * 10}px` } as CSSProperties}
        >
          {card.layout === "beside" ? (
            <div className="grid h-full grid-cols-1 items-center gap-6 p-[clamp(20px,3.2vw,44px)] md:grid-cols-[minmax(0,0.62fr)_minmax(0,1fr)]">
              <Title lines={card.title} line={sentences(card.line)} dark size="section" />
              <div className="flex min-h-0 items-center justify-center md:h-full md:[container-type:size]">{card.media}</div>
            </div>
          ) : (
            <div className="flex h-full flex-col px-[clamp(18px,3.2vw,44px)] pb-[clamp(18px,2.4vh,30px)] pt-[clamp(18px,2.4vh,30px)]">
              <div className="flex shrink-0 flex-col gap-2.5 md:flex-row md:items-end md:justify-between md:gap-8">
                <Title lines={card.title} size="small" dark className="shrink-0" />
                <p className="dx-lead dx-lines text-white/75 md:text-right">{sentences(card.line)}</p>
              </div>
              <div className="mt-[clamp(12px,1.8vh,22px)] flex min-h-0 flex-1 items-center justify-center md:[container-type:size]">{card.media}</div>
            </div>
          )}
        </article>
      ))}
    </div>
  );
}

/**
 * Holds media of a known shape (`aspect`, width / height) whole in the room a
 * `StackCards` card (or any box with `container-type: size`) has left: as wide
 * as that room allows, or less when the room is short. Phones get the full width.
 */
export function Fit({ aspect, children, className, style }: { aspect: number; children: ReactNode; className?: string; style?: CSSProperties }) {
  return (
    <div
      className={cn("relative w-full md:w-[min(100cqw,calc(100cqh*var(--fa)))]", className)}
      style={{ ["--fa" as string]: aspect, ...style } as CSSProperties}
    >
      {children}
    </div>
  );
}

/* ───────────────────────── PhoneStage ───────────────────────── */

export type PhoneStep = {
  id: string;
  title: string;
  line: string;
  /** The phone's screen: a real screen image or a coded one, filling the phone. */
  screen: ReactNode;
  /** What lands beside the list while this step is on show (a notification, a status), so the column under the steps is never empty. */
  note?: ReactNode;
};

/**
 * One large phone that stays on screen while the points beside it advance
 * with the page (Overstory's "seed to canopy", with a phone). The active point
 * opens; the phone's screen changes with it. Phones get each point with its
 * own phone, in order.
 */
export function PhoneStage({ steps, title, line, step = 60, id, className }: { steps: PhoneStep[]; title: [string, string]; line?: string; step?: number; id?: string; className?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const pinned = usePinned();
  const [index, setIndex] = useState(0);
  const n = steps.length;

  useScrollFrame(() => {
    const root = ref.current;
    if (!root || !pinned) return;
    const r = root.getBoundingClientRect();
    const travel = root.offsetHeight - window.innerHeight;
    if (travel <= 0 || r.bottom < 0 || r.top > window.innerHeight) return;
    const t = clamp01(-r.top / travel);
    afterScrollRead(() => root.style.setProperty("--t", t.toFixed(4)));
    const next = Math.min(n - 1, Math.floor(t * n));
    setIndex((current) => (current === next ? current : next));
  });

  const jump = (i: number) => {
    const root = ref.current;
    if (!root || !pinned) return setIndex(i);
    const travel = root.offsetHeight - window.innerHeight;
    const top = root.getBoundingClientRect().top + window.scrollY;
    window.scrollTo({ top: top + ((i + 0.55) / n) * travel, behavior: "smooth" });
  };

  const backdrop = (
    <div aria-hidden className="dx-sheet-bg">
      <img src="/images/redesign/mist-dark.webp" alt="" loading="lazy" decoding="async" className="absolute inset-x-0 bottom-0 h-[70%] w-full object-cover" />
      <div className="absolute inset-0 bg-[linear-gradient(180deg,#110f1a_0%,rgba(17,15,26,0.6)_45%,rgba(17,15,26,0.2)_100%)]" />
    </div>
  );

  if (!pinned) {
    return (
      <section id={id} className={cn("dx-sheet dx-sheet-char dx-dark scroll-mt-24", className)}>
        {backdrop}
        <Container className="relative py-[clamp(48px,6vw,84px)]">
          <Title lines={title} line={line} dark />
          <ol className="mt-10 flex flex-col gap-12">
            {steps.map((s, i) => (
              <li key={s.id} className="flex flex-col items-center text-center">
                <p className="text-[19px] font-semibold text-white">
                  <span className="dx-num mr-2 text-[14px] text-[color:var(--dx-lilac)]">0{i + 1}</span>
                  {s.title}
                </p>
                <p className="mt-1 max-w-[34ch] text-[16px] text-white/70">{s.line}</p>
                <Phone glow className="mt-5 w-[min(68vw,290px)]">
                  {s.screen}
                </Phone>
              </li>
            ))}
          </ol>
        </Container>
      </section>
    );
  }

  return (
    <section id={id} className={cn("dx-sheet dx-sheet-char dx-dark scroll-mt-24", className)}>
      {backdrop}
      <div ref={ref} className="relative" style={{ height: `calc(100svh + ${n * step}vh)`, ["--n" as string]: n }}>
        <div className="sticky top-0 flex h-[100svh] items-center pb-[clamp(16px,2.4vh,28px)] pt-[calc(var(--dx-nav-h)+clamp(10px,1.8vh,20px))]">
          <Container className="grid h-full grid-cols-[minmax(0,1fr)_auto] items-center gap-[clamp(32px,6vw,96px)]">
            {/* Centred against the phone: the title, the steps, then the active step's note, so the column is full and balanced. */}
            <div className="self-center">
              <Title lines={title} line={line} dark />
              <ol className="relative mt-[clamp(18px,3vh,34px)] flex flex-col gap-1.5">
                {steps.map((s, i) => {
                  const on = i === index;
                  return (
                    <li key={s.id}>
                      <button
                        type="button"
                        onClick={() => jump(i)}
                        aria-current={on ? "step" : undefined}
                        className={cn(
                          "relative w-full rounded-[16px] px-4 py-3 text-left transition-[background-color,opacity,box-shadow] duration-300",
                          on ? "bg-white/[0.1] opacity-100 ring-1 ring-white/[0.16] shadow-[0_16px_40px_-20px_rgba(124,92,255,0.55)]" : "opacity-50 hover:bg-white/[0.04] hover:opacity-80",
                        )}
                      >
                        <span aria-hidden className={cn("absolute bottom-3 left-0 top-3 w-[3px] rounded-full transition-opacity duration-300", on ? "bg-[color:var(--dx-violet-2)] opacity-100" : "opacity-0")} />
                        <span className={cn("flex items-baseline gap-3 text-[clamp(19px,1.6vw,23px)] font-semibold tracking-[-0.02em] transition-colors", on ? "text-white" : "text-white/75")}>
                          <span className={cn("dx-num text-[13px]", on ? "text-[color:var(--dx-lilac)]" : "text-white/55")}>0{i + 1}</span>
                          {s.title}
                        </span>
                        {/* Every step keeps its line, so the list never jumps; only the active step is lit. */}
                        <span className={cn("block pl-8 pt-1 text-[16px] leading-snug transition-colors", on ? "text-white/85" : "text-white/60")}>{s.line}</span>
                      </button>
                    </li>
                  );
                })}
              </ol>
              {steps.some((s) => s.note) && (
                <div className="relative mt-[clamp(16px,2.6vh,28px)] min-h-[92px]">
                  <div key={steps[index]?.id} className="dx-swap">
                    {steps[index]?.note}
                  </div>
                </div>
              )}
            </div>
            <div className="relative flex h-full items-center justify-center">
              <div aria-hidden className="absolute left-1/2 top-1/2 h-[80%] w-[150%] -translate-x-1/2 -translate-y-1/2 rounded-[50%] bg-[radial-gradient(closest-side,rgba(124,92,255,0.45),transparent)] blur-2xl" />
              <Phone glow className="relative h-[min(100%,740px)] w-auto">
                {steps.map((s, i) => (
                  <div key={s.id} aria-hidden={i !== index} className="dxp-slide absolute inset-0" style={{ ["--i" as string]: i }}>
                    {s.screen}
                  </div>
                ))}
              </Phone>
            </div>
          </Container>
        </div>
      </div>
    </section>
  );
}

/* ───────────────────────── ScrollTilt, Parallax ───────────────────────── */

/** A large capture that tilts up from lying back to flat as it comes on screen. Flat on phones, without the script and under reduced motion. */
export function ScrollTilt({ children, className }: { children: ReactNode; className?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const inner = useRef<HTMLDivElement>(null);
  useScrollFrame(() => {
    const node = ref.current;
    if (!node || !inner.current) return;
    const r = node.getBoundingClientRect();
    const vh = window.innerHeight;
    if (r.top > vh || r.bottom < 0) return;
    const v = clamp01(Math.min(vh - r.top, r.bottom) / (vh * 0.5));
    afterScrollRead(() => inner.current?.style.setProperty("--v", v.toFixed(4)));
  });
  return (
    <div ref={ref} className={className}>
      <div ref={inner} className="dxp-tiltin will-change-transform">
        {children}
      </div>
    </div>
  );
}

/** Moves a layer by `speed` times its distance from the middle of the screen (negative drifts up). */
export function Parallax({ speed = 0.12, children, className, style }: { speed?: number; children: ReactNode; className?: string; style?: CSSProperties }) {
  const ref = useRef<HTMLDivElement>(null);
  useScrollFrame(() => {
    const node = ref.current;
    if (!node) return;
    const parent = node.parentElement ?? node;
    const r = parent.getBoundingClientRect();
    const vh = window.innerHeight;
    if (r.top > vh * 1.2 || r.bottom < -vh * 0.2) return;
    const y = (r.top + r.height / 2 - vh / 2) * -speed;
    afterScrollRead(() => node.style.setProperty("--y", `${y.toFixed(1)}px`));
  });
  return (
    <div ref={ref} className={cn("dxp-par will-change-transform", className)} style={style}>
      {children}
    </div>
  );
}

/* ───────────────────────── CountUp ───────────────────────── */

/** A number that counts up once it comes into view. The prerendered page and reduced motion show the final value. */
export function CountUp({ to, suffix = "", duration = 1400, className }: { to: number; suffix?: string; duration?: number; className?: string }) {
  const ref = useRef<HTMLSpanElement>(null);
  const [value, setValue] = useState(to);
  useEffect(() => {
    const node = ref.current;
    if (!node || reducedMotion() || typeof IntersectionObserver === "undefined") return;
    if (node.getBoundingClientRect().top < window.innerHeight * 1.05) return;
    setValue(0);
    let frame = 0;
    const io = new IntersectionObserver(
      ([entry]) => {
        if (!entry?.isIntersecting) return;
        io.disconnect();
        const start = performance.now();
        const tick = (now: number) => {
          const t = Math.min(1, (now - start) / duration);
          setValue(Math.round(to * (1 - Math.pow(1 - t, 3))));
          if (t < 1) frame = requestAnimationFrame(tick);
        };
        frame = requestAnimationFrame(tick);
      },
      { threshold: 0.6 },
    );
    io.observe(node);
    return () => {
      io.disconnect();
      cancelAnimationFrame(frame);
    };
  }, [to, duration]);
  return (
    <span ref={ref} className={cn("dx-num", className)}>
      {value}
      {suffix}
    </span>
  );
}

/* ───────────────────────── Marquee ───────────────────────── */

/** A row that slides forever (paused on hover, still under reduced motion). `seconds`: one full pass. Pass items once; it repeats them. */
export function Marquee({ items, reverse, seconds = 48, className, gap = "gap-3" }: { items: ReactNode[]; reverse?: boolean; seconds?: number; className?: string; gap?: string }) {
  return (
    <div className={cn("dxp-marquee-wrap overflow-hidden [mask-image:linear-gradient(90deg,transparent,black_36px,black_calc(100%-36px),transparent)] sm:[mask-image:linear-gradient(90deg,transparent,black_10%,black_90%,transparent)]", className)}>
      <ul className={cn("dxp-marquee flex w-max", gap, reverse && "is-rev")} style={{ ["--dur" as string]: `${seconds}s` } as CSSProperties}>
        {[0, 1].map((copy) =>
          items.map((item, i) => (
            <li key={`${copy}-${i}`} aria-hidden={copy === 1 || undefined} className="shrink-0">
              {item}
            </li>
          )),
        )}
      </ul>
    </div>
  );
}

/* ───────────────────────── ProductFinal ───────────────────────── */

/**
 * A product page's close: its own two lines on the dusk mist, under a violet
 * glow that follows the pointer, with the page's own offer. One row: the
 * primary and one secondary button, the same height; at most one text link
 * under them. Phones stack the buttons, each the full width.
 */
export function ProductFinal({ title, primary, secondary, link, children }: { title: [string, string]; primary: ReactNode; secondary?: ReactNode; link?: ReactNode; children?: ReactNode }) {
  const ref = useRef<HTMLElement>(null);
  useEffect(() => {
    const node = ref.current;
    if (!node || reducedMotion() || !window.matchMedia("(pointer: fine)").matches) return;
    let frame = 0;
    const target = { x: 0.5, y: 0.4 };
    const current = { x: 0.5, y: 0.4 };
    const step = () => {
      current.x += (target.x - current.x) * 0.12;
      current.y += (target.y - current.y) * 0.12;
      node.style.setProperty("--gx", `${(current.x * 100).toFixed(2)}%`);
      node.style.setProperty("--gy", `${(current.y * 100).toFixed(2)}%`);
      frame = Math.abs(target.x - current.x) + Math.abs(target.y - current.y) > 0.001 ? requestAnimationFrame(step) : 0;
    };
    const onMove = (event: PointerEvent) => {
      const r = node.getBoundingClientRect();
      target.x = clamp01((event.clientX - r.left) / r.width);
      target.y = clamp01((event.clientY - r.top) / r.height);
      if (!frame) frame = requestAnimationFrame(step);
    };
    node.addEventListener("pointermove", onMove);
    return () => {
      node.removeEventListener("pointermove", onMove);
      cancelAnimationFrame(frame);
    };
  }, []);
  return (
    <section ref={ref} className="dx-sheet dx-sheet-char dx-dark relative [--gx:50%] [--gy:40%]">
      <div aria-hidden className="dx-sheet-bg">
        <img src="/images/redesign/mist-dark.webp" alt="" loading="lazy" decoding="async" className="absolute inset-0 h-full w-full object-cover opacity-90" />
        <div className="absolute inset-0 bg-[linear-gradient(180deg,rgba(17,15,26,0.85)_0%,rgba(17,15,26,0.3)_55%,rgba(17,15,26,0.1)_100%)]" />
        <div className="absolute inset-0 bg-[radial-gradient(34%_46%_at_var(--gx)_var(--gy),rgba(124,92,255,0.38),transparent_70%)]" />
      </div>
      <Container className="dx-glide relative flex flex-col items-center py-[clamp(72px,8vw,128px)] text-center">
        {children}
        {/* Phones: small enough that each part of the title is one line (no word left alone on a line). */}
        <h2 className="text-[clamp(38px,6.4vw,96px)] font-semibold leading-[0.98] tracking-[-0.05em] text-white [text-wrap:balance] max-sm:text-[7.9vw] max-sm:leading-[1.04]">
          <span className="block">{title[0]}</span>
          <span className="dx-accent block">{title[1]}</span>
        </h2>
        <div className="mt-10 flex flex-wrap items-center justify-center gap-3 max-sm:w-full max-sm:flex-col max-sm:items-stretch max-sm:[&>*]:w-full">
          {primary}
          {secondary}
        </div>
        {link && (
          <div className="mt-6 inline-flex rounded-full bg-[#110e22]/60 px-4 py-1 text-[15px] ring-1 ring-white/[0.1] backdrop-blur-md">
            {link}
          </div>
        )}
      </Container>
    </section>
  );
}

/* ───────────────────────── media ───────────────────────── */

/** A phone-only crop of a capture: one panel, large enough to read at 393 px (files under /images/redesign/phone). */
export type PhoneCrop = { src: string; w: number; h: number };

/**
 * A real full-window capture at 2x with its 1x copy (captures under /r4/, /cap/ and /product/ have one).
 * `phone` swaps in a crop of one panel under 768 px, so a phone never shows a whole desktop window.
 */
export function Shot({ src, w, h, alt, sizes = "(min-width: 1280px) 1180px, 94vw", eager, phone, className }: { src: string; w: number; h: number; alt: string; sizes?: string; eager?: boolean; phone?: PhoneCrop; className?: string }) {
  const one = src.replace(/\.webp$/, "-1x.webp");
  const hasOne = src.includes("/r4/") || src.includes("/cap/") || src.includes("/product/");
  const img = (
    <img
      src={src}
      srcSet={hasOne ? `${one} ${Math.round(w / 2)}w, ${src} ${w}w` : undefined}
      sizes={hasOne ? sizes : undefined}
      width={w}
      height={h}
      loading={eager ? "eager" : "lazy"}
      decoding="async"
      alt={alt}
      className={cn("block h-auto w-full rounded-[12px]", className)}
    />
  );
  if (!phone) return img;
  return (
    <picture className="contents">
      <source media="(max-width: 767px)" srcSet={phone.src} width={phone.w} height={phone.h} />
      {img}
    </picture>
  );
}

/** A crop rectangle in the media's own pixels: x, y, width, height. */
export type CropBox = [number, number, number, number];

/**
 * Shows one part of a picture or recording (a `Video` or an `img` with `w-full h-auto`),
 * so empty areas never show and the part that matters is large. `box` is the crop on
 * wider screens (none: the whole media), `phone` the crop under 768 px. `w`, `h`: the media's size.
 */
export function Crop({ w, h, box, phone, children, className }: { w: number; h: number; box?: CropBox; phone?: CropBox; children: ReactNode; className?: string }) {
  const wide = box ?? [0, 0, w, h];
  const small = phone ?? wide;
  const vars = (name: string, [x, y, cw, ch]: CropBox) => ({
    [`--${name}a`]: `${cw} / ${ch}`,
    [`--${name}w`]: `${((w / cw) * 100).toFixed(3)}%`,
    [`--${name}l`]: `${((-x / cw) * 100).toFixed(3)}%`,
    [`--${name}t`]: `${((-y / ch) * 100).toFixed(3)}%`,
  });
  return (
    <div className={cn("relative aspect-[var(--pa)] w-full overflow-hidden md:aspect-[var(--da)]", className)} style={{ ...vars("p", small), ...vars("d", wide) } as CSSProperties}>
      <div className="absolute left-[var(--pl)] top-[var(--pt)] w-[var(--pw)] max-w-none md:left-[var(--dl)] md:top-[var(--dt)] md:w-[var(--dw)]">{children}</div>
    </div>
  );
}

/** A real iPhone screen, rounded like the device. */
export function PhoneScreen({ src, w, h, alt, className }: { src: string; w: number; h: number; alt: string; className?: string }) {
  return (
    <img
      src={src}
      width={w}
      height={h}
      loading="lazy"
      decoding="async"
      alt={alt}
      className={cn("block h-auto w-full rounded-[clamp(22px,3vw,40px)] shadow-[0_40px_80px_-30px_rgba(4,2,14,0.85)] ring-1 ring-white/10", className)}
    />
  );
}

/** An iPhone: a thin dark bezel and the island around a real (or coded) screen. Size it with a width class. */
export function Phone({ children, className, glow }: { children: ReactNode; className?: string; glow?: boolean }) {
  return (
    <div
      className={cn(
        "relative aspect-[1206/2622] rounded-[15%/7%] bg-[#0b0a10] p-[3.2%] shadow-[0_0_0_1.5px_rgba(255,255,255,0.14),0_50px_90px_-30px_rgba(4,2,14,0.9)]",
        glow && "shadow-[0_0_0_1.5px_rgba(255,255,255,0.14),0_50px_90px_-30px_rgba(4,2,14,0.9),0_0_120px_-20px_rgba(124,92,255,0.6)]",
        className,
      )}
    >
      <div className="relative h-full w-full overflow-hidden rounded-[12.5%/5.8%] bg-[#0d0d12]">
        {children}
        <span aria-hidden className="absolute left-1/2 top-[1.6%] h-[3.6%] w-[30%] -translate-x-1/2 rounded-full bg-black" />
      </div>
    </div>
  );
}

/** Natural dark surface container around a real screenshot — zero fake title bar or traffic lights. */
export function AppFrame({ children, className }: { children: ReactNode; title?: string; className?: string }) {
  return (
    <div className={cn("overflow-hidden rounded-[clamp(14px,1.4vw,20px)] bg-[#111018] shadow-[inset_0_1px_0_rgba(255,255,255,0.1),0_0_0_1px_rgba(255,255,255,0.1),0_50px_100px_-40px_rgba(4,2,14,0.95)]", className)}>
      {children}
    </div>
  );
}

/** Natural dark surface container around a real web/app capture — zero fake browser chrome or URL bar. */
export function BrowserFrame({ children, className }: { children: ReactNode; title?: string; address?: string; className?: string }) {
  return (
    <div className={cn("overflow-hidden rounded-[clamp(14px,1.4vw,20px)] bg-[#111018] shadow-[inset_0_1px_0_rgba(255,255,255,0.1),0_0_0_1px_rgba(255,255,255,0.1),0_60px_120px_-40px_rgba(4,2,14,0.95),0_0_90px_-30px_rgba(124,92,255,0.5)]", className)}>
      <div className="relative">{children}</div>
    </div>
  );
}
