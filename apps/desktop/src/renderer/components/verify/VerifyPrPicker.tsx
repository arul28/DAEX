import { useEffect, useMemo, useRef, useState, type FormEvent } from "react";
import { useNavigate } from "react-router-dom";
import { ArrowClockwise, CircleNotch, GitBranch, GitPullRequest, MagnifyingGlass, Play, User } from "@phosphor-icons/react";
import { BRAND } from "../../../shared/brand";
import { captureError } from "../../../shared/sentry/capture";
import type { OpenProjectBinding } from "../../../shared/types";
import { verifyRepoRefOf, verifyRunRoute } from "../../../shared/verify/verifyRoutes";
import { isVerifyRunLive, type VerifyRepoSummary, type VerifyRun } from "../../../shared/verify/verifyTypes";
import { formatAgo } from "../../lib/format";
import { isWebClientMode } from "../../lib/webClientMode";
import { Dialog } from "../ui/dialog";
import { cn } from "../ui/cn";
import { startVerify } from "./verifyActions";
import type { VerifyPlaces } from "./verifyPlaces";
import { pullNumberOf, useMounted, VerifyPill } from "./verifyParts";
import { verdictOf } from "./verifyWords";

type OpenPrOption = {
  number: number;
  title: string;
  author: string | null;
  branch: string;
  draft: boolean;
  updatedAt: number | null;
};

type FetchState =
  | { kind: "idle" }
  | { kind: "loading" }
  | { kind: "ready"; pulls: OpenPrOption[]; error: string | null; truncated: boolean };

async function fetchOpenPrs(repo: string, pin: OpenProjectBinding | null): Promise<{ pulls: OpenPrOption[]; error: string | null; truncated: boolean }> {
  const ref = verifyRepoRefOf(repo);
  let directError: string | null = null;
  if (ref && window.ade?.githubDirect) {
    try {
      const answer = await window.ade.githubDirect.request({
        op: "listPulls",
        params: { owner: ref.owner, name: ref.repo, state: "open", maxPages: 2 },
      });
      if (answer.ok) {
        return {
          pulls: answer.data.map((pull) => ({
            number: pull.number,
            title: pull.title,
            author: pull.user?.login ?? null,
            branch: pull.headRef,
            draft: pull.draft,
            updatedAt: pull.updatedAt ? Date.parse(pull.updatedAt) || null : null,
          })),
          error: null,
          truncated: Boolean(answer.meta.truncated),
        };
      }
      directError = answer.error.message || "Couldn't load open pull requests from GitHub.";
    } catch (error) {
      captureError(error, {
        level: "warning",
        tags: { area: "verify", surface: "pr_picker", source: "github_direct" },
        fingerprint: ["verify", "pr_picker", "github_direct_threw"],
      });
      directError = "Couldn't load open pull requests from GitHub.";
    }
  }

  // Fallback to the local/remote machine's existing GitHub PR list IPC if online.
  if (pin && window.ade?.prs?.listOpenForRepo) {
    try {
      const rows = await window.ade.prs.listOpenForRepo(pin);
      // On Hosted Web, prs.listOpenForRepo swallows transport errors into []; preserve directError instead of showing a false empty state.
      if (rows.length > 0 || !directError || !isWebClientMode()) {
        return {
          pulls: rows.map((row) => ({
            number: row.prNumber,
            title: row.title,
            author: row.author ?? null,
            branch: row.branch,
            draft: row.state === "draft",
            updatedAt: row.updatedAt ? Date.parse(row.updatedAt) || null : null,
          })),
          error: null,
          truncated: false,
        };
      }
    } catch (error) {
      captureError(error, {
        level: "warning",
        tags: { area: "verify", surface: "pr_picker", source: "prs_fallback" },
        fingerprint: ["verify", "pr_picker", "prs_fallback_threw"],
      });
      // Keep direct error if both failed.
    }
  }

  return { pulls: [], error: directError ?? "Couldn't load open pull requests.", truncated: false };
}

/**
 * "Check a PR" trigger + searchable Open PR Picker modal.
 * Fetches open PRs strictly on demand when opened — zero polling on page load.
 */
export function CheckPrButton({
  summary,
  recentRuns,
  places,
  primary = false,
  label = "Check a PR",
}: {
  summary: VerifyRepoSummary;
  recentRuns?: readonly VerifyRun[];
  places: VerifyPlaces;
  primary?: boolean;
  label?: string;
}) {
  const [open, setOpen] = useState(false);
  const { config } = summary;
  return (
    <>
      <button
        type="button"
        className={cn("kit-btn", primary && "kit-btn-primary")}
        data-size="sm"
        disabled={!config.enabled}
        title={config.enabled ? undefined : `Turn on ${BRAND.VERIFY_TAB_LABEL} first`}
        onClick={() => setOpen(true)}
      >
        <Play size={11} weight="fill" aria-hidden />
        {label}
      </button>
      {open ? (
        <VerifyPrPickerDialog
          open={open}
          onOpenChange={setOpen}
          summary={summary}
          recentRuns={recentRuns}
          places={places}
        />
      ) : null}
    </>
  );
}

function VerifyPrPickerDialog({
  open,
  onOpenChange,
  summary,
  recentRuns,
  places,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  summary: VerifyRepoSummary;
  recentRuns?: readonly VerifyRun[];
  places: VerifyPlaces;
}) {
  const navigate = useNavigate();
  const searchRef = useRef<HTMLInputElement>(null);
  const mounted = useMounted();
  const loadedOkKeyRef = useRef<string | null>(null);
  const [query, setQuery] = useState("");
  const [manualText, setManualText] = useState("");
  const [startingPr, setStartingPr] = useState<number | null>(null);
  const [fetchState, setFetchState] = useState<FetchState>({ kind: "loading" });
  const [attempt, setAttempt] = useState(0);

  const { repo, config } = summary;
  const target = config.computeConfig.target;
  const pin = target.kind === "own_machine"
    ? places.of(repo).find((place) => place.machineKey === target.machineKey)?.pin ?? null
    : null;
  const pinKey = pin?.key ?? null;

  useEffect(() => {
    if (!open) {
      loadedOkKeyRef.current = null;
      return undefined;
    }
    const fetchKey = `${repo}:${attempt}`;
    // Skip re-fetching when late `pinKey` resolution arrives after githubDirect already loaded cleanly.
    if (loadedOkKeyRef.current === fetchKey) return undefined;
    let active = true;
    setFetchState({ kind: "loading" });
    void fetchOpenPrs(repo, pin).then((result) => {
      if (!active) return;
      if (!result.error) loadedOkKeyRef.current = fetchKey;
      setFetchState({ kind: "ready", pulls: result.pulls, error: result.error, truncated: result.truncated });
    });
    return () => { active = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- keyed by pin identity.
  }, [attempt, open, pinKey, repo]);

  const latestRunByPr = useMemo(() => {
    const map = new Map<number, VerifyRun>();
    for (const run of recentRuns ?? []) {
      if (run.repo.toLowerCase() !== repo.toLowerCase()) continue;
      if (!map.has(run.prNumber)) map.set(run.prNumber, run);
    }
    return map;
  }, [recentRuns, repo]);

  const filtered = useMemo(() => {
    if (fetchState.kind !== "ready") return [];
    const needle = query.trim().toLowerCase();
    if (!needle) return fetchState.pulls;
    return fetchState.pulls.filter((pull) =>
      `#${pull.number}`.includes(needle)
      || String(pull.number).includes(needle)
      || pull.title.toLowerCase().includes(needle)
      || (pull.author?.toLowerCase().includes(needle) ?? false)
      || pull.branch.toLowerCase().includes(needle),
    );
  }, [fetchState, query]);

  const manualTrimmed = manualText.trim();
  const manualNumber = pullNumberOf(manualText, repo);
  const manualInvalid = manualTrimmed !== "" && !manualNumber;
  const searchedNumber = pullNumberOf(query, repo);

  const start = async (prNumber: number) => {
    if (startingPr !== null) return;
    setStartingPr(prNumber);
    const run = await startVerify(repo, prNumber, pin);
    if (!mounted.current) return;
    setStartingPr(null);
    if (!run) return;
    onOpenChange(false);
    navigate(verifyRunRoute(run.id));
  };

  const submitManual = (event: FormEvent) => {
    event.preventDefault();
    if (manualNumber) void start(manualNumber);
  };

  const now = Date.now();

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => { if (startingPr === null) onOpenChange(next); }}
      dismissible={startingPr === null}
      title="Check a pull request"
      description={repo}
      panelClassName="vf-portal"
      width={560}
      maxHeight="78vh"
      initialFocusRef={searchRef}
      footerTop={(
        <form className="vf-pr-fallback" onSubmit={submitManual}>
          <label htmlFor="vf-pr-manual">Or paste a PR number or GitHub URL</label>
          <div className="vf-pr-line">
            <input
              id="vf-pr-manual"
              className="kit-input"
              data-size="sm"
              value={manualText}
              placeholder={`#123 or https://github.com/${repo}/pull/123`}
              autoComplete="off"
              aria-invalid={manualInvalid ? "true" : undefined}
              aria-describedby={manualInvalid ? "vf-pr-manual-err" : undefined}
              onChange={(event) => setManualText(event.target.value)}
            />
            <button type="submit" className="kit-btn" data-size="sm" disabled={!manualNumber || startingPr !== null}>
              {startingPr !== null && startingPr === manualNumber ? <CircleNotch size={12} className="animate-spin" aria-hidden /> : "Check"}
            </button>
          </div>
          {manualInvalid ? (
            <small id="vf-pr-manual-err" className="vf-crit" role="alert">
              Enter a PR number or a pull request URL from {repo}.
            </small>
          ) : null}
        </form>
      )}
    >
      <div className="vf-pr-picker">
        <div className="vf-pr-search-bar">
          <label className="vf-filter">
            <MagnifyingGlass size={13} aria-hidden />
            <input
              ref={searchRef}
              className="kit-input"
              type="search"
              value={query}
              placeholder="Search open PRs by #number, title, author, or branch…"
              aria-label="Search open pull requests"
              onChange={(event) => setQuery(event.target.value)}
            />
          </label>
          <button
            type="button"
            className="kit-icon-btn"
            title="Refresh open pull requests"
            aria-label="Refresh open pull requests"
            disabled={fetchState.kind === "loading"}
            onClick={() => setAttempt((count) => count + 1)}
          >
            <ArrowClockwise size={13} className={fetchState.kind === "loading" ? "animate-spin" : undefined} aria-hidden />
          </button>
        </div>

        {fetchState.kind === "loading" ? (
          <div className="vf-pr-empty" role="status">
            <CircleNotch size={15} className="animate-spin" aria-hidden />
            <span>Loading open pull requests…</span>
          </div>
        ) : fetchState.kind === "ready" && fetchState.error && !fetchState.pulls.length ? (
          <div className="vf-pr-empty" role="alert">
            <GitPullRequest size={18} aria-hidden />
            <span>{fetchState.error}</span>
            <button type="button" className="kit-btn" data-size="sm" onClick={() => setAttempt((count) => count + 1)}>Try again</button>
          </div>
        ) : filtered.length ? (
          <>
            <ul className="vf-pr-list" aria-label={`Open pull requests in ${repo}`}>
              {filtered.map((pull) => {
                const previous = latestRunByPr.get(pull.number);
                const previousVerdict = previous ? verdictOf(previous, previous.bugs ?? null, config.proofPolicy) : null;
                const busy = startingPr === pull.number;
                const live = previous ? isVerifyRunLive(previous.status) : false;
                const actionLabel = live ? "Check" : previous ? "Re-run" : "Check";
                return (
                  <li key={pull.number}>
                    <button
                      type="button"
                      className="kit-row vf-pr-item"
                      disabled={startingPr !== null}
                      title={live ? "Opens the active review, or starts a fresh one if new commits were pushed" : undefined}
                      onClick={() => void start(pull.number)}
                    >
                      <GitPullRequest size={15} className="vf-pr-icon" data-draft={pull.draft || undefined} aria-hidden />
                      <span className="vf-pr-item-main">
                        <span className="vf-pr-item-title">
                          <span className="kit-num vf-dim">#{pull.number}</span>
                          <span className="vf-cut">{pull.title}</span>
                          {pull.draft ? <span className="kit-tag">Draft</span> : null}
                        </span>
                        <span className="vf-pr-item-meta">
                          {pull.author ? <span className="vf-pr-meta-part"><User size={11} aria-hidden />{pull.author}</span> : null}
                          <span className="vf-pr-meta-part vf-cut"><GitBranch size={11} aria-hidden /><span className="vf-cut">{pull.branch}</span></span>
                          {pull.updatedAt ? <span>{formatAgo(pull.updatedAt, now)}</span> : null}
                        </span>
                      </span>
                      <span className="vf-pr-item-end">
                        {previousVerdict ? <VerifyPill tone={previousVerdict.tone}>{previousVerdict.label}</VerifyPill> : null}
                        <span className="vf-pr-go">
                          {busy ? <CircleNotch size={12} className="animate-spin" aria-hidden /> : actionLabel}
                        </span>
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
            {fetchState.kind === "ready" && fetchState.truncated ? (
              <p className="vf-pr-truncated" role="status">
                Showing the {fetchState.pulls.length} newest open PRs. Enter a PR number or GitHub URL below to check an older one.
              </p>
            ) : null}
          </>
        ) : (
          <div className="vf-pr-empty">
            <GitPullRequest size={18} aria-hidden />
            <span>
              {query.trim()
                ? fetchState.kind === "ready" && fetchState.truncated
                  ? `No match in the ${fetchState.pulls.length} newest open PRs. Enter its PR number or GitHub URL below.`
                  : `No open pull request matches “${query.trim()}”.`
                : "No open pull requests in this repository right now."}
            </span>
            {fetchState.kind === "ready" && fetchState.truncated && searchedNumber ? (
              <button type="button" className="kit-btn kit-btn-primary" data-size="sm" disabled={startingPr !== null} onClick={() => void start(searchedNumber)}>
                {startingPr === searchedNumber ? <CircleNotch size={12} className="animate-spin" aria-hidden /> : null}
                Check PR #{searchedNumber}
              </button>
            ) : null}
          </div>
        )}
      </div>
    </Dialog>
  );
}
