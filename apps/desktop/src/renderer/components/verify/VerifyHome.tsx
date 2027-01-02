import { useMemo, useRef, useState } from "react";
import { useNavigate } from "react-router-dom";
import { ArrowsClockwise, Bug, CheckCircle, CircleNotch, GearSix, GitPullRequest, Lightbulb, MagnifyingGlass, Plus, Pulse, Repeat } from "@phosphor-icons/react";
import { BRAND } from "../../../shared/brand";
import { verifyRepoRefOf, verifyRepoRoute } from "../../../shared/verify/verifyRoutes";
import { isVerifyRunLive, type VerifyHome as Home, type VerifyRepoSummary, type VerifyTriggerPreset } from "../../../shared/verify/verifyTypes";
import { formatAgo, ipcErrorMessage } from "../../lib/format";
import { readVerifyHome } from "../../state/verifyHomeStore";
import { showToast } from "../app/toast/toastStore";
import { WelcomeCardHead } from "../projects/ProjectWelcomeSidePanels";
import { SettingsToggle } from "../settings/primitives";
import { Dialog } from "../ui/dialog";
import { useVerifySettings } from "./verifyActions";
import { VerifyAddRepos } from "./VerifyAddRepos";
import { VerifyFirstVisit } from "./VerifyFirstVisit";
import { VerifyMark } from "./VerifyMark";
import { RunOnPrButton, VerifyCreditsPill, VerifyPill, VerifyRepoAvatar, VerifyRunRow, useNow } from "./verifyParts";
import type { VerifyPlaces } from "./verifyPlaces";
import { snapshotWords, verdictOf } from "./verifyWords";

const RUNS_SHOWN = 6;
type Show = "all" | "live" | "bugs";
const SHOW: Array<[Show, string]> = [["all", "All"], ["live", "Running"], ["bugs", "Found bugs"]];
const WHEN: Record<VerifyTriggerPreset, string> = { every_pr: "Every pull request", ready_for_review: "When ready for review", manual_only: "Only when you ask" };

export function VerifyHome({ home, places }: { home: Home; places: VerifyPlaces }) {
  const [adding, setAdding] = useState(false);
  const [filter, setFilter] = useState("");
  const running = home.recentRuns.some((run) => run.status === "running");
  const now = useNow(running);
  if (!home.repos.length) return <VerifyFirstVisit home={home} places={places} />;
  const wanted = filter.trim().toLowerCase();
  const matches = (...texts: string[]) => !wanted || texts.some((text) => text.toLowerCase().includes(wanted));
  const repos = home.repos.filter((entry) => matches(entry.repo));
  const runs = home.recentRuns.filter((run) => matches(run.repo, run.prTitle, `#${run.prNumber}`));
  return (
    <div className="vf-page vf-home">
      <header className="vf-top">
        <VerifyMark size={28} />
        <h1>{BRAND.VERIFY_TAB_LABEL}</h1>
        <div className="vf-top-end">
          <label className="vf-filter">
            <MagnifyingGlass size={13} aria-hidden />
            <input className="kit-input" type="search" value={filter} placeholder="Filter" aria-label="Filter reviews and repositories" onChange={(event) => setFilter(event.target.value)} />
          </label>
          <VerifyCreditsPill usedMilli={home.stats.creditsThisMonthMilli} />
          <button type="button" className="kit-btn kit-btn-primary" onClick={() => setAdding(true)}><Plus size={12} weight="bold" aria-hidden />Add repo</button>
        </div>
      </header>
      <div className="vf-home-grid">
        <Runs runs={runs} home={home} places={places} now={now} filtered={wanted !== ""} />
        <Stats home={home} />
      </div>
      <section aria-label="Your repositories">
        <h2 className="vf-h2">Your repositories</h2>
        {repos.length
          ? <div className="vf-repos">{repos.map((entry) => <RepoCard key={entry.repo} summary={entry} invite={home.recentRuns.length > 0} places={places} now={now} />)}</div>
          : <p className="vf-none">No repository matches “{filter.trim()}”.</p>}
      </section>
      <Dialog open={adding} onOpenChange={setAdding} title="Add a repository" width={560} maxHeight="76vh">
        <VerifyAddRepos home={home} places={places} onAdded={() => setAdding(false)} />
      </Dialog>
    </div>
  );
}

function Runs({ runs, home, places, now, filtered }: { runs: Home["recentRuns"]; home: Home; places: VerifyPlaces; now: number; filtered: boolean }) {
  const [show, setShow] = useState<Show>("all");
  const [all, setAll] = useState(false);
  const policies = useMemo(() => new Map(home.repos.map((entry) => [entry.repo.toLowerCase(), entry.config.proofPolicy])), [home.repos]);
  const policyOf = (repo: string) => policies.get(repo.toLowerCase()) ?? "proven_and_verified";
  const live = runs.filter((run) => isVerifyRunLive(run.status));
  const picked = show === "live" ? live : show === "bugs"
    ? runs.filter((run) => run.status === "completed" && (run.bugs?.proven || (policyOf(run.repo) !== "proven_only" && run.bugs?.read)))
    : [...live, ...runs.filter((run) => !isVerifyRunLive(run.status))];
  const rows = picked.map((run) => <VerifyRunRow key={run.id} run={run} proofPolicy={policyOf(run.repo)} places={places} now={now} />);
  return (
    <section className="kit-card ade-home-card vf-runs" aria-label="Reviews">
      <WelcomeCardHead icon={Pulse} title="Reviews" action={rows.length > RUNS_SHOWN ? { label: "See all", onClick: () => setAll(true) } : null}>
        {home.recentRuns.length ? <div className="kit-seg vf-runs-show" data-case="sentence" role="group" aria-label="Show">
          {SHOW.map(([id, label]) => <button key={id} type="button" aria-pressed={show === id} onClick={() => setShow(id)}>{label}{id === "live" && live.length ? <span className="kit-num" data-face="ui">{live.length}</span> : null}</button>)}
        </div> : null}
      </WelcomeCardHead>
      <div className="kit-card-body" data-flush="true">
        {rows.length ? <div role="list" aria-label="Reviews">{rows.slice(0, RUNS_SHOWN)}</div> : (
          !home.recentRuns.length ? <Ready home={home} places={places} /> : <div className="ade-home-empty vf-empty">
            <GitPullRequest size={20} aria-hidden />
            <span>{filtered ? "No review matches." : show === "live" ? "Nothing is running." : show === "bugs" ? "No bugs found lately." : "Your next pull request shows here."}</span>
          </div>
        )}
      </div>
      <Dialog open={all} onOpenChange={setAll} title="Reviews" width={760} maxHeight="78vh"><div className="ade-fit-dialog vf-runs-all" role="list" aria-label="Reviews">{rows}</div></Dialog>
    </section>
  );
}

/** Just turned on, and no review yet: the first one is a click away. */
function Ready({ home, places }: { home: Home; places: VerifyPlaces }) {
  const navigate = useNavigate();
  const summary = home.repos.find((entry) => entry.config.enabled) ?? home.repos[0]!;
  const ref = verifyRepoRefOf(summary.repo);
  return (
    <div className="ade-home-empty vf-empty vf-ready">
      <CheckCircle size={26} weight="fill" aria-hidden />
      <strong>{summary.config.enabled ? `${BRAND.VERIFY_TAB_LABEL} is on for ${summary.repo.split("/")[1]}` : "No reviews yet"}</strong>
      <span>{!summary.config.enabled ? "Turn it on below to check your pull requests." : summary.config.trigger === "manual_only" ? "It starts when you ask." : "It checks the next pull request by itself."}</span>
      <div>
        <RunOnPrButton summary={summary} places={places} primary />
        {ref && summary.config.environmentConfig.mode === "code_only" ? <button type="button" className="kit-btn" data-size="sm" onClick={() => navigate(`${verifyRepoRoute(ref)}?tab=app`)}>Set up app testing</button> : null}
      </div>
    </div>
  );
}

function Stats({ home }: { home: Home }) {
  const today = new Date();
  // The account's month, as it counts the other two.
  const month = Date.UTC(today.getUTCFullYear(), today.getUTCMonth());
  const rules = home.repos.reduce((sum, entry) => sum + entry.config.memoryRules.filter((rule) => rule.createdAt >= month).length, 0);
  const rows = [
    { icon: Bug, count: home.stats.bugsProven, label: "Bugs proven", tone: "proven" },
    { icon: CheckCircle, count: home.stats.runsThisMonth, label: "Reviews run", tone: "done" },
    { icon: Lightbulb, count: rules, label: "Repo rules learned", tone: "rules" },
  ] as const;
  return (
    <section className="kit-card ade-home-card vf-stats" aria-label="This month">
      <WelcomeCardHead icon={Repeat} title="This month" />
      <dl>
        {rows.map(({ icon: Glyph, count, label, tone }) => (
          <div key={label} data-tone={tone}>
            <Glyph size={18} weight="duotone" aria-hidden />
            <dt>{label}</dt>
            <dd className="kit-stat">{count.toLocaleString("en-US")}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

/** `invite`: offers to test the app too. The start card above offers it before the first review. */
function RepoCard({ summary, invite, places, now }: { summary: VerifyRepoSummary; invite: boolean; places: VerifyPlaces; now: number }) {
  const navigate = useNavigate();
  const { repo, snapshot, lastRun } = summary;
  const target = summary.config.computeConfig.target;
  const place = target.kind === "own_machine" ? places.of(repo).find((entry) => entry.machineKey === target.machineKey) ?? null : null;
  const pin = place?.pin ?? null;
  const { config, save, state } = useVerifySettings(summary, pin);
  const ref = verifyRepoRefOf(repo);
  const configure = (tab?: string) => { if (ref) navigate(`${verifyRepoRoute(ref)}${tab ? `?tab=${tab}` : ""}`); };
  const withApp = config.environmentConfig.mode === "code_and_ui";
  const health = snapshotWords(snapshot, now);
  const unwell = withApp && (snapshot.health === "boot_failed" || snapshot.health === "stale");
  const away = config.enabled && target.kind === "own_machine" && places.known && !place?.online;
  const verdict = lastRun ? verdictOf(lastRun, lastRun.bugs ?? null, config.proofPolicy) : null;
  return (
    <article className="kit-card vf-repo" aria-label={repo} data-off={!config.enabled || undefined}>
      <header>
        <VerifyRepoAvatar repo={repo} size={30} />
        <div className="vf-repo-name"><b title={repo}>{repo.split("/")[1]}</b><span>{repo.split("/")[0]}</span></div>
        {state.kind === "error" ? <span className="vf-crit vf-cut" role="alert" title={state.message}>{state.message}</span> : null}
        <SettingsToggle checked={config.enabled} onChange={(enabled) => void save({ enabled })} label={`${BRAND.VERIFY_TAB_LABEL} for ${repo}`} />
      </header>
      <div className="vf-repo-tags">
        <VerifyPill tone="muted">{withApp ? "Code + UI" : "Code"}</VerifyPill>
        {withApp ? <VerifyPill tone={health.tone} title={snapshot.detail ?? undefined}>{health.label}</VerifyPill> : invite ? (
          <button type="button" className="vf-link" onClick={() => configure("app")}>Test the app too</button>
        ) : null}
        {unwell ? <RebuildButton summary={summary} places={places} /> : null}
      </div>
      <dl className="vf-facts">
        <div><dt>Runs</dt><dd>{WHEN[config.trigger]}</dd></div>
        <div><dt>On</dt><dd data-warn={away || undefined}>{target.kind === "cloud" ? BRAND.CLOUD_NAME : places.nameOf(target.machineKey)}{away ? (place ? " · offline" : " · project not there") : ""}</dd></div>
        <div><dt>Last</dt><dd>{lastRun && verdict ? <>#{lastRun.prNumber} · {verdict.label} · {formatAgo(lastRun.endedAt ?? lastRun.createdAt, now)}</> : "No reviews yet"}</dd></div>
      </dl>
      <footer>
        <RunOnPrButton summary={summary} places={places} />
        <button type="button" className="kit-btn" data-size="sm" onClick={() => configure()}><GearSix size={12} aria-hidden />Configure</button>
      </footer>
    </article>
  );
}

/** Starts the app again on the repository's computer, and shows what it said. */
export function RebuildButton({ summary, places }: { summary: VerifyRepoSummary; places: VerifyPlaces }) {
  const [busy, setBusy] = useState(false);
  const running = useRef(false);
  const target = summary.config.computeConfig.target;
  const pin = target.kind === "own_machine" ? places.of(summary.repo).find((entry) => entry.machineKey === target.machineKey)?.pin ?? null : null;
  const rebuild = async () => {
    if (!pin || running.current) return;
    running.current = true;
    setBusy(true);
    try {
      const test = await window.ade.verify.testBoot({}, pin);
      const failed = test.tiers.find((tier) => tier.status === "failed");
      showToast(test.ok
        ? { tone: "success", title: "The app starts" }
        : { tone: "error", report: false, title: "The app didn't start", message: test.detail ?? failed?.detail ?? undefined });
      await readVerifyHome({ available: false });
    } catch (error) {
      showToast({ tone: "error", title: "Couldn't test the app", message: ipcErrorMessage(error) });
    } finally {
      running.current = false;
      setBusy(false);
    }
  };
  return (
    <button type="button" className="kit-btn" data-size="sm" disabled={busy || !pin} title={pin ? undefined : "Its computer is offline"} onClick={() => void rebuild()}>
      {busy ? <CircleNotch size={12} className="animate-spin" aria-hidden /> : <ArrowsClockwise size={12} aria-hidden />}{busy ? "Testing…" : "Rebuild & test"}
    </button>
  );
}
