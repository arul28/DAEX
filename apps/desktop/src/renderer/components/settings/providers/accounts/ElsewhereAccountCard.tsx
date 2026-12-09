/**
 * An account that is only on other computers, as a card beside this computer's
 * accounts: its name, its usage (read by those computers, pooled in this
 * computer's own snapshot) and the computers it is on. Its actions are on
 * those computers' pages, except "Remove login", which picks its computers.
 */
import React, { useRef, useState } from "react";
import { DotsThree } from "@phosphor-icons/react";
import { AnchoredMenu } from "../../../ui/AnchoredMenu";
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
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const menuButtonRef = useRef<HTMLButtonElement | null>(null);
  const usage = email ? elsewhereLimitRow(snapshot, provider, email, nowMs) : null;
  const readAt = usage?.readAt ?? null;
  const quiet: React.CSSProperties = { fontSize: 11, fontFamily: SANS_FONT, color: COLORS.textDim };
  return (
    <div
      role="group"
      aria-label={`${name} account`}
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
            <button
              ref={menuButtonRef}
              type="button"
              aria-label={`${name} account actions`}
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              onClick={() => setMenuOpen((open) => !open)}
              style={{
                display: "inline-flex",
                alignItems: "center",
                justifyContent: "center",
                width: 26,
                height: 26,
                padding: 0,
                border: "none",
                borderRadius: 6,
                background: menuOpen ? COLORS.hoverBg : "transparent",
                color: COLORS.textMuted,
                cursor: "pointer",
              }}
            >
              <DotsThree size={16} weight="bold" />
            </button>
            <AnchoredMenu
              open={menuOpen}
              anchorRef={menuButtonRef}
              onClose={() => setMenuOpen(false)}
              placement="bottom-end"
              role="menu"
              aria-label={`${name} account actions`}
              style={{
                minWidth: 170,
                padding: "4px 0",
                background: COLORS.cardBgSolid,
                border: `1px solid ${COLORS.outlineBorder}`,
                borderRadius: 8,
                boxShadow: "0 14px 36px -20px rgba(0,0,0,0.85)",
              }}
            >
              <button
                type="button"
                role="menuitem"
                onClick={() => {
                  setMenuOpen(false);
                  onRemoveLogin();
                }}
                style={{
                  display: "block",
                  width: "100%",
                  textAlign: "left",
                  padding: "7px 12px",
                  border: "none",
                  background: "transparent",
                  fontSize: 12,
                  fontFamily: SANS_FONT,
                  color: COLORS.danger,
                  cursor: "pointer",
                }}
              >
                Remove login…
              </button>
            </AnchoredMenu>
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
