import { useEffect, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { ArrowRight, CalendarClock } from "lucide-react";
import { cn } from "../../lib/cn";
import { useReducedMotion } from "../../lib/scrollFrame";
import { HeroSky } from "../cloud/HeroSky";
import { CloudMark } from "../cloud/CloudMark";
import { GithubMark, LinearMark } from "../home/marks";
import { Container, SectionHead, Sheet } from "./Section";
import { Scout, type ScoutAnimal } from "./Scout";
import { TestFlightIcon } from "./TestFlightShot";
import { useInView } from "./useInView";

type Station = {
  animal: ScoutAnimal;
  name: string;
  when: string;
  summary: string;
  app: ReactNode;
  glow: string;
};

const appImg = (name: string, size = 18) => (
  <img src={`/images/redesign/apps/${name}.webp`} alt="" width={size} height={size} className="shrink-0" style={{ width: size, height: size }} />
);

/** Real jobs people assign to Scouts: clear, scannable cards with zero fake status logs. */
const STATIONS: Station[] = [
  {
    animal: "fox",
    name: "Release Scout",
    when: "When main is green",
    summary: "Writes release notes from merged PRs and ships TestFlight builds.",
    app: <TestFlightIcon className="h-[18px] w-[18px]" />,
    glow: "rgba(251,146,60,0.48)",
  },
  {
    animal: "owl",
    name: "Build Scout",
    when: "When CI fails",
    summary: "Reproduces failures on its cloud box and opens a PR with the fix.",
    app: <GithubMark className="h-[18px] w-[18px] text-white" />,
    glow: "rgba(45,212,191,0.42)",
  },
  {
    animal: "bunny",
    name: "Inbox Scout",
    when: "Every hour",
    summary: "Scans Gmail and Slack, drafts replies, and flags only what needs you.",
    app: (
      <span className="flex -space-x-1">
        {appImg("gmail")}
        {appImg("slack")}
      </span>
    ),
    glow: "rgba(244,114,182,0.46)",
  },
  {
    animal: "penguin",
    name: "Triage Scout",
    when: "Every morning",
    summary: "Labels new Linear issues, reproduces bugs, and opens lanes ready to review.",
    app: <LinearMark className="h-[17px] w-[17px] text-[#8f98ff]" />,
    glow: "rgba(96,165,250,0.48)",
  },
];

/**
 * Four Scout role cards used on both `/` and `/scouts`: animated Scouts with
 * plain descriptions of what each one does (no fake simulated activity logs).
 */
export function ScoutScene({ className }: { className?: string }) {
  const { ref, inView } = useInView<HTMLUListElement>({ threshold: 0.15, live: true });
  const motion = !useReducedMotion();
  const [big, setBig] = useState(true);
  useEffect(() => {
    const query = window.matchMedia("(min-width: 640px)");
    const sync = () => setBig(query.matches);
    sync();
    query.addEventListener("change", sync);
    return () => query.removeEventListener("change", sync);
  }, []);

  return (
    <ul ref={ref} className={cn("grid grid-cols-1 gap-3 sm:grid-cols-2 sm:gap-4 lg:grid-cols-4", className)}>
      {STATIONS.map((station, i) => (
        <li
          key={station.animal}
          className="dx-glide relative flex flex-col items-start rounded-[22px] bg-white/[0.06] p-4 ring-1 ring-white/[0.1] backdrop-blur-md sm:p-5"
        >
          <span
            aria-hidden
            className="pointer-events-none absolute right-2 top-2 h-[120px] w-[120px] rounded-full"
            style={{ background: `radial-gradient(closest-side, ${station.glow}, transparent)` }}
          />
          <div className="relative flex w-full items-center gap-3">
            <Scout animal={station.animal} size={big ? 78 : 68} play={motion && inView} state={i % 2 === 0 ? "done" : "idle"} className="shrink-0" />
            <div className="min-w-0 flex-1">
              <p className="truncate text-[16.5px] font-semibold tracking-[-0.015em] text-white">{station.name}</p>
              <p className="mt-0.5 flex items-center gap-1.5 text-[13px] text-[color:var(--dx-lilac)]">
                <span className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-[6px] bg-white/[0.08]">{station.app}</span>
                <span className="truncate">{station.when}</span>
              </p>
            </div>
          </div>
          <p className="relative mt-3 text-[14.5px] leading-snug text-white/78">{station.summary}</p>
        </li>
      ))}
    </ul>
  );
}

/**
 * Scouts on the homepage: shows the REAL DAEX Scouts tab right away — with
 * animated Scouts perched naturally above the window — plus the four Scout
 * roles below and a direct link to `/scouts`. Zero fake activity feeds.
 */
export function ScoutsShowcase() {
  const { ref, inView } = useInView<HTMLDivElement>({ threshold: 0.12, live: true });
  const motion = !useReducedMotion();

  return (
    <Sheet tone="char" id="scouts">
      <div aria-hidden className="dx-sheet-bg">
        <HeroSky />
        <div className="absolute inset-0 bg-[linear-gradient(180deg,rgba(17,15,26,0.72)_0%,rgba(30,20,70,0.32)_50%,rgba(17,15,26,0.22)_100%)]" />
      </div>
      <Container className="relative py-[clamp(56px,6.5vw,92px)]">
        <div className="flex flex-col gap-6 lg:flex-row lg:items-end lg:justify-between lg:gap-10">
          <div>
            <SectionHead
              dark
              wide
              title={
                <>
                  Give a scout <span className="dx-accent">a job</span>
                </>
              }
              sentence={
                <>
                  <span>
                    The open-source Grok Bots, with <span className="dx-free">free</span> cloud computers.
                  </span>
                </>
              }
            />
            <ul className="mt-4 flex flex-wrap items-center gap-x-6 gap-y-2 text-[14.5px] font-medium text-white/85">
              <li className="flex items-center gap-2">
                <span className="dx-live-dot" /> Always on
              </li>
              <li className="flex items-center gap-2">
                <CloudMark className="h-[13px]" /> Its own free cloud box
              </li>
              <li className="flex items-center gap-2">
                <CalendarClock className="h-4 w-4 text-[color:var(--dx-lilac)]" /> Runs on a schedule &amp; remembers context
              </li>
            </ul>
          </div>
          <Link to="/scouts" className="dx-btn dx-btn-glass shrink-0 self-start lg:self-end">
            Explore Scouts <ArrowRight className="h-4 w-4" />
          </Link>
        </div>

        {/* Real Scouts tab capture from DAEX — immediately shows how Scouts work in the real app. */}
        <div ref={ref} className="dx-tilt dx-perch relative mt-8 md:mt-10">
          <div className="pointer-events-none relative hidden h-[76px] md:block">
            {([
              { animal: "fox", left: "12%", state: "done" },
              { animal: "owl", left: "66%", state: "idle" },
              { animal: "bunny", left: "78%", state: "thinking" },
              { animal: "penguin", left: "89%", state: "idle" },
            ] as const).map((s) => (
              <div key={s.animal} className="absolute bottom-[-18px] -translate-x-1/2" style={{ left: s.left }}>
                <Scout animal={s.animal} size={s.animal === "fox" ? 118 : 90} play={motion && inView} state={s.state} className="drop-shadow-[0_18px_28px_rgba(4,2,14,0.55)]" />
              </div>
            ))}
          </div>
          <div className="relative z-[1] overflow-hidden rounded-[clamp(14px,1.5vw,22px)] bg-[#0b0919] shadow-[inset_0_1px_0_rgba(255,255,255,0.12),0_0_0_1px_rgba(184,158,255,0.22),0_50px_100px_-36px_rgba(4,2,14,0.95)]">
            <picture>
              <source media="(max-width: 767px)" srcSet="/images/redesign/phone/scouts-research.webp" />
              <img
                src="/images/redesign/r4/scout-research.webp"
                srcSet="/images/redesign/r4/scout-research-1x.webp 1200w, /images/redesign/r4/scout-research.webp 2400w"
                sizes="(min-width: 1280px) 1180px, 94vw"
                width={2400}
                height={1499}
                loading="eager"
                decoding="async"
                alt="The Scouts tab in DAEX: Release, Research, Build and Inbox Scouts on the left and Research Scout's morning summary on the right"
                className="block h-auto w-full"
              />
            </picture>
          </div>
        </div>

        <ScoutScene className="mt-6 md:mt-7" />
      </Container>
    </Sheet>
  );
}
