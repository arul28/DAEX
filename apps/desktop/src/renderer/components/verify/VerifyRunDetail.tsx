import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import {
  ArrowClockwise, ArrowRight, ArrowSquareOut, Camera, CaretRight, ChatCenteredText, Check, CheckCircle, CircleNotch, Desktop, FlagBanner, GithubLogo, GitBranch, GitCommit, MagnifyingGlass, Minus, Robot, StopCircle, TestTube, Timer, Warning, X,
} from "@phosphor-icons/react";
import { BRAND } from "../../../shared/brand";
import { cloudUnitWords } from "../../../shared/cloudUnitWords";
import { verifyIsIncomplete } from "../../../shared/verify/verifyGithubFormat";
import { verifyChatRoute, verifyRepoRefOf, verifyRepoRoute, verifyRunRoute } from "../../../shared/verify/verifyRoutes";
import { isVerifyRunLive, type VerifyFinding, type VerifyHome, type VerifyRun, type VerifyRunChat, type VerifyRunDetail as Detail, type VerifyTier } from "../../../shared/verify/verifyTypes";
import { ipcErrorMessage } from "../../lib/format";
import { openExternalUrl } from "../../lib/openExternal";
import { useLatestCallback } from "../../lib/stableIdentity";
import { useDocumentVisible } from "../../lib/useDocumentVisible";
import { useCloudAccount } from "../../state/cloudAccountStore";
import { accountReadStamp, isAccountReadCurrent } from "../../state/accountScopedStorage";
import { noteVerifyLanes } from "../../state/verifyLanes";
import { patchPostedFinding } from "../../state/postedVerifyRuns";
import { patchVerifyRun, reportVerifyFailure } from "../../state/verifyHomeStore";
import { showToast } from "../app/toast/toastStore";
import { Banner } from "../ui/notice";
import { cancelVerify, startVerify } from "./verifyActions";
import { VerifyFindingCard } from "./VerifyFindingCard";
import { VerifyBack, VerifyMessage, VerifyPill, useMounted, useNow } from "./verifyParts";
import type { VerifyPlaces } from "./verifyPlaces";
import { isVerifyProofMode, proofModeShortLabel, readVerifyProofMode } from "./verifyProofMode";
import {
  TIER_WORDS, bugCounts, configuredModelLabel, effectiveStepStatus, labelledRunChats, milestoneDetail, milestoneLabel, modelName, plural, postedWords, reportedFindings, runComputerLabel, runDurationMs, spanWords, stepDurationMs, triggerWords, verdictOf,
} from "./verifyWords";

const LIVE_POLL_MS = 3_000;
const WAITING_POLL_MS = 10_000;

/** One review, by its id. Polls quietly while live and visible. */
export function useVerifyRunDetail(runId: string | null): { detail: Detail | null; error: { code: string; message: string } | null; retry: () => void; set: (runId: string, change: (detail: Detail) => Detail) => void } {
  const [read, setRead] = useState<{ id: string | null; detail: Detail | null; error: { code: string; message: string } | null }>({ id: null, detail: null, error: null });
  const visible = useDocumentVisible();
  const wanted = useRef(runId);
  wanted.current = runId;
  const busy = useRef<string | null>(null);
  const version = useRef(0);
  const load = useCallback(async () => {
    const id = wanted.current;
    if (!id || busy.current === id || !window.ade.verify) return;
    busy.current = id;
    const from = version.current;
    const stamp = accountReadStamp();
    const answer = await window.ade.verify.getRun({ runId: id }).catch((error: unknown) => {
      reportVerifyFailure(error, "run");
      return { ok: false as const, code: "network", message: ipcErrorMessage(error) };
    });
    if (busy.current === id) busy.current = null;
    if (!isAccountReadCurrent(stamp) || wanted.current !== id || version.current !== from) return;
    if (answer.ok) {
      noteVerifyLanes([answer.result.run]);
      patchVerifyRun({ ...answer.result.run, bugs: bugCounts(answer.result.findings) });
      setRead({ id, detail: answer.result, error: null });
    } else setRead((was) => ({ id, detail: was.id === id ? was.detail : null, error: { code: answer.code, message: answer.message } }));
  }, []);
  useEffect(() => { if (visible) void load(); }, [load, runId, visible]);
  const status = read.id === runId ? read.detail?.run.status : undefined;
  useEffect(() => {
    if (!visible || !status || !isVerifyRunLive(status)) return undefined;
    const timer = window.setInterval(() => void load(), status === "running" ? LIVE_POLL_MS : WAITING_POLL_MS);
    return () => window.clearInterval(timer);
  }, [load, status, visible]);
  const set = useCallback((id: string, change: (detail: Detail) => Detail) => {
    version.current += 1;
    setRead((was) => (was.id === id && was.detail ? { id, detail: change(was.detail), error: null } : was));
  }, []);
  const current = read.id === runId ? read : null;
  return { detail: current?.detail ?? null, error: current?.error ?? null, retry: load, set };
}

/** Walk chained `supersededBy` pointers (A -> B -> C) across known runs so "Open latest" lands on the newest review. */
function resolveLatestRunId(run: VerifyRun | null, recentRuns: readonly VerifyRun[] | undefined): string | null {
  const initial = run?.supersededBy;
  if (!run || !initial || initial === run.id) return null;
  const byId = new Map((recentRuns ?? []).map((entry) => [entry.id, entry]));
  const seen = new Set<string>([run.id]);
  let current = initial;
  while (!seen.has(current)) {
    seen.add(current);
    const next = byId.get(current)?.supersededBy;
    if (!next || seen.has(next)) break;
    current = next;
  }
  return current;
}

export function VerifyRunDetail({ runId, home, places }: { runId: string; home: VerifyHome | null; places: VerifyPlaces }) {
  const navigate = useNavigate();
  const { detail, error, retry, set } = useVerifyRunDetail(runId);
  const run = detail?.run ?? home?.recentRuns.find((entry) => entry.id === runId) ?? null;
  const live = run ? isVerifyRunLive(run.status) : false;
  const now = useNow(run?.status === "running");
  const [busy, setBusy] = useState(false);
  const mounted = useMounted();
  // If the user is actively watching a live review when a newer commit supersedes it, jump cleanly to the latest run.
  const watchedLiveId = useRef<string | null>(null);
  const nextRunId = resolveLatestRunId(run, home?.recentRuns);
  useEffect(() => {
    if (!run) return;
    if (live) {
      watchedLiveId.current = run.id;
    } else if (nextRunId && watchedLiveId.current === run.id) {
      watchedLiveId.current = null;
      showToast({ tone: "info", title: "Switched to latest review", message: "A newer commit replaced the previous run." });
      navigate(verifyRunRoute(nextRunId), { replace: true });
    } else if (watchedLiveId.current !== run.id) {
      watchedLiveId.current = null;
    }
  }, [live, navigate, nextRunId, run]);
  const answered = useLatestCallback((next: VerifyFinding) => {
    if (!detail) return;
    const withAnswer = (findings: readonly VerifyFinding[]) => findings.map((finding) => (finding.id === next.id ? next : finding));
    set(runId, (current) => ({ ...current, findings: withAnswer(current.findings) }));
    patchVerifyRun({ ...detail.run, bugs: bugCounts(withAnswer(detail.findings)) });
    patchPostedFinding(runId, next);
  });

  if (!run) {
    if (!error) return <div className="vf-loading" role="status"><CircleNotch size={14} className="animate-spin" aria-hidden /> Loading review…</div>;
    const gone = error.code === "not_found";
    return (
      <VerifyMessage title={gone ? "This review isn't here" : "Couldn't load the review"} action={gone ? <VerifyBack label="Back to reviews" /> : <button type="button" className="kit-btn kit-btn-primary" onClick={retry}>Try again</button>}>
        {gone ? "It was deleted, or it belongs to another account." : error.message}
      </VerifyMessage>
    );
  }

  const summary = home?.repos.find((entry) => entry.repo.toLowerCase() === run.repo.toLowerCase()) ?? null;
  const policy = summary?.config.proofPolicy ?? detail?.proofPolicy ?? "proven_and_verified";
  const machineKey = run.machineKey ?? (run.target.kind === "own_machine" ? run.target.machineKey : null);
  const place = places.of(run.repo).find((entry) => entry.machineKey === machineKey) ?? null;
  const computer = runComputerLabel(run, places);
  const verdict = verdictOf(run, detail ? bugCounts(detail.findings) : run.bugs ?? null, policy);
  const took = runDurationMs(run, now);
  // Only fall back to the repository's configured model while live so finished runs are never retroactively mislabeled.
  const resolvedModel = modelName(run.modelId) ?? (live && summary ? configuredModelLabel(summary.config.modelConfig) : null);

  // Only show proof mode when recorded on the run itself or while live so historical runs aren't retroactively relabelled.
  const recordedProofMode = (run as VerifyRun & { proofMode?: unknown }).proofMode;
  const proofModeLabel = isVerifyProofMode(recordedProofMode)
    ? proofModeShortLabel(recordedProofMode)
    : live && summary
      ? proofModeShortLabel(readVerifyProofMode(summary.config, run.repo))
      : null;

  const again = async () => {
    if (busy) return;
    setBusy(true);
    const made = await startVerify(run.repo, run.prNumber, place?.pin ?? null);
    if (!mounted.current) return;
    setBusy(false);
    if (made) navigate(verifyRunRoute(made.id));
  };
  const cancel = async () => {
    if (busy) return;
    setBusy(true);
    const ended = await cancelVerify(run.id);
    if (!mounted.current) return;
    setBusy(false);
    if (ended) set(ended.id, (current) => ({ ...current, run: ended }));
  };

  const ref = verifyRepoRefOf(run.repo);
  const showCredits = took !== null && (run.creditsMilli > 0 || run.target.kind === "cloud");

  return (
    <div className="vf-page vf-detail">
      <VerifyBack />

      {nextRunId ? (
        <Banner
          layout="inline"
          model={{
            id: `verify-superseded-${run.id}`,
            tone: "info",
            icon: <GitCommit size={16} weight="duotone" />,
            title: "Superseded by a newer commit",
            detail: `A newer push started a fresh review for PR #${run.prNumber}.`,
            actions: [{ label: "View latest review", variant: "solid", onClick: () => navigate(verifyRunRoute(nextRunId)) }],
          }}
        />
      ) : null}

      <div className="kit-card vf-sheet vf-run-hero" data-float="true">
        <header className="vf-detail-head">
          <div className="vf-detail-title">
            <div className="vf-detail-heading">
              <div className="vf-detail-status-line">
                {run.status === "running" ? (
                  <span className="vf-live-banner" role="status">
                    <i className="vf-live" aria-hidden />
                    <span>In review</span>
                  </span>
                ) : (
                  <VerifyPill tone={verdict.tone}>{verdict.label}</VerifyPill>
                )}
                <button type="button" className="vf-fact" onClick={() => openExternalUrl(run.prUrl)}>
                  <GithubLogo size={13} aria-hidden />
                  {run.repo} #{run.prNumber}
                  <ArrowSquareOut size={11} aria-hidden />
                </button>
              </div>
              <h1>{run.prTitle}</h1>
            </div>
            <div className="vf-detail-actions">
              {live ? (
                <button type="button" className="kit-btn" disabled={busy} onClick={() => void cancel()}>
                  {busy ? <CircleNotch size={13} className="animate-spin" aria-hidden /> : <StopCircle size={14} aria-hidden />}
                  Cancel
                </button>
              ) : nextRunId ? (
                <Link to={verifyRunRoute(nextRunId)} className="kit-btn kit-btn-primary">
                  Open latest review<ArrowRight size={13} aria-hidden />
                </Link>
              ) : (
                <button
                  type="button"
                  className="kit-btn kit-btn-primary"
                  disabled={busy || (summary !== null && !summary.config.enabled)}
                  title={summary && !summary.config.enabled ? `${BRAND.VERIFY_TAB_LABEL} is off for this repository` : undefined}
                  onClick={() => void again()}
                >
                  {busy ? <CircleNotch size={13} className="animate-spin" aria-hidden /> : <ArrowClockwise size={13} aria-hidden />}
                  Re-run {BRAND.VERIFY_TAB_LABEL}
                </button>
              )}
            </div>
          </div>

          <div className="vf-detail-facts">
            <span className="vf-fact" title={`Checked at commit ${run.headSha}`}><GitCommit size={13} aria-hidden /><span className="kit-num">{run.headSha.slice(0, 7)}</span></span>
            {resolvedModel ? <span className="vf-fact"><Robot size={13} aria-hidden />{resolvedModel}</span> : null}
            <span className="vf-fact"><Desktop size={13} aria-hidden />{computer}</span>
            {proofModeLabel ? <span className="vf-fact"><Camera size={13} aria-hidden />{proofModeLabel}</span> : null}
            {took !== null ? <span className="vf-fact"><Timer size={13} aria-hidden /><span className="kit-num" data-face="ui">{spanWords(took)}</span></span> : null}
            {showCredits ? <Credits milli={run.creditsMilli} /> : null}
          </div>
        </header>

        <MilestoneFeed key={run.id} run={run} now={now} took={took} computer={computer} />
      </div>

      <section aria-label="Findings" className="vf-findings">
        {detail
          ? <Findings detail={detail} policy={policy} onAnswered={answered} />
          : error
            ? <div className="vf-loading" role="alert">{error.message} <button type="button" className="vf-link" onClick={retry}>Try again</button></div>
            : <div className="vf-loading" role="status"><CircleNotch size={14} className="animate-spin" aria-hidden /> Loading findings…</div>}
      </section>

      <footer className="vf-detail-footer">
        <CollapsibleChats key={run.id} run={run} />
        <div className="kit-panel vf-meta-bar" aria-label="Review details">
          <span><GitBranch size={13} aria-hidden /><b>{run.headRef} → {run.baseRef}</b></span>
          <span>Trigger: <b>{triggerWords(run)}</b></span>
          {run.author ? <span>Author: <b>{run.author}{run.isFork ? " · fork" : ""}</b></span> : null}
          {ref && summary ? (
            <Link to={verifyRepoRoute(ref)} className="vf-meta-link">
              Repository settings<CaretRight size={11} aria-hidden />
            </Link>
          ) : null}
        </div>
      </footer>
    </div>
  );
}

function Credits({ milli }: { milli: number }) {
  const words = cloudUnitWords(useCloudAccount(true));
  return <span className="vf-fact">{words.milli(milli)}</span>;
}

// ── live milestone stream ──────────────────────────────────────────

/**
 * Calm, plain-English milestone feed inspired by Greptile & CodeRabbit.
 * Expands automatically while a review is live or failed; collapses cleanly
 * into a 1-line summary bar once completed/cancelled so findings stay above the fold.
 * On any terminal run, every step duration freezes at `run.endedAt` and never renders an active spinner.
 */
function MilestoneFeed({ run, now, took, computer }: { run: VerifyRun; now: number; took: number | null; computer: string }) {
  const defaultExpanded = isVerifyRunLive(run.status) || run.status === "failed";
  const [expanded, setExpanded] = useState(defaultExpanded);
  const prevDefaultExpanded = useRef(defaultExpanded);
  useEffect(() => {
    // Collapse back to the 1-line summary bar when a watched live review completes or is cancelled.
    if (prevDefaultExpanded.current && !defaultExpanded) setExpanded(false);
    prevDefaultExpanded.current = defaultExpanded;
  }, [defaultExpanded]);
  const posted = postedWords(run);

  if (!defaultExpanded && !expanded) {
    const summaryText = run.status === "completed"
      ? [took !== null ? `Completed in ${spanWords(took)}` : "Completed", posted].filter(Boolean).join(" · ")
      : run.supersededBy
        ? [took !== null ? `Replaced after ${spanWords(took)}` : "Replaced", "A newer commit was pushed."].join(" · ")
        : [took !== null ? `Stopped after ${spanWords(took)}` : "Stopped", run.error ?? (run.status === "cancelled" ? "Review stopped before completion." : "Review skipped.")].join(" · ");
    return (
      <div className="vf-timeline-bar">
        <span className="vf-timeline-summary">
          {run.status === "completed" ? <CheckCircle size={14} weight="fill" className="vf-ok-icon" aria-hidden /> : <Minus size={14} aria-hidden />}
          <span>{summaryText}</span>
        </span>
        <button type="button" className="vf-link" onClick={() => setExpanded(true)}>
          Show activity
        </button>
      </div>
    );
  }

  return (
    <div className="vf-timeline" role="region" aria-label="Review progress">
      {run.status === "queued" ? (
        <p className="vf-timeline-wait">Waiting for {computer.replace(/^This/, "this")} to pick up this review…</p>
      ) : null}
      <ol className="vf-milestones">
        {run.steps.map((step) => {
          const displayStatus = effectiveStepStatus(step, run.status);
          const duration = stepDurationMs(step, run, now);
          const fallbackDetail = displayStatus === "stopped"
            ? (run.supersededBy ? "Replaced by newer commit" : "Stopped")
            : step.id === "publish" && displayStatus === "done" && !step.detail ? posted : null;
          const detail = milestoneDetail(step, fallbackDetail);
          return (
            <li key={step.id} className="vf-milestone" data-status={displayStatus}>
              <span className="vf-milestone-dot" aria-hidden>
                {displayStatus === "done" ? <Check size={10} weight="bold" /> :
                  displayStatus === "running" ? <CircleNotch size={15} weight="bold" className="animate-spin" /> :
                    displayStatus === "failed" ? <X size={10} weight="bold" /> :
                      displayStatus === "skipped" || displayStatus === "stopped" ? <Minus size={10} weight="bold" /> : null}
              </span>
              <div className="vf-milestone-body">
                <span className="vf-milestone-title">{milestoneLabel(step, displayStatus)}</span>
                {detail ? <span className="vf-milestone-detail">{detail}</span> : null}
              </div>
              <span className="vf-milestone-time kit-num" data-face="ui">
                {duration !== null ? spanWords(duration) : displayStatus === "skipped" ? "Skipped" : displayStatus === "stopped" ? "Stopped" : ""}
              </span>
            </li>
          );
        })}
      </ol>
      {!defaultExpanded ? (
        <div className="vf-timeline-collapse">
          <button type="button" className="vf-link" onClick={() => setExpanded(false)}>Hide activity</button>
        </div>
      ) : null}
    </div>
  );
}

// ── findings ───────────────────────────────────────────────────────

function Findings({ detail: { run, findings }, policy, onAnswered }: { detail: Detail; policy: "proven_only" | "proven_and_verified"; onAnswered: (finding: VerifyFinding) => void }) {
  const reported = reportedFindings(findings, policy);
  const hidden = findings.length - reported.length;
  const fixed = run.rechecks.filter((entry) => entry.status === "fixed").length;
  const live = isVerifyRunLive(run.status);
  const found = reported.filter((finding) => finding.feedback !== "intended_behavior").length;

  return (
    <>
      <div className="vf-findings-head">
        <h2 className="vf-h2">{found ? plural(found, "finding") : "Findings"}</h2>
        {fixed ? (
          <span className="vf-note" data-tone="ok">
            <CheckCircle size={14} weight="fill" aria-hidden />
            {plural(fixed, "earlier bug")} fixed
          </span>
        ) : null}
      </div>
      {reported.length ? (
        <dl className="vf-legend">
          {(Object.keys(TIER_WORDS) as VerifyTier[])
            .filter((tier) => reported.some((finding) => finding.tier === tier))
            .map((tier) => (
              <div key={tier}>
                <dt>{TIER_WORDS[tier].label}</dt>
                <dd>{TIER_WORDS[tier].hint}</dd>
              </div>
            ))}
        </dl>
      ) : null}
      {reported.map((finding) => <VerifyFindingCard key={finding.id} finding={finding} run={run} onAnswered={onAnswered} />)}
      {reported.length ? null : live ? (
        <Nothing icon={<MagnifyingGlass size={22} aria-hidden />} title="Review in progress" text="Verified findings will appear here as checks complete." />
      ) : run.status === "completed" && !verifyIsIncomplete(run, policy) ? (
        <Nothing tone="ok" icon={<CheckCircle size={26} weight="fill" aria-hidden />} title="No bugs found" text="This pull request passed all checks cleanly." />
      ) : run.status === "completed" ? (
        <Nothing tone="warn" icon={<Warning size={24} weight="fill" aria-hidden />} title="Not everything could be checked" text="No bugs were reported, but part of this review could not finish." />
      ) : run.supersededBy && run.supersededBy !== run.id ? (
        <Nothing icon={<GitCommit size={22} aria-hidden />} title="Replaced by a newer review" text="A newer commit was pushed to this pull request. Open the latest review to see current findings." />
      ) : (
        <Nothing icon={<FlagBanner size={22} aria-hidden />} title={run.status === "failed" ? "Review didn't finish" : run.status === "skipped" ? "Review skipped" : "Review stopped"} text={run.error ?? `Re-run ${BRAND.VERIFY_TAB_LABEL} to check this pull request again.`} />
      )}
      {hidden ? <p className="vf-note">{plural(hidden, "finding")} hidden because this repository only posts test-proven bugs.</p> : null}
    </>
  );
}

function Nothing({ icon, title, text, tone }: { icon: React.ReactNode; title: string; text: string; tone?: "ok" | "warn" }) {
  return <div className="kit-card vf-nothing" data-tone={tone}>{icon}<b>{title}</b><span>{text}</span></div>;
}

// ── collapsible agent chats ────────────────────────────────────────

const ROLE_ICONS: Record<VerifyRunChat["role"], typeof Check> = {
  detective: MagnifyingGlass,
  scientist: TestTube,
  judge: CheckCircle,
};

/** Clean human-labelled chat rows, reused by the collapsible drawer and VerifyChat sidebar. */
export function ChatRows({ run, current }: { run: Pick<VerifyRun, "id" | "chats">; current?: string }) {
  const rows = labelledRunChats(run.chats);
  return (
    <ul className="vf-list-reset" aria-label="Agent chats">
      {rows.map(({ chat, role, about }) => {
        const Glyph = ROLE_ICONS[chat.role];
        return (
          <li key={chat.sessionId}>
            <Link
              className="kit-row vf-chat-row"
              aria-current={current === chat.sessionId ? "page" : undefined}
              replace={current !== undefined}
              to={verifyChatRoute({ runId: run.id, sessionId: chat.sessionId })}
            >
              <Glyph size={14} aria-hidden />
              <span className="vf-chat-name">
                <b>{role}</b>
                {about ? <span className="vf-cut">· {about}</span> : null}
              </span>
              {current === undefined ? <CaretRight size={11} aria-hidden /> : null}
            </Link>
          </li>
        );
      })}
    </ul>
  );
}

function CollapsibleChats({ run }: { run: VerifyRun }) {
  const [open, setOpen] = useState(false);
  const count = run.chats.length;
  return (
    <section className="kit-card vf-chats-drawer" data-open={open || undefined} aria-label="Inspect agent chats">
      <button
        type="button"
        className="vf-chats-toggle"
        aria-expanded={open}
        aria-controls="vf-agent-chats-panel"
        onClick={() => setOpen((was) => !was)}
      >
        <CaretRight size={12} weight="bold" aria-hidden />
        <ChatCenteredText size={15} weight="duotone" aria-hidden />
        <span>Inspect agent chats</span>
        <span className="vf-chats-count kit-num">{count}</span>
        <span className="vf-chats-hint">
          {count ? (open ? "Hide" : "View transcripts") : isVerifyRunLive(run.status) ? "Starting soon" : "None recorded"}
        </span>
      </button>
      {open ? (
        <div id="vf-agent-chats-panel" className="vf-chats-body">
          {count ? <ChatRows run={run} /> : <p className="vf-none">{isVerifyRunLive(run.status) ? "Agent transcripts will appear here as passes start." : "No agent transcripts were recorded for this review."}</p>}
        </div>
      ) : null}
    </section>
  );
}
