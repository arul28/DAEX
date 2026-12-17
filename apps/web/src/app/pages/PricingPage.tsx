import { useEffect, useState, type ReactNode } from "react";
import { ArrowRight, BookOpen, Plus } from "lucide-react";
import { LINKS } from "../../lib/links";
import { useDocumentTitle } from "../../lib/useDocumentTitle";
import {
  ADS_FREE_PLAN_SENTENCE,
  FREE_PLAN,
  FREE_RULES,
  PAID_IDLE_DAYS,
  PRICING_PLANS,
  SMALL_SIZE,
  formatCount,
} from "../../lib/cloudPricing";
import { adPriceRuleSentence, type LivePricing, type Machine } from "../../lib/pricingView";
import { MARKETING_CTA_POSITIONS, MARKETING_SCREENS } from "../../lib/marketingAnalytics";
import { Container, Sheet } from "../../components/dx/Section";
import { CloudSignupButton, OpenWebButton } from "../../components/dx/ctas";
import { Scout } from "../../components/dx/Scout";
import { CreditBuys } from "../../components/dx/CreditBuys";
import { FreeForever } from "../../components/dx/FreeForever";
import { MachineMark } from "../../components/dx/MachineMark";
import { SitePlanCards } from "../../components/dx/PlanCards";
import { useRateComparison } from "../../components/dx/rateComparison";
import { BRAND } from "../../../../desktop/src/shared/brand";

export const PRICING_TITLE = `Pricing — ${BRAND.NAME}`;

/**
 * `/pricing`: free on your own computers, then DAEX Cloud's four plans, what
 * credits buy, and the questions people ask. Every number is the account server's own (`cloudPricing.ts`, `pricingView.ts`); only
 * the ad prices wait for the visitor's country.
 */
export function PricingPage() {
  useDocumentTitle(PRICING_TITLE);
  const { pricing, view, toggle } = useRateComparison(MARKETING_SCREENS.PRICING);
  return (
    <div className="overflow-x-clip pb-[clamp(14px,1.8vw,28px)]">
      <header className="pricing-intro dx-dark relative overflow-clip bg-[#07061a] text-white">
        <div className="price-sky" />
        {/* Short, so all four plan cards and the start of "What credits buy" fit above the fold at 900 px. */}
        <Container className="relative pb-[clamp(92px,8vw,112px)] pt-[calc(var(--dx-nav-h)+clamp(12px,1.6vw,22px))] text-center">
          <h1 className="dx-glide mx-auto text-[clamp(32px,4.3vw,58px)] font-semibold leading-[1.02] tracking-[-0.04em]">
            <span className="block [text-wrap:balance]">Free on your own computers.</span>
            <span className="block text-[color:var(--dx-lilac)] [text-wrap:balance]">Simple pricing for Cloud.</span>
          </h1>
          <p className="dx-lead dx-balance mx-auto mt-3.5 max-w-[60ch] text-white/75 max-sm:text-[15.5px] max-sm:leading-[1.4]">
            Pick a monthly credit pool for Linux, Mac and iPhone.
          </p>
        </Container>
      </header>

      <section aria-labelledby="plans" className="dx-sheet dx-sheet-paper relative z-10 -mt-[clamp(78px,7.5vw,100px)]">
        <h2 id="plans" className="sr-only">
          Plans
        </h2>
        <Container className="pb-[clamp(44px,5vw,72px)] pt-[clamp(18px,2vw,26px)]">
          <SitePlanCards view={view} position={MARKETING_CTA_POSITIONS.PRICING_PAGE} />
          <CreditBuys view={view} adsToggle={toggle} />
          <FreeForever view={view} />
        </Container>
      </section>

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

/** "8 / hr", "4 / min", or "Free". */
const rate = (credits: number, per: Machine["per"]) => (credits === 0 ? "Free" : `${formatCount(credits)} / ${per === "hour" ? "hr" : "min"}`);

/** Specs on one line: "4 CPUs, 8 GB, Docker and Android" reads as "4 CPUs · 8 GB · Docker, Android". */
const shortSpecs = (specs: string) => specs.replace(/, /g, " · ").replace(" and ", ", ");

/** Every machine's exact rate: with ads and with no ads where the visitor's country has ads, else one column. */
function MachineRates({ pricing }: { pricing: LivePricing }) {
  const { full, withAds } = pricing;
  const views = withAds ? [withAds, full] : [full];
  const small = (name: string, rates: number[]) => ({
    key: name, kind: "linux" as const, size: "small", name, specs: shortSpecs(SMALL_SIZE.specs), rates: rates.map((r) => rate(r, "hour")),
  });
  const free = views.map(() => 0);
  const rows = [
    ...(full.freeSmallFree
      ? [small("Small Linux", free)]
      : [small("Small, paid plans", free), small("Small, Free plan", views.map((view) => view.freeSmall.now))]),
    ...full.machines.map((machine, index) => ({
      key: machine.id,
      kind: machine.kind,
      size: machine.id,
      name: machine.kind === "linux" ? machine.name.replace(" box", "") : machine.kind === "mac" ? "Cloud Mac" : "Cloud iPhone",
      specs: shortSpecs(machine.specs),
      rates: views.map((view) => rate((view.machines[index] ?? machine).price.now, machine.per)),
    })),
  ];
  return (
    <div className="machine-rates">
      <table className="rate-table">
        <thead>
          <tr>
            <th>Machine</th>
            <th>Specs</th>
            {withAds ? (
              <>
                <th>With ads</th>
                <th>No ads</th>
              </>
            ) : (
              <th>Credits</th>
            )}
          </tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.key}>
              <td>
                <MachineMark kind={row.kind} size={row.size} className="mr-2 inline-grid! align-middle max-sm:h-7 max-sm:w-7 max-sm:rounded-[9px]" />
                {row.name}
              </td>
              <td>{row.specs}</td>
              {row.rates.map((value, index) => (
                <td key={index}>{value}</td>
              ))}
            </tr>
          ))}
        </tbody>
      </table>
      {withAds?.ads && <p>{adPriceRuleSentence(withAds.ads)}</p>}
    </div>
  );
}

function Faq({ pricing }: { pricing: LivePricing }) {
  const { full, withAds } = pricing;
  const paid = PRICING_PLANS.find((plan) => plan.priceUsd > 0) ?? FREE_PLAN;
  const questions: Array<{ q: string; a: ReactNode; more?: ReactNode }> = [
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
      q: "Who gets the Free plan?",
      a: `Anyone with a GitHub account gets ${BRAND.CLOUD_NAME} Free. If the account is under ${FREE_RULES.githubMinAgeDays} days old, add a card to start now (it is not charged). Free comes with ${formatCount(full.credits(FREE_PLAN.hours))} credits a month.`,
    },
    {
      q: "Where are ads and Free Models?",
      a: (
        <>
          The ad price runs in the US, Canada, the UK and Australia
          {withAds?.ads ? `, where ${BRAND.CLOUD_NAME} costs ${withAds.ads.discountPct}% less with ads on` : ""}.{" "}
          {ADS_FREE_PLAN_SENTENCE} Free Models (GPT-6, DeepSeek, GLM and Muse, with a fresh allowance every day and no AI account or key) are available in the US and Canada for now.
        </>
      ),
    },
    {
      q: "What does each machine cost?",
      a: `In credits: Linux by the hour, ${full.mac ? "Mac and iPhone" : "iPhone"} by the minute. A sleeping machine uses none, and your own computers are always free.`,
      more: <MachineRates pricing={pricing} />,
    },
    {
      q: "What happens at 0 credits?",
      a: `On Free, work that uses credits pauses until your credits reset next month — nothing is charged. On paid plans, Small Linux never uses credits, and you can turn on extra credits (${full.extraPrice(paid) ?? "at the plan's rate"}).`,
    },
    {
      q: "How many computers can I have?",
      a: `${PRICING_PLANS.map((plan) => `${plan.name} ${plan.computerLimit}`).join(", ")} cloud computers at a time, awake or asleep. Lanes and chats are unlimited: free up a lane's computer and the lane keeps its chats, then gets a new computer the next time you send a message there.`,
    },
    {
      q: "What if I stop using a machine?",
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
      <Container className="relative grid grid-cols-[minmax(0,1fr)] gap-8 py-[clamp(64px,7.5vw,104px)] lg:grid-cols-[260px_minmax(0,1fr)] lg:gap-14">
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
                <summary className="flex cursor-pointer items-center justify-between gap-6 px-4 py-5 text-[17px] max-sm:gap-3 max-sm:px-2 max-sm:text-[15px] font-semibold tracking-[-0.015em] transition-colors hover:text-[color:var(--dx-ink-2)]">
                  {item.q}
                  <span className="dx-faq-icon grid h-8 w-8 shrink-0 place-items-center rounded-full bg-white text-[color:var(--dx-violet-ink)] shadow-[0_1px_2px_rgba(20,17,31,0.08)] ring-1 ring-[color:var(--dx-hair-2)] transition-[transform,background-color] duration-300 sm:group-hover:bg-[color:var(--dx-violet-soft)]">
                    <Plus className="h-4 w-4" aria-hidden />
                  </span>
                </summary>
                <p className="px-4 pb-6 pr-14 max-sm:px-2 text-[15.5px] leading-relaxed text-[color:var(--dx-ink-2)] dx-balance">{item.a}</p>
                {item.more}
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
