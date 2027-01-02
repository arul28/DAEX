import { useState } from "react";
import { Coins, Plus, Trash } from "@phosphor-icons/react";
import { BRAND } from "../../../shared/brand";
import { cloudShapeOfSizeId, isCloudTierId } from "../../../shared/cloudTiers";
import { VERIFY_LIMITS, type VerifyCloudRates, type VerifyCloudShape, type VerifyMachineTarget, type VerifyPathMachine } from "../../../shared/verify/verifyTypes";
import { verifyConfigNow } from "../../state/verifyHomeStore";
import { ModernRow, ModernRows, SettingsNumber } from "../settings/primitives";
import { Group, ListField, type VerifySettingsProps } from "./VerifyRepoConfig";
import { CloudSize, ModelSelectControl, TargetPicker } from "./verifyPickers";
import type { VerifyPlaces } from "./verifyPlaces";

export function VerifyComputeSettings(props: VerifySettingsProps) {
  const { summary, config, save, home, places, pin } = props;
  const { target, pathBasedMachines, timeCapMinutes, maxConcurrentRuns, monthlyCreditCap } = config.computeConfig;
  const set = (computeConfig: Partial<typeof config.computeConfig>) => save({ computeConfig });

  return (
    <>
      <Estimate target={target} minutes={timeCapMinutes} rates={home.cloudRates} extra={pathBasedMachines.some((entry) => entry.target.kind === "cloud")} />
      <Group title="AI model" hint="Uses your own AI plan or key on that computer.">
        <ModernRows>
          <ModernRow title="Model">
            <ModelSelectControl modelConfig={config.modelConfig} pin={pin} onChange={(modelConfig) => void save({ modelConfig })} />
          </ModernRow>
        </ModernRows>
      </Group>
      <Group title="Computer" hint="Where reviews run. The repository must be available there.">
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

// ── cost estimate ──────────────────────────────────────────────────

const rateOf = (shape: VerifyCloudShape, rates: VerifyCloudRates): number => {
  if (shape.kind !== "linux") return rates[shape.kind];
  if (isCloudTierId(shape.size)) return rates[shape.size];
  const { type, memoryGb } = cloudShapeOfSizeId(shape.size);
  return type === "vm" ? (memoryGb > 8 ? rates.xlarge : rates.large) : memoryGb > 4 ? rates.medium : rates.small;
};

/** The maximum credits one review can consume at its time cap. */
function Estimate({ target, minutes, rates, extra }: { target: VerifyMachineTarget; minutes: number; rates: VerifyCloudRates; extra: boolean }) {
  const most = target.kind === "cloud" ? (rateOf(target.shape, rates) * minutes) / 60 : 0;
  const shown = most === 0 ? "0" : `up to ${most < 1 ? most.toFixed(1) : Math.ceil(most).toLocaleString("en-US")}`;
  return (
    <div className="kit-panel vf-estimate">
      <Coins size={20} weight="duotone" aria-hidden />
      <div>
        <b>Estimated credits per PR: <span className="kit-num" data-face="ui">{shown}</span></b>
        <span>{target.kind === "cloud" ? `${rateOf(target.shape, rates)} credits an hour, for ${minutes} minutes at most.` : extra ? "Your own computers use none. Path rules below can use Cloud credits." : "Your own computers use none."}</span>
      </div>
    </div>
  );
}

/** Files that need another computer, such as an iOS app that needs a Mac. The first match wins. */
function PathMachines({ entries, fallback, repo, places, onChange }: { entries: readonly VerifyPathMachine[]; fallback: VerifyMachineTarget; repo: string; places: VerifyPlaces; onChange: (next: VerifyPathMachine[]) => Promise<boolean> }) {
  const [adding, setAdding] = useState(false);
  const replace = (index: number, change: Partial<VerifyPathMachine> | null) => onChange((verifyConfigNow(repo)?.computeConfig.pathBasedMachines ?? entries).flatMap((entry, at) => (at === index ? (change ? [{ ...entry, ...change }] : []) : [entry])));
  return (
    <Group
      title="Other computers for specific files"
      hint="For example, route apps/ios/** to a Mac."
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
