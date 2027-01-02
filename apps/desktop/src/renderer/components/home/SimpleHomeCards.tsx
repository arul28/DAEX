import { useEffect, useState, type ReactNode } from "react";
import { AppleLogo, CaretRight, Check, FolderSimple, Gift, GithubLogo, LinuxLogo, ListChecks, WindowsLogo } from "@phosphor-icons/react";
import { BRAND } from "../../../shared/brand";
import { relativeTimeCompact } from "../../lib/format";
import { useAccountGithubRepositories } from "../../lib/useAccountGithubReads";
import { useGithubAccountApp } from "../../lib/useGithubAccountApp";
import type { OnboardingProjectCandidate } from "../../../shared/types";
import { prefetchOnboardingDiscovery } from "../onboarding/firstRunActions";
import { WelcomeCardHead } from "../projects/ProjectWelcomeSidePanels";
import { SetupSteps, type SetupStep } from "../projects/SetupSteps";
import { DaexRoundMark, ProviderLogo } from "../shared/ProviderLogos";
import { AppleGlyph, LinuxGlyph } from "../cloudLane/machineCard/CloudOsBadge";
import { requestAddProject } from "../../state/addProjectRequest";
import { useHomeFreePick, type HomeFreePick } from "./homeFreePick";

const ROWS = 3;

/** What every new account gets without paying. A press sets it up in the prompt box. */
const FREE: { pick: HomeFreePick; icon: ReactNode; name: string }[] = [
  { pick: "linux", icon: <LinuxGlyph size={24} />, name: "Linux computer" },
  { pick: "mac", icon: <AppleGlyph size={21} />, name: "Mac with iPhone" },
  { pick: "models", icon: <DaexRoundMark size={24} />, name: "AI models" },
];

/** One project the person already has: a repository, or a folder found on this computer. */
function CodeRow({ icon, name, meta, onOpen }: { icon: ReactNode; name: string; meta: ReactNode; onOpen: () => void }) {
  return (
    <div className="ade-welcome-row">
      <button type="button" className="ade-welcome-row-main" onClick={onOpen}>
        <span className="ade-welcome-row-icon" data-fallback="true">{icon}</span>
        <span className="ade-welcome-row-name"><span>{name}</span></span>
      </button>
      <span className="ade-home-code-meta">{meta}</span>
    </div>
  );
}

/**
 * The Projects card before it has a project: the repositories the person pushed to last, or on
 * desktop the folders their agents ran in last. With neither, what they can use for free.
 */
function YourCode({ web, onNew, onImport, onOpenFolder }: { web: boolean; onNew: () => void; onImport: () => void; onOpenFolder: () => void }) {
  const github = useGithubAccountApp();
  const { ask, computer } = useHomeFreePick();
  const { repositories } = useAccountGithubRepositories(github.connected);
  const [folders, setFolders] = useState<OnboardingProjectCandidate[]>([]);
  useEffect(() => {
    if (web) return;
    let alive = true;
    void prefetchOnboardingDiscovery()?.then((found) => { if (alive && found) setFolders(found.projects); }, () => undefined);
    return () => { alive = false; };
  }, [web]);
  const folderOf = (fullName: string) => folders.find((folder) => folder.repoLabel?.toLowerCase() === fullName.toLowerCase());
  const chats = (folder: OnboardingProjectCandidate) => (
    <>{folder.recentChatCount > 0 ? `${folder.recentChatCount} chats` : null}{folder.providers.map((id) => <ProviderLogo key={id} family={id} size={14} />)}</>
  );
  const rows = repositories.length > 0
    ? repositories.slice(0, ROWS).map((repo) => {
        const folder = folderOf(repo.fullName);
        return (
          <CodeRow
            key={repo.fullName}
            icon={<GithubLogo size={15} weight="fill" aria-hidden />}
            name={repo.name}
            meta={<>{folder ? chats(folder) : null}{relativeTimeCompact(repo.pushedAt)}</>}
            onOpen={folder ? onOpenFolder : () => requestAddProject("project-clone", repo.htmlUrl ?? `https://github.com/${repo.fullName}`)}
          />
        );
      })
    : folders.slice().sort((a, b) => (b.lastActiveAt ?? 0) - (a.lastActiveAt ?? 0)).slice(0, ROWS).map((folder) => (
        <CodeRow key={folder.rootPath} icon={<FolderSimple size={15} aria-hidden />} name={folder.name} meta={chats(folder)} onOpen={onOpenFolder} />
      ));
  if (!rows.length) {
    return (
      <section className="kit-card ade-home-card" aria-label="Free for you">
        <WelcomeCardHead icon={Gift} title="Free for you" action={web ? { label: "Add from GitHub", onClick: onImport } : { label: "Open folder", onClick: onOpenFolder }} />
        <div className="ade-home-code">
          {FREE.map((item) => (
            <button key={item.pick} type="button" className="ade-home-free-row" aria-pressed={item.pick === computer} onClick={() => ask(item.pick)}>
              <span className="ade-home-free-icon">{item.icon}</span>
              <span className="ade-home-free-name">{item.name}</span>
              <span className="ade-home-free-go" aria-hidden>{item.pick === computer ? <Check size={14} weight="bold" /> : <CaretRight size={12} />}</span>
            </button>
          ))}
        </div>
      </section>
    );
  }
  return (
    <section className="kit-card ade-home-card" aria-label="Projects">
      <WelcomeCardHead icon={FolderSimple} title="Pick up your code" action={{ label: "New project", onClick: onNew }} />
      <div className="ade-home-code">{rows}</div>
    </section>
  );
}

/**
 * Design preview only (`simpleHomePreview.ts`): the person's own code beside the
 * shipped setup checklist. The whole row is the button. On the web an AI plan signs in on
 * the computer the first project starts, so that step waits for it.
 */
export function SimpleHomeCards({ web, onNewProject, onImport, onOpenFolder, onStart, onOpenAgents, onAddPhone, onGetDesktopApp }: {
  web: boolean;
  onNewProject: () => void;
  onImport: () => void;
  onOpenFolder: () => void;
  onStart: () => void;
  onOpenAgents: () => void;
  onAddPhone: () => void;
  onGetDesktopApp: () => void;
}) {
  const row = (label: string, onClick: () => void) => (
    <button type="button" className="ade-home-check-row" onClick={onClick}>{label}</button>
  );
  const marks = (opens: boolean, ...icons: ReactNode[]) => (
    <span className="ade-home-check-marks" aria-hidden>{icons}{opens ? <CaretRight size={12} /> : null}</span>
  );
  const plan: SetupStep = {
    id: "plan",
    title: web ? "Use your own AI plan" : row("Use your own AI plan", onOpenAgents),
    state: "todo",
    hint: web ? "After your first project" : undefined,
    action: marks(!web, ...["claude", "codex", "copilot", "grok"].map((id) => <ProviderLogo key={id} family={id} size={16} />)),
  };
  const steps: SetupStep[] = [
    { id: "start", title: row("Start your first project", onStart), state: "todo", action: marks(true) },
    plan,
    web
      ? {
          id: "app",
          title: row(`Get ${BRAND.NAME} on your computer`, onGetDesktopApp),
          state: "todo",
          action: marks(true, <AppleLogo key="a" size={15} weight="fill" />, <WindowsLogo key="w" size={15} weight="fill" />, <LinuxLogo key="l" size={15} weight="fill" />),
        }
      : { id: "phone", title: row("Add your phone", onAddPhone), state: "todo", action: marks(true) },
  ];
  return (
    <div className="ade-home-simple-cards">
      <YourCode web={web} onNew={onNewProject} onImport={onImport} onOpenFolder={onOpenFolder} />
      <section className="kit-card ade-home-card" aria-label="Get started">
        <WelcomeCardHead icon={ListChecks} title="Get started">
          <span className="kit-card-head-count">0 of {steps.length}</span>
        </WelcomeCardHead>
        <div className="ade-home-checklist"><SetupSteps steps={steps} label="Get started" /></div>
      </section>
    </div>
  );
}
