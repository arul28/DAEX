/**
 * How new chats pick among a provider's accounts on one computer: Smart
 * balance and Auto-start. The Accounts panel and each computer's Details draw the same switches.
 */
import { COLORS, SANS_FONT } from "../../../lanes/laneDesignTokens";
import { SettingsToggle } from "../../primitives/SettingsControls";
import type { UsageSnapshot } from "../../../../../shared/types";
import {
  countProviderLogins,
  type ProviderInstance,
  type ProviderInstanceProvider,
  type ProviderInstanceSettings,
} from "../../../../../shared/types/providerInstances";
import { BRAND } from "../../../../../shared/brand";
import { providerOffersAutoStart } from "./accountPresentation";
import { HintDot } from "./HintDot";

export const SMART_BALANCE_HINT =
  "On: each new chat goes to the account furthest behind the pace needed to use its weekly room before it resets, after counting the chats already running there, so no account's room expires unused and no account is stacked with more work than it can finish. A chat that hits a usage limit moves to another account that still has room. Off: new chats use the account marked New chats. Click an account to use it.";
const AUTO_START_HINT =
  `When a 5-hour window ends, ${BRAND.NAME} sends one tiny request on the cheapest model so the next window starts right away. Each request is logged with its cost.`;

/** One routing switch in the strip: switch, name, (?). */
export function RoutingSwitch({
  label,
  hint,
  checked,
  onChange,
}: {
  label: string;
  hint: string;
  checked: boolean;
  onChange: (next: boolean) => void;
}) {
  return (
    <span style={{ display: "inline-flex", alignItems: "center", gap: 8 }}>
      <SettingsToggle checked={checked} onChange={onChange} label={label} />
      <span style={{ fontSize: 12, fontWeight: 500, fontFamily: SANS_FONT, color: checked ? COLORS.textPrimary : COLORS.textSecondary }}>
        {label}
      </span>
      <HintDot label={label} text={hint} />
    </span>
  );
}

/**
 * Which routing switches mean something: Smart balance for Claude with two logins
 * of their own (a copy of another account's login adds no room), and also while
 * it is on, so it can be turned off. Codex does not offer Smart balance or Auto-start.
 */
export function routingSwitchesShown(
  provider: ProviderInstanceProvider,
  instances: readonly ProviderInstance[],
  settings: ProviderInstanceSettings,
  snapshot: UsageSnapshot | null,
): { smartBalance: boolean; autoStart: boolean } {
  return {
    smartBalance: provider !== "codex" && (countProviderLogins(instances) >= 2 || settings.smartBalance === true),
    autoStart: providerOffersAutoStart(snapshot, provider),
  };
}

/** Smart balance and Auto-start, the ones `routingSwitchesShown` keeps. */
export function RoutingSwitches({ shown, settings, saveSettings }: {
  shown: { smartBalance: boolean; autoStart: boolean };
  settings: ProviderInstanceSettings;
  saveSettings: (patch: Partial<ProviderInstanceSettings>) => Promise<boolean>;
}) {
  return (
    <>
      {shown.smartBalance ? (
        <RoutingSwitch
          label="Smart balance"
          hint={SMART_BALANCE_HINT}
          checked={settings.smartBalance}
          onChange={(next) => void saveSettings({ smartBalance: next })}
        />
      ) : null}
      {shown.autoStart ? (
        <RoutingSwitch
          label="Auto-start 5-hour windows"
          hint={AUTO_START_HINT}
          checked={settings.autoStartWindows}
          onChange={(next) => void saveSettings({ autoStartWindows: next })}
        />
      ) : null}
    </>
  );
}
