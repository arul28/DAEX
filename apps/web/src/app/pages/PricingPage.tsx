import { useEffect, useState, type ReactNode } from "react";
import { ArrowRight, BookOpen, Laptop, Plus, Smartphone } from "lucide-react";
import { LINKS } from "../../lib/links";
import { useDocumentTitle } from "../../lib/useDocumentTitle";
import { cn } from "../../lib/cn";
import {
  ADS_FREE_PLAN_SENTENCE,
  FREE_PLAN,
  FREE_RULES,
  PAID_IDLE_DAYS,
  PRICING_PLANS,
  SMALL_SIZE,
  formatCount,
} from "../../lib/cloudPricing";
import type { LivePricing, Machine, PricingView } from "../../lib/pricingView";
import { MARKETING_CTA_POSITIONS, MARKETING_SCREENS } from "../../lib/marketingAnalytics";
import { Container, Sheet } from "../../components/dx/Section";
import { CloudSignupButton, DownloadButton, OpenWebButton } from "../../components/dx/ctas";
import { AppleMark, LinuxMark, WindowsMark } from "../../components/home/marks";
import { Scout } from "../../components/dx/Scout";
import { CreditRuler, useRateComparison } from "../../components/dx/CreditRuler";
import { SiteCreditsTable, SitePlanCards } from "../../components/dx/PlanCards";
import { BRAND } from "../../../../desktop/src/shared/brand";

export const PRICING_TITLE = `Pricing — ${BRAND.NAME}`;

/**
 * `/pricing`: free on your own computers, then DAEX Cloud's four plans, one
 * rate table, how credits work, and the questions people ask. Every number
 * is the account server's own (`cloudPricing.ts`, `pricingView.ts`); only
 * the ad prices wait for the visitor's country.
 */
export function PricingPage() {
  useDocumentTitle(PRICING_TITLE);
  const comparison = useRateComparison(MARKETING_SCREENS.PRICING);
  const { pricing, view, toggle } = comparison;
  return (
    <div className="overflow-x-clip pb-[clamp(14px,1.8vw,28px)]">
      <header className="pricing-intro dx-dark relative overflow-clip bg-[#07061a] text-white">
        <div className="price-sky" />
        {/* Short, so all four plan cards, their buttons and the shared note fit above the fold at 900 px. */}
        <Container className="relative pb-[clamp(92px,8vw,112px)] pt-[calc(var(--dx-nav-h)+clamp(12px,1.6vw,22px))] text-center">
          <h1 className="dx-glide mx-auto text-[clamp(32px,4.3vw,58px)] font-semibold leading-[1.02] tracking-[-0.04em]">
            <span className="block [text-wrap:balance]">Free on your own computers.</span>
            <span className="block text-[color:var(--dx-lilac)] [text-wrap:balance]">Simple pricing for Cloud.</span>
          </h1>
          <p className="dx-lead dx-balance mx-auto mt-3.5 max-w-[60ch] text-white/75 max-sm:text-[15.5px] max-sm:leading-[1.4]">
            Pick a monthly credit pool for Linux, Mac and iPhone.
          </p>
          <div className="mt-4 flex min-h-[52px] justify-center">{toggle}</div>
        </Container>
      </header>

      <section aria-labelledby="plans" className="dx-sheet dx-sheet-paper relative z-10 -mt-[clamp(78px,7.5vw,100px)]">
        <h2 id="plans" className="sr-only">
          Plans
        </h2>
        <Container className="pt-[clamp(18px,2vw,26px)]">
          <SitePlanCards view={view} position={MARKETING_CTA_POSITIONS.PRICING_PAGE} />
          <SiteCreditsTable view={view} />
          {/* Your own computers: free, with no plan at all. */}
          <div className="dx-glide relative mt-4 flex flex-col gap-5 overflow-hidden rounded-[22px] bg-[linear-gradient(120deg,#2a1d5c_0%,#1a1238_55%,#120d26_100%)] p-5 text-white shadow-[0_30px_60px_-34px_rgba(43,27,98,0.8)] sm:p-6 md:flex-row md:items-center md:justify-between">
            <div
              aria-hidden
              className="pointer-events-none absolute inset-0 [background-image:radial-gradient(rgba(201,184,255,0.18)_1px,transparent_1.4px)] [background-size:20px_20px] [mask-image:linear-gradient(90deg,transparent,black_60%)]"
            />
            <div className="relative flex items-center gap-4">
              <span className="grid h-12 w-12 shrink-0 place-items-center rounded-[14px] bg-[color:var(--dx-violet)] text-white shadow-[0_12px_26px_-12px_rgba(109,74,255,0.9)]">
                <Laptop className="h-5 w-5" />
              </span>
              <span>
                <span className="dx-balance block text-[20px] font-semibold tracking-[-0.025em]">
                  <span className="text-[color:var(--dx-lilac)]">$0 forever</span> on your own computers
                </span>
                <span className="block text-[14.5px] text-white/75">
                  Use every agent on desktop, web and iPhone. No plan needed.
                </span>
              </span>
            </div>
            <div className="relative flex shrink-0 flex-wrap items-center gap-4">
              <span
                aria-label="Works on Mac, Windows, Linux and iPhone"
                role="img"
                className="hidden items-center gap-3 border-r border-white/15 pr-4 text-white/75 lg:flex"
              >
                <AppleMark className="h-[18px] w-[18px]" />
                <WindowsMark className="h-4 w-4" />
                <LinuxMark className="h-[18px] w-[18px]" />
                <Smartphone className="h-[18px] w-[18px]" />
              </span>
              <DownloadButton position={MARKETING_CTA_POSITIONS.PRICING_PAGE} className="relative max-sm:w-full" />
            </div>
          </div>

          {/* Crisp 1-line "What you pay for" bar — zero word soup */}
          <div className="mt-5 grid grid-cols-1 gap-3 md:grid-cols-3">
            {[
              { stat: "$0 / seat", note: "Unlimited local Macs, PCs, Linux & iPhones." },
              { stat: "0% markup", note: "Bring your own AI plans or use Free Models." },
              { stat: "Billed awake", note: "Sleeping boxes cost 0. Linux, Mac & iPhone free to start." },
            ].map((item) => (
              <div
                key={item.stat}
                className="dx-glide flex items-baseline gap-3 rounded-[16px] bg-white px-4 py-3.5 ring-1 ring-[#14111f]/[0.07]"
              >
                <span className="shrink-0 text-[18px] font-bold tracking-[-0.03em] text-[color:var(--dx-violet-ink)] tabular-nums">
                  {item.stat}
                </span>
                <span className="text-[13.5px] leading-snug text-[color:var(--dx-ink-2)]">{item.note}</span>
              </div>
            ))}
          </div>
        </Container>
        <RateTable view={view} />
      </section>

      <CreditRuler comparison={comparison} />
      <Faq pricing={pricing} />

      <Sheet tone="char">
        <div aria-hidden className="dx-sheet-bg">
          <img
            src="/images/redesign/mist-dark.webp"
            alt=""
            loading="lazy"
            className="absolute inset-x-0 bottom-0 h-full w-full object-cover opacity-70"
          />
          <div className="absolute inset-0 bg-[radial-gradient(50%_40%_at_50%_30%,rgba(124,92,255,0.3),transparent_70%)]" />
        </div>
        <Container className="dx-glide relative flex flex-col items-center pb-[clamp(24px,3vw,36px)] pt-[clamp(44px,4.5vw,64px)] text-center">
          <h2 className="mx-auto text-[clamp(34px,4.3vw,64px)] font-semibold leading-[1] tracking-[-0.04em]">
            <span className="block">Start free.</span>
            <span className="dx-accent block">Add the cloud when you want it.</span>
          </h2>
          <div className="mt-6 flex w-full max-w-[380px] flex-col gap-3 sm:w-auto sm:max-w-none sm:flex-row sm:justify-center">
            <CloudSignupButton position={MARKETING_CTA_POSITIONS.PRICING_PAGE} className="max-sm:w-full" />
            <OpenWebButton position={MARKETING_CTA_POSITIONS.PRICING_PAGE} tone="glass" className="dx-glass-strong max-sm:w-full" />
          </div>
          <div className="h-12" />
        </Container>
      </Sheet>
    </div>
  );
}

function rate(machine: Machine | undefined): string {
  if (!machine) return "—";
  return machine.price.now === 0 ? "Free" : `${formatCount(machine.price.now)} / ${machine.per === "hour" ? "hr" : "min"}`;
}

/** A machine's mark in the rate table: Linux, the Mac, the iPhone. Linux deepens with its size, so the rows read as a ladder. */
const LINUX_TINT: Record<string, string> = {
  small: "bg-white text-[color:var(--dx-violet-ink)] ring-1 ring-[color:var(--dx-violet)]/25 shadow-[0_1px_2px_rgba(20,17,31,0.06)]",
  medium: "bg-[#d6c9ff] text-[color:var(--dx-violet-ink)]",
  large: "bg-[color:var(--dx-violet)] text-white",
  xlarge: "bg-[linear-gradient(160deg,#7c5cff,#c2449f)] text-white",
};

function MachineMark({ kind, size, className }: { kind: Machine["kind"]; size?: string; className?: string }) {
  const tile = cn("grid h-9 w-9 shrink-0 place-items-center rounded-[11px]", className);
  if (kind === "mac")
    return (
      <span className={cn(tile, "bg-[color:var(--dx-ink)] text-white")}>
        <AppleMark className="h-4 w-4 -translate-y-px" />
      </span>
    );
  if (kind === "iphone")
    return (
      <span className={cn(tile, "bg-[linear-gradient(160deg,#5fd3ff,#1668f2)] text-white")}>
        <Smartphone className="h-4 w-4" />
      </span>
    );
  return (
    <span className={cn(tile, LINUX_TINT[size ?? "small"] ?? LINUX_TINT.small)}>
      <LinuxMark className="h-[17px] w-[17px]" />
    </span>
  );
}

/** Specs on one line: "4 CPUs, 8 GB, Docker and Android" reads as "4 CPUs · 8 GB · Docker, Android". */
const shortSpecs = (specs: string) => specs.replace(/, /g, " · ").replace(" and ", ", ");

function RateTable({ view }: { view: PricingView }) {
  return (
    <Container className="split chapter">
      <div className="story">
        <h2 className="dx-h2 dx-glide">Machine rates</h2>
        <p>
          Use credits by the hour on Linux or by the minute on {view.mac ? "Mac and iPhone" : "iPhone"}. Small Linux is free on every
          paid plan.
        </p>
        <small>Your own computers are always free. They never show ads.</small>
      </div>
      <table className="rate-table">
        <thead>
          <tr>
            <th>Machine</th>
            <th>Specs</th>
            <th>Credits · {view.withAds ? "with ads" : "no ads"}</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td>
              <MachineMark kind="linux" size="small" className="mr-2 inline-grid! align-middle" />
              Small Linux
            </td>
            <td>{shortSpecs(SMALL_SIZE.specs)}</td>
            <td>{view.freeSmall.now ? view.freeSmall.now + " / hr on Free" : "Free"}</td>
          </tr>
          {view.machines.map((machine) => (
            <tr key={machine.id}>
              <td>
                <MachineMark kind={machine.kind} size={machine.id} className="mr-2 inline-grid! align-middle" />
                {machine.kind === "linux" ? machine.name.replace(" box", "") : machine.kind === "mac" ? "Cloud Mac" : "Cloud iPhone"}
              </td>
              <td>{shortSpecs(machine.specs)}</td>
              <td>{rate(machine)}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </Container>
  );
}

function Faq({ pricing }: { pricing: LivePricing }) {
  const { full, withAds } = pricing;
  const paid = PRICING_PLANS.find((plan) => plan.priceUsd > 0) ?? FREE_PLAN;
  const questions: Array<{ q: string; a: ReactNode }> = [
    {
      q: "Is the desktop app free forever?",
      a: (
        <>
          Yes. {BRAND.NAME} on your own Mac, Windows, Linux and iPhone is <span className="dx-free">free</span>, with every agent and
          every computer you connect. You pay your AI providers as you do today — or use Free Models.
        </>
      ),
    },
    {
      q: `Who gets the Free plan of ${BRAND.CLOUD_NAME}?`,
      a: `Anyone with a GitHub account. If it is under ${FREE_RULES.githubMinAgeDays} days old, add a card to start now (it is not charged). Free comes with ${formatCount(full.credits(FREE_PLAN.hours))} credits a month.`,
    },
    {
      q: "Where are ads and Free Models available?",
      a: (
        <>
          The ad price runs in the US, Canada, the UK and Australia
          {withAds?.ads ? `, where ${BRAND.CLOUD_NAME} costs ${withAds.ads.discountPct}% less with ads on` : ""}.{" "}
          {ADS_FREE_PLAN_SENTENCE} Free Models (DeepSeek and GLM, with no AI account or key) are available in the US and Canada for now.
        </>
      ),
    },
    {
      q: "What happens at 0 credits?",
      a: `On Free, work that uses credits pauses until your credits reset next month — nothing is charged. On paid plans, Small Linux never uses credits, and you can turn on extra credits (${full.extraPrice(paid) ?? "at the plan's rate"}).`,
    },
    {
      q: "How many cloud computers can I have?",
      a: `${PRICING_PLANS.map((plan) => `${plan.name} ${plan.computerLimit}`).join(", ")} at a time, awake or asleep. Lanes and chats are unlimited: free up a lane's computer and the lane keeps its chats, then gets a new computer the next time you send a message there.`,
    },
    {
      q: "What happens to machines I stop using?",
      a: `${BRAND.NAME} cleans up a cloud computer no one has used for ${FREE_PLAN.idleDays} days on Free, or ${PAID_IDLE_DAYS} days on a paid plan.`,
    },
    {
      q: "Can I change or cancel my plan?",
      a: `Yes, at any time, in ${BRAND.CLOUD_NAME} settings in the desktop app, on the web or on your iPhone.`,
    },
  ];
  return (
    <section className="dx-sheet dx-sheet-paper relative" aria-labelledby="faq">
      <div aria-hidden className="dx-sheet-bg">
        <div className="absolute -left-[8%] top-0 h-[520px] w-[50%] rounded-full bg-[radial-gradient(closest-side,rgba(124,92,255,0.14),transparent)]" />
        <div className="absolute inset-y-0 left-0 w-[45%] [background-image:radial-gradient(rgba(109,74,255,0.14)_1px,transparent_1.4px)] [background-size:22px_22px] [mask-image:radial-gradient(70%_60%_at_20%_30%,black,transparent)]" />
      </div>
      <Container className="relative grid gap-8 py-[clamp(64px,7.5vw,104px)] lg:grid-cols-[260px_minmax(0,1fr)] lg:gap-14">
        {/* The heading stays in view beside the questions, with a scout to keep it company. */}
        <div className="lg:sticky lg:top-[calc(var(--dx-nav-h)+40px)] lg:self-start">
          <div className="flex items-center gap-5 lg:flex-col lg:items-start">
            <div>
              <h2 id="faq" className="dx-h2">
                Questions
              </h2>
              <p className="mt-2 hidden text-[15px] leading-snug text-[color:var(--dx-ink-2)] lg:block">
                Plans, credits, and free local use.
              </p>
            </div>
            <FaqScout />
            <a
              href={LINKS.docs}
              className="dx-action group hidden min-h-[44px] items-center gap-2 rounded-full bg-white px-4 text-[15px] font-semibold text-[color:var(--dx-violet-ink)] shadow-[var(--dx-shadow)] ring-1 ring-[color:var(--dx-hair)] lg:inline-flex"
            >
              <BookOpen className="h-4 w-4" /> Read the docs{" "}
              <ArrowRight className="h-4 w-4 transition-transform group-hover:translate-x-0.5" />
            </a>
          </div>
        </div>
        <div>
          <div className="divide-y divide-[color:var(--dx-hair-2)] border-y border-[color:var(--dx-hair-2)]">
            {questions.map((item) => (
              <details key={item.q} open={item === questions[0]} className="dx-faq group transition-colors">
                <summary className="flex cursor-pointer items-center justify-between gap-6 px-4 py-5 text-[17px] font-semibold tracking-[-0.015em] transition-colors hover:text-[color:var(--dx-ink-2)]">
                  {item.q}
                  <span className="dx-faq-icon grid h-8 w-8 shrink-0 place-items-center rounded-full bg-white text-[color:var(--dx-violet-ink)] shadow-[0_1px_2px_rgba(20,17,31,0.08)] ring-1 ring-[color:var(--dx-hair-2)] transition-[transform,background-color] duration-300 sm:group-hover:bg-[color:var(--dx-violet-soft)]">
                    <Plus className="h-4 w-4" aria-hidden />
                  </span>
                </summary>
                <p className="px-4 pb-6 pr-14 text-[15.5px] leading-relaxed text-[color:var(--dx-ink-2)] dx-balance">{item.a}</p>
              </details>
            ))}
          </div>
        </div>
      </Container>
    </section>
  );
}

/** The owl from the app's scouts, idling beside the questions. */
function FaqScout() {
  const [play, setPlay] = useState(false);
  const [big, setBig] = useState(true);
  useEffect(() => {
    setPlay(!window.matchMedia("(prefers-reduced-motion: reduce)").matches);
    setBig(window.matchMedia("(min-width: 1024px)").matches);
  }, []);
  return (
    <span className="relative -ml-2 grid place-items-center">
      <span
        aria-hidden
        className="absolute inset-[-16%] rounded-full bg-[radial-gradient(closest-side,rgba(124,92,255,0.16),transparent)]"
      />
      <Scout animal="owl" size={big ? 148 : 72} play={play} state="idle" className="relative" />
    </span>
  );
}
