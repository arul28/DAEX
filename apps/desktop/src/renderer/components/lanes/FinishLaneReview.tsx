import React, { useCallback, useEffect, useRef, useState } from "react";
import { ArrowCounterClockwise, ArrowRight, CheckCircle, GitBranch, Warning } from "@phosphor-icons/react";
import type { OpenProjectBinding } from "../../../shared/types";
import { extractError } from "../../lib/format";
import { useLaneChatHandoff } from "../../lib/laneChatHandoff";
import {
  canFinishLaneClient,
  finishLaneClient,
  undoFinishLaneClient,
} from "../../lib/projectActions";
import { READABLE_TOAST_DURATION_MS, showToast } from "../app/toast/toastStore";
import { Banner } from "../ui/notice";

export type FinishLaneReviewProps = {
  laneId: string;
  laneName?: string | null;
  targetBranch?: string | null;
  fileCount?: number;
  additions?: number;
  deletions?: number;
  runtimePin: OpenProjectBinding | null;
  /** Optional handler to open/focus the lane diff viewer. */
  onSeeChanges?: () => void;
  /** Called after a merge or undo completes so git views refresh. */
  onCompleted?: () => void;
};

type MergeState =
  | { kind: "idle" }
  | { kind: "merging" }
  | { kind: "merged"; targetBranch: string; mergeCommitSha: string; primaryNeedsUpdate: boolean; primaryLockedPath: string | null; skippedSecretFiles: readonly string[] }
  | { kind: "already_merged"; targetBranch: string }
  | { kind: "uncommitted"; files: string[] }
  | { kind: "conflict"; targetBranch: string; conflictingFiles: string[] }
  | { kind: "undoing"; targetBranch: string; mergeCommitSha: string }
  | { kind: "undo_conflict"; targetBranch: string; mergeCommitSha: string; conflictingFiles: string[] }
  | { kind: "undo_error"; targetBranch: string; mergeCommitSha: string; message: string }
  | { kind: "error"; message: string };

function middleTruncateBranch(raw: string, maxChars = 22): string {
  if (raw.length <= maxChars) return raw;
  const keepStart = Math.ceil((maxChars - 3) / 2);
  const keepEnd = Math.floor((maxChars - 3) / 2);
  return `${raw.slice(0, keepStart)}...${raw.slice(raw.length - keepEnd)}`;
}

/** "a, b, c and 2 more". */
function fileListText(files: readonly string[]): string {
  return `${files.slice(0, 3).join(", ")}${files.length > 3 ? ` and ${files.length - 3} more` : ""}`;
}

function lockedFolderText(lockedPath: string): string {
  return `Another program has ${lockedPath} open, so your main folder still has the old version. Close it there, then update your main folder.`;
}

/** Draws a crisp checkmark stroke in 240ms while respecting reduced motion. */
function AnimatedMergeCheck() {
  const pathRef = useRef<SVGPathElement | null>(null);

  useEffect(() => {
    const path = pathRef.current;
    if (!path || typeof path.animate !== "function") return;
    const reduced =
      window.matchMedia?.("(prefers-reduced-motion: reduce)").matches
      || document.documentElement.dataset.motion === "reduced";
    if (reduced) return;
    const length = typeof path.getTotalLength === "function" ? path.getTotalLength() : 20;
    path.style.strokeDasharray = `${length}`;
    path.style.strokeDashoffset = `${length}`;
    const animation = path.animate(
      [{ strokeDashoffset: length }, { strokeDashoffset: 0 }],
      { duration: 240, easing: "cubic-bezier(0.16, 1, 0.3, 1)", fill: "forwards" },
    );
    return () => {
      animation.cancel();
    };
  }, []);

  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 16 16"
      fill="none"
      aria-hidden
      className="shrink-0"
      style={{ color: "var(--kit-ok)" }}
    >
      <circle
        cx="8"
        cy="8"
        r="7"
        fill="color-mix(in srgb, var(--kit-ok) 15%, transparent)"
        stroke="currentColor"
        strokeWidth="1.25"
      />
      <path
        ref={pathRef}
        d="M5 8.2L7.1 10.3L11.2 5.9"
        stroke="currentColor"
        strokeWidth="1.6"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  );
}

/**
 * Safe off-worktree Merge-to-main + Undo surface for non-GitHub child lanes.
 *
 * Uses `window.ade.lanes.finish` and `window.ade.lanes.undoFinish` (via
 * `projectActions.ts`), shows conflicts with "These changes overlap with
 * newer work" + "Let the agent fix it" routed to the lane's chat, and shows
 * "Merged to main - Undo" with a non-destructive revert commit.
 */
export function FinishLaneReview({
  laneId,
  laneName,
  targetBranch = "main",
  fileCount,
  additions,
  deletions,
  runtimePin,
  onSeeChanges,
  onCompleted,
}: FinishLaneReviewProps) {
  const [state, setState] = useState<MergeState>({ kind: "idle" });
  const runtimePinRef = useRef(runtimePin);
  runtimePinRef.current = runtimePin;
  const handOff = useLaneChatHandoff(runtimePin, { startDraftInLane: true });
  const branchLabel = targetBranch?.trim() || "main";

  const triggerConflictRepair = useCallback((files: readonly string[], target: string) => {
    const fileList = files.slice(0, 12).map((file) => `- ${file}`).join("\n");
    const prompt = [
      `This lane's changes overlap with newer commits on \`${target}\`.`,
      files.length > 0 ? `Conflicting files:\n${fileList}` : null,
      `Please rebase or merge \`${target}\` into this lane, resolve the conflicts carefully without discarding newer work, verify tests/checks, and let me know when it is ready to merge again.`,
    ].filter(Boolean).join("\n\n");
    handOff({ laneId, sessionId: null, prompt });
  }, [handOff, laneId]);

  const triggerUndoConflictRepair = useCallback((files: readonly string[], target: string, mergeCommitSha: string) => {
    const fileList = files.slice(0, 12).map((file) => `- ${file}`).join("\n");
    const prompt = [
      `Reverting merge commit \`${mergeCommitSha}\` on \`${target}\` conflicted with newer commits.`,
      files.length > 0 ? `Conflicting files:\n${fileList}` : null,
      `Please create a clean revert of merge commit \`${mergeCommitSha}\` on \`${target}\` without discarding unrelated newer work, verify tests/checks, and let me know once the undo is complete.`,
    ].filter(Boolean).join("\n\n");
    handOff({ laneId, sessionId: null, prompt });
  }, [handOff, laneId]);

  const handleUndo = useCallback(async (target: string, mergeCommitSha: string) => {
    setState({ kind: "undoing", targetBranch: target, mergeCommitSha });
    try {
      const result = await undoFinishLaneClient(
        { laneId, mergeCommitSha },
        runtimePinRef.current,
      );
      if (result.status === "undone") {
        setState({ kind: "idle" });
        showToast({
          id: `lane-undo-finish:${laneId}`,
          tone: result.primaryLockedPath ? "warning" : "success",
          ...(result.primaryLockedPath ? { durationMs: READABLE_TOAST_DURATION_MS } : {}),
          title: `Undid merge to ${result.targetBranch}`,
          message: result.primaryLockedPath
            ? lockedFolderText(result.primaryLockedPath)
            : "Created a revert commit on the target branch.",
        });
        onCompleted?.();
        return;
      }
      setState({
        kind: "undo_conflict",
        targetBranch: result.targetBranch,
        mergeCommitSha,
        conflictingFiles: result.conflictingFiles,
      });
    } catch (error) {
      setState({
        kind: "undo_error",
        targetBranch: target,
        mergeCommitSha,
        message: extractError(error) || "Couldn't undo the merge.",
      });
    }
  }, [laneId, onCompleted]);

  const runFinish = useCallback(async (autoCommit: boolean) => {
    setState({ kind: "merging" });
    try {
      const result = await finishLaneClient(
        { laneId, autoCommit },
        runtimePinRef.current,
      );
      if (result.status === "merged") {
        setState({
          kind: "merged",
          targetBranch: result.targetBranch,
          mergeCommitSha: result.mergeCommitSha,
          primaryNeedsUpdate: result.primaryNeedsUpdate,
          primaryLockedPath: result.primaryLockedPath ?? null,
          skippedSecretFiles: result.skippedSecretFiles ?? [],
        });
        showToast({
          id: `lane-finish:${laneId}`,
          tone: "success",
          durationMs: READABLE_TOAST_DURATION_MS,
          title: `Merged to ${result.targetBranch}`,
          message: laneName ? `${laneName} is now on ${result.targetBranch}.` : undefined,
          actions: [
            {
              label: "Undo",
              onClick: () => void handleUndo(result.targetBranch, result.mergeCommitSha),
            },
          ],
        });
        onCompleted?.();
        return;
      }
      if (result.status === "already_merged") {
        setState({ kind: "already_merged", targetBranch: result.targetBranch });
        return;
      }
      if (result.status === "uncommitted_changes") {
        setState({ kind: "uncommitted", files: result.files });
        return;
      }
      setState({
        kind: "conflict",
        targetBranch: result.targetBranch,
        conflictingFiles: result.conflictingFiles,
      });
    } catch (error) {
      setState({ kind: "error", message: extractError(error) || `Couldn't merge to ${branchLabel}.` });
    }
  }, [branchLabel, handleUndo, laneId, laneName, onCompleted]);

  if (!canFinishLaneClient()) return null;

  const busy = state.kind === "merging" || state.kind === "undoing";
  const sourceLabel = laneName?.trim() || "this lane";
  const targetChip = state.kind === "merged" || state.kind === "already_merged"
    ? state.targetBranch
    : branchLabel;

  return (
    <div className="kit-panel flex flex-col gap-2 p-2.5" data-testid="finish-lane-review">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-[12px]">
          <span
            className="inline-flex h-7 min-w-0 items-center gap-1.5 font-mono text-[11.5px]"
            aria-label={`${sourceLabel} to ${targetChip}`}
          >
            <span className="kit-tag inline-flex items-center gap-1" title={sourceLabel}>
              <GitBranch size={10} weight="bold" aria-hidden />
              <span>{middleTruncateBranch(sourceLabel)}</span>
            </span>
            {state.kind === "merged" ? (
              <AnimatedMergeCheck />
            ) : state.kind === "already_merged" ? (
              <CheckCircle size={15} weight="regular" style={{ color: "var(--kit-ok)" }} aria-hidden />
            ) : (
              <ArrowRight size={11} style={{ color: "var(--kit-text-3)" }} aria-hidden />
            )}
            <span className="kit-tag inline-flex shrink-0 items-center gap-1" data-tone="accent">
              <span>{targetChip}</span>
            </span>
          </span>

          {state.kind === "merged" ? (
            <span className="text-[12px] font-medium text-fg">
              Merged
              {state.primaryNeedsUpdate && !state.primaryLockedPath ? (
                <span className="ml-1.5 font-normal" style={{ color: "var(--kit-text-2)" }}>
                  Your main folder needs an update.
                </span>
              ) : null}
            </span>
          ) : state.kind === "already_merged" ? (
            <span className="text-[12px]" style={{ color: "var(--kit-text-2)" }}>
              Already up to date.
            </span>
          ) : typeof fileCount === "number" && fileCount > 0 ? (
            <span className="kit-num inline-flex items-center gap-1.5 text-[11.5px]" style={{ color: "var(--kit-text-2)" }}>
              <span>{fileCount} {fileCount === 1 ? "file" : "files"}</span>
              {typeof additions === "number" && typeof deletions === "number" ? (
                <span className="inline-flex items-center gap-1">
                  <span style={{ color: "var(--kit-ok)" }}>+{additions}</span>
                  <span style={{ color: "var(--kit-crit)" }}>-{deletions}</span>
                </span>
              ) : null}
            </span>
          ) : null}
        </div>

        <div className="ml-auto flex shrink-0 items-center justify-end gap-1.5">
          {state.kind !== "merged" && state.kind !== "undoing" && onSeeChanges ? (
            <button
              type="button"
              className="kit-btn kit-btn-ghost"
              data-size="sm"
              disabled={busy}
              onClick={onSeeChanges}
            >
              See changes
            </button>
          ) : null}

          <div className="flex min-w-[104px] shrink-0 justify-end">
            {state.kind === "merged" ? (
              <button
                type="button"
                className="kit-btn kit-btn-ghost"
                data-size="sm"
                data-testid="finish-lane-undo"
                onClick={() => void handleUndo(state.targetBranch, state.mergeCommitSha)}
              >
                <ArrowCounterClockwise size={13} aria-hidden />
                Undo merge
              </button>
            ) : state.kind === "undoing" ? (
              <button type="button" className="kit-btn kit-btn-ghost" data-size="sm" disabled>
                Undoing...
              </button>
            ) : (
              <button
                type="button"
                className="kit-btn kit-btn-primary"
                data-size="sm"
                data-testid="finish-lane-merge"
                disabled={busy || !runtimePin}
                onClick={() => void runFinish(false)}
              >
                {state.kind === "merging" ? "Merging..." : `Merge to ${branchLabel}`}
              </button>
            )}
          </div>
        </div>
      </div>

      {state.kind === "merged" && state.skippedSecretFiles.length > 0 ? (
        <Banner
          layout="inline"
          model={{
            id: `finish-lane-skipped-secrets:${laneId}`,
            tone: "warning",
            title: `${state.skippedSecretFiles.length} ${state.skippedSecretFiles.length === 1 ? "file was" : "files were"} not merged`,
            detail: `${fileListText(state.skippedSecretFiles)} can hold a secret, so ${state.skippedSecretFiles.length === 1 ? "it stays" : "they stay"} uncommitted in this lane.`,
            report: false,
          }}
        />
      ) : null}

      {state.kind === "merged" && state.primaryLockedPath ? (
        <Banner
          layout="inline"
          model={{
            id: `finish-lane-locked:${laneId}`,
            tone: "warning",
            title: "Your main folder needs an update",
            detail: lockedFolderText(state.primaryLockedPath),
            report: false,
          }}
        />
      ) : null}

      {state.kind === "uncommitted" ? (
        <Banner
          layout="inline"
          model={{
            id: `finish-lane-uncommitted:${laneId}`,
            tone: "warning",
            title: "Uncommitted changes in this lane",
            detail: `${state.files.length} ${state.files.length === 1 ? "file hasn't" : "files haven't"} been committed yet.`,
            actions: [
              { label: "Commit and merge", variant: "primary", onClick: () => void runFinish(true) },
              { label: "Cancel", variant: "secondary", onClick: () => setState({ kind: "idle" }) },
            ],
            report: false,
          }}
        />
      ) : null}

      {state.kind === "conflict" ? (
        <Banner
          layout="inline"
          model={{
            id: `finish-lane-conflict:${laneId}`,
            tone: "warning",
            icon: <Warning size={15} weight="fill" />,
            title: "These changes overlap with newer work",
            detail: state.conflictingFiles.length > 0
              ? `Overlap in ${fileListText(state.conflictingFiles)}.`
              : `This lane overlaps with newer commits on ${state.targetBranch}.`,
            actions: [
              {
                label: "Let the agent fix it",
                variant: "primary",
                onClick: () => {
                  triggerConflictRepair(state.conflictingFiles, state.targetBranch);
                  setState({ kind: "idle" });
                },
              },
              { label: "Cancel", variant: "secondary", onClick: () => setState({ kind: "idle" }) },
            ],
            report: false,
          }}
        />
      ) : null}

      {state.kind === "undo_conflict" ? (
        <Banner
          layout="inline"
          model={{
            id: `finish-lane-undo-conflict:${laneId}`,
            tone: "warning",
            icon: <Warning size={15} weight="fill" />,
            title: "Couldn't cleanly undo the merge",
            detail: state.conflictingFiles.length > 0
              ? `Reverting ${state.mergeCommitSha.slice(0, 8)} on ${state.targetBranch} overlaps with newer commits in ${fileListText(state.conflictingFiles)}.`
              : `Reverting ${state.mergeCommitSha.slice(0, 8)} overlaps with newer commits on ${state.targetBranch}.`,
            actions: [
              {
                label: "Let the agent fix it",
                variant: "primary",
                onClick: () => {
                  triggerUndoConflictRepair(state.conflictingFiles, state.targetBranch, state.mergeCommitSha);
                  setState({ kind: "idle" });
                },
              },
              { label: "Cancel", variant: "secondary", onClick: () => setState({ kind: "idle" }) },
            ],
            report: false,
          }}
        />
      ) : null}

      {state.kind === "undo_error" ? (
        <Banner
          layout="inline"
          model={{
            id: `finish-lane-undo-error:${laneId}`,
            tone: "error",
            title: `Couldn't undo merge to ${state.targetBranch}`,
            detail: state.message,
            actions: [
              {
                label: "Try undo again",
                variant: "secondary",
                onClick: () => void handleUndo(state.targetBranch, state.mergeCommitSha),
              },
            ],
            dismiss: { onDismiss: () => setState({ kind: "idle" }) },
            report: { surface: "lane_finish", code: "undo_finish_failed", technicalDetail: state.message },
          }}
        />
      ) : null}

      {state.kind === "error" ? (
        <Banner
          layout="inline"
          model={{
            id: `finish-lane-error:${laneId}`,
            tone: "error",
            title: `Couldn't merge to ${branchLabel}`,
            detail: state.message,
            dismiss: { onDismiss: () => setState({ kind: "idle" }) },
            report: { surface: "lane_finish", code: "finish_failed", technicalDetail: state.message },
          }}
        />
      ) : null}
    </div>
  );
}
