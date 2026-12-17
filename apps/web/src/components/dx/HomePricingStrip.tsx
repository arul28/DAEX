import { Link } from "react-router-dom";
import { ArrowRight, Clock3, KeyRound, ShieldCheck } from "lucide-react";
import { MARKETING_CTA_LABELS, MARKETING_CTA_POSITIONS, MARKETING_FEATURES, MARKETING_SCREENS } from "../../lib/marketingAnalytics";
import { Container, SectionHead, Sheet } from "./Section";
import { useRateComparison } from "./CreditRuler";
import { SitePlanCards } from "./PlanCards";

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
      title: "$0 on your computers",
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
              data-ade-analytics-cta={MARKETING_CTA_LABELS.VIEW_PRICING}
              data-ade-analytics-position={MARKETING_CTA_POSITIONS.HOME_CLOUD}
              className="group inline-flex min-h-[42px] items-center gap-1.5 rounded-full bg-white px-4 text-[14px] font-semibold text-[color:var(--dx-violet-ink)] shadow-[0_1px_2px_rgba(20,17,31,0.06)] ring-1 ring-[color:var(--dx-hair-2)] transition-colors hover:bg-[color:var(--dx-violet-soft)]"
            >
              Credit calculator <ArrowRight className="h-4 w-4 transition-transform group-hover:translate-x-0.5" />
            </Link>
          </div>
        </div>

        <div className="mt-7">
          <SitePlanCards view={view} position={MARKETING_CTA_POSITIONS.HOME_CLOUD} />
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
