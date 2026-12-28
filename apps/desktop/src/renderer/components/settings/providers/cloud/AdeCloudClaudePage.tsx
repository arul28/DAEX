import React, { useState } from "react";
import { confirmDialog } from "../../../ui/dialog/confirm";
import { showToast } from "../../../app/toast/toastStore";
import { ProviderHero } from "../ProviderHero";
import { providerBrand, providerThemeVars } from "../providerBrand";
import type { ProviderDescriptor } from "../types";
import type { AdeCloudTile } from "./adeCloudSignInModel";
import type { AdeCloudSignInsState } from "./useAdeCloudSignIns";

const identity = (id: string) => id;

export function AdeCloudClaudePage({ descriptor, tile, signIns }: {
  descriptor: ProviderDescriptor;
  tile: AdeCloudTile;
  signIns: AdeCloudSignInsState;
}) {
  const { signInStatus, accountPin } = signIns;
  const brand = providerBrand(descriptor.id);
  const [removing, setRemoving] = useState(false);
  const hasPass = !!signInStatus?.passes?.length || signInStatus?.saved.some((row) => row.id === "claude" && row.saved);
  const remove = async () => {
    if (!(await confirmDialog({
      title: "Remove all saved Claude passes?",
      message: "This deletes the old passes from your DAEX account. Your Claude Code sign-ins on individual computers stay in place.",
      confirmLabel: "Remove passes",
      destructive: true,
    }))) return;
    setRemoving(true);
    try {
      const status = await window.ade.cloud?.cloudSignInRemove?.("claude");
      if (!status) throw new Error("Removal unavailable");
      signIns.applySaved(status);
      signIns.refreshAccount();
    } catch {
      showToast({ tone: "error", title: "Couldn't remove the saved Claude passes. Try again." });
    } finally {
      setRemoving(false);
    }
  };

  return (
    <div className="ade-pv-provider" style={providerThemeVars(brand)} data-place="ade-cloud" data-provider="claude">
      <ProviderHero
        descriptor={descriptor}
        status={{ state: tile.state, label: tile.chipLabel, account: null }}
        version={null}
        pin={accountPin}
        modelLabel={identity}
        tagline={null}
        accountUsageOnly
      />

      <section className="kit-card">
        <p>Sign in to Claude Code on each computer, including after a Cloud move.</p>
        {hasPass && (
          <button type="button" className="kit-btn" disabled={removing} onClick={() => void remove()}>
            {removing ? "Removing…" : "Remove all saved Claude passes"}
          </button>
        )}
      </section>
    </div>
  );
}
