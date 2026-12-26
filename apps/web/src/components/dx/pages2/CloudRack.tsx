import { useRef, type CSSProperties } from "react";
import { cn } from "../../../lib/cn";
import { FREE_PLAN, NAMED_SIZES, PRICING_PLANS, SMALL_SIZE, formatCount } from "../../../lib/cloudPricing";
import { MARKETING_SCREENS } from "../../../lib/marketingAnalytics";
import { StepCounter, useTrackStep } from "../../../app/pages/product/kit";
import { AppleMark, LinuxMark } from "../../home/marks";
import { useRateComparison } from "../rateComparison";
import { useArrive } from "./parts";

type Machine = {
  id: string;
  name: string;
  specs: string;
  tags: string[];
  units: number;
  mac?: boolean;
  price: number;
  fullPrice: number;
  freeSmall?: boolean;
  per: "hour" | "minute";
};

function rateCaption(machine: Machine, isFree: boolean, withAds: boolean, hasAdsOffer: boolean): string {
  if (isFree) return hasAdsOffer ? "with ads or paid plan" : "on every paid plan";
  if (machine.freeSmall) return hasAdsOffer ? "credits / hr (Free w/ ads)" : "credits / hr on Free";
  const unit = machine.per === "hour" ? "hr" : "min";
  return withAds ? `credits / ${unit} · w/ ads` : `credits / ${unit}`;
}

function splitSpecs(specs: string): { specs: string; tags: string[] } {
  const parts = specs.split(", ");
  return { specs: parts.slice(0, 2).join(", "), tags: parts.slice(2).flatMap((part) => part.split(" and ")) };
}

function Blade({ t, live }: { t: number; live?: boolean }) {
  return (
    <span
      className="dxp2-unit relative flex h-[26px] w-full items-center gap-1.5 rounded-[9px] bg-[linear-gradient(180deg,#2d2650_0%,#18142c_100%)] px-2.5 shadow-[0_10px_18px_-10px_rgba(20,10,60,0.7),inset_0_1px_0_rgba(255,255,255,0.12)] md:h-[32px] md:rounded-[11px]"
      style={{ ["--t" as string]: t } as CSSProperties}
    >
      <span className={cn("h-[6px] w-[6px] rounded-full", live ? "bg-[#4ade80] shadow-[0_0_8px_#4ade80]" : "bg-[#4ade80]/70")} />
      <span className="h-[6px] w-[6px] rounded-full bg-[color:var(--dx-lilac)]/80" />
      <span className="ml-auto h-[10px] w-[42%] rounded-[3px] bg-[repeating-linear-gradient(90deg,rgba(255,255,255,0.16)_0_2px,transparent_2px_6px)]" />
    </span>
  );
}

function MacBox({ t }: { t: number }) {
  return (
    <span
      className="dxp2-unit relative flex h-[40px] w-full items-center justify-center rounded-[13px] border border-[#2b1b62]/20 bg-[linear-gradient(180deg,#ffffff_0%,#cfd0e8_100%)] shadow-[0_18px_28px_-12px_rgba(20,10,60,0.58),inset_0_-2px_0_rgba(20,10,60,0.16)] md:h-[46px] md:rounded-[15px]"
      style={{ ["--t" as string]: t } as CSSProperties}
    >
      <span className="absolute bottom-[9px] left-3 h-[4px] w-[4px] rounded-full bg-[#4ade80] shadow-[0_0_6px_#4ade80]" />
      <span className="h-[3px] w-[38%] rounded-full bg-[#14111f]/25" />
    </span>
  );
}

/**
 * Every DAEX Cloud computer size with live monthly credit context AND an
 * interactive No ads / With ads (−20%) toggle so visitors immediately see both
 * their monthly credit pool and how turning ads on lowers every hourly rate.
 */
export function CloudRack({ className }: { className?: string }) {
  const { pricing, view, toggle } = useRateComparison(MARKETING_SCREENS.PRODUCT_CLOUD);
  const freeMonthly = view.credits(FREE_PLAN.hours);
  const maxPlan = PRICING_PLANS[PRICING_PLANS.length - 1] ?? FREE_PLAN;
  const maxMonthly = view.credits(maxPlan.hours);
  const adsOffer = pricing.withAds?.ads ?? null;

  const small: Machine = {
    id: "small",
    name: `${SMALL_SIZE.label} Linux`,
    ...splitSpecs(SMALL_SIZE.specs),
    units: 1,
    price: view.freeSmall.now,
    fullPrice: pricing.full.freeSmall.now,
    freeSmall: true,
    per: "hour",
  };
  const rest = view.machines
    .filter((machine) => machine.kind === "mac" || NAMED_SIZES.some((size) => size.id === machine.id))
    .map((machine, i): Machine => {
      const fullMatch = pricing.full.machines.find((m) => m.id === machine.id);
      return {
        id: machine.id,
        name: machine.kind === "mac" ? "Cloud Mac" : machine.name.replace(" box", ""),
        ...splitSpecs(machine.specs),
        units: machine.kind === "mac" ? 1 : i + 2,
        mac: machine.kind === "mac",
        price: machine.price.now,
        fullPrice: fullMatch?.price.now ?? machine.price.now,
        per: machine.per,
      };
    });
  const machines = [small, ...rest];

  const ref = useRef<HTMLDivElement>(null);
  const track = useRef<HTMLUListElement>(null);
  const [shown] = useTrackStep(track);
  useArrive(ref, "--r", 0.15);

  return (
    <div ref={ref} className={cn("dxp2-rack dxp-rack-fast", className)}>
      {/* Monthly credit pool + interactive ad-discount toggle */}
      <div className="mb-8 flex flex-col gap-4 rounded-[20px] bg-[#16112b] px-5 py-4 text-white shadow-[0_24px_50px_-28px_rgba(20,10,60,0.65)] ring-1 ring-[#7c5cff]/25 sm:flex-row sm:items-center sm:justify-between">
        <div className="min-w-0">
          <p className="text-[15.5px] font-semibold tracking-[-0.015em] text-white">
            Every Free account includes <span className="dx-num text-[color:var(--dx-lilac)]">{formatCount(freeMonthly)} credits / month</span>
            <span className="hidden text-white/65 sm:inline"> · Paid plans up to {formatCount(maxMonthly)} / month</span>
          </p>
          <p className="mt-0.5 text-[13.5px] text-white/75">
            {adsOffer
              ? view.withAds
                ? `Showing ad-supported rates (${adsOffer.discountPct}% less — Small Linux is Free).`
                : `Turn ads on to pay ${adsOffer.discountPct}% less per hour — and make Small Linux completely Free.`
              : "Small Linux is free on every paid plan; bigger machines use credits only while awake."}
          </p>
        </div>
        {toggle && <div className="shrink-0">{toggle}</div>}
      </div>

      <StepCounter step={shown} n={machines.length} className="mb-4 md:hidden" />
      <div className="-mx-5 overflow-hidden px-5 sm:-mx-8 sm:px-8 md:mx-0 md:overflow-visible md:px-0">
        <ul
          ref={track}
          className="dx-noscroll flex snap-x snap-mandatory scroll-px-5 gap-3.5 overflow-x-auto pb-2 md:grid md:grid-cols-5 md:gap-[clamp(12px,1.6vw,26px)] md:overflow-visible md:pb-0"
        >
          {machines.map((machine, colIdx) => {
            const isFree = machine.price === 0;
            const headerT = 0.02 + colIdx * 0.025;
            const times = Array.from({ length: machine.units }, (_, u) => 0.05 + colIdx * 0.035 + u * 0.022);
            const markAt = 0.06 + colIdx * 0.035 + machine.units * 0.022;
            return (
              <li
                key={machine.id}
                className="flex w-[76vw] max-w-[280px] shrink-0 snap-start flex-col items-center rounded-[22px] bg-white/55 px-4 py-5 shadow-[0_12px_32px_-20px_rgba(43,27,98,0.35)] ring-1 ring-[#2b1b62]/[0.08] md:w-auto md:max-w-none md:rounded-none md:bg-transparent md:p-0 md:shadow-none md:ring-0"
              >
                <span className="dxp2-unit flex h-[76px] flex-col items-center justify-end text-center" style={{ ["--t" as string]: headerT } as CSSProperties}>
                  {isFree ? (
                    <span className="flex items-baseline gap-2">
                      {view.withAds && machine.fullPrice > 0 && (
                        <span className="dx-num text-[17px] font-medium text-[color:var(--dx-ink-2)]/60 line-through">
                          {formatCount(machine.fullPrice)}
                        </span>
                      )}
                      <span className="dx-free text-[clamp(30px,3vw,44px)] leading-none tracking-[-0.04em]">Free</span>
                    </span>
                  ) : (
                    <span className="flex items-baseline gap-2">
                      {view.withAds && machine.fullPrice > machine.price && (
                        <span className="dx-num text-[17px] font-medium text-[color:var(--dx-ink-2)]/60 line-through">
                          {formatCount(machine.fullPrice)}
                        </span>
                      )}
                      <span className="dx-num text-[clamp(30px,3vw,44px)] font-semibold leading-none tracking-[-0.04em] text-[color:var(--dx-ink)]">
                        {formatCount(machine.price)}
                      </span>
                    </span>
                  )}
                  <span className="mt-1.5 whitespace-nowrap text-[13px] font-medium text-[color:var(--dx-ink-2)]">
                    {rateCaption(machine, isFree, view.withAds, Boolean(adsOffer))}
                  </span>
                </span>
                <div className={cn("relative mt-4 flex min-h-[112px] w-full max-w-[150px] flex-col-reverse items-center gap-[6px] md:mt-6 md:h-[222px] md:max-w-[172px]", isFree && "dxp2-free")}>
                  {machine.mac ? <MacBox t={times[0] ?? 0.05} /> : times.map((t, i) => <Blade key={i} t={t} live={i === 0} />)}
                  <span
                    className={cn(
                      "dxp2-unit mb-1.5 grid h-11 w-11 shrink-0 place-items-center rounded-[13px] shadow-[0_14px_24px_-12px_rgba(20,10,60,0.5)] md:h-12 md:w-12 md:rounded-[14px]",
                      isFree ? "bg-[color:var(--dx-violet)] text-white" : "border border-[#2b1b62]/10 bg-white text-[color:var(--dx-ink)]",
                    )}
                    style={{ ["--t" as string]: markAt } as CSSProperties}
                  >
                    {machine.mac ? <AppleMark className="h-5 w-5 -translate-y-px" /> : <LinuxMark className="h-[22px] w-[22px]" />}
                  </span>
                </div>

                <span aria-hidden className="mt-2 h-[10px] w-full max-w-[190px] rounded-[50%] bg-[radial-gradient(closest-side,rgba(43,27,98,0.32),transparent)]" />

                <p className="mt-3 text-center text-[16px] font-semibold tracking-[-0.02em] text-[color:var(--dx-ink)] md:text-[17px]">{machine.name}</p>
                <p className="dx-num mt-0.5 text-center text-[13px] text-[color:var(--dx-ink-2)] md:text-[14px]">{machine.specs}</p>
                <p className="mt-2 flex min-h-[24px] flex-wrap justify-center gap-1.5">
                  {machine.tags.map((tag) => (
                    <span key={tag} className="rounded-full bg-white/80 px-2.5 py-[3px] text-[13px] font-medium text-[color:var(--dx-violet-ink)] shadow-[0_1px_2px_rgba(43,27,98,0.12)]">
                      {tag}
                    </span>
                  ))}
                </p>
              </li>
            );
          })}
        </ul>
      </div>
    </div>
  );
}
