/**
 * An account that is only on other computers, as a card beside this computer's
 * accounts: its name, its usage (read by those computers, pooled in this
 * computer's own snapshot) and the computers it is on. Its actions are on
 * those computers' pages, except "Remove login", which picks its computers.
 */
import React from "react";
import { CardOverflowMenu } from "../cloud/accountCardParts";
import type { UsageSnapshot } from "../../../../../shared/types";
import type { ProviderInstanceProvider } from "../../../../../shared/types/providerInstances";
import { COLORS, SANS_FONT } from "../../../lanes/laneDesignTokens";
import { UsageAccountRow } from "../../../usage/UsageAccountRow";
import { agoText } from "../cloud/adeCloudTime";
import { elsewhereLimitRow } from "./accountPresentation";

/** A reading older than this says when it was made. */
const OLD_READING_MS = 15 * 60_000;

export function ElsewhereAccountCard({
  provider,
  name,
  email,
  snapshot,
  places,
  nowMs,
  reducedMotion,
  onRemoveLogin = null,
  cardRef,
  highlighted = false,
}: {
  provider: ProviderInstanceProvider;
  name: string;
  /** Null when it can't be told apart by email: no usage is shown then. */
  email: string | null;
  snapshot: UsageSnapshot | null;
  places: React.ReactNode;
  nowMs: number;
  reducedMotion: boolean;
  /** Set when it is a computer's own login that can be taken out of DAEX there. */
  onRemoveLogin?: (() => void) | null;
  cardRef?: (node: HTMLDivElement | null) => void;
  /** Flashes once, for a link that named it (the top bar's signed-out account). */
  highlighted?: boolean;
}) {
  const usage = email ? elsewhereLimitRow(snapshot, provider, email, nowMs) : null;
  const readAt = usage?.readAt ?? null;
  const quiet: React.CSSProperties = { fontSize: 11, fontFamily: SANS_FONT, color: COLORS.textDim };
  return (
    <div
      ref={cardRef}
      tabIndex={-1}
      role="group"
      aria-label={`${name} account`}
      className={highlighted ? "ade-settings-flash" : undefined}
      style={{
        display: "flex",
        flexDirection: "column",
        gap: 12,
        padding: 14,
        borderRadius: 12,
        border: `1px solid ${COLORS.borderMuted}`,
        background: COLORS.cardBg,
        minWidth: 0,
      }}
    >
      <div style={{ display: "flex", alignItems: "center", minWidth: 0, minHeight: 26 }}>
        <span title={name} data-ph-mask="" style={{ fontSize: 13, fontWeight: 500, fontFamily: SANS_FONT, color: COLORS.textPrimary, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
          {name}
        </span>
        {onRemoveLogin ? (
          <span style={{ marginLeft: "auto", display: "inline-flex" }}>
            <CardOverflowMenu title={`${name} account`} busy={false} items={[{ label: "Remove login…", danger: true, onSelect: onRemoveLogin }]} />
          </span>
        ) : null}
      </div>
      {usage ? (
        <UsageAccountRow row={usage.row} pin={null} nowMs={nowMs} reducedMotion={reducedMotion} hideIdentity />
      ) : (
        <span style={quiet}>No usage yet</span>
      )}
      {readAt != null && nowMs - readAt > OLD_READING_MS ? <span style={quiet}>Read {agoText(readAt, nowMs)}</span> : null}
      <div style={{ marginTop: "auto" }}>{places}</div>
    </div>
  );
}
