import { useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { Coins, Plus, Trash } from "@phosphor-icons/react";
import { isAdeFreeModelId } from "../../../shared/adeFreeModels";
import { defaultBackgroundModelId } from "../../../shared/backgroundModel";
import { BRAND } from "../../../shared/brand";
import { cloudShapeOfSizeId, isCloudTierId, type CloudSizeId } from "../../../shared/cloudTiers";
import { getModelById, type ProviderFamily } from "../../../shared/modelRegistry";
import type { ModelConfig, OpenProjectBinding, ThinkingLevel } from "../../../shared/types";
import { THINKING_LEVELS } from "../../../shared/types/models";
import { VERIFY_CLOUD_COMPUTERS } from "../../../shared/verify/verifyPolicy";
import { VERIFY_LIMITS, type VerifyCloudRates, type VerifyCloudShape, type VerifyMachineTarget, type VerifyPathMachine } from "../../../shared/verify/verifyTypes";
import { deriveConfiguredModelIds } from "../../lib/modelOptions";
import { useCloudAccount } from "../../state/cloudAccountStore";
import { ScoutCloudSizePick } from "../bots/ScoutCloudSize";
import { DraftMachinePicker, type DraftMachineOption } from "../chat/DraftMachinePicker";
import { ModernRow, ModernRows, SettingsNumber } from "../settings/primitives";
import { settingsRouteFor } from "../settings/settingsManifest";
import { ModelPicker } from "../shared/ModelPicker/ModelPicker";
import { ReasoningEffortPicker } from "../shared/ModelPicker/ReasoningEffortPicker";
import { resolveModelDescriptorWithRuntimeCatalog } from "../shared/ModelPicker/modelCatalog";
import { isPiRoutedModel } from "../shared/ModelPicker/modelFacts";
import { verifyConfigNow } from "../../state/verifyHomeStore";
import { Group, ListField, type VerifySettingsProps } from "./VerifyRepoConfig";
import { onRadioKeys } from "./verifyParts";
import type { VerifyPlace, VerifyPlaces } from "./verifyPlaces";
import { NOT_REACHED, modelName } from "./verifyWords";

/** The strongest models at finding bugs, best first. Shown when the computer can use them. */
const RECOMMENDED = ["anthropic/claude-opus-5-6", "openai/gpt-6.3-astra", "openai/gpt-6.2-sol", "anthropic/claude-sonnet-5-6"];
const RECOMMENDED_SHOWN = 3;
const CLOUD_ID = "daex-cloud";

export function VerifyComputeSettings(props: VerifySettingsProps) {
  const { summary, config, save, home, places, pin } = props;
  const { target, pathBasedMachines, timeCapMinutes, maxConcurrentRuns, monthlyCreditCap } = config.computeConfig;
  const set = (computeConfig: Partial<typeof config.computeConfig>) => save({ computeConfig });
  return (
    <>
      <Estimate target={target} minutes={timeCapMinutes} rates={home.cloudRates} extra={pathBasedMachines.some((entry) => entry.target.kind === "cloud")} />
      <ModelGroup modelConfig={config.modelConfig} pin={pin} onChange={(modelConfig) => void save({ modelConfig })} />
      <Group title="Computer" hint="Where reviews run. The project must be there.">
        <ModernRows>
          <ModernRow title="Runs on" control={<TargetPicker target={target} repo={summary.repo} places={places} onChange={(next) => set({ target: next })} />}>
            {target.kind === "cloud" ? <CloudSize target={target} onChange={(next) => set({ target: next })} /> : null}
          </ModernRow>
          <ModernRow title="Stop a review after" control={<SettingsNumber ariaLabel="Stop a review after, in minutes" commitOnBlur value={timeCapMinutes} sentinelValue={7} min={VERIFY_LIMITS.timeCapMinutes.min} max={VERIFY_LIMITS.timeCapMinutes.max} suffix="minutes" onChange={(value) => set({ timeCapMinutes: Math.round(value) })} />} />
          <ModernRow title="Reviews at the same time" control={<SettingsNumber ariaLabel="Reviews at the same time" commitOnBlur value={maxConcurrentRuns} sentinelValue={2} min={VERIFY_LIMITS.maxConcurrentRuns.min} max={VERIFY_LIMITS.maxConcurrentRuns.max} suffix="at once" onChange={(value) => set({ maxConcurrentRuns: Math.round(value) })} />} />
          <ModernRow title="Monthly credit limit" hint={`Only for reviews on ${BRAND.CLOUD_NAME}.`} control={<SettingsNumber ariaLabel="Monthly credit limit" commitOnBlur value={monthlyCreditCap ?? 0} sentinelValue={0} sentinelLabel="No limit" min={0} max={VERIFY_LIMITS.monthlyCreditCap.max} suffix="credits" onChange={(value) => set({ monthlyCreditCap: value > 0 ? Math.round(value) : null })} />} />
        </ModernRows>
      </Group>
      <PathMachines entries={pathBasedMachines} fallback={target} repo={summary.repo} places={places} onChange={(next) => set({ pathBasedMachines: next })} />
    </>
  );
}

// ── what it costs ──────────────────────────────────────────────────

const rateOf = (shape: VerifyCloudShape, rates: VerifyCloudRates): number => {
  if (shape.kind !== "linux") return rates[shape.kind];
  if (isCloudTierId(shape.size)) return rates[shape.size];
  const { type, memoryGb } = cloudShapeOfSizeId(shape.size);
  return type === "vm" ? (memoryGb > 8 ? rates.xlarge : rates.large) : memoryGb > 4 ? rates.medium : rates.small;
};

/** The most that one review can use: its time limit at the computer's full price. */
function Estimate({ target, minutes, rates, extra }: { target: VerifyMachineTarget; minutes: number; rates: VerifyCloudRates; extra: boolean }) {
  const most = target.kind === "cloud" ? (rateOf(target.shape, rates) * minutes) / 60 : 0;
  const shown = most === 0 ? "0" : `up to ${most < 1 ? most.toFixed(1) : Math.ceil(most).toLocaleString("en-US")}`;
  return (
    <div className="kit-panel vf-estimate">
      <Coins size={20} weight="duotone" aria-hidden />
      <div><b>Estimated credits per PR: <span className="kit-num" data-face="ui">{shown}</span></b><span>{target.kind === "cloud" ? `${rateOf(target.shape, rates)} credits an hour, for ${minutes} minutes at most.` : extra ? "Your own computers use none. Other computers below can." : "Your own computers use none."}</span></div>
    </div>
  );
}

// ── model ──────────────────────────────────────────────────────────

/** The models that the repository's computer can use now: its AI plans and its keys alike. */
function useModelsOf(pin: OpenProjectBinding | null): { ids: string[]; state: "loading" | "ready" | "failed" } {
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

function ModelGroup({ modelConfig, pin, onChange }: { modelConfig: ModelConfig | null; pin: OpenProjectBinding | null; onChange: (next: ModelConfig | null) => void }) {
  const navigate = useNavigate();
  const { ids, state } = useModelsOf(pin);
  const picked = modelConfig?.modelId ?? "";
  const standard = modelName(defaultBackgroundModelId());
  const auth = useMemo(() => {
    const status: Partial<Record<ProviderFamily, "ok">> = {};
    for (const id of ids) {
      const model = resolveModelDescriptorWithRuntimeCatalog(id) ?? getModelById(id);
      if (model) status[isPiRoutedModel(model) ? "pi" : model.family] = "ok";
    }
    return status;
  }, [ids]);
  const pick = (modelId: string, presetId?: string) => {
    if (modelId !== picked || presetId !== modelConfig?.presetId) onChange({ modelId, ...(presetId ? { presetId } : {}), ...(modelConfig?.thinkingLevel ? { thinkingLevel: modelConfig.thinkingLevel } : {}) });
  };
  const recommended = RECOMMENDED.filter((id) => ids.includes(id)).slice(0, RECOMMENDED_SHOWN);
  return (
    <Group title="Model" hint="Uses your own AI plan or key on that computer.">
      <ModernRows>
        <ModernRow
          title="Agents use"
          hint={!pin ? `${NOT_REACHED}, so its models can't be listed.` : state === "failed" ? "Its computer didn't list its models." : undefined}
          control={(
            <>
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
                  disabled={!pin}
                  onChange={(effort) => {
                    const level = (THINKING_LEVELS as readonly string[]).includes(effort ?? "") ? effort as ThinkingLevel : undefined;
                    const { thinkingLevel: _old, ...rest } = modelConfig ?? { modelId: picked };
                    onChange({ ...rest, ...(level ? { thinkingLevel: level } : {}) });
                  }}
                />
              ) : null}
              {picked ? <button type="button" className="vf-link" onClick={() => onChange(null)}>Use the default</button> : null}
            </>
          )}
        >
          {recommended.length ? (
            <div className="vf-recommended" role="group" aria-label="Recommended models">
              <span>Recommended</span>
              {recommended.map((id) => <button key={id} type="button" aria-pressed={picked === id} onClick={() => pick(id)}>{modelName(id)}</button>)}
            </div>
          ) : null}
        </ModernRow>
      </ModernRows>
    </Group>
  );
}

// ── computers ──────────────────────────────────────────────────────

const placeOption = (place: VerifyPlace): DraftMachineOption => ({ id: place.machineKey, name: place.name, detail: place.online ? null : "Offline. Reviews wait until it is on." });

/** DAEX's computer menu, with the computers that have this repository. */
function TargetPicker({ target, repo, places, onChange }: { target: VerifyMachineTarget; repo: string; places: VerifyPlaces; onChange: (target: VerifyMachineTarget) => void }) {
  const list = places.of(repo);
  const machines: DraftMachineOption[] = list.map(placeOption);
  const saved = target.kind === "own_machine" ? target.machineKey : CLOUD_ID;
  // The saved one is still named when the project has left it.
  if (target.kind === "own_machine" && !list.some((place) => place.machineKey === saved)) {
    machines.unshift({ id: saved, name: places.nameOf(saved), unavailableReason: places.known ? "This project isn't on that computer." : null });
  }
  machines.push({
    id: CLOUD_ID, name: BRAND.CLOUD_NAME, kind: "cloud", cloudProvider: "cloud", separatorBefore: true,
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
      tooltipDescription="Reviews of this repository run there."
      onChange={(id) => onChange(id === CLOUD_ID ? { kind: "cloud", shape: { kind: "linux", size: "small" } } : { kind: "own_machine", machineKey: id })}
    />
  );
}

const CLOUD_SHAPES: Array<[VerifyCloudShape["kind"], string]> = [["linux", "Linux"], ["full_vm", "Full VM"], ["mac", "Mac"]];

/** Which DAEX Cloud computer, when one is picked. */
function CloudSize({ target, onChange }: { target: VerifyMachineTarget; onChange: (target: VerifyMachineTarget) => void }) {
  const cloud = target.kind === "cloud";
  const account = useCloudAccount(cloud);
  if (!cloud) return null;
  const { shape } = target;
  const pick = (next: VerifyCloudShape) => onChange({ kind: "cloud", shape: next });
  return (
    <div className="vf-cloud-size">
      {VERIFY_CLOUD_COMPUTERS ? null : <p className="vf-note" data-tone="warn">{BRAND.VERIFY_TAB_LABEL} can't run on {BRAND.CLOUD_NAME} yet. Pick one of your own computers.</p>}
      <div className="kit-seg" data-case="sentence" role="radiogroup" aria-label="Kind of computer" onKeyDown={onRadioKeys}>
        {CLOUD_SHAPES.map(([kind, label]) => <button key={kind} type="button" role="radio" aria-checked={shape.kind === kind} tabIndex={shape.kind === kind ? 0 : -1} onClick={() => pick(kind === "linux" ? { kind, size: "small" } : { kind })}>{label}</button>)}
      </div>
      {shape.kind === "linux" ? <ScoutCloudSizePick account={account} sizeId={shape.size} onChoose={(size: CloudSizeId) => pick({ kind: "linux", size })} /> : null}
    </div>
  );
}

/** Files that need another computer, such as an iPhone app that needs a Mac. The first match wins. */
function PathMachines({ entries, fallback, repo, places, onChange }: { entries: readonly VerifyPathMachine[]; fallback: VerifyMachineTarget; repo: string; places: VerifyPlaces; onChange: (next: VerifyPathMachine[]) => Promise<boolean> }) {
  const [adding, setAdding] = useState(false);
  // From the newest list: two rows can be saved in one go, as the page closes.
  const replace = (index: number, change: Partial<VerifyPathMachine> | null) => onChange((verifyConfigNow(repo)?.computeConfig.pathBasedMachines ?? entries).flatMap((entry, at) => (at === index ? (change ? [{ ...entry, ...change }] : []) : [entry])));
  return (
    <Group
      title="Other computers for some files"
      hint="Such as a Mac for apps/ios/**."
      aside={adding ? null : <button type="button" className="kit-btn" data-size="sm" onClick={() => setAdding(true)}><Plus size={12} aria-hidden />Add</button>}
    >
      {entries.length || adding ? (
        <div className="kit-panel vf-paths">
          {entries.map((entry, index) => (
            <div key={index} className="vf-path">
              <ListField id={`vf-path-${index}`} label="Files" placeholder="apps/ios/**" value={entry.paths} onSave={(paths) => replace(index, paths.length ? { paths } : null)} />
              <TargetPicker target={entry.target} repo={repo} places={places} onChange={(target) => void replace(index, { target })} />
              <button type="button" className="kit-icon-btn" aria-label={`Remove ${entry.paths.join(", ")}`} title="Remove" onClick={() => replace(index, null)}><Trash size={13} aria-hidden /></button>
              <CloudSize target={entry.target} onChange={(target) => void replace(index, { target })} />
            </div>
          ))}
          {adding ? <NewPath fallback={fallback} repo={repo} places={places} onDone={(entry) => { setAdding(false); if (entry) void onChange([...entries, entry]); }} /> : null}
        </div>
      ) : null}
    </Group>
  );
}

function NewPath({ fallback, repo, places, onDone }: { fallback: VerifyMachineTarget; repo: string; places: VerifyPlaces; onDone: (entry: VerifyPathMachine | null) => void }) {
  const [text, setText] = useState("");
  const [target, setTarget] = useState(fallback);
  const paths = [...new Set(text.split(",").map((path) => path.trim()).filter(Boolean))];
  return (
    <form className="vf-path" onSubmit={(event) => { event.preventDefault(); if (paths.length) onDone({ paths, target }); }}>
      <div className="vf-field"><label htmlFor="vf-path-new">Files</label><input id="vf-path-new" autoFocus className="kit-input vf-mono" value={text} placeholder="apps/ios/**" spellCheck={false} autoComplete="off" onChange={(event) => setText(event.target.value)} onKeyDown={(event) => { if (event.key === "Escape") onDone(null); }} /></div>
      <TargetPicker target={target} repo={repo} places={places} onChange={setTarget} />
      <span className="vf-path-end"><button type="submit" className="kit-btn kit-btn-primary" data-size="sm" disabled={!paths.length}>Add</button><button type="button" className="kit-btn kit-btn-ghost" data-size="sm" onClick={() => onDone(null)}>Cancel</button></span>
    </form>
  );
}
