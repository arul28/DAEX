import type { ReactNode } from "react";
import { Gift } from "@phosphor-icons/react";
import { ADE_FREE_OPENCODE_PROVIDER_ID } from "../../../shared/adeFreeModels";
import { getModelById } from "../../../shared/modelRegistry";
import { ModelRowLogo } from "../shared/ProviderLogos";
import { BrandMark } from "../terminals/workToolBrandMarks";
import type { AdeFreeModelsRefusal } from "./adeFreeModelsRefusal";

const MARK_SIZE = 19;

/**
 * Whose failure a free model's card is about: GitHub's mark when connecting it
 * is the way out, the gift of Free Models when all of DAEX's stopped, else the
 * mark the model wears in the picker.
 */
export function freeModelFailureMark(refusal: AdeFreeModelsRefusal | null, modelId: string | null): ReactNode {
  if (refusal === "connect_github" || refusal === "network_limit") return <BrandMark brand="github" size={MARK_SIZE} />;
  const everyDaexModel = refusal === "used_up" || refusal === "locked" || refusal === "no_cards" || refusal === "no_ads_all";
  const model = !everyDaexModel && modelId ? getModelById(modelId) : undefined;
  if (!model) return <Gift size={MARK_SIZE} weight="duotone" className="text-sky-300" />;
  return (
    <ModelRowLogo
      modelFamily={model.family}
      cliCommand={model.cliCommand}
      modelId={model.id}
      providerModelId={model.providerModelId}
      // A DAEX Free Model wears its maker's mark; other OpenCode routes keep OpenCode's.
      {...(model.openCodeProviderId === ADE_FREE_OPENCODE_PROVIDER_ID ? { openCodeProviderId: model.openCodeProviderId } : {})}
      size={MARK_SIZE}
    />
  );
}
