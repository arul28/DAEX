import { useEffect, useId, useState, type CSSProperties, type ReactNode } from "react";
import { CaretDown } from "@phosphor-icons/react";
import { useLocation } from "react-router-dom";
import { decodeSettingsHash } from "../settingsHash";
import { resolveSettingsHash } from "../settingsManifest";
import { SETTINGS_TONES, type SettingsTone } from "./SettingsRows";
import "./settingsLead.css";

/**
 * The shape of a settings page (docs/features/onboarding-and-settings/settings-map.md):
 *
 * 1. `SettingsLead`: one fact, one main button, and a picture only when the
 *    picture does a job (you click it, drag it, or it previews a choice).
 * 2. The few settings people come for, as `ModernRows`.
 * 3. `SettingsMore`: everything else, closed, each line with its value.
 */
export function SettingsLead({
  art,
  beside = false,
  window: scene,
  fact,
  sub,
  action,
  tone = "accent",
  children,
}: {
  /** The working picture. Leave it out rather than draw one that only decorates. */
  art?: ReactNode;
  /** The picture on the left of the fact, for one that is about as tall as wide. */
  beside?: boolean;
  /**
   * Makes the lead one card with this in a window onto the DAEX sky, as the
   * chat's cards have (`SkyWindow` with one thing in it). The thing shows the
   * page's own state: the computer that is well or not, where links open.
   */
  window?: ReactNode;
  fact?: ReactNode;
  sub?: ReactNode;
  action?: ReactNode;
  tone?: SettingsTone;
  /** Extra lines under the fact. */
  children?: ReactNode;
}) {
  return (
    <section className="ade-lead" data-beside={beside ? "true" : undefined} data-window={scene ? "true" : undefined} style={{ "--lead": SETTINGS_TONES[tone] } as CSSProperties}>
      {scene}
      {art ? <div className="ade-lead-art">{art}</div> : null}
      {fact || sub || action || children ? (
        <div className="ade-lead-text">
          <div className="ade-lead-words">
            {fact ? <div className="ade-lead-fact">{fact}</div> : null}
            {sub ? <div className="ade-lead-sub">{sub}</div> : null}
            {children}
          </div>
          {action ? <div className="ade-lead-action">{action}</div> : null}
        </div>
      ) : null}
    </section>
  );
}

/** The last part of a page: settings few people open. Each line shows its value while closed. */
export function SettingsMore({ title = "More", aside, children }: { title?: string; /** Opposite the heading: a small button. */ aside?: ReactNode; children: ReactNode }) {
  return (
    <section className="ade-more" aria-label={title}>
      {aside ? (
        <div className="ade-more-top"><h2 className="ade-more-title">{title}</h2><span className="ade-more-aside">{aside}</span></div>
      ) : <h2 className="ade-more-title">{title}</h2>}
      <div className="ade-modern-rows">{children}</div>
    </section>
  );
}

/**
 * One closed line of `SettingsMore`. A search result or link to any of
 * `entryIds` opens it, so a setting in here is found like any other: the page
 * then scrolls to the exact card.
 */
export function SettingsMoreRow({
  title,
  value,
  entryIds = [],
  anchor,
  startOpen = false,
  sections = false,
  children,
}: {
  title: string;
  /** What it is set to now, in a few words. */
  value?: ReactNode;
  /** The settings inside, by their id in `settingsManifest.ts`. */
  entryIds?: readonly string[];
  /** Only when the line itself is the card a link points at. */
  anchor?: string;
  /** Open on arrival, for a link that fills something in here. */
  startOpen?: boolean;
  /** It holds several sections, so each keeps its heading. One section repeats the line's own title. */
  sections?: boolean;
  children: ReactNode;
}) {
  const { hash, key } = useLocation();
  const linked = hash ? resolveSettingsHash(decodeSettingsHash(hash))?.id ?? null : null;
  const holdsLinked = linked != null && entryIds.includes(linked);
  const [open, setOpen] = useState(holdsLinked || startOpen);
  const panelId = useId();
  // `key`: the same link again opens a line the person closed.
  useEffect(() => {
    if (holdsLinked) setOpen(true);
  }, [holdsLinked, key]);
  useEffect(() => {
    if (startOpen) setOpen(true);
  }, [startOpen]);
  return (
    <div className="ade-more-row" data-open={open ? "true" : undefined} id={anchor} data-settings-anchor={anchor}>
      <button type="button" className="ade-more-head" aria-expanded={open} aria-controls={open ? panelId : undefined} onClick={() => setOpen((now) => !now)}>
        <span className="ade-more-name">{title}</span>
        {value != null && value !== "" ? <span className="ade-more-value">{value}</span> : null}
        <CaretDown size={12} weight="bold" className="ade-more-caret" aria-hidden />
      </button>
      {open ? <div id={panelId} className="ade-more-body" data-sections={sections ? "true" : undefined}>{children}</div> : null}
    </div>
  );
}
