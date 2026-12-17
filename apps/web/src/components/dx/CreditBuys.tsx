import { useState, type ReactNode } from "react";
import { FREE_PLAN, PRICING_PLANS, formatCount, type PricingPlan } from "../../lib/cloudPricing";
import type { Machine, PricingView } from "../../lib/pricingView";
import { PLAN_SCOUTS } from "./CreditRuler";
import { MachineMark } from "./MachineMark";

type Tile = {
  kind: Machine["kind"];
  name: string;
  /** The screen that machine gives an agent. */
  shot: string;
  big: string;
  unit?: string;
  /** Two short labels, each on one line. */
  lines: [string, string];
};

/** What the plan's whole month buys on each kind of machine, at the prices the page shows. */
function tilesFor(view: PricingView, plan: PricingPlan): Tile[] {
  const machine = (id: Machine["id"]) => view.machines.find((m) => m.id === id);
  const minutes = (id: "mac" | "iphone", name: string, shot: string, line: string): Tile[] => {
    const m = machine(id);
    if (!m) return [];
    return [{ kind: id, name, shot, big: formatCount(view.timeOn(plan.hours, m)), unit: "min", lines: [line, `${formatCount(m.price.now)} credits a minute`] }];
  };
  const medium = machine("medium");
  const onMedium = medium ? `${formatCount(view.timeOn(plan.hours, medium))} hrs on Medium` : "";
  // On Free, Small uses credits with no ads: then it is one or the other, not both.
  const smallUsesCredits = plan.priceUsd === 0 && view.freeSmallStoredRate > 0;
  const linux: Tile = smallUsesCredits
    ? { kind: "linux", name: "Linux computer", shot: "linux", big: formatCount(Math.floor(plan.hours / view.freeSmallStoredRate + 1e-9)), unit: "hrs", lines: ["on Small", `or ${onMedium}`] }
    : { kind: "linux", name: "Linux computer", shot: "linux", big: "Unlimited", lines: [plan.priceUsd === 0 && !view.freeSmallFree ? "Small hours, with ads on" : "Small hours", `plus ${onMedium}`] };
  return [linux, ...minutes("mac", "Cloud Mac", "mac", "Xcode, 6 CPUs, 8 GB"), ...minutes("iphone", "Cloud iPhone", "iphone", "Simulator, no Mac needed")];
}

/** "What credits buy": three machines, and a plan switch that changes their numbers. */
export function CreditBuys({ view, adsToggle }: { view: PricingView; adsToggle: ReactNode }) {
  const [plan, setPlan] = useState<PricingPlan>(FREE_PLAN);
  return (
    <section className="credit-buys" aria-labelledby="credit-buys">
      <header>
        <div>
          <h2 id="credit-buys">What credits buy</h2>
          <p>A whole month on one, or mix all three.</p>
        </div>
        <div className="credit-buys-switches">
          <div className="switcher" role="group" aria-label="Plan">
            {PRICING_PLANS.map((p) => (
              <button key={p.id} type="button" aria-pressed={plan.id === p.id} onClick={() => setPlan(p)}>
                <img src={PLAN_SCOUTS[p.id]} alt="" width={22} height={22} loading="lazy" decoding="async" />
                {p.name}
              </button>
            ))}
          </div>
          {adsToggle}
        </div>
      </header>
      <ul aria-live="polite">
        {tilesFor(view, plan).map((tile) => (
          <li key={tile.kind} data-kind={tile.kind}>
            <div className="credit-buys-art" aria-hidden>
              <img
                src={tile.kind === "iphone" ? "/images/redesign/cap/iphone-1x.webp" : `/images/redesign/pricing/${tile.shot}.webp`}
                alt=""
                loading="lazy"
                decoding="async"
              />
            </div>
            <div className="credit-buys-copy">
              <h3>
                <MachineMark kind={tile.kind} size="large" className="h-7 w-7 rounded-[9px]" />
                {tile.name}
              </h3>
              <p className="credit-buys-big">
                <b key={`${plan.id}-${tile.big}`} className="dx-swap">{tile.big}</b>
                {tile.unit ? <span>{tile.unit}</span> : null}
              </p>
              <p>{tile.lines[0]}</p>
              <p>{tile.lines[1]}</p>
            </div>
          </li>
        ))}
      </ul>
      <p className="credit-buys-fine">
        {view.withAds ? (
          <>
            <span>Ad prices apply while you use a cloud chat.</span> <span>Automations and CLI sessions use standard rates.</span>
          </>
        ) : (
          <span>Standard rates, with no ads.</span>
        )}
      </p>
    </section>
  );
}
