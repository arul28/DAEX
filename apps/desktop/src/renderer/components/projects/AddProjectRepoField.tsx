import { useEffect, useMemo, useRef, useState } from "react";
import { CaretDown, CaretUp, CheckCircle, CircleNotch, GitBranch, GithubLogo, LockSimple, MagnifyingGlass, WarningCircle } from "@phosphor-icons/react";
import type { ListMyGitHubReposResult, MyGitHubRepoSummary } from "../../../shared/types";
import { githubDirectStateCopy } from "../../../shared/github/githubDirectStateCopy";
import { extractError, relativeWhen } from "../../lib/format";
import { useAccountGithubRepositories } from "../../lib/useAccountGithubReads";
import { chooseGithubRepositoriesOnGithub, useGithubAccountApp } from "../../lib/useGithubAccountApp";
import { connectGithubForCloud } from "../settings/cloudDashboard/CloudFreeGithubNotice";
import { isWebClientMode } from "../../lib/webClientMode";
import { COLORS, MONO_FONT, SANS_FONT } from "../lanes/laneDesignTokens";
import { ConnectGithubPrompt } from "./ConnectGithubPrompt";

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
          <span className="ade-project-well"><GithubLogo size={17} weight="fill" aria-hidden /></span>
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
  const repos = useAccountGithubRepositories(github.connected);
  const [search, setSearch] = useState("");
  const shown = useMemo(() => {
    const needle = search.trim().toLowerCase();
    return needle ? repos.repositories.filter((repo) => repo.fullName.toLowerCase().includes(needle)) : repos.repositories;
  }, [repos.repositories, search]);
  const connecting = github.phase.kind === "starting" || github.phase.kind === "waiting";
  const signInFailed = github.phase.kind === "failed"
    ? github.phase.message || (github.phase.reason === "denied" ? "GitHub sign-in was cancelled." : "GitHub sign-in didn't finish.")
    : null;
  const readError = repos.error
    // The copy's title is the short reason ("GitHub rate limit reached"); its body talks about pull requests.
    ? githubDirectStateCopy(repos.error)?.title ?? "Couldn't load your repositories."
    : null;

  if (!github.connected) {
    return (
      <div className="ade-project-repos">
        <div className={signInFailed ? "ade-project-list-note ade-project-error" : "ade-project-list-note"} role={signInFailed ? "alert" : "status"}>
          {signInFailed ? <WarningCircle size={16} weight="fill" aria-hidden /> : <GithubLogo size={17} weight="fill" aria-hidden />}
          <span style={{ flex: 1 }}>{signInFailed ?? "Connect GitHub to see your repositories."}</span>
          <button
            type="button"
            className="kit-btn"
            disabled={connecting}
            onClick={() => connectGithubForCloud("repo_picker")}
          >
            {connecting ? "Finish on GitHub…" : signInFailed ? "Try again" : "Connect GitHub"}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="ade-project-repos">
      <div className="ade-project-input-wrap">
        <MagnifyingGlass size={15} aria-hidden />
        <input
          className="ade-project-input"
          type="text"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          placeholder="Filter your repositories…"
          aria-label="Filter your repositories"
        />
      </div>
      <div role="listbox" aria-label="Your repositories" aria-busy={repos.loading} style={{ maxHeight: 220, overflowY: "auto" }}>
        {repos.loading && shown.length === 0 ? (
          <div className="ade-project-list-note" role="status">
            <CircleNotch size={15} weight="bold" className="animate-spin" aria-hidden />
            Loading your repositories…
          </div>
        ) : readError && repos.repositories.length === 0 ? (
          <div className="ade-project-list-note ade-project-error" role="alert">
            <WarningCircle size={16} weight="fill" aria-hidden />
            <span style={{ flex: 1 }}>{readError}</span>
            <button type="button" className="kit-btn" onClick={() => void repos.refresh()}>Try again</button>
          </div>
        ) : shown.length === 0 ? (
          <div className="ade-project-list-note" role="status">
            <GithubLogo size={17} weight="fill" aria-hidden />
            <span style={{ flex: 1 }}>{search.trim() ? "No repositories match." : "GitHub shares no repositories yet."}</span>
            {search.trim() ? null : (
              <button type="button" className="kit-btn" onClick={() => chooseGithubRepositoriesOnGithub("repo_picker")}>
                Choose repos on GitHub
              </button>
            )}
          </div>
        ) : (
          shown.map((repo) => (
            <RepoRow
              key={repo.fullName}
              fullName={repo.fullName}
              isPrivate={repo.private}
              pushedAt={repo.pushedAt ?? null}
              onPick={() => onPick(repo.htmlUrl ?? `https://github.com/${repo.owner}/${repo.name}`)}
            />
          ))
        )}
      </div>
      {repos.truncated && repos.repositories.length > 0 ? (
        // One page of the most recently pushed: say so, and how to add any other.
        <div className="ade-project-list-note" role="note">
          Your {repos.repositories.length} most recent. For another, type owner/repo above.
        </div>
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
    <button
      type="button"
      role="option"
      aria-selected={false}
      className="kit-row"
      onClick={onPick}
      style={{
        display: "flex",
        alignItems: "center",
        gap: 8,
        width: "100%",
        padding: "8px 12px",
        border: "none",
        textAlign: "left",
        cursor: "pointer",
        color: COLORS.textPrimary,
        fontFamily: MONO_FONT,
        fontSize: 12,
      }}
    >
      <span style={{ flex: 1, minWidth: 0, overflow: "hidden", textOverflow: "ellipsis", whiteSpace: "nowrap" }}>
        {fullName}
      </span>
      {isPrivate ? <LockSimple size={11} weight="fill" aria-label="Private" /> : null}
      <span style={{ fontFamily: SANS_FONT, fontSize: 11, color: COLORS.textMuted }}>
        {pushedAt ? relativeWhen(pushedAt) : ""}
      </span>
    </button>
  );
}

function RepoList({ onPick }: { onPick: (repo: MyGitHubRepoSummary) => void }) {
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
        onCancel={() => setError(null)}
      />
    );
  }

  return (
    <div className="ade-project-repos">
      <div className="ade-project-input-wrap">
        <MagnifyingGlass size={15} aria-hidden />
        <input
          className="ade-project-input"
          type="text"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
          placeholder="Filter your repositories…"
          aria-label="Filter your repositories"
        />
      </div>
      <div role="listbox" aria-label="Your repositories" aria-busy={loading} style={{ maxHeight: 220, overflowY: "auto" }}>
        {loading && repos.length === 0 ? (
          <div className="ade-project-list-note" role="status">
            <CircleNotch size={15} weight="bold" className="animate-spin" aria-hidden />
            Loading your repositories…
          </div>
        ) : error ? (
          <div className="ade-project-list-note ade-project-error" role="alert">
            <WarningCircle size={16} weight="fill" aria-hidden />{error}
          </div>
        ) : repos.length === 0 ? (
          <div className="ade-project-list-note" role="status">
            <GithubLogo size={17} weight="fill" aria-hidden />
            {debounced ? "No repositories match." : "No repositories found."}
          </div>
        ) : (
          repos.map((repo) => (
            <RepoRow
              key={repo.fullName}
              fullName={repo.fullName}
              isPrivate={repo.isPrivate}
              pushedAt={repo.pushedAt ?? null}
              onPick={() => onPick(repo)}
            />
          ))
        )}
      </div>
    </div>
  );
}
