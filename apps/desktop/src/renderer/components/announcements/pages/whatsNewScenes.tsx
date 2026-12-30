import type { CSSProperties, ReactNode } from "react";
import { ProviderLogo } from "../../shared/ProviderLogos";
import { BubbleTail } from "../../bots/textingScene";
import "./whatsNewScenes.css";

/**
 * Drawn scenes for "What's new" pages whose feature is a number, a handful
 * of small things, or lives outside the window (the MacBook's notch). Each
 * one is built from real measurements or the real copy, never a mock-up of
 * the app.
 */

/** Whole numbers and anything from 100 up: no decimals; from 10, one; below, two. */
function fractionDigits(value: number): number {
  if (value >= 100 || Number.isInteger(value)) return 0;
  return value >= 10 ? 1 : 2;
}

function formatValue(value: number, unit: string): string {
  const digits = fractionDigits(value);
  return `${value.toLocaleString("en-US", { maximumFractionDigits: digits, minimumFractionDigits: 0 })}${unit}`;
}

/** An app in a comparison: its name and its maker's own mark. */
type ComparedApp = { name: string; logo: ReactNode };

/** One benchmark measure (lower is better): DAEX first, then the apps it is set against. */
type Comparison = {
  label: string;
  /** Where DAEX stands ("#1 of 14 apps"), or how far ahead. */
  standing: string;
  /** Appended to each number as written (" ms", " MB"). */
  unit: string;
  ours: number;
  others: readonly (ComparedApp & { value: number })[];
};

/**
 * DAEX against other apps on the same benchmark: one glass panel per measure,
 * a bar per app drawn to scale against the slowest, DAEX's lit and first.
 * Only published numbers, with where they come from in the footnote.
 */
export function CompareScene({
  ours,
  comparisons,
  footnote,
}: {
  ours: ComparedApp;
  comparisons: readonly Comparison[];
  footnote: string;
}) {
  return (
    <div className="wns-compare">
      {comparisons.map((comparison, panel) => {
        const rows = [{ ...ours, value: comparison.ours, ours: true }, ...comparison.others.map((other) => ({ ...other, ours: false }))];
        const most = Math.max(...rows.map((row) => row.value));
        return (
          <section key={comparison.label} className="wns-compare-panel">
            <p className="wns-compare-head">
              <b>{comparison.label}</b>
              <em>{comparison.standing}</em>
            </p>
            <ol className="wns-compare-rows">
              {rows.map((row, index) => (
                <li
                  key={row.name}
                  className="wns-compare-row"
                  data-ours={row.ours ? "true" : undefined}
                  style={{ "--wns-order": panel * 4 + index } as CSSProperties}
                >
                  <span className="wns-compare-name">
                    <span className="wns-compare-logo" aria-hidden>{row.logo}</span>
                    {row.name}
                  </span>
                  <span className="wns-compare-track" aria-hidden>
                    <span className="wns-compare-bar" style={{ "--wns-share": Math.max(0.03, row.value / most) } as CSSProperties} />
                  </span>
                  <span className="wns-compare-value">{formatValue(row.value, comparison.unit)}</span>
                </li>
              ))}
            </ol>
          </section>
        );
      })}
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

/**
 * A thread with a scout in the phone's Messages app: who it is, then the texts
 * arriving one after another, in the bubbles of the scout's own setup card.
 */
export function TextsScene({ face, name, texts }: { face: string; name: string; texts: readonly { from: "me" | "scout"; words: string }[] }) {
  return (
    <div className="wns-texts">
      <p className="wns-texts-who">
        <img src={face} alt="" draggable={false} />
        <b>{name}</b>
      </p>
      <ol className="wns-texts-thread">
        {texts.map((text, index) => (
          <li key={index} data-from={text.from} data-follows={texts[index - 1]?.from === text.from ? "" : undefined}>
            <span className="ade-txt-bubble" data-from={text.from} style={{ "--wns-order": index } as CSSProperties}>
              {text.words}
              {texts[index + 1]?.from === text.from ? null : <BubbleTail />}
            </span>
          </li>
        ))}
      </ol>
    </div>
  );
}

/** A computer, a destination or an app: its mark, its name and one line. */
type SceneItem = { icon: ReactNode; name: string; detail: string; tint?: string };

/**
 * Building an iPhone app from any computer: the computers it can start on,
 * the app running on an iPhone in the middle, and the ways onto a real phone,
 * each with its time from the plan card (`daex apple plan`).
 */
export function ShipScene({ from, to, phoneLabel }: { from: readonly SceneItem[]; to: readonly SceneItem[]; phoneLabel: string }) {
  return (
    <div className="wns-ship">
      <ul className="wns-ship-col" aria-label="Build from">
        {from.map((item, index) => (
          <SceneRow key={item.name} item={item} order={index} />
        ))}
      </ul>
      <span className="wns-ship-arrow" aria-hidden />
      <figure className="wns-ship-phone">
        <div className="wns-ship-screen" aria-hidden>
          <span className="wns-ship-island" />
          <span className="wns-ship-status">9:41</span>
          <span className="wns-ship-title">Acme Shop</span>
          <span className="wns-ship-item"><i data-tone="a" /><b>Trail shoes</b><em>$89</em></span>
          <span className="wns-ship-item"><i data-tone="b" /><b>Wool socks</b><em>$14</em></span>
          <span className="wns-ship-item" data-extra><i data-tone="c" /><b>Water bottle</b><em>$22</em></span>
          <span className="wns-ship-total"><b>Total</b><em>$125</em></span>
          <span className="wns-ship-pay">Pay</span>
        </div>
        <figcaption className="wns-ship-label">{phoneLabel}</figcaption>
      </figure>
      <span className="wns-ship-arrow" aria-hidden />
      <ul className="wns-ship-col" aria-label="Put it on">
        {to.map((item, index) => (
          <SceneRow key={item.name} item={item} order={index + 3} />
        ))}
      </ul>
    </div>
  );
}

function SceneRow({ item, order }: { item: SceneItem; order: number }) {
  return (
    <li className="wns-row" style={{ "--wns-order": order, "--wns-tint": item.tint } as CSSProperties}>
      <span className="wns-row-icon" aria-hidden>{item.icon}</span>
      <span className="wns-row-name">{item.name}</span>
      <span className="wns-row-detail">{item.detail}</span>
    </li>
  );
}

/** One computer in a chat's run: where it is, what ran there, and how it went. */
type MachineRun = SceneItem & { ran: string; passed: number; total: number };

/**
 * One chat's work across the person's computers, as a chart: a row per
 * computer with what ran there and its result, and a file on its way between
 * two of them.
 */
export function MachinesScene({
  ask,
  machines,
  copy,
}: {
  ask: string;
  machines: readonly MachineRun[];
  copy: { icon: ReactNode; name: string; route: string; size: string; share: number };
}) {
  return (
    <div className="wns-machines">
      <p className="wns-machines-ask">{ask}</p>
      <ol className="wns-machines-list">
        {machines.map((machine, index) => (
          <li key={machine.name} className="wns-machine" style={{ "--wns-order": index, "--wns-tint": machine.tint } as CSSProperties}>
            <span className="wns-row-icon" aria-hidden>{machine.icon}</span>
            <span className="wns-who">
              <b>{machine.name}</b>
              <span>{machine.detail}</span>
            </span>
            <span className="wns-machine-ran">{machine.ran}</span>
            <span className="wns-machine-result">
              <span className="wns-machine-track" aria-hidden>
                <span className="wns-machine-bar" style={{ "--wns-share": machine.passed / machine.total } as CSSProperties} />
              </span>
              <b>{machine.passed} passed</b>
            </span>
          </li>
        ))}
      </ol>
      <div className="wns-machines-copy" style={{ "--wns-order": machines.length } as CSSProperties}>
        <span className="wns-row-icon" aria-hidden>{copy.icon}</span>
        <span className="wns-who">
          <b>{copy.name}</b>
          <span>{copy.route}</span>
        </span>
        <span className="wns-machines-copy-track" aria-hidden>
          <span className="wns-machines-copy-bar" style={{ "--wns-share": copy.share } as CSSProperties} />
        </span>
        <span className="wns-machines-copy-size">{copy.size}</span>
      </div>
    </div>
  );
}

/**
 * The AI apps that can use DAEX, with their makers' own marks, under the one
 * address they all sign in to.
 */
export function AppsScene({ hub, apps }: { hub: SceneItem & { chip: string }; apps: readonly SceneItem[] }) {
  return (
    <div className="wns-apps">
      <div className="wns-apps-hub">
        <span className="wns-row-icon" aria-hidden>{hub.icon}</span>
        <span className="wns-who">
          <b>{hub.name}</b>
          <span>{hub.detail}</span>
        </span>
        <em>{hub.chip}</em>
      </div>
      <ul className="wns-apps-grid">
        {apps.map((app, index) => (
          <li key={app.name} className="wns-app" style={{ "--wns-order": index } as CSSProperties}>
            <span className="wns-app-logo" aria-hidden>{app.icon}</span>
            <span className="wns-app-name">{app.name}</span>
            <span className="wns-app-detail">{app.detail}</span>
          </li>
        ))}
      </ul>
    </div>
  );
}
