import { laneDisplayName, PRIMARY_LANE_DISPLAY_NAME } from "../../../shared/laneDisplayName";
import { machineNameForBinding } from "../../../shared/machineIdentity";
import { captureError } from "../../../shared/sentry/capture";
import React, { useEffect, useRef, useState } from "react";
import { useActiveRepositoryReader } from "../../state/repositoryScope";
import { requireLanePin } from "./laneMachines";
import {
  Archive,
  Trash,
  CircleNotch,
  Palette,
  FolderDashed,
  Cloud,
  PencilSimple,
} from "@phosphor-icons/react";
import { Button } from "../ui/Button";
import { Banner, type BannerModel } from "../ui/notice/Banner";
import { noticeKindModel, type NoticeKind } from "../ui/notice/noticeKind";
import { BranchIcon, LaneIcon } from "../ui/vcsIcons";
import { LaneEmojiGlyph } from "./LaneEmojiGlyph";
import type {
  LaneReclaimRisk,
  LaneSummary,
  OpenProjectBinding,
} from "../../../shared/types";
import { DELETED_LANE_KEEP_DAYS } from "../../../shared/laneCleanup";
import { LaneDialogShell } from "./LaneDialogShell";
import { LinearMark } from "./linearBrand";
import { showToast } from "../app/toast/toastStore";
import {
  DeletedLanesLink,
  jumpToLaneDeleteBlocker,
  LaneDeleteFooterStatus,
  LaneDeleteForm,
  laneDeleteLabel,
} from "./laneDelete/LaneDeleteForm";
import { branchName, useLaneDelete, type LaneDeletePick, type LaneDeleteTarget } from "./laneDelete/laneDeletePlan";
import type { RunLaneDeletesResult } from "./laneDelete/laneDeleteRun";
import { INPUT_CLASS_NAME } from "./laneDialogTokens";
import { LaneColorPicker } from "./LaneColorPicker";
import { colorsInUse, getLaneAccent, laneColorName } from "./laneColorPalette";
import { laneEmojiForDisplay } from "../../../shared/laneEmoji";
import { LaneEmojiPicker } from "./LaneEmojiPicker";
import { isImeComposing } from "../../lib/imeComposition";
import { ipcErrorMessage, sentenceCase } from "../../lib/format";
import { formatBytes } from "../../../shared/formatting";
import { CloudLaneComputerPanel } from "../cloudLane/CloudLaneComputerPanel";
import { BRAND } from "../../../shared/brand";

const MANAGE_LANE_TITLE_CLASS = "truncate text-xl font-semibold tracking-tight sm:text-2xl";

/** A rename being typed: which lane, and the name so far. Null: not renaming. */
type RenameDraft = { laneId: string; name: string } | null;

function ManageLaneRenameControls({
  lane,
  allLanes,
  onRenamed,
  runtimePin,
  nameColor,
  draft,
  onDraftChange,
}: {
  lane: LaneSummary;
  allLanes: LaneSummary[];
  onRenamed?: () => void | Promise<void>;
  /** The managed lanes' machine. Null: nothing is sent. */
  runtimePin: OpenProjectBinding | null | undefined;
  nameColor: string;
  /**
   * Held by the dialog's owner, outside the dialog's body: the body is dropped
   * while its page is parked, and a typed name must survive a project switch.
   */
  draft: RenameDraft;
  onDraftChange: (next: RenameDraft) => void;
}) {
  const editing = draft != null && draft.laneId === lane.id;
  const draftName = editing ? draft.name : lane.name;
  const setDraftName = (name: string) => onDraftChange({ laneId: lane.id, name });
  const [renameBusy, setRenameBusy] = useState(false);
  const [renameError, setRenameError] = useState<string | null>(null);

  useEffect(() => {
    if (!editing) setRenameError(null);
  }, [editing]);

  const trimmedDraft = draftName.trim();
  const unchanged = trimmedDraft === lane.name.trim();
  const duplicateLane = allLanes.find(
    (candidate) => candidate.id !== lane.id
      && candidate.archivedAt == null
      && candidate.name.trim().toLowerCase() === trimmedDraft.toLowerCase(),
  );
  const canSave = Boolean(trimmedDraft) && !unchanged && !duplicateLane && !renameBusy;
  const canRename = lane.laneType !== "primary";

  const setLaneEmoji = async (emoji: string | null) => {
    setRenameBusy(true);
    setRenameError(null);
    try {
      const args = { laneId: lane.id, emoji };
      await window.ade.lanes.updateAppearance(args, requireLanePin(runtimePin));
      await onRenamed?.();
    } catch (error) {
      setRenameError(ipcErrorMessage(error) || "Couldn't change the lane's emoji. Try again.");
    } finally {
      setRenameBusy(false);
    }
  };

  const cancelEdit = () => {
    onDraftChange(null);
    setRenameError(null);
  };

  const saveRename = async () => {
    if (!canSave) return;
    setRenameBusy(true);
    setRenameError(null);
    try {
      const args = { laneId: lane.id, name: trimmedDraft };
      await window.ade.lanes.rename(args, requireLanePin(runtimePin));
      onDraftChange(null);
      await onRenamed?.();
    } catch (error) {
      setRenameError(ipcErrorMessage(error) || "Couldn't rename the lane. Try again.");
    } finally {
      setRenameBusy(false);
    }
  };

  if (!canRename) {
    return (
      <span className={MANAGE_LANE_TITLE_CLASS} style={{ color: nameColor }}>{laneDisplayName(lane)}</span>
    );
  }

  if (!editing) {
    return (
      <div className="flex min-w-0 items-center gap-1.5">
        <span className={MANAGE_LANE_TITLE_CLASS} style={{ color: nameColor }}>{laneDisplayName(lane)}</span>
        <button
          type="button"
          aria-label="Rename lane"
          title="Rename lane"
          data-tour="lanes.manageDialog.rename"
          className="inline-flex shrink-0 items-center justify-center rounded-md p-1 text-muted-fg/70 transition hover:bg-fg/[0.06] hover:text-fg"
          onClick={() => setDraftName(lane.name)}
        >
          <PencilSimple size={14} />
        </button>
      </div>
    );
  }

  const laneEmoji = laneEmojiForDisplay(lane.emoji, lane.icon);
  return (
    <div className="min-w-0 space-y-2">
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <div className="mt-2 flex h-11 min-w-[12rem] flex-1 items-center gap-1 rounded-lg border border-fg/[0.06] bg-fg/[0.03] px-2 transition-colors focus-within:border-accent/40">
          <LaneEmojiPicker
            value={laneEmoji}
            onChange={(emoji) => { void setLaneEmoji(emoji); }}
            disabled={renameBusy}
            label="Lane emoji"
            trigger={(
              <button
                type="button"
                className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-md text-base text-fg transition hover:bg-fg/[0.08] focus-visible:outline focus-visible:outline-1 focus-visible:outline-accent disabled:opacity-45"
                aria-label={laneEmoji
                  ? `Change lane emoji, current ${laneEmoji}`
                  : "Choose lane emoji"}
                title="Lane emoji"
                disabled={renameBusy}
              >
                {laneEmoji || <span className="text-sm text-muted-fg">＋</span>}
              </button>
            )}
          />
          <input
            type="text"
            value={draftName}
            autoFocus
            aria-label="Lane name"
            className="h-full min-w-0 flex-1 bg-transparent px-1 text-sm text-fg outline-none"
            onChange={(event) => setDraftName(event.target.value)}
            onKeyDown={(event) => {
              if (isImeComposing(event)) return;
              if (event.key === "Enter") {
                event.preventDefault();
                void saveRename();
              }
              if (event.key === "Escape") {
                event.preventDefault();
                cancelEdit();
              }
            }}
          />
        </div>
        <div className="flex shrink-0 items-center gap-1.5">
          <Button
            type="button"
            size="sm"
            disabled={!canSave}
            onClick={() => { void saveRename(); }}
          >
            {renameBusy ? <CircleNotch size={14} className="animate-spin" /> : "Save"}
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={renameBusy}
            onClick={cancelEdit}
          >
            Cancel
          </Button>
        </div>
      </div>
      {duplicateLane ? (
        <div className="text-xs text-red-300">A lane named &quot;{laneDisplayName(duplicateLane)}&quot; already exists.</div>
      ) : null}
      {renameError ? (
        <Banner
          layout="inline"
          model={{
            id: "manage-lane-rename-error",
            tone: "error",
            title: renameError,
            report: { surface: "manage_lane_rename" },
            dismiss: { onDismiss: () => setRenameError(null) },
          }}
        />
      ) : null}
    </div>
  );
}

function ManageLaneHeaderDetails({
  lanes,
  isBatch,
  hideBatchList = false,
  cloudCount = 0,
  machineName,
}: {
  lanes: LaneSummary[];
  isBatch: boolean;
  /** On the Delete tab, the interactive lane list lives in the single scrolling body instead of repeating here. */
  hideBatchList?: boolean;
  cloudCount?: number;
  machineName?: string | null;
}) {
  if (isBatch) {
    if (hideBatchList) {
      const localCount = Math.max(0, lanes.length - cloudCount);
      const parts = [
        localCount > 0 ? `${localCount} local` : null,
        cloudCount > 0 ? `${cloudCount} ${BRAND.CLOUD_NAME}` : null,
      ].filter(Boolean);
      return (
        <div data-tour="lanes.manageDialog.laneInfo" className="text-xs text-muted-fg/75">
          {parts.length ? parts.join(" · ") : `${lanes.length} lanes selected`}
        </div>
      );
    }
    return (
      <div data-tour="lanes.manageDialog.laneInfo" className="flex flex-wrap items-center gap-1.5 text-xs">
        {lanes.map((lane) => (
          <span key={lane.id} className="inline-flex items-center gap-1 rounded-md border border-fg/[0.08] bg-fg/[0.03] px-2 py-0.5">
            <LaneEmojiGlyph
              emoji={lane.emoji}
              icon={lane.icon}
              className="shrink-0 text-[11px] leading-none"
              fallback={<LaneIcon size={11} className="shrink-0 text-muted-fg/60" />}
            />
            <span className="font-medium text-fg">{laneDisplayName(lane)}</span>
            {lane.status.dirty ? (
              <span className="text-[10px] font-medium text-amber-400">· dirty</span>
            ) : null}
          </span>
        ))}
      </div>
    );
  }

  const lane = lanes[0];
  if (!lane) return null;

  return (
    <div data-tour="lanes.manageDialog.laneInfo" className="min-w-0">
      <dl className="space-y-1 text-xs">
        <div className="grid grid-cols-[62px_1fr] items-center gap-x-3">
          <dt className="text-muted-fg/60">Branch</dt>
          <dd className="flex min-w-0 items-center gap-2">
            <span className="min-w-0 truncate font-mono text-fg/85">{branchName(lane.branchRef)}</span>
            {lane.status.dirty ? (
              <span className="shrink-0 whitespace-nowrap rounded-md bg-amber-500/10 px-1.5 py-0.5 text-[10px] font-medium text-amber-400">
                Uncommitted changes
              </span>
            ) : null}
          </dd>
        </div>
        {machineName ? (
          <div className="grid grid-cols-[62px_1fr] items-center gap-x-3">
            <dt className="text-muted-fg/60">Computer</dt>
            <dd className="min-w-0 truncate text-fg/80">{machineName}</dd>
          </div>
        ) : null}
        <div className="grid grid-cols-[62px_1fr] items-center gap-x-3">
          <dt className="text-muted-fg/60">Path</dt>
          <dd className="min-w-0 truncate text-fg/75" title={lane.worktreePath}>{lane.worktreePath}</dd>
        </div>
      </dl>
    </div>
  );
}

/**
 * What a lane archive/delete left to say: ADE failing (`failure`), or the
 * person's or the machine's state (`status`: a cancelled delete, an offline
 * machine). A delete that finished with leftovers is a `status` that still
 * offers Report (`reportable`).
 */
export type LaneActionError = { message: string; kind: NoticeKind; reportable?: boolean };

export function laneActionErrorTone(error: LaneActionError): Pick<BannerModel, "tone" | "report"> {
  const report = { surface: "lane_action", technicalDetail: error.message };
  return noticeKindModel(error.kind, error.kind === "failure" || error.reportable ? report : undefined);
}

export type ManageLaneTab = "computer" | "appearance" | "archive" | "delete";

type ManageLaneTabDef = {
  id: ManageLaneTab;
  label: string;
  icon: typeof Palette;
};

type ManageLaneTabTone = "delete" | "accent" | "neutral";

const TAB_PANEL_TONE_CLASS: Record<ManageLaneTabTone, string> = {
  delete: "border-red-500/25 bg-gradient-to-br from-red-500/[0.1] via-red-950/20 to-transparent",
  accent: "border-accent/25 bg-gradient-to-br from-accent/[0.1] via-accent/[0.02] to-transparent",
  neutral: "border-fg/[0.08] bg-gradient-to-br from-fg/[0.06] via-fg/[0.02] to-transparent",
};

function ManageLaneTabPanel({
  tone,
  children,
}: {
  tone: ManageLaneTabTone;
  children: React.ReactNode;
}) {
  const toneClass = TAB_PANEL_TONE_CLASS[tone];

  return (
    <section className={`relative overflow-hidden rounded-xl border p-4 shadow-card ${toneClass}`}>
      <div className="pointer-events-none absolute inset-x-8 top-0 h-px bg-gradient-to-r from-transparent via-fg/15 to-transparent" />
      {children}
    </section>
  );
}

function ManageLaneTabBar({
  tabs,
  active,
  onChange,
}: {
  tabs: ManageLaneTabDef[];
  active: ManageLaneTab;
  onChange: (tab: ManageLaneTab) => void;
}) {
  return (
    <div
      role="tablist"
      aria-label="Manage lane actions"
      className="grid gap-1 rounded-xl border border-fg/[0.08] bg-black/25 p-1"
      style={{ gridTemplateColumns: `repeat(${tabs.length}, minmax(0, 1fr))` }}
    >
      {tabs.map((tab) => {
        const isActive = active === tab.id;
        const Icon = tab.icon;
        const isDelete = tab.id === "delete";
        let activeStateClass: string;
        if (!isActive) {
          activeStateClass = "text-muted-fg/80 hover:bg-fg/[0.04] hover:text-fg";
        } else if (isDelete) {
          activeStateClass = "bg-red-500/20 text-red-200 shadow-sm ring-1 ring-red-400/20";
        } else {
          activeStateClass = "bg-accent/20 text-accent shadow-sm ring-1 ring-accent/25";
        }
        return (
          <button
            key={tab.id}
            type="button"
            role="tab"
            aria-selected={isActive}
            onClick={() => onChange(tab.id)}
            className={`inline-flex h-9 items-center justify-center gap-1.5 rounded-lg px-2 text-[11px] font-medium transition-all ${activeStateClass}`}
          >
            <Icon size={14} weight={isActive ? "fill" : "regular"} />
            <span className="truncate">{tab.label}</span>
          </button>
        );
      })}
    </div>
  );
}

export function ManageLaneDialog({
  open,
  onOpenChange,
  managedLane,
  managedLanes,
  allLanes,
  deleteTargets,
  laneActionBusy,
  laneActionStatus,
  laneActionError,
  onArchive,
  onDelete,
  onAppearanceChanged,
  runtimePin,
  initialTab,
  cloudLaneIds,
  resting = false,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  managedLane: LaneSummary | null;
  managedLanes?: LaneSummary[];
  allLanes: LaneSummary[];
  /** What the Delete tab deletes: one for each lane here that can go. */
  deleteTargets: readonly LaneDeleteTarget[];
  laneActionBusy: boolean;
  laneActionStatus: string | null;
  laneActionError: LaneActionError | null;
  /** Resolves true when every lane was archived. */
  onArchive: () => Promise<boolean>;
  /** Deletes what the person confirmed (`useLaneDeleteRun`). Return the result so failures stay inline for retry. */
  onDelete: (picks: LaneDeletePick[]) => Promise<RunLaneDeletesResult> | void;
  onAppearanceChanged?: () => void | Promise<void>;
  /** The managed lanes' machine. Null: nothing is sent. */
  runtimePin: OpenProjectBinding | null | undefined;
  /** Tab to open on, e.g. "archive" for the sidebar's "Archive all". Defaults to Delete. */
  initialTab?: ManageLaneTab | null;
  /** The lanes here that live on their own DAEX Cloud computer: their Computer tab, and what Archive says. */
  cloudLaneIds?: ReadonlySet<string> | null;
  /**
   * The lane's ADE Cloud computer sleeps: only what the account does without a
   * wake shows (Computer, Archive, Delete). Appearance needs the computer.
   */
  resting?: boolean;
}) {
  const lanes = managedLanes?.length ? managedLanes : managedLane ? [managedLane] : [];
  const isBatch = lanes.length > 1;
  const allPrimary = lanes.length > 0 && lanes.every((l) => l.laneType === "primary");
  const cloudLanes = cloudLaneIds?.size ? lanes.filter((l) => cloudLaneIds.has(l.id) && l.laneType !== "primary") : [];
  const localLanes = cloudLanes.length ? lanes.filter((l) => !cloudLaneIds?.has(l.id)) : lanes;
  const onlyCloud = cloudLanes.length > 0 && localLanes.every((l) => l.laneType === "primary");
  const singleLane = !isBatch ? lanes[0] ?? null : null;
  const singleCloud = singleLane != null && cloudLanes.length === 1;

  const singleLaneId = singleLane?.id ?? null;
  const singleLaneType = singleLane?.laneType ?? null;
  // Effects key on the pin's key: a rebuilt pin is the same machine.
  const runtimePinKey = runtimePin?.key ?? null;
  const runtimePinRef = useRef(runtimePin);
  runtimePinRef.current = runtimePin;
  // Linear is read and written through the repository's reader copy.
  const linearPin = useActiveRepositoryReader(open);
  const [reclaimRisk, setReclaimRisk] = useState<LaneReclaimRisk | null>(null);
  const [reclaimConfirm, setReclaimConfirm] = useState("");
  const [discardDirtyConfirmed, setDiscardDirtyConfirmed] = useState(false);
  const [reclaimBusy, setReclaimBusy] = useState(false);
  const [reclaimError, setReclaimError] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<ManageLaneTab>("delete");
  const [deleteRunning, setDeleteRunning] = useState(false);
  const [deleteRetry, setDeleteRetry] = useState(false);
  const [completedDeleteKeys, setCompletedDeleteKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [deleteRowErrors, setDeleteRowErrors] = useState<Readonly<Record<string, string>>>({});
  const effectiveDeleteTargets = React.useMemo<readonly LaneDeleteTarget[]>(() => deleteTargets.map((target) => (
    completedDeleteKeys.has(target.key)
      ? {
        ...target,
        place: { kind: "chats", remove: async () => undefined },
        fixed: { ticked: false, why: "Deleted" },
      }
      : target
  )), [deleteTargets, completedDeleteKeys]);
  const deletePlan = useLaneDelete({ targets: effectiveDeleteTargets, active: open });
  // Archiving a lane whose Linear issue is still open can also cancel the issue.
  const openLinearIssue = singleLane?.linearIssue
    && singleLane.linearIssue.stateType !== "completed"
    && singleLane.linearIssue.stateType !== "canceled"
    ? singleLane.linearIssue
    : null;
  const [cancelLinearIssue, setCancelLinearIssue] = useState(false);
  // The rename being typed (`ManageLaneRenameControls`), kept here so a
  // project switch with the dialog open keeps it.
  const [renameDraft, setRenameDraft] = useState<RenameDraft>(null);
  useEffect(() => {
    setCancelLinearIssue(false);
  }, [singleLaneId]);
  // Runs only after the archive succeeded.
  const cancelLinkedIssueIfAsked = async (): Promise<void> => {
    if (!openLinearIssue || !cancelLinearIssue) return;
    try {
      const cancel = window.ade?.cto?.cancelLinearIssue;
      if (!cancel) throw new Error("Linear is not available in this window.");
      if (!linearPin) throw new Error("Connect a computer to cancel the issue in Linear.");
      const result = await cancel(openLinearIssue.id, linearPin);
      if (result.canceled) showToast({ tone: "success", title: `${openLinearIssue.identifier} canceled in Linear` });
    } catch (err) {
      showToast({
        tone: "warning",
        title: `Could not cancel ${openLinearIssue.identifier}`,
        message: err instanceof Error ? err.message : "Linear request failed. The lane was still archived.",
      });
    }
  };

  const tabDefs = React.useMemo((): ManageLaneTabDef[] => {
    return [
      { id: "delete" as const, label: "Delete", icon: Trash, show: true },
      { id: "appearance" as const, label: "Appearance", icon: Palette, show: !!singleLaneType && !resting },
      { id: "archive" as const, label: "Archive", icon: Archive, show: !resting || singleCloud },
      // A DAEX Cloud lane's computer: its size, sleep, free it.
      { id: "computer" as const, label: "Computer", icon: Cloud, show: singleCloud },
    ]
      .filter((t) => t.show)
      .map(({ show: _, ...tab }) => tab);
  }, [resting, singleCloud, singleLaneType]);
  // Every lane opens on Delete. Callers can pick another tab ("Archive all" opens on Archive).
  const defaultTab = React.useMemo((): ManageLaneTab => {
    if (initialTab && tabDefs.some((tab) => tab.id === initialTab)) return initialTab;
    return tabDefs.some((tab) => tab.id === "delete") ? "delete" : tabDefs[0]?.id ?? "archive";
  }, [initialTab, tabDefs]);

  // Reset transient state when dialog closes or active lane changes.
  useEffect(() => {
    if (!open) {
      setRenameDraft(null);
      setReclaimRisk(null);
      setReclaimConfirm("");
      setDiscardDirtyConfirmed(false);
      setReclaimError(null);
      setDeleteRunning(false);
      setDeleteRetry(false);
      setCompletedDeleteKeys(new Set());
      setDeleteRowErrors({});
      return;
    }
    setActiveTab(defaultTab);
  }, [open, singleLaneId, isBatch, defaultTab]);

  // What the folder's space costs, for this lane alone.
  useEffect(() => {
    setReclaimRisk(null);
    const getReclaimRisk = window.ade.lanes.getReclaimRisk;
    const pin = runtimePinRef.current;
    if (!open || !singleLaneId || singleLaneType === "primary" || singleCloud || !pin || typeof getReclaimRisk !== "function") return;
    let cancelled = false;
    getReclaimRisk({ laneId: singleLaneId }, pin)
      .then((risk) => {
        if (cancelled) return;
        setReclaimRisk(risk);
        setDiscardDirtyConfirmed(false);
      })
      .catch(() => {
        // best-effort — pre-flight is informational only
      });
    return () => {
      cancelled = true;
    };
  }, [open, runtimePinKey, singleCloud, singleLaneId, singleLaneType]);

  const reclaimBlocked = reclaimRisk?.blockedReasons.some((reason) => reason.disposition === "blocked") ?? false;

  const archiveAndReclaim = async () => {
    if (
      !singleLane
      || !reclaimRisk
      || reclaimConfirm !== "RECLAIM"
      || (reclaimRisk.dirty && !discardDirtyConfirmed)
    ) return;
    setReclaimBusy(true);
    setReclaimError(null);
    try {
      const args = {
        laneId: singleLane.id,
        confirmation: "RECLAIM" as const,
        ignoredFilesReview: reclaimRisk.ignoredFilesReview,
        ...(reclaimRisk.dirty && discardDirtyConfirmed ? { forceDirty: true } : {}),
      };
      await window.ade.lanes.archiveAndReclaim(args, requireLanePin(runtimePin));
      void cancelLinkedIssueIfAsked();
      await onAppearanceChanged?.();
      onOpenChange(false);
    } catch (error) {
      setReclaimError(error instanceof Error ? error.message : "Could not reclaim this lane");
    } finally {
      setReclaimBusy(false);
    }
  };

  useEffect(() => {
    if (tabDefs.some((tab) => tab.id === activeTab)) return;
    setActiveTab(defaultTab);
  }, [activeTab, defaultTab, tabDefs]);

  const singleMachineName = singleCloud
    ? BRAND.CLOUD_NAME
    : deleteTargets[0]?.machineName ?? (runtimePin ? machineNameForBinding(runtimePin) : "This computer");
  const headerExtra =
    lanes.length > 0 && !allPrimary
      ? (
          <ManageLaneHeaderDetails
            lanes={lanes}
            isBatch={isBatch}
            hideBatchList={activeTab === "delete"}
            cloudCount={cloudLanes.length}
            machineName={singleMachineName}
          />
        )
      : undefined;

  const isDeleteTabActive = open && lanes.length > 0 && !allPrimary && activeTab === "delete";
  const activeDeletePicked = deletePlan.picked.filter((row) => !completedDeleteKeys.has(row.target.key));
  const deleteSummaryText = (() => {
    if (!isDeleteTabActive) return null;
    if (isBatch) {
      const stayed = Math.max(0, deleteTargets.length - completedDeleteKeys.size - activeDeletePicked.length);
      const parts = [
        activeDeletePicked.length > 0 ? `Deletes ${activeDeletePicked.length} ${activeDeletePicked.length === 1 ? "lane" : "lanes"}` : null,
        stayed > 0 ? `${stayed} ${stayed === 1 ? "stays" : "stay"}` : null,
        completedDeleteKeys.size > 0 ? `${completedDeleteKeys.size} deleted` : null,
      ].filter(Boolean);
      return parts.join(" · ") || null;
    }
    const reclaimableText = reclaimRisk && reclaimRisk.reclaimableBytes > 0
      ? `Frees about ${formatBytes(reclaimRisk.reclaimableBytes)}`
      : null;
    return [singleMachineName, reclaimableText].filter(Boolean).join(" · ") || null;
  })();

  const firstDeleteErrorKey = Object.keys(deleteRowErrors).find((key) => !completedDeleteKeys.has(key));
  const deleteExtraBlocker = !deletePlan.blockers.length && firstDeleteErrorKey
    ? { key: firstDeleteErrorKey, text: deleteRowErrors[firstDeleteErrorKey]!, tone: "blocker" as const }
    : null;

  const handleConfirmDelete = async () => {
    if (laneActionBusy || deleteRunning || deletePlan.blocked != null) return;
    const picks = deletePlan.picks().filter((pick) => !completedDeleteKeys.has(pick.target.key));
    if (!picks.length) return;
    setDeleteRunning(true);
    setDeleteRowErrors({});
    try {
      const result = await onDelete(picks);
      if (!result) return;
      if (result.freshWork && Object.keys(result.freshWork).length) {
        deletePlan.applyFreshWork(result.freshWork);
      }
      if (result.done) {
        onOpenChange(false);
        return;
      }
      const nextCompleted = new Set(completedDeleteKeys);
      const nextErrors: Record<string, string> = {};
      for (const outcome of result.outcomes) {
        const key = outcome.pick.target.key;
        if (outcome.deleted) {
          nextCompleted.add(key);
        } else if (!result.preflightFailed || outcome.stays.length > 0) {
          nextErrors[key] = outcome.stays.join(" ") || "This lane couldn't be deleted.";
          // Freeze confirmed choices on failed lanes so retry never silently changes scope.
          deletePlan.setChoice("localBranch", outcome.pick.choices.localBranch, key);
          deletePlan.setChoice("githubBranch", outcome.pick.choices.githubBranch, key);
          deletePlan.setChoice("keepChats", outcome.pick.choices.keepChats, key);
          if (!result.freshWork?.[key]) deletePlan.checkAgain(key);
        }
      }
      setCompletedDeleteKeys(nextCompleted);
      setDeleteRowErrors(nextErrors);
      setDeleteRetry(true);
      const jumpKey = Object.keys(nextErrors)[0];
      if (jumpKey) window.requestAnimationFrame(() => jumpToLaneDeleteBlocker(jumpKey));
    } finally {
      setDeleteRunning(false);
    }
  };

  const deleteProgressSummary = completedDeleteKeys.size > 0
    ? {
      deleted: completedDeleteKeys.size,
      remaining: deleteTargets.filter((target) => !completedDeleteKeys.has(target.key)).length,
      noun: completedDeleteKeys.size === 1 ? "lane" : "lanes",
    }
    : null;

  const laneAccent = singleLane
    ? getLaneAccent(singleLane, Math.max(0, allLanes.findIndex((candidate) => candidate.id === singleLane.id)))
    : undefined;
  const dialogTitle = isBatch
    ? `${lanes.length} lanes`
    : singleLane ? laneDisplayName(singleLane) : "Lane";
  const titleContent = isBatch
    ? (
        <span className={MANAGE_LANE_TITLE_CLASS}>{dialogTitle}</span>
      )
    : singleLane && laneAccent
      ? (
          <ManageLaneRenameControls
            lane={singleLane}
            allLanes={allLanes}
            onRenamed={onAppearanceChanged}
            runtimePin={runtimePin}
            nameColor={laneAccent}
            draft={renameDraft}
            onDraftChange={setRenameDraft}
          />
        )
      : undefined;

  return (
    <LaneDialogShell
      open={open}
      onOpenChange={onOpenChange}
      title={dialogTitle}
      titleContent={titleContent}
      headerExtra={headerExtra}
      tone={isDeleteTabActive ? "error" : "neutral"}
      width={isBatch ? "min(640px, calc(100vw - 1rem))" : "min(580px, calc(100vw - 1rem))"}
      busy={laneActionBusy || deleteRunning}
      // The rename pencil is the first control; focusing it on open drew a ring.
      preventAutoFocus
      footerStart={isDeleteTabActive ? (
        <LaneDeleteFooterStatus
          plan={deletePlan}
          summaryText={deleteSummaryText}
          extraBlocker={deleteExtraBlocker}
        />
      ) : undefined}
      actions={isDeleteTabActive ? [
        {
          label: deleteRunning ? "Deleting…" : laneDeleteLabel(deletePlan, { retry: deleteRetry, completedKeys: completedDeleteKeys }),
          variant: "solid",
          disabled: laneActionBusy || deleteRunning || deletePlan.blocked != null,
          onClick: () => { void handleConfirmDelete(); },
        },
        {
          label: completedDeleteKeys.size > 0 ? "Close" : "Cancel",
          variant: "secondary",
          disabled: laneActionBusy || deleteRunning,
          onClick: () => onOpenChange(false),
        },
      ] : undefined}
    >
      {lanes.length === 0 ? (
        <div className="py-4 text-sm text-muted-fg">Select a lane first.</div>
      ) : allPrimary ? (
        <div className="rounded-lg border border-fg/[0.06] bg-fg/[0.02] px-3 py-3 text-sm text-muted-fg">
          The main checkout cannot be archived or deleted. Close this dialog or pick another lane.
        </div>
      ) : (
        <div className="space-y-4" data-tour="lanes.manageDialog">
          <ManageLaneTabBar tabs={tabDefs} active={activeTab} onChange={setActiveTab} />

          {activeTab === "computer" && singleLane && singleCloud ? (
            <ManageLaneTabPanel tone="neutral">
              <CloudLaneComputerPanel
                pin={runtimePin}
                laneId={singleLane.id}
                laneName={laneDisplayName(singleLane)}
                onClose={() => onOpenChange(false)}
                onDelete={() => setActiveTab("delete")}
              />
            </ManageLaneTabPanel>
          ) : null}

          {activeTab === "appearance" && singleLane ? (
            <ManageLaneTabPanel tone="accent">
              <AppearanceSection
                lane={singleLane}
                allLanes={allLanes}
                disabled={laneActionBusy}
                onChanged={onAppearanceChanged}
                runtimePin={runtimePin}
              />
            </ManageLaneTabPanel>
          ) : null}

          {activeTab === "archive" ? (
            <ManageLaneTabPanel tone="neutral">
              <p className="text-xs leading-relaxed text-muted-fg/75">
                {onlyCloud
                  ? `Hides ${isBatch ? "the lanes" : "the lane"} from active work. ${isBatch ? "Their" : "Its"} work and chats stay, and you can bring ${isBatch ? "them" : "it"} back from Settings › Deleted & Archived.`
                  : "Choose whether to keep the local files or reclaim their disk space. Both choices keep the lane, branch, chats, and metadata."}
              </p>
              {openLinearIssue ? (
                <label className="mt-3 flex items-center gap-2 rounded-lg border border-fg/[0.08] bg-fg/[0.02] px-3 py-2 text-xs text-muted-fg/80">
                  <input
                    type="checkbox"
                    checked={cancelLinearIssue}
                    onChange={(event) => setCancelLinearIssue(event.target.checked)}
                    disabled={laneActionBusy || reclaimBusy}
                  />
                  <LinearMark size={12} />
                  <span>
                    Also cancel <span className="font-mono text-fg/85">{openLinearIssue.identifier}</span> in Linear
                    <span className="text-muted-fg/55"> · it is {openLinearIssue.stateName} now</span>
                  </span>
                </label>
              ) : null}
              <div className="mt-3 grid gap-2 sm:grid-cols-2">
                <div className="rounded-xl border border-fg/[0.08] bg-fg/[0.025] p-3">
                  <div className="flex items-center gap-2 text-sm font-semibold text-fg">
                    <Archive size={16} className="text-accent" />
                    Archive
                  </div>
                  <p className="mt-1.5 text-xs leading-relaxed text-muted-fg/70">
                    {onlyCloud ? "Its next message picks up where it left off." : "Hides the lane from active work. Its worktree and generated files stay on disk."}
                  </p>
                  <div className="mt-3">
                    <Button
                      size="sm"
                      variant="outline"
                      data-tour="lanes.manageDialog.archive"
                      disabled={laneActionBusy || reclaimBusy}
                      onClick={() => {
                        void onArchive()
                          .then((archived) => (archived ? cancelLinkedIssueIfAsked() : undefined))
                          .catch((error) => {
                            captureError(error, { fingerprint: ["lanes", "archive-dialog"] });
                          });
                      }}
                    >
                      {isBatch ? `Archive ${lanes.length} lanes` : onlyCloud ? "Archive lane" : "Archive and keep files"}
                    </Button>
                  </div>
                </div>
                {!isBatch && !singleCloud && singleLane?.laneType === "worktree" ? (
                  <div className="rounded-xl border border-fg/[0.08] bg-fg/[0.025] p-3">
                    <div className="flex items-center justify-between gap-2">
                      <div className="flex items-center gap-2 text-sm font-semibold text-fg">
                        <FolderDashed size={16} className="text-accent" />
                        Archive &amp; reclaim
                      </div>
                      <span className="text-xs font-semibold tabular-nums text-muted-fg">
                        {reclaimRisk ? formatBytes(reclaimRisk.reclaimableBytes) : "Measuring…"}
                      </span>
                    </div>
                    <p className="mt-1.5 text-xs leading-relaxed text-muted-fg/70">
                      Removes the local worktree and {BRAND.NAME}-generated lane data. Restoring the lane recreates its worktree.
                    </p>
                    {reclaimRisk?.blockedReasons.map((reason) => (
                      <Banner
                        key={reason.code}
                        model={{
                          id: `lane-reclaim-blocked-${reason.code}`,
                          tone: "warning",
                          title: reason.message,
                          detail: reason.detail && <span data-ph-mask="">{reason.detail}</span>,
                        }}
                        layout="inline"
                        style={{ marginTop: 8 }}
                      />
                    ))}
                    {reclaimRisk?.dirty ? (
                      <label className="mt-3 flex items-start gap-2 text-[11px] leading-relaxed text-amber-100/80">
                        <input
                          type="checkbox"
                          checked={discardDirtyConfirmed}
                          onChange={(event) => setDiscardDirtyConfirmed(event.target.checked)}
                          disabled={reclaimBusy || laneActionBusy}
                          className="mt-0.5"
                        />
                        <span>Discard uncommitted changes in this lane. {BRAND.NAME} keeps a copy for {DELETED_LANE_KEEP_DAYS} days in{" "}<DeletedLanesLink onBeforeNavigate={() => onOpenChange(false)} />.</span>
                      </label>
                    ) : null}
                    <label className="mt-3 block text-[11px] text-muted-fg/80">
                      Type <strong className="text-fg">RECLAIM</strong> to confirm
                      <input
                        value={reclaimConfirm}
                        onChange={(event) => setReclaimConfirm(event.target.value)}
                        disabled={reclaimBusy || laneActionBusy}
                        className={`${INPUT_CLASS_NAME} mt-1.5 w-full text-xs`}
                      />
                    </label>
                    {reclaimError ? (
                      <Banner
                        model={{ id: "lane-reclaim-error", tone: "error", title: reclaimError }}
                        layout="inline"
                        style={{ marginTop: 8 }}
                      />
                    ) : null}
                    <div className="mt-3">
                      <Button
                        size="sm"
                        variant="primary"
                        disabled={
                          !reclaimRisk
                          || laneActionBusy
                          || reclaimBusy
                          || reclaimBlocked
                          || (reclaimRisk.dirty && !discardDirtyConfirmed)
                          || reclaimConfirm !== "RECLAIM"
                        }
                        onClick={() => { void archiveAndReclaim(); }}
                      >
                        {reclaimBusy ? <CircleNotch size={13} className="animate-spin" /> : <FolderDashed size={13} />}
                        {reclaimBusy
                          ? "Reclaiming…"
                          : !reclaimRisk
                            ? "Measuring…"
                            : reclaimBlocked
                              ? "Cannot reclaim this folder"
                              : reclaimRisk.dirty && !discardDirtyConfirmed
                                ? "Confirm discarded changes"
                                : `Reclaim ${formatBytes(reclaimRisk.reclaimableBytes)}`}
                      </Button>
                    </div>
                  </div>
                ) : null}
              </div>
              {laneActionBusy ? (
                <div className="mt-3 flex items-center gap-2 text-xs text-muted-fg" role="status" aria-live="polite">
                  <CircleNotch size={14} className="shrink-0 animate-spin" />
                  <span>{laneActionStatus ?? "Working…"}</span>
                </div>
              ) : null}
              {laneActionError ? (
                <Banner
                  model={{
                    id: "lane-action-error",
                    ...laneActionErrorTone(laneActionError),
                    ariaLabel: laneActionError.message,
                    title: <span style={{ whiteSpace: "pre-wrap" }}>{laneActionError.message}</span>,
                  }}
                  layout="inline"
                  style={{ marginTop: 12 }}
                />
              ) : null}
            </ManageLaneTabPanel>
          ) : null}

          {activeTab === "delete" ? (
            <div data-tour="lanes.manageDialog.delete">
              <LaneDeleteForm
                plan={deletePlan}
                disabled={laneActionBusy || deleteRunning}
                onLeave={() => { if (!deleteRunning) onOpenChange(false); }}
                completedKeys={completedDeleteKeys}
                rowErrors={deleteRowErrors}
                progressSummary={deleteProgressSummary}
                reclaimableLabel={!isBatch && reclaimRisk && reclaimRisk.reclaimableBytes > 0 ? `Frees ~${formatBytes(reclaimRisk.reclaimableBytes)}` : null}
                onSwitchToArchive={tabDefs.some((tab) => tab.id === "archive") ? () => setActiveTab("archive") : undefined}
              />
            </div>
          ) : null}
        </div>
      )}
    </LaneDialogShell>
  );
}

function AppearanceSection({
  lane,
  allLanes,
  disabled,
  onChanged,
  runtimePin,
}: {
  lane: LaneSummary;
  allLanes: LaneSummary[];
  disabled: boolean;
  onChanged?: () => void | Promise<void>;
  /** The managed lanes' machine. Null: nothing is sent. */
  runtimePin: OpenProjectBinding | null | undefined;
}) {
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(null);
  const used = React.useMemo(() => colorsInUse(allLanes, lane.id), [allLanes, lane.id]);
  const usedOwners = React.useMemo(() => {
    const map = new Map<string, string>();
    for (const candidate of allLanes) {
      if (candidate.archivedAt || candidate.id === lane.id || !candidate.color) continue;
      map.set(candidate.color.toLowerCase(), candidate.name);
    }
    return map;
  }, [allLanes, lane.id]);
  const currentName = laneColorName(lane.color);

  const apply = async (next: string | null) => {
    setError(null);
    setBusy(true);
    try {
      const args = { laneId: lane.id, color: next };
      await window.ade.lanes.updateAppearance(args, requireLanePin(runtimePin));
      await onChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to set color");
    } finally {
      setBusy(false);
    }
  };

  const applyEmoji = async (next: string | null) => {
    setError(null);
    setBusy(true);
    try {
      const args = { laneId: lane.id, emoji: next };
      await window.ade.lanes.updateAppearance(args, requireLanePin(runtimePin));
      await onChanged?.();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to set emoji");
    } finally {
      setBusy(false);
    }
  };

  return (
    <>
      <div className="flex items-center justify-between gap-3">
        <p className="text-xs text-muted-fg/70">Lane color in tabs and the lane list. No git changes.</p>
        {currentName ? (
          <span className="shrink-0 rounded-full border border-accent/25 bg-accent/10 px-2 py-0.5 text-[10px] font-medium text-accent">
            {currentName}
          </span>
        ) : null}
      </div>
      <div className="mt-3">
        <LaneColorPicker
          value={lane.color}
          onChange={(next) => { void apply(next); }}
          usedColors={used}
          usedColorOwners={usedOwners}
        />
      </div>
      <div className="mt-4 flex items-center gap-2">
        <LaneEmojiPicker
          value={laneEmojiForDisplay(lane.emoji, lane.icon)}
          label="Lane emoji"
          disabled={disabled || busy}
          onChange={(next) => { void applyEmoji(next); }}
        />
        <div>
          <div className="text-xs font-medium text-fg/80">Lane emoji</div>
          <div className="text-[11px] text-muted-fg/65">Shown beside the lane name.</div>
        </div>
      </div>
      {error ? (
        <Banner
          layout="inline"
          style={{ marginTop: 8 }}
          model={{
            id: "manage-lane-appearance-error",
            tone: "error",
            title: error,
            report: { surface: "manage_lane_appearance" },
            dismiss: { onDismiss: () => setError(null) },
          }}
        />
      ) : null}
      {busy || disabled ? (
        <div className="sr-only" role="status">Updating</div>
      ) : null}
    </>
  );
}
