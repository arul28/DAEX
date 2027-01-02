import { useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Camera, ChatCircleDots, Code, GitPullRequest, Megaphone, Sparkle } from "@phosphor-icons/react";
import { isAdeFreeModelId } from "../../../shared/adeFreeModels";
import { defaultBackgroundModelId } from "../../../shared/backgroundModel";
import { BRAND } from "../../../shared/brand";
import type { CloudSizeId } from "../../../shared/cloudTiers";
import { getModelById, type ProviderFamily } from "../../../shared/modelRegistry";
import type { ModelConfig, OpenProjectBinding, ThinkingLevel } from "../../../shared/types";
import { THINKING_LEVELS } from "../../../shared/types/models";
import { VERIFY_CLOUD_COMPUTERS } from "../../../shared/verify/verifyPolicy";
import type { VerifyCloudShape, VerifyMachineTarget, VerifyTriggerPreset } from "../../../shared/verify/verifyTypes";
import { deriveConfiguredModelIds } from "../../lib/modelOptions";
import { useCloudAccount } from "../../state/cloudAccountStore";
import { ScoutCloudSizePick } from "../bots/ScoutCloudSize";
import { DraftMachinePicker, type DraftMachineOption } from "../chat/DraftMachinePicker";
import { settingsRouteFor } from "../settings/settingsManifest";
import { ModelPicker } from "../shared/ModelPicker/ModelPicker";
import { ReasoningEffortPicker } from "../shared/ModelPicker/ReasoningEffortPicker";
import { resolveModelDescriptorWithRuntimeCatalog } from "../shared/ModelPicker/modelCatalog";
import { isPiRoutedModel } from "../shared/ModelPicker/modelFacts";
import { onRadioKeys } from "./verifyParts";
import type { VerifyPlace, VerifyPlaces } from "./verifyPlaces";
import { PROOF_MODE_OPTIONS, type VerifyProofMode } from "./verifyProofMode";
import { NOT_REACHED, modelName } from "./verifyWords";

/**
 * Shared heavy pickers for DAEX Verify — imported ONLY by lazy-loaded setup
 * and settings chunks so VerifyHome / VerifyFirstVisit stay light.
 */

/**
 * Fast, accurate recommended models for Verify (never silently defaulting to heavy Opus).
 * Order prefers fast high-accuracy models when available on the selected computer.
 */
const RECOMMENDED_VERIFY_MODELS: ReadonlyArray<{ id: string; thinkingLevel?: ThinkingLevel }> = [
  { id: "anthropic/claude-sonnet-5-6", thinkingLevel: "high" },
  { id: "antigravity/gemini-4-neon", thinkingLevel: "medium" },
  { id: "openai/gpt-6.3-astra" },
  { id: "openai/gpt-6.2-sol" },
  { id: "anthropic/claude-opus-5-6" },
];
const RECOMMENDED_SHOWN = 3;
const CLOUD_ID = "daex-cloud";

/**
 * Pick the best explicit fast/accurate recommended model available on the user's computer
 * for the 1-step setup sheet, avoiding heavy Opus unless it is the only option.
 */
export function pickRecommendedVerifyModel(availableIds: readonly string[]): ModelConfig | null {
  for (const entry of RECOMMENDED_VERIFY_MODELS) {
    if (availableIds.includes(entry.id)) {
      return { modelId: entry.id, ...(entry.thinkingLevel ? { thinkingLevel: entry.thinkingLevel } : {}) };
    }
  }
  const firstNonOpus = availableIds.find((id) => !/\bopus\b/i.test(id));
  const fallback = firstNonOpus ?? availableIds[0];
  return fallback ? { modelId: fallback } : null;
}

export type VerifyModelsRead = { ids: string[]; state: "loading" | "ready" | "failed" };

/** The models that the repository's computer can use now: its AI plans and its keys alike. */
export function useModelsOf(pin: OpenProjectBinding | null): VerifyModelsRead {
  const key = pin?.key ?? null;
  const [read, setRead] = useState<{ key: string | null; ids: string[]; failed: boolean }>({ key: null, ids: [], failed: false });
  useEffect(() => {
    if (!pin) return undefined;
    let open = true;
    window.ade.ai.getStatus(undefined, pin).then(
      (status) => { if (open) setRead({ key: pin.key, ids: deriveConfiguredModelIds(status).filter((id) => !isAdeFreeModelId(id)), failed: false }); },
      () => { if (open) setRead({ key: pin.key, ids: [], failed: true }); },
    );
    return () => { open = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- the computer, not the object that names it.
  }, [key]);
  return read.key === key && key ? { ids: read.ids, state: read.failed ? "failed" : "ready" } : { ids: [], state: "loading" };
}

export function ModelSelectControl({
  modelConfig,
  pin,
  models: providedModels,
  onChange,
  compact = false,
}: {
  modelConfig: ModelConfig | null;
  pin: OpenProjectBinding | null;
  /** Optional preloaded model read from a parent (e.g. VerifyEnableSetup) to avoid duplicate `ai.getStatus` IPC. */
  models?: VerifyModelsRead;
  onChange: (next: ModelConfig | null) => void;
  compact?: boolean;
}) {
  const navigate = useNavigate();
  const fetchedModels = useModelsOf(providedModels ? null : pin);
  const { ids, state } = providedModels ?? fetchedModels;
  const picked = modelConfig?.modelId ?? "";
  const defaultId = defaultBackgroundModelId();
  const effectiveModelId = picked || defaultId;
  const standard = modelName(defaultId);
  const auth = useMemo(() => {
    const status: Partial<Record<ProviderFamily, "ok">> = {};
    for (const id of ids) {
      const model = resolveModelDescriptorWithRuntimeCatalog(id, pin?.key) ?? getModelById(id);
      if (model) status[isPiRoutedModel(model) ? "pi" : model.family] = "ok";
    }
    return status;
  }, [ids, pin?.key]);
  const pick = (modelId: string, presetId?: string, explicitThinking?: ThinkingLevel | null) => {
    let nextThinking: ThinkingLevel | undefined;
    if (explicitThinking !== undefined) {
      nextThinking = explicitThinking ?? undefined;
    } else if (modelId === picked) {
      nextThinking = modelConfig?.thinkingLevel;
    } else if (modelConfig?.thinkingLevel) {
      const targetDescriptor = resolveModelDescriptorWithRuntimeCatalog(modelId, pin?.key) ?? getModelById(modelId);
      const supported = targetDescriptor?.reasoningTiers ?? [];
      nextThinking = supported.includes(modelConfig.thinkingLevel) ? modelConfig.thinkingLevel : undefined;
    }
    if (modelId !== picked || presetId !== modelConfig?.presetId || nextThinking !== modelConfig?.thinkingLevel) {
      onChange({ modelId, ...(presetId ? { presetId } : {}), ...(nextThinking ? { thinkingLevel: nextThinking } : {}) });
    }
  };
  const recommended = RECOMMENDED_VERIFY_MODELS.filter((entry) => ids.includes(entry.id)).slice(0, RECOMMENDED_SHOWN);
  return (
    <div className="vf-model-ctrl" data-compact={compact || undefined}>
      <div className="vf-model-row">
        <ModelPicker
          value={picked}
          emptyLabel={standard ? `Default (${standard})` : "Default"}
          availableModelIds={ids}
          constrainToAvailableModelIds
          filter={(model) => !isAdeFreeModelId(model.id)}
          providerAuthStatus={auth}
          runtimePin={pin}
          disabled={!pin}
          onOpenSignIn={() => navigate(settingsRouteFor("agents.providers"))}
          onChange={(id, options) => pick(id, options?.presetId ?? undefined)}
        />
        {picked ? (
          <ReasoningEffortPicker
            modelId={picked}
            reasoningEffort={modelConfig?.thinkingLevel ?? null}
            catalogScopeKey={pin?.key}
            useFamilyDefaults={false}
            showFamilyDefault={false}
            disabled={!pin}
            onChange={(effort) => {
              const level = (THINKING_LEVELS as readonly string[]).includes(effort ?? "") ? effort as ThinkingLevel : undefined;
              const { thinkingLevel: _old, ...rest } = modelConfig ?? { modelId: picked };
              onChange({ ...rest, ...(level ? { thinkingLevel: level } : {}) });
            }}
          />
        ) : null}
        {picked && !compact ? <button type="button" className="vf-link" onClick={() => onChange(null)}>Use default</button> : null}
      </div>
      {!pin ? <p className="vf-field-hint">{NOT_REACHED}, so its models can&apos;t be listed.</p> : state === "failed" ? <p className="vf-field-hint">Couldn&apos;t load models from that computer.</p> : null}
      {recommended.length ? (
        <div className="vf-recommended" role="group" aria-label="Recommended models">
          <span>Recommended</span>
          {recommended.map((entry) => {
            const pressed = effectiveModelId === entry.id
              && (entry.thinkingLevel ? modelConfig?.thinkingLevel === entry.thinkingLevel : !modelConfig?.thinkingLevel);
            return (
              <button key={entry.id} type="button" aria-pressed={pressed} onClick={() => pick(entry.id, undefined, entry.thinkingLevel ?? null)}>
                {modelName(entry.id)}{entry.thinkingLevel ? ` · ${entry.thinkingLevel[0]!.toUpperCase()}${entry.thinkingLevel.slice(1)}` : ""}
              </button>
            );
          })}
        </div>
      ) : null}
    </div>
  );
}

const placeOption = (place: VerifyPlace): DraftMachineOption => ({
  id: place.machineKey,
  name: place.name,
  detail: place.online ? null : "Offline — reviews wait until it comes back online.",
});

/** DAEX's computer menu, showing every machine that has this repository plus DAEX Cloud. */
export function TargetPicker({ target, repo, places, onChange }: { target: VerifyMachineTarget; repo: string; places: VerifyPlaces; onChange: (target: VerifyMachineTarget) => void }) {
  const list = places.of(repo);
  const machines: DraftMachineOption[] = list.map(placeOption);
  const saved = target.kind === "own_machine" ? target.machineKey : CLOUD_ID;
  if (target.kind === "own_machine" && !list.some((place) => place.machineKey === saved)) {
    machines.unshift({ id: saved, name: places.nameOf(saved), unavailableReason: places.known ? "This project isn't on that computer." : null });
  }
  machines.push({
    id: CLOUD_ID,
    name: BRAND.CLOUD_NAME,
    kind: "cloud",
    cloudProvider: "cloud",
    separatorBefore: true,
    unavailableReason: VERIFY_CLOUD_COMPUTERS ? null : `${BRAND.VERIFY_TAB_LABEL} can't run there yet.`,
  });
  return (
    <DraftMachinePicker
      machines={machines}
      selectedMachineId={saved}
      showWhenSingle
      side="bottom"
      showSettingsFooter={false}
      triggerLabel="Choose a computer"
      tooltipDescription="Reviews of this repository run here."
      onChange={(id) => onChange(id === CLOUD_ID ? { kind: "cloud", shape: { kind: "linux", size: "small" } } : { kind: "own_machine", machineKey: id })}
    />
  );
}

const CLOUD_SHAPES: Array<[VerifyCloudShape["kind"], string]> = [["linux", "Linux"], ["full_vm", "Full VM"], ["mac", "Mac"]];

/** Which DAEX Cloud computer size to use when Cloud is selected. */
export function CloudSize({ target, onChange }: { target: VerifyMachineTarget; onChange: (target: VerifyMachineTarget) => void }) {
  const cloud = target.kind === "cloud";
  const account = useCloudAccount(cloud);
  if (!cloud) return null;
  const { shape } = target;
  const pick = (next: VerifyCloudShape) => onChange({ kind: "cloud", shape: next });
  return (
    <div className="vf-cloud-size">
      {VERIFY_CLOUD_COMPUTERS ? null : <p className="vf-note" data-tone="warn">{BRAND.VERIFY_TAB_LABEL} can&apos;t run on {BRAND.CLOUD_NAME} yet. Pick one of your own computers.</p>}
      <div className="kit-seg" data-case="sentence" role="radiogroup" aria-label="Kind of computer" onKeyDown={onRadioKeys}>
        {CLOUD_SHAPES.map(([kind, label]) => <button key={kind} type="button" role="radio" aria-checked={shape.kind === kind} tabIndex={shape.kind === kind ? 0 : -1} onClick={() => pick(kind === "linux" ? { kind, size: "small" } : { kind })}>{label}</button>)}
      </div>
      {shape.kind === "linux" ? <ScoutCloudSizePick account={account} sizeId={shape.size} onChoose={(size: CloudSizeId) => pick({ kind: "linux", size })} /> : null}
    </div>
  );
}

const PROOF_MODE_ICONS: Record<VerifyProofMode, typeof Sparkle> = {
  auto: Sparkle,
  always: Camera,
  code_only: Code,
};

/** 3-way Visual Proof Mode radio cards, shared by initial setup and repository settings. */
export function ProofModeChoices({
  value,
  onChange,
  compact = false,
}: {
  value: VerifyProofMode;
  onChange: (next: VerifyProofMode) => void;
  compact?: boolean;
}) {
  return (
    <div className="vf-choices vf-proof-choices" data-compact={compact || undefined} role="radiogroup" aria-label="Visual proof mode" onKeyDown={onRadioKeys}>
      {PROOF_MODE_OPTIONS.map((option) => {
        const Glyph = PROOF_MODE_ICONS[option.id];
        const checked = value === option.id;
        return (
          <button
            key={option.id}
            type="button"
            role="radio"
            aria-checked={checked}
            tabIndex={checked ? 0 : -1}
            onClick={() => { if (!checked) onChange(option.id); }}
          >
            <Glyph size={compact ? 16 : 18} weight={checked ? "fill" : "regular"} aria-hidden />
            <b>
              {option.title}
              {option.badge ? <em className="vf-rec-badge">{option.badge}</em> : null}
            </b>
            <span>{option.text}</span>
          </button>
        );
      })}
    </div>
  );
}

export const VERIFY_TRIGGER_OPTIONS: Array<{ id: VerifyTriggerPreset; title: string; shortLabel: string; text: string; icon: typeof GitPullRequest }> = [
  { id: "ready_for_review", title: "Ready for review", shortLabel: "Ready for review", text: "Runs when a PR leaves draft, and on new commits.", icon: Megaphone },
  { id: "every_pr", title: "Every PR", shortLabel: "Every PR", text: "Runs as soon as a PR opens, including drafts.", icon: GitPullRequest },
  { id: "manual_only", title: "Manual only", shortLabel: "Manual only", text: "Runs when you click Check a PR or comment “@daex verify”.", icon: ChatCircleDots },
];
