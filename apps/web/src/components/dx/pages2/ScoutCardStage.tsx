import { useRef, useState, type CSSProperties, type ReactNode } from "react";
import { ChevronRight, X } from "lucide-react";
import { cn } from "../../../lib/cn";
import { afterScrollRead, clamp01 } from "../../../lib/scrollFrame";
import { Container } from "../Section";
import { Capture, usePin, useScrollFrame } from "./parts";
import { Scout, type ScoutState } from "../Scout";
import { GithubMark, LinearMark } from "../../home/marks";
import { StepCounter, useTrackStep } from "../../../app/pages/product/kit";

type Step = {
  id: "computer" | "apps" | "memory" | "activity";
  label: string;
  accent: string;
  line: string;
  alt: string;
  state: ScoutState;
};

/** The scout's own card, on each of its four tabs, locked to one uniform height. */
const STEPS: Step[] = [
  {
    id: "computer",
    state: "idle",
    label: "Its own computer",
    accent: "its own computer",
    line: "A Mac, a PC or DAEX Cloud, with its own screen and browser.",
    alt: "Release Scout's card on the Computer tab: it lives on a Studio Mac, with its Linux desktop live, TestFlight open in Firefox, a terminal and the iOS simulator",
  },
  {
    id: "apps",
    state: "thinking",
    label: "Your apps",
    accent: "your apps",
    line: "Only the apps you give it, like your work inbox.",
    alt: "Release Scout's card on the Apps tab: Gmail work and personal inboxes, GitHub, Linear, and Slack, each with its own switch",
  },
  {
    id: "memory",
    state: "idle",
    label: "A memory",
    accent: "a memory",
    line: "It keeps what you tell it, and what it learns.",
    alt: "Release Scout's card on the Memory tab: five full notes it remembers about how the team ships releases",
  },
  {
    id: "activity",
    state: "done",
    label: "Work to show",
    accent: "work to show",
    line: "What it is doing, what needs you, its PRs and its proof.",
    alt: "Release Scout's card on the Activity tab: cutting the 1.4 release notes, a question about the TestFlight build, two pull requests and a screenshot as proof",
  },
];

const cardImg = (id: string) => `/images/redesign/cap/scout-card-${id}.webp`;

/** Shared shell for coded Apps and Memory tabs matching the real Computer/Activity captures 1:1. */
function ScoutModalShell({ activeTab, label, children }: { activeTab: "Apps" | "Memory"; label: string; children: ReactNode }) {
  const tabs = ["Activity", "Apps", "Memory", "Computer"] as const;
  return (
    <div
      role="img"
      aria-label={label}
      className="relative flex aspect-[1109/1950] w-full flex-col overflow-hidden rounded-[clamp(16px,1.8vw,26px)] bg-[#161527] text-white shadow-[0_40px_80px_-30px_rgba(10,6,30,0.85),0_0_0_1px_rgba(255,255,255,0.1)] [container-type:inline-size]"
    >
      <div aria-hidden className="pointer-events-none absolute left-1/2 top-[13cqw] h-[44cqw] w-[44cqw] -translate-x-1/2 rounded-full bg-[radial-gradient(closest-side,rgba(96,115,210,0.32),transparent)]" />
      <span aria-hidden className="absolute right-[5.5cqw] top-[5.5cqw] text-white/45">
        <X className="h-[5cqw] w-[5cqw]" strokeWidth={1.8} />
      </span>
      <div className="relative flex flex-col items-center px-[7cqw] pt-[12cqw]">
        <img src="/images/redesign/scouts/fox.webp" alt="" width={160} height={160} className="h-[22cqw] w-[22cqw] object-contain drop-shadow-[0_10px_20px_rgba(0,0,0,0.5)]" />
        <p className="mt-[2.5cqw] text-[6.4cqw] font-semibold tracking-[-0.02em] text-white/90">Release Scout</p>
        <p className="mt-[0.8cqw] text-[3.8cqw] text-white/55">Needs you</p>
        <div className="mt-[5.5cqw] grid w-full grid-cols-4 rounded-[3.2cqw] bg-white/[0.06] p-[1.1cqw] text-center text-[3.6cqw] font-medium">
          {tabs.map((tab) => (
            <span key={tab} className={cn("rounded-[2.4cqw] py-[2.1cqw]", tab === activeTab ? "bg-white/[0.14] text-white" : "text-white/55")}>
              {tab}
            </span>
          ))}
        </div>
      </div>
      <div className="relative flex flex-1 flex-col px-[6.5cqw] pb-[7cqw] pt-[6.5cqw]">{children}</div>
    </div>
  );
}

function ScoutAppsCard() {
  const rows: Array<{ name: string; sub: string; on: boolean; icon: ReactNode }> = [
    { name: "Gmail", sub: "Work inbox", on: true, icon: <img src="/images/redesign/apps/gmail.webp" alt="" width={28} height={28} className="h-[5.4cqw] w-[5.4cqw] object-contain" /> },
    { name: "Gmail", sub: "Personal inbox", on: false, icon: <img src="/images/redesign/apps/gmail.webp" alt="" width={28} height={28} className="h-[5.4cqw] w-[5.4cqw] object-contain" /> },
    { name: "GitHub", sub: "acme-shop · PRs & releases", on: true, icon: <GithubMark className="h-[5.2cqw] w-[5.2cqw] text-white" /> },
    { name: "Linear", sub: "Acme workspace · Triage", on: true, icon: <LinearMark className="h-[5.2cqw] w-[5.2cqw] text-[#8f98ff]" /> },
    { name: "Slack", sub: "#releases · Post notes", on: true, icon: <img src="/images/redesign/apps/slack.webp" alt="" width={28} height={28} className="h-[5.4cqw] w-[5.4cqw] object-contain" /> },
  ];
  return (
    <ScoutModalShell activeTab="Apps" label={STEPS[1]!.alt}>
      <p className="text-[4.1cqw] font-semibold text-white/95">Apps on Studio Mac</p>
      <ul className="mt-[4cqw] flex flex-col gap-[3.6cqw]">
        {rows.map((row) => (
          <li key={`${row.name}-${row.sub}`} className="flex items-center gap-[3.4cqw]">
            <span className="grid h-[10.5cqw] w-[10.5cqw] shrink-0 place-items-center rounded-[2.6cqw] bg-white/[0.08] ring-1 ring-white/[0.08]">{row.icon}</span>
            <span className="min-w-0 flex-1 leading-tight">
              <span className="block text-[4cqw] font-medium text-white/95">{row.name}</span>
              <span className="mt-[0.6cqw] block text-[3.4cqw] text-white/50">{row.sub}</span>
            </span>
            <span className={cn("relative h-[6.2cqw] w-[11cqw] shrink-0 rounded-full", row.on ? "bg-[#9d7cff]" : "bg-white/[0.14]")}>
              <span className={cn("absolute top-[0.8cqw] h-[4.6cqw] w-[4.6cqw] rounded-full bg-[#161527]", row.on ? "right-[0.8cqw]" : "left-[0.8cqw] bg-white/70")} />
            </span>
          </li>
        ))}
      </ul>
      <p className="mt-auto border-t border-white/[0.07] pt-[4cqw] text-[3.3cqw] leading-[1.45] text-white/50">
        Apps added as their own MCP servers follow the chat’s access level. They don’t ask through DAEX.
      </p>
    </ScoutModalShell>
  );
}

function ScoutMemoryCard() {
  const memories = [
    "We release desktop builds from tagged commits on main.",
    "The team prefers concise status updates with next steps.",
    "Current focus: hardening the mobile sync transport.",
    "Always run iOS smoke tests on Studio Mac before TestFlight.",
  ];
  return (
    <ScoutModalShell activeTab="Memory" label={STEPS[2]!.alt}>
      <div className="flex items-center justify-between">
        <p className="text-[4.1cqw] font-semibold text-white/95">
          Remembers <span className="ml-[1.5cqw] font-normal text-white/45">{memories.length}</span>
        </p>
        <span className="flex items-center gap-[0.8cqw] text-[3.5cqw] text-white/50">
          See all <ChevronRight className="h-[3.5cqw] w-[3.5cqw]" />
        </span>
      </div>
      <ul className="mt-[4cqw] flex flex-col gap-[3.4cqw]">
        {memories.map((item) => (
          <li key={item} className="flex items-start gap-[2.8cqw] rounded-[3cqw] bg-white/[0.04] px-[3.2cqw] py-[2.8cqw] ring-1 ring-white/[0.06]">
            <span className="mt-[1.6cqw] h-[1.5cqw] w-[1.5cqw] shrink-0 rounded-full bg-[#8b6cff]" />
            <span className="text-[3.6cqw] leading-[1.42] text-white/85">{item}</span>
          </li>
        ))}
      </ul>
      <p className="mt-auto border-t border-white/[0.07] pt-[4cqw] text-[3.3cqw] leading-[1.45] text-white/50">
        Updated automatically after every run. Edit or forget any note at any time.
      </p>
    </ScoutModalShell>
  );
}

function renderScoutCard(step: Step) {
  if (step.id === "apps") return <ScoutAppsCard />;
  if (step.id === "memory") return <ScoutMemoryCard />;
  return (
    <div className="aspect-[1109/1950] w-full overflow-hidden rounded-[clamp(16px,1.8vw,26px)] shadow-[0_40px_80px_-30px_rgba(10,6,30,0.85),0_0_0_1px_rgba(255,255,255,0.1)] [filter:brightness(1.12)_contrast(1.05)]">
      <Capture src={cardImg(step.id)} w={1109} h={1950} alt={step.alt} sizes="520px" className="h-full w-full object-cover object-top" />
    </div>
  );
}

const STEP_VH = 56;

/**
 * What every scout has, shown on its own card: uniform locked modal height across all 4 tabs
 * inside an atmospheric deep dusk-violet stage (capped cleanly at 680px so 1122px viewports
 * never show flat neon slabs). Phones show the counter directly above the swipe track.
 */
export function ScoutCardStage({ id }: { id?: string }) {
  const ref = useRef<HTMLDivElement>(null);
  const pin = usePin();
  const [index, setIndex] = useState(0);
  const track = useRef<HTMLUListElement>(null);
  const [shown] = useTrackStep(track, !pin);
  const n = STEPS.length;

  useScrollFrame(() => {
    const root = ref.current;
    if (!root || !pin) return;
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
    if (!root || !pin) return setIndex(i);
    const travel = root.offsetHeight - window.innerHeight;
    const top = root.getBoundingClientRect().top + window.scrollY;
    window.scrollTo({ top: top + ((i + 0.5) / n) * travel, behavior: "smooth" });
  };

  const active = STEPS[index] ?? STEPS[0]!;

  if (!pin) {
    return (
      <section id={id} className="dx-sheet dx-sheet-char dx-dark relative scroll-mt-24">
        <Container className="pb-5 pt-[clamp(48px,6vw,84px)]">
          <h2 className="text-[clamp(32px,3.9vw,56px)] font-semibold leading-[1.02] tracking-[-0.04em]">
            <span className="block">Every scout has</span>
            <span className="dx-accent block">its own everything</span>
          </h2>
          <StepCounter step={shown} n={n} dark className="mt-5" />
        </Container>
        <ul ref={track} className="dx-noscroll flex snap-x snap-mandatory gap-4 overflow-x-auto px-5 pb-[clamp(48px,7vw,76px)] sm:px-8">
          {STEPS.map((step, i) => (
            <li key={step.id} className="w-[min(78vw,340px)] shrink-0 snap-center">
              <div className="dxp-tint-dusk-violet flex items-center justify-center rounded-[22px] p-4 ring-1 ring-white/[0.08]">
                <div className="w-[min(100%,270px)]">{renderScoutCard(step)}</div>
              </div>
              <p className={cn("mt-3.5 text-[15.5px] leading-snug text-white/75 transition-opacity duration-300", i !== shown && "opacity-0")}>
                <span className="font-semibold text-white">{step.label}.</span> {step.line}
              </p>
            </li>
          ))}
        </ul>
      </section>
    );
  }

  return (
    <section id={id} className="dx-sheet dx-sheet-char dx-dark relative scroll-mt-24">
      <div ref={ref} className="relative" style={{ height: `calc(100svh + ${n * STEP_VH}vh)`, ["--n" as string]: n } as CSSProperties}>
        <div className="sticky top-0 flex h-[100svh] items-center pb-[clamp(14px,2.2vh,26px)] pt-[calc(var(--dx-nav-h)+clamp(12px,2vh,24px))]">
          <Container className="grid h-full max-h-[680px] grid-cols-[minmax(0,0.92fr)_minmax(0,1.08fr)] items-stretch gap-[clamp(24px,4vw,64px)]">
            <div className="flex flex-col justify-center">
              <Scout animal="fox" size={96} play state={active.state} className="-mb-1 -ml-2" />
              <h2 className="text-[clamp(32px,3.8vw,56px)] font-semibold leading-[1.02] tracking-[-0.04em]">
                <span className="block">Every scout has</span>
                <span key={active.id} className="dx-accent dx-swap block whitespace-nowrap">
                  {active.accent}
                </span>
              </h2>
              <ol className="mt-[clamp(18px,3vh,36px)] flex flex-col gap-1">
                {STEPS.map((step, i) => {
                  const on = i === index;
                  return (
                    <li key={step.id}>
                      <button
                        type="button"
                        onClick={() => jump(i)}
                        aria-current={on ? "step" : undefined}
                        className={cn("group w-full rounded-[14px] px-4 py-2.5 text-left transition-colors", on ? "bg-white/[0.08] ring-1 ring-white/[0.12]" : "hover:bg-white/[0.04]")}
                      >
                        <span className="flex items-baseline gap-3">
                          <span className={cn("dx-num text-[13px] font-semibold", on ? "text-[color:var(--dx-lilac)]" : "text-white/50")}>0{i + 1}</span>
                          <span className={cn("text-[clamp(16.5px,1.4vw,19.5px)] font-semibold tracking-[-0.02em] transition-colors", on ? "text-white" : "text-white/60 group-hover:text-white/85")}>{step.label}</span>
                        </span>
                        <span className={cn("mt-0.5 block pl-[30px] text-[14.5px] leading-snug transition-colors", on ? "text-white/80" : "text-white/45")}>{step.line}</span>
                        <span aria-hidden className="ml-[30px] mt-2 block h-[2px] overflow-hidden rounded-full bg-white/10">
                          {on && <span className="dxp-tab-fill block h-full w-full rounded-full bg-[color:var(--dx-violet-2)]" style={{ ["--i" as string]: i } as CSSProperties} />}
                        </span>
                      </button>
                    </li>
                  );
                })}
              </ol>
            </div>
            <div className="dxp-tint-dusk-violet relative flex items-center justify-center overflow-hidden rounded-[clamp(22px,2.4vw,32px)] ring-1 ring-white/[0.09]">
              <div aria-hidden className="absolute inset-0 [background-image:radial-gradient(rgba(255,255,255,0.14)_1px,transparent_1.4px)] [background-size:22px_22px] [mask-image:radial-gradient(62%_62%_at_50%_50%,black,transparent)]" />
              {/* Locked uniform modal box across all 4 tabs: zero height collapse or layout jumping. */}
              <div className="relative h-[88%] w-[86%] [container-type:size]">
                {STEPS.map((step, i) => (
                  <div key={step.id} aria-hidden={i !== index} className="dxp-slide absolute inset-0 flex items-center justify-center" style={{ ["--i" as string]: i }}>
                    <div style={{ width: "min(100cqw, calc(100cqh * 0.5687))" }}>{renderScoutCard(step)}</div>
                  </div>
                ))}
              </div>
            </div>
          </Container>
        </div>
      </div>
    </section>
  );
}
