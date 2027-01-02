import { useEffect, useRef, useState, type ReactNode } from "react";
import {
  ArrowClockwise,
  ArrowRight,
  ArrowSquareOut,
  CaretDown,
  CaretRight,
  ChatCircle,
  Check,
  CheckCircle,
  Cloud,
  Desktop,
  FileText,
  FolderSimple,
  GitBranch,
  GitCommit,
  GithubLogo,
  Lightning,
  LockSimple,
  Minus,
  Prohibit,
  ShieldCheck,
  Warning,
} from "@phosphor-icons/react";
import { BRAND } from "../../../../shared/brand";
import { DELETED_LANE_KEEP_DAYS } from "../../../../shared/laneCleanup";
import { legacyLaneIconEmoji } from "../../../../shared/laneEmoji";
import { subagentKeepsParentBusy } from "../../../../shared/sessionSpawnNesting";
import type { LaneDeleteBranchInfo, TerminalSessionSummary } from "../../../../shared/types";
import { openExternalUrl } from "../../../lib/openExternal";
import { primarySessionLabel } from "../../../lib/sessions";
import { canonicalInputFromSummary, sessionStatusBucket } from "../../../lib/terminalAttention";
import { borrowedRunnersWarningForCloudInstances, borrowedRunnersWarningForLanes, useBorrowedWarning } from "../../cloudLane/cloudRunnerDeleteNotice";
import { ToolLogo } from "../../terminals/ToolLogos";
import { MenuSettingsFooter } from "../../ui/MenuSettingsFooter";
import { Banner } from "../../ui/notice/Banner";
import { BranchIcon } from "../../ui/vcsIcons";
import { toneText } from "../laneDesignTokens";
import {
  branchName,
  remoteHostDisplayName,
  type LaneDeleteBlocker,
  type LaneDeleteChoice,
  type LaneDeletePlan,
  type LaneDeleteRiskReason,
  type LaneDeleteRow,
  type LeadLaneChat,
  type LeadLaneDetails,
} from "./laneDeletePlan";
import { laneVisibleChats } from "./laneDeleteTargets";
import "./laneDelete.css";

export const DELETED_LANES_SETTINGS = "Settings › Deleted & Archived";

export function DeletedLanesLink({ onBeforeNavigate }: { onBeforeNavigate: () => void }) {
  return (
    <MenuSettingsFooter
      variant="inline"
      entryId="storage.recentlyDeleted"
      label={DELETED_LANES_SETTINGS}
      onBeforeNavigate={onBeforeNavigate}
      fallback={DELETED_LANES_SETTINGS}
    />
  );
}

const FILES_SHOWN = 25;
const LEAD_CHATS_SHOWN = 8;
const SINGLE_LANE_CHATS_SHOWN = 5;

const isLane = (row: LaneDeleteRow): boolean => row.target.place.kind !== "chats";
const hasLane = (row: LaneDeleteRow): boolean => isLane(row) && !(row.target.place.kind === "cloud" && !row.target.place.hasLane);

/** Scrolls a blocked/failed lane row into view and focuses its first actionable control. */
export function jumpToLaneDeleteBlocker(key: string): void {
  if (typeof document === "undefined") return;
  const rows = document.querySelectorAll<HTMLElement>("[data-lane-delete-row]");
  let target: HTMLElement | null = null;
  for (const node of rows) {
    if (node.dataset.laneDeleteRow === key) {
      target = node;
      break;
    }
  }
  if (!target) return;
  target.scrollIntoView({ behavior: "smooth", block: "center" });
  target.dataset.highlight = "true";
  window.setTimeout(() => {
    if (target?.isConnected && target.dataset.highlight === "true") {
      delete target.dataset.highlight;
    }
  }, 1300);
  const focusable = target.querySelector<HTMLElement>(
    ".lane-del-notice button:not(:disabled), input:not(:disabled), button:not(:disabled)",
  );
  focusable?.focus({ preventScroll: true });
}

/** Decorative checkmark box for buttons that already provide accessible state (e.g. Select all with aria-pressed). */
function DeleteCheckGlyph({
  checked,
  indeterminate = false,
  disabled = false,
  tone = "crit",
}: {
  checked: boolean;
  indeterminate?: boolean;
  disabled?: boolean;
  tone?: "crit" | "accent";
}) {
  return (
    <span
      className="lane-del-chk"
      data-checked={checked ? "true" : undefined}
      data-indeterminate={indeterminate ? "true" : undefined}
      data-disabled={disabled ? "true" : undefined}
      data-tone={tone}
      aria-hidden="true"
    >
      {checked ? <Check size={11} weight="bold" aria-hidden /> : indeterminate ? <Minus size={11} weight="bold" aria-hidden /> : null}
    </span>
  );
}

/** Crisp custom checkbox shared across all delete controls. */
function DeleteCheck({
  checked,
  indeterminate = false,
  disabled = false,
  tone = "crit",
  ariaLabel,
  onChange,
}: {
  checked: boolean;
  indeterminate?: boolean;
  disabled?: boolean;
  tone?: "crit" | "accent";
  ariaLabel?: string;
  onChange: (checked: boolean) => void;
}) {
  return (
    <span
      className="lane-del-chk"
      data-checked={checked ? "true" : undefined}
      data-indeterminate={indeterminate ? "true" : undefined}
      data-disabled={disabled ? "true" : undefined}
      data-tone={tone}
    >
      <input
        type="checkbox"
        className="lane-del-chk-input"
        checked={checked}
        disabled={disabled}
        aria-label={ariaLabel}
        ref={(node) => { if (node) node.indeterminate = indeterminate; }}
        onChange={(event) => onChange(event.target.checked)}
      />
      {checked ? <Check size={11} weight="bold" aria-hidden /> : indeterminate ? <Minus size={11} weight="bold" aria-hidden /> : null}
    </span>
  );
}

/** Builds effective branch entries for a local lane (works on both new hosts with `relatedBranches` and legacy hosts). */
function effectiveBranchesForRow(row: LaneDeleteRow): readonly LaneDeleteBranchInfo[] {
  const related = row.work?.relatedBranches;
  if (related && related.length > 0) return related;
  const name = branchName(row.target.branchRef);
  if (!name || row.target.place.kind === "chats") return [];
  const repoUrl = row.work?.repoGithubUrl ?? null;
  const existsRemote = row.work?.githubBranch ?? null;
  const githubUrl = repoUrl && existsRemote === true
    ? `${repoUrl}/tree/${name.split("/").map(encodeURIComponent).join("/")}`
    : null;
  const list: LaneDeleteBranchInfo[] = [];
  const checkedOut = row.work?.checkedOutBranchRef ? branchName(row.work.checkedOutBranchRef) : null;
  if (row.work?.branchMismatch && checkedOut && checkedOut !== name) {
    list.push({
      name: checkedOut,
      isCheckedOut: true,
      existsLocal: true,
      existsRemote: null,
      otherLaneNames: [],
    });
  }
  list.push({
    name,
    isLaneBranch: true,
    isCheckedOut: !row.work?.branchMismatch,
    existsLocal: row.target.place.kind === "local",
    existsRemote,
    otherLaneNames: [],
    ...(githubUrl ? { githubUrl } : {}),
  });
  return list;
}

function isBranchSelected(
  row: LaneDeleteRow,
  plan: LaneDeletePlan,
  branch: LaneDeleteBranchInfo,
  scope: "local" | "remote",
): boolean {
  if (branch.isLaneBranch) {
    return scope === "local" ? row.choices.localBranch.on : row.choices.githubBranch.on;
  }
  const extra = plan.extraBranches[row.target.key];
  return scope === "local" ? Boolean(extra?.local[branch.name]) : Boolean(extra?.remote[branch.name]);
}

function setBranchSelected(
  row: LaneDeleteRow,
  plan: LaneDeletePlan,
  branch: LaneDeleteBranchInfo,
  scope: "local" | "remote",
  on: boolean,
  scopedKey?: string,
): void {
  if (branch.isLaneBranch) {
    plan.setChoice(scope === "local" ? "localBranch" : "githubBranch", on, scopedKey);
  } else {
    plan.setExtraBranch(row.target.key, branch.name, scope, on);
  }
}

function branchUsageBadge(branch: LaneDeleteBranchInfo): ReactNode {
  if (branch.isProtected) {
    return <span className="lane-del-pill" data-tone="muted"><LockSimple size={10} />Protected</span>;
  }
  if (branch.otherLaneNames.length > 0) {
    const names = branch.otherLaneNames.length === 1
      ? branch.otherLaneNames[0]!
      : `${branch.otherLaneNames[0]} +${branch.otherLaneNames.length - 1}`;
    return (
      <span className="lane-del-pill" data-tone="warn" title={`Also used by ${branch.otherLaneNames.join(", ")}`}>
        <Warning size={10} weight="fill" />
        Used by {names}
      </span>
    );
  }
  if (branch.otherLanesUnchecked) {
    return (
      <span className="lane-del-pill" data-tone="warn" title="Could not check whether another worktree has this branch checked out">
        <Warning size={10} weight="fill" />
        Usage unverified
      </span>
    );
  }
  return <span className="lane-del-pill" data-tone="safe">Only this lane</span>;
}

/** Clear GitHub external link button for a branch when its GitHub URL is known. */
function OpenBranchOnGithubButton({ url, branch, compact = false }: { url: string; branch: string; compact?: boolean }) {
  return (
    <button
      type="button"
      className="lane-del-ext-btn"
      title={`Open ${branch} on GitHub`}
      aria-label={`Open ${branch} on GitHub`}
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        openExternalUrl(url);
      }}
    >
      <span>{compact ? "GitHub" : "Open on GitHub"}</span>
      <ArrowSquareOut size={12} aria-hidden />
    </button>
  );
}

/** Host-aware icon & copy for remote branch deletion (GitHub vs DAEX Cloudflare Artifacts vs other Git vs unpublished local). */
function remoteDeleteMeta(row: LaneDeleteRow): {
  isGithub: boolean;
  isLocalOnly: boolean;
  hostLabel: string | null;
  rowTitle: string;
  checkLabel: string;
  icon: ReactNode;
} {
  const kind = row.work?.remoteHostKind;
  if (kind === "local") {
    return {
      isGithub: false,
      isLocalOnly: true,
      hostLabel: null,
      rowTitle: "",
      checkLabel: "",
      icon: null,
    };
  }
  if (kind === "daex") {
    return {
      isGithub: false,
      isLocalOnly: false,
      hostLabel: BRAND.NAME,
      rowTitle: `Delete branch on ${BRAND.NAME}`,
      checkLabel: `Delete on ${BRAND.NAME}`,
      icon: <Cloud size={13} weight="duotone" aria-hidden />,
    };
  }
  if (kind === "other_git") {
    return {
      isGithub: false,
      isLocalOnly: false,
      hostLabel: "remote",
      rowTitle: "Delete remote branch",
      checkLabel: "Delete on remote",
      icon: <Cloud size={13} aria-hidden />,
    };
  }
  return {
    isGithub: true,
    isLocalOnly: false,
    hostLabel: "GitHub",
    rowTitle: "Delete branch on GitHub",
    checkLabel: "Delete on GitHub",
    icon: <GithubLogo size={13} weight="fill" aria-hidden />,
  };
}

/** Single-lane "What gets deleted" surface with Worktree folder + explicit branch rows + Select all. */
function SingleLaneDeleteTargets({
  row,
  plan,
  disabled,
  reclaimableLabel,
  onSwitchToArchive,
}: {
  row: LaneDeleteRow;
  plan: LaneDeletePlan;
  disabled: boolean;
  reclaimableLabel?: string | null;
  onSwitchToArchive?: () => void;
}) {
  const { target } = row;
  const isCloud = target.place.kind === "cloud" || target.place.kind === "gone";
  const branches = effectiveBranchesForRow(row);
  const openPrs = row.openPrs;
  const singleBranch = branches.length === 1 && !row.work?.branchMismatch ? branches[0]! : null;
  const remoteMeta = remoteDeleteMeta(row);

  // Select all toggles all non-protected, exclusively-used local + remote branches.
  const toggleableTargets: Array<{ branch: LaneDeleteBranchInfo; scope: "local" | "remote" }> = [];
  for (const branch of branches) {
    if (branch.isProtected || branch.otherLaneNames.length > 0 || branch.otherLanesUnchecked) continue;
    const localFixed = branch.isLaneBranch ? row.choices.localBranch.fixed != null : branch.existsLocal === false;
    if (!localFixed && target.place.kind === "local") {
      toggleableTargets.push({ branch, scope: "local" });
    }
    const remoteAvailable = !remoteMeta.isLocalOnly
      && (branch.isLaneBranch
        ? row.choices.githubBranch.fixed == null && (isCloud ? branch.existsRemote !== false : branch.existsRemote === true)
        : branch.existsRemote === true);
    if (remoteAvailable) {
      toggleableTargets.push({ branch, scope: "remote" });
    }
  }
  const allSelected = toggleableTargets.length > 0
    && toggleableTargets.every(({ branch, scope }) => isBranchSelected(row, plan, branch, scope));
  const someSelected = toggleableTargets.some(({ branch, scope }) => isBranchSelected(row, plan, branch, scope));

  const toggleAll = () => {
    const next = !allSelected;
    for (const { branch, scope } of toggleableTargets) {
      setBranchSelected(row, plan, branch, scope, next, target.key);
    }
  };

  const renderSingleBranchRows = (branch: LaneDeleteBranchInfo) => {
    const isLocalDisabled = disabled
      || branch.isProtected === true
      || (branch.isLaneBranch ? row.choices.localBranch.fixed != null : branch.existsLocal === false)
      || target.place.kind !== "local";
    const localChecked = isBranchSelected(row, plan, branch, "local");
    const remoteAvailable = !remoteMeta.isLocalOnly
      && !branch.isProtected
      && (branch.isLaneBranch
        ? row.choices.githubBranch.fixed == null && (isCloud ? branch.existsRemote !== false : branch.existsRemote === true)
        : branch.existsRemote === true);
    const remoteChecked = remoteAvailable && isBranchSelected(row, plan, branch, "remote");
    const branchPrs = openPrs.filter((pr) => {
      const head = branchName(pr.headBranch);
      return head ? head === branch.name : (branch.isLaneBranch && !branchName(target.branchRef));
    });
    const prWarning = branchPrs.length > 0
      ? (branchPrs.length === 1 ? `Closes PR #${branchPrs[0]!.githubPrNumber}` : `Closes ${branchPrs.length} open PRs`)
      : null;

    return (
      <>
        {target.place.kind === "local" ? (
          <div
            className="lane-del-target-row"
            data-interactive={(!isLocalDisabled) || undefined}
            data-selected={localChecked || undefined}
            data-disabled={isLocalDisabled || undefined}
            onClick={() => {
              if (!isLocalDisabled) setBranchSelected(row, plan, branch, "local", !localChecked, target.key);
            }}
          >
            <span className="lane-del-rail" onClick={(event) => event.stopPropagation()}>
              {branch.isProtected ? (
                <LockSimple size={13} aria-hidden />
              ) : (
                <DeleteCheck
                  checked={localChecked}
                  disabled={isLocalDisabled}
                  ariaLabel={`Delete local branch ${branch.name}`}
                  onChange={(on) => setBranchSelected(row, plan, branch, "local", on, target.key)}
                />
              )}
            </span>
            <span className="lane-del-icon" data-tone={localChecked ? "crit" : undefined} aria-hidden>
              <BranchIcon size={15} />
            </span>
            <div className="lane-del-words">
              <div className="lane-del-title-line">
                <span className="lane-del-title">Local branch</span>
                {branchUsageBadge(branch)}
              </div>
              <span className="lane-del-sub lane-del-mono" title={branch.name}>
                {branch.name}{!remoteMeta.isLocalOnly && branch.existsRemote === false ? " · local only" : ""}
              </span>
            </div>
            {remoteMeta.isGithub && branch.githubUrl && !remoteAvailable ? (
              <div className="lane-del-row-controls" onClick={(event) => event.stopPropagation()}>
                <OpenBranchOnGithubButton url={branch.githubUrl} branch={branch.name} />
              </div>
            ) : null}
          </div>
        ) : null}

        {remoteAvailable ? (
          <div
            className="lane-del-target-row"
            data-interactive={(!disabled) || undefined}
            data-selected={remoteChecked || undefined}
            data-disabled={disabled || undefined}
            onClick={() => {
              if (!disabled) setBranchSelected(row, plan, branch, "remote", !remoteChecked, target.key);
            }}
          >
            <span className="lane-del-rail" onClick={(event) => event.stopPropagation()}>
              <DeleteCheck
                checked={remoteChecked}
                disabled={disabled}
                ariaLabel={`${remoteMeta.checkLabel} ${branch.name}`}
                onChange={(on) => setBranchSelected(row, plan, branch, "remote", on, target.key)}
              />
            </span>
            <span className="lane-del-icon" data-tone={remoteChecked ? "crit" : undefined} aria-hidden>
              {remoteMeta.isGithub ? <GithubLogo size={15} weight="fill" /> : <Cloud size={15} weight="duotone" />}
            </span>
            <div className="lane-del-words">
              <div className="lane-del-title-line">
                <span className="lane-del-title">{remoteMeta.rowTitle}</span>
                <span className="lane-del-pill" data-tone={remoteChecked ? "crit" : "muted"}>Permanent</span>
                {prWarning ? <span className="lane-del-pill" data-tone="warn">{prWarning}</span> : null}
              </div>
              <span className="lane-del-sub lane-del-mono" title={`origin/${branch.name}`}>
                origin/{branch.name}
              </span>
            </div>
            {remoteMeta.isGithub && branch.githubUrl ? (
              <div className="lane-del-row-controls" onClick={(event) => event.stopPropagation()}>
                <OpenBranchOnGithubButton url={branch.githubUrl} branch={branch.name} />
              </div>
            ) : null}
          </div>
        ) : null}
      </>
    );
  };

  return (
    <section className="lane-del-section" aria-label="What gets deleted">
      <div className="lane-del-bar">
        <h3 className="lane-del-bar-title">What gets deleted</h3>
        {toggleableTargets.length > 1 ? (
          <button
            type="button"
            className="lane-del-select-all"
            disabled={disabled}
            aria-pressed={allSelected}
            onClick={toggleAll}
          >
            <DeleteCheckGlyph
              checked={allSelected}
              indeterminate={someSelected && !allSelected}
              disabled={disabled}
            />
            {allSelected ? "Unselect all" : "Select all"}
          </button>
        ) : null}
      </div>

      <div className="lane-del-card">
        {/* Worktree folder / Cloud computer (always deleted; clean icon row, NO dead checkbox!) */}
        <div className="lane-del-target-row" data-selected="true">
          <span className="lane-del-rail" data-tone="crit" aria-hidden>
            <Check size={12} weight="bold" />
          </span>
          <span className="lane-del-icon" data-tone="crit" aria-hidden>
            {isCloud ? <Cloud size={15} weight="duotone" /> : <FolderSimple size={15} weight="duotone" />}
          </span>
          <div className="lane-del-words">
            <div className="lane-del-title-line">
              <span className="lane-del-title">
                {isCloud ? `${BRAND.CLOUD_NAME} computer & lane` : "Worktree folder"}
              </span>
              {reclaimableLabel ? <span className="lane-del-pill" data-tone="muted">{reclaimableLabel}</span> : null}
            </div>
            <span className={`lane-del-sub${target.worktreePath ? " lane-del-mono" : ""}`} title={target.worktreePath ?? undefined}>
              {isCloud
                ? "Removes the cloud computer and workspace."
                : target.worktreePath || "Removes the local working folder."}
            </span>
          </div>
          {onSwitchToArchive ? (
            <button
              type="button"
              className="lane-del-archive-btn"
              disabled={disabled}
              onClick={onSwitchToArchive}
            >
              Archive instead
            </button>
          ) : null}
        </div>

        {/* Single-branch case: explicit stacked Local branch + Delete remote branch rows */}
        {singleBranch ? renderSingleBranchRows(singleBranch) : null}

        {/* Multi-branch or branch-mismatch case: explicit Delete local & Delete on GitHub/DAEX controls under each branch */}
        {!singleBranch && branches.length > 0 ? (
          <>
            {row.work?.branchMismatch && row.work.checkedOutBranchRef ? (() => {
              const checkedOut = branchName(row.work.checkedOutBranchRef);
              const original = branchName(target.branchRef);
              const checkedOutInfo = branches.find((b) => b.name === checkedOut);
              const originalInfo = branches.find((b) => b.isLaneBranch);
              const deletesCheckedOut = checkedOutInfo ? isBranchSelected(row, plan, checkedOutInfo, "local") : false;
              const deletesOriginal = originalInfo ? isBranchSelected(row, plan, originalInfo, "local") : row.choices.localBranch.on;
              return (
                <div className="lane-del-mismatch-banner">
                  <GitBranch size={13} weight="bold" aria-hidden />
                  <span>
                    <strong>Branch switched:</strong> this folder is on <code className="lane-del-mono">{checkedOut}</code>, not the lane&apos;s original branch <code className="lane-del-mono">{original}</code>.{" "}
                    {deletesCheckedOut && deletesOriginal ? (
                      <>Delete removes <code className="lane-del-mono">{checkedOut}</code> and <code className="lane-del-mono">{original}</code>.</>
                    ) : deletesCheckedOut ? (
                      <>Delete removes <code className="lane-del-mono">{checkedOut}</code>; <code className="lane-del-mono">{original}</code> stays unless you also select it below.</>
                    ) : deletesOriginal ? (
                      <>Delete removes <code className="lane-del-mono">{original}</code>; <code className="lane-del-mono">{checkedOut}</code> stays.</>
                    ) : (
                      <>Neither branch is selected — choose below if you want to delete one.</>
                    )}
                  </span>
                </div>
              );
            })() : null}
            {branches.map((branch) => {
              const isLocalDisabled = disabled
                || branch.isProtected === true
                || (branch.isLaneBranch ? row.choices.localBranch.fixed != null : branch.existsLocal === false)
                || target.place.kind !== "local";
              const localChecked = isBranchSelected(row, plan, branch, "local");
              const remoteAvailable = !remoteMeta.isLocalOnly
                && !branch.isProtected
                && (branch.isLaneBranch
                  ? row.choices.githubBranch.fixed == null && (isCloud ? branch.existsRemote !== false : branch.existsRemote === true)
                  : branch.existsRemote === true);
              const remoteChecked = remoteAvailable && isBranchSelected(row, plan, branch, "remote");
              const branchPrs = openPrs.filter((pr) => {
                const head = branchName(pr.headBranch);
                return head ? head === branch.name : (branch.isLaneBranch && !branchName(target.branchRef));
              });
              const prWarning = branchPrs.length > 0
                ? (branchPrs.length === 1 ? `Closes PR #${branchPrs[0]!.githubPrNumber}` : `Closes ${branchPrs.length} open PRs`)
                : null;
              const anyChecked = localChecked || remoteChecked;

              return (
                <div
                  key={branch.name}
                  className="lane-del-branch-block"
                  data-selected={anyChecked || undefined}
                  data-disabled={(isLocalDisabled && !remoteAvailable) || undefined}
                >
                  <div className="lane-del-branch-block-top">
                    <span className="lane-del-icon" data-tone={anyChecked ? "crit" : undefined} aria-hidden>
                      <BranchIcon size={14} />
                    </span>
                    <span className="lane-del-title lane-del-mono" title={branch.name}>{branch.name}</span>
                    {branch.isCheckedOut && row.work?.branchMismatch ? (
                      <span className="lane-del-pill" data-tone="accent">Current branch</span>
                    ) : null}
                    {branch.isLaneBranch && row.work?.branchMismatch && !branch.isCheckedOut ? (
                      <span className="lane-del-pill" data-tone="muted">Original branch</span>
                    ) : null}
                    {branchUsageBadge(branch)}
                    {remoteMeta.isGithub && branch.githubUrl ? (
                      <div className="lane-del-row-controls">
                        <OpenBranchOnGithubButton url={branch.githubUrl} branch={branch.name} compact />
                      </div>
                    ) : null}
                  </div>
                  {branch.otherLaneNames.length > 0 ? (
                    <span className="lane-del-sub" data-warn="true">
                      In use by {branch.otherLaneNames.join(", ")} — deleting it affects that lane too.
                    </span>
                  ) : branch.otherLanesUnchecked ? (
                    <span className="lane-del-sub" data-warn="true">
                      Couldn&apos;t check whether another lane uses this branch.
                    </span>
                  ) : null}
                  <div className="lane-del-branch-block-checks">
                    {branch.isProtected ? (
                      <span className="lane-del-sub">Base branch — kept safe</span>
                    ) : (
                      <>
                        {target.place.kind === "local" ? (
                          <label className="lane-del-branch-check" data-disabled={isLocalDisabled || undefined}>
                            <DeleteCheck
                              checked={localChecked}
                              disabled={isLocalDisabled}
                              ariaLabel={`Delete local branch ${branch.name}`}
                              onChange={(on) => setBranchSelected(row, plan, branch, "local", on, target.key)}
                            />
                            <span>Delete local</span>
                          </label>
                        ) : null}
                        {remoteAvailable ? (
                          <label
                            className="lane-del-branch-check"
                            data-checked={remoteChecked || undefined}
                            data-disabled={disabled || undefined}
                            title={prWarning ? `${remoteMeta.checkLabel} (${prWarning})` : `Also delete origin/${branch.name} on ${remoteMeta.hostLabel} (permanent)`}
                          >
                            <DeleteCheck
                              checked={remoteChecked}
                              disabled={disabled}
                              ariaLabel={`${remoteMeta.checkLabel} ${branch.name}`}
                              onChange={(on) => setBranchSelected(row, plan, branch, "remote", on, target.key)}
                            />
                            {remoteMeta.icon}
                            <span>{remoteMeta.checkLabel}</span>
                            {prWarning ? <span className="lane-del-pill" data-tone="warn">{prWarning}</span> : null}
                          </label>
                        ) : !remoteMeta.isLocalOnly && branch.existsRemote === false ? (
                          <span className="lane-del-sub">Not on {remoteMeta.hostLabel ?? "remote"}</span>
                        ) : !remoteMeta.isLocalOnly && branch.existsRemote === null ? (
                          <span className="lane-del-sub">Couldn&apos;t check {remoteMeta.hostLabel ?? "remote"}</span>
                        ) : null}
                      </>
                    )}
                  </div>
                </div>
              );
            })}
          </>
        ) : null}
      </div>
    </section>
  );
}

function isTerminalSession(session: TerminalSessionSummary): boolean {
  return !session.toolType || session.toolType === "shell";
}

function chatStateLabel(session: TerminalSessionSummary, nowMs: number, still: boolean): { text: string; tone?: "sky" | "muted" } | null {
  if (session.archivedAt) return { text: "Archived", tone: "muted" };
  const bucket = sessionStatusBucket(canonicalInputFromSummary(session, nowMs));
  if (bucket === "running" || subagentKeepsParentBusy(session, nowMs)) return still ? null : { text: "Running", tone: "sky" };
  if (bucket === "settled") return { text: "Settled", tone: "muted" };
  return isTerminalSession(session) ? { text: "Terminal", tone: "muted" } : null;
}

/** Single-lane Chats list: shows actual chats in this lane (+ Cloud-only retention toggle). */
function SingleLaneChatsSection({
  row,
  plan,
  disabled,
}: {
  row: LaneDeleteRow;
  plan: LaneDeletePlan;
  disabled: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const [fetchedChats, setFetchedChats] = useState<readonly TerminalSessionSummary[] | null>(null);
  const propChats = row.target.chats;
  const localPin = row.target.place.kind === "local" ? row.target.place.pin : null;

  useEffect(() => {
    setFetchedChats(null);
    if (propChats && propChats.length > 0) return;
    if (!localPin || typeof window.ade?.sessions?.list !== "function") return;
    let cancelled = false;
    void window.ade.sessions.list({ laneId: row.target.laneId, limit: 50 }, localPin)
      .then((list) => {
        if (!cancelled) setFetchedChats(laneVisibleChats(list, row.target.laneId));
      })
      .catch(() => {
        // Best-effort read; leave empty if unavailable.
      });
    return () => { cancelled = true; };
  }, [localPin?.key, propChats, row.target.laneId]);

  const chats = (propChats && propChats.length > 0 ? propChats : fetchedChats) ?? [];
  const isCloud = row.target.place.kind === "cloud";
  const showCloudKeep = isCloud && row.choices.keepChats.fixed == null;
  if (chats.length === 0 && !showCloudKeep) return null;

  const nowMs = Date.now();
  const still = row.work?.asleep === true || row.target.place.kind === "gone";
  const showAll = expanded || chats.length <= SINGLE_LANE_CHATS_SHOWN + 1;
  const visible = showAll ? chats : chats.slice(0, SINGLE_LANE_CHATS_SHOWN);
  const foldedCount = chats.length - visible.length;

  return (
    <div className="lane-del-chats-card">
      <div className="lane-del-chats-head">
        <span className="lane-del-chats-head-left">
          <ChatCircle size={14} weight="duotone" className="text-accent" aria-hidden />
          {chats.length > 0 ? `Chats in this lane (${chats.length})` : "Cloud chats"}
        </span>
        <span>
          {isCloud
            ? (row.choices.keepChats.on ? "Kept in Work to read" : "Deleted with computer")
            : "Recoverable in Deleted & Archived"}
        </span>
      </div>
      {visible.length > 0 ? (
        <ul className="lane-del-chats" aria-label={`Chats in ${row.target.laneName}`}>
          {visible.map((session) => {
            const label = primarySessionLabel(session);
            const state = chatStateLabel(session, nowMs, still);
            return (
              <li key={session.id}>
                <div className="lane-del-chat">
                  <span className="lane-del-chat-logo" aria-hidden>
                    <ToolLogo toolType={session.toolType} size={14} />
                  </span>
                  <span className="lane-del-chat-name" title={label}>{label}</span>
                  {state ? <span className="lane-del-chat-word" data-tone={state.tone}>{state.text}</span> : null}
                </div>
              </li>
            );
          })}
          {foldedCount > 0 ? (
            <li>
              <button type="button" className="lane-del-chats-more" onClick={() => setExpanded(true)}>
                Show {foldedCount} more
              </button>
            </li>
          ) : null}
        </ul>
      ) : null}
      {showCloudKeep ? (
        <label className="lane-del-cloud-keep">
          <DeleteCheck
            checked={row.choices.keepChats.on}
            disabled={disabled}
            tone="accent"
            ariaLabel="Keep saved chats in Work to read"
            onChange={(on) => plan.setChoice("keepChats", on, row.target.key)}
          />
          <span>Keep saved chats in Work to read</span>
        </label>
      ) : null}
    </div>
  );
}

/** Expandable inline file viewer for uncommitted changes. */
function DirtyFilesInline({
  row,
  reason,
  compact = false,
}: {
  row: LaneDeleteRow;
  reason: LaneDeleteRiskReason;
  compact?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const [loadedFiles, setLoadedFiles] = useState<readonly string[] | null>(null);
  const [loading, setLoading] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const files = reason.changedFiles?.length ? reason.changedFiles : loadedFiles;

  const toggle = () => {
    const next = !open;
    setOpen(next);
    if (!next || files || loading || row.target.place.kind !== "local") return;
    const pin = row.target.place.pin;
    const getChanges = window.ade?.diff?.getChanges;
    if (!pin || typeof getChanges !== "function") {
      setLoadError("File list isn't available from this computer.");
      return;
    }
    setLoading(true);
    setLoadError(null);
    void getChanges({ laneId: row.target.laneId }, pin)
      .then((diff) => {
        const paths = [...new Set([...diff.staged, ...diff.unstaged].map((item) => item.path))].sort();
        setLoadedFiles(paths);
      })
      .catch(() => setLoadError("Couldn't read changed files from this computer."))
      .finally(() => setLoading(false));
  };

  return (
    <>
      <div className="lane-del-notice-line">
        {compact ? (
          <span className="lane-del-risk-chip" data-tone="warn">
            <FileText size={13} weight="duotone" aria-hidden />
            <span>{reason.text}</span>
          </span>
        ) : (
          <>
            <span className="lane-del-notice-icon" aria-hidden>
              <FileText size={12} weight="duotone" />
            </span>
            <span className="lane-del-notice-text">{reason.text}</span>
          </>
        )}
        {reason.canViewFiles ? (
          <button type="button" className="lane-del-link-btn" aria-expanded={open} onClick={toggle}>
            {open ? "Hide files" : "View files"}
          </button>
        ) : null}
      </div>
      {open ? (
        loading ? (
          <p className="lane-del-sub">Reading changed files…</p>
        ) : loadError ? (
          <p className="lane-del-sub" data-warn="true">{loadError}</p>
        ) : files && files.length > 0 ? (
          <ul className="lane-del-files" aria-label={`Changed files in ${row.target.laneName}`}>
            {files.slice(0, FILES_SHOWN).map((filePath) => <li key={filePath}>{filePath}</li>)}
            {files.length > FILES_SHOWN ? (
              <li className="lane-del-files-more">and {files.length - FILES_SHOWN} more</li>
            ) : null}
          </ul>
        ) : (
          <p className="lane-del-sub">No uncommitted file paths were reported.</p>
        )
      ) : null}
    </>
  );
}

function reasonIconAndTone(kind: LaneDeleteRiskReason["kind"]): { icon: ReactNode; tone: "warn" | "sky" | "crit" } {
  switch (kind) {
    case "running":
      return { icon: <Lightning size={12} weight="fill" />, tone: "sky" };
    case "unpushed":
    case "folder_only_commits":
    case "github_unreachable":
      return { icon: <GitCommit size={12} weight="bold" />, tone: "warn" };
    case "branch_mismatch":
      return { icon: <GitBranch size={12} weight="bold" />, tone: "warn" };
    case "remote_branch":
      return { icon: <GithubLogo size={12} weight="fill" />, tone: "crit" };
    case "permanent_chats":
      return { icon: <Warning size={12} weight="fill" />, tone: "crit" };
    default:
      return { icon: <Warning size={12} weight="duotone" />, tone: "warn" };
  }
}

/** Single-lane full-border icon-led warnings / blockers / error notice (NO left border, NO Discard toggle!). */
function SingleLaneRiskNotice({
  row,
  plan,
  disabled,
  onLeave,
  inlineError,
}: {
  row: LaneDeleteRow;
  plan: LaneDeletePlan;
  disabled: boolean;
  onLeave: () => void;
  inlineError?: string;
}) {
  const { target, risk } = row;
  const hasHard = risk.hardBlockers.length > 0;
  const hasWarn = !hasHard && risk.reasons.length > 0;
  if (!inlineError && !hasHard && !hasWarn) return null;

  return (
    <>
      {inlineError ? (
        <div className="lane-del-notice" data-tone="error" role="alert">
          <div className="lane-del-notice-line">
            <span className="lane-del-notice-icon" data-tone="crit" aria-hidden><Prohibit size={12} /></span>
            <span className="lane-del-notice-text"><strong>Couldn&apos;t delete {target.laneName}</strong> — {inlineError}</span>
          </div>
          {target.place.kind === "local" ? (
            <div className="lane-del-notice-actions">
              <button type="button" className="lane-del-link-btn" disabled={disabled} onClick={() => plan.checkAgain(target.key)}>
                <ArrowClockwise size={11} />Check again
              </button>
            </div>
          ) : null}
        </div>
      ) : null}

      {hasHard ? risk.hardBlockers.map((blocker) => (
        <div key={blocker.kind} className="lane-del-notice" data-tone="blocker" role="alert">
          <div className="lane-del-notice-line">
            <span className="lane-del-notice-icon" data-tone="crit" aria-hidden><Prohibit size={12} /></span>
            <span className="lane-del-notice-text"><strong>{blocker.title}</strong></span>
          </div>
          <p className="lane-del-sub" data-wrap="true" style={{ paddingLeft: 26 }}>{blocker.detail}</p>
          {blocker.canCheckAgain ? (
            <div className="lane-del-notice-actions" style={{ paddingLeft: 26 }}>
              <button type="button" className="lane-del-link-btn" disabled={disabled} onClick={() => plan.checkAgain(target.key)}>
                <ArrowClockwise size={11} />Check again
              </button>
            </div>
          ) : null}
        </div>
      )) : null}

      {hasWarn ? (
        <div className="lane-del-notice" data-tone="warn">
          <ul className="lane-del-notice-rows">
            {risk.reasons.map((reason, index) => {
              const { icon, tone } = reasonIconAndTone(reason.kind);
              return (
                <li key={`${reason.kind}-${index}`} className="lane-del-notice-item">
                  {reason.kind === "dirty" ? (
                    <DirtyFilesInline row={row} reason={reason} />
                  ) : (
                    <div className="lane-del-notice-line">
                      <span className="lane-del-notice-icon" data-tone={tone} aria-hidden>{icon}</span>
                      <span className="lane-del-notice-text">{reason.text}</span>
                      {reason.canCheckAgain ? (
                        <button type="button" className="lane-del-link-btn" disabled={disabled} onClick={() => plan.checkAgain(target.key)}>
                          <ArrowClockwise size={11} />Check again
                        </button>
                      ) : null}
                    </div>
                  )}
                </li>
              );
            })}
          </ul>
          {risk.recovery !== "none" ? (
            <div className="lane-del-notice-foot">
              <span className="lane-del-notice-icon" data-tone={risk.recovery === "no_copy" ? "crit" : "safe"} aria-hidden>
                {risk.recovery === "no_copy" ? <Warning size={12} weight="fill" /> : <ShieldCheck size={12} weight="duotone" />}
              </span>
              <span>
                {risk.recovery === "kept_30_days" ? (
                  <>Saved for {DELETED_LANE_KEEP_DAYS} days in <DeletedLanesLink onBeforeNavigate={onLeave} />.</>
                ) : risk.recovery === "mixed_remote_permanent" ? (
                  <>Local work saved for {DELETED_LANE_KEEP_DAYS} days in <DeletedLanesLink onBeforeNavigate={onLeave} />. Deleting on {remoteHostDisplayName(row.work?.remoteHostKind) ?? "remote"} is permanent.</>
                ) : (
                  "Permanent — can't be undone."
                )}
              </span>
            </div>
          ) : null}
        </div>
      ) : null}
    </>
  );
}

/* ── Lead chats & Multi-lane rows ─────────────────────────────────────────── */

function leadChatGoes(row: LaneDeleteRow, details: LeadLaneDetails, chat: LeadLaneChat): boolean {
  if (chat.done || details.done) return false;
  if (chat.role === "lead") return true;
  if (row.choices.keepChats.on) return false;
  if (row.target.place.kind !== "chats" && row.ticked) return true;
  return chat.checked;
}

function LeadLaneChats({ row, details, disabled }: { row: LaneDeleteRow; details: LeadLaneDetails; disabled: boolean }) {
  const [expanded, setExpanded] = useState(false);
  const { chats } = details;
  if (!chats.length) return null;
  const nowMs = Date.now();
  const selectable = chats.filter((chat) => chat.onChange && !chat.done);
  const allSelected = selectable.length > 0 && selectable.every((chat) => chat.checked);
  const showAll = chats.length <= LEAD_CHATS_SHOWN + 2 || chats.some((chat) => chat.isNew);
  const visible = expanded || showAll ? chats : chats.slice(0, LEAD_CHATS_SHOWN);
  const folded = showAll ? [] : chats.slice(LEAD_CHATS_SHOWN);
  const still = row.target.place.kind === "gone" || row.work?.asleep === true || details.still === true;

  return (
    <div>
      {selectable.length > 1 ? (
        <div className="lane-del-chats-bar">
          <span>{selectable.filter((chat) => chat.checked).length} of {selectable.length} helper chats selected</span>
          <button
            type="button"
            className="lane-del-link-btn"
            disabled={disabled}
            onClick={() => {
              const next = !allSelected;
              for (const chat of selectable) if (chat.checked !== next) chat.onChange?.(next);
            }}
          >
            {allSelected ? "Unselect all" : "Select all"}
          </button>
        </div>
      ) : null}
      <ul className="lane-del-chats" aria-label={`Chats in ${row.target.laneName}`}>
        {visible.map((chat) => {
          const name = primarySessionLabel(chat.session);
          const going = leadChatGoes(row, details, chat);
          const chatDone = Boolean(chat.done);
          const quiet = chatDone || Boolean(details.done) || !going;
          const state = chatStateLabel(chat.session, nowMs, still);
          const word = chatDone
            ? { text: "Deleted", tone: "done" as const }
            : chat.role === "lead"
              ? { text: "This Lead", tone: "sky" as const }
              : chat.role === "other" && going
                ? { text: "Other chat", tone: "warn" as const }
                : chat.isNew
                  ? { text: "New", tone: "warn" as const }
                  : state;

          return (
            <li key={chat.session.id} data-lead-chat={chat.session.id} data-done={chatDone || undefined} data-quiet={quiet || undefined}>
              {chat.onChange ? (
                <label className="lane-del-chat" data-interactive="true">
                  <DeleteCheck
                    checked={chat.checked}
                    disabled={disabled || chatDone || Boolean(details.done)}
                    ariaLabel={`Delete ${name}`}
                    onChange={(on) => chat.onChange?.(on)}
                  />
                  <span className="lane-del-chat-logo" aria-hidden><ToolLogo toolType={chat.session.toolType} size={14} /></span>
                  <span className="lane-del-chat-name" title={name}>{name}</span>
                  {word ? <span className="lane-del-chat-word" data-tone={word.tone}>{word.text}</span> : null}
                </label>
              ) : (
                <div className="lane-del-chat">
                  <span className="lane-del-chat-logo" aria-hidden><ToolLogo toolType={chat.session.toolType} size={14} /></span>
                  <span className="lane-del-chat-name" title={name}>{name}</span>
                  {word ? <span className="lane-del-chat-word" data-tone={word.tone}>{word.text}</span> : null}
                </div>
              )}
            </li>
          );
        })}
        {folded.length ? (
          <li>
            <button type="button" className="lane-del-chats-more" aria-expanded={expanded} onClick={() => setExpanded((was) => !was)}>
              {expanded ? "Show fewer" : `Show ${folded.length} more`}
            </button>
          </li>
        ) : null}
      </ul>
    </div>
  );
}

/** Indented inline warnings & errors directly under a collapsed or expanded lane row (NO nested card box!). */
function MultiLaneRowDetails({
  row,
  plan,
  disabled,
  onLeave,
  inlineError,
}: {
  row: LaneDeleteRow;
  plan: LaneDeletePlan;
  disabled: boolean;
  onLeave: () => void;
  inlineError?: string;
}) {
  const { target, risk } = row;
  const active = row.ticked && !target.leadDetails?.done;
  const hasHard = active && risk.hardBlockers.length > 0;
  const hasWarnings = active && !hasHard && risk.reasons.length > 0;
  if (!inlineError && !hasHard && !hasWarnings) return null;

  const hostLabel = remoteHostDisplayName(row.work?.remoteHostKind) ?? "remote";

  return (
    <div className="lane-del-row-sub">
      {inlineError ? (
        <div className="lane-del-inline-alert" data-tone="error" role="alert">
          <Prohibit size={14} weight="bold" aria-hidden />
          <span className="lane-del-notice-text">{inlineError}</span>
          {!target.fixed && row.ticked ? (
            <button type="button" className="lane-del-link-btn" disabled={disabled} onClick={() => plan.setTicked(target.key, false)}>
              Unselect
            </button>
          ) : null}
        </div>
      ) : null}

      {hasHard ? risk.hardBlockers.map((blocker) => (
        <div key={blocker.kind} className="lane-del-inline-alert" data-tone="blocker" role="alert">
          <Prohibit size={14} weight="bold" aria-hidden />
          <div className="lane-del-words">
            <span className="lane-del-notice-text"><strong>{blocker.title}</strong> — {blocker.detail}</span>
            <div className="lane-del-notice-actions">
              {!target.fixed ? (
                <button type="button" className="lane-del-link-btn" disabled={disabled} onClick={() => plan.setTicked(target.key, false)}>
                  Unselect lane
                </button>
              ) : null}
              {blocker.canCheckAgain ? (
                <button type="button" className="lane-del-link-btn" disabled={disabled} onClick={() => plan.checkAgain(target.key)}>
                  <ArrowClockwise size={11} />Check again
                </button>
              ) : null}
            </div>
          </div>
        </div>
      )) : null}

      {hasWarnings ? (
        <div className="lane-del-row-flow">
          {risk.reasons.filter((r) => r.kind === "dirty").map((reason, idx) => (
            <DirtyFilesInline key={`dirty-${idx}`} row={row} reason={reason} compact />
          ))}
          {risk.reasons.some((r) => r.kind !== "dirty") ? (
            <div className="lane-del-risk-pills">
              {risk.reasons.filter((r) => r.kind !== "dirty").map((reason, idx) => {
                const { icon, tone } = reasonIconAndTone(reason.kind);
                return (
                  <span key={`${reason.kind}-${idx}`} className="lane-del-risk-chip" data-tone={tone}>
                    {icon}
                    <span>{reason.text}</span>
                    {reason.canCheckAgain ? (
                      <button type="button" className="lane-del-link-btn" disabled={disabled} onClick={() => plan.checkAgain(target.key)}>
                        <ArrowClockwise size={10} />Check again
                      </button>
                    ) : null}
                  </span>
                );
              })}
            </div>
          ) : null}
          {risk.recovery !== "none"
            && !(risk.recovery === "no_copy"
              && risk.reasons.length > 0
              && risk.reasons.every((reason) => reason.kind === "remote_branch" && /^Permanently\b/.test(reason.text))) ? (
            <div className="lane-del-recovery-inline">
              {risk.recovery === "no_copy" ? (
                <>
                  <Warning size={12} weight="fill" style={{ color: "var(--kit-crit)" }} aria-hidden />
                  <span>Permanent — can&apos;t be undone.</span>
                </>
              ) : (
                <>
                  <ShieldCheck size={12} weight="duotone" aria-hidden />
                  <span>
                    Saved {DELETED_LANE_KEEP_DAYS} days in <DeletedLanesLink onBeforeNavigate={onLeave} />
                    {risk.recovery === "mixed_remote_permanent" ? ` · Deleting on ${hostLabel} is permanent` : ""}
                  </span>
                </>
              )}
            </div>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

/** Per-lane branch deletion controls inside a lane's expanded dropdown (NO bottom global bar). */
function ExpandedLaneBranches({
  row,
  plan,
  disabled,
}: {
  row: LaneDeleteRow;
  plan: LaneDeletePlan;
  disabled: boolean;
}) {
  const { target } = row;
  const isCloud = target.place.kind === "cloud" || target.place.kind === "gone";
  if ((target.place.kind !== "local" && !isCloud) || !row.ticked) return null;
  if (isCloud && row.choices.githubBranch.fixed != null) return null;
  const branches = effectiveBranchesForRow(row);
  if (!branches.length) return null;
  const remoteMeta = remoteDeleteMeta(row);

  return (
    <div className="lane-del-row-branches-flow">
      <div className="lane-del-body-label">
        {branches.length === 1 ? "Branch" : `Branches (${branches.length})`}
      </div>
      {row.work?.branchMismatch && row.work.checkedOutBranchRef ? (() => {
        const checkedOut = branchName(row.work.checkedOutBranchRef);
        const original = branchName(target.branchRef);
        const checkedOutInfo = branches.find((b) => b.name === checkedOut);
        const originalInfo = branches.find((b) => b.isLaneBranch);
        const deletesCheckedOut = checkedOutInfo ? isBranchSelected(row, plan, checkedOutInfo, "local") : false;
        const deletesOriginal = originalInfo ? isBranchSelected(row, plan, originalInfo, "local") : row.choices.localBranch.on;
        return (
          <div className="lane-del-sub">
            Folder is on <span className="lane-del-mono">{checkedOut}</span>.{" "}
            {deletesCheckedOut && deletesOriginal ? (
              <>Delete removes <span className="lane-del-mono">{checkedOut}</span> and <span className="lane-del-mono">{original}</span>.</>
            ) : deletesCheckedOut ? (
              <>Delete removes <span className="lane-del-mono">{checkedOut}</span>; original <span className="lane-del-mono">{original}</span> stays unless selected.</>
            ) : deletesOriginal ? (
              <>Delete removes <span className="lane-del-mono">{original}</span>; <span className="lane-del-mono">{checkedOut}</span> stays.</>
            ) : (
              <>Neither branch is selected — choose below if you want to delete one.</>
            )}
          </div>
        );
      })() : null}
      {branches.map((branch) => {
        const localDisabled = disabled
          || branch.isProtected === true
          || (branch.isLaneBranch ? row.choices.localBranch.fixed != null : !branch.existsLocal);
        const localOn = isBranchSelected(row, plan, branch, "local");
        const remoteAvailable = !remoteMeta.isLocalOnly
          && !branch.isProtected
          && (branch.isLaneBranch
            ? row.choices.githubBranch.fixed == null && (isCloud ? branch.existsRemote !== false : branch.existsRemote === true)
            : branch.existsRemote === true);
        const remoteOn = remoteAvailable && isBranchSelected(row, plan, branch, "remote");
        if (isCloud && !remoteAvailable) return null;
        return (
          <div key={branch.name} className="lane-del-row-branch-entry">
            <div className="lane-del-row-branch-top">
              <span className="lane-del-mono" title={branch.name} style={{ overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
                {branch.name}
              </span>
              {branch.isCheckedOut && row.work?.branchMismatch ? (
                <span className="lane-del-pill" data-tone="accent">Current branch</span>
              ) : null}
              {branch.isLaneBranch && row.work?.branchMismatch && !branch.isCheckedOut ? (
                <span className="lane-del-pill" data-tone="muted">Original branch</span>
              ) : null}
              {branchUsageBadge(branch)}
              {remoteMeta.isGithub && branch.githubUrl ? (
                <div className="lane-del-row-controls">
                  <OpenBranchOnGithubButton url={branch.githubUrl} branch={branch.name} compact />
                </div>
              ) : null}
            </div>
            {branch.otherLaneNames.length > 0 ? (
              <span className="lane-del-sub" data-warn="true">
                In use by {branch.otherLaneNames.join(", ")} — deleting it affects that lane too.
              </span>
            ) : branch.otherLanesUnchecked ? (
              <span className="lane-del-sub" data-warn="true">
                Couldn&apos;t check whether another lane uses this branch.
              </span>
            ) : null}
            <div className="lane-del-row-branch-checks">
              {branch.isProtected ? (
                <span className="lane-del-sub">Base branch — kept safe</span>
              ) : (
                <>
                  {target.place.kind === "local" ? (
                    <label className="lane-del-branch-check" data-disabled={localDisabled || undefined}>
                      <DeleteCheck
                        checked={localOn}
                        disabled={localDisabled}
                        ariaLabel={`Delete local branch ${branch.name}`}
                        onChange={(on) => setBranchSelected(row, plan, branch, "local", on, target.key)}
                      />
                      <span>Delete local</span>
                    </label>
                  ) : null}
                  {remoteAvailable ? (
                    <label
                      className="lane-del-branch-check"
                      data-checked={remoteOn || undefined}
                      data-disabled={disabled || undefined}
                      title={`Also delete origin/${branch.name} on ${remoteMeta.hostLabel} (permanent)`}
                    >
                      <DeleteCheck
                        checked={remoteOn}
                        disabled={disabled}
                        ariaLabel={`${remoteMeta.checkLabel} ${branch.name}`}
                        onChange={(on) => setBranchSelected(row, plan, branch, "remote", on, target.key)}
                      />
                      {remoteMeta.icon}
                      <span>{remoteMeta.checkLabel}</span>
                    </label>
                  ) : !remoteMeta.isLocalOnly && branch.existsRemote === false ? (
                    <span className="lane-del-sub">Not on {remoteMeta.hostLabel ?? "remote"}</span>
                  ) : !remoteMeta.isLocalOnly && branch.existsRemote === null ? (
                    <span className="lane-del-sub">Couldn&apos;t check {remoteMeta.hostLabel ?? "remote"}</span>
                  ) : null}
                </>
              )}
            </div>
          </div>
        );
      })}
    </div>
  );
}

/** One compact, perfectly-aligned lane row in multi-lane or Delete Lead dialogs. */
function MultiLaneRow({
  row,
  plan,
  disabled,
  onLeave,
  inlineError,
  rowDone,
}: {
  row: LaneDeleteRow;
  plan: LaneDeletePlan;
  disabled: boolean;
  onLeave: () => void;
  inlineError?: string;
  rowDone: boolean;
}) {
  const { target } = row;
  const lead = target.leadDetails;
  const hasNewChat = Boolean(lead?.chats.some((chat) => chat.isNew));
  const [open, setOpen] = useState(() => Boolean(hasNewChat || (lead?.own && target.place.kind === "chats")));
  const prevTicked = useRef(row.ticked);
  useEffect(() => {
    // When the user unchecks the Lead's own worktree lane, auto-expand its chats so
    // the individually selectable helper chats inside it are immediately visible.
    if (lead?.own && target.place.kind !== "chats" && prevTicked.current && !row.ticked) {
      setOpen(true);
    }
    prevTicked.current = row.ticked;
  }, [lead?.own, row.ticked, target.place.kind]);
  const isExpanded = open || hasNewChat;
  const isCloud = target.place.kind === "cloud" || target.place.kind === "gone";
  const isStatic = target.fixed != null || rowDone;
  const computer = lead?.computer ?? (isCloud ? BRAND.CLOUD_NAME : target.machineName ?? null);
  const emoji = lead?.mark?.emoji?.trim() || legacyLaneIconEmoji(lead?.mark?.icon ?? null);
  const color = lead?.mark?.color ? toneText(lead.mark.color) : undefined;

  const chatCount = lead ? lead.chats.length : (target.chats?.length ?? 0);
  const branchCount = target.place.kind === "local"
    ? effectiveBranchesForRow(row).length
    : (isCloud && row.choices.githubBranch.fixed == null ? effectiveBranchesForRow(row).length : 0);
  const otherChatCount = lead ? lead.chats.filter((c) => c.role === "other" && !c.done).length : 0;
  const ownSelectedHelpers = lead?.own
    ? lead.chats.filter((c) => c.role !== "lead" && !c.done && c.checked).length
    : 0;
  const showBranchControlsInBody = (target.place.kind === "local" || (isCloud && row.choices.githubBranch.fixed == null)) && row.ticked && branchCount > 0;
  const canExpand = !rowDone && (chatCount > 0 || showBranchControlsInBody || (isCloud && row.choices.keepChats.fixed == null));
  const showCloudKeep = isCloud && row.ticked && row.choices.keepChats.fixed == null;
  const quiet = rowDone || (!row.ticked && !lead?.own);

  const expandSummary = (() => {
    if (showBranchControlsInBody && branchCount > 1 && chatCount > 0) {
      return `${branchCount} branches · ${chatCount} ${chatCount === 1 ? "chat" : "chats"}`;
    }
    if (chatCount > 0) {
      return `${chatCount} ${chatCount === 1 ? "chat" : "chats"}`;
    }
    if (showBranchControlsInBody) {
      return branchCount === 1 ? "Branch" : `${branchCount} branches`;
    }
    return "Details";
  })();

  if (rowDone) {
    return (
      <li className="lane-del-lane" data-done="true" data-lane-delete-row={target.key}>
        <div className="lane-del-lane-head">
          <span className="lane-del-rail" aria-hidden>
            <CheckCircle size={15} weight="fill" style={{ color: "#34d399" }} />
          </span>
          <span className="lane-del-title-inline">
            {emoji ? <span className="lane-del-emoji" aria-hidden>{emoji}</span> : null}
            <span className="lane-del-title">{target.laneName}</span>
          </span>
          {computer ? <span className="lane-del-pill" data-tone="muted">{computer}</span> : null}
          <span className="lane-del-pill" data-tone="safe" style={{ marginLeft: "auto" }}>Deleted</span>
        </div>
      </li>
    );
  }

  return (
    <li
      className="lane-del-lane"
      data-lane-delete-row={target.key}
      data-ticked={row.ticked ? "true" : undefined}
      data-chats-only={target.place.kind === "chats" ? "true" : undefined}
      data-quiet={quiet ? "true" : undefined}
    >
      <div className="lane-del-lane-head">
        {/* Exact 16px leading rail: Checkbox for deletable lanes, LockSimple for Main checkout / fixed rows */}
        <span className="lane-del-rail">
          {isStatic ? (
            <LockSimple size={13} aria-hidden />
          ) : (
            <DeleteCheck
              checked={row.ticked}
              disabled={disabled}
              ariaLabel={`${row.ticked ? "Unselect" : "Select"} ${target.laneName}`}
              onChange={(on) => plan.setTicked(target.key, on)}
            />
          )}
        </span>

        <div
          className="lane-del-lane-main"
          data-static={isStatic ? "true" : undefined}
          onClick={() => {
            if (!isStatic && !disabled) plan.setTicked(target.key, !row.ticked);
            else if (canExpand) setOpen((was) => !was);
          }}
        >
          <div className="lane-del-words">
            <div className="lane-del-title-line">
              {emoji ? <span className="lane-del-emoji" aria-hidden>{emoji}</span> : null}
              <span className="lane-del-title" style={!quiet && color ? { color } : undefined}>{target.laneName}</span>
              {computer ? (
                <span className="lane-del-pill" data-tone="muted">
                  {isCloud ? <Cloud size={10} /> : <Desktop size={10} />}
                  {computer}
                </span>
              ) : null}
              {target.place.kind === "chats" && lead?.own ? (
                <span className="lane-del-pill" data-tone="muted">Lane stays</span>
              ) : !row.ticked && !lead?.own ? (
                <span className="lane-del-pill" data-tone="muted">Stays</span>
              ) : lead?.own && !row.ticked ? (
                <span className="lane-del-pill" data-tone="muted">
                  {ownSelectedHelpers > 0
                    ? `Lane stays · ${ownSelectedHelpers} ${ownSelectedHelpers === 1 ? "helper" : "helpers"} + Lead delete`
                    : "Lane stays · Lead deletes"}
                </span>
              ) : null}
              {otherChatCount > 0 ? (
                <span
                  className="lane-del-pill"
                  data-tone={row.ticked ? "warn" : "muted"}
                  title={`${otherChatCount} ${otherChatCount === 1 ? "chat in this lane wasn't" : "chats in this lane weren't"} started by this Lead`}
                >
                  {otherChatCount} other {otherChatCount === 1 ? "chat" : "chats"}
                </span>
              ) : null}
            </div>
            {target.branchRef && target.place.kind !== "chats" && row.work?.branchMismatch && row.work.checkedOutBranchRef ? (
              <span className="lane-del-sub lane-del-mono">
                {branchName(row.work.checkedOutBranchRef)} · was {branchName(target.branchRef)}
              </span>
            ) : target.branchRef && target.place.kind !== "chats" ? (
              <span className="lane-del-sub lane-del-mono">{branchName(target.branchRef)}</span>
            ) : target.detail ? (
              <span className="lane-del-sub">{target.detail}</span>
            ) : null}
          </div>
        </div>

        <div className="lane-del-head-right">
          {canExpand ? (
            <button
              type="button"
              className="lane-del-expand"
              aria-expanded={isExpanded}
              aria-label={`${isExpanded ? "Hide" : "Show"} details for ${target.laneName}`}
              onClick={() => setOpen((was) => !was)}
            >
              <span>{expandSummary}</span>
              {isExpanded ? <CaretDown size={14} weight="bold" aria-hidden /> : <CaretRight size={14} weight="bold" aria-hidden />}
            </button>
          ) : null}
        </div>
      </div>

      {/* Inline per-row warnings, blockers, or retry errors */}
      <MultiLaneRowDetails
        row={row}
        plan={plan}
        disabled={disabled}
        onLeave={onLeave}
        inlineError={inlineError}
      />

      {/* Expanded dropdown: per-lane branch controls + chats + Cloud-only retention toggle */}
      {isExpanded && canExpand ? (
        <div className="lane-del-row-body">
          <ExpandedLaneBranches row={row} plan={plan} disabled={disabled} />
          {lead ? (
            <div className="lane-del-body-group" data-divided={showBranchControlsInBody ? "true" : undefined}>
              {showBranchControlsInBody ? <div className="lane-del-body-label">Chats ({lead.chats.length})</div> : null}
              <LeadLaneChats row={row} details={lead} disabled={disabled} />
            </div>
          ) : target.chats?.length ? (
            <div className="lane-del-body-group" data-divided={showBranchControlsInBody ? "true" : undefined}>
              {showBranchControlsInBody ? <div className="lane-del-body-label">Chats ({target.chats.length})</div> : null}
              <ul className="lane-del-chats" aria-label={`Chats in ${target.laneName}`}>
                {target.chats.map((session) => (
                  <li key={session.id}>
                    <div className="lane-del-chat">
                      <span className="lane-del-chat-logo" aria-hidden><ToolLogo toolType={session.toolType} size={14} /></span>
                      <span className="lane-del-chat-name">{primarySessionLabel(session)}</span>
                    </div>
                  </li>
                ))}
              </ul>
            </div>
          ) : null}
          {showCloudKeep ? (
            <label className="lane-del-inline-toggle">
              <DeleteCheck
                checked={row.choices.keepChats.on}
                disabled={disabled}
                tone="accent"
                ariaLabel={`Keep saved chats for ${target.laneName}`}
                onChange={(on) => plan.setChoice("keepChats", on, target.key)}
              />
              <span>Keep saved chats in Work to read</span>
            </label>
          ) : null}
        </div>
      ) : null}
    </li>
  );
}

/** Shared lane/multi-lane/Lead deletion form. */
export function LaneDeleteForm({
  plan,
  disabled = false,
  onLeave,
  note,
  borrowedWarning: borrowedWarningProp,
  alwaysList = false,
  reclaimableLabel,
  onSwitchToArchive,
}: {
  plan: LaneDeletePlan;
  disabled?: boolean;
  onLeave: () => void;
  note?: ReactNode;
  borrowedWarning?: string | null;
  alwaysList?: boolean;
  /** Optional formatted disk space freed (e.g. "Frees ~89.6 MB") shown inside the Worktree folder row. */
  reclaimableLabel?: string | null;
  /** Optional callback to jump straight to the Archive tab from the Worktree folder row. */
  onSwitchToArchive?: () => void;
}) {
  const { rows } = plan;
  const isRowDone = (row: LaneDeleteRow) => Boolean(row.target.leadDetails?.done);
  const lead = rows.some((row) => row.target.leadDetails != null);
  const singleRow = !alwaysList && rows.length === 1 && !isRowDone(rows[0]!) ? rows[0]! : null;

  const picked = rows.filter((row) => row.ticked && !isRowDone(row));
  const pickedCloudLanes = picked.filter((row) => row.target.place.kind === "cloud" && hasLane(row));

  // Borrowed cloud runners warning
  const localPins = [...new Map(picked.flatMap((row) => (
    row.target.place.kind === "local" && row.target.place.pin ? [[row.target.place.pin.key, row.target.place.pin] as const] : []
  ))).values()];
  const laneIds = picked.flatMap((row) => (row.target.place.kind === "local" ? [row.target.laneId] : []));
  const instanceIds = picked.flatMap((row) => (row.target.place.kind === "cloud" && !row.choices.keepChats.on ? [row.target.place.instanceId] : []));
  const readBorrowed = borrowedWarningProp === undefined;
  const laneBorrowed = useBorrowedWarning(readBorrowed ? localPins : [], () => borrowedRunnersWarningForLanes(laneIds, laneIds.length === 1 ? "lane" : "lanes"));
  const cloudBorrowed = useBorrowedWarning(readBorrowed && instanceIds.length ? localPins : [], () => borrowedRunnersWarningForCloudInstances(instanceIds));
  const borrowedWarning = borrowedWarningProp ?? [laneBorrowed, cloudBorrowed].filter(Boolean).join(" ") ?? null;

  const ownRows = lead ? rows.filter((row) => row.target.leadDetails?.own) : [];
  const crewRows = lead ? rows.filter((row) => !row.target.leadDetails?.own) : [];
  const selectableCrew = crewRows.filter((row) => !isRowDone(row) && row.target.fixed == null);
  const crewSelectedCount = selectableCrew.filter((row) => row.ticked).length;
  const crewAll = selectableCrew.length > 0 && crewSelectedCount === selectableCrew.length;
  const crewMixed = crewSelectedCount > 0 && !crewAll;

  const selectableBatch = !lead ? rows.filter((row) => !isRowDone(row) && row.target.fixed == null) : [];
  const batchSelectedCount = selectableBatch.filter((row) => row.ticked).length;
  const batchAll = selectableBatch.length > 0 && batchSelectedCount === selectableBatch.length;
  const batchMixed = batchSelectedCount > 0 && !batchAll;

  const sharedCloudKeepEligible = pickedCloudLanes.filter((row) => !row.ownKeepChats && row.choices.keepChats.fixed == null);

  return (
    <div className="lane-del" data-delete-lead={lead ? "true" : undefined}>
      {borrowedWarning ? (
        <Banner model={{ id: "lane-delete-borrowed", tone: "warning", title: borrowedWarning }} layout="inline" />
      ) : null}

      {/* SINGLE-LANE VIEW */}
      {singleRow ? (
        <>
          <SingleLaneDeleteTargets
            row={singleRow}
            plan={plan}
            disabled={disabled}
            reclaimableLabel={reclaimableLabel}
            onSwitchToArchive={onSwitchToArchive}
          />
          <div data-lane-delete-row={singleRow.target.key}>
            <SingleLaneRiskNotice
              row={singleRow}
              plan={plan}
              disabled={disabled}
              onLeave={onLeave}
            />
          </div>
          <SingleLaneChatsSection row={singleRow} plan={plan} disabled={disabled} />
        </>
      ) : null}

      {/* MULTI-LANE & DELETE LEAD VIEW */}
      {!singleRow ? (
        <>
          {lead ? (
            <div className="lane-del-groups">
              {ownRows.length > 0 ? (
                <section className="lane-del-section" aria-label="Lead's lane">
                  <div className="lane-del-bar">
                    <h3 className="lane-del-bar-title">Lead&apos;s lane</h3>
                    <span className="lane-del-bar-meta">
                      {ownRows[0]!.target.place.kind === "chats"
                        ? "Main checkout stays"
                        : ownRows[0]!.ticked
                          ? "Deletes with Lead"
                          : "Lane stays"}
                    </span>
                  </div>
                  <ul className="lane-del-card" aria-label="Lead's lane">
                    {ownRows.map((row) => (
                      <MultiLaneRow
                        key={row.target.key}
                        row={row}
                        plan={plan}
                        disabled={disabled}
                        onLeave={onLeave}
                        inlineError={row.target.leadDetails?.error}
                        rowDone={isRowDone(row)}
                      />
                    ))}
                  </ul>
                </section>
              ) : null}

              {crewRows.length > 0 ? (
                <section className="lane-del-section" aria-label="Agents' lanes">
                  <div className="lane-del-bar">
                    <h3 className="lane-del-bar-title">
                      Agents&apos; lanes ({crewRows.length})
                    </h3>
                    {selectableCrew.length > 1 ? (
                      <button
                        type="button"
                        className="lane-del-select-all"
                        disabled={disabled}
                        aria-pressed={crewAll}
                        onClick={() => {
                          const on = !crewAll;
                          for (const row of selectableCrew) if (row.ticked !== on) plan.setTicked(row.target.key, on);
                        }}
                      >
                        <DeleteCheckGlyph checked={crewAll} indeterminate={crewMixed} disabled={disabled} />
                        {crewAll ? "Unselect all" : "Select all"}
                      </button>
                    ) : null}
                  </div>
                  <ul className="lane-del-card" aria-label="Agents' lanes">
                    {crewRows.map((row) => (
                      <MultiLaneRow
                        key={row.target.key}
                        row={row}
                        plan={plan}
                        disabled={disabled}
                        onLeave={onLeave}
                        inlineError={row.target.leadDetails?.error}
                        rowDone={isRowDone(row)}
                      />
                    ))}
                  </ul>
                </section>
              ) : null}
            </div>
          ) : (
            <section className="lane-del-section" aria-label="Lanes to delete">
              {selectableBatch.length > 1 ? (
                <div className="lane-del-bar">
                  <h3 className="lane-del-bar-title">Lanes ({rows.length})</h3>
                  <button
                    type="button"
                    className="lane-del-select-all"
                    disabled={disabled}
                    aria-pressed={batchAll}
                    onClick={() => {
                      const on = !batchAll;
                      for (const row of selectableBatch) if (row.ticked !== on) plan.setTicked(row.target.key, on);
                    }}
                  >
                    <DeleteCheckGlyph checked={batchAll} indeterminate={batchMixed} disabled={disabled} />
                    {batchAll ? "Unselect all" : "Select all"}
                  </button>
                </div>
              ) : null}
              <ul className="lane-del-card" aria-label="Lanes to delete">
                {rows.map((row) => (
                  <MultiLaneRow
                    key={row.target.key}
                    row={row}
                    plan={plan}
                    disabled={disabled}
                    onLeave={onLeave}
                    rowDone={isRowDone(row)}
                  />
                ))}
              </ul>
            </section>
          )}

          {/* Cloud-only chat retention bar (NEVER rendered for local lanes!) */}
          {sharedCloudKeepEligible.length > 0 ? (
            <div className="lane-del-cloud-bar">
              <label className="lane-del-inline-toggle" data-disabled={disabled ? "true" : undefined}>
                <DeleteCheck
                  checked={plan.shared.keepChats}
                  disabled={disabled}
                  tone="accent"
                  ariaLabel="Keep DAEX Cloud saved chats in Work to read"
                  onChange={(on) => plan.setChoice("keepChats", on)}
                />
                <span>Keep {BRAND.CLOUD_NAME} saved chats in Work to read</span>
              </label>
            </div>
          ) : null}
        </>
      ) : null}

      {note ? <p className="lane-del-note">{note}</p> : null}
    </div>
  );
}

/** Fixed-footer live counts and clickable blocker jump navigation shared across all delete dialogs. */
export function LaneDeleteFooterStatus({
  plan,
  summaryText,
  extraBlocker,
}: {
  plan: LaneDeletePlan;
  summaryText?: string | null;
  extraBlocker?: { key?: string; text: string; tone?: "blocker" | "warn" } | null;
}) {
  const firstBlocker: LaneDeleteBlocker | null = plan.blockers[0] ?? null;

  if (plan.checking) {
    return (
      <div className="lane-del-footer">
        <span className="lane-del-footer-counts">Checking lanes…</span>
      </div>
    );
  }

  return (
    <div className="lane-del-footer">
      {summaryText ? <span className="lane-del-footer-counts">{summaryText}</span> : null}
      {extraBlocker ? (
        extraBlocker.key ? (
          <button
            type="button"
            className="lane-del-footer-blocker"
            data-tone={extraBlocker.tone ?? "blocker"}
            onClick={() => jumpToLaneDeleteBlocker(extraBlocker.key!)}
          >
            <span className="lane-del-footer-blocker-text">{extraBlocker.text}</span>
            <ArrowRight size={12} aria-hidden />
          </button>
        ) : (
          <span className="lane-del-footer-blocker" data-tone={extraBlocker.tone ?? "blocker"}>
            <span className="lane-del-footer-blocker-text">{extraBlocker.text}</span>
          </span>
        )
      ) : firstBlocker ? (
        <button
          type="button"
          className="lane-del-footer-blocker"
          data-tone={firstBlocker.kind === "hard" ? "blocker" : "warn"}
          onClick={() => jumpToLaneDeleteBlocker(firstBlocker.key)}
        >
          <span className="lane-del-footer-blocker-text">
            {plan.blockers.length === 1
              ? `${firstBlocker.laneName}: ${firstBlocker.reason}`
              : `${plan.blockers.length} items blocked · Jump to ${firstBlocker.laneName}`}
          </span>
          <ArrowRight size={12} aria-hidden />
        </button>
      ) : plan.blocked ? (
        <span className="lane-del-note">{plan.blocked}</span>
      ) : null}
    </div>
  );
}

/** Concise primary action label for lane delete buttons. */
export function laneDeleteLabel(plan: LaneDeletePlan): string {
  const lanes = plan.picked.filter((row) => isLane(row));
  if (lanes.length === 1 && !hasLane(lanes[0]!)) return "Delete computer";
  return lanes.length > 1 ? `Delete ${lanes.length} lanes` : "Delete lane";
}

type BulkRemoteTarget = {
  row: LaneDeleteRow;
  branch: LaneDeleteBranchInfo;
};

type BulkRemoteSummary = {
  eligible: BulkRemoteTarget[];
  selected: BulkRemoteTarget[];
  hostKind: "github" | "daex" | "other";
  hostLabel: string;
  openPrNumbers: number[];
};

function rowRemoteHostKind(row: LaneDeleteRow): "github" | "daex" | "other" {
  const remoteMeta = remoteDeleteMeta(row);
  if (remoteMeta.isGithub) return "github";
  if (row.work?.remoteHostKind === "daex") return "daex";
  return "other";
}

function summarizeRemoteHostKinds(hostKinds: ReadonlySet<"github" | "daex" | "other">): {
  hostKind: "github" | "daex" | "other";
  hostLabel: string;
} {
  const hostKind: "github" | "daex" | "other" = hostKinds.size === 1
    ? [...hostKinds][0]!
    : hostKinds.size === 0
      ? "github"
      : "other";
  const hostLabel = hostKind === "github" ? "GitHub" : hostKind === "daex" ? BRAND.NAME : "remote";
  return { hostKind, hostLabel };
}

/** Collects all toggleable remote branch targets across ticked, non-done rows. */
export function summarizeBulkRemoteBranches(plan: LaneDeletePlan): BulkRemoteSummary {
  const eligible: BulkRemoteTarget[] = [];
  const selected: BulkRemoteTarget[] = [];
  const hostKinds = new Set<"github" | "daex" | "other">();
  const selectedPrSet = new Set<number>();
  const eligiblePrSet = new Set<number>();

  for (const row of plan.rows) {
    if (!row.ticked || row.target.leadDetails?.done) continue;
    const isCloud = row.target.place.kind === "cloud" || row.target.place.kind === "gone";
    if (row.target.place.kind !== "local" && !isCloud) continue;
    const remoteMeta = remoteDeleteMeta(row);
    if (remoteMeta.isLocalOnly) continue;
    const branches = effectiveBranchesForRow(row);
    for (const branch of branches) {
      if (branch.isProtected || branch.otherLaneNames.length > 0 || branch.otherLanesUnchecked) continue;
      const available = branch.isLaneBranch
        ? row.choices.githubBranch.fixed == null && (isCloud ? branch.existsRemote !== false : branch.existsRemote === true)
        : branch.existsRemote === true;
      if (!available) continue;
      const entry: BulkRemoteTarget = { row, branch };
      eligible.push(entry);
      const isSelected = isBranchSelected(row, plan, branch, "remote");
      if (isSelected) {
        selected.push(entry);
      }
      hostKinds.add(rowRemoteHostKind(row));
      const primaryName = branchName(row.target.branchRef);
      const matchingPrs = row.openPrs.filter((pr) => {
        const head = branchName(pr.headBranch);
        return head ? head === branch.name : (branch.isLaneBranch && !primaryName);
      });
      for (const pr of matchingPrs) {
        eligiblePrSet.add(pr.githubPrNumber);
        if (isSelected) selectedPrSet.add(pr.githubPrNumber);
      }
    }
  }

  const { hostKind, hostLabel } = summarizeRemoteHostKinds(hostKinds);
  // When any branches are selected, show the PRs that will actually close; when none are selected, preview eligible PRs.
  const openPrNumbers = [...(selected.length > 0 ? selectedPrSet : eligiblePrSet)].sort((a, b) => a - b);
  return {
    eligible,
    selected,
    hostKind,
    hostLabel,
    openPrNumbers,
  };
}

/** Human-readable fragment for footer summaries covering ALL selected remote branches (including manual shared picks). */
export function formatSelectedRemoteBranchesSummary(plan: LaneDeletePlan): string | null {
  let count = 0;
  const hostKinds = new Set<"github" | "daex" | "other">();
  for (const row of plan.rows) {
    if (!row.ticked || row.target.leadDetails?.done) continue;
    const isCloud = row.target.place.kind === "cloud" || row.target.place.kind === "gone";
    if (row.target.place.kind !== "local" && !isCloud) continue;
    if (remoteDeleteMeta(row).isLocalOnly) continue;
    const branches = effectiveBranchesForRow(row);
    for (const branch of branches) {
      if (branch.isProtected) continue;
      if (isBranchSelected(row, plan, branch, "remote")) {
        count += 1;
        hostKinds.add(rowRemoteHostKind(row));
      }
    }
  }
  if (count === 0) return null;
  const { hostKind, hostLabel } = summarizeRemoteHostKinds(hostKinds);
  const noun = count === 1 ? "branch" : "branches";
  return hostKind === "other"
    ? `${count} remote ${noun}`
    : `${count} ${hostLabel} ${noun}`;
}

/** Pinned bulk remote-branch toggle strip rendered directly above the dialog footer. */
export function LaneDeleteBulkRemoteBar({
  plan,
  disabled = false,
}: {
  plan: LaneDeletePlan;
  disabled?: boolean;
}) {
  const { eligible, selected, hostKind, hostLabel, openPrNumbers } = summarizeBulkRemoteBranches(plan);
  if (eligible.length === 0) return null;

  const allSelected = selected.length === eligible.length;
  const someSelected = selected.length > 0;
  const indeterminate = someSelected && !allSelected;

  const handleToggle = (next: boolean) => {
    // Apply per-row so `shared.githubBranch` stays false and never leaks onto
    // unticked, late-loaded, or shared/unverified lane branches.
    for (const { row, branch } of eligible) {
      if (branch.isLaneBranch) {
        plan.setChoice("githubBranch", next, row.target.key);
      } else {
        plan.setExtraBranch(row.target.key, branch.name, "remote", next);
      }
    }
    if (!next) {
      // Clear any stale remote selections left on unticked rows (including rows whose
      // risk check is currently pending, where effective `githubBranch.on` reads false)
      // so re-ticking them later does not unexpectedly delete remote branches.
      for (const row of plan.rows) {
        if (row.ticked || row.target.leadDetails?.done) continue;
        if (row.choices.githubBranch.on || row.own) {
          plan.setChoice("githubBranch", false, row.target.key);
        }
        const extra = plan.extraBranches[row.target.key]?.remote;
        if (extra) {
          for (const [name, on] of Object.entries(extra)) {
            if (on) plan.setExtraBranch(row.target.key, name, "remote", false);
          }
        }
      }
    }
  };

  const labelText = hostKind === "other"
    ? (eligible.length === 1 ? "Delete remote branch" : "Delete remote branches")
    : eligible.length === 1
      ? `Delete branch on ${hostLabel}`
      : `Delete branches on ${hostLabel}`;

  const countText = someSelected
    ? `${selected.length} of ${eligible.length}`
    : `${eligible.length} eligible`;

  const prWarning = openPrNumbers.length === 1
    ? `Closes PR #${openPrNumbers[0]}`
    : openPrNumbers.length > 1
      ? `Closes ${openPrNumbers.length} open PRs`
      : null;

  return (
    <div
      className="lane-del-bulk-remote"
      data-selected={someSelected ? "true" : undefined}
      data-disabled={disabled ? "true" : undefined}
      data-testid="lane-delete-bulk-remote-bar"
    >
      <label className="lane-del-bulk-remote-toggle">
        <DeleteCheck
          checked={allSelected}
          indeterminate={indeterminate}
          disabled={disabled}
          ariaLabel={`${labelText} (${countText})`}
          onChange={handleToggle}
        />
        <span className="lane-del-bulk-remote-icon" data-selected={someSelected ? "true" : undefined} aria-hidden>
          {hostKind === "github" ? <GithubLogo size={14} weight="fill" /> : <Cloud size={14} weight="duotone" />}
        </span>
        <span className="lane-del-bulk-remote-label">{labelText}</span>
        <span className="lane-del-bulk-remote-count">{countText}</span>
      </label>
      <div className="lane-del-bulk-remote-meta">
        {prWarning ? <span className="lane-del-pill" data-tone="warn">{prWarning}</span> : null}
        <span className="lane-del-pill" data-tone={someSelected ? "crit" : "muted"}>Permanent</span>
      </div>
    </div>
  );
}
