import { useEffect, useRef, useState, type ComponentType, type ReactNode } from "react";
import { Link } from "react-router-dom";
import {
  ArrowRight,
  BellRing,
  Boxes,
  CalendarClock,
  Check,
  ChevronDown,
  Clapperboard,
  Columns3,
  FileText,
  FolderTree,
  Gauge,
  Globe,
  Import,
  KeyRound,
  LayoutDashboard,
  LayoutGrid,
  Link2,
  ListTodo,
  MessageSquareQuote,
  MessagesSquare,
  Mic,
  Monitor,
  Moon,
  Palette,
  PanelRight,
  Plug,
  Radar,
  Repeat2,
  RotateCcw,
  Scale,
  Search,
  Server,
  Share2,
  Smartphone,
  Sparkles,
  SquareTerminal,
} from "lucide-react";
import { cn } from "../../lib/cn";
import { MARKETING_FEATURES } from "../../lib/marketingAnalytics";
import { ProviderMark, providerById } from "./providers";
import { BRAND } from "../../../../desktop/src/shared/brand";
import { Container, Sheet } from "../dx/Section";
import { ProofPlayer } from "../dx/ProofPlayer";

const GRID = "grid grid-flow-dense grid-cols-2 gap-3 sm:auto-rows-[150px] md:grid-cols-4 lg:auto-rows-[170px] lg:grid-cols-6";

type Icon = ComponentType<{ className?: string }>;
type Span = "1x1" | "2x1" | "1x2" | "2x2" | "3x2" | "2x3" | "3x3" | "4x2";

const SPAN: Record<Span, string> = {
  "1x1": "col-span-1 row-span-1",
  "2x1": "col-span-2 row-span-1",
  "1x2": "col-span-1 row-span-2",
  "2x2": "col-span-2 row-span-2",
  "3x2": "col-span-2 row-span-2 lg:col-span-3",
  "2x3": "col-span-2 row-span-2 lg:row-span-3",
  "3x3": "col-span-2 row-span-2 md:col-span-4 md:row-span-3 lg:col-span-3",
  "4x2": "col-span-2 row-span-2 md:col-span-4",
};

function Tile({ span = "1x1", className, children }: { span?: Span; className?: string; children: ReactNode }) {
  return (
    <div
      className={cn(
        "dx-glide group relative overflow-hidden rounded-[26px] bg-[linear-gradient(180deg,#1d1a2b,#14111e)]",
        "shadow-[inset_0_1px_0_rgba(255,255,255,0.07),0_30px_60px_-40px_rgba(0,0,0,0.8)] transition-[translate,box-shadow] duration-500 [transition-timing-function:var(--dx-ease)] hover:-translate-y-0.5 hover:shadow-[inset_0_1px_0_rgba(255,255,255,0.1),0_30px_70px_-34px_rgba(109,74,255,0.45)]",
        SPAN[span],
        className,
      )}
    >
      {children}
    </div>
  );
}

/**
 * A large feature tile backed by a real DAEX screenshot, optionally linking
 * straight to its dedicated product page. Zero fake chrome or coded mock UI.
 */
function ScreenTile({
  span,
  icon: I,
  tint,
  title,
  body,
  src,
  alt,
  detail,
  glow,
  to,
  linkLabel,
  contain,
  className,
}: {
  span: Span;
  icon: Icon;
  tint: string;
  title: string;
  body: string;
  src: string;
  alt: string;
  detail?: string;
  glow: string;
  to?: string;
  linkLabel?: string;
  contain?: boolean;
  className?: string;
}) {
  return (
    <Tile span={span} className={cn("flex flex-col", className)}>
      <div className="pointer-events-none absolute inset-0" style={{ background: `radial-gradient(120% 90% at 100% 100%, ${glow}, transparent 62%)` }} />
      <div className="relative z-10 p-6 pb-4 sm:p-7 sm:pb-4">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <I className={cn("h-5 w-5", tint)} />
            <span className="text-[13.5px] font-medium text-white/75">{title}</span>
          </div>
          {to && (
            <Link to={to} className="inline-flex items-center gap-1 text-[13px] font-semibold text-[color:var(--dx-lilac)] transition-colors hover:text-white">
              {linkLabel ?? "Explore"} <ArrowRight className="h-3.5 w-3.5" />
            </Link>
          )}
        </div>
        <div className="dx-balance mt-2 text-[clamp(18px,1.5vw,22px)] font-semibold leading-[1.2] tracking-[-0.015em] text-white">{body}</div>
        {detail && <div className="mt-2 max-w-[520px] text-[14px] leading-snug text-white/60">{detail}</div>}
      </div>
      <div className="relative mx-5 mt-auto min-h-[160px] flex-1 sm:mx-6">
        <div
          className={cn(
            "dx-wall-fade absolute inset-0 overflow-hidden rounded-t-[14px] bg-[#111018] ring-1 ring-white/[0.08] shadow-[0_-24px_60px_rgba(0,0,0,0.55)] transition-transform duration-700 ease-out group-hover:-translate-y-1",
            contain && "flex items-start justify-center p-3",
          )}
        >
          <img
            src={src}
            alt={alt}
            loading="lazy"
            decoding="async"
            width={1600}
            height={1000}
            className={contain ? "block h-auto w-full object-contain" : "block h-auto w-full object-cover object-top"}
          />
        </div>
      </div>
    </Tile>
  );
}

/** A small tile: an icon (or subtle graphic), a short name, one line. */
function Small({ span = "1x1", icon: I, title, body, tint, className, art, mounted = true }: { span?: Span; icon: Icon; title: string; body: string; tint: string; className?: string; art?: ReactNode; mounted?: boolean }) {
  return (
    <Tile span={span} className={cn("flex min-h-[156px] flex-col justify-between p-5 sm:min-h-0 sm:p-6", className)}>
      {art ?? (mounted ? <I className={cn("h-7 w-7", tint)} /> : <span className="h-7 w-7" aria-hidden />)}
      <div>
        <div className="text-[17px] font-semibold leading-tight text-white">{title}</div>
        <div className="dx-balance mt-1 text-[14px] leading-snug text-white/75">{body}</div>
      </div>
    </Tile>
  );
}

/** Built-in local or cloud sims: full uncropped 1440x864 auto-playing real simulator recording. */
function SimsTile({ mounted }: { mounted: boolean }) {
  return (
    <Tile span="3x3" className="flex flex-col">
      <div className="pointer-events-none absolute inset-0 bg-[radial-gradient(120%_90%_at_100%_100%,rgba(124,92,255,0.28),transparent_62%)]" />
      <div className="relative z-10 p-6 pb-3 sm:p-7 sm:pb-4">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            {mounted ? <Smartphone className="h-5 w-5 text-sky-300" /> : <span className="h-5 w-5" aria-hidden />}
            <span className="text-[13.5px] font-medium text-white/75">Built-in local or cloud sims</span>
          </div>
          <Link to="/testing" className="inline-flex items-center gap-1 text-[13px] font-semibold text-[color:var(--dx-lilac)] transition-colors hover:text-white">
            Agent testing <ArrowRight className="h-3.5 w-3.5" />
          </Link>
        </div>
        <div className="dx-balance mt-2 text-[clamp(18px,1.5vw,22px)] font-semibold leading-[1.2] tracking-[-0.015em] text-white">
          Agents drive real iOS &amp; Android simulators and attach proof.
        </div>
      </div>
      <div className="relative z-10 mt-auto px-5 pb-5 sm:px-6 sm:pb-6">
        <ProofPlayer compact />
      </div>
    </Tile>
  );
}

/**
 * Apple-style dark bento wall of real 140% DAEX app screenshots + full
 * uncropped simulator recording + `"See every feature"` expander.
 */
export function FeatureWall({ lead }: { lead?: ReactNode }) {
  const [showAll, setShowAll] = useState(false);
  const grid = useRef<HTMLDivElement>(null);
  // Dense auto-placement changes the left/right order at every breakpoint.
  useEffect(() => {
    const wall = grid.current;
    if (!wall) return;
    const observer = new ResizeObserver(() => {
      const middle = wall.clientWidth / 2;
      const tiles = Array.from(wall.children) as HTMLElement[];
      const centers = tiles.map((tile) => tile.offsetLeft + tile.offsetWidth / 2);
      tiles.forEach((tile, i) => {
        const offset = centers[i]! - middle;
        tile.dataset.from = Math.abs(offset) < 2 ? "center" : offset < 0 ? "left" : "right";
      });
    });
    observer.observe(wall);
    return () => observer.disconnect();
  }, [showAll]);
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  return (
    <Sheet tone="char" id="features">
      {lead}
      <Container className={cn("pb-[clamp(44px,4.8vw,68px)]", lead ? "pt-6 md:pt-8" : "pt-[clamp(72px,9vw,120px)]")}>
        {lead && <div aria-hidden className="mb-8 h-px w-full bg-white/[0.08]" />}

        <div id="dx-wall-grid" ref={grid} className={cn("relative", GRID)}>
          <SimsTile mounted={mounted} />

          <ScreenTile
            span="3x2"
            icon={FolderTree}
            tint="text-indigo-300"
            title="File review"
            body="Browse, edit and review every change in your lane."
            src="/images/redesign/product/desk-files.webp"
            alt={`${BRAND.NAME} Files tab showing the repository tree, README preview and lane file review`}
            glow="rgba(129,140,248,0.22)"
            to="/desktop#tour"
            linkLabel="Desktop tour"
          />

          <Small icon={KeyRound} title="Passwords" body="Agents sign in with 2FA. They never see the secret." tint="text-amber-300" art={<PasswordArt mounted={mounted} />} mounted={mounted} />
          <Small icon={Repeat2} title="Hand off" body="Move any chat to another model mid-task." tint="text-pink-300" art={<HandOffArt mounted={mounted} />} mounted={mounted} />
          <Tile span="1x1" className="col-span-2 flex flex-col justify-between p-5 text-left sm:p-6 md:col-span-1">
            <div className="flex items-center justify-between gap-2">
              <span className="text-[44px] font-semibold leading-none tracking-[-0.05em] text-white sm:text-[48px]">200+</span>
            </div>
            <div>
              <ModelMarks mounted={mounted} />
              <div className="dx-balance mt-2 text-[14px] leading-snug text-white/75">model providers, one app</div>
            </div>
          </Tile>

          <ScreenTile
            span="3x2"
            icon={Boxes}
            tint="text-violet-300"
            title="Providers & accounts"
            body="Every agent provider, synced across your machines."
            src="/images/home/wall/providers.webp"
            alt={`${BRAND.NAME} Providers settings showing Claude Code, Codex CLI, Cursor, Droid, GitHub Copilot, OpenCode and more synced across machines`}
            glow="rgba(167,139,250,0.22)"
            to="/models"
            linkLabel="All 13 agents"
          />

          {/* The iconic violet center tile */}
          <Tile span="2x2" className="flex flex-col items-center justify-center gap-5 bg-[radial-gradient(120%_120%_at_0%_0%,rgba(109,74,255,0.6),rgba(109,74,255,0.14)_55%,#14111f_100%)] pb-6 pt-8 text-center">
            <BuiltIn mounted={mounted} />
            <div className="px-6">
              <h2 className="text-[clamp(30px,3vw,44px)] font-semibold leading-[1.02] tracking-[-0.03em] text-white">
                Everything else,
                <br />
                built in.
              </h2>
              <div className="mt-3 text-[14.5px] text-white/85">No plugins to find. It ships with {BRAND.NAME}.</div>
            </div>
          </Tile>

          <Tile span="1x2" className="col-span-2 flex flex-col justify-between p-5 sm:p-6 md:col-span-2 lg:col-span-1">
            <div className="flex items-center gap-2">
              {mounted ? <Clapperboard className="h-5 w-5 text-violet-300" /> : <span className="h-5 w-5" aria-hidden />}
              <span className="text-[13.5px] font-medium text-white/75">Proof</span>
            </div>
            <div className="mt-3 overflow-hidden rounded-[12px] bg-[#0e0c18] ring-1 ring-white/[0.1]">
              <img
                src="/images/redesign/r4/home-proof-checkout.webp"
                width={720}
                height={409}
                loading="lazy"
                decoding="async"
                alt="Real checkout screenshot saved by an agent as proof: Order placed, paid $48.00"
                className="block h-auto w-full object-cover"
              />
            </div>
            <div className="mt-3">
              <div className="text-[16px] font-semibold leading-tight text-white">Saved proof</div>
              <div className="mt-1 text-[13.5px] leading-snug text-white/70">Attached to the PR automatically.</div>
            </div>
          </Tile>

          <ScreenTile
            span="3x2"
            icon={LayoutGrid}
            tint="text-cyan-300"
            title="Multi-model orchestration"
            body="Mention three models in one prompt. They work in parallel."
            src="/images/redesign/cap/turn.webp"
            alt="Real DAEX chat orchestrating GPT-6 Luna, Claude Haiku 5.5, and DeepSeek V4.1 Flash in parallel on one task"
            glow="rgba(103,232,249,0.18)"
            to="/models#one-chat"
            linkLabel="See orchestration"
            contain
          />

          <WideSmall icon={Mic} tint="text-rose-300" title="Voice" body="Dictate, or talk with an agent out loud." art={<VoiceArt />} mounted={mounted} />
          <WideSmall icon={RotateCcw} tint="text-emerald-300" title="Rewind files" body="Undo edits back to any message." art={<RewindArt mounted={mounted} />} mounted={mounted} />
        </div>

        {showAll ? (
          <div id="ade-all-features" className={cn(GRID, "mt-3")}>
            <PhoneTile />
            <ScreenTile
              span="3x3"
              icon={Plug}
              tint="text-sky-300"
              title="Integrations"
              body="Connect GitHub, Linear, Slack, Gmail and more."
              detail="Sign in once — every chat, Scout and automation across your computers can read issues, calendars, docs and messages."
              src="/images/home/wall/integrations.webp"
              alt={`${BRAND.NAME}'s Integrations view with GitHub, Linear, Gmail, Google Calendar, Slack, Discord and more`}
              glow="rgba(125,211,252,0.18)"
              to="/web"
              linkLabel="Web & sync"
            />
            <ScreenTile
              span="3x2"
              icon={Palette}
              tint="text-fuchsia-300"
              title="Themes and backgrounds"
              body="26 themes, or your own."
              src="/images/home/wall/themes.webp"
              alt={`${BRAND.NAME}'s appearance settings: themes and custom backgrounds over a live preview`}
              glow="rgba(240,171,252,0.16)"
            />

            <Small icon={Sparkles} title="Scenes" body="Live charts and views in the chat." tint="text-fuchsia-400" />
            <Small span="2x1" icon={PanelRight} title="Chat actions" body="Each chat's subagents, schedules, background tasks, sources and proof, in one pane." tint="text-sky-300" />

            <ScreenTile
              span="3x2"
              icon={MessageSquareQuote}
              tint="text-amber-300"
              title="Comments"
              body="Comment on any reply."
              src="/images/home/wall/comments.webp"
              alt="A comment on a highlighted line of an agent's reply, set to send with the next message"
              glow="rgba(252,211,77,0.16)"
            />
            <ScreenTile
              span="2x2"
              icon={Radar}
              tint="text-teal-300"
              title="Scouts"
              body="AI teammates that work 24/7."
              src="/images/home/wall/cto.webp"
              alt={`${BRAND.NAME} Scouts running persistent background helpers across projects`}
              glow="rgba(94,234,212,0.16)"
              to="/scouts"
              linkLabel="Scouts"
            />

            <Small span="2x1" icon={SquareTerminal} title={`${BRAND.CLI} CLI`} body="Agents and scripts drive every lane, chat and PR from the command line." tint="text-violet-300" />
            <Small icon={ListTodo} title="Issues" body="Linear, Jira and GitHub. Start work from any." tint="text-indigo-300" />

            <ScreenTile
              span="2x2"
              icon={Columns3}
              tint="text-lime-300"
              title="Board"
              body="Every chat on one board."
              src="/images/home/wall/board.webp"
              alt={`${BRAND.NAME}'s Work board with columns for chats that need you, are working, are waiting, and are done`}
              glow="rgba(190,242,100,0.14)"
            />
            <ScreenTile
              span="3x2"
              icon={Gauge}
              tint="text-orange-300"
              title="Usage"
              body="Limits and spend, every plan."
              src="/images/home/wall/spend.webp"
              alt={`${BRAND.NAME}'s usage page: cost, sessions and pull requests, and the rate limits left on Claude, Codex, Copilot, Grok and OpenCode`}
              glow="rgba(253,186,116,0.16)"
            />

            <ScreenTile
              span="3x2"
              icon={Moon}
              tint="text-indigo-300"
              title="Keep awake"
              body="Agents work with the lid closed."
              src="/images/home/wall/awake.webp"
              alt={`${BRAND.NAME}'s setting to keep the Mac awake: never, while I'm away, or even with the lid closed`}
              glow="rgba(165,180,252,0.16)"
            />
            <Small span="2x1" icon={Plug} title={`${BRAND.NAME} MCP`} body={`Let ChatGPT, Claude, Grok and other AI apps use ${BRAND.NAME} on your computer.`} tint="text-cyan-300" />
            <Small icon={Boxes} title="One MCP setup" body="Add a server once, every agent gets it." tint="text-cyan-400" />

            <Small span="2x1" icon={Globe} title="Web app" body="Control every machine and agent from a browser. It works like the desktop app." tint="text-blue-300" />
            <Small span="2x1" icon={Server} title="Headless brain" body={`Run ${BRAND.NAME} on a server with no screen. Sign in, and it joins your other machines.`} tint="text-slate-300" />
            <Small span="2x1" icon={Scale} title="Smart balance" body="Spreads chats across all your accounts, so one plan never runs dry first." tint="text-lime-400" />

            <Small icon={MessagesSquare} title="Side chats" body="Type /side to ask aside. The chat stays on track." tint="text-violet-300" />
            <Small icon={PanelRight} title="Agent cards" body="Approvals and questions look the same for every agent." tint="text-sky-300" />
            <Small icon={Radar} title="The notch" body="Chats drop out of the notch when they need you." tint="text-amber-300" />
            <Small icon={Smartphone} title="iPhone Duo" body="Run your app on the foldable, then drag the hinge." tint="text-pink-300" />
            <Small icon={FileText} title="Docs, sheets & decks" body="Word, Excel and PowerPoint open the way they look." tint="text-blue-300" />
            <Small icon={Share2} title="Shareable threads" body="Send a chat to a teammate as one link." tint="text-lime-300" />
            <Small icon={Globe} title="Browser streaming" body="Stream a browser from any of your computers." tint="text-cyan-300" />
            <Small icon={Sparkles} title="Free Models" body="Chat with no AI account or key. Ads pay for it." tint="text-yellow-300" />
            <Small icon={CalendarClock} title="Scheduled sends" body="Write now, send later." tint="text-yellow-300" />
            <Small icon={Search} title="Search" body="Find any chat, PR, commit or file." tint="text-slate-300" />
            <Small icon={Link2} title="Deep links" body="Link to any chat, file or PR." tint="text-violet-300" />
            <Small icon={BellRing} title="Notifications" body="Know when an agent needs you, on any device." tint="text-rose-300" />

            <Small span="2x1" icon={Import} title="Import chats" body="Bring in your past Claude Code, Codex and Cursor sessions." tint="text-violet-300" />
            <Small span="2x1" icon={LayoutDashboard} title="Home widgets" body="Projects, PRs, usage limits, machine health, weather and contributions." tint="text-sky-300" />

            <ScreenTile
              span="3x2"
              icon={Monitor}
              tint="text-sky-300"
              title="Across computers"
              body="Run and test on Mac, Linux and Windows in one chat."
              src="/images/home/wall/across.webp"
              alt={`A chat in ${BRAND.NAME} running tests across a Studio Mac, a Linux build box and a Windows PC together`}
              glow="rgba(56,189,248,0.16)"
            />
            <Tile span="3x2" className="flex items-center gap-6 p-6 sm:p-8">
              <div className="flex shrink-0 items-center gap-3">
                <AppleMusicIcon className="h-16 w-16" />
                <span className="grid h-16 w-16 place-items-center rounded-[15px] bg-black">
                  <img src="/images/home/marks/spotify.svg" alt="" aria-hidden className="h-11 w-11" />
                </span>
              </div>
              <div>
                <div className="text-[24px] font-semibold leading-tight text-white">Music</div>
                <div className="mt-1 text-[14px] leading-snug text-white/60">Apple Music and Spotify while you work.</div>
              </div>
            </Tile>
          </div>
        ) : (
          <div className="mt-8 flex justify-center">
            <button
              type="button"
              onClick={() => setShowAll(true)}
              aria-expanded={false}
              aria-controls="ade-all-features"
              data-ade-analytics-feature={MARKETING_FEATURES.VIEW_ALL_FEATURES}
              className="dx-btn dx-btn-tint"
            >
              See every feature <ChevronDown className="h-4 w-4" />
            </button>
          </div>
        )}
      </Container>
    </Sheet>
  );
}

const BUILT_IN: Array<{ icon: Icon; tint: string }> = [
  { icon: SquareTerminal, tint: "text-violet-200" },
  { icon: Globe, tint: "text-sky-300" },
  { icon: Mic, tint: "text-rose-300" },
  { icon: Palette, tint: "text-fuchsia-300" },
  { icon: Search, tint: "text-slate-200" },
  { icon: BellRing, tint: "text-amber-300" },
  { icon: Columns3, tint: "text-lime-300" },
  { icon: Share2, tint: "text-emerald-300" },
];

function BuiltIn({ mounted }: { mounted: boolean }) {
  return (
    <div aria-hidden className="relative h-[126px] w-[126px] sm:h-[146px] sm:w-[146px]">
      <img src="/icon.png" alt="" width={60} height={60} loading="lazy" className="absolute left-1/2 top-1/2 h-14 w-14 -translate-x-1/2 -translate-y-1/2 rounded-[15px] shadow-[0_0_0_8px_rgba(124,92,255,0.18),0_0_50px_rgba(124,92,255,0.7)] sm:h-[60px] sm:w-[60px] sm:rounded-[16px]" />
      {BUILT_IN.map(({ icon: I, tint }, i) => {
        const a = (i / BUILT_IN.length) * Math.PI * 2 - Math.PI / 2;
        return (
          <span
            key={i}
            className="absolute grid h-8 w-8 -translate-x-1/2 -translate-y-1/2 place-items-center rounded-[10px] bg-white/[0.1] ring-1 ring-white/15 backdrop-blur-md sm:h-9 sm:w-9"
            style={{ left: `${50 + Math.cos(a) * 41}%`, top: `${50 + Math.sin(a) * 41}%` }}
          >
            {mounted && <I className={cn("h-[17px] w-[17px]", tint)} />}
          </span>
        );
      })}
    </div>
  );
}

function WideSmall({ icon: I, tint, title, body, art, mounted }: { icon: Icon; tint: string; title: string; body: string; art: ReactNode; mounted: boolean }) {
  return (
    <Tile className="col-span-2 row-span-1 flex items-center gap-4 p-5 sm:gap-5 sm:px-7 sm:py-6 lg:col-span-3">
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          {mounted ? <I className={cn("h-5 w-5", tint)} /> : <span className="h-5 w-5" aria-hidden />}
          <span className="text-[13.5px] font-medium text-white/70">{title}</span>
        </div>
        <div className="mt-2 text-[clamp(17px,1.35vw,20px)] font-semibold leading-[1.22] tracking-[-0.015em] text-white">{body}</div>
      </div>
      <div aria-hidden className="shrink-0">
        {art}
      </div>
    </Tile>
  );
}

const markChip = "grid h-10 w-10 place-items-center rounded-[12px] bg-white/[0.08] ring-1 ring-white/[0.12]";

function PasswordArt({ mounted }: { mounted: boolean }) {
  return (
    <span aria-hidden className="flex h-10 w-fit items-center gap-2 rounded-[12px] bg-white/[0.07] px-3 ring-1 ring-amber-300/30 shadow-[0_0_24px_-6px_rgba(252,211,77,0.45)]">
      {mounted ? <KeyRound className="h-4 w-4 text-amber-300" /> : <span className="h-4 w-4" />}
      <span className="text-[15px] tracking-[0.12em] text-white/80">••••••</span>
      {mounted ? <Check className="h-4 w-4 text-[#5ee39b]" strokeWidth={3} /> : <span className="h-4 w-4" />}
    </span>
  );
}

function HandOffArt({ mounted }: { mounted: boolean }) {
  return (
    <span aria-hidden className="flex items-center gap-1.5">
      <span className={markChip}>
        {mounted && <ProviderMark provider={providerById("claude")} className="h-5 w-5" />}
      </span>
      {mounted ? <ArrowRight className="h-4 w-4 text-pink-300" strokeWidth={2.4} /> : <span className="h-4 w-4" />}
      <span className={markChip}>
        {mounted && <ProviderMark provider={providerById("codex")} className="h-5 w-5" />}
      </span>
    </span>
  );
}

function ModelMarks({ mounted }: { mounted: boolean }) {
  return (
    <span aria-hidden className="flex h-5 items-center gap-2">
      {mounted && ["claude", "codex", "x-gemini-color", "grok", "deepseek"].map((id) => (
        <ProviderMark key={id} provider={providerById(id)} className="h-[18px] w-[18px] opacity-95" />
      ))}
    </span>
  );
}

function VoiceArt() {
  const bars = [0.38, 0.65, 0.92, 0.55, 0.8, 1, 0.68, 0.42, 0.84, 0.95, 0.52, 0.72];
  return (
    <span className="flex h-12 items-center gap-1 sm:h-16 sm:gap-[4.5px]">
      {bars.map((h, i) => (
        <span key={i} className="dx-voice-bar block w-[4px] rounded-full bg-[linear-gradient(180deg,#fda4af,#a78bfa)]" style={{ height: `${Math.round(h * 100)}%`, animationDelay: `${(i % 6) * 0.12}s` }} />
      ))}
    </span>
  );
}

function RewindArt({ mounted }: { mounted: boolean }) {
  return (
    <span className="relative flex items-center gap-2 sm:gap-2.5">
      <span className="absolute inset-x-2 top-1/2 h-[2px] -translate-y-1/2 rounded-full bg-white/15" />
      {[0, 1, 2, 3, 4].map((i) => (
        <span
          key={i}
          className={cn(
            "relative block rounded-full",
            i === 1 ? "h-4 w-4 bg-[#5ee39b] shadow-[0_0_0_5px_rgba(46,212,122,0.2),0_0_18px_rgba(46,212,122,0.6)]" : i > 1 ? "h-2.5 w-2.5 bg-white/25" : "h-2.5 w-2.5 bg-white/70",
          )}
        />
      ))}
      <span className="relative ml-1 grid h-9 w-9 place-items-center rounded-[11px] bg-[#2ed47a]/15 ring-1 ring-[#2ed47a]/35">
        {mounted && <RotateCcw className="h-4 w-4 text-[#5ee39b]" strokeWidth={2.4} />}
      </span>
    </span>
  );
}

/** The iPhone app: real iPhone chat capture with subagents & proof. */
function PhoneTile() {
  return (
    <Tile span="2x3" className="flex flex-col bg-[radial-gradient(120%_90%_at_50%_100%,#2a2150_0%,#120f1b_65%)]">
      <div className="relative z-10 p-6 sm:p-7">
        <div className="flex items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Smartphone className="h-5 w-5 text-sky-300" />
            <span className="text-[13px] font-medium text-white/65">iPhone app</span>
          </div>
          <Link to="/ios" className="inline-flex items-center gap-1 text-[13px] font-semibold text-[color:var(--dx-lilac)] hover:text-white">
            Explore <ArrowRight className="h-3.5 w-3.5" />
          </Link>
        </div>
        <div className="mt-2 max-w-[440px] text-[clamp(20px,1.7vw,26px)] font-semibold leading-[1.15] tracking-[-0.015em] text-white">
          Every chat, terminal and simulator, in your pocket.
        </div>
      </div>
      <div className="relative mt-auto flex-1 overflow-hidden">
        <img
          src="/images/redesign/product/phone-chat.webp"
          alt={`A chat in the ${BRAND.NAME} iPhone app`}
          width={1206}
          height={2622}
          loading="lazy"
          decoding="async"
          className="absolute left-1/2 top-1 w-[78%] -translate-x-1/2 rounded-t-[36px] border border-b-0 border-white/15 shadow-[0_-10px_60px_rgba(56,189,248,0.18)] transition-transform duration-700 ease-out group-hover:-translate-y-1"
        />
      </div>
    </Tile>
  );
}

function AppleMusicIcon({ className }: { className?: string }) {
  return (
    <svg className={className} viewBox="0 0 100 100" role="img" aria-label="Apple Music">
      <defs>
        <linearGradient id="ade-wall-apple-music" x1="50" y1="100" x2="50" y2="0" gradientUnits="userSpaceOnUse">
          <stop offset="0" stopColor="#FA233B" />
          <stop offset="1" stopColor="#FB5C74" />
        </linearGradient>
      </defs>
      <rect width="100" height="100" rx="22.5" fill="url(#ade-wall-apple-music)" />
      <g fill="#fff">
        <path d="M38.2 25.6 L71.6 18.4 C72.9 18.1 74 19 74 20.4 V27.2 L38.2 34.9 Z" />
        <rect x="38.2" y="27" width="4.4" height="42.5" rx="1.2" />
        <rect x="69.6" y="20" width="4.4" height="42.5" rx="1.2" />
        <ellipse cx="32.4" cy="69.6" rx="9.6" ry="7.4" transform="rotate(-18 32.4 69.6)" />
        <ellipse cx="63.8" cy="62.6" rx="9.6" ry="7.4" transform="rotate(-18 63.8 62.6)" />
      </g>
    </svg>
  );
}
