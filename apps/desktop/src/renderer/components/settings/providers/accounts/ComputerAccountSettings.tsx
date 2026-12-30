/**
 * How one computer picks among its Claude or Codex accounts: which one new
 * chats use, and Smart balance (Claude only). The top of that computer's
 * Details on a provider's page, under its scope, so a change lands on the
 * computer the Details are about. The Accounts box above reads the change too
 * (`useProviderInstances().announce`).
 */
import { useMemo } from "react";
import { showToast } from "../../../app/toast/toastStore";
import { SettingsSelect } from "../../primitives/SettingsControls";
import { useUsageSnapshot } from "../../../usage/useUsageSnapshot";
import { useSettingsMachineScope } from "../../SettingsMachineScope";
import { providerAccountDisplayName, type ProviderInstanceProvider } from "../../../../../shared/types/providerInstances";
import { providerActionMessage } from "../providerErrorMessage";
import { accountSignedOut } from "./accountPresentation";
import { Banner } from "../../../ui/notice/Banner";
import { pinnedProviderInstances, useProviderInstances } from "./useProviderInstances";
import { RoutingSwitches, routingSwitchesShown } from "./routingSwitches";

/** The select's value while Smart balance picks. */
const BALANCED = "";

export function ComputerAccountSettings({ provider }: { provider: ProviderInstanceProvider }) {
  const { pin } = useSettingsMachineScope();
  const accounts = useProviderInstances(provider);
  const { snapshot } = useUsageSnapshot({ pin });
  const { instances, settings, loading, bridgeMissing, error, reload, saveSettings, announce } = accounts;
  // A copy of another account's login is not a choice of its own, and a signed-out one can't take a chat.
  const usable = useMemo(
    () => instances.filter((instance) => !instance.sameLoginAs && !accountSignedOut(snapshot, provider, instance)),
    [instances, provider, snapshot],
  );
  if (bridgeMissing || (loading && !instances.length)) return null;
  const shown = routingSwitchesShown(provider, instances, settings);
  const smartBalanceActive = provider !== "codex" && settings.smartBalance;
  const current = smartBalanceActive || settings.preferApiKey ? BALANCED
    : usable.find((instance) => instance.isDefault)?.id ?? BALANCED;
  const options = [
    ...(current === BALANCED ? [{ value: BALANCED, label: smartBalanceActive ? "Smart balance picks" : "Choose an account" }] : []),
    ...usable.map((instance) => ({ value: instance.id, label: instance.nickname ?? providerAccountDisplayName(instance) })),
  ];
  const showPick = usable.length > 1;
  if (!showPick && !shown.smartBalance) return null;

  /** Picking an account means "use this one": Smart balance goes off first. */
  const pickAccount = async (id: string) => {
    const api = pinnedProviderInstances(pin);
    if (!api || !id || id === current) return;
    try {
      // Smart balance still on would pick for new chats anyway: no switch without it off.
      if (smartBalanceActive && !(await saveSettings({ smartBalance: false }))) return;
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
      <RoutingSwitches shown={shown} settings={settings} saveSettings={saveSettings} />
      {error ? (
        <div className="ade-pv-details-accounts-error">
          <Banner layout="inline" model={{ id: `computer-account-settings-error-${provider}`, tone: "error", title: error }} />
        </div>
      ) : null}
    </div>
  );
}
