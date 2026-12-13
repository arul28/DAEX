import { GitMerge, GitBranch, Zap } from "lucide-react";
import { useDocumentTitle } from "../../../lib/useDocumentTitle";
import { DownloadCtas, DownloadFinal, PHONE, PRODUCT, R4, WALL } from "./common";
import { Crop, Fit, PinnedRail, RiseHero, Shot, TabStage, type RailCard, type StageTab } from "./kit";

/**
 * /prs: from chat to merged PR, using real full-window DAEX captures across
 * hero, lanes, checks, automations, issues, conflicts, and connected tools.
 */

function HeroMedia() {
  return (
    <div className="overflow-hidden rounded-[clamp(14px,1.5vw,22px)] bg-[#111018] shadow-[inset_0_1px_0_rgba(255,255,255,0.12),0_0_0_1px_rgba(184,158,255,0.22),0_50px_100px_-36px_rgba(4,2,14,0.95)]">
      <div className="hidden md:block">
        <Shot
          src={`${R4}/pr-merge.webp`}
          w={2400}
          h={1499}
          eager
          sizes="(min-width: 1280px) 1080px, 94vw"
          alt="Pull request #1811 in DAEX: approved, 36 checks passing, ready to merge"
          className="rounded-none"
        />
      </div>
      <div className="md:hidden">
        <Crop w={848} h={1413} box={[0, 0, 848, 920]}>
          <img
            src={`${PHONE}/prs-hero-overview.webp`}
            width={848}
            height={1413}
            loading="eager"
            decoding="async"
            alt="Pull request #1811 in DAEX: workflow pane shows each agent live, with why and what changed"
            className="block h-auto w-full"
          />
        </Crop>
      </div>
    </div>
  );
}

const win = (src: string, alt: string, phone: { src: string; w: number; h: number }) => (
  <Shot src={src} w={2400} h={1500} alt={alt} phone={phone} sizes="(min-width: 1280px) 1180px, 94vw" className="h-full w-full rounded-none object-cover object-top" />
);

const STEPS: StageTab[] = [
  {
    id: "parallel",
    label: "Work in parallel",
    icon: GitBranch,
    title: "Every task in its own lane.",
    line: "Worktree, branch or main: you pick.",
    media: win(`${PRODUCT}/lane-clean.webp`, "Lanes in DAEX: workflow-pane with pull request #1811, 36 checks passed, approved by acme-labs, and changed files", { src: `${PHONE}/desktop-lane.webp`, w: 920, h: 1250 }),
  },
  {
    id: "review",
    label: "Review and merge",
    icon: GitMerge,
    title: "Checks, reviews and merge.",
    line: "All 36 checks at a glance, no GitHub tab.",
    media: win(`${PRODUCT}/pr-checks-clean.webp`, "Pull request #1811 in DAEX on its Checks List tab: 36 of 36 checks passed, beside the list of open pull requests", { src: `${PHONE}/prs-checks-v2.webp`, w: 960, h: 683 }),
  },
  {
    id: "automate",
    label: "Automate the rest",
    icon: Zap,
    title: "Agents run on their own.",
    line: "On a schedule, or when a PR or issue changes.",
    media: win(`${R4}/automations.webp`, "The automation builder in DAEX: a PR follow-up thread runs an agent when a pull request updates, and merged lanes are cleaned up", { src: `${PHONE}/automations-phone.webp`, w: 668, h: 584 }),
  },
];

const fit = "block h-auto max-h-full w-auto max-w-full object-contain rounded-[clamp(10px,1.1vw,14px)] shadow-[0_30px_60px_-24px_rgba(4,2,14,0.85)] ring-1 ring-white/[0.08]";

const RAIL: RailCard[] = [
  {
    id: "issues",
    tint: "blue",
    title: "Start from an issue.",
    line: "Launch an agent on any Linear issue, in its own lane.",
    media: <Shot src="/images/redesign/cap/linear-issues.webp" w={2400} h={1375} phone={{ src: `${PHONE}/prs-issue.webp`, w: 820, h: 1220 }} sizes="(min-width: 1024px) 1080px, 84vw" alt="Linear issues in DAEX: an urgent crash in triage, with Launch agent and Lane only" className={fit} />,
  },
  {
    id: "conflicts",
    tint: "rose",
    title: "Conflicts show first.",
    line: "See what blocks a merge before you click it.",
    media: (
      <Fit aspect={1.61} className="overflow-hidden rounded-[clamp(10px,1.1vw,14px)] bg-[#111015] shadow-[0_30px_60px_-24px_rgba(4,2,14,0.85)] ring-1 ring-white/[0.08]">
        <img
          src={`${PHONE}/desktop-pr.webp`}
          width={1060}
          height={658}
          loading="lazy"
          decoding="async"
          alt="Pull request #1301 in DAEX: Conflicts with main dialog showing 12 behind, 1 failing check, changes requested, and Resolve conflicts"
          className="block h-auto w-full"
        />
      </Fit>
    ),
  },
  {
    id: "apps",
    tint: "dusk",
    title: "Your tools, connected.",
    line: "GitHub, Linear, Slack and more.",
    media: (
      <>
        <Fit aspect={1.48} className="hidden overflow-hidden rounded-[clamp(10px,1.1vw,14px)] bg-[#111015] shadow-[0_30px_60px_-24px_rgba(4,2,14,0.85)] ring-1 ring-white/[0.08] md:block">
          <Crop w={1600} h={1120} box={[0, 0, 1600, 1080]}>
            <img src={`${WALL}/integrations.webp`} width={1600} height={1120} loading="lazy" decoding="async" alt="Integrations in DAEX: GitHub, Linear, Gmail and Slack connected, with Google Calendar, Drive, Outlook and Teams one click away" className="block h-auto w-full" />
          </Crop>
        </Fit>
        <img src={`${PHONE}/prs-apps.webp`} width={800} height={680} loading="lazy" decoding="async" alt="Integrations in DAEX: GitHub and Gmail connected, with Google Drive, Teams and Discord one click away" className={`${fit} md:hidden`} />
      </>
    ),
  },
];

export function PrsPage() {
  useDocumentTitle("From chat to merged PR");
  return (
    <div className="overflow-x-clip pb-[clamp(6px,0.9vw,14px)]">
      <RiseHero
        title={["From chat", "to merged PR"]}
        lead={
          <>
            <span>Branches, checks, reviews and merges in one place.</span>
            <span>Agents fix what fails.</span>
          </>
        }
        ctas={<DownloadCtas />}
        mediaClass="w-[min(1080px,calc(100vw-40px))]"
        media={<HeroMedia />}
      />
      <TabStage id="steps" tone="char" title={["Three steps,", "one app"]} line="Lanes, checks and automations." tabs={STEPS} step={52} />
      <PinnedRail id="around" tone="paper" phoneAspect={0.85} className="dxp-tint-lilac" title={["Around", "every PR"]} line="From the issue to the merge, without leaving DAEX." cards={RAIL} />
      <DownloadFinal title={["From chat to merged PR,", "in one app."]} />
    </div>
  );
}
