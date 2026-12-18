import type { CSSProperties, ReactNode } from "react";
import type { PlanCardModel } from "./planCardModel";
import "./planCards.css";

/**
 * A cloud plan's card, the same on the website and in the desktop's Settings:
 * the name and price, the month's credits as the one big number, what is always
 * free, one small line, and the button. No line wraps. Each side sets its colours and sizes with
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
      </div>
      <div className="plan-card-also">
        <p className="plan-card-free">{plan.alwaysFree}</p>
        {plan.note ? <p className="plan-card-note">{plan.note}</p> : null}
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
