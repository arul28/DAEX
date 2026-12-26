import { useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { CaretDown, CaretUp, CheckCircle, CircleNotch, GitBranch, LockSimple, MagnifyingGlass, WarningCircle } from "@phosphor-icons/react";
import type { ListMyGitHubReposResult, MyGitHubRepoSummary } from "../../../shared/types";
import { githubDirectStateCopy } from "../../../shared/github/githubDirectStateCopy";
import { extractError, relativeWhen } from "../../lib/format";
import { useAccountGithubRepositories } from "../../lib/useAccountGithubReads";
import { connectGithubForCloud, openGithubSettings } from "../../lib/githubConnect";
import { useGithubConnectMode } from "../../lib/githubConnectMode";
import { chooseGithubRepositoriesOnGithub, useGithubAccountApp } from "../../lib/useGithubAccountApp";
import { isWebClientMode } from "../../lib/webClientMode";
import { Banner } from "../ui/notice";
import { BrandMark } from "../terminals/workToolBrandMarks";
import { ConnectGithubPrompt } from "./ConnectGithubPrompt";

/** A repository GitHub doesn't share with the App yet is added on GitHub. */
const MISSING_REPO_LABEL = "Missing one? Add it on GitHub";

/** The repository list gives up after 15 s, so a stalled GitHub call shows an error. */
function withRepoListDeadline(promise: Promise<ListMyGitHubReposResult>): Promise<ListMyGitHubReposResult> {
  return new Promise((resolve, reject) => {
    const timer = window.setTimeout(() => {
      reject(new Error("Timed out loading repositories. Check GitHub auth and network access."));
    }, 15_000);
    promise.then(
      (value) => {
        window.clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        window.clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/**
 * The repository: a URL or `owner/repo`, or one picked from the person's
 * GitHub repositories (listed with this computer's GitHub sign-in).
 */
export function RepoField({
  value,
  onChange,
  valid,
}: {
  value: string;
  onChange: (value: string) => void;
  valid: boolean;
}) {
  const [listOpen, setListOpen] = useState(false);
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 6 }}>
      <label htmlFor="add-project-repository" className="ade-project-label">Repository</label>
      <div style={{ display: "flex", gap: 8 }}>
        <div className="ade-project-input-wrap">
          {valid ? <CheckCircle className="ade-project-ok" size={17} weight="fill" aria-hidden /> : <GitBranch size={17} aria-hidden />}
          <input
            id="add-project-repository"
            className="ade-project-input font-mono"
            autoFocus
            type="text"
            value={value}
            placeholder="owner/repo or GitHub URL"
            spellCheck={false}
            aria-invalid={value.trim().length > 0 && !valid}
            onChange={(event) => onChange(event.target.value)}
          />
        </div>
        <button
          type="button"
          className="kit-btn ade-project-browse"
          aria-label={listOpen ? "Hide your repositories" : "Show your repositories"}
          aria-expanded={listOpen}
          onClick={() => setListOpen((open) => !open)}
        >
          <span className="ade-project-well"><BrandMark brand="github" size={17} /></span>
          <span className="hidden sm:inline">Browse GitHub</span>
          {listOpen ? <CaretUp size={12} weight="bold" /> : <CaretDown size={12} weight="bold" />}
        </button>
      </div>
      {value.trim().length > 0 && !valid ? (
        <span className="ade-project-error">
          <WarningCircle size={14} weight="fill" aria-hidden />
          Use owner/repo or a full GitHub URL.
        </span>
      ) : null}
      {listOpen ? (
        // On the web there is no computer to list with: the account's GitHub
        // connection lists the repositories instead.
        isWebClientMode() ? (
          <AccountRepoList
            onPick={(url) => {
              onChange(url);
              setListOpen(false);
            }}
          />
        ) : (
          <RepoList
            onPick={(repo) => {
              onChange(repo.cloneUrl);
              setListOpen(false);
            }}
          />
        )
      ) : null}
    </div>
  );
}

/** The account's GitHub repositories, with its GitHub sign-in when not connected. */
function AccountRepoList({ onPick }: { onPick: (url: string) => void }) {
  const github = useGithubAccountApp();
  const githubCliOnly = useGithubConnectMode().mode === "cli_only";
  const repos = useAccountGithubRepositories(github.connected && !githubCliOnly);
  const [search, setSearch] = useState("");
  const shown = useMemo(() => {
    const needle = search.trim().toLowerCase();
    return needle ? repos.repositories.filter((repo) => repo.fullName.toLowerCase().includes(needle)) : repos.repositories;
  }, [repos.repositories, search]);
  const connecting = github.connecting;
  const signInFailed = github.phase.kind === "failed"
    ? github.phase.message || (github.phase.reason === "denied" ? "GitHub sign-in was cancelled." : "GitHub sign-in didn't finish.")
    : null;
  const connect = () => connectGithubForCloud("repo_picker");
  const chooseRepos = () => chooseGithubRepositoriesOnGithub("repo_picker");
  // One page of the most recently pushed repositories.
  const truncated = repos.truncated && repos.repositories.length > 0;

  if (githubCliOnly) {
    return (
      <div className="ade-project-repos">
        <div className="ade-project-list-note" role="status">
          <BrandMark brand="github" size={17} />
          <span style={{ flex: 1 }}>GitHub CLI only is enabled. Enter owner/repo above, or update it in GitHub settings.</span>
          <button type="button" className="kit-btn" onClick={openGithubSettings}>
            GitHub settings
          </button>
        </div>
      </div>
    );
  }

  if (!github.connected) {
    return signInFailed ? (
      <Banner
        layout="inline"
        model={{
          id: "add-project-github-sign-in",
          tone: "error",
          // The person's own cancel or GitHub's answer: nothing to report, and Try again must stay.
          report: false,
          title: signInFailed,
          actions: [{ label: connecting ? "Finish on GitHub…" : "Try again", onClick: connect, disabled: connecting }],
        }}
      />
    ) : (
      <div className="ade-project-repos">
        <div className="ade-project-list-note" role="status">
          <BrandMark brand="github" size={17} />
          <span style={{ flex: 1 }}>Connect GitHub to see your repositories.</span>
          <button type="button" className="kit-btn" disabled={connecting} onClick={connect}>
            {connecting ? "Finish on GitHub…" : "Connect GitHub"}
          </button>
        </div>
      </div>
    );
  }

  return (
    <RepoListFrame
      search={search}
      onSearch={setSearch}
      loading={repos.loading && shown.length === 0}
      busy={repos.loading}
      // The copy's title is the short reason ("GitHub rate limit reached"); its body talks about pull requests.
      error={repos.error && repos.repositories.length === 0
        ? { text: githubDirectStateCopy(repos.error)?.title ?? "Couldn't load your repositories.", retry: () => void repos.refresh() }
        : null}
      empty={search.trim() ? "No repositories match." : "GitHub shares no repositories yet."}
      // GitHub shows the App only the repositories it was given: the way to add one sits where it's missed.
      emptyAction={{ label: search.trim() ? MISSING_REPO_LABEL : "Choose repos on GitHub", onClick: chooseRepos }}
      // Under the list, unless a search narrows it or the footer already says how to reach the rest.
      moreAction={search.trim() || truncated ? null : { label: MISSING_REPO_LABEL, onClick: chooseRepos }}
      footer={truncated
        // One page of the most recently pushed: say so, and how to add any other.
        ? `Your ${repos.repositories.length} most recent. For another, type owner/repo above.`
        : null}
    >
      {shown.map((repo) => (
        <RepoRow
          key={repo.fullName}
          fullName={repo.fullName}
          isPrivate={repo.private}
          pushedAt={repo.pushedAt ?? null}
          onPick={() => onPick(repo.htmlUrl ?? `https://github.com/${repo.owner}/${repo.name}`)}
        />
      ))}
    </RepoListFrame>
  );
}

type RepoListAction = { label: string; onClick: () => void };

/** A filter box over a list of repositories, with its loading, error and empty notes. */
function RepoListFrame({ search, onSearch, loading, busy, error, empty, emptyAction = null, moreAction = null, footer = null, children }: {
  search: string;
  onSearch: (value: string) => void;
  /** Nothing to show yet. */
  loading: boolean;
  /** A read is running (first or later). */
  busy: boolean;
  error: { text: string; retry?: () => void } | null;
  empty: string;
  /** In the empty note: the way to get a repository there. */
  emptyAction?: RepoListAction | null;
  /** Under a list with rows: one quiet way to get a repository it doesn't have. */
  moreAction?: RepoListAction | null;
  footer?: string | null;
  children: ReactNode[];
}) {
  return (
    <div className="ade-project-repos">
      <div className="ade-project-input-wrap">
        <MagnifyingGlass size={15} aria-hidden />
        <input
          className="ade-project-input"
          type="text"
          value={search}
          onChange={(event) => onSearch(event.target.value)}
          placeholder="Filter your repositories…"
          aria-label="Filter your repositories"
        />
      </div>
      {/* Four rows and half of the next, so a longer list reads as one that scrolls. */}
      <div role="listbox" aria-label="Your repositories" aria-busy={busy} style={{ maxHeight: 172, overflowY: "auto" }}>
        {loading ? (
          <div className="ade-project-list-note" role="status">
            <CircleNotch size={15} weight="bold" className="animate-spin" aria-hidden />
            Loading your repositories…
          </div>
        ) : error ? (
          <Banner
            layout="inline"
            model={{
              id: "add-project-repo-list",
              tone: "error",
              report: false,
              title: error.text,
              ...(error.retry ? { actions: [{ label: "Try again", onClick: error.retry }] } : {}),
            }}
          />
        ) : children.length === 0 ? (
          <div className="ade-project-list-note" role="status">
            <BrandMark brand="github" size={17} />
            <span style={{ flex: 1 }}>{empty}</span>
            {emptyAction ? <button type="button" className="kit-btn" onClick={emptyAction.onClick}>{emptyAction.label}</button> : null}
          </div>
        ) : children}
      </div>
      {footer ? <div className="ade-project-list-note" role="note">{footer}</div> : null}
      {moreAction && children.length > 0 ? (
        <button type="button" className="ade-project-more-repos" onClick={moreAction.onClick}>{moreAction.label}</button>
      ) : null}
    </div>
  );
}

function RepoRow({ fullName, isPrivate, pushedAt, onPick }: {
  fullName: string;
  isPrivate: boolean;
  pushedAt: string | null;
  onPick: () => void;
}) {
  return (
    <button type="button" role="option" aria-selected={false} className="kit-row ade-project-repo-row" onClick={onPick}>
      <span className="ade-project-repo-name">{fullName}</span>
      {isPrivate ? <LockSimple size={11} weight="fill" aria-label="Private" /> : null}
      <span className="ade-project-repo-when">{pushedAt ? relativeWhen(pushedAt) : ""}</span>
    </button>
  );
}

function RepoList({ onPick }: { onPick: (repo: MyGitHubRepoSummary) => void }) {
  const githubCliOnly = useGithubConnectMode().mode === "cli_only";
  const [search, setSearch] = useState("");
  const [debounced, setDebounced] = useState("");
  const [repos, setRepos] = useState<MyGitHubRepoSummary[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [reload, setReload] = useState(0);
  const requestRef = useRef(0);

  useEffect(() => {
    const timer = window.setTimeout(() => setDebounced(search), 200);
    return () => window.clearTimeout(timer);
  }, [search]);

  useEffect(() => {
    const requestId = ++requestRef.current;
    setLoading(true);
    setError(null);
    const list = window.ade.github?.listMyRepos;
    const request: Promise<ListMyGitHubReposResult> = typeof list === "function"
      ? list({ search: debounced || undefined })
      : Promise.reject(new Error("Can’t browse GitHub here. Enter a repository above."));
    void withRepoListDeadline(request)
      .then((result) => {
        if (requestRef.current !== requestId) return;
        setRepos([...result.repos].sort((a, b) => Date.parse(b.pushedAt ?? "") - Date.parse(a.pushedAt ?? "") || 0));
      })
      .catch((err) => {
        if (requestRef.current !== requestId) return;
        setError(extractError(err));
        setRepos([]);
      })
      .finally(() => {
        if (requestRef.current === requestId) setLoading(false);
      });
  }, [debounced, reload]);

  if (error && /github_not_connected|not connected/i.test(error)) {
    return (
      <ConnectGithubPrompt
        statusError={null}
        onConnected={() => setReload((value) => value + 1)}
      />
    );
  }

  return (
    <RepoListFrame
      search={search}
      onSearch={setSearch}
      loading={loading && repos.length === 0}
      busy={loading}
      error={error ? { text: error, retry: () => setReload((value) => value + 1) } : null}
      empty={debounced ? "No repositories match." : "No repositories found."}
      // The App sees only the repositories it was given: the way to add one sits where it's missed, as on the web.
      emptyAction={githubCliOnly ? null : { label: debounced ? MISSING_REPO_LABEL : "Choose repos on GitHub", onClick: () => chooseGithubRepositoriesOnGithub("repo_picker") }}
      moreAction={githubCliOnly || debounced ? null : { label: MISSING_REPO_LABEL, onClick: () => chooseGithubRepositoriesOnGithub("repo_picker") }}
    >
      {repos.map((repo) => (
        <RepoRow
          key={repo.fullName}
          fullName={repo.fullName}
          isPrivate={repo.isPrivate}
          pushedAt={repo.pushedAt ?? null}
          onPick={() => onPick(repo)}
        />
      ))}
    </RepoListFrame>
  );
}
