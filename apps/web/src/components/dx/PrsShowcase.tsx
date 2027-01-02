import { useEffect, useRef, useState } from "react";
import { Link } from "react-router-dom";
import { ArrowRight } from "lucide-react";
import { cn } from "../../lib/cn";
import { afterScrollRead, clamp01, onScrollFrame, useReducedMotion } from "../../lib/scrollFrame";
import { Container, SectionHead } from "./Section";

/** `src`: the full window, as `<src>.webp` (2400 wide) and `<src>-1x.webp`. `phone`: one panel of it, larger, for phones. `fit`: how much of the window's height the stage may show (the rest is cut at a clean, rounded edge). */
type Step = { title: string; line: string; also: string; src: string; phone: string; alt: string; fit: number };

const STEPS: Step[] = [
  {
    title: "Work in parallel",
    line: "Worktree, branch or main: you pick.",
    also: "Start from any issue",
    src: "/images/redesign/r4/home-lane",
    phone: "/images/redesign/phone/home-lane-phone.webp",
    alt: "The Lanes tab in DAEX: checkout-fix, ios-receipt and workflow-pane each run in their own worktree with their own pull request, checks, chats and commit history",
    fit: 0.66,
  },
  {
    title: "Review and merge",
    line: "Checks, reviews and merge, all in DAEX.",
    also: "Stacked PRs and PR watch",
    src: "/images/redesign/r4/home-pr-checks",
    phone: "/images/redesign/phone/pr-merge-phone.webp",
    alt: "Pull request #1811 in DAEX on its Checks tab: approved, and 36 of 36 checks passed",
    fit: 0.7,
  },
  {
    title: "Automate the rest",
    line: "Agents run on a schedule or on events.",
    also: "A history graph of every commit",
    src: "/images/redesign/r4/home-automations",
    phone: "/images/redesign/phone/automations-phone.webp",
    alt: "The automation builder in DAEX: event triggers, DAEX Cloud execution, and scheduled automations",
    fit: 0.66,
  },
];

function Shot({ step, className }: { step: Step; className?: string }) {
  return (
    <img
      src={`${step.src}.webp`}
      srcSet={`${step.src}-1x.webp 1200w, ${step.src}.webp 2400w`}
      sizes="(min-width: 1280px) 1180px, 94vw"
      width={2400}
      height={1499}
      loading="lazy"
      decoding="async"
      alt={step.alt}
      className={className}
    />
  );
}

/**
 * `stack`: phones, each step with its window. `tabs`: wide screens with
 * reduced motion, tabs that switch on a click. `pin`: wide screens, the
 * section holds still while the page scrolls and the tabs advance left to
 * right with their progress lines.
 */
type Mode = "stack" | "tabs" | "pin";

/**
 * From chat to merged PR, after the view the owner liked and Devin's "From
 * problem to merged PR": three tabs in a row above one large window of the
 * real app. On wide screens the section pins and the page's scroll moves
 * through the tabs, left to right; a click on a tab scrolls to it. It opens
 * the dark sheet that the feature wall closes.
 */
/** `bare`: the page already says what this is (on /prs), so only the tabs and the window show. */
export function PrsShowcase({ bare }: { bare?: boolean }) {
  const sectionRef = useRef<HTMLDivElement>(null);
  const headRef = useRef<HTMLDivElement>(null);
  const [index, setIndex] = useState(0);
  const still = useReducedMotion();
  const [mode, setMode] = useState<Mode>("stack");

  useEffect(() => {
    const wide = window.matchMedia("(min-width: 768px)");
    const sync = () => setMode(!wide.matches ? "stack" : still ? "tabs" : "pin");
    sync();
    wide.addEventListener("change", sync);
    return () => wide.removeEventListener("change", sync);
  }, [still]);

  useEffect(() => {
    const section = sectionRef.current;
    if (!section || mode === "stack") return;
    // The window takes all the room the screen has left, up to the part of each view that matters (`fit` of its height);
    // below that it ends on a clean, rounded edge. The block sits in the middle of whatever height is left over.
    const size = () => {
      const vh = window.innerHeight;
      const nav = parseFloat(getComputedStyle(section).getPropertyValue("--dx-nav-h")) || 72;
      const full = headRef.current?.offsetWidth ?? 1176;
      const fit = Math.max(...STEPS.map((step) => step.fit));
      const room = mode === "pin" ? Math.max(320, vh - nav - 20 - (headRef.current?.offsetHeight ?? 0) - 24 - 20) : Number.POSITIVE_INFINITY;
      // When the screen is tall enough, the whole window shows; when it is not, it is cut below the part that matters.
      const width = Math.min(full, (room * 2400) / 1499 / fit);
      const height = Math.min((width * 1499) / 2400, room);
      section.style.setProperty("--prs-w", `${Math.round(width)}px`);
      section.style.setProperty("--prs-h", `${Math.round(height)}px`);
    };
    size();
    const ro = new ResizeObserver(size);
    if (headRef.current) ro.observe(headRef.current);
    window.addEventListener("resize", size);
    const off =
      mode === "pin"
        ? onScrollFrame(() => {
            const r = section.getBoundingClientRect();
            const travel = section.offsetHeight - window.innerHeight;
            if (travel <= 0 || r.bottom < 0 || r.top > window.innerHeight) return;
            const p = clamp01(-r.top / travel);
            afterScrollRead(() => section.style.setProperty("--t", p.toFixed(4)));
            const next = Math.min(STEPS.length - 1, Math.floor(p * STEPS.length));
            setIndex((current) => (current === next ? current : next));
          })
        : () => {};
    return () => {
      off();
      ro.disconnect();
      window.removeEventListener("resize", size);
    };
  }, [mode]);

  const jump = (i: number) => {
    const section = sectionRef.current;
    if (!section || mode !== "pin") return setIndex(i);
    const travel = section.offsetHeight - window.innerHeight;
    const top = section.getBoundingClientRect().top + window.scrollY;
    window.scrollTo({ top: top + ((i + 0.5) / STEPS.length) * travel, behavior: "smooth" });
  };

  const title = !bare && (
    <div className={cn("flex flex-wrap items-end justify-between gap-x-8 gap-y-4", mode === "stack" && "dx-glide")}>
      <h2 className="text-[clamp(32px,3.6vw,52px)] font-semibold leading-[1.02] tracking-[-0.04em] [text-wrap:balance]">
        From chat <span className="dx-accent">to merged PR</span>
      </h2>
      <Link to="/prs" className="dx-btn dx-btn-glass dx-btn-sm group shrink-0">
        PRs and automations <ArrowRight className="h-4 w-4 transition-transform group-hover:translate-x-0.5" />
      </Link>
    </div>
  );

  if (mode === "stack") {
    return (
      <div ref={sectionRef} data-ade-analytics-section="prs">
        <Container className="pb-[clamp(48px,6vw,80px)] pt-[clamp(56px,8vw,112px)]">
          {title}
          <ol className={cn("flex flex-col gap-10", !bare && "mt-8")}>
            {STEPS.map((step, i) => (
              <li key={step.title} className="dx-glide">
                <span aria-hidden className="block h-[2px] w-full rounded-full bg-[color:var(--dx-violet-2)]" />
                <p className="mt-4 flex items-baseline gap-3 text-[20px] font-semibold tracking-[-0.02em] text-white">
                  <span className="dx-num text-[13px] font-semibold text-[color:var(--dx-lilac)]">0{i + 1}</span>
                  {step.title}
                </p>
                <p className="mt-1 text-[16px] leading-snug text-white/80">{step.line}</p>
                <p className="mt-1 text-[14px] font-medium text-white/65">Also: {step.also}</p>
                <picture>
                  <source media="(max-width: 767px)" srcSet={step.phone} />
                  <Shot step={step} className="mt-4 block h-auto w-full rounded-[16px] bg-[#0b0919] object-contain ring-1 ring-[#b89eff]/25 shadow-[0_24px_60px_-24px_rgba(124,92,255,0.55)]" />
                </picture>
              </li>
            ))}
          </ol>
        </Container>
      </div>
    );
  }

  const pin = mode === "pin";
  return (
    <div ref={sectionRef} data-ade-analytics-section="prs" className={cn("relative", pin && "h-[300svh]")}>
      <div className={cn("relative", pin ? "sticky top-0 flex h-[100svh] flex-col justify-start pb-5 pt-[calc(var(--dx-nav-h)+20px)]" : "pb-[clamp(48px,6vw,80px)] pt-[clamp(56px,8vw,112px)]")}>
        <Container>
          <div ref={headRef} className={bare ? undefined : "dx-glide"}>
            {title}
            <ol className={cn("grid grid-cols-3 gap-5 lg:gap-8", !bare && "mt-6")}>
              {STEPS.map((step, i) => {
                const on = i === index;
                return (
                  <li key={step.title}>
                    <button type="button" onClick={() => jump(i)} aria-current={on ? "step" : undefined} className="group block w-full text-left">
                      <span className="relative block h-[3px] w-full overflow-hidden rounded-full bg-white/[0.16]" aria-hidden>
                        <span
                          className={cn("absolute inset-0 origin-left bg-[color:var(--dx-violet-2)]", on && "shadow-[0_0_12px_rgba(124,92,255,0.9)]", !pin && "transition-transform duration-500")}
                          style={{ transform: pin ? `scaleX(clamp(0, calc(var(--t, 0) * ${STEPS.length} - ${i}), 1))` : `scaleX(${i <= index ? 1 : 0})` }}
                        />
                      </span>
                      <span className={cn("mt-3.5 flex items-baseline gap-3 text-[clamp(18px,1.6vw,21px)] font-semibold tracking-[-0.02em] transition-colors duration-300", on ? "text-white" : "text-white/50 group-hover:text-white/85")}>
                        <span className={cn("dx-num text-[13px] font-semibold", on ? "text-[#d5c6ff]" : "text-white/45")}>0{i + 1}</span>
                        {step.title}
                      </span>
                      <span className={cn("mt-1 block text-[15px] leading-snug min-[1140px]:pl-8 transition-colors duration-300", on ? "text-white/90" : "text-white/45")}>{step.line}</span>
                      <span className={cn("mt-1.5 block text-[12.5px] font-medium min-[1140px]:pl-8 transition-colors duration-300", on ? "text-[color:var(--dx-lilac)]" : "text-white/40")}>Also: {step.also}</span>
                    </button>
                  </li>
                );
              })}
            </ol>
          </div>
          <div className="dx-tilt relative mx-auto mt-6 h-[var(--prs-h,auto)] w-full max-w-[var(--prs-w,100%)]">
            <div aria-hidden className="pointer-events-none absolute -inset-x-[10%] -bottom-[14%] -top-[6%] rounded-full bg-[radial-gradient(closest-side,rgba(124,92,255,0.42),transparent_72%)] blur-2xl" />
            <div className="relative h-full w-full overflow-hidden rounded-[clamp(14px,1.4vw,20px)] bg-[#0b0919] shadow-[inset_0_1px_0_rgba(255,255,255,0.12),0_0_0_1px_rgba(184,158,255,0.28),0_50px_100px_-36px_rgba(6,3,20,0.95)]">
              {STEPS.map((step, i) => (
                <div
                  key={step.src}
                  aria-hidden={i !== index}
                  className={cn("absolute inset-0", pin ? "dxp-slide" : i !== index && "hidden")}
                  style={{ ["--i" as string]: i, ["--n" as string]: STEPS.length }}
                >
                  <Shot step={step} className="h-full w-full object-cover object-top" />
                </div>
              ))}
            </div>
          </div>
        </Container>
      </div>
    </div>
  );
}
