import type { CSSProperties, ReactNode } from "react";
import { ProviderLogo } from "../../shared/ProviderLogos";
import "./whatsNewScenes.css";

/**
 * Drawn scenes for "What's new" pages whose feature is a number, a process
 * or a handful of small things, or lives outside the window (the MacBook's
 * notch). Each one is built from the real
 * measurements or the real copy, never a mock-up of the app.
 */

/** One measured thing, before and after (lower is better): `after` is drawn against `before`. */
type Measure = {
  label: string;
  before: number;
  after: number;
  /** Appended to each number as written (" ms", " s", "%", " MB"). */
  unit: string;
};

/** Whole numbers and anything from 100 up: no decimals; from 10, one; below, two. */
function fractionDigits(value: number): number {
  if (value >= 100 || Number.isInteger(value)) return 0;
  return value >= 10 ? 1 : 2;
}

function formatValue(value: number, unit: string): string {
  const digits = fractionDigits(value);
  return `${value.toLocaleString("en-US", { maximumFractionDigits: digits, minimumFractionDigits: 0 })}${unit}`;
}

/**
 * Before and after as two bars per measure: the old one a dim ghost at full
 * length, the new one lit, drawn to scale over it. The headline number (how
 * many times faster, or how much less) sits above, large.
 */
export function MeasureScene({
  badge,
  badgeLabel,
  measures,
  footnote,
}: {
  /** The one number to remember ("30×", "−89%"). */
  badge: string;
  badgeLabel: string;
  measures: readonly Measure[];
  /** Where the numbers come from. */
  footnote: string;
}) {
  return (
    <div className="wns-measure">
      <div className="wns-measure-badge">
        <span className="wns-measure-badge-value">{badge}</span>
        <span className="wns-measure-badge-label">{badgeLabel}</span>
      </div>
      <ol className="wns-measure-rows">
        {measures.map((measure, index) => {
          const share = Math.max(0.025, measure.after / measure.before);
          return (
            <li key={measure.label} className="wns-measure-row" style={{ "--wns-order": index } as CSSProperties}>
              <span className="wns-measure-label">{measure.label}</span>
              <span className="wns-measure-track" aria-hidden>
                <span className="wns-measure-before" />
                <span className="wns-measure-after" style={{ "--wns-share": share } as CSSProperties} />
              </span>
              <span className="wns-measure-values">
                <s>{formatValue(measure.before, measure.unit)}</s>
                <b>{formatValue(measure.after, measure.unit)}</b>
              </span>
            </li>
          );
        })}
      </ol>
      <p className="wns-foot">{footnote}</p>
    </div>
  );
}

/** A peek dropping out of the notch: who, what, and where. */
function Peek({ logo, title, detail }: { logo: ReactNode; title: string; detail: string }) {
  return (
    <div className="wns-peek">
      <span className="wns-peek-logo">{logo}</span>
      <span className="wns-peek-words">
        <span className="wns-peek-title">{title}</span>
        <span className="wns-peek-detail">{detail}</span>
      </span>
      <span className="wns-peek-dot" aria-hidden />
    </div>
  );
}

/** The editor behind the notch: indent, length (% of the line) and colour of each line. */
const CODE_LINES: readonly [number, number, "key" | "text" | "str"][] = [
  [0, 34, "key"], [1, 52, "text"], [1, 40, "str"], [2, 46, "text"], [2, 28, "str"],
  [1, 22, "key"], [0, 12, "text"], [0, 38, "key"], [1, 56, "text"],
];

/**
 * The top of a MacBook screen: the menu bar, the notch, and DAEX's peek
 * growing out of it, and the one line you get back after time away. Copy from the notch
 * feature itself (`components/notch`).
 */
export function NotchScene() {
  return (
    <div className="wns-notch">
      <div className="wns-notch-screen">
        <div className="wns-notch-menubar" aria-hidden>
          <span className="wns-notch-apple" />
          <span>Xcode</span>
          <span>File</span>
          <span>Edit</span>
          <span>View</span>
          <span>Product</span>
          <span className="wns-notch-clock">Tue 9:41</span>
        </div>
        <div className="wns-notch-window" aria-hidden>
          <span className="wns-notch-window-bar"><i /><i /><i /></span>
          <span className="wns-notch-window-code">
            {CODE_LINES.map(([indent, width, tone], index) => (
              <i key={index} data-tone={tone} style={{ marginLeft: `${indent * 6}%`, width: `${width}%` }} />
            ))}
          </span>
        </div>
        <div className="wns-notch-island">
          <span className="wns-notch-cam" aria-hidden />
          <Peek
            logo={<ProviderLogo family="anthropic" size={18} />}
            title="Fix checkout and write tests"
            detail="Needs you · checkout-fix · Studio Mac"
          />
        </div>
        <div className="wns-notch-away">
          <span className="wns-notch-away-logos" aria-hidden>
            <ProviderLogo family="openai" size={14} />
            <ProviderLogo family="cursor" size={14} />
          </span>
          While you were away: 2 need you
        </div>
      </div>
    </div>
  );
}

/** One computer in an update rollout: the one that goes first, or one waiting on it. */
type RolloutMachine = { name: string; icon: ReactNode; status: string; first?: true };

/**
 * "Update all", caught mid-way: the first computer is checking its health
 * while the rest wait on it. The statuses are the app's own words
 * (`canaryFleetUpdate.ts`); `notes` sit under the panel as small facts.
 */
export function RolloutScene({
  title,
  count,
  machines,
  notes,
}: {
  title: string;
  count: string;
  machines: readonly RolloutMachine[];
  notes: readonly { icon: ReactNode; text: string }[];
}) {
  return (
    <div className="wns-rollout">
      <div className="wns-rollout-panel">
        <p className="wns-rollout-head">
          <b>{title}</b>
          <span>{count}</span>
        </p>
        <ol className="wns-rollout-rows">
          {machines.map((machine, index) => (
            <li
              key={machine.name}
              className="wns-rollout-row"
              data-first={machine.first ? "true" : undefined}
              style={{ "--wns-order": index } as CSSProperties}
            >
              <span className="wns-rollout-icon" aria-hidden>{machine.icon}</span>
              <span className="wns-rollout-name">
                {machine.name}
                {machine.first ? <em>First</em> : null}
              </span>
              <span className="wns-rollout-status">
                <i aria-hidden />
                {machine.status}
              </span>
            </li>
          ))}
        </ol>
      </div>
      <ul className="wns-rollout-notes">
        {notes.map((note, index) => (
          <li key={note.text} style={{ "--wns-order": index } as CSSProperties}>
            <span aria-hidden>{note.icon}</span>
            {note.text}
          </li>
        ))}
      </ul>
    </div>
  );
}

/**
 * A handful of small features as a grid of tiles, each its icon, name and one
 * line. The words are the features' own (their DAEX Tips and the landing page).
 */
export function FeatureGridScene({ items }: { items: readonly { icon: ReactNode; title: string; detail: string; tint?: string }[] }) {
  return (
    <ul className="wns-grid">
      {items.map((item, index) => (
        <li key={item.title} className="wns-grid-tile" style={{ "--wns-order": index, "--wns-tint": item.tint } as CSSProperties}>
          <span className="wns-grid-icon" aria-hidden>{item.icon}</span>
          <span className="wns-grid-title">{item.title}</span>
          <span className="wns-grid-detail">{item.detail}</span>
        </li>
      ))}
    </ul>
  );
}
