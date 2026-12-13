import { useRef, type CSSProperties } from "react";
import { Link } from "react-router-dom";
import { ArrowRight, Globe, Laptop, Lock, Monitor, Smartphone } from "lucide-react";
import { useReducedMotion } from "../../../lib/scrollFrame";
import { cn } from "../../../lib/cn";
import { useDocumentTitle } from "../../../lib/useDocumentTitle";
import { Container, Sheet } from "../../../components/dx/Section";
import { Reveal } from "../../../components/dx/Reveal";
import { DownloadButton, OpenWebButton } from "../../../components/dx/ctas";
import { LiveDemo } from "../../../components/home/LiveDemo";
import { AppleMark, LinuxMark, WindowsMark } from "../../../components/home/marks";
import { CloudMark } from "../../../components/cloud/CloudMark";
import { BRAND } from "../../../../../desktop/src/shared/brand";
import { CloudLink, PHONE, POS, PRODUCT } from "./common";
import { Parallax, Phone, ProductFinal, RiseHero, Shot, Title, useScrollVar } from "./kit";

/**
 * /web: DAEX in any browser tab (app.ade-app.dev). Zero fake browser bars or
 * coded chat mocks — every visual is the real DAEX web/desktop/iPhone app, with
 * clear editorial architecture showing how a browser tab connects to every machine.
 */

const COMPUTERS = [
  { name: "Studio Mac", how: "Tailscale · Xcode & iOS", state: "Connected", Mark: AppleMark, row: 0.368 },
  { name: "Windows PC", how: "Local network · GPU & tests", state: "Connected", Mark: WindowsMark, row: 0.478 },
  { name: "Build server", how: "DAEX relay · Linux CI", state: "Connected", Mark: LinuxMark, row: 0.588 },
  { name: "DAEX Cloud", how: "Always on · Free Linux & Mac", state: "Always on", Mark: CloudMark, row: 0.912 },
];

const BROWSERS = ["Chrome", "Safari", "Arc", "Firefox", "Edge"];

const PANEL_W = 46;
const STAGE_H = (PANEL_W * 1302) / 1234;
const ROW_X = PANEL_W * 0.985;
const CARD_X = 61;
const cardY = (i: number) => STAGE_H * (0.14 + i * 0.242);

function BrowserTabBanner() {
  return (
    <div className="mb-6 flex flex-col gap-3 rounded-[18px] bg-white/[0.06] px-4 py-3.5 ring-1 ring-white/[0.14] backdrop-blur-md sm:flex-row sm:items-center sm:justify-between sm:px-5">
      <div className="flex flex-wrap items-center gap-2.5">
        <span className="inline-flex items-center gap-2 rounded-full bg-[color:var(--dx-violet)]/25 px-3 py-1 text-[13.5px] font-semibold text-[#e6dfff] ring-1 ring-[#c9b8ff]/30">
          <Globe className="h-3.5 w-3.5 text-[#c9b8ff]" />
          <span className="font-mono text-[13px]">app.ade-app.dev</span>
        </span>
        <span className="text-[14px] text-white/80">Open in any browser tab — reaches every computer linked to your account.</span>
      </div>
      <div className="flex shrink-0 flex-wrap items-center gap-1.5 text-[12.5px] font-medium text-white/65">
        <Lock className="h-3.5 w-3.5 text-[#7ee2a0]" />
        <span>End-to-end relay · Zero install</span>
      </div>
    </div>
  );
}

function Reach() {
  const still = useReducedMotion();
  const ref = useRef<HTMLDivElement>(null);
  useScrollVar(ref);
  const cards = COMPUTERS.map(({ name, how, state, Mark }, i) => (
    <div key={name} className="flex items-center gap-3.5 rounded-[18px] bg-white/[0.08] p-3 ring-1 ring-white/[0.14] backdrop-blur-md lg:p-4">
      <span className="grid h-11 w-11 shrink-0 place-items-center rounded-[13px] bg-white/[0.1] text-white ring-1 ring-white/[0.16] lg:h-12 lg:w-12">
        <Mark className="h-5 w-5 lg:h-6 lg:w-6" />
      </span>
      <span className="min-w-0 flex-1">
        <span className="block truncate text-[16px] font-semibold text-white lg:text-[18px]">{name}</span>
        <span className="block truncate text-[13.5px] text-white/70 lg:text-[14.5px]">{how}</span>
      </span>
      <span className={cn("hidden shrink-0 items-center gap-1.5 rounded-full px-2.5 py-1 text-[12.5px] font-semibold lg:flex", i === 3 ? "bg-[color:var(--dx-violet)]/30 text-[#e4dcff]" : "bg-[#30d158]/15 text-[#7ee2a0]")}>
        <span className={cn("h-1.5 w-1.5 rounded-full", i === 3 ? "bg-[#c9b8ff]" : "bg-[#30d158]")} /> {state}
      </span>
    </div>
  ));
  const panel = (
    <div className="overflow-hidden rounded-[18px] bg-[#111018] shadow-[0_0_0_1px_rgba(255,255,255,0.12),0_60px_120px_-40px_rgba(4,2,14,0.95),0_0_90px_-30px_rgba(124,92,255,0.55)]">
      <Shot
        src={`${PRODUCT}/web-computers-panel.webp`}
        w={1234}
        h={1302}
        alt="Your account in DAEX Web: Studio Mac over Tailscale, Windows PC on the local network, Build server over the DAEX relay, Mac mini offline, and DAEX Cloud"
        sizes="(min-width: 1280px) 600px, 48vw"
        className="rounded-none"
      />
    </div>
  );
  return (
    <div ref={ref}>
      <BrowserTabBanner />
      <div className="md:hidden">
        <div className="overflow-hidden rounded-[18px] bg-[#111018] shadow-[0_0_0_1px_rgba(255,255,255,0.12),0_30px_60px_-24px_rgba(4,2,14,0.9)]">
          <img src={`${PHONE}/web-computers-v2.webp`} width={920} height={971} loading="lazy" decoding="async" alt="Your computers in DAEX Web: Studio Mac, Windows PC, Build server, and DAEX Cloud" className="block h-auto w-full" />
        </div>
        <div className="dx-glide mt-5 flex flex-col gap-2.5">{cards}</div>
      </div>
      <div className="relative hidden md:block" style={{ aspectRatio: `100 / ${STAGE_H}`, ["--w" as string]: "clamp(0, calc((var(--s, 1) - 0.04) * 5.5), 1)" } as CSSProperties}>
        <div data-from="left" className="dx-glide absolute left-0 top-0" style={{ width: `${PANEL_W}%` }}>
          {panel}
        </div>
        <svg aria-hidden viewBox={`0 0 100 ${STAGE_H}`} className="pointer-events-none absolute inset-0 h-full w-full overflow-visible">
          <defs>
            <linearGradient id="dxp-web-wire" x1="0" x2="1" y1="0" y2="0">
              <stop offset="0" stopColor="#e4dcff" />
              <stop offset="1" stopColor="#8b6cff" />
            </linearGradient>
          </defs>
          {COMPUTERS.map((computer, i) => {
            const y0 = STAGE_H * computer.row;
            const y1 = cardY(i);
            const d = `M${ROW_X} ${y0} C${ROW_X + 6} ${y0} ${CARD_X - 6} ${y1} ${CARD_X} ${y1}`;
            return (
              <g key={computer.name}>
                <path d={d} className="dxp-wire" stroke="url(#dxp-web-wire)" strokeWidth={0.32} strokeLinecap="round" />
                <circle cx={ROW_X} cy={y0} r={0.62} fill="#e4dcff" />
                <circle cx={CARD_X} cy={y1} r={0.62} fill="#8b6cff" />
                {!still && (
                  <circle className="dxp4-pulse" r={0.55} fill="#ffffff">
                    <animateMotion dur="2.6s" begin={`${i * 0.45}s`} repeatCount="indefinite" path={d} />
                  </circle>
                )}
              </g>
            );
          })}
        </svg>
        <ul className="absolute right-0 top-0 h-full" style={{ width: `${100 - CARD_X}%` }}>
          {cards.map((card, i) => (
            <li key={COMPUTERS[i]!.name} className="absolute inset-x-0 -translate-y-1/2" style={{ top: `${(cardY(i) / STAGE_H) * 100}%` }}>
              <Reveal from="right" delay={120 + i * 90}>{card}</Reveal>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}

/** Real DAEX web workspace capture beside the real iPhone app capture, with crisp surface captions below each screen. */
function Screens() {
  const realWeb = (
    <div className="overflow-hidden rounded-[18px] bg-[#111018] shadow-[inset_0_1px_0_rgba(255,255,255,0.12),0_0_0_1px_rgba(255,255,255,0.12),0_50px_100px_-36px_rgba(4,2,14,0.95)]">
      <Shot
        src={`${PRODUCT}/desk-chat-tax.webp`}
        w={2400}
        h={1500}
        phone={{ src: `${PHONE}/desktop-chat-tax.webp`, w: 980, h: 771 }}
        alt="A live DAEX chat running in a browser tab and synced across devices"
        sizes="(min-width: 1280px) 880px, 84vw"
        className="rounded-none"
      />
    </div>
  );
  const realPhone = (
    <img
      src={`${PRODUCT}/phone-chat.webp`}
      width={1206}
      height={2622}
      loading="lazy"
      decoding="async"
      alt="The same DAEX workspace live on the iPhone app"
      className="h-full w-full object-cover object-top"
    />
  );
  return (
    <div className="dxp-tint-dusk relative overflow-hidden rounded-[clamp(22px,2.6vw,34px)] px-[4.5%] py-[4.5%]">
      <img src="/images/redesign/mist-dark.webp" alt="" aria-hidden loading="lazy" decoding="async" className="pointer-events-none absolute inset-x-0 bottom-0 h-[65%] w-full object-cover opacity-70 mix-blend-screen [mask-image:linear-gradient(180deg,transparent,black_55%)]" />
      <div className="relative hidden items-end gap-[3.5%] md:flex">
        <Parallax speed={0.04} className="min-w-0 flex-[3.1]">
          {realWeb}
          <div className="mt-3.5 flex items-center justify-between gap-3 px-1 text-[13.5px] text-white/80">
            <span className="inline-flex items-center gap-2 font-semibold text-white">
              <Globe className="h-4 w-4 text-[#c9b8ff]" />
              Browser tab · <span className="font-mono text-[13px] font-medium text-[#d9ceff]">app.ade-app.dev</span>
            </span>
            <span className="text-white/65">Full workspace, zero install</span>
          </div>
        </Parallax>
        <Parallax speed={-0.08} className="w-[23.5%] shrink-0">
          <Phone glow>{realPhone}</Phone>
          <p className="mt-3.5 flex items-center justify-center gap-1.5 text-center text-[13.5px] font-semibold text-white">
            <Smartphone className="h-4 w-4 text-[#c9b8ff]" />
            iPhone app
          </p>
        </Parallax>
      </div>
      <div className="relative flex flex-col items-center gap-6 md:hidden">
        <div className="w-full">
          {realWeb}
          <p className="mt-3 flex items-center gap-2 text-[13.5px] font-semibold text-white">
            <Globe className="h-4 w-4 text-[#c9b8ff]" />
            Browser tab · <span className="font-mono text-[12.5px] text-[#d9ceff]">app.ade-app.dev</span>
          </p>
        </div>
        <div className="flex w-full flex-col items-center">
          <Phone glow className="w-[62%]">
            {realPhone}
          </Phone>
          <p className="mt-3 flex items-center gap-1.5 text-[13.5px] font-semibold text-white">
            <Smartphone className="h-4 w-4 text-[#c9b8ff]" />
            Same thread on iPhone
          </p>
        </div>
      </div>
    </div>
  );
}

function BrowserCompatStrip() {
  return (
    <div className="mt-6 flex flex-wrap items-center justify-center gap-2 text-[13px] text-white/80">
      <span className="inline-flex items-center gap-1.5 rounded-full bg-white/[0.1] px-3 py-1 font-mono text-[12.5px] font-semibold text-[#e6dfff] ring-1 ring-white/[0.18]">
        <Globe className="h-3.5 w-3.5 text-[#c9b8ff]" />
        app.ade-app.dev
      </span>
      <span className="inline-flex items-center gap-1.5 rounded-full bg-white/[0.07] px-3 py-1 ring-1 ring-white/[0.12]">
        <Laptop className="h-3.5 w-3.5 text-white/75" />
        Works on Chromebooks, iPads &amp; locked-down work PCs
      </span>
      <span className="hidden items-center gap-1.5 rounded-full bg-white/[0.07] px-3 py-1 ring-1 ring-white/[0.12] sm:inline-flex">
        {BROWSERS.join(" · ")}
      </span>
    </div>
  );
}

export function WebPage() {
  useDocumentTitle(`${BRAND.NAME} in any browser`);
  return (
    <div className="overflow-x-clip pb-[clamp(6px,0.9vw,14px)]">
      <RiseHero
        title={["The whole app,", "in any browser tab."]}
        lead={
          <>
            <span>Open app.ade-app.dev in Chrome, Safari, Firefox or Edge. Nothing to install.</span>
            <span>
              <span className="dx-free">Free</span>, with every paired computer and DAEX Cloud right there.
            </span>
          </>
        }
        ctas={
          <>
            <OpenWebButton position={POS} className="!border-transparent !bg-[color:var(--dx-violet)] !text-white hover:!bg-[color:var(--dx-violet-2)]" />
            <DownloadButton position={POS} tone="ink" className="dx-btn-glass" />
          </>
        }
        extra={<BrowserCompatStrip />}
        media={
          <>
            <div className="dxp-demo-wrap hidden md:block">
              <LiveDemo poster="/images/home/demo-poster.jpg" className="shadow-[0_60px_120px_-40px_rgba(4,2,14,0.95),0_0_90px_-30px_rgba(124,92,255,0.6)]" />
            </div>
            <div className="overflow-hidden rounded-[16px] bg-[#111018] shadow-[0_0_0_1px_rgba(255,255,255,0.12),0_40px_80px_-30px_rgba(4,2,14,0.9)] md:hidden">
              <img
                src={`${PHONE}/desktop-chat-tax.webp`}
                width={980}
                height={771}
                loading="eager"
                decoding="async"
                alt="DAEX running in your browser"
                className="block h-auto w-full"
              />
            </div>
          </>
        }
      />

      <Sheet tone="char" id="computers">
        <div aria-hidden className="dx-sheet-bg">
          <img src="/images/redesign/mist-dark.webp" alt="" loading="lazy" decoding="async" className="absolute inset-x-0 bottom-0 h-[75%] w-full object-cover opacity-90" />
          <div className="absolute inset-0 bg-[linear-gradient(180deg,#110f1a_0%,rgba(17,15,26,0.55)_45%,rgba(17,15,26,0.1)_100%)]" />
        </div>
        <Container className="relative pb-[clamp(48px,6vw,84px)] pt-[clamp(52px,6.5vw,88px)]">
          <Title
            lines={["One browser tab.", "Every computer you own."]}
            line={<span>Sign in at app.ade-app.dev to run agents on your Mac, Windows PC, build server and DAEX Cloud.</span>}
            dark
          />
          <div className="mt-[clamp(24px,3.2vw,42px)]">
            <Reach />
          </div>
        </Container>
      </Sheet>

      <Sheet tone="paper" id="account">
        <Container className="pb-[clamp(44px,5.5vw,76px)] pt-[clamp(48px,6vw,84px)]">
          <div className="flex flex-col gap-5 lg:flex-row lg:items-end lg:justify-between lg:gap-10">
            <Title
              lines={["Start in a tab.", "Pick up anywhere."]}
              line={<span>Every chat, terminal, diff and account stays live between your browser, desktop app and iPhone.</span>}
            />
            <div className="flex shrink-0 flex-wrap items-center gap-3 text-[14px] font-semibold">
              <Link to="/desktop" className="inline-flex items-center gap-1.5 rounded-full bg-[color:var(--dx-ink)]/[0.06] px-3.5 py-2 text-[color:var(--dx-ink)] transition-colors hover:bg-[color:var(--dx-ink)]/[0.1]">
                <Monitor className="h-4 w-4 text-[color:var(--dx-violet)]" />
                Desktop app <ArrowRight className="h-3.5 w-3.5" />
              </Link>
              <Link to="/ios" className="inline-flex items-center gap-1.5 rounded-full bg-[color:var(--dx-ink)]/[0.06] px-3.5 py-2 text-[color:var(--dx-ink)] transition-colors hover:bg-[color:var(--dx-ink)]/[0.1]">
                <Smartphone className="h-4 w-4 text-[color:var(--dx-violet)]" />
                iPhone app <ArrowRight className="h-3.5 w-3.5" />
              </Link>
            </div>
          </div>
          <div className="mt-[clamp(22px,2.8vw,38px)]">
            <Screens />
          </div>
        </Container>
      </Sheet>

      <ProductFinal
        title={["Open DAEX", "in your browser."]}
        primary={<OpenWebButton position={POS} className="!border-transparent !bg-[color:var(--dx-violet)] !text-white hover:!bg-[color:var(--dx-violet-2)]" />}
        secondary={<DownloadButton position={POS} tone="ink" className="dx-btn-glass" />}
        link={<CloudLink />}
      />
    </div>
  );
}
