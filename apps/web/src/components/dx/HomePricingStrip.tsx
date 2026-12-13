import { Link } from "react-router-dom";
import { ArrowRight, Clock3, KeyRound, ShieldCheck } from "lucide-react";
import { cn } from "../../lib/cn";
import {
  PRICING_PLANS,
  cloudComputersPhrase,
  formatCount,
  type PricingPlan,
} from "../../lib/cloudPricing";
import { type Machine, type PricingView } from "../../lib/pricingView";
import { PLAN_CTAS, planHref } from "../../lib/planLinks";
import { MARKETING_CTA_POSITIONS, MARKETING_FEATURES, MARKETING_SCREENS } from "../../lib/marketingAnalytics";
import { Container, SectionHead, Sheet } from "./Section";
import { useRateComparison } from "./CreditRuler";

const PLAN_SCOUTS: Record<string, string> = {
  free: "/images/redesign/art/owl.webp",
  plus: "/images/redesign/art/fox.webp",
  pro: "/images/redesign/art/penguin.webp",
  max: "/images/redesign/r4/pricing-bear.webp",
};

const byId = (view: PricingView, id: Machine["id"]) => view.machines.find((machine) => machine.id === id);
const byKind = (view: PricingView, kind: Machine["kind"]) => view.machines.find((machine) => machine.kind === kind);

function CompactPlanCard({ plan, view }: { plan: PricingPlan; view: PricingView }) {
  const credits = view.credits(plan.hours);
  const medium = byId(view, "medium");
  const phone = byKind(view, "iphone");
  const hrs = medium ? view.timeOn(plan.hours, medium) : 0;
  const mins = phone ? view.timeOn(plan.hours, phone) : 0;
  const featured = plan.id === "pro";
  const free = plan.priceUsd === 0;
  const cta = PLAN_CTAS[plan.id];
  const modeKey = view.withAds ? "ads" : "full";
  const pillCls = view.withAds
    ? "dx-rate-pop inline-flex items-baseline rounded-md bg-[#ede7ff] px-1.5 py-0.5 font-bold text-[color:var(--dx-violet-ink)] tabular-nums"
    : "dx-rate-pop inline-flex items-baseline rounded-md bg-[#14111f]/[0.06] px-1.5 py-0.5 font-bold text-[color:var(--dx-ink)] tabular-nums";

  return (
    <article
      className={cn(
        "dx-glide dx-lift relative flex flex-col justify-between overflow-hidden rounded-[20px] bg-white p-4 sm:p-5",
        featured
          ? "shadow-[0_0_0_2px_rgba(109,74,255,0.9),0_30px_60px_-32px_rgba(109,74,255,0.52)]"
          : "shadow-[0_1px_2px_rgba(20,17,31,0.06),0_20px_42px_-30px_rgba(20,17,31,0.3)] ring-1 ring-[#14111f]/[0.07]",
      )}
    >
      <div>
        <div className="flex items-start justify-between gap-2">
          <div>
            <div className="flex items-center gap-1.5">
              <h3 className="text-[16px] font-semibold tracking-[-0.02em] text-[color:var(--dx-ink)]">{plan.name}</h3>
              {featured && (
                <span className="rounded-full bg-[color:var(--dx-violet-soft)] px-2 py-0.5 text-[10.5px] font-semibold text-[color:var(--dx-violet-ink)]">
                  Popular
                </span>
              )}
            </div>
            <p className="mt-1.5 flex items-baseline gap-1 tabular-nums">
              <span className="text-[32px] font-semibold leading-none tracking-[-0.04em] text-[color:var(--dx-ink)]">
                ${plan.priceUsd}
              </span>
              <span className="text-[13px] text-[color:var(--dx-ink-3)]">/mo</span>
            </p>
          </div>
          {PLAN_SCOUTS[plan.id] && (
            <img
              src={PLAN_SCOUTS[plan.id]}
              alt=""
              aria-hidden
              width={96}
              height={96}
              loading="lazy"
              decoding="async"
              className="h-12 w-12 shrink-0 drop-shadow-[0_8px_12px_rgba(20,17,31,0.18)]"
            />
          )}
        </div>

        <p className="mt-2 text-[13px] font-medium text-[color:var(--dx-ink-3)] tabular-nums">
          {formatCount(credits)} credits / mo · {cloudComputersPhrase(plan.computerLimit)}
        </p>

        <ul className="mt-3 space-y-2 border-t border-[color:var(--dx-hair)] pt-3 text-[13.5px] text-[color:var(--dx-ink-2)]">
          <li className="flex items-center justify-between gap-2">
            <span>Medium Linux</span>
            <span key={`hrs-${modeKey}`} className={pillCls}>
              {formatCount(hrs)} hrs
            </span>
          </li>
          <li className="flex items-center justify-between gap-2">
            <span>Cloud Mac / iPhone</span>
            <span key={`min-${modeKey}`} className={pillCls}>
              {formatCount(mins)} min
            </span>
          </li>
          <li className="flex items-center justify-between gap-2">
            <span>Small Linux</span>
            <span
              key={`sm-${modeKey}`}
              className={
                !free || view.freeSmall.now === 0
                  ? "dx-rate-pop inline-flex items-baseline rounded-md bg-[#dcfce7] px-1.5 py-0.5 font-bold text-[#15803d]"
                  : pillCls
              }
            >
              {!free ? "Unlimited" : view.freeSmall.now === 0 ? "Free" : `${view.freeSmall.now} cr/hr`}
            </span>
          </li>
        </ul>
      </div>

      <a
        href={planHref(plan.id)}
        target="_blank"
        rel="noreferrer"
        data-ade-analytics-cta={cta.cta}
        data-ade-analytics-position={MARKETING_CTA_POSITIONS.HOME_CLOUD}
        className={cn("dx-btn mt-4 w-full !min-h-[40px] !py-2 !text-[14px]", featured ? "dx-btn-violet" : "dx-btn-line")}
      >
        {cta.label}
      </a>
    </article>
  );
}

/**
 * Compact homepage pricing + crisp 3-item guarantee strip: defaults to
 * With ads (-20%), visually highlights every rate that updates on toggle,
 * and keeps copy razor-short.
 */
export function HomePricingStrip() {
  const { view, toggle } = useRateComparison(MARKETING_SCREENS.HOME);

  const guarantees = [
    {
      Icon: KeyRound,
      title: "$0 on your machines",
      line: "Bring your own AI plans. 0% markup.",
    },
    {
      Icon: ShieldCheck,
      title: "Passwords stay masked",
      line: "AES-256 vault. Agents sign in blind.",
      to: "/security",
      linkLabel: "Security",
    },
    {
      Icon: Clock3,
      title: "Pay only while awake",
      line: "One pool for Linux, Mac & iPhone.",
      to: "/pricing",
      linkLabel: "All rates",
    },
  ];

  return (
    <Sheet tone="paper" id="pricing">
      <Container className="py-[clamp(48px,5.5vw,80px)]">
        <div className="flex flex-col gap-4 lg:flex-row lg:items-end lg:justify-between lg:gap-8">
          <SectionHead
            title={
              <>
                Simple pricing. <span className="dx-accent">Start free.</span>
              </>
            }
            sentence={
              <>
                <strong className="font-semibold text-[color:var(--dx-violet-ink)]">$0 forever</strong> on your own computers — plus free Cloud Linux, Mac, iPhone &amp; TestFlight.
              </>
            }
          />
          <div className="flex flex-wrap items-center gap-3 lg:shrink-0">
            {toggle && (
              <div className="rounded-full bg-[#150f2e] p-1 shadow-[0_12px_28px_-14px_rgba(20,17,31,0.55)]">
                {toggle}
              </div>
            )}
            <Link
              to="/pricing"
              data-ade-analytics-feature={MARKETING_FEATURES.VIEW_PRICING}
              data-ade-analytics-cta="view_pricing"
              data-ade-analytics-position={MARKETING_CTA_POSITIONS.HOME_CLOUD}
              className="group inline-flex min-h-[42px] items-center gap-1.5 rounded-full bg-white px-4 text-[14px] font-semibold text-[color:var(--dx-violet-ink)] shadow-[0_1px_2px_rgba(20,17,31,0.06)] ring-1 ring-[color:var(--dx-hair-2)] transition-colors hover:bg-[color:var(--dx-violet-soft)]"
            >
              Credit calculator <ArrowRight className="h-4 w-4 transition-transform group-hover:translate-x-0.5" />
            </Link>
          </div>
        </div>

        <div className="mt-7 grid grid-cols-1 gap-3.5 sm:grid-cols-2 lg:grid-cols-4">
          {PRICING_PLANS.map((plan) => (
            <CompactPlanCard key={plan.id} plan={plan} view={view} />
          ))}
        </div>

        {/* Crisp 1-line guarantees — zero word soup */}
        <ul className="mt-5 grid grid-cols-1 gap-3 md:grid-cols-3">
          {guarantees.map(({ Icon, title, line, to, linkLabel }) => (
            <li
              key={title}
              className="dx-glide flex items-center gap-3.5 rounded-[16px] bg-white/85 px-4 py-3.5 ring-1 ring-[#14111f]/[0.07]"
            >
              <span className="grid h-9 w-9 shrink-0 place-items-center rounded-[10px] bg-[color:var(--dx-violet-soft)] text-[color:var(--dx-violet-ink)]">
                <Icon className="h-4 w-4" strokeWidth={2.1} />
              </span>
              <div className="min-w-0 flex-1">
                <p className="text-[15px] font-semibold leading-tight tracking-[-0.015em] text-[color:var(--dx-ink)]">{title}</p>
                <p className="mt-0.5 text-[13.5px] leading-snug text-[color:var(--dx-ink-2)]">{line}</p>
              </div>
              {to && linkLabel && (
                <Link
                  to={to}
                  className="group inline-flex shrink-0 items-center gap-1 text-[13px] font-semibold text-[color:var(--dx-violet-ink)] hover:text-[color:var(--dx-violet)]"
                >
                  {linkLabel} <ArrowRight className="h-3.5 w-3.5 transition-transform group-hover:translate-x-0.5" />
                </Link>
              )}
            </li>
          ))}
        </ul>
      </Container>
    </Sheet>
  );
}
