/**
 * The frame of one integration page, shared by every integration: a header
 * (the maker's banner, then a solid bar with who this computer is signed in
 * as and the main actions), the page's own content, "Connection details"
 * folded away, and the destructive action set apart at the bottom.
 */
import React, { useId, useState, type ReactNode } from "react";
import { CaretRight, CircleNotch, LinkBreak } from "@phosphor-icons/react";
import { confirmDialog } from "../../ui/dialog";
import { captureError } from "../../../../shared/sentry/capture";
import { SolidLogo } from "../providers/ProviderHero";
import { SettingsToggle } from "../primitives";
import { SharedSettingsButton } from "../where/SharedSettingsButton";
import { integrationBrand, integrationThemeVars, type IntegrationHeroBrand, type IntegrationId } from "./integrationBrand";
import type { IntegrationCredentialStorage } from "../../../../shared/types/integrationCredentialStorage";
import "./integrationStyles";
import { BRAND } from "../../../../shared/brand";

/**
 * Colour carries status only: ok, needs attention, broken, nothing to say,
 * switched off, or not known yet.
 */
export type IntegrationTone = "ok" | "warn" | "crit" | "neutral" | "off" | "checking";

export type IntegrationFact = {
  label: string;
  value: ReactNode;
  /** Shown on hover, for a value that needs a word of explanation. */
  title?: string;
  tone?: "warn";
  mono?: boolean;
};

/** The "Saved" fact: whether this credential follows the person to their other machines. */
export function credentialStorageFact(storage: IntegrationCredentialStorage | null | undefined): IntegrationFact | null {
  if (!storage) return null;
  return storage.storage === "account"
    ? { label: "Saved", value: "All your machines", title: `Your ${BRAND.NAME} account carries this credential to your other machines for this project.` }
    : { label: "Saved", value: "This computer only", tone: "warn", title: storage.message?.trim() || "This credential stays on this computer." };
}

export function IntegrationPage({ id, children }: { id: IntegrationId; children: ReactNode }) {
  return (
    <div className="ade-pv-provider ade-ig-page" data-integration={id} style={integrationThemeVars(integrationBrand(id).accent)}>
      {children}
    </div>
  );
}

export type IntegrationAccount = {
  /** A picture or an initial. */
  avatar: ReactNode;
  /** Who or what this machine is signed in to. */
  title: ReactNode;
  /** One quiet line: how, or where. */
  detail?: ReactNode;
};

/**
 * The top of an integration page, in two layers.
 *
 * - The banner: the maker's colors and art, the logo standing on it, the
 *   name and the state. Decoration only: nothing to click lives on the art.
 * - The bar under it, on the page's own surface: who this computer is signed
 *   in as (or a note), the page's main actions, then the few facts worth a
 *   glance and the top-bar switch.
 *
 * GitHub, Linear and Jira pass their `id`. A page of DAEX's own passes its
 * `brand`, its own `art` and its own `panel` instead.
 */
export function IntegrationHero({
  anchor,
  status,
  account = null,
  accountNote,
  actions,
  facts,
  topBar,
  art,
  panel,
  className,
  group,
  footer,
  ...source
}: ({ id: IntegrationId; brand?: never } | { brand: IntegrationHeroBrand; id?: never }) & {
  /** The settings deeplink target, when the connection lives in the banner. */
  anchor?: string;
  status: { tone: IntegrationTone; label: string };
  /** Null while not connected: the bar then says so. */
  account?: IntegrationAccount | null;
  /** What the bar says with no account, when "not connected yet" would be wrong. */
  accountNote?: string;
  /** The page's main actions, at the right of the bar (Check again, Switch workspace). Never Disconnect: that goes in `IntegrationDangerZone`. */
  actions?: ReactNode;
  facts?: IntegrationFact[];
  /** The switch for this integration's button in DAEX's top bar. */
  topBar?: { label: string; checked: boolean; onChange: (next: boolean) => void; anchor?: string };
  /** Drawn behind the banner in place of the maker's banner picture. */
  art?: ReactNode;
  /** The bar's contents, in place of the account. */
  panel?: ReactNode;
  className?: string;
  /** The settings search group the banner belongs to. */
  group?: string;
  /** One line at the foot of the header: a state the page wants seen first. */
  footer?: ReactNode;
}) {
  const brand: IntegrationHeroBrand = source.brand ?? integrationBrand(source.id);
  const picture = source.id ? integrationBrand(source.id).art : null;
  const hasFacts = Boolean(facts?.length);
  const toggle = topBar ? (
    <div className="ade-ig-hero-toggle" id={topBar.anchor} data-settings-anchor={topBar.anchor}>
      <span>
        <b>Top bar</b>
        <small>{topBar.label}</small>
      </span>
      <SharedSettingsButton group="topbar" setting="Top bar buttons" />
      <SettingsToggle label={`Show ${topBar.label} in the top bar`} checked={topBar.checked} onChange={topBar.onChange} />
    </div>
  ) : null;
  const emptyNote = account ? null : accountNote ?? (status.tone === "checking" ? "Checking the connection…" : null);
  const accountBar = account || emptyNote || actions ? (
    <>
      {account ? (
        <div className="ade-ig-account">
          <span className="ade-ig-avatar" aria-hidden>{account.avatar}</span>
          <div className="ade-ig-account-id">
            <b>{account.title}</b>
            {account.detail ? <span>{account.detail}</span> : null}
          </div>
        </div>
      ) : emptyNote ? (
        <p className="ade-ig-hero-panel-empty">{emptyNote}</p>
      ) : <span />}
      {actions ? <div className="ade-ig-hero-panel-actions">{actions}</div> : null}
    </>
  ) : null;
  const barContent = panel ?? accountBar;
  return (
    <section
      className={className ? `ade-ig-hero ${className}` : "ade-ig-hero"}
      id={anchor}
      data-settings-anchor={anchor}
      data-settings-group={group}
    >
      <div className="ade-ig-hero-banner" data-light={brand.lightBanner ? "true" : undefined} style={brand.banner}>
        {art ?? (picture ? <img className="ade-ig-hero-art" src={picture} alt="" draggable={false} /> : null)}
        <div className="ade-ig-hero-shade" />
        <div className="ade-ig-hero-row">
          <SolidLogo spec={brand.logo} straight floor />
          <div className="ade-ig-hero-id">
            <h1 className="ade-ig-hero-name">{brand.label}</h1>
            <p className="ade-ig-hero-tagline">{brand.tagline}</p>
            <div className="ade-ig-hero-chips">
              <span className="ade-ig-chip" data-tone={status.tone} role="status">
                <i />
                {status.label}
              </span>
            </div>
          </div>
        </div>
      </div>
      {barContent != null ? <div className="ade-ig-hero-panel" data-custom={panel != null ? "true" : undefined}>{barContent}</div> : null}
      {hasFacts || toggle ? (
        <div className="ade-ig-hero-strip">
          {facts?.map((fact) => (
            <div key={fact.label} className="ade-ig-hero-fact" title={fact.title}>
              <span>{fact.label}</span>
              <b data-tone={fact.tone} data-mono={fact.mono ? "true" : undefined}>{fact.value}</b>
            </div>
          ))}
          {toggle}
        </div>
      ) : null}
      {footer ? <div className="ade-ig-hero-foot">{footer}</div> : null}
    </section>
  );
}

/**
 * "Connection details": the IDs and settings a person rarely needs, folded
 * away under one row at the foot of a page. Open, it lists `rows` and then
 * `children` (a computers picker).
 */
export function IntegrationDetails({
  anchor,
  rows,
  children,
  defaultOpen = false,
  summary,
}: {
  anchor?: string;
  rows: IntegrationFact[];
  children?: ReactNode;
  defaultOpen?: boolean;
  /** A quiet word at the right of the closed row ("Key 9A8B7C6D5E"). */
  summary?: ReactNode;
}) {
  const [open, setOpen] = useState(defaultOpen);
  const bodyId = useId();
  return (
    <section className="ade-ig-details" id={anchor} data-settings-anchor={anchor} data-open={open ? "true" : undefined}>
      <button type="button" className="ade-ig-details-toggle" aria-expanded={open} aria-controls={bodyId} onClick={() => setOpen((v) => !v)}>
        <CaretRight size={12} weight="bold" className="ade-ig-details-caret" aria-hidden />
        <span>Connection details</span>
        {summary && !open ? <small>{summary}</small> : null}
      </button>
      {open ? (
        <div className="ade-ig-details-body" id={bodyId}>
          {rows.length ? (
            <dl className="ade-ig-details-rows">
              {rows.map((row) => (
                <div key={row.label} title={row.title}>
                  <dt>{row.label}</dt>
                  <dd data-tone={row.tone} data-mono={row.mono ? "true" : undefined}>{row.value}</dd>
                </div>
              ))}
            </dl>
          ) : null}
          {children}
        </div>
      ) : null}
    </section>
  );
}

/**
 * The one destructive action of a page, set apart at the very bottom: what
 * it does in a line, and a button that asks before it acts.
 */
export function IntegrationDangerZone({
  title,
  detail,
  actionLabel,
  confirm,
  busy,
  disabled,
  onConfirm,
}: {
  title: string;
  detail: ReactNode;
  actionLabel: string;
  confirm: { title: string; message: string; confirmLabel?: string };
  busy?: boolean;
  disabled?: boolean;
  onConfirm: () => void | Promise<void>;
}) {
  return (
    <section className="ade-ig-danger">
      <div className="ade-ig-danger-text">
        <b>{title}</b>
        <span>{detail}</span>
      </div>
      <button
        type="button"
        className="ade-modern-btn"
        data-tone="danger"
        disabled={disabled || busy}
        onClick={() => {
          void (async () => {
            const ok = await confirmDialog({
              title: confirm.title,
              message: confirm.message,
              confirmLabel: confirm.confirmLabel ?? actionLabel,
              destructive: true,
            });
            if (!ok) return;
            try {
              await onConfirm();
            } catch (error) {
              // Pages report their own failures; one that throws anyway still reaches Sentry.
              captureError(error, { tags: { area: "integrations", step: "danger_zone" } });
            }
          })();
        }}
      >
        {busy ? <CircleNotch size={12} className="motion-safe:animate-spin" /> : <LinkBreak size={12} />}
        {actionLabel}
      </button>
    </section>
  );
}

/** A titled group on a page: an eyebrow, a count, and room for one action. */
export function IntegrationSection({
  anchor,
  title,
  count,
  note,
  action,
  children,
}: {
  anchor?: string;
  title: string;
  count?: ReactNode;
  /** A short status beside the count ("1 needs attention"). */
  note?: ReactNode;
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <section className="ade-ig-section" id={anchor} data-settings-anchor={anchor}>
      <header className="ade-ig-section-head">
        <h2>{title}</h2>
        {count != null ? <span className="kit-num">{count}</span> : null}
        {note}
        {action ? <div className="ade-ig-section-action">{action}</div> : null}
      </header>
      {children}
    </section>
  );
}

/**
 * One card on an integration page. `anchor` is the settings deeplink target:
 * search results and `ade://settings/…` links scroll to it.
 */
export function IntegrationCard({
  anchor,
  icon,
  title,
  hint,
  badge,
  actions,
  children,
  tone,
  span,
}: {
  anchor?: string;
  icon: ReactNode;
  title: string;
  hint?: ReactNode;
  /** A status tag beside the title. */
  badge?: ReactNode;
  actions?: ReactNode;
  children?: ReactNode;
  /** A card that is waiting on the user (a sign-in to finish) draws in the accent. */
  tone?: "focus";
  /** `full`: the card takes the whole row of the page body (a rich card under two small ones). */
  span?: "full";
}) {
  return (
    <section
      className="ade-ig-card"
      id={anchor}
      data-settings-anchor={anchor}
      data-tone={tone}
      data-span={span}
    >
      <header className="ade-ig-card-head">
        <span className="ade-ig-card-icon" aria-hidden>{icon}</span>
        <div className="ade-ig-card-title">
          <div className="ade-ig-card-title-row">
            <h2>{title}</h2>
            {badge}
          </div>
          {hint ? <p>{hint}</p> : null}
        </div>
        {actions ? <div className="ade-ig-card-actions">{actions}</div> : null}
      </header>
      {children ? <div className="ade-ig-card-body">{children}</div> : null}
    </section>
  );
}

/** A divider with a word in the middle: "or". */
export function IntegrationOr({ children }: { children: ReactNode }) {
  return <div className="ade-ig-or"><span>{children}</span></div>;
}

/** The page body: two cards of equal width and height, or one across. */
export function IntegrationColumns({ children }: { children: ReactNode }) {
  return <div className="ade-ig-body">{children}</div>;
}

/**
 * A segmented choice (`.kit-seg`) exposed as a radio group. `sentenceCase`
 * off keeps the kit's small-caps look, for short values like counts.
 */
export function IntegrationChoice<T extends string | number>({ label, value, options, disabled, sentenceCase = true, onChange }: {
  label: string;
  value: T | null;
  options: readonly { value: T; label: string; title?: string }[];
  disabled: boolean;
  sentenceCase?: boolean;
  onChange: (value: T) => void;
}) {
  return (
    <div className="kit-seg" data-case={sentenceCase ? "sentence" : undefined} role="radiogroup" aria-label={label} aria-disabled={disabled || undefined}>
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          role="radio"
          aria-checked={option.value === value}
          title={option.title}
          disabled={disabled}
          onClick={() => { if (option.value !== value) onChange(option.value); }}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}
