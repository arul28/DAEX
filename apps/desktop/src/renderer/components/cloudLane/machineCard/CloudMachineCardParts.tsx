import { createContext, useContext, useEffect, useRef, useState, type ButtonHTMLAttributes, type MutableRefObject, type ReactNode, type Ref } from "react";
import { ArrowClockwise, CaretRight, Check, Copy, X } from "@phosphor-icons/react";
import { copyTextToClipboard } from "../../../lib/launchPromptClipboard";
import { Banner, type NoticeAction } from "../../ui/notice";
import type { NoticeTone } from "../../ui/notice/noticeTones";
import type { CloudLanePower } from "../cloudLaneStatus";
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

type DuskVariant = "linux" | "mac" | "iphone";

/**
 * The card's header, two lines beside the OS mark: what it is and its state,
 * then its shape and lane on the left and the run on the right. An
 * OS-specific Dusk band (twilight violet for Linux, titanium with a
 * rose-violet rim for a Mac, midnight glass for the iPhone); `resting`
 * turns it to moonlight.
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
  /** The dot's colour: the machine's power, or `warn` (an iPhone stopping soon). */
  stateTone: CloudLanePower | "warn";
  onRefresh?: () => void;
  refreshing?: boolean;
  /** A sheet's own close (an anchored menu closes on Escape and outside clicks). */
  onClose?: () => void;
}) {
  const lamps = Math.max(0, Math.min(4, runLamps ?? 0));
  return (
    <div className="adecm-head" data-variant={variant} data-resting={resting || undefined} role="presentation">
      <span className="adecm-badge" aria-hidden="true">{badge}</span>
      <div className="adecm-head-main">
        <div className="adecm-head-line">
          <b className="adecm-head-title" title={title}>{title}</b>
          <span className="adecm-state" data-power={stateTone}>
            <i aria-hidden="true" />
            {stateWord}
          </span>
          {onRefresh ? (
            // Never disabled while it reads: a disabled button drops the keyboard focus out of the popover.
            <CardButton variant="quiet" className="adecm-refresh" aria-label="Read its status again" title="Read its status again" aria-busy={refreshing || undefined} onClick={refreshing ? undefined : onRefresh}>
              <ArrowClockwise size={11} weight="bold" aria-hidden="true" data-busy={refreshing || undefined} />
            </CardButton>
          ) : null}
          {onClose ? (
            <CardButton variant="quiet" className="adecm-refresh" aria-label="Close" title="Close" onClick={onClose}>
              <X size={11} weight="bold" aria-hidden="true" />
            </CardButton>
          ) : null}
        </div>
        {specs || lane || run || lamps ? (
          <div className="adecm-head-line adecm-head-sub">
            <span className="adecm-head-meta" title={[typeof specs === "string" ? specs : null, lane].filter(Boolean).join(" · ") || undefined}>
              {specs}
              {specs && lane ? <span className="adecm-head-sep" aria-hidden="true">·</span> : null}
              {lane ? <span className="adecm-head-lane">{lane}</span> : null}
            </span>
            {run || lamps ? (
              <span className="adecm-head-run" title={run ?? undefined}>
                {lamps ? (
                  <span className="adecm-lamps" aria-hidden="true">
                    {Array.from({ length: lamps }, (_, index) => <i key={index} />)}
                  </span>
                ) : null}
                {run ? <span className="adecm-head-run-text">{run}</span> : null}
              </span>
            ) : null}
          </div>
        ) : null}
      </div>
    </div>
  );
}

/** A static sparkline of the last hour (0..max), drawn once per read. */
function Sparkline({ values, max = 100, tone }: { values: readonly number[]; max?: number; tone: CardTone }) {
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
function DiskBar({ segments, tone }: { segments: readonly DiskSegment[]; tone: CardTone }) {
  return (
    <span className="adecm-meter adecm-disk" data-tone={tone ?? undefined} role="img" aria-label={segments.map((part) => `${part.label} ${gbNumber(part.gb)} GB`).join(", ")}>
      {segments.map((part, index) => (
        <span key={`${part.kind}:${index}`} data-kind={part.kind} style={{ width: `${Math.max(1.5, part.share * 100)}%` }} title={`${part.label}: ${gbNumber(part.gb)} GB${part.clearable ? " · safe to clear" : ""}`} />
      ))}
    </span>
  );
}

/** One figure tile: the same tile as the live strip's, for any surface's facts (the iPhone's session, idle stop, time left). */
export type StatTile = {
  key: string;
  label: string;
  value: ReactNode;
  /** 0..1 for its bar; null draws the empty track, so tiles in a row keep one height. */
  ratio: number | null;
  sub?: ReactNode;
  tone?: CardTone;
  /** The lower (ad) price applies: the value wears the lamp's color. */
  lamp?: boolean;
  title?: string;
};

/** Figure tiles in one even grid: two columns for two or four, else one row. */
export function StatGrid({ tiles, label }: { tiles: readonly StatTile[]; label: string }) {
  if (!tiles.length) return null;
  return (
    <div className="adecm-strip" data-cols={tiles.length % 2 === 0 ? 2 : Math.min(3, tiles.length)} role="group" aria-label={label}>
      {tiles.map((tile) => (
        <div key={tile.key} className="adecm-tile" data-stat="" data-tone={tile.tone ?? undefined} data-lamp={tile.lamp || undefined} title={tile.title}>
          <span className="adecm-tile-label">{tile.label}</span>
          <b className="adecm-tile-value kit-num" data-face="ui">{tile.value}</b>
          {tile.ratio != null ? <Meter ratio={tile.ratio} tone={tile.tone ?? null} /> : <span className="adecm-meter" data-blank="" aria-hidden="true" />}
          <small className="adecm-tile-sub">{tile.sub ?? "\u00a0"}</small>
        </div>
      ))}
    </div>
  );
}

/** What uses the disk, one even column per part, colored as in the disk bar. The clearable part offers Clear. */
export function DiskLegend({ parts, nameOf, onClear, clearTitle }: {
  parts: readonly DiskSegment[];
  nameOf: (part: DiskSegment) => string;
  onClear?: (() => void) | null;
  clearTitle?: string;
}) {
  if (!parts.length) return null;
  const clearAt = onClear ? parts.findIndex((part) => part.clearable) : -1;
  return (
    <ul className="adecm-legend" style={{ gridTemplateColumns: `repeat(${parts.length}, minmax(0, 1fr))` }} aria-label="What uses the disk">
      {parts.map((part, index) => (
        <li key={`${part.kind}:${index}`} title={`${part.label}: ${gbNumber(part.gb)} GB${part.clearable ? " (safe to clear)" : ""}`}>
          <span className="adecm-legend-name"><i data-kind={part.kind} aria-hidden="true" />{nameOf(part)}</span>
          <span className="adecm-legend-value">
            <b className="kit-num" data-face="ui">{gbNumber(part.gb)} GB</b>
            {index === clearAt ? (
              <button type="button" className="adecm-legend-clear" onClick={onClear ?? undefined} title={clearTitle}>Clear</button>
            ) : null}
          </span>
        </li>
      ))}
    </ul>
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

/** One hairline line of facts, never pills ("Sleeps soon after work ends"), with an optional aside at its end. */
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

/** Card tone → the shared notice tone. `crit` is a state to fix, never a failure to report. */
const ALERT_TONE: Record<"warn" | "crit" | "info" | "ok", NoticeTone> = { warn: "warning", crit: "error", info: "info", ok: "success" };

/**
 * A promoted alert right under the header: what needs action, with its actions
 * inline. Rendered through the shared inline `Banner` (docs/design/notices.md).
 */
export function AlertBanner({ id, tone, icon, title, detail, actions }: { id: string; tone: "warn" | "crit" | "info" | "ok"; icon: ReactNode; title: string; detail?: string | null; actions?: NoticeAction[] }) {
  // Inside the header's menu the banner's buttons are menu items too, so the menu's keys reach Keep and Delete anyway.
  const role = useContext(CardItemRole);
  const shown = actions?.length ? (role ? actions.map((action) => ({ ...action, role })) : actions) : undefined;
  return (
    <Banner
      layout="inline"
      announce={tone === "crit"}
      model={{ id, tone: ALERT_TONE[tone], icon, title, detail: detail ?? undefined, actions: shown, report: false }}
    />
  );
}

/** The power-user drawer: closed by default, one toggle. `onToggle`: the card grew or shrank (an anchored menu places itself again). */
export function Inspector({ label, children, onToggle }: { label: string; children: ReactNode; onToggle?: (open: boolean) => void }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="adecm-inspector" data-open={open || undefined}>
      <CardButton
        variant="quiet"
        className="adecm-inspector-toggle"
        aria-expanded={open}
        onClick={() => {
          setOpen(!open);
          onToggle?.(!open);
        }}
      >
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

/** Below this width the pane's header shows a single pill as its OS mark and dot. */
const PILL_COMPACT_BELOW_PX = 560;
/** Below this width a multi-pill cluster (lane + borrowed computer) collapses so it never pushes other header buttons out. */
const PILL_MULTI_COMPACT_BELOW_PX = 760;

/**
 * Compact while the pane around the pill is narrow (a chat pane in a split,
 * not only a narrow window): one resize observer on the header that marks
 * itself `data-pill-pane`, else on the nearest wide ancestor. Never on the
 * header's own button cluster: that is as wide as the pills it would shrink.
 * No timer, no read: it fires only when that pane resizes.
 */
function useCompactPill(multi: boolean) {
  const ref = useRef<HTMLButtonElement | null>(null);
  const [compact, setCompact] = useState(false);
  const threshold = multi ? PILL_MULTI_COMPACT_BELOW_PX : PILL_COMPACT_BELOW_PX;
  useEffect(() => {
    const pill = ref.current;
    if (!pill || typeof ResizeObserver === "undefined") return undefined;
    let pane = pill.closest<HTMLElement>("[data-pill-pane]");
    if (!pane) {
      const minPaneWidth = (pill.closest<HTMLElement>(".adecm-pill-group") ?? pill).offsetWidth * 4;
      pane = pill.parentElement;
      for (let depth = 0; pane && pane !== document.body && depth < 8 && pane.offsetWidth < minPaneWidth; depth += 1) {
        pane = pane.parentElement;
      }
    }
    if (!pane) return undefined;
    const observer = new ResizeObserver(([entry]) => setCompact((entry?.contentRect.width ?? Infinity) < threshold));
    observer.observe(pane);
    return () => observer.disconnect();
  }, [threshold]);
  return { ref, compact };
}

/**
 * The Dusk status pill: "Linux · Awake", "Mac · On", "Mac · borrowed · On",
 * "iPhone · On" with the OS mark and a state dot (amber or red while something
 * needs a look), only the mark and the dot in a narrow pane. `buttonProps`:
 * the trigger's own (an anchored menu's or a sheet's).
 */
export function DuskPill({
  glyph,
  os,
  borrowed = false,
  multi = false,
  pulseWhenWaking,
  stateWord,
  power,
  alert,
  size,
  buttonProps,
  label,
  title,
}: {
  glyph: ReactNode;
  os: string;
  /** Subtle visual distinction and "borrowed" label for a borrowed computer pill when shown beside another pill. */
  borrowed?: boolean;
  /** True when two or more cloud pills sit side by side in the header. */
  multi?: boolean;
  pulseWhenWaking?: boolean;
  stateWord: string;
  power: CloudLanePower | "warn";
  alert?: "warn" | "crit";
  size?: "bar";
  buttonProps: ButtonHTMLAttributes<HTMLButtonElement> & { ref?: Ref<HTMLButtonElement> };
  label: string;
  title: string;
}) {
  const { ref: compactRef, compact } = useCompactPill(multi);
  const { ref: triggerRef, ...rest } = buttonProps;
  return (
    <button
      {...rest}
      ref={(node) => {
        compactRef.current = node;
        if (typeof triggerRef === "function") triggerRef(node);
        else if (triggerRef && typeof triggerRef === "object") (triggerRef as MutableRefObject<HTMLButtonElement | null>).current = node;
      }}
      type="button"
      className="adecm-pill"
      data-wake-pulse={(pulseWhenWaking && power === "waking") || undefined}
      data-power={power}
      data-alert={alert}
      data-size={size}
      data-borrowed={borrowed || undefined}
      data-compact={compact || undefined}
      aria-label={label}
      title={title}
    >
      <span className="adecm-pill-os" aria-hidden="true">{glyph}</span>
      <span className="adecm-pill-label">
        {os}
        {borrowed ? (
          <>
            <span aria-hidden="true">·</span>
            <em className="adecm-pill-tag">borrowed</em>
          </>
        ) : null}
        <span aria-hidden="true">·</span>
        {stateWord}
      </span>
      <i className="adecm-pill-dot" aria-hidden="true" />
    </button>
  );
}
