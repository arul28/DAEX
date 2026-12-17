import type { CSSProperties, ReactNode } from "react";
import type { CreditsTableRow, PlanCardModel } from "./planCardModel";
import "./planCards.css";

/**
 * A cloud plan's card, the same on the website and in the desktop's Settings:
 * the name and price, the month's credits as the one big number, one example,
 * one always-free line, and the button. Everything else lives in
 * `CreditsTable` under the cards. Each side sets its colours and sizes with
 * the `--pc-*` variables (`planCards.css`).
 */
export function PlanCard({ plan, art, tag, until, action, className, flags }: {
  plan: PlanCardModel;
  /** A small picture before the name. */
  art?: ReactNode;
  /** "Popular", "Your plan". */
  tag?: ReactNode;
  /** An account on old terms keeps these credits only until a date. */
  until?: string | null;
  action: ReactNode;
  className?: string;
  flags?: { current?: boolean; next?: boolean; fresh?: boolean; featured?: boolean };
}) {
  return (
    <article
      className={`plan-card${className ? ` ${className}` : ""}`}
      data-current={flags?.current || undefined}
      data-next={flags?.next || undefined}
      data-new={flags?.fresh || undefined}
      data-featured={flags?.featured || undefined}
      aria-label={`${plan.name}${flags?.current ? ", your plan" : ""}`}
    >
      <header className="plan-card-head">
        {art}
        <h3>{plan.name}</h3>
        {tag}
        <p>{plan.price}<span>/mo</span></p>
      </header>
      <div className="plan-card-credits">
        <p><b>{plan.credits}</b> <span>credits {until ? `until ${until}` : "a month"}</span></p>
        {plan.example ? <p className="plan-card-example">{plan.example}</p> : null}
      </div>
      <div className="plan-card-also">
        <p className="plan-card-free">{plan.alwaysFree}</p>
        {plan.extra ? <p className="plan-card-extra">{plan.extra}</p> : null}
      </div>
      <footer className="plan-card-action">{action}</footer>
    </article>
  );
}

export function PlanCardGrid({ columns, children }: { columns: number; children: ReactNode }) {
  return (
    <div className="plan-card-box">
      <div className="plan-card-grid" style={{ "--pc-cols": columns } as CSSProperties}>{children}</div>
    </div>
  );
}

/** "What credits buy": a machine a row, a plan a column. */
export function CreditsTable({ plans, rows, note }: { plans: readonly string[]; rows: readonly CreditsTableRow[]; note?: ReactNode }) {
  return (
    <div className="credits-table">
      <table>
        <caption>What credits buy <span>The whole month on one machine. Mix them as you like.</span></caption>
        <thead>
          <tr><td />{plans.map((plan) => <th key={plan} scope="col">{plan}</th>)}</tr>
        </thead>
        <tbody>
          {rows.map((row) => (
            <tr key={row.machine}>
              <th scope="row">{row.machine}<span>{row.rate}</span></th>
              {row.cells.map((cell, at) => <td key={plans[at]}>{cell}</td>)}
            </tr>
          ))}
        </tbody>
      </table>
      {note ? <p>{note}</p> : null}
    </div>
  );
}
