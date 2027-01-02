import { useState } from "react";
import { CaretRight, ChatCircleDots, GitPullRequest, Megaphone, ShieldWarning } from "@phosphor-icons/react";
import type { VerifyForkPolicy, VerifyTriggerPreset } from "../../../shared/verify/verifyTypes";
import { GITHUB_APP_INSTALL_URL } from "../../../shared/github/githubAppIdentity";
import { openExternalUrl } from "../../lib/openExternal";
import { ModernRow, ModernRows, SettingsSegmented, SettingsSelect, SettingsToggle } from "../settings/primitives";
import { Group, ListField, type VerifySettingsProps } from "./VerifyRepoConfig";
import { onRadioKeys } from "./verifyParts";

const TRIGGERS: Array<{ id: VerifyTriggerPreset; title: string; text: string; icon: typeof GitPullRequest }> = [
  { id: "ready_for_review", title: "Ready for review", text: "When a pull request leaves draft, and on new commits.", icon: Megaphone },
  { id: "every_pr", title: "Every PR", text: "As soon as it opens, and on new commits.", icon: GitPullRequest },
  { id: "manual_only", title: "Only when asked", text: "Write “@daex verify” on GitHub, or start it here.", icon: ChatCircleDots },
];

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

export function VerifyRulesSettings({ summary, config, save }: VerifySettingsProps) {
  const { filters } = config;
  const set = (change: Partial<typeof filters>) => save({ filters: change });
  const needsChecks = summary.lastRun?.publish?.checksPermissionMissing === true;
  const used = [filters.targetBranches, filters.branches, filters.labels, filters.authors, filters.pathInclude, filters.pathExclude].filter((list) => list.length).length
    + Number(!filters.ignoreDrafts) + Number(!filters.ignoreBots) + Number(filters.forkPolicy !== "skip");
  const [open, setOpen] = useState(false);
  return (
    <>
      <Group title="When to check">
        <div className="vf-choices" role="radiogroup" aria-label="When to check" onKeyDown={onRadioKeys}>
          {TRIGGERS.map(({ id, title, text, icon: Glyph }) => (
            <button key={id} type="button" role="radio" aria-checked={config.trigger === id} tabIndex={config.trigger === id ? 0 : -1} onClick={() => { if (config.trigger !== id) void save({ trigger: id }); }}>
              <Glyph size={18} weight={config.trigger === id ? "fill" : "regular"} aria-hidden /><b>{title}</b><span>{text}</span>
            </button>
          ))}
        </div>
      </Group>
      <Group title="What to report">
        <ModernRows>
          <ModernRow
            title="Bugs to post"
            hint={config.proofPolicy === "proven_only" ? "Only bugs that a test shows." : "Also bugs confirmed by reading the code."}
            control={<SettingsSegmented ariaLabel="Bugs to post" value={config.proofPolicy} options={[{ value: "proven_and_verified", label: "Proven + verified" }, { value: "proven_only", label: "Proven only" }]} onChange={(proofPolicy) => void save({ proofPolicy })} />}
          />
          <ModernRow
            title="GitHub check"
            hint={config.checkRunMode === "blocking" ? "Any bug it reports fails the check. Require the check on GitHub to stop the merge." : "The check reports bugs but never fails."}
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
            <ModernRow key={entry.key} title={entry.title} hint={"hint" in entry ? entry.hint : undefined} control={<SettingsToggle checked={config[entry.key]} label={entry.title} onChange={(value) => void save({ [entry.key]: value })} />} />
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
              <ModernRow title="Pull requests from forks" hint="Code from a fork is never run, only read." control={<SettingsSelect ariaLabel="Pull requests from forks" value={filters.forkPolicy} options={FORKS} onChange={(forkPolicy) => set({ forkPolicy })} />} />
              <ModernRow title="Skip drafts" hint={config.trigger === "ready_for_review" ? "“Ready for review” always skips them." : undefined} control={<SettingsToggle checked={filters.ignoreDrafts || config.trigger === "ready_for_review"} disabled={config.trigger === "ready_for_review"} label="Skip drafts" onChange={(ignoreDrafts) => set({ ignoreDrafts })} />} />
              <ModernRow title="Skip pull requests from bots" control={<SettingsToggle checked={filters.ignoreBots} label="Skip pull requests from bots" onChange={(ignoreBots) => set({ ignoreBots })} />} />
            </ModernRows>
            <div className="vf-fields">
              <ListField id="vf-target" label="Only into these branches" placeholder="main, release/*" value={filters.targetBranches} onSave={(targetBranches) => set({ targetBranches })} />
              <ListField id="vf-head" label="Only from these branches" placeholder="feature/*" value={filters.branches} onSave={(branches) => set({ branches })} />
              <ListField id="vf-labels" label="Only with one of these labels" placeholder="needs-check" value={filters.labels} onSave={(labels) => set({ labels })} />
              <ListField id="vf-authors" label="Only by these people" placeholder="GitHub names" value={filters.authors} onSave={(authors) => set({ authors })} />
              <ListField id="vf-include" label="Only these files" placeholder="src/**" value={filters.pathInclude} onSave={(pathInclude) => set({ pathInclude })} />
              <ListField id="vf-exclude" label="Never these files" placeholder="docs/**, *.md" value={filters.pathExclude} onSave={(pathExclude) => set({ pathExclude })} />
            </div>
          </div>
        ) : null}
      </div>
    </>
  );
}
