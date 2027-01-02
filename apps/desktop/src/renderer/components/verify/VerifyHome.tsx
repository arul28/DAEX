import { useMemo, useState, useSyncExternalStore } from "react";
import { useNavigate } from "react-router-dom";
import {
  ArrowsClockwise, Bug, Camera, CheckCircle, CircleNotch, Cube, GearSix, GitPullRequest, Key, Lightbulb, MagnifyingGlass, Plus, Pulse, Repeat,
} from "@phosphor-icons/react";
import { BRAND } from "../../../shared/brand";
import { verifyRepoRefOf, verifyRepoRoute } from "../../../shared/verify/verifyRoutes";
import { isVerifyRunLive, type VerifyHome as Home, type VerifyRepoSummary, type VerifyTriggerPreset } from "../../../shared/verify/verifyTypes";
import { formatAgo, ipcErrorMessage } from "../../lib/format";
import { registerAccountOwnedCache } from "../../state/accountOwnedCaches";
import { accountReadStamp, isAccountReadCurrent } from "../../state/accountScopedStorage";
import { readVerifyHome } from "../../state/verifyHomeStore";
import { showToast } from "../app/toast/toastStore";
import { WelcomeCardHead } from "../projects/ProjectWelcomeSidePanels";
import { SettingsToggle } from "../settings/primitives";
import { Dialog } from "../ui/dialog";
import { useVerifySettings } from "./verifyActions";
import { VerifyAddRepos } from "./VerifyAddRepos";
import { VerifyFirstVisit } from "./VerifyFirstVisit";
import { VerifyMark } from "./VerifyMark";
import { CheckPrButton } from "./VerifyPrPicker";
import { VerifyCreditsPill, VerifyPill, VerifyRepoAvatar, VerifyRunRow, useNow } from "./verifyParts";
import type { VerifyPlaces } from "./verifyPlaces";
import { proofModeShortLabel, readVerifyProofMode } from "./verifyProofMode";
import { NOT_REACHED, configuredModelLabel, modelName, plural, snapshotWords, verdictOf } from "./verifyWords";

const RUNS_SHOWN = 6;
type Show = "all" | "live" | "bugs";
const SHOW: Array<[Show, string]> = [["all", "All"], ["live", "In review"], ["bugs", "Found bugs"]];
const WHEN: Record<VerifyTriggerPreset, string> = { every_pr: "Every PR", ready_for_review: "Ready for review", manual_only: "Manual only" };

/** Shared per-repo rebuild state so duplicate Rebuild buttons on Verify Home stay synchronized and cannot race. */
const rebuildingRepos = new Set<string>();
const rebuildListeners = new Set<() => void>();
const subscribeRebuilds = (listener: () => void) => {
  rebuildListeners.add(listener);
  return () => { rebuildListeners.delete(listener); };
};
const notifyRebuilds = () => { for (const listener of rebuildListeners) listener(); };
registerAccountOwnedCache("verify: rebuilds", () => {
  rebuildingRepos.clear();
  notifyRebuilds();
});

export function VerifyHome({ home, places }: { home: Home; places: VerifyPlaces }) {
  const [adding, setAdding] = useState(false);
  const [addSetupRepo, setAddSetupRepo] = useState<string | null>(null);
  const [addSetupBusy, setAddSetupBusy] = useState(false);
  const [filter, setFilter] = useState("");
  // Minute-level clock for snapshot ages and repo cards; live 1s ticking stays scoped inside <Runs>.
  const minuteNow = useNow(false);

  if (!home.repos.length) return <VerifyFirstVisit home={home} places={places} />;

  const wanted = filter.trim().toLowerCase();
  const matches = (...texts: string[]) => !wanted || texts.some((text) => text.toLowerCase().includes(wanted));
  const repos = home.repos.filter((entry) => matches(entry.repo));
  const runs = home.recentRuns.filter((run) => matches(run.repo, run.prTitle, `#${run.prNumber}`));

  const finishAddDialog = () => {
    setAdding(false);
    setAddSetupRepo(null);
    setAddSetupBusy(false);
  };
  const closeAddDialog = () => {
    if (!addSetupBusy) finishAddDialog();
  };

  return (
    <div className="vf-page vf-home">
      <header className="vf-top">
        <span className="vf-top-mark"><VerifyMark size={22} /></span>
        <h1>{BRAND.VERIFY_TAB_LABEL}</h1>
        <div className="vf-top-end">
          <label className="vf-filter">
            <MagnifyingGlass size={13} aria-hidden />
            <input className="kit-input" type="search" value={filter} placeholder="Filter" aria-label="Filter reviews and repositories" onChange={(event) => setFilter(event.target.value)} />
          </label>
          <VerifyCreditsPill usedMilli={home.stats.creditsThisMonthMilli} />
          <button type="button" className="kit-btn kit-btn-primary" onClick={() => { setAddSetupRepo(null); setAdding(true); }}>
            <Plus size={12} weight="bold" aria-hidden />Add repo
          </button>
        </div>
      </header>

      <div className="vf-home-grid">
        <Runs runs={runs} home={home} places={places} filtered={wanted !== ""} />
        <Stats home={home} />
      </div>

      <SnapshotsSection repos={repos} places={places} now={minuteNow} filtered={wanted !== ""} />

      <section aria-label="Your repositories">
        <h2 className="vf-h2">Repositories</h2>
        {repos.length
          ? <div className="vf-repos">{repos.map((entry) => <RepoCard key={entry.repo} summary={entry} recentRuns={home.recentRuns} places={places} now={minuteNow} />)}</div>
          : <p className="vf-none">No repository matches “{filter.trim()}”.</p>}
      </section>

      <Dialog
        open={adding}
        onOpenChange={(open) => { if (!open) closeAddDialog(); }}
        dismissible={!addSetupBusy}
        title={addSetupRepo ? `Set up ${BRAND.VERIFY_TAB_LABEL}` : "Add a repository"}
        focusKey={addSetupRepo ?? "list"}
        panelClassName="vf-portal"
        width={600}
        maxHeight="88vh"
        bodyPadding={!addSetupRepo}
      >
        <VerifyAddRepos
          home={home}
          places={places}
          setupPresentation="inline"
          onStepChange={setAddSetupRepo}
          onBusyChange={setAddSetupBusy}
          onAdded={finishAddDialog}
        />
      </Dialog>
    </div>
  );
}

function Runs({ runs, home, places, filtered }: { runs: Home["recentRuns"]; home: Home; places: VerifyPlaces; filtered: boolean }) {
  const [show, setShow] = useState<Show>("all");
  const [all, setAll] = useState(false);
  const running = runs.some((run) => run.status === "running");
  const now = useNow(running);
  const repoByKey = useMemo(() => new Map(home.repos.map((entry) => [entry.repo.toLowerCase(), entry])), [home.repos]);
  const policyOf = (repo: string) => repoByKey.get(repo.toLowerCase())?.config.proofPolicy ?? "proven_and_verified";
  const modelOf = (repo: string) => {
    const entry = repoByKey.get(repo.toLowerCase());
    return entry ? modelName(entry.config.modelConfig?.modelId) : null;
  };
  const live = runs.filter((run) => isVerifyRunLive(run.status));
  const picked = show === "live" ? live : show === "bugs"
    ? runs.filter((run) => run.status === "completed" && (run.bugs?.proven || (policyOf(run.repo) !== "proven_only" && run.bugs?.read)))
    : [...live, ...runs.filter((run) => !isVerifyRunLive(run.status))];
  const rows = picked.map((run) => (
    <VerifyRunRow key={run.id} run={run} proofPolicy={policyOf(run.repo)} fallbackModel={modelOf(run.repo)} places={places} now={now} />
  ));
  return (
    <section className="kit-card ade-home-card vf-runs" aria-label="Recent reviews">
      <WelcomeCardHead icon={Pulse} title="Reviews" action={rows.length > RUNS_SHOWN ? { label: "See all", onClick: () => setAll(true) } : null}>
        {home.recentRuns.length ? (
          <div className="kit-seg vf-runs-show" data-case="sentence" role="group" aria-label="Filter reviews">
            {SHOW.map(([id, label]) => (
              <button key={id} type="button" aria-pressed={show === id} onClick={() => setShow(id)}>
                {label}{id === "live" && live.length ? <span className="kit-num" data-face="ui">{live.length}</span> : null}
              </button>
            ))}
          </div>
        ) : null}
      </WelcomeCardHead>
      <div className="kit-card-body" data-flush="true">
        {rows.length ? <ul className="vf-list-reset" aria-label="Reviews">{rows.slice(0, RUNS_SHOWN)}</ul> : (
          !home.recentRuns.length ? <Ready home={home} places={places} /> : (
            <div className="ade-home-empty vf-empty">
              <GitPullRequest size={20} aria-hidden />
              <span>{filtered ? "No review matches." : show === "live" ? "Nothing is in review right now." : show === "bugs" ? "No bugs found lately." : "Your next pull request will appear here."}</span>
            </div>
          )
        )}
      </div>
      <Dialog open={all} onOpenChange={setAll} title="Reviews" panelClassName="vf-portal" width={760} maxHeight="78vh">
        <ul className="ade-fit-dialog vf-list-reset vf-runs-all" aria-label="Reviews">{rows}</ul>
      </Dialog>
    </section>
  );
}

/** Just turned on, and no review yet: checking a PR or setting up a snapshot is one click away. */
function Ready({ home, places }: { home: Home; places: VerifyPlaces }) {
  const navigate = useNavigate();
  const summary = home.repos.find((entry) => entry.config.enabled) ?? home.repos[0]!;
  const ref = verifyRepoRefOf(summary.repo);
  const proofMode = readVerifyProofMode(summary.config, summary.repo);
  const hasSnapshot = summary.snapshot.health !== "none" || Boolean(summary.config.environmentConfig.bootRecipe?.start);
  return (
    <div className="ade-home-empty vf-empty vf-ready">
      <CheckCircle size={26} weight="fill" aria-hidden />
      <strong>{summary.config.enabled ? `${BRAND.VERIFY_TAB_LABEL} is ready for ${summary.repo.split("/")[1]}` : "No reviews yet"}</strong>
      <span>{!summary.config.enabled ? "Turn on a repository below to start checking pull requests." : summary.config.trigger === "manual_only" ? "Pick any open pull request to run your first check." : "It checks new pull requests automatically, or you can check an open PR now."}</span>
      <div>
        <CheckPrButton summary={summary} recentRuns={home.recentRuns} places={places} primary />
        {ref && !hasSnapshot && proofMode !== "code_only" ? (
          <button type="button" className="kit-btn" data-size="sm" onClick={() => navigate(`${verifyRepoRoute(ref)}?tab=app`)}>
            <Cube size={12} aria-hidden />Set up snapshot
          </button>
        ) : null}
      </div>
    </div>
  );
}

function Stats({ home }: { home: Home }) {
  const rules = useMemo(() => {
    const today = new Date();
    const month = Date.UTC(today.getUTCFullYear(), today.getUTCMonth());
    return home.repos.reduce((sum, entry) => sum + entry.config.memoryRules.filter((rule) => rule.createdAt >= month).length, 0);
  }, [home.repos]);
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

/** Dedicated Environments & Snapshots overview right on Verify Home. */
function SnapshotsSection({ repos, places, now, filtered }: { repos: readonly VerifyRepoSummary[]; places: VerifyPlaces; now: number; filtered: boolean }) {
  const navigate = useNavigate();
  if (!repos.length && filtered) return null;
  const readyCount = repos.filter((entry) => entry.snapshot.health === "fresh").length;
  return (
    <section className="kit-card ade-home-card vf-snapshots" aria-label="Environments and snapshots">
      <WelcomeCardHead icon={Cube} title="Environments & Snapshots">
        <span className="vf-snap-summary kit-num" data-face="ui">{readyCount} of {repos.length} ready</span>
      </WelcomeCardHead>
      <div className="kit-card-body" data-flush="true">
        <ul className="vf-list-reset" aria-label="Repository snapshots">
          {repos.map((summary) => {
            const { repo, snapshot, config } = summary;
            const ref = verifyRepoRefOf(repo);
            const openSnapshot = () => { if (ref) navigate(`${verifyRepoRoute(ref)}?tab=app`); };
            const proofMode = readVerifyProofMode(config, repo);
            const health = snapshotWords(snapshot, now);
            const recipe = config.environmentConfig.bootRecipe;
            const configured = snapshot.health !== "none" || Boolean(recipe?.start);
            const codeOnly = proofMode === "code_only" && !configured;
            const secretCount = config.environmentConfig.verifySecretNames.length;
            const detailLine = recipe?.start
              ? `${recipe.start}${recipe.port ? ` · :${recipe.port}` : ""}`
              : codeOnly
                ? "Code only mode — app boot skipped for fastest runs"
                : "Add a snapshot for faster runs & live UI screenshots";
            return (
              <li key={repo} className="vf-snap-row" data-off={!config.enabled || undefined}>
                <VerifyRepoAvatar repo={repo} size={26} />
                <div className="vf-snap-main">
                  <span className="vf-snap-title vf-cut" title={repo}>{repo}</span>
                  <span className="vf-snap-sub vf-cut" title={snapshot.detail ?? detailLine}>
                    {snapshot.health === "boot_failed" && snapshot.detail ? snapshot.detail.split("\n")[0] : detailLine}
                  </span>
                </div>
                {configured || secretCount > 0 ? (
                  <span className="vf-snap-secrets" title={`${plural(secretCount, "secret")} attached`}>
                    <Key size={12} aria-hidden />
                    <span>{plural(secretCount, "secret")}</span>
                  </span>
                ) : null}
                <VerifyPill tone={codeOnly ? "muted" : health.tone} title={snapshot.detail ?? undefined}>
                  {codeOnly ? "Code only" : health.label}
                </VerifyPill>
                <div className="vf-snap-actions">
                  {configured ? (
                    <>
                      <RebuildButton summary={summary} places={places} label="Rebuild" />
                      <button type="button" className="kit-btn" data-size="sm" onClick={openSnapshot}>Manage</button>
                    </>
                  ) : codeOnly ? (
                    <button type="button" className="kit-btn" data-size="sm" onClick={openSnapshot}>Manage</button>
                  ) : (
                    <button type="button" className="kit-btn" data-size="sm" onClick={openSnapshot}>Set up snapshot</button>
                  )}
                </div>
              </li>
            );
          })}
        </ul>
      </div>
    </section>
  );
}

function RepoCard({ summary, recentRuns, places, now }: { summary: VerifyRepoSummary; recentRuns: Home["recentRuns"]; places: VerifyPlaces; now: number }) {
  const navigate = useNavigate();
  const { repo, snapshot, lastRun } = summary;
  const target = summary.config.computeConfig.target;
  const place = target.kind === "own_machine" ? places.of(repo).find((entry) => entry.machineKey === target.machineKey) ?? null : null;
  const pin = place?.pin ?? null;
  const { config, save, state } = useVerifySettings(summary, pin);
  const ref = verifyRepoRefOf(repo);
  const configure = (tab?: string) => { if (ref) navigate(`${verifyRepoRoute(ref)}${tab ? `?tab=${tab}` : ""}`); };
  const proofMode = readVerifyProofMode(config, repo);
  const health = snapshotWords(snapshot, now);
  const hasSnapshot = snapshot.health !== "none" || Boolean(config.environmentConfig.bootRecipe?.start);
  const unwell = snapshot.health === "boot_failed" || snapshot.health === "stale";
  const away = config.enabled && target.kind === "own_machine" && places.known && !place?.online;
  const verdict = lastRun ? verdictOf(lastRun, lastRun.bugs ?? null, config.proofPolicy) : null;
  const machineLabel = target.kind === "cloud" ? BRAND.CLOUD_NAME : places.nameOf(target.machineKey);
  const modelLabel = configuredModelLabel(config.modelConfig);

  return (
    <article className="kit-card vf-repo" aria-label={repo} data-off={!config.enabled || undefined}>
      <header>
        <VerifyRepoAvatar repo={repo} size={30} />
        <div className="vf-repo-name"><b title={repo}>{repo.split("/")[1]}</b><span>{repo.split("/")[0]}</span></div>
        {state.kind === "error" ? <span className="vf-crit vf-cut" role="alert" title={state.message}>{state.message}</span> : null}
        <span className="vf-toggle">
          <SettingsToggle checked={config.enabled} onChange={(enabled) => void save({ enabled })} label={`${BRAND.VERIFY_TAB_LABEL} for ${repo}`} />
        </span>
      </header>

      {hasSnapshot ? (
        <div className="vf-repo-tags">
          <VerifyPill tone={health.tone} title={snapshot.detail ?? undefined}>Snapshot: {health.label}</VerifyPill>
          {unwell ? <RebuildButton summary={summary} places={places} label="Rebuild" /> : null}
        </div>
      ) : proofMode === "code_only" ? (
        <div className="vf-repo-tags">
          <VerifyPill tone="muted">Code only · no snapshot</VerifyPill>
        </div>
      ) : (
        <button type="button" className="vf-snap-nudge" onClick={() => configure("app")}>
          <Camera size={13} weight="duotone" aria-hidden />
          <span className="vf-cut">No snapshot yet — <b>Set up</b> for faster runs &amp; UI proof</span>
        </button>
      )}

      <dl className="vf-facts">
        <div><dt>Model</dt><dd title={modelLabel}>{modelLabel}</dd></div>
        <div><dt>Runs on</dt><dd data-warn={away || undefined}>{machineLabel}{away ? (place ? " · offline" : " · project not found") : ""}</dd></div>
        <div><dt>Proof</dt><dd>{proofModeShortLabel(proofMode)} · {WHEN[config.trigger]}</dd></div>
        <div><dt>Last</dt><dd>{lastRun && verdict ? <>#{lastRun.prNumber} · {verdict.label} · {formatAgo(lastRun.endedAt ?? lastRun.createdAt, now)}</> : "No reviews yet"}</dd></div>
      </dl>

      <footer>
        <CheckPrButton summary={summary} recentRuns={recentRuns} places={places} />
        <button type="button" className="kit-btn" data-size="sm" onClick={() => configure("app")}><Cube size={12} aria-hidden />Snapshot</button>
        <button type="button" className="kit-btn" data-size="sm" onClick={() => configure()}><GearSix size={12} aria-hidden />Settings</button>
      </footer>
    </article>
  );
}

/** Starts the app again on the repository's computer, synchronized across all buttons for the same repo. */
function RebuildButton({ summary, places, label = "Rebuild" }: { summary: VerifyRepoSummary; places: VerifyPlaces; label?: string }) {
  const key = summary.repo.toLowerCase();
  const busy = useSyncExternalStore(subscribeRebuilds, () => rebuildingRepos.has(key), () => false);
  const target = summary.config.computeConfig.target;
  const pin = target.kind === "own_machine" ? places.of(summary.repo).find((entry) => entry.machineKey === target.machineKey)?.pin ?? null : null;
  const rebuild = async () => {
    if (!pin || rebuildingRepos.has(key)) return;
    const stamp = accountReadStamp();
    rebuildingRepos.add(key);
    notifyRebuilds();
    try {
      const test = await window.ade.verify.testBoot({}, pin);
      if (!isAccountReadCurrent(stamp)) return;
      const failed = test.tiers.find((tier) => tier.status === "failed");
      const cloud = target.kind === "cloud";
      showToast(test.ok
        ? { tone: "success", title: cloud ? "Snapshot rebuilt & verified" : "Environment verified" }
        : { tone: "error", report: false, title: cloud ? "Snapshot rebuild failed" : "Environment check failed", message: test.detail ?? failed?.detail ?? undefined });
      await readVerifyHome({ available: false });
    } catch (error) {
      if (!isAccountReadCurrent(stamp)) return;
      showToast({ tone: "error", title: target.kind === "cloud" ? "Couldn't rebuild snapshot" : "Couldn't verify environment", message: ipcErrorMessage(error) });
    } finally {
      if (isAccountReadCurrent(stamp)) {
        rebuildingRepos.delete(key);
        notifyRebuilds();
      }
    }
  };
  return (
    <button type="button" className="kit-btn" data-size="sm" disabled={busy || !pin} title={pin ? undefined : NOT_REACHED} onClick={() => void rebuild()}>
      {busy ? <CircleNotch size={12} className="animate-spin" aria-hidden /> : <ArrowsClockwise size={12} aria-hidden />}
      {busy ? "Rebuilding…" : label}
    </button>
  );
}
