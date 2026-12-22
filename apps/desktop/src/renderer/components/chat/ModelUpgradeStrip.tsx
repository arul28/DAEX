import { memo } from "react";
import { X } from "@phosphor-icons/react";
import { ModelRowLogo } from "../shared/ProviderLogos";
import { modelSupportsFastMode } from "../../../shared/modelRegistry";
import { resolveModelDescriptorWithRuntimeCatalog } from "../shared/ModelPicker/modelCatalog";
import { shortName } from "./modelHint";
import { ComposerStrip } from "./ProviderSignInSlot";
import type { ModelUpgradeSuggestion } from "./useModelUpgradeSuggestion";

/**
 * "A newer version is out: Fable 5.2." above the prompt box (ADE-300): the
 * sign-in strip's frame (`ComposerStrip`) in the newer model's tint, with
 * Switch and ×. When Fast is on and the newer model has no Fast (Opus 5.5 to
 * Opus 5.6), the sentence says so, since switching turns Fast off.
 */
export const ModelUpgradeStrip = memo(function ModelUpgradeStrip({
  upgrade,
  catalogScopeKey,
  fastOn,
}: {
  upgrade: ModelUpgradeSuggestion;
  catalogScopeKey: string;
  /** The composer has Fast on now. */
  fastOn: boolean;
}) {
  const next = resolveModelDescriptorWithRuntimeCatalog(upgrade.toModelId, catalogScopeKey);
  const current = resolveModelDescriptorWithRuntimeCatalog(upgrade.fromModelId, catalogScopeKey);
  const nextName = shortName(next?.displayName ?? upgrade.toModelId);
  const currentName = shortName(current?.displayName ?? upgrade.fromModelId);
  const losesFast = fastOn && modelSupportsFastMode(current) && !modelSupportsFastMode(next);
  return (
    <ComposerStrip
      accent={next?.color ?? "var(--color-accent)"}
      logo={(
        <ModelRowLogo
          modelFamily={next?.family ?? "anthropic"}
          cliCommand={next?.cliCommand}
          modelId={upgrade.toModelId}
          providerModelId={next?.providerModelId}
          {...(next?.openCodeProviderId ? { openCodeProviderId: next.openCodeProviderId } : {})}
          size={13}
        />
      )}
      long={{ lead: "A newer version is out: ", strong: nextName, end: losesFast ? ", without Fast." : "." }}
      short={`${nextName} is out${losesFast ? ", without Fast" : ""}`}
      title={losesFast
        ? `${nextName} is the newer version of ${currentName}. It has no Fast mode, so switching turns Fast off.`
        : `${nextName} is the newer version of ${currentName}.`}
      testId="model-upgrade-strip"
      announce
    >
      <button
        type="button"
        className="kit-btn ade-psi-button"
        data-size="sm"
        data-testid="model-upgrade-switch"
        aria-label={`Switch to ${nextName}`}
        onClick={upgrade.switchTo}
      >
        Switch
      </button>
      <button
        type="button"
        className="ade-psi-dismiss"
        data-testid="model-upgrade-dismiss"
        aria-label={`Keep ${currentName}`}
        title={`Keep ${currentName}`}
        onClick={upgrade.dismiss}
      >
        <X size={11} weight="bold" aria-hidden />
      </button>
    </ComposerStrip>
  );
});
