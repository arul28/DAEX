import type { CSSProperties, ReactNode } from "react";
import { ProviderLogo } from "../../shared/ProviderLogos";
import "./whatsNewScenes.css";

/**
 * Drawn scenes for "What's new" pages whose feature is a number or lives
 * outside the window (the MacBook's notch). Each one is built from the real
 * measurements or the real copy, never a mock-up of the app.
 */

/** One measured thing, before and after: `after` is drawn against `before`. */
export type Measure = {
  label: string;
  before: number;
  after: number;
  /** How the numbers read ("ms", "s", "%", " MB"). */
  unit: string;
  /** Lower is better (time, CPU, memory). Every measure here is. */
};

function formatValue(value: number, unit: string): string {
  const digits = value >= 100 || Number.isInteger(value) ? 0 : value >= 10 ? 1 : 2;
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
      <p className="wns-measure-foot">{footnote}</p>
    </div>
  );
}

/** One number for the stat row: the value, what it measures, and its rank. */
export type Stat = { value: string; unit: string; label: string; rank: string };
/** One app on a leaderboard; `you` is DAEX's own row. */
export type Entry = { name: string; value: number; tag?: string; you?: true };

/**
 * A benchmark result, set like a poster: three numbers across the top, then
 * one leaderboard with DAEX's row lit and every other app a ghost bar to scale.
 */
export function LeaderboardScene({
  stats,
  board,
  footnote,
}: {
  stats: readonly Stat[];
  board: { title: string; unit: string; note: string; entries: readonly Entry[] };
  footnote: string;
}) {
  const most = Math.max(...board.entries.map((entry) => entry.value));
  return (
    <div className="wns-board">
      <div className="wns-board-stats">
        {stats.map((stat, index) => (
          <div key={stat.label} className="wns-board-stat" style={{ "--wns-order": index } as CSSProperties}>
            <span className="wns-board-stat-value">
              {stat.value}
              <small>{stat.unit}</small>
            </span>
            <span className="wns-board-stat-label">{stat.label}</span>
            <span className="wns-board-stat-rank">{stat.rank}</span>
          </div>
        ))}
      </div>
      <div className="wns-board-panel">
        <p className="wns-board-head">
          <b>{board.title}</b>
          <span>{board.note}</span>
        </p>
        <ol className="wns-board-rows">
          {board.entries.map((entry, index) => (
            <li
              key={entry.name}
              className="wns-board-row"
              data-you={entry.you ? "true" : undefined}
              style={{ "--wns-order": index, "--wns-share": entry.value / most } as CSSProperties}
            >
              <span className="wns-board-name">
                {entry.name}
                {entry.tag ? <em>{entry.tag}</em> : null}
              </span>
              <span className="wns-board-bar" aria-hidden><i /></span>
              <span className="wns-board-value">{formatValue(entry.value, board.unit)}</span>
            </li>
          ))}
        </ol>
      </div>
      <p className="wns-measure-foot">{footnote}</p>
    </div>
  );
}

/** A peek dropping out of the notch: who, what, and where. */
function Peek({ logo, title, detail, tone, order }: { logo: ReactNode; title: string; detail: string; tone: "needs" | "done"; order: number }) {
  return (
    <div className="wns-peek" data-tone={tone} style={{ "--wns-order": order } as CSSProperties}>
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
          <div className="wns-notch-peeks">
            <Peek
              order={0}
              tone="needs"
              logo={<ProviderLogo family="anthropic" size={18} />}
              title="Fix checkout and write tests"
              detail="Needs you · checkout-fix · Studio Mac"
            />
          </div>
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
