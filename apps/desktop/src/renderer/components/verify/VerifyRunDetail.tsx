import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import { ArrowClockwise, ArrowSquareOut, CaretRight, Check, CheckCircle, CircleNotch, Desktop, FlagBanner, Gavel, GithubLogo, GitCommit, MagnifyingGlass, Minus, Robot, StopCircle, TestTube, Timer, Warning, X } from "@phosphor-icons/react";
import { BRAND } from "../../../shared/brand";
import { cloudUnitWords } from "../../../shared/cloudUnitWords";
import { verifyIsIncomplete } from "../../../shared/verify/verifyGithubFormat";
import { verifyChatRoute, verifyRepoRefOf, verifyRepoRoute, verifyRunRoute } from "../../../shared/verify/verifyRoutes";
import { isVerifyRunLive, type VerifyFinding, type VerifyHome, type VerifyRun, type VerifyRunChat, type VerifyRunDetail as Detail, type VerifyRunStep, type VerifyStepId, type VerifyTier } from "../../../shared/verify/verifyTypes";
import { ipcErrorMessage } from "../../lib/format";
import { openExternalUrl } from "../../lib/openExternal";
import { useLatestCallback } from "../../lib/stableIdentity";
import { useDocumentVisible } from "../../lib/useDocumentVisible";
import { useCloudAccount } from "../../state/cloudAccountStore";
import { accountReadStamp, isAccountReadCurrent } from "../../state/accountScopedStorage";
import { noteVerifyLanes } from "../../state/verifyLanes";
import { patchPostedFinding } from "../../state/postedVerifyRuns";
import { patchVerifyRun, reportVerifyFailure } from "../../state/verifyHomeStore";
import { cancelVerify, startVerify } from "./verifyActions";
import { VerifyFindingCard } from "./VerifyFindingCard";
import { VerifyBack, VerifyMessage, VerifyPill, useMounted, useNow } from "./verifyParts";
import type { VerifyPlaces } from "./verifyPlaces";
import { STEP_WORDS, TIER_WORDS, bugCounts, chatName, modelName, plural, postedWords, reportedFindings, runDurationMs, runNow, spanWords, triggerWords, verdictOf } from "./verifyWords";

const LIVE_POLL_MS = 3_000;
const WAITING_POLL_MS = 10_000;

/** One review, by its id. It is read again while it runs and someone looks. */
export function useVerifyRunDetail(runId: string | null): { detail: Detail | null; error: { code: string; message: string } | null; retry: () => void; set: (runId: string, change: (detail: Detail) => Detail) => void } {
  const [read, setRead] = useState<{ id: string | null; detail: Detail | null; error: { code: string; message: string } | null }>({ id: null, detail: null, error: null });
  const visible = useDocumentVisible();
  const wanted = useRef(runId);
  wanted.current = runId;
  const busy = useRef<string | null>(null);
  /** An answer given on the page meanwhile is newer than a read on its way. */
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
    // Another account signed in meanwhile: this review is not theirs to see.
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

export function VerifyRunDetail({ runId, home, places }: { runId: string; home: VerifyHome | null; places: VerifyPlaces }) {
  const navigate = useNavigate();
  const { detail, error, retry, set } = useVerifyRunDetail(runId);
  const run = detail?.run ?? home?.recentRuns.find((entry) => entry.id === runId) ?? null;
  const live = run ? isVerifyRunLive(run.status) : false;
  const now = useNow(live);
  const [busy, setBusy] = useState(false);
  const mounted = useMounted();
  const answered = useLatestCallback((next: VerifyFinding) => {
    if (!detail) return;
    const withAnswer = (findings: readonly VerifyFinding[]) => findings.map((finding) => (finding.id === next.id ? next : finding));
    set(runId, (now) => ({ ...now, findings: withAnswer(now.findings) }));
    patchVerifyRun({ ...detail.run, bugs: bugCounts(withAnswer(detail.findings)) });
    patchPostedFinding(runId, next);
  });
  if (!run) {
    if (!error) return <div className="vf-loading" role="status">Loading the review…</div>;
    const gone = error.code === "not_found";
    return (
      <VerifyMessage title={gone ? "This review isn't here" : "Couldn't load the review"} action={gone ? <VerifyBack label="See your reviews" /> : <button type="button" className="kit-btn kit-btn-primary" onClick={retry}>Try again</button>}>
        {gone ? "It was deleted, or it belongs to another account." : error.message}
      </VerifyMessage>
    );
  }
  const summary = home?.repos.find((entry) => entry.repo.toLowerCase() === run.repo.toLowerCase()) ?? null;
  const policy = summary?.config.proofPolicy ?? detail?.proofPolicy ?? "proven_and_verified";
  const machineKey = run.machineKey ?? (run.target.kind === "own_machine" ? run.target.machineKey : null);
  const place = places.of(run.repo).find((entry) => entry.machineKey === machineKey) ?? null;
  const verdict = verdictOf(run, detail ? bugCounts(detail.findings) : run.bugs ?? null, policy);
  const took = runDurationMs(run, now);
  const again = async () => {
    setBusy(true);
    const made = await startVerify(run.repo, run.prNumber, place?.pin ?? null);
    setBusy(false);
    if (made && mounted.current) navigate(verifyRunRoute(made.id));
  };
  const cancel = async () => {
    setBusy(true);
    const ended = await cancelVerify(run.id);
    setBusy(false);
    if (ended) set(ended.id, (now) => ({ ...now, run: ended }));
  };
  const ref = verifyRepoRefOf(run.repo);
  return (
    <div className="vf-page vf-detail">
      <VerifyBack />
      <div className="kit-card vf-sheet" data-float="true">
      <header className="vf-detail-head">
        <div className="vf-detail-title">
          <h1>{run.prTitle}</h1>
          <div className="vf-detail-actions">
            {live
              ? <button type="button" className="kit-btn" disabled={busy} onClick={() => void cancel()}><StopCircle size={14} aria-hidden />Cancel</button>
              : <button type="button" className="kit-btn kit-btn-primary" disabled={busy || (summary !== null && !summary.config.enabled)} title={summary && !summary.config.enabled ? `${BRAND.VERIFY_TAB_LABEL} is off for this repository` : undefined} onClick={() => void again()}>{busy ? <CircleNotch size={13} className="animate-spin" aria-hidden /> : <ArrowClockwise size={13} aria-hidden />}Re-run {BRAND.VERIFY_TAB_LABEL}</button>}
          </div>
        </div>
        <div className="vf-detail-facts">
          <VerifyPill tone={verdict.tone}>{verdict.label}</VerifyPill>
          <button type="button" className="vf-fact" onClick={() => openExternalUrl(run.prUrl)}><GithubLogo size={13} aria-hidden />{run.repo} #{run.prNumber}<ArrowSquareOut size={11} aria-hidden /></button>
          <span className="vf-fact" title={`Checked at commit ${run.headSha}`}><GitCommit size={13} aria-hidden /><span className="kit-num">{run.headSha.slice(0, 7)}</span></span>
          {modelName(run.modelId) ? <span className="vf-fact"><Robot size={13} aria-hidden />{modelName(run.modelId)}</span> : null}
          <span className="vf-fact"><Desktop size={13} aria-hidden />{places.nameOf(machineKey)}</span>
          {took === null ? null : <span className="vf-fact"><Timer size={13} aria-hidden /><span className="kit-num" data-face="ui">{spanWords(took)}</span></span>}
          {took === null ? null : <Credits milli={run.creditsMilli} />}
        </div>
      </header>
      {run.supersededBy ? <p className="vf-note">A newer commit replaced this review. <Link to={verifyRunRoute(run.supersededBy)}>Open the new one</Link></p> : null}
      <Steps run={run} now={now} computer={places.nameOf(machineKey)} />
      </div>
      <div className="vf-detail-grid">
        <section aria-label="Bugs" className="vf-findings">
          {detail
            ? <Findings detail={detail} policy={policy} onAnswered={answered} />
            : error ? <div className="vf-loading" role="alert">{error.message} <button type="button" className="vf-link" onClick={retry}>Try again</button></div> : <div className="vf-loading" role="status">Loading the bugs…</div>}
        </section>
        <aside className="vf-side">
          <Chats run={run} />
          <section className="kit-card vf-about" aria-label="About this review">
            <div><span>Reason</span><b>{triggerWords(run)}</b></div>
            {run.author ? <div><span>Author</span><b>{run.author}{run.isFork ? " · fork" : ""}</b></div> : null}
            <div><span>Branch</span><b title={`${run.headRef} into ${run.baseRef}`}>{run.headRef} → {run.baseRef}</b></div>
            {ref && summary ? <Link to={verifyRepoRoute(ref)}>Repository settings<CaretRight size={11} aria-hidden /></Link> : null}
          </section>
        </aside>
      </div>
    </div>
  );
}

function Credits({ milli }: { milli: number }) {
  const words = cloudUnitWords(useCloudAccount(true));
  return <span className="vf-fact">{milli > 0 ? words.milli(milli) : "0 credits"}</span>;
}

// ── steps ──────────────────────────────────────────────────────────

const STEP_ICONS: Record<VerifyStepId, typeof Check> = { snapshot_boot: Desktop, detectives: MagnifyingGlass, scientist: TestTube, judge: Gavel, publish: GithubLogo };

/** The five steps. A review that ended keeps them: pick one to see what it said. */
function Steps({ run, now, computer }: { run: VerifyRun; now: number; computer: string }) {
  const [picked, setPicked] = useState<VerifyStepId | null>(null);
  const live = run.steps.find((step) => step.status === "running") ?? null;
  const broke = run.steps.find((step) => step.status === "failed") ?? null;
  // A review that is over shows its judge's answer until another step is picked, or what it posted when there was nothing to judge.
  const judged = run.steps.find((step) => step.id === "judge");
  const last = run.status !== "completed" ? undefined : judged?.status === "skipped" ? run.steps.find((step) => step.id === "publish") : judged;
  const shown = run.steps.find((step) => step.id === picked) ?? live ?? broke ?? last ?? null;
  return (
    <section className="vf-steps" aria-label="Steps">
      <ol>
        {run.steps.map((step) => {
          const Glyph = STEP_ICONS[step.id];
          const took = step.startedAt === null ? null : (step.endedAt ?? (step.status === "running" ? now : step.startedAt)) - step.startedAt;
          return (
            <li key={step.id} data-status={step.status}>
              <button type="button" aria-pressed={shown?.id === step.id} aria-current={step.status === "running" ? "step" : undefined} onClick={() => setPicked(picked === step.id ? null : step.id)} title={STEP_WORDS[step.id].hint}>
                <span className="vf-step-mark"><Glyph size={17} aria-hidden /><StepState step={step} /></span>
                <b>{STEP_WORDS[step.id].name}</b>
                <small>{stepWords(step, took)}</small>
              </button>
            </li>
          );
        })}
      </ol>
      <p className="vf-step-line" role="status">
        {shown ? <><b>{STEP_WORDS[shown.id].hint}.</b> {shown.detail ?? (shown.status === "pending" ? "Not started." : shown.id === "publish" ? postedWords(run) ?? "" : "")}</>
          : runNow(run, computer)}
      </p>
    </section>
  );
}

const stepWords = (step: VerifyRunStep, took: number | null): string =>
  step.status === "pending" ? "Next" : step.status === "skipped" ? "Skipped" : step.status === "failed" ? "Stopped" : took === null ? (step.status === "done" ? "Done" : "Working") : spanWords(took);

function StepState({ step }: { step: VerifyRunStep }) {
  if (step.status === "running") return <i><CircleNotch size={12} weight="bold" className="animate-spin" aria-label="Working" /></i>;
  if (step.status === "done") return <i><Check size={10} weight="bold" aria-label="Done" /></i>;
  if (step.status === "failed") return <i><X size={10} weight="bold" aria-label="Stopped" /></i>;
  if (step.status === "skipped") return <i><Minus size={10} weight="bold" aria-label="Skipped" /></i>;
  return null;
}

// ── bugs ───────────────────────────────────────────────────────────

function Findings({ detail: { run, findings }, policy, onAnswered }: { detail: Detail; policy: "proven_only" | "proven_and_verified"; onAnswered: (finding: VerifyFinding) => void }) {
  const reported = reportedFindings(findings, policy);
  const hidden = findings.length - reported.length;
  const fixed = run.rechecks.filter((entry) => entry.status === "fixed").length;
  const live = isVerifyRunLive(run.status);
  const found = reported.filter((finding) => finding.feedback !== "intended_behavior").length;
  return (
    <>
      <h2 className="vf-h2">{found ? plural(found, "bug") : "Bugs"}</h2>
      {fixed ? <p className="vf-note" data-tone="ok"><CheckCircle size={14} weight="fill" aria-hidden />{plural(fixed, "earlier bug")} fixed</p> : null}
      {reported.length ? <dl className="vf-legend">{(Object.keys(TIER_WORDS) as VerifyTier[]).filter((tier) => reported.some((finding) => finding.tier === tier)).map((tier) => <div key={tier}><dt>{TIER_WORDS[tier].label}</dt><dd>{TIER_WORDS[tier].hint}</dd></div>)}</dl> : null}
      {reported.map((finding) => <VerifyFindingCard key={finding.id} finding={finding} run={run} onAnswered={onAnswered} />)}
      {reported.length ? null : live ? <Nothing icon={<MagnifyingGlass size={24} aria-hidden />} title="Still looking" text="Bugs show here when the judge has decided." />
        : run.status === "completed" && !verifyIsIncomplete(run, policy) ? <Nothing tone="ok" icon={<CheckCircle size={28} weight="fill" aria-hidden />} title="Clean" text="No bugs found in this change." />
          : run.status === "completed" ? <Nothing tone="warn" icon={<Warning size={26} weight="fill" aria-hidden />} title="Not everything was checked" text="No bugs found, but this is not a clean result." />
            : <Nothing icon={<FlagBanner size={24} aria-hidden />} title={run.status === "failed" ? "The review didn't finish" : run.status === "skipped" ? "Skipped" : "Stopped"} text={run.error ?? "Run it again to check this change."} />}
      {hidden ? <p className="vf-note">{plural(hidden, "bug")} not shown: this repository reports only what a test proves.</p> : null}
    </>
  );
}

function Nothing({ icon, title, text, tone }: { icon: React.ReactNode; title: string; text: string; tone?: "ok" | "warn" }) {
  return <div className="kit-card vf-nothing" data-tone={tone}>{icon}<b>{title}</b><span>{text}</span></div>;
}

// ── chats ──────────────────────────────────────────────────────────

const ROLE_ICONS: Record<VerifyRunChat["role"], typeof Check> = { detective: MagnifyingGlass, scientist: TestTube, judge: Gavel };

/** Every agent of the review, to read what it did. Also the list beside an open chat. */
export function ChatRows({ run, current }: { run: Pick<VerifyRun, "id" | "chats">; current?: string }) {
  return (
    <div role="list" aria-label="Agents">
      {run.chats.map((chat) => {
        const Glyph = ROLE_ICONS[chat.role];
        const { role, about } = chatName(chat);
        return (
          <Link key={chat.sessionId} role="listitem" className="kit-row vf-chat-row" aria-current={current === chat.sessionId ? "page" : undefined} replace={current !== undefined} to={verifyChatRoute({ runId: run.id, sessionId: chat.sessionId })}>
            <Glyph size={14} aria-hidden /><span className="vf-chat-name"><b>{role}</b>{about ? <span className="vf-cut">{about}</span> : null}</span>{current === undefined ? <CaretRight size={11} aria-hidden /> : null}
          </Link>
        );
      })}
    </div>
  );
}

function Chats({ run }: { run: VerifyRun }) {
  return (
    <section className="kit-card vf-chats" aria-label="Inspect chats">
      <h2>Inspect chats</h2>
      {run.chats.length ? <ChatRows run={run} /> : <p className="vf-none">{isVerifyRunLive(run.status) ? "They show here as they start." : "This review has none."}</p>}
    </section>
  );
}
