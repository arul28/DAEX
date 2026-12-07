/**
 * Claude pass accounts on a computer's page (`pass-<12 hex>`, `pass-legacy`).
 * On a cloud computer each Claude pass the account holds is a Claude account.
 * It is not signed in or out there: DAEX Cloud owns it. So its card shows the
 * pass's state and a way to DAEX Cloud's Claude page.
 *
 * On the person's own computer a pass account is one they chose to use there
 * (from the account's computers list). Its card says so quietly, with a way to
 * sign in there for real, after which the pass steps aside.
 *
 * The pass rows come from that computer's own status read, only when its
 * accounts hold a pass account: on open and on `providerLogins.onChanged`,
 * keyed on the pin's key. No timer.
 */
import { useMemo } from "react";
import { useLocation, useNavigate, useSearchParams } from "react-router-dom";
import type { OpenProjectBinding } from "../../../../../shared/types";
import { COLORS, SANS_FONT } from "../../../lanes/laneDesignTokens";
import { adeCloudSettingsSearch } from "../../SettingsMachineScope";
import { stateLine, type PassLine } from "./adeCloudClaudeModel";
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

/**
 * The pass's state in one line (P5–P8), in place of a sign-in's end date: a
 * pass ends only when Claude refuses it, and its date is often an estimate.
 */
export function passAccountLine(row: CloudPassRow | undefined, now: number): PassLine {
  if (!row) return { text: "Claude pass", tone: null };
  if (row.unreadable) return { text: `${BRAND.NAME} can't read this Claude pass`, tone: "warn" };
  const line = stateLine(row, now, { short: true });
  return line.text ? line : { text: "Claude pass", tone: null };
}

const inlineLinkStyle = { padding: 0, border: 0, background: "transparent", color: "var(--color-accent)", font: "inherit", cursor: "pointer" } as const;

function stateColor(state: PassLine): string {
  return state.tone === "crit" ? COLORS.danger : state.tone === "warn" ? COLORS.warning : COLORS.textDim;
}

/**
 * "Using your Claude pass · Sign in here" (or "there" on another computer's
 * page): a pass card on the person's own computer, in the slot of a sign-in's
 * end date. The pass's state shows above it only when it needs attention.
 */
export function LocalPassLine({ state, place = "here", onSignInHere }: { state: PassLine; place?: "here" | "there"; onSignInHere: () => void }) {
  return (
    <span style={{ display: "flex", flexDirection: "column", gap: 2 }}>
      {state.tone ? <span style={{ fontSize: 11, fontFamily: SANS_FONT, color: stateColor(state) }}>{state.text}</span> : null}
      <span style={{ fontSize: 11, fontFamily: SANS_FONT, color: COLORS.textDim }}>
        Using your Claude pass ·{" "}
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
  const color = stateColor(state);
  return (
    <span style={{ display: "flex", flexDirection: "column", gap: 2 }}>
      <span style={{ fontSize: 11, fontFamily: SANS_FONT, color }}>{state.text}</span>
      <span style={{ fontSize: 11, fontFamily: SANS_FONT, color: COLORS.textDim }}>
        Claude pass ·{" "}
        <button
          type="button"
          onClick={() => {
            const search = adeCloudSettingsSearch({ base: searchParams, provider: "claude" });
            navigate({ pathname: location.pathname, search, hash: "#ai-provider-claude" }, { replace: true });
          }}
          style={inlineLinkStyle}
        >
          Change it on {BRAND.CLOUD_NAME}
        </button>
      </span>
    </span>
  );
}
