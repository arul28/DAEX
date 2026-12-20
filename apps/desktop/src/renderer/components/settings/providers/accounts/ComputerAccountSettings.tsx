/**
 * How one computer picks among its Claude or Codex accounts: which one new
 * chats use, Smart balance and Auto-start. The top of that computer's
 * Details on a provider's page, under its scope, so a change lands on the
 * computer the Details are about. The Accounts box above reads the change too
 * (`useProviderInstances().announce`).
 */
import { useMemo } from "react";
import { showToast } from "../../../app/toast/toastStore";
import { SettingsSelect } from "../../primitives/SettingsControls";
import { useUsageSnapshot } from "../../../usage/useUsageSnapshot";
import { useSettingsMachineScope } from "../../SettingsMachineScope";
import { countProviderLogins, providerAccountDisplayName, type ProviderInstanceProvider } from "../../../../../shared/types/providerInstances";
import { providerActionMessage } from "../providerErrorMessage";
import { accountSignedOut, providerOffersAutoStart } from "./accountPresentation";
import { pinnedProviderInstances, useProviderInstances } from "./useProviderInstances";
import { AUTO_START_HINT, RoutingSwitch, SMART_BALANCE_HINT } from "./ProviderAccountsPanel";

/** The select's value while Smart balance picks. */
const BALANCED = "";

export function ComputerAccountSettings({ provider }: { provider: ProviderInstanceProvider }) {
  const { pin } = useSettingsMachineScope();
  const { instances, settings, loading, bridgeMissing, error, reload, saveSettings, announce } = useProviderInstances(provider);
  const { snapshot } = useUsageSnapshot({ pin });
  // A copy of another account's login is not a choice of its own, and a signed-out one can't take a chat.
  const usable = useMemo(
    () => instances.filter((instance) => !instance.sameLoginAs && !accountSignedOut(snapshot, provider, instance)),
    [instances, provider, snapshot],
  );
  if (bridgeMissing || (loading && !instances.length)) return null;
  const loginCount = countProviderLogins(instances);
  const showPick = usable.length > 1;
  const showSmartBalance = loginCount >= 2 || settings.smartBalance === true;
  const showAutoStart = providerOffersAutoStart(snapshot, provider);
  if (!showPick && !showSmartBalance && !showAutoStart) return null;

  const current = settings.smartBalance ? BALANCED : usable.find((instance) => instance.isDefault)?.id ?? BALANCED;
  const options = [
    ...(current === BALANCED ? [{ value: BALANCED, label: settings.smartBalance ? "Smart balance picks" : "Choose an account" }] : []),
    ...usable.map((instance) => ({ value: instance.id, label: providerAccountDisplayName(instance) })),
  ];

  /** Picking an account means "use this one": Smart balance goes off first. */
  const pickAccount = async (id: string) => {
    const api = pinnedProviderInstances(pin);
    if (!api || !id || id === current) return;
    try {
      if (settings.smartBalance) await saveSettings({ smartBalance: false });
      await api.setDefault({ id });
      await reload();
      announce();
    } catch (error) {
      showToast({ tone: "error", title: "New chats still use the same account", message: providerActionMessage(error, "Try again.") });
    }
  };

  return (
    <div className="ade-pv-details-accounts" role="group" aria-label="How new chats pick an account">
      {showPick ? (
        <label className="ade-pv-details-pickacct">
          <span>New chats use</span>
          <SettingsSelect
            value={current}
            options={options}
            ariaLabel="The account new chats use"
            onChange={(id) => void pickAccount(id)}
            style={{ height: 28, minWidth: 0, maxWidth: 260 }}
          />
        </label>
      ) : null}
      {showSmartBalance ? (
        <RoutingSwitch
          label="Smart balance"
          hint={SMART_BALANCE_HINT}
          checked={settings.smartBalance}
          onChange={(next) => void saveSettings({ smartBalance: next })}
        />
      ) : null}
      {showAutoStart ? (
        <RoutingSwitch
          label="Auto-start 5-hour windows"
          hint={AUTO_START_HINT}
          checked={settings.autoStartWindows}
          onChange={(next) => void saveSettings({ autoStartWindows: next })}
        />
      ) : null}
      {error ? <span className="ade-pv-details-accounts-error" role="alert">{error}</span> : null}
    </div>
  );
}
