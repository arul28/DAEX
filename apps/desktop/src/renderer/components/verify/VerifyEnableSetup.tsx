import { useEffect, useRef, useState } from "react";
import { CaretLeft, CircleNotch, LockSimple } from "@phosphor-icons/react";
import { BRAND } from "../../../shared/brand";
import type { ModelConfig } from "../../../shared/types";
import { VERIFY_CLOUD_COMPUTERS } from "../../../shared/verify/verifyPolicy";
import type { VerifyAvailableRepo, VerifyMachineTarget, VerifyTriggerPreset } from "../../../shared/verify/verifyTypes";
import { enableVerify } from "./verifyActions";
import { VerifyRepoAvatar, onRadioKeys, useMounted } from "./verifyParts";
import { CloudSize, ModelSelectControl, ProofModeChoices, TargetPicker, VERIFY_TRIGGER_OPTIONS, pickRecommendedVerifyModel, useModelsOf } from "./verifyPickers";
import type { VerifyPlaces } from "./verifyPlaces";
import type { VerifyProofMode } from "./verifyProofMode";

/**
 * Explicit 1-step setup form shown before enabling Verify on a repository.
 * Every default (machine, model, visual proof mode, trigger) is visible and
 * editable upfront — zero silent guessing behind the user's back.
 */
export function VerifyEnableSetup({
  entry,
  places,
  onBack,
  onCancel,
  onBusyChange,
  onEnabled,
}: {
  entry: VerifyAvailableRepo;
  places: VerifyPlaces;
  /** Shown when transitioning inline inside the Add Repo dialog. */
  onBack?: () => void;
  onCancel?: () => void;
  onBusyChange?: (busy: boolean) => void;
  onEnabled: () => void;
}) {
  const mounted = useMounted();
  const repoPlaces = places.of(entry.repo);
  const defaultPlace = repoPlaces[0] ?? null;
  const userPickedTarget = useRef(false);
  const [target, setTarget] = useState<VerifyMachineTarget>(() =>
    defaultPlace ? { kind: "own_machine", machineKey: defaultPlace.machineKey } : { kind: "cloud", shape: { kind: "linux", size: "small" } },
  );
  // If account project copies finish loading after the dialog opens, adopt the detected computer unless the user picked manually.
  const defaultMachineKey = defaultPlace?.machineKey ?? null;
  useEffect(() => {
    if (!userPickedTarget.current && defaultMachineKey) {
      setTarget({ kind: "own_machine", machineKey: defaultMachineKey });
    }
  }, [defaultMachineKey]);

  const userPickedModel = useRef(false);
  const modelTargetKey = useRef<string | null>(null);
  const [modelConfig, setModelConfig] = useState<ModelConfig | null>(null);
  const [proofMode, setProofMode] = useState<VerifyProofMode>("auto");
  const [trigger, setTrigger] = useState<VerifyTriggerPreset>("ready_for_review");
  const [busy, setBusy] = useState(false);

  const selectedPlace = target.kind === "own_machine"
    ? repoPlaces.find((place) => place.machineKey === target.machineKey) ?? null
    : null;
  const pin = selectedPlace?.pin ?? null;
  const pinKey = pin?.key ?? null;
  const targetKey = target.kind === "own_machine" ? target.machineKey : "cloud";
  const cloudBlocked = target.kind === "cloud" && !VERIFY_CLOUD_COMPUTERS;

  // Explicitly pre-select a fast, accurate recommended model (e.g. Sonnet 5.6 High or Gemini 4 Neon Medium)
  // once the selected computer's available models load, and revalidate any manual pick when switching computers.
  const models = useModelsOf(pin);
  const waitingForModels = pinKey !== null && models.state === "loading";
  useEffect(() => {
    if (!pinKey || models.state === "failed") {
      if (modelTargetKey.current !== targetKey) {
        modelTargetKey.current = targetKey;
        userPickedModel.current = false;
        setModelConfig(null);
      }
      return;
    }
    if (models.state !== "ready") return;
    if (userPickedModel.current) {
      if (modelTargetKey.current === targetKey) return;
      modelTargetKey.current = targetKey;
      setModelConfig((current) => {
        if (current && models.ids.includes(current.modelId)) return current;
        userPickedModel.current = false;
        return pickRecommendedVerifyModel(models.ids);
      });
      return;
    }
    modelTargetKey.current = targetKey;
    setModelConfig(pickRecommendedVerifyModel(models.ids));
  }, [models.ids, models.state, pinKey, targetKey]);

  const chooseModel = (next: ModelConfig | null) => {
    userPickedModel.current = true;
    modelTargetKey.current = targetKey;
    setModelConfig(next);
  };

  const chooseTarget = (next: VerifyMachineTarget) => {
    userPickedTarget.current = true;
    setTarget(next);
  };

  const confirm = async () => {
    if (busy || cloudBlocked || waitingForModels) return;
    setBusy(true);
    onBusyChange?.(true);
    const done = await enableVerify(entry.repo, { target, modelConfig, trigger, proofMode }, pin);
    if (!mounted.current) return;
    setBusy(false);
    onBusyChange?.(false);
    if (done) onEnabled();
  };

  return (
    <div className="vf-setup">
      {onBack ? (
        <button type="button" className="vf-back vf-setup-back" disabled={busy} onClick={onBack}>
          <CaretLeft size={12} weight="bold" aria-hidden />Back to repositories
        </button>
      ) : null}

      <div className="vf-setup-repo">
        <VerifyRepoAvatar repo={entry.repo} size={28} />
        <div className="vf-setup-repo-meta">
          <b>
            <span className="vf-cut" title={entry.repo}>{entry.repo}</span>
            {entry.private ? <LockSimple size={11} aria-label="Private" /> : null}
          </b>
          <span>Confirm computer, model, visual proof, and trigger before enabling.</span>
        </div>
      </div>

      <div className="vf-setup-fields">
        <div className="vf-setup-pair">
          <section className="vf-setup-section">
            <div className="vf-setup-label">
              <h3>Where it runs</h3>
            </div>
            <div className="vf-setup-control">
              <TargetPicker target={target} repo={entry.repo} places={places} onChange={chooseTarget} />
            </div>
          </section>

          <section className="vf-setup-section">
            <div className="vf-setup-label">
              <h3>AI model</h3>
            </div>
            <div className="vf-setup-control">
              <ModelSelectControl modelConfig={modelConfig} pin={pin} models={models} onChange={chooseModel} compact />
            </div>
          </section>
        </div>

        {target.kind === "cloud" ? (
          <div className="vf-setup-cloud">
            <CloudSize target={target} onChange={chooseTarget} />
          </div>
        ) : null}

        <section className="vf-setup-section">
          <div className="vf-setup-label">
            <h3>Visual proof mode</h3>
          </div>
          <ProofModeChoices value={proofMode} onChange={setProofMode} compact />
        </section>

        <section className="vf-setup-section">
          <div className="vf-setup-label">
            <h3>When it runs</h3>
          </div>
          <div className="vf-trigger-pills" role="radiogroup" aria-label="When it runs" onKeyDown={onRadioKeys}>
            {VERIFY_TRIGGER_OPTIONS.map((option) => {
              const checked = trigger === option.id;
              return (
                <button
                  key={option.id}
                  type="button"
                  role="radio"
                  aria-checked={checked}
                  tabIndex={checked ? 0 : -1}
                  onClick={() => setTrigger(option.id)}
                >
                  {option.shortLabel}
                </button>
              );
            })}
          </div>
        </section>
      </div>

      <footer className="vf-setup-footer">
        {onCancel ? <button type="button" className="kit-btn" disabled={busy} onClick={onCancel}>Cancel</button> : null}
        <button type="button" className="kit-btn kit-btn-primary" disabled={busy || cloudBlocked || waitingForModels} onClick={() => void confirm()}>
          {busy || waitingForModels ? <CircleNotch size={13} className="animate-spin" aria-hidden /> : null}
          {busy ? "Turning on…" : waitingForModels ? "Loading models…" : `Turn on ${BRAND.VERIFY_TAB_LABEL}`}
        </button>
      </footer>
    </div>
  );
}
