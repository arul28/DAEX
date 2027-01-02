import { useEffect, useState, type ReactNode } from "react";
import { AppleLogo, CaretRight, Check, FolderSimple, Gift, GithubLogo, LinuxLogo, ListChecks, Plus, WindowsLogo, X } from "@phosphor-icons/react";
import type { CloudAccountState } from "../../../shared/adeCloud";
import { BRAND } from "../../../shared/brand";
import type { OnboardingProjectCandidate } from "../../../shared/types";
import type { HomeChecklistStep, HomeFirstPageCard } from "../../../shared/types/productAnalytics";
import { connectGithubForCloud } from "../../lib/githubConnect";
import { relativeTimeCompact } from "../../lib/format";
import { useAccountGithubRepositories } from "../../lib/useAccountGithubReads";
import { useGithubAccountApp } from "../../lib/useGithubAccountApp";
import { useAdeCloudEnabled } from "../../state/cloudAccess";
import { useCloudAccountReadFailed } from "../../state/cloudAccountStore";
import { prefetchOnboardingDiscovery } from "../onboarding/onboardingDiscovery";
import { WelcomeCardHead } from "../projects/ProjectWelcomeSidePanels";
import { SetupSteps, type SetupStep } from "../projects/SetupSteps";
import { DaexRoundMark, ProviderLogo } from "../shared/ProviderLogos";
import { AppleGlyph, LinuxGlyph } from "../cloudLane/machineCard/CloudOsBadge";
import { HomeCardLoading, RowsLoading } from "./HomeCardsLoading";
import { captureHomeCardPressed, captureHomeChecklist } from "./homeAnalytics";
import type { HomeChecklist } from "./homeChecklist";
import { useHomeFreePick, type HomeFreePick } from "./homeFreePick";
import { useHomeFreeOffers } from "./homeFreeOffers";

const ROWS = 3;
const MODEL_LOGOS = 4;
/** The first card waits this long for GitHub, the folders and the account before it shows what it has. */
const READ_WAIT_MS = 4_000;

const FREE_CARD: Record<HomeFreePick, HomeFirstPageCard> = { linux: "free_linux", mac: "free_mac", models: "free_models" };

export type HomeCodeActions = {
  onNewProject: () => void;
  /** From GitHub: with a repository, its window starts on it. */
  onAddRepo: (url?: string) => void;
  onOpenFolder: (path?: string) => void;
};

/** One project the person already has: a repository, or a folder found on this computer. */
function CodeRow({ icon, name, title, meta, onOpen }: { icon: ReactNode; name: string; title: string; meta: ReactNode; onOpen: () => void }) {
  return (
    <div className="ade-welcome-row">
      <button type="button" className="ade-welcome-row-main" title={title} onClick={onOpen}>
        <span className="ade-welcome-row-icon" data-fallback="true">{icon}</span>
        <span className="ade-welcome-row-name"><span>{name}</span></span>
        <span className="ade-home-code-meta">{meta}</span>
      </button>
    </div>
  );
}

function PickRow({ icon, name, after, pressed, onPress }: { icon: ReactNode; name: string; after?: ReactNode; pressed?: boolean; onPress: () => void }) {
  return (
    <button type="button" className="ade-home-free-row" aria-pressed={pressed} onClick={onPress}>
      <span className="ade-home-free-icon">{icon}</span>
      <span className="ade-home-free-name">{name}</span>
      {after}
      <span className="ade-home-free-go" aria-hidden>{pressed ? <Check size={14} weight="bold" /> : <CaretRight size={12} />}</span>
    </button>
  );
}

/** The logos of the free models' makers, one over the other. */
function ModelLogos({ makers }: { makers: readonly string[] }) {
  const more = makers.length - MODEL_LOGOS;
  return (
    <span className="ade-home-logo-stack" aria-hidden>
      {makers.slice(0, MODEL_LOGOS).map((maker) => (
        <span key={maker}><ProviderLogo family={maker === "anthropic" ? "claude" : maker} size={14} /></span>
      ))}
      {more > 0 ? <span data-more="true">+{more}</span> : null}
    </span>
  );
}

/**
 * The Projects card before it has a project: the repositories the person pushed to last, or on
 * desktop the folders their agents ran in last. With neither, what they can use for free, and with
 * nothing free here, the ways to start a project.
 */
function YourCode({ web, account, onNewProject, onAddRepo, onOpenFolder }: HomeCodeActions & { web: boolean; account: CloudAccountState | null }) {
  const github = useGithubAccountApp();
  const computer = useHomeFreePick((state) => state.computer);
  const offers = useHomeFreeOffers(account);
  const cloudOn = useAdeCloudEnabled();
  const accountReadFailed = useCloudAccountReadFailed();
  const repos = useAccountGithubRepositories(github.connected, { timed: false });
  const [folders, setFolders] = useState<OnboardingProjectCandidate[] | null>(null);
  useEffect(() => {
    if (web) return undefined;
    let alive = true;
    void Promise.resolve(prefetchOnboardingDiscovery()).then(
      (found) => { if (alive) setFolders(found?.projects ?? []); },
      () => { if (alive) setFolders([]); },
    );
    return () => { alive = false; };
  }, [web]);
  const [waited, setWaited] = useState(false);
  useEffect(() => {
    const timer = window.setTimeout(() => setWaited(true), READ_WAIT_MS);
    return () => window.clearTimeout(timer);
  }, []);

  const press = (card: HomeFirstPageCard, run: () => void) => () => {
    captureHomeCardPressed(card);
    run();
  };
  const found = folders ?? [];
  const repositories = repos.repositories.filter((repo) => !repo.archived);
  // GitHub needs the person: its one action takes the place of the card's own.
  const githubAction = github.status?.state === "needs_reauth"
    ? { label: "Reconnect GitHub", onClick: press("reconnect_github", () => connectGithubForCloud("home_card")) }
    : github.connected && repos.error && !repositories.length
      ? { label: "Reload GitHub", onClick: press("reload_github", () => void repos.refresh()) }
      : null;

  const folderMeta = (folder: OnboardingProjectCandidate) => (
    <>{folder.recentChatCount > 0 ? `${folder.recentChatCount} ${folder.recentChatCount === 1 ? "chat" : "chats"}` : null}{folder.providers.map((id) => <ProviderLogo key={id} family={id} size={14} />)}</>
  );
  const openFolder = (folder: OnboardingProjectCandidate) => press("folder", () => onOpenFolder(folder.rootPath));
  const rows = repositories.length > 0
    ? repositories.slice(0, ROWS).map((repo) => {
        // The same repository is on this computer: its folder has the work, so that is what opens.
        const folder = found.find((entry) => entry.repoLabel?.toLowerCase() === repo.fullName.toLowerCase());
        return (
          <CodeRow
            key={repo.fullName}
            icon={<GithubLogo size={15} weight="fill" aria-hidden />}
            name={repo.name}
            title={repo.fullName}
            meta={<>{folder ? folderMeta(folder) : null}{repo.pushedAt ? relativeTimeCompact(repo.pushedAt) : null}</>}
            onOpen={folder ? openFolder(folder) : press("repo", () => onAddRepo(repo.htmlUrl ?? `https://github.com/${repo.fullName}`))}
          />
        );
      })
    : found.slice().sort((a, b) => (b.lastActiveAt ?? 0) - (a.lastActiveAt ?? 0)).slice(0, ROWS).map((folder) => (
        <CodeRow
          key={folder.rootPath}
          icon={<FolderSimple size={15} aria-hidden />}
          name={folder.name}
          title={folder.rootPath}
          meta={folderMeta(folder)}
          onOpen={openFolder(folder)}
        />
      ));
  if (rows.length) {
    return (
      <section className="kit-card ade-home-card" aria-label="Projects">
        <WelcomeCardHead icon={FolderSimple} title="Pick up your code" action={githubAction ?? { label: "New project", onClick: press("new_project", onNewProject) }} />
        <div className="ade-home-code">{rows}</div>
      </section>
    );
  }

  const reading = !github.loaded || (github.connected && repos.fetchedAt == null && !repos.error) || (!web && folders == null)
    || (account == null && cloudOn && !accountReadFailed);
  if (reading && !waited) {
    return <HomeCardLoading />;
  }

  const fromGithub = { label: "Add from GitHub", onClick: press("add_from_github", () => onAddRepo()) };
  const fromFolder = { label: "Open folder", onClick: press("open_folder", () => onOpenFolder()) };
  const free: { pick: HomeFreePick; icon: ReactNode; name: string; after?: ReactNode }[] = [
    ...(offers.linux ? [{ pick: "linux" as const, icon: <LinuxGlyph size={24} />, name: "Linux computer" }] : []),
    ...(offers.mac ? [{ pick: "mac" as const, icon: <AppleGlyph size={21} />, name: "Mac with iPhone" }] : []),
    ...(offers.modelIds.length ? [{ pick: "models" as const, icon: <DaexRoundMark size={24} />, name: "AI models", after: <ModelLogos makers={offers.makers} /> }] : []),
  ];
  if (free.length) {
    return (
      <section className="kit-card ade-home-card" aria-label="Free for you">
        <WelcomeCardHead icon={Gift} title="Free for you" action={githubAction ?? (web ? fromGithub : fromFolder)} />
        <div className="ade-home-code">
          {free.map((item) => (
            <PickRow
              key={item.pick}
              icon={item.icon}
              name={item.name}
              after={item.after}
              pressed={item.pick === "models" ? undefined : item.pick === computer}
              onPress={press(FREE_CARD[item.pick], () => useHomeFreePick.getState().ask(item.pick))}
            />
          ))}
        </div>
      </section>
    );
  }
  return (
    <section className="kit-card ade-home-card" aria-label="Projects">
      <WelcomeCardHead icon={FolderSimple} title="Projects" action={githubAction} />
      <div className="ade-home-code">
        <PickRow icon={<Plus size={17} aria-hidden />} name="New project" onPress={press("new_project", onNewProject)} />
        <PickRow icon={<GithubLogo size={18} weight="fill" aria-hidden />} name={fromGithub.label} onPress={fromGithub.onClick} />
        {web ? null : <PickRow icon={<FolderSimple size={18} aria-hidden />} name={fromFolder.label} onPress={fromFolder.onClick} />}
      </div>
    </section>
  );
}

export type HomeChecklistActions = Record<HomeChecklistStep, () => void>;

/** The "Get started" list: it ticks itself (`useHomeChecklist`). With `closable` it can be put away. */
export function HomeChecklistCard({ checklist, actions, closable }: { checklist: HomeChecklist; actions: HomeChecklistActions; closable?: boolean }) {
  const words: Record<HomeChecklistStep, { title: string; marks?: ReactNode[] }> = {
    project: { title: "Start your first project" },
    plan: {
      title: "Use your own AI plan",
      marks: ["claude", "codex", "copilot", "grok"].map((id) => <ProviderLogo key={id} family={id} size={16} />),
    },
    app: {
      title: `Get ${BRAND.NAME} on your computer`,
      marks: [
        <AppleLogo key="a" size={15} weight="fill" />,
        <WindowsLogo key="w" size={15} weight="fill" />,
        <LinuxLogo key="l" size={15} weight="fill" />,
      ],
    },
    phone: { title: "Add your phone" },
  };
  const steps = checklist.steps.map((id): SetupStep => {
    const { title, marks } = words[id];
    const done = checklist.done.has(id);
    return {
      id,
      state: done ? "done" : "todo",
      title: done ? title : (
        <button
          type="button"
          className="ade-home-check-row"
          onClick={() => {
            captureHomeChecklist({ outcome: "started", step: id });
            actions[id]();
          }}
        >
          {title}
        </button>
      ),
      action: done ? undefined : <span className="ade-home-check-marks" aria-hidden>{marks}<CaretRight size={12} /></span>,
    };
  });
  return (
    <section className="kit-card ade-home-card" aria-label="Get started" aria-busy={!checklist.ready || undefined}>
      <WelcomeCardHead icon={ListChecks} title="Get started">
        {checklist.ready ? <span className="kit-card-head-count">{checklist.steps.filter((id) => checklist.done.has(id)).length} of {checklist.steps.length}</span> : null}
        {closable ? (
          <button type="button" className="kit-icon-btn ade-home-checklist-close" aria-label="Close Get started" title="Close" onClick={checklist.dismiss}>
            <X size={12} aria-hidden />
          </button>
        ) : null}
      </WelcomeCardHead>
      {checklist.ready ? <div className="ade-home-checklist"><SetupSteps steps={steps} label="Get started" /></div> : <RowsLoading />}
    </section>
  );
}

/** Under the prompt box on the new first page (`homeFirstPageGroupFor`): the person's own code beside the setup list. */
export function SimpleHomeCards({ web, account, checklist, actions, ...code }: HomeCodeActions & {
  web: boolean;
  account: CloudAccountState | null;
  checklist: HomeChecklist;
  actions: HomeChecklistActions;
}) {
  return (
    <div className="ade-home-simple-cards">
      <YourCode web={web} account={account} {...code} />
      <HomeChecklistCard checklist={checklist} actions={actions} />
    </div>
  );
}
