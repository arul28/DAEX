import { useLayoutEffect, useEffect, useRef, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { ArrowRight, Globe, Layers, Monitor, Smartphone } from "lucide-react";
import { cn } from "../../lib/cn";
import { useScrollVar } from "../../lib/scrollFrame";
import { ProviderMark, providerById } from "../home/providers";
import { AppleMark, GithubMark, LinearMark, LinuxMark, WindowsMark } from "../home/marks";
import { Container, SectionHead, Sheet } from "./Section";
import { CloudMark } from "../cloud/CloudMark";

const useIso = typeof window === "undefined" ? useEffect : useLayoutEffect;

type Node = { title: string; sub: string; icon: ReactNode; cloud?: boolean };

const chip = "grid h-8 w-8 shrink-0 place-items-center rounded-[9px] bg-white/[0.09] sm:h-9 sm:w-9 sm:rounded-[10px]";

const mark = (id: string) => <ProviderMark provider={providerById(id)} className="h-4 w-4" />;

/** Five of the 13 agents; the last node stands for the rest and the 200+ model providers. */
const LEFT: Node[] = [
  { title: "Claude Code", sub: "On your Claude plan", icon: mark("claude") },
  { title: "Codex", sub: "On your ChatGPT plan", icon: mark("codex") },
  { title: "Cursor", sub: "On your Cursor plan", icon: mark("cursor") },
  { title: "OpenCode", sub: "Any provider key", icon: mark("opencode") },
  { title: "Gemini", sub: "Google's models", icon: mark("x-gemini-color") },
];

/** Examples on the last node. They are not the whole list. */
const MORE = ["copilot", "grok", "kimi", "deepseek", "qwen", "openrouter", "ollama", "x-mistral-color"];

/** Your own computers and DAEX Cloud computers in one balanced six-node column. */
const RIGHT: Node[] = [
  { title: "Mac", sub: "Xcode and iOS simulators", icon: <AppleMark className="h-4 w-4 text-white" /> },
  { title: "Windows PC", sub: "Windows apps and builds", icon: <WindowsMark className="h-3.5 w-3.5 text-white" /> },
  { title: "Linux", sub: "Builds and test suites", icon: <LinuxMark className="h-4 w-4 text-white" /> },
  { title: "Linux", sub: "Works with your laptop shut", icon: <LinuxMark className="h-4 w-4 text-white" />, cloud: true },
  { title: "macOS", sub: "Xcode in the cloud", icon: <AppleMark className="h-4 w-4 text-white" />, cloud: true },
  { title: "Cloud iPhone", sub: "A live iOS simulator", icon: <Smartphone className="h-4 w-4 text-white" />, cloud: true },
];

type Wire = { id: string; line: ReturnType<typeof connector>; delay: number; px: number; py: number };

/** A connector between two points: a horizontal S-curve, or a vertical one when the diagram is stacked. */
function connector(x1: number, y1: number, x2: number, y2: number, vertical: boolean) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const mx = vertical ? 0 : dx / 2;
  const my = vertical ? dy / 2 : 0;
  // The pulse and the SVG use the same cubic. Along the main axis both
  // controls are halfway across, along the other axis they stay at the ends.
  const x = vertical ? "--bend" : "--along";
  const y = vertical ? "--along" : "--bend";
  return {
    d: `M${x1} ${y1}C${x1 + mx} ${y1 + my} ${x2 - mx} ${y2 - my} ${x2} ${y2}`,
    transform: `translate3d(calc(${x1}px + ${dx}px * var(${x})), calc(${y1}px + ${dy}px * var(${y})), 0)`,
  };
}

/**
 * Every agent on the left, every computer on the right, DAEX in the middle.
 * The wires draw themselves when the diagram comes into view and then carry
 * pulses; pointing at a node lights its wire.
 */
function Diagram() {
  const box = useRef<HTMLDivElement | null>(null);
  const hub = useRef<HTMLDivElement>(null);
  const pillRef = useRef<HTMLSpanElement>(null);
  const leftCol = useRef<HTMLDivElement>(null);
  const rightCol = useRef<HTMLDivElement>(null);
  const lefts = useRef<(HTMLElement | null)[]>([]);
  const rights = useRef<(HTMLElement | null)[]>([]);
  const [wires, setWires] = useState<Wire[]>([]);
  const [size, setSize] = useState({ w: 1000, h: 400 });
  const [hot, setHot] = useState("");
  useScrollVar(box);
  // The example marks are inline art; drawing them only in the browser keeps the prerendered page small.
  const [mounted, setMounted] = useState(false);

  useEffect(() => {
    setMounted(true);
  }, []);

  useIso(() => {
    const el = box.current;
    if (!el) return;
    // Layout boxes from offsets, so the nodes' rise and the hub's pop never skew the wires.
    const at = (n: HTMLElement) => {
      let x = 0;
      let y = 0;
      let c: HTMLElement | null = n;
      while (c && c !== el) {
        x += c.offsetLeft;
        y += c.offsetTop;
        c = c.offsetParent as HTMLElement | null;
      }
      return { left: x, top: y, right: x + n.offsetWidth, bottom: y + n.offsetHeight, width: n.offsetWidth, height: n.offsetHeight };
    };
    const measure = () => {
      const h = hub.current ? at(hub.current) : null;
      if (!h || el.offsetWidth < 10) return;
      const first = lefts.current[0] ? at(lefts.current[0]) : null;
      const vertical = !first || first.right > h.left;
      const out: Wire[] = [];
      if (vertical) {
        // Mobile: fan cleanly from the bottom of the top 2-column grid to the hub top,
        // and from below the pill to the top of the bottom 2-column grid (never skewering rows).
        const lc = leftCol.current ? at(leftCol.current) : null;
        const rc = rightCol.current ? at(rightCol.current) : null;
        const pill = pillRef.current ? at(pillRef.current) : h;
        const hx = h.left + h.width / 2;
        if (lc) {
          const xs = [lc.left + lc.width * 0.25, lc.left + lc.width * 0.75];
          xs.forEach((x, i) => {
            const tx = h.left + (i === 0 ? h.width * 0.34 : h.width * 0.66);
            out.push({ id: `L${i}`, line: connector(x, lc.bottom, tx, h.top, true), delay: i * 0.08, px: x, py: lc.bottom });
          });
        }
        if (rc) {
          const xs = [rc.left + rc.width * 0.25, rc.left + rc.width * 0.75];
          xs.forEach((x, i) => {
            const sx = i === 0 ? hx - 16 : hx + 16;
            out.push({ id: `R${i}`, line: connector(sx, pill.bottom + 2, x, rc.top, true), delay: 0.25 + i * 0.08, px: x, py: rc.top });
          });
        }
      } else {
        const lNodes = lefts.current.filter(Boolean) as HTMLElement[];
        const rNodes = rights.current.filter(Boolean) as HTMLElement[];
        const portY = (i: number, n: number) => h.top + 13 + (n > 1 ? (i / (n - 1)) * (h.height - 26) : h.height / 2);
        lNodes.forEach((n, i) => {
          const r = at(n);
          const hy = portY(i, lNodes.length);
          const line = connector(r.right, r.top + r.height / 2, h.left, hy, false);
          out.push({ id: `L${i}`, line, delay: i * 0.06, px: r.right, py: r.top + r.height / 2 });
        });
        rNodes.forEach((n, i) => {
          const r = at(n);
          const hy = portY(i, rNodes.length);
          const line = connector(h.right, hy, r.left, r.top + r.height / 2, false);
          out.push({ id: `R${i}`, line, delay: 0.25 + i * 0.06, px: r.left, py: r.top + r.height / 2 });
        });
      }
      setSize({ w: el.offsetWidth, h: el.offsetHeight });
      setWires(out);
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const node = (item: Node, i: number, side: "L" | "R") => (
    <div
      key={`${side}${i}`}
      ref={(n) => {
        (side === "L" ? lefts : rights).current[i] = n;
      }}
      onPointerEnter={() => setHot(`${side}${i}`)}
      className={cn(
        "dx-dnode relative z-[1] flex items-center gap-2.5 rounded-[12px] bg-[#1a1530]/88 px-2.5 py-1.5 text-white backdrop-blur-sm transition-[background-color,box-shadow] sm:gap-3 sm:rounded-[13px]",
        hot === `${side}${i}` ? "bg-[#2a2150] shadow-[0_0_0_1px_rgba(201,184,255,0.45),0_14px_34px_-14px_rgba(124,92,255,0.8)]" : "shadow-[0_0_0_1px_rgba(255,255,255,0.09)]",
      )}
      style={{ ["--phase" as string]: i * 0.06 }}
    >
      <span className={chip}>{item.icon}</span>
      <span className="min-w-0 flex-1">
        <span className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[13.5px] font-semibold leading-tight tracking-[-0.01em] sm:text-[15px]">
          <span className="truncate">{item.title}</span>
          {item.cloud && (
            <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-[color:var(--dx-violet)]/25 px-1.5 py-[1px] text-[10px] font-semibold text-[#d6c9ff] ring-1 ring-[color:var(--dx-lilac)]/25 max-md:hidden">
              <CloudMark className="h-[9px]" /> Cloud
            </span>
          )}
        </span>
        {item.cloud && (
          <span className="mt-0.5 inline-flex items-center gap-1 text-[11px] font-medium text-[#d6c9ff] md:hidden">
            <CloudMark className="h-[9px]" /> DAEX Cloud
          </span>
        )}
        <span className="hidden truncate text-[13px] leading-snug text-[#c8c2e0] md:block">{item.sub}</span>
      </span>
    </div>
  );

  return (
    <div
      ref={box}
      className="dx-diagram relative grid grid-cols-1 gap-y-8 md:grid-cols-[minmax(0,1fr)_minmax(196px,0.84fr)_minmax(0,1fr)] md:items-stretch md:gap-x-5"
      onPointerLeave={() => setHot("")}
    >
      <svg className="pointer-events-none absolute left-0 top-0 overflow-visible" width={size.w} height={size.h} viewBox={`0 0 ${size.w} ${size.h}`} aria-hidden>
        {wires.map((w) => (
          <g key={w.id} style={{ ["--phase" as string]: w.delay }}>
            <path d={w.line.d} className={cn("dx-wire", hot === w.id && "is-hot")} />
            <circle className="dx-port" cx={w.px} cy={w.py} r="3.5" />
            <circle r="3.4" className="dx-pulse" style={{ transform: w.line.transform }} />
          </g>
        ))}
      </svg>
      <div ref={leftCol} className="dx-agents grid grid-cols-2 content-start gap-2 md:grid-cols-1 md:gap-1.5">
        <p className="col-span-2 mb-0.5 h-5 text-[13.5px] font-semibold leading-5 text-[#dcd6f4] md:col-span-1">Agents and models</p>
        {LEFT.map((item, i) => node(item, i, "L"))}
        <div
          ref={(n) => {
            lefts.current[LEFT.length] = n;
          }}
          onPointerEnter={() => setHot(`L${LEFT.length}`)}
          className={cn(
            "dx-dnode relative z-[1] flex items-center gap-2.5 rounded-[12px] bg-[#1a1530]/88 px-2.5 py-1.5 text-white backdrop-blur-sm transition-[background-color,box-shadow] sm:gap-3 sm:rounded-[13px]",
            hot === `L${LEFT.length}` ? "bg-[#2a2150] shadow-[0_0_0_1px_rgba(201,184,255,0.45),0_14px_34px_-14px_rgba(124,92,255,0.8)]" : "shadow-[0_0_0_1px_rgba(255,255,255,0.09)]",
          )}
          style={{ ["--phase" as string]: LEFT.length * 0.06 }}
        >
          {/* The rest, as a stack of their marks in the space a node's icon takes. */}
          <span className="grid h-8 w-8 shrink-0 grid-cols-2 place-items-center gap-[2px] rounded-[9px] bg-white/[0.11] p-[4px] sm:h-9 sm:w-9 sm:rounded-[10px]">
            {mounted &&
              MORE.slice(0, 4).map((id) => (
                <ProviderMark key={id} provider={providerById(id)} className="h-[12px] w-[12px]" />
              ))}
          </span>
          <span className="min-w-0 flex-1">
            <span className="block text-[12.5px] font-semibold leading-tight tracking-[-0.01em] sm:truncate sm:text-[15px]">8 more agents</span>
            <span className="block truncate text-[11px] leading-snug text-[#c8c2e0] sm:text-[13px]">200+ providers</span>
          </span>
          <span className="hidden shrink-0 -space-x-1.5 lg:flex">
            {mounted &&
              MORE.slice(4).map((id) => (
                <span key={id} className="grid h-6 w-6 place-items-center rounded-full bg-[#2a214a] ring-2 ring-[#1a1530]">
                  <ProviderMark provider={providerById(id)} className="h-3.5 w-3.5" />
                </span>
              ))}
          </span>
        </div>
      </div>
      <div className="relative z-[1] flex flex-col items-center justify-center gap-3 md:-mt-3">
        <div ref={hub} className="dx-hub relative grid h-[86px] w-[86px] place-items-center rounded-[22px] bg-[color:var(--dx-violet)] shadow-[0_0_0_10px_rgba(124,92,255,0.16),0_0_80px_10px_rgba(124,92,255,0.55)]">
          <span className="dx-hub-ring" />
          <img src="/icon.png" alt="DAEX" width={86} height={86} className="h-[86px] w-[86px] rounded-[22px]" />
        </div>
        <span ref={pillRef} className="whitespace-nowrap rounded-full bg-[#120d26]/92 px-3.5 py-1.5 text-[13px] font-medium text-white/95 ring-1 ring-white/18 backdrop-blur-md">One chat, many agents</span>
      </div>
      <div ref={rightCol} className="dx-machines grid grid-cols-2 content-start gap-2 md:grid-cols-1 md:gap-1.5">
        <p className="col-span-2 mb-0.5 flex h-5 items-center justify-between gap-2 text-[13.5px] font-semibold leading-5 text-[#dcd6f4] md:col-span-1">
          <span>Your computers &amp; DAEX Cloud</span>
        </p>
        {RIGHT.map((item, i) => node(item, i, "R"))}
      </div>
    </div>
  );
}

/** Apps the Integrations view connects, as the app draws them. A few of the 50+. */
const APPS: Array<{ name: string; src?: string; mark?: ReactNode }> = [
  { name: "GitHub", mark: <GithubMark className="h-[46%] w-[46%] text-white" /> },
  { name: "Linear", mark: <LinearMark className="h-[42%] w-[42%] text-[#8f98ff]" /> },
  { name: "Gmail", src: "gmail" },
  { name: "Slack", src: "slack" },
  { name: "Google Calendar", src: "googlecalendar" },
  { name: "Figma", src: "figma" },
];

/** Agent accounts, as examples (7 for one crisp row). */
const ACCOUNTS = ["claude", "codex", "cursor", "copilot", "x-gemini-color", "opencode", "grok"];

/** Real DAEX Integrations capture, shown naturally with zero fake window chrome. */
function IntegrationsShot() {
  return (
    <div data-from="right" className="dx-glide overflow-hidden rounded-[18px] bg-[#0e0c18] ring-1 ring-[#14111f]/[0.14] shadow-[0_28px_60px_-24px_rgba(20,17,31,0.42),0_4px_12px_-4px_rgba(20,17,31,0.14)]">
      <img
        src="/images/home/wall/integrations.webp"
        width={1600}
        height={1120}
        loading="lazy"
        decoding="async"
        alt="DAEX Connect apps: GitHub, Linear, Gmail, Slack, Figma and 50+ integrations connected once for every computer"
        className="block h-auto w-full"
      />
    </div>
  );
}

/**
 * Under the diagram: what follows you to every computer. One title, one
 * line, the agent accounts and the apps as two cleanly labeled rows, and the
 * real Integrations capture from DAEX.
 */
export function SyncLayer({ className }: { className?: string }) {
  const [mounted, setMounted] = useState(false);
  useEffect(() => setMounted(true), []);
  const tile = "grid aspect-square w-full max-w-[46px] place-items-center rounded-[12px] bg-[#17142a] shadow-[0_6px_16px_-8px_rgba(20,17,31,0.45)]";
  return (
    <div className={cn("mt-12 grid grid-cols-[minmax(0,1fr)] items-center gap-8 md:mt-16 lg:grid-cols-[minmax(0,0.78fr)_minmax(0,1.22fr)] lg:gap-12", className)}>
      <div className="dx-glide" data-from="left">
        <h3 className="text-[clamp(28px,2.8vw,40px)] font-semibold leading-[1.04] tracking-[-0.035em] text-[color:var(--dx-ink)]">
          <span className="block">Accounts and apps</span>
          <span className="dx-accent block">come with you</span>
        </h3>
        <p className="dx-balance mt-3 text-[17px] leading-snug text-[color:var(--dx-ink-2)]">Keys, integrations, and supported logins follow you to every computer, cloud ones too.</p>
        <div className="mt-5 flex flex-col gap-3.5">
          <div>
            <p className="mb-1.5 text-[12px] font-semibold uppercase tracking-[0.06em] text-[color:var(--dx-ink-3)]">AI plans</p>
            <ul aria-label="Agent accounts, examples" className="grid max-w-[368px] grid-cols-7 gap-2">
              {ACCOUNTS.map((id) => (
                <li key={id} title={providerById(id).name} className={tile}>
                  {mounted && <ProviderMark provider={providerById(id)} className="h-[46%] w-[46%]" />}
                </li>
              ))}
            </ul>
          </div>
          <div>
            <p className="mb-1.5 text-[12px] font-semibold uppercase tracking-[0.06em] text-[color:var(--dx-ink-3)]">Work apps</p>
            <div className="flex flex-wrap items-center gap-2">
              <ul aria-label="Work apps, examples" className="grid w-full max-w-[314px] grid-cols-6 gap-2">
                {APPS.map((app) => (
                  <li key={app.name} title={app.name} className={tile}>
                    {app.mark ?? <img src={`/images/redesign/apps/${app.src}.webp`} alt={app.name} width={24} height={24} loading="lazy" className="h-[50%] w-[50%]" />}
                  </li>
                ))}
              </ul>
              <span className="inline-flex h-9 items-center rounded-full bg-white px-3.5 text-[13.5px] font-semibold text-[color:var(--dx-violet-ink)] ring-1 ring-[color:var(--dx-violet)]/30">+50 integrations</span>
            </div>
          </div>
        </div>
      </div>
      <IntegrationsShot />
    </div>
  );
}

/** Your computers and DAEX Cloud as marks, aligned to the subhead baseline on wide screens. */
function PlatformMarks() {
  const tile = "grid h-[48px] w-[48px] place-items-center rounded-[15px] bg-[#17142a] text-white shadow-[var(--dx-shadow)]";
  const items = [
    { label: "Mac", icon: <AppleMark className="h-[23px] w-[23px] -translate-y-px" /> },
    { label: "Windows", icon: <WindowsMark className="h-[19px] w-[19px] text-[#5cb8ff]" /> },
    { label: "Linux", icon: <LinuxMark className="h-[23px] w-[23px]" /> },
    { label: "Cloud", icon: <CloudMark className="h-[23px]" />, violet: true },
  ];
  return (
    <ul aria-label="Mac, Windows, Linux and DAEX Cloud" className="hidden shrink-0 items-end gap-3 lg:flex">
      {items.map((item) => (
        <li key={item.label} className="flex flex-col items-center gap-1.5">
          <span className={cn(tile, item.violet && "bg-[color:var(--dx-violet)]")}>{item.icon}</span>
          <span className="text-[11.5px] font-semibold text-[color:var(--dx-ink-3)]">{item.label}</span>
        </li>
      ))}
    </ul>
  );
}

/**
 * The first sheet: every agent and every computer, wired through DAEX; then
 * what follows you to each computer (accounts, keys, integrations), with the
 * real Integrations view.
 */
export function MachinesSheet() {
  return (
    <Sheet tone="paper" id="machines" section="machines" className="relative z-10 md:-mt-[22vh]">
      <div aria-hidden className="dx-sheet-bg">
        <div className="absolute inset-x-0 top-0 h-[560px] [background-image:radial-gradient(rgba(109,74,255,0.16)_1px,transparent_1.4px)] [background-size:22px_22px] [mask-image:radial-gradient(60%_80%_at_85%_0%,black,transparent)]" />
        <div className="absolute -right-[10%] -top-[18%] h-[520px] w-[60%] rounded-full bg-[radial-gradient(closest-side,rgba(124,92,255,0.16),transparent)]" />
      </div>
      <Container className="relative pb-[clamp(56px,7vw,92px)] pt-[clamp(44px,4vw,60px)]">
        <div className="flex items-end justify-between gap-10">
          <SectionHead
            wide
            title={
              <>
                Work across <span className="dx-accent max-sm:block">all your machines</span>
              </>
            }
            sentence={
              <>
                <span>Run any agent on your own Mac, Windows PC or Linux box, or on a DAEX Cloud computer.</span>
                <span className="mt-1 text-[1.12em] dx-free">All of them are free.</span>
              </>
            }
          />
          <PlatformMarks />
        </div>
        <div className="dx-stage relative mt-6 px-4 py-5 sm:px-6 md:mt-7 md:py-5">
          <div aria-hidden className="pointer-events-none absolute inset-0 [background-image:radial-gradient(rgba(201,184,255,0.16)_1px,transparent_1.4px)] [background-size:22px_22px] [mask-image:radial-gradient(70%_70%_at_50%_50%,black,transparent)]" />
          <Diagram />
        </div>
        <ul aria-label="Explore surfaces and models" className="mt-5 grid grid-cols-2 gap-2.5 lg:grid-cols-4 lg:gap-3">
          {[
            { to: "/models", label: "Agents & models", note: "13 agents, 200+ providers", Icon: Layers },
            { to: "/desktop", label: "Desktop app", note: "Mac, Windows and Linux", Icon: Monitor },
            { to: "/web", label: "Web app", note: "Every computer in any tab", Icon: Globe },
            { to: "/ios", label: "iPhone app", note: "Answer agents anywhere", Icon: Smartphone },
          ].map(({ to, label, note, Icon }) => (
            <li key={to} className="dx-glide">
              <Link
                to={to}
                className="group flex h-full items-center gap-3 rounded-[16px] bg-white px-3.5 py-3 text-[color:var(--dx-ink)] ring-1 ring-[color:var(--dx-hair)] shadow-[0_1px_2px_rgba(20,17,31,0.04)] transition-[transform,box-shadow,border-color] duration-200 hover:-translate-y-0.5 hover:ring-[color:var(--dx-violet)]/35 hover:shadow-[0_14px_30px_-18px_rgba(109,74,255,0.4)]"
              >
                <span className="grid h-9 w-9 shrink-0 place-items-center rounded-[10px] bg-[color:var(--dx-violet-soft)] text-[color:var(--dx-violet-ink)] transition-colors group-hover:bg-[color:var(--dx-violet)] group-hover:text-white">
                  <Icon className="h-[18px] w-[18px]" strokeWidth={2} />
                </span>
                <span className="min-w-0 flex-1">
                  <span className="block truncate text-[14.5px] font-semibold leading-tight">{label}</span>
                  <span className="mt-0.5 block truncate text-[12.5px] text-[color:var(--dx-ink-3)]">{note}</span>
                </span>
                <ArrowRight className="h-4 w-4 shrink-0 text-[color:var(--dx-ink-3)] transition-transform group-hover:translate-x-0.5 group-hover:text-[color:var(--dx-violet-ink)]" />
              </Link>
            </li>
          ))}
        </ul>
        <SyncLayer />
      </Container>
    </Sheet>
  );
}
