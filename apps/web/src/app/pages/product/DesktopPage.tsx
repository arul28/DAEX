import type { ReactNode } from "react";
import { Link } from "react-router-dom";
import { ArrowRight, Bot, Check, Download, FileCode2, Gauge, GitBranch, GitPullRequest, MessagesSquare, Smartphone, Zap } from "lucide-react";
import { cn } from "../../../lib/cn";
import { useDocumentTitle } from "../../../lib/useDocumentTitle";
import { PLATFORM_NAMES, usePhone, usePlatform } from "../../../lib/usePlatform";
import { downloadCtaFor, OpenWebButton } from "../../../components/dx/ctas";
import { useInstallDialog } from "../../../components/install/InstallDialogProvider";
import { Container } from "../../../components/dx/Section";
import { Reveal } from "../../../components/dx/Reveal";
import { Scout } from "../../../components/dx/Scout";
import { LiveDemo } from "../../../components/home/LiveDemo";
import { AGENTS, ProviderMark } from "../../../components/home/providers";
import { AppleMark, LinuxMark, WindowsMark } from "../../../components/home/marks";
import { BRAND } from "../../../../../desktop/src/shared/brand";
import { CloudLink, POS, PRODUCT, R4 } from "./common";
import { Crop, ProductFinal, RiseHero, Shot, TabStage, Title, useMounted, type StageTab } from "./kit";

/**
 * /desktop: a tour of the app. The real app rises out of the dusk (click
 * around in it), the three installers sit on the sky under it, then one
 * pinned stage walks through every area of the window, and a grid of real
 * screens sends you to the page that shows each part in depth.
 */

const OSES = [
  { id: "mac" as const, name: "macOS", note: "Apple silicon and Intel", kind: ".dmg installer", Mark: AppleMark },
  { id: "windows" as const, name: "Windows", note: "Windows 10 and 11, x64", kind: ".exe installer", Mark: WindowsMark },
  { id: "linux" as const, name: "Linux", note: "x64 and arm64", kind: "AppImage and .deb", Mark: LinuxMark },
];

const MARKS = { mac: AppleMark, windows: WindowsMark, linux: LinuxMark };

/**
 * The page's download button. On a computer it names that computer's system;
 * a phone cannot run the desktop app, so there it shows the three systems and
 * opens the dialog that sends the link to a computer.
 */
function DesktopDownloadButton({ className }: { className?: string }) {
  const { openInstall, openPhone } = useInstallDialog();
  const platform = usePlatform();
  const phone = usePhone();
  const Mark = MARKS[platform];
  return (
    <button
      type="button"
      onClick={() => (phone ? openPhone(phone) : openInstall(platform))}
      data-ade-analytics-cta={downloadCtaFor(platform, phone)}
      data-ade-analytics-position={POS}
      className={cn("dx-btn dx-btn-violet", className)}
    >
      {phone ? <Download className="h-4 w-4" /> : <Mark className="h-[15px] w-[15px]" />}
      Download free
      <span className="dx-btn-os">
        {phone ? (
          <span className="flex items-center gap-1.5" aria-label="Mac, Windows and Linux">
            <AppleMark className="h-3 w-3" />
            <WindowsMark className="h-3 w-3" />
            <LinuxMark className="h-3 w-3" />
          </span>
        ) : (
          PLATFORM_NAMES[platform]
        )}
      </span>
    </button>
  );
}

/** The three installers, the visitor's own system first in light. Each opens the install dialog (the phone dialog on a phone). Phones get one compact row each. */
function OsDownloads() {
  const { openInstall, openPhone } = useInstallDialog();
  const phone = usePhone();
  const platform = usePlatform();
  return (
    <Container>
      <ul className="grid grid-cols-1 gap-2.5 sm:grid-cols-3 sm:gap-4">
        {OSES.map(({ id, name, note, kind, Mark }, i) => {
          const mine = !phone && id === platform;
          return (
            <li key={id}>
              <Reveal delay={i * 90}>
                <button
                  type="button"
                  onClick={() => (phone ? openPhone(phone) : openInstall(id))}
                  data-ade-analytics-cta={downloadCtaFor(id, phone)}
                  data-ade-analytics-position={POS}
                  className={cn(
                    "group relative flex w-full items-center gap-4 rounded-[20px] p-3.5 text-left backdrop-blur-md transition-[background-color,transform,box-shadow] duration-300 hover:-translate-y-0.5 sm:flex-col sm:items-start sm:gap-5 sm:rounded-[22px] sm:p-6",
                    mine
                      ? "bg-[linear-gradient(160deg,rgba(124,92,255,0.34),rgba(124,92,255,0.12))] shadow-[0_0_0_1.5px_rgba(201,184,255,0.55),0_30px_60px_-30px_rgba(124,92,255,0.9)]"
                      : "bg-white/[0.06] ring-1 ring-white/[0.12] hover:bg-white/[0.1] hover:shadow-[0_30px_60px_-30px_rgba(124,92,255,0.8)]",
                  )}
                >
                  <span className="flex shrink-0 items-center justify-between gap-3 sm:w-full">
                    <span
                      className={cn(
                        "grid h-12 w-12 shrink-0 place-items-center rounded-[14px] ring-1 sm:h-14 sm:w-14 sm:rounded-[16px]",
                        mine ? "bg-white/[0.14] text-white ring-white/[0.24]" : "bg-white/[0.08] text-white/90 ring-white/[0.12]",
                      )}
                    >
                      <Mark className="h-6 w-6" />
                    </span>
                    {mine && (
                      <span className="hidden items-center gap-1.5 rounded-full bg-white/[0.14] px-3 py-1 text-[13px] font-semibold text-white sm:inline-flex">
                        <Check className="h-3.5 w-3.5 text-[color:var(--dx-lilac)]" /> This computer
                      </span>
                    )}
                  </span>
                  <span className="block min-w-0 flex-1">
                    <span className="block text-[19px] font-semibold tracking-[-0.02em] text-white sm:text-[22px]">{name}</span>
                    <span className="block truncate text-[14px] text-white/65 sm:text-[14.5px]">{note}</span>
                    <span className="mt-0.5 hidden text-[13.5px] text-white/50 sm:block">{kind}</span>
                  </span>
                  <span
                    className={cn(
                      "inline-flex h-10 shrink-0 items-center gap-2 rounded-full px-4 text-[14px] font-semibold text-white transition-colors sm:w-full sm:justify-center",
                      mine ? "bg-[color:var(--dx-violet)] group-hover:bg-[color:var(--dx-violet-2)]" : "bg-white/[0.1] ring-1 ring-white/[0.16] group-hover:bg-white/[0.18]",
                    )}
                  >
                    <Download className="h-4 w-4" /> <span className="max-sm:sr-only">Download</span>
                  </span>
                </button>
              </Reveal>
            </li>
          );
        })}
      </ul>
    </Container>
  );
}

/** Phone crops: one panel of each window, large enough to read at 393 px. */
const PHONE = "/images/redesign/phone";
const crop = (name: string, w: number, h: number) => ({ src: `${PHONE}/desktop-${name}.webp`, w, h });

const shot = (src: string, alt: string, phone: ReturnType<typeof crop>) => (
  <Shot src={src} w={2400} h={1499} alt={alt} phone={phone} sizes="(min-width: 1280px) 1180px, 94vw" className="h-full w-full rounded-none object-cover object-top" />
);

const TABS: StageTab[] = [
  {
    id: "chats",
    label: "Chats",
    icon: MessagesSquare,
    title: "Many agents in one chat.",
    line: "Give each part of a job to a different model.",
    media: shot(`${PRODUCT}/desk-chat-tax.webp`, "A chat in DAEX: updating the receipt's tax label to follow USD, EUR and JPY store currencies with 14 passing tests", crop("chat-tax", 980, 771)),
  },
  {
    id: "lanes",
    label: "Lanes",
    icon: GitBranch,
    title: "Every task in its own lane.",
    line: "Its branch, its checks and its chats together.",
    media: shot(`${PRODUCT}/lane-clean.webp`, "The workflow-pane lane in DAEX: 4 ahead of main, pull request #1811 with all 36 checks passed, approved by acme-labs, and its changed files", crop("lane", 920, 1250)),
  },
  {
    id: "prs",
    label: "Pull requests",
    icon: GitPullRequest,
    title: "Every check and review, here.",
    line: "Conflicts show before you merge, not after.",
    media: shot(`${PRODUCT}/desk-pr.webp`, "Pull request #1301 in DAEX: one check fails, changes are requested and it conflicts with main, with a button to resolve the conflicts", crop("pr", 1060, 658)),
  },
  {
    id: "files",
    label: "Files",
    icon: FileCode2,
    title: "A full editor, with a diff for every change.",
    line: "Review and edit every file in the lane.",
    media: shot(`${PRODUCT}/desk-files.webp`, "The Files tab in DAEX showing the repository tree and README preview", crop("files", 920, 1080)),
  },
  {
    id: "tools",
    label: "Tools",
    icon: Smartphone,
    title: "Simulators, screens, a terminal and a browser.",
    line: "Beside the chat.",
    media: shot(`${PRODUCT}/desk-tools.webp`, "The Tools pane in DAEX: a live iPhone simulator running the demo shop app beside the chat that built it", crop("tools-sim", 888, 1343)),
  },
  {
    id: "scouts",
    label: "Scouts",
    icon: Bot,
    title: "Agents that keep watch.",
    line: "Give a scout a job and it reports what matters.",
    media: shot(`${R4}/scout-research.webp`, "The Scouts tab in DAEX: scouts at work, with what each one is doing and what needs you", crop("scout", 1060, 1568)),
  },
  {
    id: "automations",
    label: "Automations",
    icon: Zap,
    title: "Work that starts itself.",
    line: "On a schedule, or when a PR or issue changes.",
    media: shot(`${R4}/automations.webp`, "The automation builder in DAEX: a PR follow-up thread runs an agent when a pull request updates, and merged lanes are cleaned up", crop("automations", 680, 600)),
  },
  {
    id: "usage",
    label: "Usage",
    icon: Gauge,
    title: "See what you use.",
    line: "Tokens, chats and spend on every computer.",
    media: shot(`${PRODUCT}/desk-usage-wide.webp`, "Usage in DAEX settings: estimated cost, tokens, sessions, cached input, lines changed and pull requests across all machines", crop("usage-v2", 900, 1133)),
  },
];

type Deep = { to: string; title: string; line: string; tint: string; media: ReactNode };

const img = (src: string, w: number, h: number, alt: string, className: string) => <img src={src} width={w} height={h} loading="lazy" decoding="async" alt={alt} className={className} />;

/** Every part with a page of its own, each shown by a real screen of it, so a visitor knows where to go next. */
function DeepGrid() {
  const mounted = useMounted();
  const tiles: Deep[] = [
    {
      to: "/prs",
      title: "From chat to merged PR",
      line: "Lanes, checks, reviews and merges.",
      tint: "dxp-tint-violet",
      media: <div className="flex h-full items-center justify-center p-[7%]">{img(`${PHONE}/prs-merge.webp`, 1026, 476, "Pull request #1811 in DAEX: up to date, checks pass, ready to merge", "block h-auto w-full rounded-[12px] shadow-[0_30px_60px_-24px_rgba(4,2,14,0.85)]")}</div>,
    },
    {
      to: "/testing",
      title: "Agents test your app",
      line: "Real browsers, simulators and proof.",
      tint: "dxp-tint-rose",
      media: (
        <Crop w={1440} h={864} box={[895, 160, 520, 440]} className="h-full">
          {img(`${R4}/testing-iphone-poster.webp`, 1440, 864, "An agent testing a recipe app on an iPhone Duo simulator in DAEX Cloud, unfolded", "block h-auto w-full")}
        </Crop>
      ),
    },
    {
      to: "/cloud",
      title: "Cloud computers",
      line: "Linux and macOS that keep working.",
      tint: "dxp-tint-blue",
      media: (
        <div className="flex h-full items-center justify-center p-[6%]">
          <div className="w-full overflow-hidden rounded-[12px] shadow-[0_30px_60px_-24px_rgba(4,2,14,0.85)]">
            {img(`${PHONE}/desktop-cloud-tile.webp`, 840, 730, "Xcode and the iPhone 18 Pro simulator running on a cloud Mac in DAEX", "block h-auto w-full")}
          </div>
        </div>
      ),
    },
    {
      to: "/scouts",
      title: "Scouts",
      line: "Agents with a job and a clock.",
      tint: "dxp-tint-dusk",
      media: (
        <div className="flex h-full flex-col justify-between px-[7%] pb-[6%] pt-[8%]">
          <div className="mx-auto flex w-full max-w-[92%] items-center gap-2.5 rounded-[14px] bg-white/[0.08] px-3 py-2 text-[12.5px] text-white/90 ring-1 ring-white/[0.12] backdrop-blur-md">
            <span className="h-2 w-2 shrink-0 rounded-full bg-[#4ade80]" />
            <span className="truncate font-semibold">Release Scout</span>
            <span className="ml-auto shrink-0 text-white/60">Build 812 ready</span>
          </div>
          <div className="flex items-end justify-center gap-[2%]">
            {(["owl", "fox", "penguin"] as const).map((animal, i) => (
              <Scout key={animal} animal={animal} size={i === 1 ? 136 : 96} play={mounted} state={i === 1 ? "done" : "idle"} className="drop-shadow-[0_20px_30px_rgba(4,2,14,0.55)]" />
            ))}
          </div>
        </div>
      ),
    },
    {
      to: "/ios",
      title: "DAEX for iPhone",
      line: "Every chat, approval and merge.",
      tint: "dxp-tint-violet",
      media: (
        <div className="relative flex h-full items-start justify-center pt-[8%] [mask-image:linear-gradient(180deg,black_82%,transparent)]">
          {img("/images/hero-v2/phone.webp", 588, 1270, "The Work tab in the DAEX iPhone app", "block h-auto w-[46%] rounded-[22px] shadow-[0_30px_60px_-24px_rgba(4,2,14,0.85)] ring-1 ring-white/10")}
        </div>
      ),
    },
    {
      to: "/models",
      title: "Every agent",
      line: `${AGENTS.length} agents, 200+ model providers.`,
      tint: "dxp-tint-blue",
      media: (
        <ul className="grid h-full grid-cols-4 content-center gap-[5%] p-[10%]">
          {mounted &&
            AGENTS.slice(0, 8).map((agent) => (
              <li key={agent.id} className="grid aspect-square place-items-center rounded-[18px] bg-white/[0.1] ring-1 ring-white/[0.12] backdrop-blur-md">
                <ProviderMark provider={agent} className="h-[42%] w-[42%]" />
              </li>
            ))}
        </ul>
      ),
    },
  ];
  return (
    <section className="dx-sheet dx-sheet-char dx-dark relative">
      <div aria-hidden className="dx-sheet-bg">
        <img src="/images/redesign/mist-dark.webp" alt="" loading="lazy" decoding="async" className="absolute inset-x-0 bottom-0 h-[60%] w-full object-cover opacity-70" />
        <div className="absolute inset-0 bg-[linear-gradient(180deg,#110f1a_0%,rgba(17,15,26,0.7)_45%,rgba(17,15,26,0.35)_100%)]" />
      </div>
      <Container className="relative py-[clamp(64px,8vw,112px)]">
        <Title lines={["Every part,", "in depth."]} line={<span>Each one has its own page. Pick one to see it work.</span>} dark />
        <ul className="mt-10 grid grid-cols-1 gap-x-5 gap-y-8 sm:grid-cols-2 lg:grid-cols-3 md:mt-12">
          {tiles.map((tile, i) => (
            <li key={tile.to}>
              <Reveal delay={(i % 3) * 100}>
                <Link to={tile.to} className="group block">
                  <div className={cn("relative aspect-[1.32] overflow-hidden rounded-[22px] transition-transform duration-500 group-hover:-translate-y-1", tile.tint)}>{tile.media}</div>
                  <p className="mt-3.5 flex items-center gap-3 px-1">
                    <span className="min-w-0">
                      <span className="block text-[18px] font-semibold tracking-[-0.02em] text-white">{tile.title}</span>
                      <span className="block text-[15px] text-white/65">{tile.line}</span>
                    </span>
                    <ArrowRight className="ml-auto h-5 w-5 shrink-0 text-[color:var(--dx-lilac)] transition-transform group-hover:translate-x-1" />
                  </p>
                </Link>
              </Reveal>
            </li>
          ))}
        </ul>
      </Container>
    </section>
  );
}

export function DesktopPage() {
  useDocumentTitle(`${BRAND.NAME} for Mac, Windows and Linux`);
  return (
    <div className="overflow-x-clip pb-[clamp(6px,0.9vw,14px)]">
      <RiseHero
        title={["One app.", "Every agent you use."]}
        lead={
          <>
            <span>For Mac, Windows and Linux.</span>
            <span>
              <span className="dx-free">Free</span> on your own computers.
            </span>
          </>
        }
        ctas={
          <>
            <DesktopDownloadButton />
            <OpenWebButton position={POS} tone="glass" />
          </>
        }
        note={<span className="hidden md:inline">Below is the real app, running in your browser. Click around.</span>}
        media={
          <>
            <div className="dxp-demo-wrap hidden md:block">
              <LiveDemo poster="/images/home/demo-poster.jpg" className="border-0 shadow-[0_60px_120px_-40px_rgba(4,2,14,0.95),0_0_90px_-30px_rgba(124,92,255,0.65)]" />
            </div>
            <div className="overflow-hidden rounded-[16px] bg-[#111018] shadow-[0_0_0_1px_rgba(255,255,255,0.12),0_40px_80px_-30px_rgba(4,2,14,0.9)] md:hidden">
              <img
                src={`${PHONE}/desktop-chat-tax.webp`}
                width={980}
                height={771}
                loading="eager"
                decoding="async"
                alt="A real DAEX desktop chat fixing the receipt tax label with 14 passing tests"
                className="block h-auto w-full"
              />
            </div>
          </>
        }
        below={<OsDownloads />}
      />
      <TabStage id="tour" tone="paper" title={["Everything", "in one window"]} tabs={TABS} step={50} />
      <DeepGrid />
      <ProductFinal title={["Download DAEX.", "Start in a minute."]} primary={<DesktopDownloadButton />} secondary={<OpenWebButton position={POS} tone="glass" />} link={<CloudLink />} />
    </div>
  );
}
