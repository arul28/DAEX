import { createContext, useContext, useState, type ButtonHTMLAttributes, type ReactNode } from "react";
import { ArrowClockwise, ArrowSquareOut, CaretRight, Check, Copy, X } from "@phosphor-icons/react";
import { copyTextToClipboard } from "../../../lib/launchPromptClipboard";
import { Banner, type NoticeAction } from "../../ui/notice";
import type { NoticeTone } from "../../ui/notice/noticeTones";
import type { CardTone, DiskSegment, TelemetryGauge } from "./cloudMachineCardModel";
import { gbNumber } from "./cloudMachineCardModel";
import "./cloudMachineCard.css";

/**
 * The Dusk machine card's parts, shared by the Linux / Mac card, the Cloud
 * iPhone card, Manage lane's Computer tab and Settings › DAEX Cloud. All
 * static: CSS gradients, SVG sparklines, segmented CSS bars, no continuous
 * animation. Inside an anchored menu every button is a `menuitem`
 * (`CardItemRole`) so the menu's keys reach it.
 */

/** "menuitem" inside an anchored menu (keyboard reach), nothing elsewhere. */
export const CardItemRole = createContext<"menuitem" | undefined>(undefined);

export function CardButton({ tone, variant = "plain", className, ...props }: ButtonHTMLAttributes<HTMLButtonElement> & { tone?: "danger" | "lamp"; variant?: "plain" | "primary" | "quiet" | "link" }) {
  const role = useContext(CardItemRole);
  return (
    <button
      type="button"
      role={role}
      {...props}
      className={["adecm-btn", className].filter(Boolean).join(" ")}
      data-variant={variant}
      data-tone={tone}
    />
  );
}

export type DuskVariant = "linux" | "mac" | "iphone";

/**
 * The card's header: an OS-specific Dusk backdrop (twilight violet for
 * Linux, anodized titanium with a rose-violet rim for a Mac, midnight glass
 * for the iPhone), the badge, what it is, the lane, the run line, its state,
 * and a quiet ↻. `resting` turns it to moonlight.
 */
export function DuskHeader({
  variant,
  resting,
  badge,
  title,
  specs,
  lane,
  run,
  runLamps,
  stateWord,
  stateTone,
  onRefresh,
  refreshing,
  extra,
  onClose,
}: {
  variant: DuskVariant;
  resting: boolean;
  badge: ReactNode;
  title: string;
  specs: ReactNode;
  lane: string | null;
  run: string | null;
  /** Lit windows: one per agent at work (at most 4 drawn). */
  runLamps?: number;
  stateWord: string;
  /** awake | asleep | waking | stopping | trouble. */
  stateTone: string;
  onRefresh?: () => void;
  refreshing?: boolean;
  extra?: ReactNode;
  /** A sheet's own close (an anchored menu closes on Escape and outside clicks). */
  onClose?: () => void;
}) {
  const lamps = Math.max(0, Math.min(4, runLamps ?? 0));
  return (
    <div className="adecm-head" data-variant={variant} data-resting={resting || undefined} role="presentation">
      <div className="adecm-head-row">
        <span className="adecm-badge" aria-hidden="true">{badge}</span>
        <span className="adecm-head-who">
          <b title={title}>{title}</b>
          {specs ? <span className="adecm-head-specs" title={typeof specs === "string" ? specs : undefined}>{specs}</span> : null}
          {lane ? <small title={lane}>{lane}</small> : null}
        </span>
        <span className="adecm-head-side">
          <span className="adecm-state" data-power={stateTone}>
            <i aria-hidden="true" />
            {stateWord}
          </span>
          {onRefresh ? (
            <CardButton variant="quiet" className="adecm-refresh" aria-label="Read its status again" title="Read its status again" onClick={onRefresh} disabled={refreshing}>
              <ArrowClockwise size={11} weight="bold" aria-hidden="true" data-busy={refreshing || undefined} />
            </CardButton>
          ) : null}
          {onClose ? (
            <CardButton variant="quiet" className="adecm-refresh" aria-label="Close" title="Close" onClick={onClose}>
              <X size={11} weight="bold" aria-hidden="true" />
            </CardButton>
          ) : null}
        </span>
      </div>
      {run || lamps ? (
        <div className="adecm-head-run">
          {lamps ? (
            <span className="adecm-lamps" aria-hidden="true">
              {Array.from({ length: lamps }, (_, index) => <i key={index} />)}
            </span>
          ) : null}
          {run ? <span>{run}</span> : null}
        </div>
      ) : null}
      {extra}
    </div>
  );
}

/** A static sparkline of the last hour (0..max), drawn once per read. */
export function Sparkline({ values, max = 100, tone }: { values: readonly number[]; max?: number; tone: CardTone }) {
  if (values.length < 2) return null;
  const w = 64;
  const h = 18;
  const step = w / (values.length - 1);
  const points = values.map((value, index) => `${(index * step).toFixed(1)},${(h - 1 - (Math.max(0, Math.min(max, value)) / max) * (h - 2)).toFixed(1)}`);
  return (
    <svg className="adecm-spark" data-tone={tone ?? undefined} viewBox={`0 0 ${w} ${h}`} width={w} height={h} preserveAspectRatio="none" aria-hidden="true" focusable="false">
      <polyline points={`0,${h} ${points.join(" ")} ${w},${h}`} className="adecm-spark-area" />
      <polyline points={points.join(" ")} className="adecm-spark-line" />
    </svg>
  );
}

/** A plain meter with an optional threshold tick. */
export function Meter({ ratio, tone, tick }: { ratio: number; tone: CardTone; tick?: { at: number; label: string } | null }) {
  return (
    <span className="adecm-meter" data-tone={tone ?? undefined}>
      <span style={{ width: `${Math.max(2, Math.min(100, ratio * 100))}%` }} />
      {tick ? <i className="adecm-meter-tick" style={{ left: `${Math.min(100, tick.at * 100)}%` }} title={tick.label} /> : null}
    </span>
  );
}

/** What uses the disk, as segments of one bar (the rest is free). Each part says its size on hover. */
export function DiskBar({ segments, tone }: { segments: readonly DiskSegment[]; tone: CardTone }) {
  return (
    <span className="adecm-meter adecm-disk" data-tone={tone ?? undefined} role="img" aria-label={segments.map((part) => `${part.label} ${gbNumber(part.gb)} GB`).join(", ")}>
      {segments.map((part, index) => (
        <span key={`${part.kind}:${index}`} data-kind={part.kind} style={{ width: `${Math.max(1.5, part.share * 100)}%` }} title={`${part.label}: ${gbNumber(part.gb)} GB${part.clearable ? " · safe to clear" : ""}`} />
      ))}
    </span>
  );
}

/** The 3-up live strip: CPU, memory, disk/drive. */
export function TelemetryStrip({ gauges }: { gauges: readonly TelemetryGauge[] }) {
  return (
    <div className="adecm-strip" role="group" aria-label="Live use">
      {gauges.map((gauge) => (
        <div key={gauge.key} className="adecm-tile" data-tone={gauge.tone ?? undefined} title={gauge.title}>
          <span className="adecm-tile-label">{gauge.label}</span>
          <b className="adecm-tile-value kit-num" data-face="ui">{gauge.value ?? "—"}</b>
          {gauge.history && gauge.history.length > 1 ? (
            <Sparkline values={gauge.history} tone={gauge.tone} />
          ) : gauge.segments?.length ? (
            <DiskBar segments={gauge.segments} tone={gauge.tone} />
          ) : gauge.ratio != null ? (
            <Meter ratio={gauge.ratio} tone={gauge.tone} tick={gauge.tick} />
          ) : (
            <span className="adecm-meter" data-empty="" />
          )}
          <small className="adecm-tile-sub">{gauge.sub}</small>
        </div>
      ))}
    </div>
  );
}

/** One hairline line of facts, never wrapping into pills: "Repository 2.1 · Dependencies 4.8 · Caches 2.5 GB". */
export function HairlineRow({ parts, aside, title }: { parts: readonly (string | null | undefined | false)[]; aside?: ReactNode; title?: string }) {
  const text = parts.filter(Boolean).join(" · ");
  if (!text && !aside) return null;
  return (
    <div className="adecm-hairline" title={title ?? text}>
      <span className="adecm-hairline-text">{text}</span>
      {aside}
    </div>
  );
}

/** The price now: the rate (lamp gold at the ad price), the other price struck, why, and "Manage ads ↗". */
export function RateStrip({
  rate,
  struck,
  note,
  reduced,
  onManageAds,
}: {
  rate: string;
  struck: string | null;
  note: string | null;
  reduced: boolean;
  onManageAds: (() => void) | null;
}) {
  return (
    <div className="adecm-rate" data-reduced={reduced || undefined}>
      <div className="adecm-rate-top">
        <b className="kit-num" data-face="ui">{rate}</b>
        {struck ? <s className="kit-num" data-face="ui" title="The other price">{struck}</s> : null}
        <span className="adecm-grow" />
        {onManageAds ? (
          <CardButton variant="link" onClick={onManageAds} aria-label="Manage ads in Settings, DAEX Cloud">
            Manage ads <ArrowSquareOut size={10} weight="bold" aria-hidden="true" />
          </CardButton>
        ) : null}
      </div>
      {note ? <p>{note}</p> : null}
    </div>
  );
}

/** A 2-up bento of labeled figures. */
export type BentoTile = { key: string; label: string; value: ReactNode; sub?: string | null; ratio?: number | null; tone?: CardTone; lamp?: boolean };
export function Bento({ tiles }: { tiles: readonly BentoTile[] }) {
  if (!tiles.length) return null;
  return (
    <div className="adecm-bento">
      {tiles.map((tile) => (
        <div key={tile.key} className="adecm-bento-tile" data-tone={tile.tone ?? undefined} data-lamp={tile.lamp || undefined}>
          <span className="adecm-tile-label">{tile.label}</span>
          <b className="kit-num" data-face="ui">{tile.value}</b>
          {tile.ratio != null ? <Meter ratio={tile.ratio} tone={tile.tone ?? null} /> : null}
          {tile.sub ? <small>{tile.sub}</small> : null}
        </div>
      ))}
    </div>
  );
}

/** Card tone → the shared notice tone. `crit` is a state to fix, never a failure to report. */
const ALERT_TONE: Record<"warn" | "crit" | "info" | "ok", NoticeTone> = { warn: "warning", crit: "error", info: "info", ok: "success" };

/**
 * A promoted alert right under the header: what needs action, with its actions
 * inline. Rendered through the shared inline `Banner` (docs/design/notices.md).
 */
export function AlertBanner({ id, tone, icon, title, detail, actions }: { id: string; tone: "warn" | "crit" | "info" | "ok"; icon: ReactNode; title: string; detail?: string | null; actions?: NoticeAction[] }) {
  return (
    <Banner
      layout="inline"
      announce={tone === "crit"}
      model={{ id, tone: ALERT_TONE[tone], icon, title, detail: detail ?? undefined, actions: actions?.length ? actions : undefined, report: false }}
    />
  );
}

/** The power-user drawer: closed by default, one toggle. */
export function Inspector({ label, children }: { label: string; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="adecm-inspector" data-open={open || undefined}>
      <CardButton variant="quiet" className="adecm-inspector-toggle" aria-expanded={open} onClick={() => setOpen((value) => !value)}>
        <CaretRight size={10} weight="bold" aria-hidden="true" data-open={open || undefined} />
        {label}
      </CardButton>
      {open ? <div className="adecm-inspector-body">{children}</div> : null}
    </div>
  );
}

/** One group of the inspector: a small caps title and aligned label/value rows. */
export function InspectorGroup({ title, rows }: { title: string; rows: readonly ({ label: string; value: ReactNode; tone?: CardTone } | null | false)[] }) {
  const shown = rows.filter(Boolean) as { label: string; value: ReactNode; tone?: CardTone }[];
  if (!shown.length) return null;
  return (
    <section className="adecm-group" aria-label={title}>
      <h4>{title}</h4>
      <dl>
        {shown.map((row) => (
          <div key={row.label} data-tone={row.tone ?? undefined}>
            <dt>{row.label}</dt>
            <dd className="kit-num" data-face="ui">{row.value}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

/** A value with a one-click copy and a check for a moment after. */
export function CopyValue({ value, label }: { value: string; label: string }) {
  const [copied, setCopied] = useState(false);
  return (
    <span className="adecm-copy">
      <code title={value}>{value}</code>
      <CardButton
        variant="quiet"
        aria-label={copied ? `${label} copied` : `Copy ${label}`}
        title={copied ? "Copied" : `Copy ${label}`}
        onClick={() => {
          void copyTextToClipboard(value).then((ok) => {
            if (!ok) return;
            setCopied(true);
            window.setTimeout(() => setCopied(false), 1_400);
          });
        }}
      >
        {copied ? <Check size={11} weight="bold" aria-hidden="true" /> : <Copy size={11} aria-hidden="true" />}
      </CardButton>
    </span>
  );
}

/** The primary 2-button dock. */
export function ActionDock({ children }: { children: ReactNode }) {
  return <div className="adecm-dock">{children}</div>;
}

/** The footer: the DAEX Cloud page on the left, a quiet destructive action on the right. */
export function CardFooter({ left, right }: { left: ReactNode; right?: ReactNode }) {
  return (
    <div className="adecm-foot">
      {left}
      <span className="adecm-grow" />
      {right}
    </div>
  );
}
