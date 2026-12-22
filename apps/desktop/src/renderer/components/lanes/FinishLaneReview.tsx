import React, { useCallback, useRef, useState } from "react";
import { ArrowCounterClockwise, CheckCircle, GitMerge, Warning } from "@phosphor-icons/react";
import type { OpenProjectBinding } from "../../../shared/types";
import { extractError } from "../../lib/format";
import { useLaneChatHandoff } from "../../lib/laneChatHandoff";
import {
  canFinishLaneClient,
  finishLaneClient,
  undoFinishLaneClient,
  type LaneFinishClientResult,
  type LaneUndoFinishClientResult,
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
  /** Optional custom conflict repair handler (defaults to sending a repair prompt into this lane's chat). */
  onAskAgentToFixConflict?: (conflictingFiles: readonly string[], targetBranch: string) => void;
};

type MergeState =
  | { kind: "idle" }
  | { kind: "merging" }
  | { kind: "merged"; targetBranch: string; mergeCommitSha: string; primaryNeedsUpdate: boolean }
  | { kind: "already_merged"; targetBranch: string }
  | { kind: "uncommitted"; files: string[] }
  | { kind: "conflict"; targetBranch: string; conflictingFiles: string[] }
  | { kind: "undoing"; targetBranch: string; mergeCommitSha: string }
  | { kind: "undo_conflict"; targetBranch: string; mergeCommitSha: string; conflictingFiles: string[] }
  | { kind: "undo_error"; targetBranch: string; mergeCommitSha: string; message: string }
  | { kind: "error"; message: string };

/**
 * Safe off-worktree Merge-to-main + Undo surface for non-GitHub child lanes.
 *
 * Uses `window.ade.lanes.finish` and `window.ade.lanes.undoFinish` (via
 * `projectActions.ts`), surfaces conflicts with "These changes overlap with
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
  onAskAgentToFixConflict,
}: FinishLaneReviewProps) {
  const [state, setState] = useState<MergeState>({ kind: "idle" });
  const runtimePinRef = useRef(runtimePin);
  runtimePinRef.current = runtimePin;
  const runtimePinKey = runtimePin?.key ?? null;
  const handOff = useLaneChatHandoff(runtimePin, { startDraftInLane: true });
  const branchLabel = targetBranch?.trim() || "main";

  const triggerConflictRepair = useCallback((files: readonly string[], target: string) => {
    if (onAskAgentToFixConflict) {
      onAskAgentToFixConflict(files, target);
      return;
    }
    const fileList = files.slice(0, 12).map((file) => `- ${file}`).join("\n");
    const prompt = [
      `This lane's changes overlap with newer commits on \`${target}\`.`,
      files.length > 0 ? `Conflicting files:\n${fileList}` : null,
      `Please rebase or merge \`${target}\` into this lane, resolve the conflicts carefully without discarding newer work, verify tests/checks, and let me know when it is ready to merge again.`,
    ].filter(Boolean).join("\n\n");
    handOff({ laneId, sessionId: null, prompt });
  }, [handOff, laneId, onAskAgentToFixConflict]);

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
      const result: LaneUndoFinishClientResult = await undoFinishLaneClient(
        { laneId, mergeCommitSha },
        runtimePinRef.current,
      );
      if (result.status === "undone") {
        setState({ kind: "idle" });
        showToast({
          id: `lane-undo-finish:${laneId}`,
          tone: "success",
          title: `Undid merge to ${result.targetBranch}`,
          message: "Created a revert commit on the target branch.",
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
  }, [laneId, onCompleted, runtimePinKey]);

  const runFinish = useCallback(async (autoCommit: boolean) => {
    setState({ kind: "merging" });
    try {
      const result: LaneFinishClientResult = await finishLaneClient(
        { laneId, autoCommit },
        runtimePinRef.current,
      );
      if (result.status === "merged") {
        setState({
          kind: "merged",
          targetBranch: result.targetBranch,
          mergeCommitSha: result.mergeCommitSha,
          primaryNeedsUpdate: result.primaryNeedsUpdate,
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
  }, [branchLabel, handleUndo, laneId, laneName, onCompleted, runtimePinKey]);

  if (!canFinishLaneClient()) return null;

  const busy = state.kind === "merging" || state.kind === "undoing";

  return (
    <div className="kit-panel flex flex-col gap-2 p-2.5" data-testid="finish-lane-review">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 items-center gap-2 text-[12px]">
          {state.kind === "merged" ? (
            <>
              <CheckCircle size={15} weight="fill" style={{ color: "var(--kit-ok)" }} aria-hidden />
              <span className="font-medium text-fg">
                Merged to {state.targetBranch}
              </span>
              {state.primaryNeedsUpdate ? (
                <span className="text-muted-fg">New version available on main checkout.</span>
              ) : null}
            </>
          ) : state.kind === "already_merged" ? (
            <>
              <CheckCircle size={15} weight="regular" style={{ color: "var(--kit-ok)" }} aria-hidden />
              <span className="text-muted-fg">Already up to date with {state.targetBranch}.</span>
            </>
          ) : (
            <>
              <GitMerge size={14} className="shrink-0 text-muted-fg" aria-hidden />
              <span className="font-medium text-fg">Merge to {branchLabel}</span>
              {typeof fileCount === "number" && fileCount > 0 ? (
                <span className="kit-num text-[11.5px] text-muted-fg">
                  {fileCount} {fileCount === 1 ? "file" : "files"}
                  {typeof additions === "number" && typeof deletions === "number"
                    ? ` (+${additions} -${deletions})`
                    : ""}
                </span>
              ) : null}
            </>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {state.kind === "merged" ? (
            <button
              type="button"
              className="kit-btn kit-btn-ghost"
              data-size="sm"
              data-testid="finish-lane-undo"
              onClick={() => void handleUndo(state.targetBranch, state.mergeCommitSha)}
            >
              <ArrowCounterClockwise size={13} aria-hidden />
              Undo
            </button>
          ) : state.kind === "undoing" ? (
            <button type="button" className="kit-btn kit-btn-ghost" data-size="sm" disabled>
              Undoing...
            </button>
          ) : (
            <>
              {onSeeChanges ? (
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
            </>
          )}
        </div>
      </div>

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
              ? `Overlap in ${state.conflictingFiles.slice(0, 3).join(", ")}${state.conflictingFiles.length > 3 ? ` and ${state.conflictingFiles.length - 3} more` : ""}.`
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
              ? `Reverting ${state.mergeCommitSha.slice(0, 8)} on ${state.targetBranch} overlaps with newer commits in ${state.conflictingFiles.slice(0, 3).join(", ")}${state.conflictingFiles.length > 3 ? ` and ${state.conflictingFiles.length - 3} more` : ""}.`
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
