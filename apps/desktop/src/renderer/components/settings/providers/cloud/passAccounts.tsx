/** Older computers may still return pass accounts. Only offer native sign-in or cleanup. */
import { useMemo } from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router-dom";
import type { OpenProjectBinding } from "../../../../../shared/types";
import { COLORS, SANS_FONT } from "../../../lanes/laneDesignTokens";
import { adeCloudSettingsSearch } from "../../SettingsMachineScope";
import { passTitle, readClaudePasses, type CloudPassRow } from "./adeCloudSignInModel";
import { usePinnedProviderLoginStatus } from "./usePinnedProviderLoginStatus";
import { BRAND } from "../../../../../shared/brand";


export type ComputerPassRows = {
  /** The pass rows of the page's computer, by key; empty while `enabled` is false or before the read. */
  rows: ReadonlyMap<string, CloudPassRow>;
  /** Whether the page's computer is a cloud computer (`true`), one of the person's own (`false`), or unknown before status loads (`null`). */
  cloudComputer: boolean | null;
};

export function useComputerPassRows(enabled: boolean, pin: OpenProjectBinding | null): ComputerPassRows {
  const { status } = usePinnedProviderLoginStatus({
    provider: "claude",
    pin,
    enabled,
    warning: "[providers] reading this computer's Claude passes failed",
  });
  return useMemo(
    () => (enabled && status
      ? { rows: new Map(readClaudePasses(status).map((row) => [row.key, row])), cloudComputer: status.thisComputer?.cloudComputer === true }
      : NONE),
    [enabled, status],
  );
}

const NONE: ComputerPassRows = { rows: new Map(), cloudComputer: null };

/** The card's name for a pass with no email: as on ADE Cloud's Claude page. */
export function passAccountTitle(row: CloudPassRow | undefined, now: number): string {
  if (!row) return "Claude pass";
  if (row.unreadable) return `Claude pass ${BRAND.NAME} can't read`;
  return passTitle(row, now);
}

type PassLine = { text: string; tone: "warn" };

export function passAccountLine(row: CloudPassRow | undefined, _now: number): PassLine {
  return { text: row?.unreadable ? "This retired pass is unreadable." : "Claude passes are retired.", tone: "warn" };
}

const inlineLinkStyle = { padding: 0, border: 0, background: "transparent", color: "var(--color-accent)", font: "inherit", cursor: "pointer" } as const;

export function LocalPassLine({ state, place, onSignInHere }: { state: PassLine; place: "here" | "there"; onSignInHere: () => void }) {
  return (
    <span style={{ display: "flex", flexDirection: "column", gap: 2 }}>
      <span style={{ fontSize: 11, fontFamily: SANS_FONT, color: COLORS.warning }}>{state.text}</span>
      <span style={{ fontSize: 11, fontFamily: SANS_FONT, color: COLORS.textDim }}>
        <button type="button" onClick={onSignInHere} style={inlineLinkStyle}>Sign in {place}</button>
      </span>
    </span>
  );
}

/** "Claude pass · Change it on DAEX Cloud": the pass card's way to DAEX Cloud's Claude page. */
export function AdeCloudPassLink({ state }: { state: PassLine }) {
  const navigate = useNavigate();
  const location = useLocation();
  const [searchParams] = useSearchParams();
  const color = COLORS.warning;
  return (
    <span style={{ display: "flex", flexDirection: "column", gap: 2 }}>
      <span style={{ fontSize: 11, fontFamily: SANS_FONT, color }}>{state.text}</span>
      <span style={{ fontSize: 11, fontFamily: SANS_FONT, color: COLORS.textDim }}>
        <button
          type="button"
          onClick={() => {
            const search = adeCloudSettingsSearch({ base: searchParams, provider: "claude" });
            navigate({ pathname: location.pathname, search, hash: "#ai-provider-claude" }, { replace: true });
          }}
          style={inlineLinkStyle}
        >
          Remove saved passes on {BRAND.CLOUD_NAME}
        </button>
      </span>
    </span>
  );
}
