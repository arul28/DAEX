import { useState } from "react";
import { CaretRight, ShieldWarning } from "@phosphor-icons/react";
import type { VerifyForkPolicy } from "../../../shared/verify/verifyTypes";
import { GITHUB_APP_INSTALL_URL } from "../../../shared/github/githubAppIdentity";
import { openExternalUrl } from "../../lib/openExternal";
import { ModernRow, ModernRows, SettingsSegmented, SettingsSelect, SettingsToggle } from "../settings/primitives";
import { Group, ListField, type VerifySettingsProps } from "./VerifyRepoConfig";
import { onRadioKeys } from "./verifyParts";
import { VERIFY_TRIGGER_OPTIONS } from "./verifyPickers";
import { PROOF_MODE_OPTIONS, hasBootableAppRecipe, proofModeConfigChange, readVerifyProofMode, type VerifyProofMode } from "./verifyProofMode";

const SWITCHES = [
  { key: "cancelStaleOnPush", title: "Cancel the old run if new commits are pushed" },
  { key: "incrementalDeltaOnPush", title: "On new commits, only re-check what changed", hint: "Bugs found earlier are tested again." },
  { key: "autoResolveFixedThreads", title: "Resolve a comment once its bug is fixed" },
  { key: "singleUpdatingSummary", title: "Keep one updated summary comment", hint: "Instead of a new one each time." },
  { key: "commentOnCleanPr", title: "Comment even when no bugs are found" },
] as const;

const FORKS: Array<{ value: VerifyForkPolicy; label: string }> = [
  { value: "skip", label: "Skip forks" },
  { value: "code_only_no_secrets", label: "Read the code only, no secrets" },
  { value: "maintainer_trigger", label: "Wait for “@daex verify”" },
];

const PROOF_SEGMENTS: Array<{ value: VerifyProofMode; label: string }> = [
  { value: "auto", label: "Auto" },
  { value: "always", label: "Always" },
  { value: "code_only", label: "Code only" },
];

export function VerifyRulesSettings({ summary, config, save }: VerifySettingsProps) {
  const { filters } = config;
  const set = (change: Partial<typeof filters>) => save({ filters: change });
  const needsChecks = summary.lastRun?.publish?.checksPermissionMissing === true;
  const proofMode = readVerifyProofMode(config, summary.repo);
  const baseProofHint = PROOF_MODE_OPTIONS.find((option) => option.id === proofMode)?.text;
  const proofHint = proofMode === "always" && !hasBootableAppRecipe(config.environmentConfig.bootRecipe)
    ? `${baseProofHint ?? ""} Requires a start command and port under Snapshot & secrets.`
    : baseProofHint;
  const used = [filters.targetBranches, filters.branches, filters.labels, filters.authors, filters.pathInclude, filters.pathExclude].filter((list) => list.length).length
    + Number(!filters.ignoreDrafts) + Number(!filters.ignoreBots) + Number(filters.forkPolicy !== "skip");
  const [open, setOpen] = useState(false);

  return (
    <>
      <Group title="When to check">
        <div className="vf-choices" role="radiogroup" aria-label="When to check" onKeyDown={onRadioKeys}>
          {VERIFY_TRIGGER_OPTIONS.map(({ id, title, text, icon: Glyph }) => (
            <button
              key={id}
              type="button"
              role="radio"
              aria-checked={config.trigger === id}
              tabIndex={config.trigger === id ? 0 : -1}
              onClick={() => {
                if (config.trigger !== id) {
                  void save(id === "every_pr" && filters.ignoreDrafts ? { trigger: id, filters: { ignoreDrafts: false } } : { trigger: id });
                }
              }}
            >
              <Glyph size={18} weight={config.trigger === id ? "fill" : "regular"} aria-hidden /><b>{title}</b><span>{text}</span>
            </button>
          ))}
        </div>
      </Group>

      <Group title="What to report">
        <ModernRows>
          <ModernRow
            title="Visual proof mode"
            hint={proofHint}
            control={(
              <SettingsSegmented
                ariaLabel="Visual proof mode"
                value={proofMode}
                options={PROOF_SEGMENTS}
                onChange={(next) => void save(proofModeConfigChange(next, config.environmentConfig))}
              />
            )}
          />
          <ModernRow
            title="Findings to post"
            hint={config.proofPolicy === "proven_only" ? "Only bugs proven by a failing test." : "Proven bugs plus findings confirmed by static code analysis."}
            control={<SettingsSegmented ariaLabel="Findings to post" value={config.proofPolicy} options={[{ value: "proven_and_verified", label: "Proven + confirmed" }, { value: "proven_only", label: "Proven only" }]} onChange={(proofPolicy) => void save({ proofPolicy })} />}
          />
          <ModernRow
            title="GitHub check"
            hint={config.checkRunMode === "blocking" ? "Any reported bug fails the check. Require the check on GitHub to block merges." : "The check reports findings without failing merges."}
            control={(
              <>
                {needsChecks ? <button type="button" className="vf-permit" onClick={() => openExternalUrl(GITHUB_APP_INSTALL_URL)}><ShieldWarning size={13} weight="fill" aria-hidden />Allow checks on GitHub</button> : null}
                <SettingsSegmented ariaLabel="GitHub check" value={config.checkRunMode} options={[{ value: "advisory", label: "Advisory" }, { value: "blocking", label: "Block merge" }]} onChange={(checkRunMode) => void save({ checkRunMode })} />
              </>
            )}
          />
        </ModernRows>
      </Group>

      <Group title="New commits and comments">
        <ModernRows>
          {SWITCHES.map((entry) => (
            <ModernRow key={entry.key} title={entry.title} hint={"hint" in entry ? entry.hint : undefined} control={<span className="vf-toggle"><SettingsToggle checked={config[entry.key]} label={entry.title} onChange={(value) => void save({ [entry.key]: value })} /></span>} />
          ))}
        </ModernRows>
      </Group>

      <div className="vf-more" data-open={open || undefined}>
        <button type="button" aria-expanded={open} aria-controls="vf-filters" onClick={() => setOpen(!open)}>
          <CaretRight size={12} weight="bold" aria-hidden />Advanced filters<span>{used ? `${used} changed` : "Forks, drafts, branches, files"}</span>
        </button>
        {open ? (
          <div id="vf-filters">
            <ModernRows>
              <ModernRow title="Pull requests from forks" hint="Code from a fork is never executed, only read." control={<SettingsSelect ariaLabel="Pull requests from forks" value={filters.forkPolicy} options={FORKS} onChange={(forkPolicy) => set({ forkPolicy })} />} />
              <ModernRow title="Skip drafts" hint={config.trigger === "ready_for_review" ? "“Ready for review” always skips drafts." : undefined} control={<span className="vf-toggle"><SettingsToggle checked={filters.ignoreDrafts || config.trigger === "ready_for_review"} disabled={config.trigger === "ready_for_review"} label="Skip drafts" onChange={(ignoreDrafts) => set({ ignoreDrafts })} /></span>} />
              <ModernRow title="Skip pull requests from bots" control={<span className="vf-toggle"><SettingsToggle checked={filters.ignoreBots} label="Skip pull requests from bots" onChange={(ignoreBots) => set({ ignoreBots })} /></span>} />
            </ModernRows>
            <div className="vf-fields">
              <ListField id="vf-target" label="Only into these branches" placeholder="main, release/*" value={filters.targetBranches} onSave={(targetBranches) => set({ targetBranches })} />
              <ListField id="vf-head" label="Only from these branches" placeholder="feature/*" value={filters.branches} onSave={(branches) => set({ branches })} />
              <ListField id="vf-labels" label="Only with one of these labels" placeholder="needs-check" value={filters.labels} onSave={(labels) => set({ labels })} />
              <ListField id="vf-authors" label="Only by these people" placeholder="GitHub usernames" value={filters.authors} onSave={(authors) => set({ authors })} />
              <ListField id="vf-include" label="Only these files" placeholder="src/**" value={filters.pathInclude} onSave={(pathInclude) => set({ pathInclude })} />
              <ListField id="vf-exclude" label="Never these files" placeholder="docs/**, *.md" value={filters.pathExclude} onSave={(pathExclude) => set({ pathExclude })} />
            </div>
          </div>
        ) : null}
      </div>
    </>
  );
}
