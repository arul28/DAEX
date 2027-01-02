import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowCounterClockwise,
  ArrowSquareOut,
  ArrowsClockwise,
  CaretDown,
  CaretRight,
  CheckCircle,
  CircleNotch,
  Clock,
  GitMerge,
  GitPullRequest,
  PaperPlaneTilt,
  XCircle,
} from "@phosphor-icons/react";
import type {
  FilePatch,
  GithubDirectChecks,
  GithubDirectComment,
  GithubDirectError,
  GithubDirectPull,
  GithubDirectPullDetail,
  GithubDirectPullFile,
  GithubDirectPullMergeState,
  GithubDirectResult,
  GithubDirectReview,
  MergeMethod,
  PrStatus,
  PrWithConflicts,
} from "../../../shared/types";
import { syntheticGithubPrId } from "../../../shared/types/prs";
import { resolvePrNextStep, type PrNextStepAction } from "../../../shared/prNextStep";
import { githubDirectStateCopy, type GithubDirectStateAction } from "../../../shared/github/githubDirectStateCopy";
import { startGithubAccountAppSignIn, useGithubAccountApp } from "../../lib/useGithubAccountApp";
import { useGithubConnectMode } from "../../lib/githubConnectMode";
import { relativeWhen } from "../../lib/format";
import { COLORS, MONO_FONT, SANS_FONT, fgTint } from "../lanes/laneDesignTokens";
import { Banner, noticeKindModel } from "../ui/notice";
import { LazyAdeDiffViewer as AdeDiffViewer } from "../shared/LazyAdeDiffViewer";
import { PrMarkdown } from "./shared/PrMarkdown";
import { PrMergeDialog, type PrMergeDialogResult } from "./shared/PrMergeDialog";
import type { PrSwitcher } from "./shared/PrSwitcher";
import { readLastMergeMethod, writeLastMergeMethod } from "./shared/prMergeRailUtils";
import type { PrsRepoRef } from "./state/prsReader";

type DirectTab = "overview" | "files" | "checks";
type ReviewEvent = "APPROVE" | "REQUEST_CHANGES" | "COMMENT";

type DirectPrBundle = {
  detail: GithubDirectPullDetail | null;
  mergeState: GithubDirectPullMergeState | null;
  checks: GithubDirectChecks | null;
  reviews: GithubDirectReview[];
  comments: GithubDirectComment[];
  files: GithubDirectPullFile[];
  truncated: {
    checks: boolean;
    reviews: boolean;
    comments: boolean;
    files: boolean;
  };
};

const EMPTY_BUNDLE: DirectPrBundle = {
  detail: null,
  mergeState: null,
  checks: null,
  reviews: [],
  comments: [],
  files: [],
  truncated: {
    checks: false,
    reviews: false,
    comments: false,
    files: false,
  },
};

const formatTime = (epochMs: number) =>
  new Date(epochMs).toLocaleTimeString([], { hour: "numeric", minute: "2-digit" });

function openOnGithub(url: string | null): void {
  if (url) void window.ade.app.openExternal(url);
}

function summarizeDirectChecks(checks: GithubDirectChecks | null): {
  failing: number;
  pending: number;
  passing: number;
  total: number;
} {
  if (!checks) return { failing: 0, pending: 0, passing: 0, total: 0 };
  let failing = 0;
  let pending = 0;
  let passing = 0;
  for (const run of checks.runs) {
    const status = run.status.toLowerCase();
    const conclusion = (run.conclusion ?? "").toLowerCase();
    if (status !== "completed") {
      pending += 1;
    } else if (["failure", "timed_out", "action_required", "startup_failure", "cancelled"].includes(conclusion)) {
      failing += 1;
    } else if (conclusion === "success") {
      passing += 1;
    }
  }
  for (const st of checks.statuses) {
    const state = st.state.toLowerCase();
    if (state === "pending") pending += 1;
    else if (state === "failure" || state === "error") failing += 1;
    else if (state === "success") passing += 1;
  }
  return { failing, pending, passing, total: checks.runs.length + checks.statuses.length };
}

function toPrWithConflicts(repo: PrsRepoRef, number: number, detail: GithubDirectPullDetail | null, initialPull?: GithubDirectPull | null): PrWithConflicts {
  const src = detail ?? initialPull;
  const state: PrWithConflicts["state"] = src?.merged
    ? "merged"
    : src?.state === "closed"
      ? "closed"
      : src?.draft
        ? "draft"
        : "open";
  const coords = { repoOwner: repo.owner, repoName: repo.name, githubPrNumber: number };
  return {
    id: syntheticGithubPrId(coords),
    unmapped: true,
    laneId: "",
    projectId: "github-direct",
    repoOwner: repo.owner,
    repoName: repo.name,
    githubPrNumber: number,
    githubUrl: src?.htmlUrl ?? `https://github.com/${repo.owner}/${repo.name}/pull/${number}`,
    githubNodeId: detail?.nodeId ?? null,
    title: src?.title ?? `Pull request #${number}`,
    state,
    baseBranch: src?.baseRef ?? "main",
    headBranch: src?.headRef ?? "",
    checksStatus: "none",
    reviewStatus: "none",
    additions: detail?.additions ?? 0,
    deletions: detail?.deletions ?? 0,
    headSha: src?.headSha ?? null,
    lastSyncedAt: new Date().toISOString(),
    createdAt: src?.createdAt ?? "",
    updatedAt: src?.updatedAt ?? "",
    mergedAt: src?.mergedAt ?? null,
    conflictAnalysis: null,
  };
}

function toPrStatus(
  pr: PrWithConflicts,
  detail: GithubDirectPullDetail | null,
  mergeState: GithubDirectPullMergeState | null,
  checkSummary: { failing: number; pending: number; passing: number; total: number },
): PrStatus | null {
  if (!detail && !mergeState) return null;
  const mergeStateStatus = mergeState?.mergeStateStatus
    ?? (detail?.mergeableState === "dirty"
      ? "dirty"
      : detail?.mergeableState === "behind"
        ? "behind"
        : detail?.mergeableState === "blocked"
          ? "blocked"
          : detail?.mergeableState === "clean"
            ? "clean"
            : detail?.mergeableState === "unstable"
              ? "unstable"
              : null);
  const checksStatus: PrStatus["checksStatus"] = checkSummary.failing > 0
    ? "failing"
    : checkSummary.pending > 0
      ? "pending"
      : checkSummary.passing > 0
        ? "passing"
        : "none";
  const reviewStatus: PrStatus["reviewStatus"] =
    mergeState?.reviewDecision === "changes_requested"
      ? "changes_requested"
      : mergeState?.reviewDecision === "approved"
        ? "approved"
        : mergeState?.reviewDecision === "review_required"
          ? "requested"
          : "none";
  const mergeConflicts = mergeStateStatus === "dirty" || detail?.mergeable === false;
  return {
    prId: pr.id,
    state: pr.state,
    checksStatus,
    reviewStatus,
    isMergeable: !mergeConflicts && mergeStateStatus !== "draft" && mergeStateStatus !== "blocked" && mergeStateStatus !== "behind",
    mergeConflicts,
    behindBaseBy: null,
    mergeStateStatus,
    reviewDecision: mergeState?.reviewDecision ?? undefined,
    approvalsCount: mergeState?.approvalsCount ?? null,
    requiredApprovals: mergeState?.requiredApprovals ?? null,
    mergeabilityComputing: mergeState?.mergeableUnknown === true || (mergeStateStatus === "unknown") || (mergeState == null && detail?.mergeable === null),
    canBypass: mergeState?.canBypass ?? undefined,
    headSha: mergeState?.headSha ?? detail?.headSha ?? pr.headSha ?? null,
    autoMergeAllowed: mergeState?.autoMergeAllowed,
    autoMergeEnabled: mergeState?.autoMergeEnabled,
    autoMergeMethod: mergeState?.autoMergeMethod,
    allowedMergeMethods: mergeState?.allowedMergeMethods ?? null,
    inMergeQueue: mergeState?.inMergeQueue,
  };
}

function DirectErrorBanner({
  error,
  repo,
  onRetry,
  isAction = false,
}: {
  error: GithubDirectError;
  repo: PrsRepoRef;
  onRetry: () => void;
  /** True for mutation refusals (merge/update/close/comment/review) so GitHub's real refusal reason isn't replaced by read-access copy. */
  isAction?: boolean;
}) {
  const app = useGithubAccountApp();
  const githubCliOnly = useGithubConnectMode().mode === "cli_only";
  if (isAction && (error.kind === "forbidden" || error.kind === "invalid_request") && error.message) {
    return (
      <Banner
        layout="inline"
        model={{
          id: `direct-pr-action-err-${error.kind}`,
          tone: "error",
          title: error.message,
        }}
      />
    );
  }
  const copy = githubDirectStateCopy(error, {
    owner: repo.owner,
    name: repo.name,
    githubLogin: app.status?.githubLogin ?? null,
    formatTime,
    items: "pull requests",
    cliOnly: githubCliOnly,
  });
  if (!copy) {
    return (
      <Banner
        layout="inline"
        model={{
          id: `direct-pr-err-${error.kind}`,
          tone: "error",
          title: error.message || "GitHub request failed.",
        }}
      />
    );
  }
  const makeAction = (entry: GithubDirectStateAction | null, secondary: boolean) => {
    if (!entry) return [];
    return [{
      label: entry.label,
      ...(secondary ? { variant: "secondary" as const } : {}),
      onClick: entry.kind === "connect"
        ? () => { void startGithubAccountAppSignIn(onRetry); }
        : () => openOnGithub(entry.url),
    }];
  };
  return (
    <Banner
      layout="inline"
      model={{
        id: `direct-pr-state-${error.kind}`,
        ...noticeKindModel("status"),
        title: copy.title,
        detail: copy.body,
        actions: [...makeAction(copy.primary, false), ...makeAction(copy.secondary, true)],
      }}
    />
  );
}

/**
 * Full PR detail & action pane backed directly by `window.ade.githubDirect`,
 * requiring zero online project computers (Web-only, Desktop without local
 * checkout, or sleeping Cloud lanes when no other machine is awake).
 */
export function DirectPrDetailPane({
  repo,
  number,
  initialPull = null,
  prSwitcher = null,
  onMutated,
  onPullChange,
}: {
  repo: PrsRepoRef;
  number: number;
  initialPull?: GithubDirectPull | null;
  prSwitcher?: PrSwitcher | null;
  /** Called after a merge, close, reopen, or branch update so the parent list refreshes. */
  onMutated?: () => void;
  /** Called whenever live pull metadata loads or updates. */
  onPullChange?: (pull: GithubDirectPullDetail) => void;
}) {
  const [bundle, setBundle] = useState<DirectPrBundle>(EMPTY_BUNDLE);
  const [partialFailed, setPartialFailed] = useState(false);
  const onPullChangeRef = useRef(onPullChange);
  onPullChangeRef.current = onPullChange;
  useEffect(() => {
    if (bundle.detail) onPullChangeRef.current?.(bundle.detail);
  }, [bundle.detail]);
  const [loading, setLoading] = useState(true);
  const [refreshing, setRefreshing] = useState(false);
  const [loadError, setLoadError] = useState<GithubDirectError | null>(null);
  const [actionBusy, setActionBusy] = useState(false);
  const [actionError, setActionError] = useState<GithubDirectError | null>(null);
  const [actionSuccess, setActionSuccess] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<DirectTab>("overview");
  const [expandedFile, setExpandedFile] = useState<string | null>(null);
  const [mergeDialog, setMergeDialog] = useState<{ open: boolean; bypass: boolean }>({ open: false, bypass: false });
  const [composerMode, setComposerMode] = useState<"comment" | "review">("comment");
  const [reviewEvent, setReviewEvent] = useState<ReviewEvent>("APPROVE");
  const [draft, setDraft] = useState("");
  const [postUpdatePollsLeft, setPostUpdatePollsLeft] = useState(0);

  const seqRef = useRef(0);
  const repoKey = `${repo.owner}/${repo.name}`;
  const targetKey = `${repoKey}#${number}`;
  const activeTargetRef = useRef(targetKey);
  activeTargetRef.current = targetKey;

  const load = useCallback(async (opts: { force?: boolean; silent?: boolean } = {}) => {
    const api = window.ade?.githubDirect;
    if (!api) return;
    const expectedTarget = `${repo.owner}/${repo.name}#${number}`;
    const seq = ++seqRef.current;
    if (!opts.silent) setLoading(true);
    setRefreshing(true);
    setLoadError(null);
    const reqOpts = opts.force ? { force: true } : {};
    const pullRes = await api.request({ op: "getPull", params: { owner: repo.owner, name: repo.name, number } }, reqOpts);
    if (seq !== seqRef.current || activeTargetRef.current !== expectedTarget) return;
    if (!pullRes.ok) {
      setLoadError(pullRes.error);
      setLoading(false);
      setRefreshing(false);
      return;
    }
    const detail = pullRes.data;
    const [mergeRes, reviewsRes, commentsRes, filesRes, checksRes] = await Promise.all([
      api.request({ op: "getPullMergeState", params: { owner: repo.owner, name: repo.name, number } }, reqOpts),
      api.request({ op: "listReviews", params: { owner: repo.owner, name: repo.name, number } }, reqOpts),
      api.request({ op: "listComments", params: { owner: repo.owner, name: repo.name, number } }, reqOpts),
      api.request({ op: "listPullFiles", params: { owner: repo.owner, name: repo.name, number } }, reqOpts),
      detail.headSha
        ? api.request({ op: "listChecks", params: { owner: repo.owner, name: repo.name, sha: detail.headSha } }, reqOpts)
        : Promise.resolve(null),
    ]);
    if (seq !== seqRef.current || activeTargetRef.current !== expectedTarget) return;
    const anySubFailed =
      !mergeRes.ok
      || !reviewsRes.ok
      || !commentsRes.ok
      || !filesRes.ok
      || (checksRes !== null && !checksRes.ok);
    setPartialFailed(anySubFailed);
    setBundle((prev) => {
      const sameHead = Boolean(prev.detail?.headSha && prev.detail.headSha === detail.headSha);
      return {
        detail,
        mergeState: mergeRes.ok ? mergeRes.data : (sameHead ? prev.mergeState : null),
        reviews: reviewsRes.ok ? reviewsRes.data : (sameHead ? prev.reviews : []),
        comments: commentsRes.ok ? commentsRes.data : (sameHead ? prev.comments : []),
        files: filesRes.ok ? filesRes.data : (sameHead ? prev.files : []),
        checks: checksRes && checksRes.ok ? checksRes.data : (sameHead ? prev.checks : null),
        truncated: {
          reviews: reviewsRes.ok ? reviewsRes.meta.truncated : (sameHead ? prev.truncated.reviews : false),
          comments: commentsRes.ok ? commentsRes.meta.truncated : (sameHead ? prev.truncated.comments : false),
          files: filesRes.ok ? filesRes.meta.truncated : (sameHead ? prev.truncated.files : false),
          checks: checksRes && checksRes.ok ? checksRes.meta.truncated : (sameHead ? prev.truncated.checks : false),
        },
      };
    });
    setLoading(false);
    setRefreshing(false);
  }, [number, repo.name, repo.owner]);

  useEffect(() => {
    setBundle(EMPTY_BUNDLE);
    setPartialFailed(false);
    setLoadError(null);
    setActionError(null);
    setActionSuccess(null);
    setActiveTab("overview");
    setExpandedFile(null);
    setDraft("");
    setPostUpdatePollsLeft(0);
    void load();
  }, [load, number, repoKey]);

  const checkSummary = useMemo(() => summarizeDirectChecks(bundle.checks), [bundle.checks]);
  const pr = useMemo(() => toPrWithConflicts(repo, number, bundle.detail, initialPull), [bundle.detail, initialPull, number, repo]);
  const status = useMemo(() => toPrStatus(pr, bundle.detail, bundle.mergeState, checkSummary), [bundle.detail, bundle.mergeState, checkSummary, pr]);
  const changesRequestedBy = useMemo(() => {
    const latest = new Map<string, string>();
    for (const r of bundle.reviews) {
      const login = r.user?.login;
      const state = r.state.toUpperCase();
      if (!login || state === "COMMENTED" || state === "PENDING") continue;
      latest.set(login, state);
    }
    return [...latest.entries()].filter(([, state]) => state === "CHANGES_REQUESTED").map(([login]) => login);
  }, [bundle.reviews]);

  const nextStep = useMemo(() => resolvePrNextStep({
    state: pr.state,
    mergeStateStatus: status?.mergeStateStatus ?? null,
    mergeConflicts: Boolean(status?.mergeConflicts),
    behindBaseBy: null,
    mergeabilityComputing: Boolean(status?.mergeabilityComputing),
    checksStatus: status?.checksStatus ?? null,
    checks: { failing: checkSummary.failing, pending: checkSummary.pending, passing: checkSummary.passing },
    reviewDecision: status?.reviewDecision,
    approvalsCount: status?.approvalsCount ?? null,
    requiredApprovals: status?.requiredApprovals ?? null,
    changesRequestedBy,
    unresolvedThreads: 0,
    canBypass: status?.canBypass,
    autoMergeAllowed: status?.autoMergeAllowed,
    autoMergeEnabled: Boolean(status?.autoMergeEnabled),
    autoMergeMethod: status?.autoMergeMethod ?? null,
    baseBranch: pr.baseBranch,
  }), [changesRequestedBy, checkSummary.failing, checkSummary.passing, checkSummary.pending, pr.baseBranch, pr.state, status]);

  const isOpen = pr.state === "open" || pr.state === "draft";
  const mergeabilityComputing = isOpen && Boolean(status?.mergeabilityComputing);
  // Bounded re-poll when GitHub is computing mergeability or after an async 202 update-branch.
  useEffect(() => {
    if (!mergeabilityComputing && postUpdatePollsLeft <= 0) return;
    let remaining = postUpdatePollsLeft > 0 ? postUpdatePollsLeft : 6;
    const timer = window.setInterval(() => {
      remaining -= 1;
      if (remaining <= 0) {
        window.clearInterval(timer);
        setPostUpdatePollsLeft(0);
      }
      void load({ force: true, silent: true });
    }, 2_500);
    return () => window.clearInterval(timer);
  }, [load, mergeabilityComputing, postUpdatePollsLeft]);

  const runDirectAction = useCallback(async <T,>(
    run: () => Promise<GithubDirectResult<T>>,
    opts: { successMessage: string; notifyList?: boolean; onSuccess?: () => void },
  ) => {
    const expectedTarget = `${repo.owner}/${repo.name}#${number}`;
    setActionBusy(true);
    setActionError(null);
    setActionSuccess(null);
    try {
      const res = await run();
      if (activeTargetRef.current !== expectedTarget) return;
      if (!res.ok) {
        setActionError(res.error);
        return;
      }
      opts.onSuccess?.();
      setActionSuccess(opts.successMessage);
      if (opts.notifyList) onMutated?.();
      await load({ force: true, silent: true });
    } finally {
      if (activeTargetRef.current === expectedTarget) {
        setActionBusy(false);
      }
    }
  }, [load, number, onMutated, repo.name, repo.owner]);

  const handleMerge = useCallback(async (result: PrMergeDialogResult) => {
    const api = window.ade?.githubDirect;
    if (!api) return;
    // Close the modal immediately (matching PrFloatingDock) so any refusal
    // banner is visible in the pane instead of hidden behind the modal.
    setMergeDialog({ open: false, bypass: false });
    await runDirectAction(
      () => api.request({
        op: "mergePull",
        params: {
          owner: repo.owner,
          name: repo.name,
          number,
          method: result.method,
          commitTitle: result.commitTitle,
          commitBody: result.commitBody,
          expectedHeadSha: result.expectedHeadSha,
          bypassRules: result.bypassRules,
          pullRequestNodeId: bundle.mergeState?.nodeId ?? bundle.detail?.nodeId ?? undefined,
        },
      }),
      {
        successMessage: `Merged PR #${number}.`,
        notifyList: true,
        onSuccess: () => writeLastMergeMethod(result.method),
      },
    );
  }, [bundle.detail?.nodeId, bundle.mergeState?.nodeId, number, repo.name, repo.owner, runDirectAction]);

  const handleUpdateBranch = useCallback(async () => {
    const api = window.ade?.githubDirect;
    if (!api) return;
    await runDirectAction(
      () => api.request({
        op: "updatePullBranch",
        params: {
          owner: repo.owner,
          name: repo.name,
          number,
          expectedHeadSha: status?.headSha ?? undefined,
        },
      }),
      {
        successMessage: "Branch updated with base.",
        notifyList: true,
        onSuccess: () => setPostUpdatePollsLeft(4),
      },
    );
  }, [number, repo.name, repo.owner, runDirectAction, status?.headSha]);

  const handleSetState = useCallback(async (state: "open" | "closed") => {
    const api = window.ade?.githubDirect;
    if (!api) return;
    await runDirectAction(
      () => api.request({
        op: "setPullState",
        params: { owner: repo.owner, name: repo.name, number, state },
      }),
      {
        successMessage: state === "closed" ? `Closed PR #${number}.` : `Reopened PR #${number}.`,
        notifyList: true,
      },
    );
  }, [number, repo.name, repo.owner, runDirectAction]);

  const handleSubmitComposer = useCallback(async () => {
    const api = window.ade?.githubDirect;
    const trimmed = draft.trim();
    if (!api || actionBusy) return;
    if (composerMode === "comment" && !trimmed) return;
    if (composerMode === "review" && reviewEvent !== "APPROVE" && !trimmed) return;
    await runDirectAction<unknown>(
      () => composerMode === "comment"
        ? api.request({ op: "createPullComment", params: { owner: repo.owner, name: repo.name, number, body: trimmed } })
        : api.request({
            op: "submitPullReview",
            params: { owner: repo.owner, name: repo.name, number, event: reviewEvent, ...(trimmed ? { body: trimmed } : {}) },
          }),
      {
        successMessage: composerMode === "comment" ? "Comment posted." : "Review submitted.",
        onSuccess: () => setDraft(""),
      },
    );
  }, [actionBusy, composerMode, draft, number, repo.name, repo.owner, reviewEvent, runDirectAction]);

  const runPrimaryAction = (action: PrNextStepAction) => {
    if (action === "merge") setMergeDialog({ open: true, bypass: false });
    else if (action === "update_branch") void handleUpdateBranch();
    else if (action === "reopen") void handleSetState("open");
    else if (action === "fix_checks") setActiveTab("checks");
  };

  const stateBadgeColor =
    pr.state === "merged"
      ? COLORS.accent
      : pr.state === "closed"
        ? COLORS.danger
        : pr.state === "draft"
          ? COLORS.textMuted
          : COLORS.success;

  const visibleReviews = useMemo(
    () => bundle.reviews.filter((r) => r.state.toUpperCase() !== "COMMENTED" || r.body.trim().length > 0),
    [bundle.reviews],
  );

  return (
    <div
      data-testid="direct-pr-detail-pane"
      className="flex h-full min-h-0 min-w-0 flex-col overflow-hidden"
      style={{ background: COLORS.prSurface, fontFamily: SANS_FONT }}
    >
      {/* Header */}
      <div className="shrink-0 border-b px-5 py-3.5" style={{ borderColor: COLORS.border }}>
        {prSwitcher && prSwitcher.prs.length > 1 ? (
          <div className="mb-2 flex flex-wrap items-center gap-1.5">
            {prSwitcher.prs.map((item) => {
              const selected = item.id === prSwitcher.selectedId;
              return (
                <button
                  key={item.id}
                  type="button"
                  onClick={() => prSwitcher.onSelect(item.id)}
                  className="rounded-md px-2 py-0.5 font-mono text-[11px]"
                  style={{
                    color: selected ? COLORS.textPrimary : COLORS.textMuted,
                    background: selected ? fgTint(12) : fgTint(4),
                    border: `1px solid ${selected ? COLORS.accent : COLORS.border}`,
                    cursor: "pointer",
                  }}
                >
                  #{item.githubPrNumber}
                </button>
              );
            })}
          </div>
        ) : null}
        <div className="flex items-center gap-2 text-[12px]" style={{ color: COLORS.textMuted }}>
          <span className="font-mono font-semibold" style={{ color: COLORS.textSecondary }}>#{pr.githubPrNumber}</span>
          <span
            className="inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[11px] font-semibold capitalize"
            style={{ color: stateBadgeColor, background: `color-mix(in srgb, ${stateBadgeColor} 14%, transparent)` }}
          >
            <GitPullRequest size={11} weight="bold" />
            {pr.state}
          </span>
          {bundle.detail?.user?.login ? <span>{bundle.detail.user.login}</span> : null}
          {pr.updatedAt ? <span>· updated {relativeWhen(pr.updatedAt)}</span> : null}
          <span className="flex-1" />
          <button
            type="button"
            className="kit-icon-btn"
            aria-label="Refresh pull request"
            title="Refresh pull request"
            disabled={refreshing}
            onClick={() => void load({ force: true, silent: Boolean(bundle.detail) })}
          >
            {refreshing ? <CircleNotch size={14} className="animate-spin" /> : <ArrowsClockwise size={14} />}
          </button>
          <button
            type="button"
            className="kit-icon-btn"
            aria-label="Open on GitHub"
            title="Open on GitHub"
            onClick={() => openOnGithub(pr.githubUrl)}
          >
            <ArrowSquareOut size={14} />
          </button>
        </div>
        <h2 className="mt-1 text-[16px] font-semibold leading-snug" style={{ color: COLORS.textPrimary }}>
          {pr.title}
        </h2>
        <div className="mt-1.5 flex flex-wrap items-center gap-2 text-[11.5px]" style={{ color: COLORS.textMuted }}>
          <span className="font-mono">{pr.baseBranch} ← {pr.headBranch}</span>
          {bundle.detail?.additions != null && bundle.detail?.deletions != null ? (
            <span className="font-mono">
              <span style={{ color: COLORS.success }}>+{bundle.detail.additions}</span>{" "}
              <span style={{ color: COLORS.danger }}>-{bundle.detail.deletions}</span>
            </span>
          ) : null}
        </div>
        {/* Sub-tabs */}
        <div role="tablist" aria-label="Pull request sections" className="mt-3 flex items-center gap-4 text-[12px]">
          {(["overview", "files", "checks"] as DirectTab[]).map((tab) => {
            const active = activeTab === tab;
            const count = tab === "files" ? bundle.files.length : tab === "checks" ? checkSummary.total : null;
            const isTabTruncated = (tab === "files" && bundle.truncated.files) || (tab === "checks" && bundle.truncated.checks);
            return (
              <button
                key={tab}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => setActiveTab(tab)}
                className="inline-flex items-center gap-1.5 pb-1.5 capitalize"
                style={{
                  color: active ? COLORS.textPrimary : COLORS.textMuted,
                  fontWeight: active ? 600 : 400,
                  borderBottom: active ? `2px solid ${COLORS.accent}` : "2px solid transparent",
                  background: "none",
                  borderTop: "none",
                  borderLeft: "none",
                  borderRight: "none",
                  cursor: "pointer",
                }}
              >
                {tab}
                {count != null && count > 0 ? (
                  <span className="rounded px-1.5 py-0.5 font-mono text-[10px]" style={{ background: fgTint(8) }}>
                    {isTabTruncated ? `${count}+` : count}
                  </span>
                ) : null}
              </button>
            );
          })}
        </div>
      </div>

      {/* Scrollable body */}
      <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">
        {loadError ? (
          <div className="mb-3">
            <DirectErrorBanner error={loadError} repo={repo} onRetry={() => void load({ force: true })} />
          </div>
        ) : null}
        {partialFailed && !loadError ? (
          <div className="mb-3">
            <Banner
              layout="inline"
              model={{
                id: `direct-pr-partial-${number}`,
                tone: "warning",
                title: "Some pull request details couldn't load.",
                actions: [{ label: "Retry", onClick: () => void load({ force: true, silent: true }) }],
              }}
            />
          </div>
        ) : null}
        {(bundle.truncated.files || bundle.truncated.reviews || bundle.truncated.comments || bundle.truncated.checks) && !loadError ? (
          <div className="mb-3">
            <Banner
              layout="inline"
              model={{
                id: `direct-pr-truncated-${number}`,
                tone: "info",
                title: "Large pull request: showing the first 300 items for truncated sections.",
                detail: [
                  bundle.truncated.files ? "files" : null,
                  bundle.truncated.checks ? "checks" : null,
                  bundle.truncated.reviews ? "reviews" : null,
                  bundle.truncated.comments ? "comments" : null,
                ].filter(Boolean).join(", ") + " were truncated by the direct page limit.",
                actions: [{ label: "Open on GitHub", onClick: () => openOnGithub(pr.githubUrl) }],
              }}
            />
          </div>
        ) : null}
        {actionError ? (
          <div className="mb-3">
            <DirectErrorBanner error={actionError} repo={repo} isAction onRetry={() => void load({ force: true })} />
          </div>
        ) : null}
        {actionSuccess ? (
          <div className="mb-3">
            <Banner
              layout="inline"
              model={{
                id: `direct-pr-ok-${number}`,
                tone: "success",
                title: actionSuccess,
              }}
            />
          </div>
        ) : null}

        {loading && !bundle.detail ? (
          <div className="flex items-center gap-2 py-8 text-[12.5px]" style={{ color: COLORS.textMuted }}>
            <CircleNotch size={15} className="animate-spin" /> Loading pull request from GitHub…
          </div>
        ) : activeTab === "overview" ? (
          <div className="flex flex-col gap-4">
            {/* Merge box card */}
            <div
              data-testid="direct-pr-merge-box"
              className="rounded-xl p-3.5"
              style={{ background: fgTint(3.5), boxShadow: `inset 0 0 0 1px ${COLORS.border}` }}
            >
              <div className="flex items-center justify-between gap-2">
                <div>
                  <div className="text-[13.5px] font-semibold" style={{ color: COLORS.textPrimary }}>
                    {nextStep.headline}
                  </div>
                  {nextStep.detail ? (
                    <div className="mt-0.5 text-[12px]" style={{ color: COLORS.textMuted }}>{nextStep.detail}</div>
                  ) : null}
                </div>
                {isOpen ? (
                  <button
                    type="button"
                    disabled={actionBusy}
                    onClick={() => void handleSetState("closed")}
                    className="rounded-lg px-2.5 py-1 text-[11.5px] font-medium hover:bg-fg/[0.08] disabled:opacity-50"
                    style={{ color: COLORS.textMuted, background: "transparent", border: `1px solid ${COLORS.border}`, cursor: "pointer" }}
                  >
                    Close PR
                  </button>
                ) : pr.state === "closed" ? (
                  <button
                    type="button"
                    disabled={actionBusy}
                    onClick={() => void handleSetState("open")}
                    className="inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-[11.5px] font-medium hover:bg-fg/[0.08] disabled:opacity-50"
                    style={{ color: COLORS.success, background: "transparent", border: `1px solid ${COLORS.border}`, cursor: "pointer" }}
                  >
                    <ArrowCounterClockwise size={12} /> Reopen
                  </button>
                ) : null}
              </div>

              {nextStep.chips.length > 0 ? (
                <div className="mt-2.5 flex flex-wrap gap-1.5">
                  {nextStep.chips.map((chip) => {
                    const chipColor =
                      chip.state === "pass"
                        ? COLORS.success
                        : chip.state === "fail"
                          ? COLORS.danger
                          : chip.state === "pending"
                            ? COLORS.warning
                            : COLORS.textMuted;
                    return (
                      <span
                        key={chip.id}
                        className="inline-flex items-center gap-1 rounded-md px-2 py-0.5 text-[11.5px]"
                        style={{ color: chipColor, background: `color-mix(in srgb, ${chipColor} 12%, transparent)` }}
                      >
                        {chip.state === "pass" ? <CheckCircle size={11} weight="fill" /> : chip.state === "fail" ? <XCircle size={11} weight="fill" /> : <Clock size={11} />}
                        {chip.label}
                      </span>
                    );
                  })}
                </div>
              ) : null}

              {isOpen ? (
                <div className="mt-3 flex flex-wrap items-center gap-2">
                  {nextStep.primary === "merge" ? (
                    <button
                      type="button"
                      disabled={actionBusy}
                      onClick={() => runPrimaryAction("merge")}
                      data-testid="direct-pr-merge-btn"
                      className="inline-flex h-8 items-center gap-1.5 rounded-lg px-3.5 text-[12.5px] font-semibold disabled:opacity-50"
                      style={{ color: "#fff", background: `color-mix(in srgb, ${COLORS.success} 78%, black)`, border: "none", cursor: "pointer" }}
                    >
                      <GitMerge size={13} weight="bold" /> Merge…
                    </button>
                  ) : nextStep.primary === "update_branch" ? (
                    <button
                      type="button"
                      disabled={actionBusy}
                      onClick={() => void handleUpdateBranch()}
                      data-testid="direct-pr-update-branch-btn"
                      className="inline-flex h-8 items-center gap-1.5 rounded-lg px-3 text-[12.5px] font-semibold disabled:opacity-50"
                      style={{ color: COLORS.warning, background: `color-mix(in srgb, ${COLORS.warning} 14%, transparent)`, boxShadow: `inset 0 0 0 1px color-mix(in srgb, ${COLORS.warning} 34%, transparent)`, border: "none", cursor: "pointer" }}
                    >
                      {actionBusy ? <CircleNotch size={13} className="animate-spin" /> : null}
                      Update branch
                    </button>
                  ) : nextStep.primary && nextStep.primary !== "fix_checks" && nextStep.primary !== "reopen" ? (
                    <button
                      type="button"
                      onClick={() => openOnGithub(pr.githubUrl)}
                      className="inline-flex h-8 items-center gap-1.5 rounded-lg px-3 text-[12px] font-medium hover:bg-fg/[0.08]"
                      style={{ color: COLORS.textSecondary, background: fgTint(6), border: "none", cursor: "pointer" }}
                    >
                      <ArrowSquareOut size={12} /> Open on GitHub
                    </button>
                  ) : null}
                  {nextStep.mergeAnyway.visible && pr.state === "open" ? (
                    <button
                      type="button"
                      disabled={actionBusy || nextStep.mergeAnyway.blocked}
                      title={nextStep.mergeAnyway.blockedReason ?? undefined}
                      onClick={() => setMergeDialog({ open: true, bypass: nextStep.mergeAnyway.bypass })}
                      data-testid="direct-pr-merge-anyway-btn"
                      className="inline-flex h-8 items-center gap-1.5 rounded-lg px-3 text-[12px] font-medium disabled:cursor-not-allowed disabled:opacity-40"
                      style={{
                        color: nextStep.mergeAnyway.bypass ? COLORS.danger : COLORS.textSecondary,
                        background: nextStep.mergeAnyway.bypass ? `color-mix(in srgb, ${COLORS.danger} 12%, transparent)` : fgTint(6),
                        border: "none",
                        cursor: "pointer",
                      }}
                    >
                      <GitMerge size={12} />
                      {nextStep.mergeAnyway.bypass ? "Bypass & merge" : "Merge anyway"}
                    </button>
                  ) : null}
                </div>
              ) : null}
              {nextStep.mergeAnyway.visible && nextStep.mergeAnyway.blocked && nextStep.mergeAnyway.blockedReason ? (
                <div className="mt-2 text-[11.5px]" style={{ color: COLORS.textMuted }}>{nextStep.mergeAnyway.blockedReason}</div>
              ) : null}
            </div>

            {/* Description */}
            <div className="rounded-xl p-3.5" style={{ background: fgTint(2.5), boxShadow: `inset 0 0 0 1px ${COLORS.border}` }}>
              <div className="mb-2 text-[11px] font-semibold uppercase tracking-[0.07em]" style={{ color: COLORS.textMuted }}>
                Description
              </div>
              {bundle.detail?.body?.trim() ? (
                <PrMarkdown repoOwner={repo.owner} repoName={repo.name} variant="document">{bundle.detail.body}</PrMarkdown>
              ) : (
                <div className="text-[12px]" style={{ color: COLORS.textDim }}>No description provided.</div>
              )}
            </div>

            {/* Reviews */}
            {visibleReviews.length > 0 ? (
              <div className="flex flex-col gap-2">
                <div className="text-[11px] font-semibold uppercase tracking-[0.07em]" style={{ color: COLORS.textMuted }}>
                  Reviews ({visibleReviews.length})
                </div>
                {visibleReviews.map((review) => (
                  <div key={review.id} className="rounded-xl p-3" style={{ background: fgTint(2.5), boxShadow: `inset 0 0 0 1px ${COLORS.border}` }}>
                    <div className="flex items-center gap-2 text-[12px]">
                      <span className="font-semibold" style={{ color: COLORS.textPrimary }}>{review.user?.login ?? "Someone"}</span>
                      <span className="rounded px-1.5 py-0.5 text-[10.5px] lowercase" style={{ background: fgTint(7), color: COLORS.textSecondary }}>
                        {review.state.replace(/_/g, " ")}
                      </span>
                      {review.submittedAt ? <span style={{ color: COLORS.textDim }}>{relativeWhen(review.submittedAt)}</span> : null}
                    </div>
                    {review.body.trim() ? (
                      <div className="mt-2">
                        <PrMarkdown repoOwner={repo.owner} repoName={repo.name}>{review.body}</PrMarkdown>
                      </div>
                    ) : null}
                  </div>
                ))}
              </div>
            ) : null}

            {/* Comments */}
            {bundle.comments.length > 0 ? (
              <div className="flex flex-col gap-2">
                <div className="text-[11px] font-semibold uppercase tracking-[0.07em]" style={{ color: COLORS.textMuted }}>
                  Comments ({bundle.comments.length})
                </div>
                {bundle.comments.map((comment) => (
                  <div key={`${comment.kind}-${comment.id}`} className="rounded-xl p-3" style={{ background: fgTint(2.5), boxShadow: `inset 0 0 0 1px ${COLORS.border}` }}>
                    <div className="flex items-center gap-2 text-[12px]">
                      <span className="font-semibold" style={{ color: COLORS.textPrimary }}>{comment.user?.login ?? "Someone"}</span>
                      {comment.path ? (
                        <span className="truncate font-mono text-[11px]" style={{ color: COLORS.textMuted }}>
                          {comment.path}{comment.line ? `:${comment.line}` : ""}
                        </span>
                      ) : null}
                      {comment.createdAt ? <span className="ml-auto shrink-0" style={{ color: COLORS.textDim }}>{relativeWhen(comment.createdAt)}</span> : null}
                    </div>
                    <div className="mt-2">
                      <PrMarkdown repoOwner={repo.owner} repoName={repo.name}>{comment.body}</PrMarkdown>
                    </div>
                  </div>
                ))}
              </div>
            ) : null}

            {/* Comment / Review composer */}
            <div className="rounded-xl p-3" style={{ background: fgTint(3), boxShadow: `inset 0 0 0 1px ${COLORS.border}` }}>
              <div className="mb-2 flex items-center gap-2">
                {(["comment", "review"] as const).map((mode) => (
                  <button
                    key={mode}
                    type="button"
                    disabled={mode === "review" && !isOpen}
                    onClick={() => setComposerMode(mode)}
                    className="rounded-md px-2.5 py-1 text-[11.5px] font-medium capitalize disabled:opacity-40"
                    style={{
                      color: composerMode === mode ? COLORS.textPrimary : COLORS.textMuted,
                      background: composerMode === mode ? fgTint(10) : "transparent",
                      border: "none",
                      cursor: "pointer",
                    }}
                  >
                    {mode}
                  </button>
                ))}
                {composerMode === "review" ? (
                  <div className="ml-auto flex gap-1">
                    {(["APPROVE", "REQUEST_CHANGES", "COMMENT"] as ReviewEvent[]).map((ev) => (
                      <button
                        key={ev}
                        type="button"
                        onClick={() => setReviewEvent(ev)}
                        className="rounded px-2 py-0.5 text-[11px]"
                        style={{
                          color: reviewEvent === ev ? COLORS.textPrimary : COLORS.textMuted,
                          background: reviewEvent === ev ? fgTint(12) : fgTint(4),
                          border: "none",
                          cursor: "pointer",
                        }}
                      >
                        {ev === "APPROVE" ? "Approve" : ev === "REQUEST_CHANGES" ? "Request changes" : "Comment"}
                      </button>
                    ))}
                  </div>
                ) : null}
              </div>
              <textarea
                aria-label={composerMode === "comment" ? "Comment body" : "Review summary"}
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                rows={3}
                disabled={actionBusy}
                placeholder={composerMode === "comment" ? "Leave a comment…" : "Review summary (optional for approval)…"}
                className="w-full resize-y rounded-lg px-3 py-2 text-[12.5px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-[color:var(--color-accent)]"
                style={{
                  color: COLORS.textPrimary,
                  background: COLORS.recessedBg,
                  border: `1px solid ${COLORS.border}`,
                  fontFamily: SANS_FONT,
                }}
              />
              <div className="mt-2 flex justify-end">
                <button
                  type="button"
                  disabled={actionBusy || (composerMode === "comment" ? !draft.trim() : reviewEvent !== "APPROVE" && !draft.trim())}
                  onClick={() => void handleSubmitComposer()}
                  className="inline-flex h-8 items-center gap-1.5 rounded-lg px-3 text-[12px] font-semibold disabled:opacity-40"
                  style={{ color: "var(--color-accent-fg)", background: COLORS.accent, border: "none", cursor: "pointer" }}
                >
                  <PaperPlaneTilt size={13} weight="fill" />
                  {composerMode === "comment" ? "Comment" : "Submit review"}
                </button>
              </div>
            </div>
          </div>
        ) : activeTab === "files" ? (
          bundle.files.length === 0 ? (
            <div className="py-6 text-[12.5px]" style={{ color: COLORS.textMuted }}>No changed files.</div>
          ) : (
            <div className="overflow-hidden rounded-xl" style={{ border: `1px solid ${COLORS.border}` }}>
              {bundle.files.map((file, idx) => {
                const open = expandedFile === file.filename;
                const patch: FilePatch | null = file.patch
                  ? {
                      path: file.filename,
                      oldPath: file.previousFilename ?? undefined,
                      mode: "commit",
                      patch: file.patch,
                      additions: file.additions,
                      deletions: file.deletions,
                      status: file.status === "removed" ? "deleted" : file.status === "copied" ? "added" : file.status,
                    }
                  : null;
                return (
                  <div key={file.filename} style={idx > 0 ? { borderTop: `1px solid ${COLORS.border}` } : undefined}>
                    <button
                      type="button"
                      onClick={() => setExpandedFile(open ? null : file.filename)}
                      className="flex w-full items-center gap-2 px-3.5 py-2.5 text-left hover:bg-fg/[0.04]"
                      style={{ background: "transparent", border: "none", cursor: "pointer" }}
                    >
                      {open ? <CaretDown size={12} style={{ color: COLORS.textMuted }} /> : <CaretRight size={12} style={{ color: COLORS.textMuted }} />}
                      <span className="min-w-0 flex-1 truncate font-mono text-[12px]" style={{ color: COLORS.textPrimary }}>{file.filename}</span>
                      <span className="font-mono text-[11px]" style={{ color: COLORS.success }}>+{file.additions}</span>
                      <span className="font-mono text-[11px]" style={{ color: COLORS.danger }}>-{file.deletions}</span>
                    </button>
                    {open && patch ? (
                      <div style={{ height: 420, borderTop: `1px solid ${COLORS.border}` }}>
                        <AdeDiffViewer patch={patch} editable={false} className="h-full rounded-none border-0" />
                      </div>
                    ) : open ? (
                      <div className="px-4 py-2.5 font-mono text-[11px]" style={{ color: COLORS.textDim, borderTop: `1px solid ${COLORS.border}` }}>
                        Patch unavailable for this file.
                      </div>
                    ) : null}
                  </div>
                );
              })}
            </div>
          )
        ) : (
          <div className="flex flex-col gap-2">
            {checkSummary.total === 0 ? (
              <div className="py-6 text-[12.5px]" style={{ color: COLORS.textMuted }}>No checks reported on this commit.</div>
            ) : (
              <>
                {bundle.checks?.runs.map((run, idx) => {
                  const state = (run.conclusion ?? run.status).toLowerCase();
                  const col = state === "success" ? COLORS.success : ["failure", "timed_out", "cancelled", "action_required"].includes(state) ? COLORS.danger : COLORS.warning;
                  return (
                    <div key={`${run.name}-${idx}`} className="flex items-center gap-2 rounded-lg px-3 py-2 text-[12.5px]" style={{ background: fgTint(3), border: `1px solid ${COLORS.border}` }}>
                      <span style={{ color: col }}>
                        {state === "success" ? <CheckCircle size={13} weight="fill" /> : state === "failure" ? <XCircle size={13} weight="fill" /> : <Clock size={13} />}
                      </span>
                      <span className="min-w-0 flex-1 truncate" style={{ color: COLORS.textPrimary }}>{run.name}</span>
                      <span className="text-[11px]" style={{ color: COLORS.textMuted, fontFamily: MONO_FONT }}>{state}</span>
                      {run.htmlUrl ? (
                        <button type="button" className="kit-icon-btn" onClick={() => openOnGithub(run.htmlUrl)} aria-label={`Open ${run.name} on GitHub`}>
                          <ArrowSquareOut size={12} />
                        </button>
                      ) : null}
                    </div>
                  );
                })}
                {bundle.checks?.statuses.map((st) => {
                  const state = st.state.toLowerCase();
                  const col = state === "success" ? COLORS.success : state === "failure" || state === "error" ? COLORS.danger : COLORS.warning;
                  return (
                    <div key={st.context} className="flex items-center gap-2 rounded-lg px-3 py-2 text-[12.5px]" style={{ background: fgTint(3), border: `1px solid ${COLORS.border}` }}>
                      <span style={{ color: col }}>
                        {state === "success" ? <CheckCircle size={13} weight="fill" /> : state === "failure" || state === "error" ? <XCircle size={13} weight="fill" /> : <Clock size={13} />}
                      </span>
                      <span className="min-w-0 flex-1 truncate" style={{ color: COLORS.textPrimary }}>{st.context}</span>
                      <span className="text-[11px]" style={{ color: COLORS.textMuted, fontFamily: MONO_FONT }}>{state}</span>
                      {st.targetUrl ? (
                        <button type="button" className="kit-icon-btn" onClick={() => openOnGithub(st.targetUrl)} aria-label={`Open ${st.context} on GitHub`}>
                          <ArrowSquareOut size={12} />
                        </button>
                      ) : null}
                    </div>
                  );
                })}
              </>
            )}
          </div>
        )}
      </div>

      <PrMergeDialog
        open={mergeDialog.open}
        onOpenChange={(open) => setMergeDialog((cur) => ({ ...cur, open }))}
        pr={pr}
        status={status}
        commits={[]}
        defaultMethod={readLastMergeMethod("squash")}
        actionBusy={actionBusy}
        skips={nextStep.kind === "ready" ? [] : nextStep.mergeAnyway.skips}
        preferBypass={mergeDialog.bypass}
        onMethodChange={writeLastMergeMethod}
        onMerge={(result) => void handleMerge(result)}
      />
    </div>
  );
}
