import { useEffect, useMemo, useState } from "react";
import { ArrowUpRight, CheckCircle, Cloud, GithubLogo, Laptop, Lock, X } from "@phosphor-icons/react";
import { SetupSteps, type SetupStep } from "./SetupSteps";
import { chooseGithubRepositoriesOnGithub, githubSignInFailureDetail, useGithubAccountApp } from "../../lib/useGithubAccountApp";
import { setGithubCloudReady, useGithubCloudReady } from "../../lib/githubCloudReturn";
import { useAccountGithubRepositories } from "../../lib/useAccountGithubReads";
import { useLocalGithubReachable } from "../../lib/useLocalGithubReachable";
import { useCloudAccount } from "../../state/cloudAccountStore";
import { connectGithubForCloud, freePlanGithubHold } from "../settings/cloudDashboard/CloudFreeGithubNotice";
import { useAccountProjectList } from "../../state/useRepositoryCopies";
import { accountProjectListUserId } from "../../state/accountProjectListClient";
import { useAccountCloudLaunches } from "../../state/accountCloudLaunches";
import { useAdeCloudLaneComputers } from "../../state/adeCloudLaneIndex";
import { useAccountSavedChats } from "../../state/savedChatsOfOrigin";
import { useAppStore } from "../../state/appStore";
import { adeCloudProjectForTabId } from "../../state/adeCloudTabs";
import { showToast } from "../app/toast/toastStore";
import { extractError } from "../../lib/format";
import { openExternalUrl } from "../../lib/openExternal";
import { addRepoToAccount, openAddedAccountProject } from "./useAddToAccount";
import { BRAND } from "../../../shared/brand";

const DONE_KEY = "ade.getStarted.done.v1";
const INSTALL_CHIP_DISMISSED_KEY = "ade.getStarted.installChip.dismissed.v1";
/** Where a person with no computer of their own gets DAEX. */
export const ADE_DOWNLOAD_PAGE_URL = "https://daex.dev/download";

function readFlag(key: string): boolean {
  try {
    return window.localStorage.getItem(key) === "1";
  } catch {
    return false;
  }
}

function writeFlag(key: string): void {
  try {
    window.localStorage.setItem(key, "1");
  } catch {
    // This browser's copy only; the card checks the steps again next time.
  }
}

/** Opens an account project's tab, on ADE Cloud until an own computer with a copy is online. */
function openAccountProject(project: { id: string; name: string }): void {
  void useAppStore.getState().openAdeCloudProject(adeCloudProjectForTabId(project.id, project.name)).catch(() => undefined);
}

/**
 * The state of the three first steps, from what the app already holds: the
 * account's GitHub sign-in, its project list, and its ADE Cloud chats.
 * `priorWork` counts as a first chat already sent (someone with projects on
 * a computer of their own never sees the card).
 */
export function useGetStartedState({ priorWork }: { priorWork: boolean | null }) {
  const github = useGithubAccountApp();
  const list = useAccountProjectList();
  const launches = useAccountCloudLaunches();
  const cloudLanes = useAdeCloudLaneComputers();
  const savedChats = useAccountSavedChats();
  // Finished once per account: another account in this browser starts over.
  const doneKey = `${DONE_KEY}:${accountProjectListUserId() ?? "unknown"}`;
  const [savedKey, setSavedKey] = useState<string | null>(null);
  // Finished stays finished on this page too: a step that later changes (GitHub disconnected) doesn't bring the card back.
  const doneBefore = useMemo(() => savedKey === doneKey || readFlag(doneKey), [doneKey, savedKey]);
  const projects = list.state === "ready" ? list.projects : [];
  // A `gh` login or token on this computer already reaches GitHub: no "Connect GitHub" step for it.
  const localGithub = useLocalGithubReachable();
  const githubDone = github.connected || localGithub === true;
  const projectDone = projects.length > 0;
  const chatDone = priorWork === true || launches.entries.some((entry) => Boolean(entry.record?.sessionId)) || cloudLanes.computers.length > 0
    || savedChats.length > 0;
  const allDone = projectDone && chatDone;
  // Unknown is not "to do": the card waits for the reads before it shows.
  const known = github.loaded && localGithub != null && list.state === "ready" && launches.known && priorWork != null;
  useEffect(() => {
    // Only once every read is in: a step still loading never counts as done for good.
    if (!allDone || !known || !accountProjectListUserId()) return;
    writeFlag(doneKey);
    setSavedKey(doneKey);
  }, [allDone, doneKey, known]);
  return {
    github,
    projects,
    githubDone,
    projectDone,
    chatDone,
    /** Show the card: the steps are read, not all done, and never finished before. */
    show: !doneBefore && known && !allDone,
    /** The steps were finished (now or before): the install chip may show. */
    finished: doneBefore || allDone,
  };
}

/**
 * "Get started with ADE" on Home: Connect GitHub, Add a project, Send your
 * first chat. It sits above the widgets until the first chat, then goes
 * away for good. Each step's action is on its row; the current step's row
 * is lit.
 */
export function GetStartedCard({
  state,
  onAddProject,
}: {
  state: ReturnType<typeof useGetStartedState>;
  /** Opens the Add project form. */
  onAddProject: () => void;
}) {
  const { github, projects, githubDone, projectDone, chatDone } = state;
  const repos = useAccountGithubRepositories(githubDone && !projectDone);
  const [addingRepo, setAddingRepo] = useState<string | null>(null);
  const recentRepos = useMemo(() => repos.repositories.slice(0, 3), [repos.repositories]);
  // Read, and the sign-in sees none: GitHub's install page picks them (a skipped pick leaves 0).
  const reposEmpty = repos.fetchedAt != null && !repos.loading && !repos.error && repos.repositories.length === 0;
  const connecting = github.phase.kind === "starting" || github.phase.kind === "waiting";

  const addRepo = async (repo: { fullName: string; htmlUrl: string | null; owner: string; name: string }) => {
    if (typeof window.ade?.project?.accountAdd !== "function") {
      onAddProject();
      return;
    }
    setAddingRepo(repo.fullName);
    try {
      const { answer, accountChanged } = await addRepoToAccount(repo.htmlUrl ?? `https://github.com/${repo.owner}/${repo.name}`);
      // Another account signed in while it ran: the project is not this account's.
      if (accountChanged) return;
      if (!answer.ok) {
        showToast({ tone: "error", title: `Couldn't add ${repo.name}`, message: answer.message });
        return;
      }
      openAddedAccountProject(answer.project);
    } catch (error) {
      showToast({ tone: "error", title: `Couldn't add ${repo.name}`, message: extractError(error) });
    } finally {
      setAddingRepo(null);
    }
  };

  const firstProject = projects[0] ?? null;
  const steps: SetupStep[] = [
    {
      id: "github",
      title: githubDone ? (github.status?.githubLogin ? `GitHub connected as ${github.status.githubLogin}` : "GitHub connected") : "Connect GitHub",
      hint: githubDone
        ? undefined
        : github.phase.kind === "failed"
          ? githubSignInFailureDetail(github.phase)
          : "For private repos, pull requests and your free cloud credits.",
      state: githubDone ? "done" : connecting ? "running" : github.phase.kind === "failed" ? "failed" : "todo",
      action: githubDone ? undefined : (
        <button
          type="button"
          className="kit-btn kit-btn-primary"
          data-size="sm"
          disabled={connecting}
          onClick={() => connectGithubForCloud("home_card")}
        >
          <GithubLogo size={13} aria-hidden />
          {connecting ? "Finish on GitHub…" : "Connect GitHub"}
        </button>
      ),
    },
    {
      id: "project",
      title: projectDone && firstProject ? `Added ${firstProject.owner}/${firstProject.name}` : "Add a project",
      hint: projectDone ? undefined : `Paste a public GitHub URL or choose a connected repository.`,
      state: projectDone ? "done" : "todo",
      action: projectDone ? undefined : (
        <button type="button" className={githubDone ? "kit-btn kit-btn-primary" : "kit-btn"} data-size="sm" onClick={onAddProject}>
          Add a project
        </button>
      ),
      detail: !projectDone && githubDone && reposEmpty ? (
        <button type="button" className="ade-repo-chip" onClick={() => chooseGithubRepositoriesOnGithub("home_card")}>
          <GithubLogo size={11} aria-hidden />
          <span>Choose repos on GitHub</span>
        </button>
      ) : !projectDone && githubDone && recentRepos.length > 0 ? (
        <div className="ade-get-started-chips" aria-label="Recent repositories">
          {recentRepos.map((repo) => (
            <button
              key={repo.fullName}
              type="button"
              className="ade-repo-chip"
              disabled={addingRepo != null}
              title={`Add ${repo.fullName}`}
              onClick={() => void addRepo(repo)}
            >
              {repo.private ? <Lock size={11} aria-hidden /> : <GithubLogo size={11} aria-hidden />}
              <span>{addingRepo === repo.fullName ? `Adding ${repo.name}…` : repo.fullName}</span>
            </button>
          ))}
        </div>
      ) : undefined,
    },
    {
      id: "chat",
      title: "Send your first chat",
      hint: chatDone ? undefined : `Your first message starts a ${BRAND.CLOUD_NAME} computer.`,
      state: chatDone ? "done" : "todo",
      action: chatDone || !firstProject ? undefined : (
        <button type="button" className="kit-btn kit-btn-primary" data-size="sm" onClick={() => openAccountProject(firstProject)}>
          Open {firstProject.name}
        </button>
      ),
    },
  ];

  return (
    <section className="kit-card ade-get-started" aria-label={`Get started with ${BRAND.NAME}`} data-testid="ade-get-started">
      <header className="kit-card-head">Get started with {BRAND.NAME}</header>
      <div className="kit-card-body" style={{ paddingTop: 4 }}>
        <SetupSteps steps={steps} label={`Get started with ${BRAND.NAME}`} />
      </div>
    </section>
  );
}

/**
 * Shown on Home immediately after a user connects GitHub to unlock their free
 * cloud computer: confirms GitHub is linked and offers a 1-click primary CTA
 * to launch their free Small cloud computer (or pick a repo and launch).
 */
export function GithubCloudReadyCard({
  state,
  onAddProject,
}: {
  state: ReturnType<typeof useGetStartedState>;
  onAddProject: () => void;
}) {
  const ready = useGithubCloudReady();
  const account = useCloudAccount(ready);
  const hold = freePlanGithubHold(account);
  const { projects, githubDone, projectDone } = state;
  const repos = useAccountGithubRepositories(ready && githubDone && !projectDone);
  const [addingRepo, setAddingRepo] = useState<string | null>(null);
  const recentRepos = useMemo(() => repos.repositories.slice(0, 3), [repos.repositories]);
  // GitHub connected but its sign-in sees no repository (none picked on GitHub's page): never an empty "pick one" card.
  const reposEmpty = repos.fetchedAt != null && !repos.loading && !repos.error && repos.repositories.length === 0;

  // Only show once GitHub is connected and a fresh cloud account confirms no policy hold blocks free credits.
  if (!ready || !githubDone || !account || hold != null) return null;

  const firstProject = projects[0] ?? null;

  const launchRepo = async (repo: { fullName: string; htmlUrl: string | null; owner: string; name: string }) => {
    if (typeof window.ade?.project?.accountAdd !== "function") {
      setGithubCloudReady(false);
      onAddProject();
      return;
    }
    setAddingRepo(repo.fullName);
    try {
      const { answer, accountChanged } = await addRepoToAccount(repo.htmlUrl ?? `https://github.com/${repo.owner}/${repo.name}`);
      if (accountChanged) return;
      if (!answer.ok) {
        showToast({ tone: "error", title: `Couldn't add ${repo.name}`, message: answer.message });
        return;
      }
      setGithubCloudReady(false);
      openAddedAccountProject(answer.project);
    } catch (error) {
      showToast({ tone: "error", title: `Couldn't add ${repo.name}`, message: extractError(error) });
    } finally {
      setAddingRepo(null);
    }
  };

  return (
    <section
      className="kit-card ade-get-started"
      aria-label="GitHub connected"
      data-testid="ade-github-cloud-ready"
    >
      <div className="kit-card-body flex flex-col gap-3">
        <div className="flex items-start gap-2.5">
          <CheckCircle size={18} weight="fill" aria-hidden style={{ color: "var(--kit-ok, #22c55e)", flex: "none", marginTop: 1 }} />
          <div className="min-w-0 flex-1">
            <div className="text-[13.5px] font-semibold" style={{ color: "var(--kit-text-1)" }}>
              GitHub connected
            </div>
            <p className="m-0 mt-0.5 text-[12px]" style={{ color: "var(--kit-text-2)" }}>
              {firstProject
                ? `Open ${firstProject.name} on a free Small ${BRAND.CLOUD_NAME} computer.`
                : reposEmpty
                  ? `Choose which repositories ${BRAND.NAME} can use, or add one by URL.`
                  : `Choose a repository to start a free Small ${BRAND.CLOUD_NAME} computer.`}
            </p>
          </div>
          <button
            type="button"
            className="kit-icon-btn"
            aria-label="Dismiss"
            onClick={() => setGithubCloudReady(false)}
          >
            <X size={13} aria-hidden />
          </button>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {firstProject ? (
            <button
              type="button"
              className="kit-btn kit-btn-primary"
              data-size="sm"
              data-testid="ade-github-cloud-ready-launch"
              onClick={() => {
                setGithubCloudReady(false);
                openAccountProject(firstProject);
              }}
            >
              <Cloud size={14} weight="fill" aria-hidden />
              Start your free cloud computer
            </button>
          ) : reposEmpty ? (
            <>
              <button
                type="button"
                className="kit-btn kit-btn-primary"
                data-size="sm"
                data-testid="ade-github-cloud-ready-choose-repos"
                onClick={() => chooseGithubRepositoriesOnGithub("home_card")}
              >
                <GithubLogo size={14} weight="fill" aria-hidden />
                Choose repos on GitHub
              </button>
              <button
                type="button"
                className="kit-btn"
                data-size="sm"
                data-testid="ade-github-cloud-ready-add-url"
                onClick={() => {
                  setGithubCloudReady(false);
                  onAddProject();
                }}
              >
                Add repo by URL
              </button>
            </>
          ) : (
            <button
              type="button"
              className="kit-btn kit-btn-primary"
              data-size="sm"
              data-testid="ade-github-cloud-ready-launch"
              onClick={() => {
                setGithubCloudReady(false);
                onAddProject();
              }}
            >
              <Cloud size={14} weight="fill" aria-hidden />
              Start your free cloud computer
            </button>
          )}
        </div>
        {!firstProject && recentRepos.length > 0 ? (
          <div className="ade-get-started-chips" aria-label="Quick-start repositories">
            {recentRepos.map((repo) => (
              <button
                key={repo.fullName}
                type="button"
                className="ade-repo-chip"
                disabled={addingRepo != null}
                title={`Add and start ${repo.fullName} on ${BRAND.CLOUD_NAME}`}
                onClick={() => void launchRepo(repo)}
              >
                {repo.private ? <Lock size={11} aria-hidden /> : <GithubLogo size={11} aria-hidden />}
                <span>{addingRepo === repo.fullName ? `Opening ${repo.name}…` : repo.fullName}</span>
              </button>
            ))}
          </div>
        ) : null}
      </div>
    </section>
  );
}

/**
 * Quiet inline Desktop download link on empty Web Dashboard (`machines.length === 0`).
 */
export function DesktopDownloadCard() {
  return (
    <div
      className="flex items-center gap-1.5 text-[12px]"
      style={{ maxWidth: 520, width: "100%", flex: "none", color: "var(--kit-text-3)" }}
      data-testid="ade-desktop-download-card"
    >
      <Laptop size={13} aria-hidden style={{ flex: "none" }} />
      <button
        type="button"
        className="inline-flex items-center gap-0.5 border-0 bg-transparent p-0 font-medium underline-offset-2 hover:underline"
        style={{ color: "var(--kit-text-2)", cursor: "pointer" }}
        onClick={() => openExternalUrl(ADE_DOWNLOAD_PAGE_URL)}
      >
        <span>Download {BRAND.NAME} Desktop</span>
        <ArrowUpRight size={12} aria-hidden />
      </button>
    </div>
  );
}

/**
 * After the first chat, on a client with no computer of the person's own:
 * one quiet line that a computer joins by itself once ADE is installed on it.
 */
export function InstallAdeChip() {
  const [dismissed, setDismissed] = useState(() => readFlag(INSTALL_CHIP_DISMISSED_KEY));
  if (dismissed) return null;
  return (
    <div className="kit-panel flex items-center gap-2 px-3 py-1.5" style={{ maxWidth: 520, width: "100%", flex: "none" }} data-testid="ade-install-chip">
      <Laptop size={14} aria-hidden style={{ color: "var(--kit-text-3)", flex: "none" }} />
      <span className="min-w-0 flex-1 text-[12px]" style={{ color: "var(--kit-text-2)" }}>
        Install {BRAND.NAME} to see your computer here.
      </span>
      <button
        type="button"
        className="kit-btn kit-btn-ghost"
        data-size="sm"
        onClick={() => openExternalUrl(ADE_DOWNLOAD_PAGE_URL)}
      >
        Get {BRAND.NAME}
      </button>
      <button
        type="button"
        className="kit-icon-btn"
        aria-label="Hide"
        onClick={() => {
          writeFlag(INSTALL_CHIP_DISMISSED_KEY);
          setDismissed(true);
        }}
      >
        <X size={12} aria-hidden />
      </button>
    </div>
  );
}
